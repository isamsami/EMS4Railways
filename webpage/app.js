/**
 * Red Deer Railway Digital Twin Controller (Single-Train Zenoh + Simulink S1/S3 Edition)
 * - Publishes live twin state through the Zenoh REST Gateway (http://localhost:8090)
 * - Live mode: calibrated to Scenario 1 (Xe-100 80 MWe / 200 MWt SMR, 8 MW traction, 70% regen)
 * - Scenario 1 & Scenario 3: play back 20-min Simulink CSV runs directly in the browser
 */

const ZENOH_CONFIG = {
  gatewayUrl: "http://localhost:8090",
  trainTopic: "railway/train-001/state",
  trainCommandTopic: "railway/train-001/command",
  smrTopic: "railway/source-smr-01/state",
  gridTopic: "railway/source-grid-01/state",
};

const SCENARIO_CSV_PATHS = {
  s1: "../data/PCTP_S1_20min_SIMULINK_ACTUAL_ZENOH.csv",
  s3: "../data/PCTP_S3_20min_SIMULINK_ACTUAL_ZENOH.csv",
};

// S1-calibrated single-train & Xe-100 plant constants
const S1_DEFAULTS = {
  maxSpeedKmh: 160.0,
  accelPowerKw: 8000.0,   // 8 MW peak traction
  cruisePowerKw: 4000.0,  // 4 MW steady cruise
  regenPowerKw: -5600.0,  // 70% regenerative braking
  smrTotalKw: 80000,      // 80 MWe Xe-100
  smrLocalCapKw: 10000,   // 10 MW local Red Deer TSS allocation
  smrThermalMwt: 200.0,   // 200 MWt nominal
  gridCapKw: 3600,        // 3.6 MW S1 utility feeder baseline
};

const state = {
  zenohConnected: false,
  dittoReachable: false,
  isScrubbingPosition: false,

  segmentLengthKm: 300.0,
  positionKm: 0.0,
  speedKmh: 0.0,
  maxSpeedKmh: S1_DEFAULTS.maxSpeedKmh,
  simTimeScale: 10, // Matches default active "10x" button in index.html
  mode: "accelerating",
  powerKw: 0.0,
  cumulativeKwh: 0.0,
  regenRecoveredKwh: 0.0,

  // Interactive Energy Controls (calibrated to S1)
  activeSource: "smr", // 'smr' | 'grid' | 'dual'
  powerMultiplier: 1.0,
  smrCapacityKw: S1_DEFAULTS.smrTotalKw,
  gridCapacityKw: S1_DEFAULTS.gridCapKw,
  shortfallKw: 0.0,
  smrTripped: false,
  manualSmrTrip: false,
  smrThermalMwt: S1_DEFAULTS.smrThermalMwt,

  // Scenario, Clock & Simulink CSV State
  activeScenario: "live", // 'live' | 's1' | 's2' | 's3'
  csvCache: {}, // { s1: [...], s3: [...] }
  simElapsedSec: 0.0,
  tssMetrics: null,
};

const scene3D = new RailwayScene3D("canvas-container");

function formatSimTime(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

// ---- Camera Preset Bindings ----
document.querySelectorAll(".cam-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".cam-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    scene3D.setCameraPreset(btn.dataset.cam);
  });
});

// ---- Interactive Corridor Position Slider & Waypoints ----
const posSlider = document.getElementById("slider-position");

posSlider.addEventListener("mousedown", () => {
  state.isScrubbingPosition = true;
});
posSlider.addEventListener("touchstart", () => {
  state.isScrubbingPosition = true;
});

posSlider.addEventListener("input", (e) => {
  setTrainPosition(parseFloat(e.target.value));
});

const finishScrub = () => {
  if (state.isScrubbingPosition) {
    state.isScrubbingPosition = false;
    publishPositionCommandToZenoh(state.positionKm);
  }
};
posSlider.addEventListener("mouseup", finishScrub);
posSlider.addEventListener("touchend", finishScrub);

document.querySelectorAll(".waypoint-btn[data-km]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const targetKm = parseFloat(btn.dataset.km);
    setTrainPosition(targetKm);
    publishPositionCommandToZenoh(targetKm);
  });
});

function getScenarioMaxTime() {
  const rows = state.csvCache[state.activeScenario];
  if (rows && rows.length > 0) {
    return rows[rows.length - 1].time_s || 1200;
  }
  return 1200;
}

