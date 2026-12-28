"""Black-box cache isolation across clean process starts."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
import urllib.request

CONFIG=dict(board=["2c","5d","8s","Jh","Kc"],oop=["AsAd","7h6h"],ip=["QcQd"],
            pot=100,stack=200,bets=[50],iterations=100,collect_curve=True)


class Cache(unittest.TestCase):
    def query(self, cache, config):
        transport=urllib.request.build_opener(urllib.request.ProxyHandler({}))
        exe=Path(os.environ.get("POKERLAB_BIN","target/release/pokerlab"+(".exe" if os.name=="nt" else "")))
        proc=subprocess.Popen([str(exe.resolve()),"--bind","127.0.0.1:0"],text=True,stdout=subprocess.PIPE,
                              env={**os.environ,"POKERLAB_CACHE":cache})
        try:
            url=proc.stdout.readline().split()[1]+"/api/jobs"
            request=urllib.request.Request(url,json.dumps(config).encode(),{"Content-Type":"application/json"})
            with transport.open(request,timeout=4) as response:
                path=url+"/"+json.load(response)["id"]
            for _ in range(150):
                with transport.open(path,timeout=4) as response:
                    result=json.load(response)
                if result["status"]=="done":
                    return result
                self.assertNotEqual(result["status"],"error")
                time.sleep(.02)
            self.fail("Timed out")
        finally:
            proc.terminate()
            proc.wait(timeout=10)
            proc.stdout.close()

    def test_cold_warm_corrupt_and_changed_tree(self):
        with tempfile.TemporaryDirectory() as d:
            cold=self.query(d,CONFIG)
            warm=self.query(d,CONFIG)
            self.assertEqual((cold["source"],warm["source"]),("cpu","disk"))
            self.assertEqual(cold["result"],warm["result"])
            self.assertEqual(warm["result"]["curve"][-1]["gap"],warm["result"]["gap"])
            file,=Path(d).glob("study-*.json")
            file.write_text("[")
            self.assertEqual(self.query(d,CONFIG)["source"],"cpu")
            self.assertEqual(self.query(d,dict(CONFIG,stack=300))["source"],"cpu")

if __name__=="__main__":
    unittest.main(verbosity=2)
