"""Run the browser scenarios against fresh, isolated, TLS-backed game servers."""
import asyncio
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile

from aiohttp import web

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))
from server import Hub, Store


def port():
    with socket.socket() as test:
        test.bind(("127.0.0.1", 0))
        return test.getsockname()[1]


async def main(folder, apps):
    key = secrets.token_hex(32)
    private = folder / "gateway.key"
    private.write_text(key)
    services = {}
    for game in ["POKERLAB", "GUANDANLAB"]:
        binary = folder / Path(os.environ[game+"_BIN"]).name
        shutil.copyfile(os.environ[game+"_BIN"], binary)
        services[game] = p = port()
        env = {k:v for k,v in os.environ.items() if not k.startswith(("POKERLAB_", "GUANDANLAB_"))}
        env[game+"_PLATFORM_KEY_FILE"] = str(private)
        apps.append(subprocess.Popen([str(binary), "--bind", f"127.0.0.1:{p}"],
                                    cwd=folder, env=env, stdout=subprocess.DEVNULL))
    p = port()
    domain = f"superuoji.test:{p}"
    owner = secrets.token_urlsafe(24)
    (folder/"owner.txt").write_text(f"Username: owner\nPassword: {owner}\nKey: {secrets.token_urlsafe(24)}")
    store = Store(folder/"accounts.db")
    store.bootstrap(folder)
    hub = Hub(store, key, domain, services["GUANDANLAB"], services["POKERLAB"])
    subprocess.run([os.environ.get("OPENSSL","openssl"),"req","-x509","-newkey","rsa:2048",
                    "-nodes","-days","1","-keyout","tls.key","-out","cert.pem",
                    "-subj","/CN=superuoji.test","-addext","subjectAltName=DNS:superuoji.test,DNS:*.superuoji.test"],
                   cwd=folder, stderr=subprocess.DEVNULL, check=True)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(folder/"cert.pem",folder/"tls.key")
    runner = web.AppRunner(hub.app(), access_log=None, shutdown_timeout=2)
    await runner.setup()
    try:
        await web.TCPSite(runner, "127.0.0.1", p, ssl_context=ctx).start()
        env = dict(os.environ, QA_OWNER=owner, QA_DOMAIN=domain)
        script, args = "journey.cjs", sys.argv[1:]
        if args[:1] == ["--script"]:
            script, args = args[1], args[2:]
            if Path(script).name != script or not script.endswith(".cjs"):
                raise ValueError("Invalid test script")
        test = await asyncio.create_subprocess_exec("node",str(BASE/"tests"/script),*args,env=env)
        return await test.wait()
    finally:
        await runner.cleanup()


if __name__ == "__main__":
    services = []
    with tempfile.TemporaryDirectory() as tmp:
        try:
            rc = asyncio.run(main(Path(tmp), services))
        finally:
            for app in services:
                if app.poll() is None:
                    app.terminate()
                app.wait()
    sys.exit(rc)