function setTrainPosition(km) {
  state.positionKm = Math.max(0, Math.min(km, state.segmentLengthKm));

  if (isCsvScenario()) {
    // Lock scenario clock to corridor position (0 km = 00:00, 300 km = 20:00)
    const maxTime = getScenarioMaxTime();
    state.simElapsedSec = (state.positionKm / state.segmentLengthKm) * maxTime;
    applyCsvRowAtTime(state.simElapsedSec, 0);
  } else {
    // In Live / S2 physics, sync clock to estimated travel time at current max speed
    state.simElapsedSec = (state.positionKm / Math.max(state.maxSpeedKmh, 1)) * 3600;
    if (state.positionKm < state.segmentLengthKm - 5.0 && state.mode === "braking") {
      state.mode = state.speedKmh < state.maxSpeedKmh ? "accelerating" : "cruising";
    }
  }
}

// ---- Apply Simulink CSV Row at a Specific Timestamp ----
function applyCsvRowAtTime(elapsedSec, dt = 0) {
  const rows = state.csvCache[state.activeScenario];
  if (!rows || rows.length === 0) return;

  const idx = Math.max(0, Math.min(Math.floor(elapsedSec), rows.length - 1));
  const row = rows[idx];

  const loadKw = (row.railway_load_MW || 0) * 1000 * state.powerMultiplier;
  state.powerKw = loadKw;

  const targetSpeed =
    loadKw < -100
      ? Math.max(40, state.maxSpeedKmh * 0.55)
      : loadKw > 500
        ? Math.min(state.maxSpeedKmh, state.maxSpeedKmh * (0.75 + Math.min(loadKw / 20000, 0.25)))
        : 0;

  if (dt > 0) {
    state.speedKmh += (targetSpeed - state.speedKmh) * Math.min(dt * 0.5, 1.0);
    if (loadKw >= 0) state.cumulativeKwh += loadKw * (dt / 3600);
    else state.regenRecoveredKwh += Math.abs(loadKw) * (dt / 3600);
  } else {
    // Immediate snap when scrubbing position/time
    state.speedKmh = targetSpeed;
  }

  if (loadKw < -50) state.mode = "braking";
  else if (loadKw > 4000) state.mode = "accelerating";
  else if (loadKw > 500) state.mode = "cruising";
  else state.mode = "station dwell";

  const csvSmrKw = (row.smr_total_MW ?? 80) * 1000;
  const isTripped = state.manualSmrTrip || csvSmrKw <= 0;
  const smrTotalKw = isTripped ? 0 : csvSmrKw;

  state.smrTripped = isTripped;
  state.smrCapacityKw = Math.round(smrTotalKw);
  state.smrThermalMwt = (smrTotalKw / S1_DEFAULTS.smrTotalKw) * S1_DEFAULTS.smrThermalMwt;
  document.getElementById("slider-smr-cap").value = state.smrCapacityKw;
  document.getElementById("lbl-smr-cap").textContent = isTripped
    ? "0 kWe (TRIPPED)"
    : `${state.smrCapacityKw.toLocaleString()} kWe`;

  state.tssMetrics = {
    smrLocalKw: isTripped ? 0 : (row.smr_local_MW ?? 10) * 1000,
    gridKw: (row.grid_MW ?? 0) * 1000,
    flySoc: row.flywheel_SOC_percent ?? 80.0,
    battSoc: row.battery_SOC_percent ?? 80.0,
    unservedKw: (row.unserved_MW ?? 0) * 1000,
    exportKw: (row.export_MW ?? 0) * 1000,
  };
}

// ---- Load & Parse Simulink Scenario CSV (S1 / S3) ----
async function ensureScenarioCsvLoaded(scenarioKey) {
  const path = SCENARIO_CSV_PATHS[scenarioKey];
  if (!path) return null;
  if (state.csvCache[scenarioKey]) return state.csvCache[scenarioKey];

  try {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const lines = text.trim().split(/\r?\n/);
    if (lines.length < 2) return null;

    const headers = lines[0].split(",").map((h) => h.trim());
    state.csvCache[scenarioKey] = lines.slice(1).map((line) => {
      const vals = line.split(",");
      const row = {};
      headers.forEach((h, idx) => {
        row[h] = h === "scenario" ? vals[idx] : parseFloat(vals[idx]);
      });
      return row;
    });
    return state.csvCache[scenarioKey];
  } catch (err) {
    console.warn(`Could not load ${path}:`, err);
    return null;
  }
}

