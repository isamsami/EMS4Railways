"""
Railway digital twin simulation loop, driven by config.json.

One train travels along one track segment, from Station A to Station B.
Evaluates Utility Grid vs. SMR Microgrid performance side-by-side using
a unified, polymorphic PowerSource class structure.

Features:
- Checks for Zenoh connection first; gracefully falls back to Ditto or local terminal mode.
- Continuous infinite simulation loop (resets position upon reaching end of track segment).
- Live hot-reloading of config.json during execution.

Requires: pip install requests --break-system-packages
"""

import json
import os
import time

import requests

try:
    import zenoh
except ImportError:
    zenoh = None

CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
_LAST_CONFIG_MTIME = 0


def load_config(path=CONFIG_PATH):
    """Load config.json safely."""
    with open(path, "r") as f:
        return json.load(f)


def check_and_reload_config():
    """Hot-reload config.json if the file has been modified on disk."""
    global CONFIG, _LAST_CONFIG_MTIME
    try:
        mtime = os.path.getmtime(CONFIG_PATH)
        if mtime != _LAST_CONFIG_MTIME:
            CONFIG = load_config()
            _LAST_CONFIG_MTIME = mtime
            print("\n[config] Detected live changes in config.json — Reloaded settings successfully!")
            return True
    except Exception as e:
        print(f"  [warning] Couldn't reload config.json: {e}")
    return False


# Initial Config Load
CONFIG = load_config()
_LAST_CONFIG_MTIME = os.path.getmtime(CONFIG_PATH)

# ---- Ditto & Zenoh connection globals ----
DITTO_BASE_URL = CONFIG["ditto"]["base_url"]
DITTO_AUTH = (CONFIG["ditto"]["auth_username"], CONFIG["ditto"]["auth_password"])
DITTO_AVAILABLE = False

ZENOH_ACTIVE = False
ZENOH_KEY_PREFIX = CONFIG["zenoh"]["key_prefix"]
ZENOH_SESSION = None


class Train:
    def __init__(self, segment_length_km):
        self.position_km = 0.0
        self.speed_kmh = 0.0
        self.mode = "accelerating"
        self.segment_length_km = segment_length_km

    def update_mode(self, max_speed_kmh, brake_ms2):
        distance_remaining = self.segment_length_km - self.position_km
        braking_distance_km = (self.speed_kmh ** 2) / (2 * brake_ms2 * 3600 ** 2 / 1000)

        if distance_remaining <= braking_distance_km and self.speed_kmh > 0:
            self.mode = "braking"
        elif self.speed_kmh >= max_speed_kmh:
            self.mode = "cruising"
        elif self.mode != "braking":
            self.mode = "accelerating"

    def step(self, dt, max_speed_kmh, accel_ms2, brake_ms2):
        speed_ms = self.speed_kmh / 3.6

        if self.mode == "accelerating":
            speed_ms += accel_ms2 * dt
        elif self.mode == "braking":
            speed_ms -= brake_ms2 * dt

        speed_ms = max(0.0, min(speed_ms, max_speed_kmh / 3.6))
        self.speed_kmh = speed_ms * 3.6
        self.position_km += speed_ms * dt / 1000.0

    def power_draw_kw(self, p_accel, p_cruise, p_brake):
        if self.mode == "accelerating":
            return p_accel
        elif self.mode == "cruising":
            return p_cruise
        elif self.mode == "braking":
            return p_brake
        return 0.0

    def reset(self):
        """Reset train state for the next trip loop."""
        self.position_km = 0.0
        self.speed_kmh = 0.0
        self.mode = "accelerating"


