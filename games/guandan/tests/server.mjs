import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';

export async function withServer(binary, env, run) {
  const server = spawn(resolve(binary), ['--bind', '127.0.0.1:0'], {
    env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true
  });
  const exit = once(server, 'exit');
  const lines = createInterface({input:server.stdout});
  try {
    const line = await Promise.race([
      once(lines,'line').then(([line]) => line),
      exit.then(() => {throw Error('Server exited during startup');})
    ]);
    const url = new URL(line.split(/\s+/)[1]);
    assert.equal(url.hostname, '127.0.0.1');
    assert(url.port);
    await run(url);
  } finally {
    lines.close();
    server.kill();
    const force = setTimeout(() => server.kill('SIGKILL'), 3000);
    try { await exit; } finally { clearTimeout(force); }
  }
}

export async function request(url, path, headers, data, status) {
  const res = await fetch(new URL('/api/'+path, url), {
    method: data ? 'POST' : 'GET',
    headers: {'Content-Type':'application/json', ...headers},
    body: JSON.stringify(data), signal: AbortSignal.timeout(10000)
  });
  const payload = await res.text();
  assert([status].flat().includes(res.status), path+' got '+res.status+', expected '+status);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  return res.status === 422 ? null : JSON.parse(payload);
}