// ---- Scenario & SMR Trip/Restore Controls ----
const SCENARIO_PRESETS = {
  live: { label: "Live Physics (S1 Calibrated)", source: "smr", smrCap: 80000, gridCap: 3600, mult: 1.0, tripped: false },
  s1:   { label: "S1: Simulink 20-Min Run", source: "smr", smrCap: 80000, gridCap: 3600, mult: 1.0, tripped: false },
  s2:   { label: "S2: Peak Hybrid Load", source: "dual", smrCap: 80000, gridCap: 6000, mult: 1.5, tripped: false },
  s3:   { label: "S3: Peak + SMR Outage (10:00)", source: "dual", smrCap: 80000, gridCap: 10500, mult: 1.0, tripped: false },
};

function isCsvScenario(key = state.activeScenario) {
  return Boolean(SCENARIO_CSV_PATHS[key]);
}

function applyPreset(preset) {
  state.activeSource = preset.source;
  document.querySelectorAll(".source-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.source === preset.source);
  });

  state.manualSmrTrip = preset.tripped;
  state.smrTripped = preset.tripped;
  state.smrCapacityKw = preset.smrCap;
  state.smrThermalMwt = (preset.smrCap / S1_DEFAULTS.smrTotalKw) * S1_DEFAULTS.smrThermalMwt;
  document.getElementById("slider-smr-cap").value = preset.smrCap;
  document.getElementById("lbl-smr-cap").textContent =
    preset.tripped ? "0 kWe (TRIPPED)" : `${preset.smrCap.toLocaleString()} kWe`;

  state.gridCapacityKw = preset.gridCap;
  document.getElementById("slider-grid-cap").value = preset.gridCap;
  document.getElementById("lbl-grid-cap").textContent = `${preset.gridCap.toLocaleString()} kW`;

  state.powerMultiplier = preset.mult;
  document.getElementById("slider-power").value = preset.mult;
  const peakKw = Math.round(S1_DEFAULTS.accelPowerKw * preset.mult);
  document.getElementById("lbl-power-mult").textContent =
    `${preset.mult.toFixed(1)}x (${peakKw.toLocaleString()} kW peak)`;
}

document.querySelectorAll(".scenario-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    document.querySelectorAll(".scenario-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");

    const key = btn.dataset.scenario;
    const preset = SCENARIO_PRESETS[key] || SCENARIO_PRESETS.live;
    state.activeScenario = key;
    state.simElapsedSec = 0.0;
    document.getElementById("lbl-scenario").textContent = preset.label;

    if (isCsvScenario(key)) {
      await ensureScenarioCsvLoaded(key);
      state.positionKm = 0.0;
      state.cumulativeKwh = 0.0;
      state.regenRecoveredKwh = 0.0;
    } else {
      state.tssMetrics = null;
    }

    applyPreset(preset);
  });
});

document.getElementById("btn-smr-trip").addEventListener("click", () => {
  state.manualSmrTrip = true;
  state.smrTripped = true;
  state.smrCapacityKw = 0;
  state.smrThermalMwt = 0;
  document.getElementById("slider-smr-cap").value = 0;
  document.getElementById("lbl-smr-cap").textContent = "0 kWe (TRIPPED)";
});

document.getElementById("btn-smr-restore").addEventListener("click", () => {
  state.manualSmrTrip = false;
  state.smrTripped = false;
  state.smrCapacityKw = S1_DEFAULTS.smrTotalKw;
  state.smrThermalMwt = S1_DEFAULTS.smrThermalMwt;
  document.getElementById("slider-smr-cap").value = S1_DEFAULTS.smrTotalKw;
  document.getElementById("lbl-smr-cap").textContent =
    `${S1_DEFAULTS.smrTotalKw.toLocaleString()} kWe`;
});

document.getElementById("btn-scen-restart").addEventListener("click", () => {
  setTrainPosition(0);
  state.speedKmh = 0;
  state.cumulativeKwh = 0;
  state.regenRecoveredKwh = 0;
  state.simElapsedSec = 0;
  state.manualSmrTrip = false;
  state.mode = "accelerating";
});

// ---- Simulation Speed Button Bar Bindings ----
document.querySelectorAll(".speed-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".speed-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.simTimeScale = parseFloat(btn.dataset.scale);
    document.getElementById("lbl-sim-speed").textContent =
      state.simTimeScale === 0 ? "Paused" : `${state.simTimeScale}x Live`;
  });
});