class PowerSource:
    """Unified Base Class representing any energy asset (Grid, SMR, Battery, etc.)."""
    def __init__(self, key_name, config_dict):
        self.key_name = key_name
        self.update_from_config(config_dict)

        # Operational metrics state
        self.peak_demand_kw = 0.0
        self.shortfall_seconds = 0.0
        self.max_shortfall_kw = 0.0
        self.last_shortfall_kw = 0.0

    def update_from_config(self, config_dict):
        """Update source properties dynamically from reloaded config."""
        self.thing_id = config_dict["thing_id"]
        self.name = config_dict.get("name", self.key_name.upper())
        self.source_type = config_dict.get("source_type", "generic")
        self.capacity_kw = config_dict["available_capacity_kw"]
        self.kwh_rate = config_dict.get("kwh_rate", 0.0)
        self.demand_charge_per_kw = config_dict.get("demand_charge_per_kw", 0.0)
        self.thermal_ratio = config_dict.get("thermal_coproduct_ratio", 0.0)

    def process_demand(self, demand_kw, dt):
        self.peak_demand_kw = max(self.peak_demand_kw, demand_kw)
        self.last_shortfall_kw = max(demand_kw - self.capacity_kw, 0.0)

        if self.last_shortfall_kw > 0:
            self.max_shortfall_kw = max(self.max_shortfall_kw, self.last_shortfall_kw)
            self.shortfall_seconds += dt

    def get_thermal_coproduct_kw(self):
        return self.capacity_kw * self.thermal_ratio

    def calculate_cost(self, total_kwh):
        energy_cost = total_kwh * self.kwh_rate
        demand_penalty = self.peak_demand_kw * self.demand_charge_per_kw
        return {
            "energy_cost": energy_cost,
            "demand_penalty": demand_penalty,
            "total_cost": energy_cost + demand_penalty
        }

    def push_to_ditto(self):
        payload = {
            "supply": {
                "properties": {
                    "sourceName": self.name,
                    "sourceType": self.source_type,
                    "availableCapacityKw": round(self.capacity_kw, 3),
                    "currentShortfallKw": round(self.last_shortfall_kw, 3),
                    "peakDemandKw": round(self.peak_demand_kw, 3),
                    "demandChargePenaltyRate": self.demand_charge_per_kw,
                    "thermalCoproductKw": round(self.get_thermal_coproduct_kw(), 3),
                    "status": "constrained" if self.last_shortfall_kw > 0 else "optimal"
                }
            }
        }
        _put_features(self.thing_id, payload)


def push_train_to_ditto(train, segment_thing_id, accel_ms2, power_kw, cumulative_energy_kwh):
    payload = {
        "position": {
            "properties": {
                "trackSegmentId": segment_thing_id,
                "distanceKm": round(train.position_km, 3),
                "direction": "eastbound",
            }
        },
        "motion": {
            "properties": {
                "speedKmh": round(train.speed_kmh, 3),
                "accelerationMs2": accel_ms2 if train.mode == "accelerating" else 0,
                "operatingMode": train.mode,
            }
        },
        "energy": {
            "properties": {
                "instantPowerKw": round(power_kw, 3),
                "cumulativeEnergyKwh": round(cumulative_energy_kwh, 3),
                "regenBrakingActive": power_kw < 0,
            }
        },
    }
    _put_features(CONFIG["train"]["thing_id"], payload)


def push_substation_to_ditto(substation_thing_id, power_kw):
    """Mirror the train's draw onto the substation's current load."""
    payload = {
        "load": {
            "properties": {
                "currentLoadKw": round(max(power_kw, 0.0), 3),
            }
        }
    }
    _put_features(substation_thing_id, payload)


def _zenoh_key_for(thing_id):
    """railway:train-001 -> railway/train-001/state"""
    short_id = thing_id.split(":", 1)[-1]
    return f"{ZENOH_KEY_PREFIX}/{short_id}/state"


def _put_features(thing_id, payload):
    global ZENOH_ACTIVE, DITTO_AVAILABLE

    # 1. Try Zenoh first if active
    if ZENOH_ACTIVE and ZENOH_SESSION is not None:
        try:
            ZENOH_SESSION.put(_zenoh_key_for(thing_id), json.dumps(payload))
            return
        except Exception as e:
            print(f"\n[warning] Lost Zenoh connection ({e}). Switching to local terminal mode.\n")
            ZENOH_ACTIVE = False
            return

    # 2. Try direct Ditto HTTP if available
    if DITTO_AVAILABLE:
        try:
            response = requests.put(
                f"{DITTO_BASE_URL}/{thing_id}/features",
                auth=DITTO_AUTH,
                json=payload,
                timeout=2,
            )
            response.raise_for_status()
        except requests.exceptions.RequestException as e:
            print(f"\n[warning] Lost Ditto connection ({e}). Switching to local terminal mode.\n")
            DITTO_AVAILABLE = False


def initialize_connections():
    """Check Zenoh first; fall back to Ditto HTTP, or run offline in terminal."""
    global ZENOH_ACTIVE, ZENOH_SESSION, DITTO_AVAILABLE

    print("--- Checking Telemetry Connections ---")

    # Step 1: Check Zenoh first
    if CONFIG.get("zenoh", {}).get("enabled", False):
        if zenoh is None:
            print("[warning] 'zenoh.enabled' is true, but 'eclipse-zenoh' is not installed.")
        else:
            try:
                ZENOH_SESSION = zenoh.open(zenoh.Config())
                ZENOH_ACTIVE = True
                print(f"[ok] Zenoh connected! Publishing under '{ZENOH_KEY_PREFIX}/**'.\n")
                return
            except Exception as e:
                print(f"[warning] Couldn't connect to Zenoh: {e}")

    # Step 2: Fallback check for direct Ditto connection
    train_id = CONFIG["train"]["thing_id"]
    try:
        response = requests.get(
            f"{DITTO_BASE_URL}/{train_id}",
            auth=DITTO_AUTH,
            timeout=2,
        )
        response.raise_for_status()
        DITTO_AVAILABLE = True
        print(f"[ok] Connected directly to Ditto — found '{train_id}'. Live updates enabled.\n")
        return
    except requests.exceptions.RequestException as e:
        DITTO_AVAILABLE = False
        print(f"[warning] Couldn't reach Ditto either: {e}")

    # Step 3: Neither connected — continue locally in terminal
    print("[info] No external telemetry connection found. Running simulation locally in terminal.\n")

