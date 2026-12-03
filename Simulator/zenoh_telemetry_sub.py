"""
Live Zenoh Telemetry Subscriber for Demo (`zenoh_telemetry_subscriber.py`)
Subscribes to 'railway/**' and prints formatted live telemetry & commands.
"""

from datetime import datetime
import json
import os
import time
import zenoh

CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")


def get_key_prefix():
    try:
        with open(CONFIG_PATH, "r") as f:
            return json.load(f)["zenoh"]["key_prefix"]
    except Exception:
        return "railway"


def on_sample(sample):
    key = str(sample.key_expr)
    ts = datetime.now().strftime("%H:%M:%S")

    try:
        data = json.loads(bytes(sample.payload).decode("utf-8"))
    except Exception:
        print(f"[{ts}] {key} -> <non-JSON payload>")
        return

    if key.endswith("/train-001/state"):
        pos = data.get("position", {}).get("properties", {})
        mot = data.get("motion", {}).get("properties", {})
        eng = data.get("energy", {}).get("properties", {})
        print(
            f"[{ts}] TRAIN | "
            f"Scen: {str(eng.get('scenario', 'live')).upper():<4} | "
            f"Pos: {pos.get('distanceKm', 0):6.2f} km ({pos.get('progressPct', 0):4.1f}%) | "
            f"Spd: {mot.get('speedKmh', 0):5.1f} km/h | "
            f"Mode: {str(mot.get('operatingMode', '')).upper():<12} | "
            f"Pwr: {eng.get('instantPowerKw', 0):7.1f} kW"
        )
    elif key.endswith("/source-smr-01/state"):
        out = data.get("output", {}).get("properties", {})
        print(
            f"[{ts}] SMR   | "
            f"Cap: {out.get('electricalCapacityKw', 0):6.0f} kWe | "
            f"Load: {out.get('allocatedLoadKw', 0):6.1f} kW | "
            f"Thermal: {out.get('thermalOutputMwt', 0):5.1f} MWt | "
            f"Status: {str(out.get('status', '')).upper()}"
        )
    elif key.endswith("/source-grid-01/state"):
        out = data.get("output", {}).get("properties", {})
        print(
            f"[{ts}] GRID  | "
            f"Cap: {out.get('feederCapacityKw', 0):6.0f} kW  | "
            f"Load: {out.get('allocatedLoadKw', 0):6.1f} kW | "
            f"Shortfall: {out.get('shortfallKw', 0):5.1f} kW | "
            f"Status: {str(out.get('status', '')).upper()}"
        )
    elif key.endswith("/command"):
        print(f"\n[{ts}] >>> COMMAND on '{key}': {json.dumps(data)}\n")
    else:
        print(f"[{ts}] {key} -> {json.dumps(data)}")


def main():
    prefix = get_key_prefix()
    topic = f"{prefix}/**"

    print("==================================================================")
    print("   RED DEER RAILWAY — LIVE ZENOH TELEMETRY SUBSCRIBER")
    print("==================================================================")
    print(f"Listening on: '{topic}' (Ctrl+C to stop)\n")

    session = zenoh.open(zenoh.Config())
    sub = session.declare_subscriber(topic, on_sample)

    try:
        while True:
            time.sleep(0.5)
    except KeyboardInterrupt:
        print("\nSubscriber stopped.")
    finally:
        sub.undeclare()
        session.close()


if __name__ == "__main__":
    main()