// ---- Target Max Speed Slider ----
document.getElementById("slider-max-speed").addEventListener("input", (e) => {
  state.maxSpeedKmh = parseFloat(e.target.value);
  document.getElementById("lbl-max-speed").textContent = `${state.maxSpeedKmh} km/h`;
});

// ---- Energy Feed Source Buttons ----
document.querySelectorAll(".source-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".source-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.activeSource = btn.dataset.source;
  });
});

// ---- Output & Capacity Sliders ----
document.getElementById("slider-power").addEventListener("input", (e) => {
  state.powerMultiplier = parseFloat(e.target.value);
  const peakKw = Math.round(S1_DEFAULTS.accelPowerKw * state.powerMultiplier);
  document.getElementById("lbl-power-mult").textContent =
    `${state.powerMultiplier.toFixed(1)}x (${peakKw.toLocaleString()} kW peak)`;
});

document.getElementById("slider-smr-cap").addEventListener("input", (e) => {
  state.smrCapacityKw = parseInt(e.target.value, 10);
  state.smrThermalMwt = (state.smrCapacityKw / S1_DEFAULTS.smrTotalKw) * S1_DEFAULTS.smrThermalMwt;
  state.manualSmrTrip = state.smrCapacityKw === 0;
  state.smrTripped = state.manualSmrTrip;
  document.getElementById("lbl-smr-cap").textContent =
    `${state.smrCapacityKw.toLocaleString()} kWe`;
});

document.getElementById("slider-grid-cap").addEventListener("input", (e) => {
  state.gridCapacityKw = parseInt(e.target.value, 10);
  document.getElementById("lbl-grid-cap").textContent =
    `${state.gridCapacityKw.toLocaleString()} kW`;
});

// Initialize HUD labels to S1-calibrated defaults on load
applyPreset(SCENARIO_PRESETS.live);
document.getElementById("lbl-max-speed").textContent = `${state.maxSpeedKmh} km/h`;

// ---- Zenoh Middleware Sync ----
async function checkZenohConnection() {
  try {
    const res = await fetch(`${ZENOH_CONFIG.gatewayUrl}/state`);
    if (!res.ok) throw new Error("Zenoh gateway offline");
    const data = await res.json();
    state.zenohConnected = true;
    state.dittoReachable = Boolean(data.dittoReachable);
  } catch (_) {
    state.zenohConnected = false;
    state.dittoReachable = false;
  }
}

async function publishTelemetryToZenoh() {
  if (!state.zenohConnected) return;

  const demandKw = Math.max(state.powerKw, 0);
  const smrLocalCap = state.smrTripped ? 0 : Math.min(state.smrCapacityKw, S1_DEFAULTS.smrLocalCapKw);
  const smrLoadKw =
    state.activeSource === "smr"
      ? Math.min(demandKw, smrLocalCap)
      : state.activeSource === "dual"
        ? Math.min(demandKw, smrLocalCap)
        : 0;
  const gridLoadKw =
    state.tssMetrics
      ? state.tssMetrics.gridKw
      : state.activeSource === "grid"
        ? demandKw
        : state.activeSource === "dual"
          ? Math.max(demandKw - smrLocalCap, 0)
          : 0;

  const trainFeatures = {
    _source: "browser-twin",
    position: {
      properties: {
        distanceKm: Number(state.positionKm.toFixed(3)),
        segmentLengthKm: state.segmentLengthKm,
        progressPct: Number(((state.positionKm / state.segmentLengthKm) * 100).toFixed(1)),
      },
    },
    motion: {
      properties: {
        speedKmh: Number(state.speedKmh.toFixed(2)),
        targetSpeedKmh: state.maxSpeedKmh,
        operatingMode: state.simTimeScale === 0 ? "paused" : state.mode,
      },
    },
    energy: {
      properties: {
        instantPowerKw: Number(state.powerKw.toFixed(1)),
        cumulativeEnergyKwh: Number(state.cumulativeKwh.toFixed(2)),
        regenRecoveredKwh: Number(state.regenRecoveredKwh.toFixed(2)),
        activeFeed: state.activeSource,
        scenario: state.activeScenario,
        simElapsedSec: Math.floor(state.simElapsedSec),
      },
    },
  };

  const smrFeatures = {
    _source: "browser-twin",
    output: {
      properties: {
        electricalCapacityKw: state.smrCapacityKw,
        allocatedLoadKw: Number(smrLoadKw.toFixed(1)),
        availableHeadroomKw: Number(Math.max(state.smrCapacityKw - smrLoadKw, 0).toFixed(1)),
        thermalOutputMwt: Number(state.smrThermalMwt.toFixed(1)),
        status: state.smrTripped ? "tripped" : smrLoadKw > smrLocalCap ? "overload" : "nominal",
      },
    },
  };

  const gridFeatures = {
    _source: "browser-twin",
    output: {
      properties: {
        feederCapacityKw: state.gridCapacityKw,
        allocatedLoadKw: Number(gridLoadKw.toFixed(1)),
        shortfallKw: Number(Math.max(gridLoadKw - state.gridCapacityKw, 0).toFixed(1)),
        status: gridLoadKw > state.gridCapacityKw ? "constrained" : "nominal",
      },
    },
  };

  const postJson = (topic, body) =>
    fetch(`${ZENOH_CONFIG.gatewayUrl}/${topic}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  try {
    await Promise.all([
      postJson(ZENOH_CONFIG.trainTopic, trainFeatures),
      postJson(ZENOH_CONFIG.smrTopic, smrFeatures),
      postJson(ZENOH_CONFIG.gridTopic, gridFeatures),
    ]);
  } catch (_) {
    // Fallback gracefully if bridge stops mid-session
  }
}

async function publishPositionCommandToZenoh(newKm) {
  if (!state.zenohConnected) return;
  try {
    await fetch(`${ZENOH_CONFIG.gatewayUrl}/${ZENOH_CONFIG.trainCommandTopic}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        command: "set_position",
        distanceKm: Number(newKm.toFixed(3)),
      }),
    });
  } catch (_) {
    // Ignore when running standalone without bridge
  }
}