def print_table_header(power_sources):
    """Print clean column titles right under the main banner."""
    header = (
        f"{'TRIP':<7} | {'TIME':>7} | {'MODE':>12} | "
        f"{'SPEED':>10} | {'POSITION':>10} | {'POWER DRAW':>11}"
    )
    for ps in power_sources.values():
        col_title = f"{ps.key_name.upper()} SHORTFALL"
        header += f" | {col_title:>15}"
    print(header)
    print("-" * len(header))

def run_continuous_simulation():
    initialize_connections()

    segment_length_km = CONFIG["track_segment"]["length_km"]
    train = Train(segment_length_km)

    # Initialize Power Sources
    power_sources = {
        key_name: PowerSource(key_name, source_cfg)
        for key_name, source_cfg in CONFIG["power_sources"].items()
    }

    trip_count = 1
    elapsed_seconds = 0.0
    cumulative_energy_kwh = 0.0

    print("==================================================================")
    print("          CONTINUOUS RAILWAY SIMULATION STARTED          ")
    print("==================================================================\n")

    if CONFIG["simulation"]["print_locally"]:
        print_table_header(power_sources)
        
    try:
        while True:  # Infinite Continuous Loop
            # 1. Check for live config edits
            if check_and_reload_config():
                segment_length_km = CONFIG["track_segment"]["length_km"]
                train.segment_length_km = segment_length_km

                # Update power sources dynamically
                for key_name, source_cfg in CONFIG["power_sources"].items():
                    if key_name in power_sources:
                        power_sources[key_name].update_from_config(source_cfg)
                    else:
                        power_sources[key_name] = PowerSource(key_name, source_cfg)

            # Read parameters dynamically from CONFIG
            dt = CONFIG["simulation"]["dt_seconds"]
            max_speed = CONFIG["train"]["max_speed_kmh"]
            accel_ms2 = CONFIG["train"]["accel_ms2"]
            brake_ms2 = CONFIG["train"]["brake_ms2"]
            p_accel = CONFIG["train"]["power_accel_kw"]
            p_cruise = CONFIG["train"]["power_cruise_kw"]
            p_brake = CONFIG["train"]["power_brake_kw"]

            # 2. Physics Step
            train.update_mode(max_speed, brake_ms2)
            train.step(dt, max_speed, accel_ms2, brake_ms2)

            power_kw = train.power_draw_kw(p_accel, p_cruise, p_brake)
            demand_kw = max(power_kw, 0.0)
            cumulative_energy_kwh += power_kw * (dt / 3600.0)
            elapsed_seconds += dt

            # 3. Process Demand for Power Sources
            for ps in power_sources.values():
                ps.process_demand(demand_kw, dt)
                ps.push_to_ditto()

            # 4. Push Train & Substation Telemetry
            push_train_to_ditto(train, CONFIG["track_segment"]["thing_id"], accel_ms2, power_kw, cumulative_energy_kwh)
            push_substation_to_ditto(CONFIG["substation"]["thing_id"], power_kw)

            # 5. Output line to terminal
            if CONFIG["simulation"]["print_locally"]:
                row = f"Trip {trip_count:02d} | t:{elapsed_seconds:6.0f}s | {train.mode:>12} | {train.speed_kmh:6.1f} km/h | pos:{train.position_km:6.2f}km | P:{power_kw:7.1f}kW"
                for ps in power_sources.values():
                    row += f" | {ps.key_name}_short:{ps.last_shortfall_kw:6.1f}kW"
                print(row)

            # 6. Reset loop when train completes segment
            if train.position_km >= segment_length_km:
                print(f"\n--- [Trip {trip_count} Complete at {train.position_km:.2f} km] Resetting position for next loop... ---\n")
                train.reset()
                trip_count += 1

            # 7. Real-Time Pacing
            if CONFIG["simulation"]["real_time_pacing"]:
                time.sleep(CONFIG["simulation"]["sleep_seconds"])

    except KeyboardInterrupt:
        print("\nSimulation stopped by user.")

    finally:
        if ZENOH_SESSION is not None:
            ZENOH_SESSION.close()


if __name__ == "__main__":
    run_continuous_simulation()