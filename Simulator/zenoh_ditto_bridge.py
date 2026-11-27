"""
Zenoh-to-Eclipse Ditto Bridge + Browser REST Gateway (`zenoh_ditto_bridge.py`)

Features:
1. Subscribes to all railway telemetry on Zenoh ('railway/**/state') and forwards
   updates to Eclipse Ditto's REST API (auto-creating Things on 404).
2. Runs a lightweight CORS-enabled HTTP gateway on http://localhost:8090 so the
   browser dashboard can:
   - POST telemetry into Zenoh ('POST /railway/train-001/state')
   - GET the latest cached Zenoh telemetry ('GET /state') without Ditto CORS issues
3. Logs Ditto connection drops ONLY ONCE until Ditto recovers.
"""
"""
Zenoh-to-Eclipse Ditto Bridge + Browser REST Gateway (`zenoh_ditto_bridge.py`)

Aligned with:
- railway:train-001
- railway:source-smr-01
- railway:source-grid-01
- Policy: railway:default-policy

Features:
- Logs Ditto connection drops and HTTP warnings ONLY ONCE until state changes or recovers.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import threading
import time
import requests
import zenoh

CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")


def load_config(path=CONFIG_PATH):
    with open(path, "r") as f:
        return json.load(f)


CONFIG = load_config()

DITTO_BASE_URL = CONFIG["ditto"]["base_url"]
DITTO_AUTH = (CONFIG["ditto"]["auth_username"], CONFIG["ditto"]["auth_password"])
ZENOH_KEY_PREFIX = CONFIG["zenoh"]["key_prefix"]
THING_NAMESPACE = CONFIG["train"]["thing_id"].split(":", 1)[0]
DEFAULT_POLICY_ID = f"{THING_NAMESPACE}:default-policy"
GATEWAY_PORT = 8090

# State & Warning Deduplication Tracking
DITTO_REACHABLE = None
ACTIVE_WARNINGS = {}  # { warning_key: last_message_str }
LATEST_ZENOH_STATE = {}
STATE_LOCK = threading.Lock()


def log_warning_once(warning_key, message):
    """Print a warning only the first time it occurs (or if the error message changes)."""
    if ACTIVE_WARNINGS.get(warning_key) != message:
        ACTIVE_WARNINGS[warning_key] = message
        print(f"\n[warning] {message}")
        print("          (Suppressing duplicate warnings until resolved...)\n")


def clear_warning(warning_key, recovery_message=None):
    """Clear a tracked warning once resolved and optionally print a single recovery note."""
    if warning_key in ACTIVE_WARNINGS:
        del ACTIVE_WARNINGS[warning_key]
        if recovery_message:
            print(f"[ok] {recovery_message}")


def forward_to_ditto(short_id, features_payload):
    """Send feature updates to Eclipse Ditto; auto-create Thing with railway:default-policy if 404."""
    global DITTO_REACHABLE

    thing_id = f"{THING_NAMESPACE}:{short_id}"
    features_url = f"{DITTO_BASE_URL}/{thing_id}/features"

    try:
        response = requests.put(features_url, auth=DITTO_AUTH, json=features_payload, timeout=2)

        if response.status_code == 404:
            thing_url = f"{DITTO_BASE_URL}/{thing_id}"
            full_thing = {
                "thingId": thing_id,
                "policyId": DEFAULT_POLICY_ID,
                "attributes": {"createdBy": "zenoh-ditto-bridge"},
                "features": features_payload,
            }
            response = requests.put(thing_url, auth=DITTO_AUTH, json=full_thing, timeout=2)

        # Ditto network connection succeeded
        if DITTO_REACHABLE is not True:
            DITTO_REACHABLE = True
            clear_warning("ditto_connection")
            print(f"[ok] Connected to Ditto — forwarding Zenoh updates (HTTP {response.status_code}).")

        # Check HTTP status per entity (deduplicated)
        status_key = f"http_status:{thing_id}"
        if response.status_code not in (200, 201, 204):
            log_warning_once(
                status_key,
                f"Ditto returned HTTP {response.status_code} for '{thing_id}': {response.text}",
            )
        else:
            clear_warning(status_key, f"Ditto updates for '{thing_id}' recovered (HTTP {response.status_code}).")

    except requests.exceptions.RequestException as e:
        if DITTO_REACHABLE is not False:
            DITTO_REACHABLE = False
        log_warning_once(
            "ditto_connection",
            f"Failed to reach Ditto ({e}). Zenoh gateway remains active.",
        )


def on_zenoh_sample(sample):
    """Receive any Zenoh telemetry sample, cache it for the UI, and push to Ditto."""
    key_expr = str(sample.key_expr)
    parts = key_expr.split("/")
    if len(parts) < 3:
        return

    short_id = parts[1]
    decode_key = f"decode:{key_expr}"

    try:
        payload = json.loads(bytes(sample.payload).decode("utf-8"))
        clear_warning(decode_key)
    except Exception as e:
        log_warning_once(decode_key, f"Failed to decode JSON payload on '{key_expr}': {e}")
        return

    with STATE_LOCK:
        LATEST_ZENOH_STATE[short_id] = {
            "timestamp": time.time(),
            "source": payload.get("_source", "zenoh-peer"),
            "features": payload,
        }

    ditto_features = {k: v for k, v in payload.items() if not k.startswith("_")}
    forward_to_ditto(short_id, ditto_features)


def start_browser_gateway(session):
    """HTTP-to-Zenoh bridge so the webpage publishes & reads through Zenoh."""

    class BrowserZenohHandler(BaseHTTPRequestHandler):
        def _send_json(self, code, data_dict):
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()
            self.wfile.write(json.dumps(data_dict).encode("utf-8"))

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def do_GET(self):
            if self.path == "/state":
                with STATE_LOCK:
                    snapshot = {
                        "zenohConnected": True,
                        "dittoReachable": bool(DITTO_REACHABLE),
                        "entities": LATEST_ZENOH_STATE,
                    }
                self._send_json(200, snapshot)
            else:
                self._send_json(404, {"error": "Unknown endpoint"})

        def do_POST(self):
            content_length = int(self.headers.get("Content-Length", 0))
            raw_body = self.rfile.read(content_length)
            zenoh_key = self.path.lstrip("/")

            if not zenoh_key:
                self._send_json(400, {"error": "Missing Zenoh key path"})
                return

            try:
                parsed = json.loads(raw_body.decode("utf-8"))
                session.put(zenoh_key, json.dumps(parsed))
                self._send_json(200, {"status": "published", "key": zenoh_key})
            except Exception as e:
                self._send_json(400, {"error": str(e)})

        def log_message(self, format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", GATEWAY_PORT), BrowserZenohHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    print(f"Browser <-> Zenoh Gateway:  'http://localhost:{GATEWAY_PORT}'\n")


def run_bridge():
    subscription_topic = f"{ZENOH_KEY_PREFIX}/**/state"

    print("==================================================================")
    print("   ZENOH MIDDLEWARE <-> ECLIPSE DITTO BRIDGE STARTED")
    print("==================================================================")
    print(f"Subscribing to Zenoh topic: '{subscription_topic}'")
    print(f"Forwarding to Ditto URL:    '{DITTO_BASE_URL}'")

    session = zenoh.open(zenoh.Config())
    subscriber = session.declare_subscriber(subscription_topic, on_zenoh_sample)
    start_browser_gateway(session)

    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        print("\nBridge stopped by user.")
    finally:
        subscriber.undeclare()
        session.close()


if __name__ == "__main__":
    run_bridge()