// ---- Scenario Playback From Simulink CSV (S1 / S3) ----
function stepScenarioFromCsv(dt) {
  const rows = state.csvCache[state.activeScenario];
  if (!rows || rows.length === 0) {
    stepLocalPhysics(dt);
    return;
  }

  if (state.isScrubbingPosition) return;

  const maxTime = getScenarioMaxTime();
  state.simElapsedSec += dt; // dt is already scaled by state.simTimeScale
  if (state.simElapsedSec > maxTime) {
    state.simElapsedSec = 0;
    state.cumulativeKwh = 0;
    state.regenRecoveredKwh = 0;
  }

  // Lock corridor position directly to scenario time progress
  state.positionKm = (state.simElapsedSec / maxTime) * state.segmentLengthKm;
  applyCsvRowAtTime(state.simElapsedSec, dt);
}



// ---- Standalone Browser Physics Engine (Live Mode — Calibrated to Scenario 1) ----
function stepLocalPhysics(dt) {
  if (dt <= 0 || state.isScrubbingPosition) return;

  state.simElapsedSec += dt;

  const maxSpeed = state.maxSpeedKmh;
  const accel = 0.65;
  const brake = 0.8;
  const distRemaining = state.segmentLengthKm - state.positionKm;
  const brakingDist = (state.speedKmh ** 2) / (2 * brake * (3600 ** 2) / 1000);

  if (distRemaining <= brakingDist && state.speedKmh > 0) {
    state.mode = "braking";
  } else if (state.speedKmh >= maxSpeed) {
    state.mode = "cruising";
  } else if (state.mode !== "braking") {
    state.mode = "accelerating";
  }

  let speedMs = state.speedKmh / 3.6;
  if (state.mode === "accelerating") {
    speedMs += accel * dt;
  } else if (state.mode === "braking") {
    speedMs -= brake * dt;
  } else if (state.mode === "cruising") {
    const targetMs = maxSpeed / 3.6;
    if (speedMs > targetMs) speedMs = Math.max(targetMs, speedMs - brake * dt);
  }

  speedMs = Math.max(0, Math.min(speedMs, maxSpeed / 3.6));
  state.speedKmh = speedMs * 3.6;
  state.positionKm += (speedMs * dt) / 1000;

  // S1-calibrated traction power (8 MW accel, 4 MW cruise, -5.6 MW regen at 160 km/h)
  const speedRatio = maxSpeed / S1_DEFAULTS.maxSpeedKmh;
  let baseKw = 0;
  if (state.mode === "accelerating") baseKw = S1_DEFAULTS.accelPowerKw * speedRatio;
  else if (state.mode === "cruising") baseKw = S1_DEFAULTS.cruisePowerKw * speedRatio;
  else if (state.mode === "braking") baseKw = S1_DEFAULTS.regenPowerKw * speedRatio;

  state.powerKw = baseKw * state.powerMultiplier;

  if (state.powerKw >= 0) {
    state.cumulativeKwh += state.powerKw * (dt / 3600);
  } else {
    state.regenRecoveredKwh += Math.abs(state.powerKw) * (dt / 3600);
  }

  if (state.positionKm >= state.segmentLengthKm) {
    state.positionKm = 0;
    state.speedKmh = 0;
    state.mode = "accelerating";
  }
}

