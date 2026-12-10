import sys, json, uuid, urllib.request, urllib.error
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request

ACCT = "3e31991473d8b95eba85db05868a5ae2"
BASE = "https://api.cloudflare.com/client/v4"
SCRIPT = "fce-forms"

worker_js = open("/home/hatch/workspace/flagler-coastal/fce-forms/worker.js", "rb").read()
metadata = {
    "main_module": "worker.js",
    "compatibility_date": "2024-11-01",
    "bindings": [
        {"name": "QUOTES", "type": "kv_namespace", "namespace_id": "7c84f17f2ee54af59010a2589b2e821a"}
    ],
}
boundary = "----cfscript" + uuid.uuid4().hex
parts = []
parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n".encode() + json.dumps(metadata).encode() + b"\r\n")
parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"worker.js\"; filename=\"worker.js\"\r\nContent-Type: application/javascript+module\r\n\r\n".encode() + worker_js + b"\r\n")
parts.append(f"--{boundary}--\r\n".encode())
body = b"".join(parts)

req = urllib.request.Request(f"{BASE}/accounts/{ACCT}/workers/scripts/{SCRIPT}", data=body, method="PUT")
req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
add_surrogate_to_request(req, "custom.cloudflare-workers", allowed_hosts=["api.cloudflare.com"])
try:
    with urllib.request.urlopen(req, timeout=120) as r:
        resp = json.loads(r.read().decode())
        print("deploy:", r.status, resp.get("success"), json.dumps(resp.get("errors") or "")[:300])
except urllib.error.HTTPError as e:
    print("deploy HTTPError:", e.code, e.read().decode()[:400])