// ---- HUD & Energy Output Calculations ----
function updateDashboard() {
  const badge = document.getElementById("connection-badge");
  const badgeText = document.getElementById("connection-text");
  const scenTag = state.activeScenario.toUpperCase();

  if (state.zenohConnected && state.dittoReachable) {
    badge.className = "status-pill ditto";
    badgeText.textContent = isCsvScenario()
      ? `Zenoh + Ditto (${scenTag} Simulink)`
      : "Zenoh + Ditto Live";
  } else if (state.zenohConnected) {
    badge.className = "status-pill ditto";
    badgeText.textContent = "Zenoh Bus Active (Ditto Offline)";
  } else {
    badge.className = "status-pill local";
    badgeText.textContent = isCsvScenario()
      ? `Simulink ${scenTag} CSV Twin`
      : "Local Physics Twin (S1 Scale)";
  }

  // Run Clock HUD Update
  const timeEl = document.getElementById("val-sim-time");
  if (timeEl) {
    timeEl.textContent = isCsvScenario()
      ? `${formatSimTime(state.simElapsedSec)} / 20:00`
      : formatSimTime(state.simElapsedSec);
  }

  // Train Telemetry & Position Slider Sync
  document.getElementById("val-mode").textContent =
    state.simTimeScale === 0 ? "PAUSED" : state.mode.toUpperCase();
  document.getElementById("val-speed").textContent = state.speedKmh.toFixed(1);
  document.getElementById("val-pos").textContent = state.positionKm.toFixed(2);
  document.getElementById("val-power").textContent = Math.round(state.powerKw).toLocaleString();

  const pct = Math.min((state.positionKm / state.segmentLengthKm) * 100, 100);
  document.getElementById("val-pct").textContent = `${pct.toFixed(0)}%`;
  if (!state.isScrubbingPosition) {
    posSlider.value = state.positionKm.toFixed(1);
  }

  // Power Allocation by Active Energy Feed (respects 10 MW local Red Deer TSS cap)
  const demandKw = Math.max(state.powerKw, 0);
  const smrLocalCap = state.smrTripped ? 0 : Math.min(state.smrCapacityKw, S1_DEFAULTS.smrLocalCapKw);
  let smrLoadKw = 0;
  let gridLoadKw = 0;
  let activeCapacityKw = smrLocalCap;

  if (state.activeSource === "smr") {
    smrLoadKw = demandKw;
    activeCapacityKw = smrLocalCap;
  } else if (state.activeSource === "grid") {
    gridLoadKw = demandKw;
    activeCapacityKw = state.gridCapacityKw;
  } else if (state.activeSource === "dual") {
    smrLoadKw = Math.min(demandKw, smrLocalCap);
    gridLoadKw = Math.max(demandKw - smrLocalCap, 0);
    activeCapacityKw = smrLocalCap + state.gridCapacityKw;
  }

  // Red Deer TSS Storage & Dispatch
  const tss = state.tssMetrics;
  const tssSmrLocalKw = tss ? tss.smrLocalKw : Math.min(smrLoadKw, smrLocalCap);
  const flySoc = tss ? tss.flySoc : 80.0;
  const battSoc = tss ? tss.battSoc : 80.0;
  const tssUnservedKw = tss ? tss.unservedKw : 0;
  const tssExportKw = tss ? tss.exportKw : Math.max(smrLocalCap - demandKw, 0);

  if (tss) {
    gridLoadKw = tss.gridKw;
  }

  state.shortfallKw = tss ? tssUnservedKw : Math.max(demandKw - activeCapacityKw, 0);

  const alertBanner = document.getElementById("shortfall-alert");
  if (state.shortfallKw > 0) {
    alertBanner.classList.remove("hidden");
    document.getElementById("val-shortfall").textContent =
      `${Math.round(state.shortfallKw).toLocaleString()} kW`;
  } else {
    alertBanner.classList.add("hidden");
  }

  // SMR Output Metrics
  const smrHeadroom = Math.max(state.smrCapacityKw - smrLoadKw, 0);
  document.getElementById("smr-elec-out").textContent =
    `${state.smrCapacityKw.toLocaleString()} kWe`;
  document.getElementById("smr-traction-share").textContent =
    `${Math.round(smrLoadKw).toLocaleString()} kW`;
  document.getElementById("smr-headroom").textContent =
    `${Math.round(smrHeadroom).toLocaleString()} kW`;
  document.getElementById("smr-thermal").textContent = `${state.smrThermalMwt.toFixed(1)} MWt`;

  const smrStatus = document.getElementById("smr-status");
  if (state.smrTripped || state.smrCapacityKw <= 0) {
    smrStatus.className = "pill-warn";
    smrStatus.textContent = "TRIPPED";
  } else if (smrLoadKw > smrLocalCap) {
    smrStatus.className = "pill-warn";
    smrStatus.textContent = "OVERLOAD";
  } else {
    smrStatus.className = "pill-ok";
    smrStatus.textContent = state.activeSource === "grid" ? "STANDBY" : "NOMINAL";
  }

  // Utility Grid Output Metrics
  const gridDeficit = Math.max(gridLoadKw - state.gridCapacityKw, 0);
  const gridUtilPct = state.gridCapacityKw > 0 ? (gridLoadKw / state.gridCapacityKw) * 100 : 0;

  document.getElementById("grid-cap-val").textContent =
    `${state.gridCapacityKw.toLocaleString()} kW`;
  document.getElementById("grid-traction-share").textContent =
    `${Math.round(gridLoadKw).toLocaleString()} kW`;
  document.getElementById("grid-util-pct").textContent = `${gridUtilPct.toFixed(1)}%`;
  document.getElementById("grid-shortfall-val").textContent = `${gridDeficit.toFixed(1)} kW`;

  const gridStatus = document.getElementById("grid-status");
  if (gridDeficit > 0) {
    gridStatus.className = "pill-warn";
    gridStatus.textContent = "CONSTRAINED";
  } else {
    gridStatus.className = "pill-ok";
    gridStatus.textContent =
      state.activeSource === "smr" && gridLoadKw === 0 ? "STANDBY" : "NOMINAL";
  }

  // Red Deer TSS Storage Card Updates
  document.getElementById("tss-smr-local").textContent =
    `${Math.round(tssSmrLocalKw).toLocaleString()} kW`;
  document.getElementById("tss-fly-soc").textContent = `${flySoc.toFixed(1)}%`;
  document.getElementById("tss-batt-soc").textContent = `${battSoc.toFixed(1)}%`;
  document.getElementById("tss-net-bal").textContent =
    tssUnservedKw > 0
      ? `-${Math.round(tssUnservedKw).toLocaleString()} kW deficit`
      : `+${Math.round(tssExportKw).toLocaleString()} kW export`;

  const tssStatus = document.getElementById("tss-status");
  if (tssUnservedKw > 0) {
    tssStatus.className = "pill-warn";
    tssStatus.textContent = "UNSERVED";
  } else {
    tssStatus.className = "pill-ok";
    tssStatus.textContent = tss ? `SIMULINK ${scenTag}` : "BALANCED";
  }

  // Cumulative Trip Energy Balance
  document.getElementById("val-cum-kwh").textContent = `${state.cumulativeKwh.toFixed(1)} kWh`;
  document.getElementById("val-regen-kwh").textContent =
    `${state.regenRecoveredKwh.toFixed(1)} kWh`;
}

// ---- Sync & Animation Loops ----
async function syncWithZenoh() {
  await checkZenohConnection();
  await publishTelemetryToZenoh();
}

setInterval(syncWithZenoh, 500);

let lastFrameTime = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const rawDt = Math.min((now - lastFrameTime) / 1000, 0.1);
  lastFrameTime = now;

  if (state.simTimeScale > 0) {
    const scaledDt = rawDt * state.simTimeScale;
    if (isCsvScenario()) {
      stepScenarioFromCsv(scaledDt);
    } else {
      stepLocalPhysics(scaledDt);
    }
  }

  updateDashboard();
  scene3D.update(state);
}

requestAnimationFrame(animate);