/**
 * Red Deer Railway Digital Twin Controller (Zenoh Middleware Edition)
 * - Publishes & subscribes through the Zenoh REST Gateway (http://localhost:8090)
 * - Seamlessly falls back to standalone browser physics when Zenoh is offline
 * - Supports interactive 300 km corridor scrubbing, speed control, and energy allocation
 */

const ZENOH_CONFIG = {
  gatewayUrl: "http://localhost:8090",
  trainTopic: "railway/train-001/state",
  trainCommandTopic: "railway/train-001/command",
  smrTopic: "railway/source-smr-01/state",
  gridTopic: "railway/source-grid-01/state",
};

const state = {
  zenohConnected: false,
  dittoReachable: false,
  externalSimActive: false,
  lastRemotePos: null,
  lastRemoteUpdateMs: 0,
  isScrubbingPosition: false,

  segmentLengthKm: 300.0,
  positionKm: 0.0,
  speedKmh: 0.0,
  maxSpeedKmh: 100.0,
  simTimeScale: 25, // 25x default for smooth 300 km corridor demos
  mode: "accelerating",
  powerKw: 0.0,
  cumulativeKwh: 0.0,
  regenRecoveredKwh: 0.0,

  // Interactive Energy Controls
  activeSource: "smr", // 'smr' | 'grid' | 'dual'
  powerMultiplier: 1.0,
  smrCapacityKw: 10000,
  gridCapacityKw: 3500,
  shortfallKw: 0.0,
};

const scene3D = new RailwayScene3D("canvas-container");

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

document.querySelectorAll(".waypoint-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const targetKm = parseFloat(btn.dataset.km);
    setTrainPosition(targetKm);
    publishPositionCommandToZenoh(targetKm);
  });
});

function setTrainPosition(km) {
  state.positionKm = Math.max(0, Math.min(km, state.segmentLengthKm));
  if (state.positionKm < state.segmentLengthKm - 5.0 && state.mode === "braking") {
    state.mode = state.speedKmh < state.maxSpeedKmh ? "accelerating" : "cruising";
  }
}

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
  const peakKw = Math.round(1200 * state.powerMultiplier);
  document.getElementById("lbl-power-mult").textContent =
    `${state.powerMultiplier.toFixed(1)}x (${peakKw.toLocaleString()} kW peak)`;
});

document.getElementById("slider-smr-cap").addEventListener("input", (e) => {
  state.smrCapacityKw = parseInt(e.target.value, 10);
  document.getElementById("lbl-smr-cap").textContent =
    `${state.smrCapacityKw.toLocaleString()} kWe`;
});

document.getElementById("slider-grid-cap").addEventListener("input", (e) => {
  state.gridCapacityKw = parseInt(e.target.value, 10);
  document.getElementById("lbl-grid-cap").textContent =
    `${state.gridCapacityKw.toLocaleString()} kW`;
});

// ---- Zenoh Middleware Sync (Poll External Sim + Publish Browser Telemetry) ----
async function pollZenohState() {
  try {
    const res = await fetch(`${ZENOH_CONFIG.gatewayUrl}/state`);
    if (!res.ok) throw new Error("Zenoh gateway offline");

    const data = await res.json();
    state.zenohConnected = true;
    state.dittoReachable = Boolean(data.dittoReachable);

    const trainEntity = data.entities?.["train-001"];
    const smrEntity = data.entities?.["source-smr-01"];
    const gridEntity = data.entities?.["source-grid-01"];

    // 1. Sync SMR available/rated capacity if published by an external source
    if (smrEntity && smrEntity.source !== "browser-twin") {
      const remoteSmrCap = smrEntity.features?.supply?.properties?.availableCapacityKw;
      if (typeof remoteSmrCap === "number") {
        state.smrCapacityKw = remoteSmrCap;
        document.getElementById("slider-smr-cap").value = remoteSmrCap;
        document.getElementById("lbl-smr-cap").textContent =
          `${remoteSmrCap.toLocaleString()} kWe`;
      }
    }

    // 2. Sync Utility Grid available/rated capacity if published by an external source
    if (gridEntity && gridEntity.source !== "browser-twin") {
      const remoteGridCap = gridEntity.features?.supply?.properties?.availableCapacityKw;
      if (typeof remoteGridCap === "number") {
        state.gridCapacityKw = remoteGridCap;
        document.getElementById("slider-grid-cap").value = remoteGridCap;
        document.getElementById("lbl-grid-cap").textContent =
          `${remoteGridCap.toLocaleString()} kW`;
      }
    }

    // 3. Check if an external Python simulator (not this browser) is publishing live train updates
    if (trainEntity && trainEntity.source !== "browser-twin") {
      const features = trainEntity.features || {};
      const remotePos = features.position?.properties?.distanceKm;
      const remoteSpeed = features.motion?.properties?.speedKmh;

      if (
        !state.isScrubbingPosition &&
        typeof remotePos === "number" &&
        (state.lastRemotePos === null || Math.abs(remotePos - state.lastRemotePos) > 0.0001)
      ) {
        state.externalSimActive = true;
        state.lastRemotePos = remotePos;
        state.lastRemoteUpdateMs = performance.now();

        state.positionKm = remotePos;
        state.segmentLengthKm =
          features.position?.properties?.segmentLengthKm ?? state.segmentLengthKm;
        state.speedKmh = remoteSpeed ?? state.speedKmh;
        state.mode = features.motion?.properties?.operatingMode ?? state.mode;

        const rawPower = features.energy?.properties?.instantPowerKw ?? state.powerKw;
        state.powerKw = Math.min(rawPower * state.powerMultiplier, state.trainMaxPowerKw);
        state.cumulativeKwh =
          (features.energy?.properties?.cumulativeEnergyKwh ?? state.cumulativeKwh) *
          state.powerMultiplier;
        state.regenRecoveredKwh =
          features.energy?.properties?.regenRecoveredKwh ?? state.regenRecoveredKwh;
        return;
      }
    }

    if (performance.now() - state.lastRemoteUpdateMs > 2000) {
      state.externalSimActive = false;
    }
  } catch (_) {
    state.zenohConnected = false;
    state.dittoReachable = false;
    state.externalSimActive = false;
  }
}

async function publishTelemetryToZenoh() {
  // Only publish browser physics when Zenoh gateway is up AND external Python sim isn't driving
  if (!state.zenohConnected || state.externalSimActive) return;

  const demandKw = Math.max(state.powerKw, 0);
  const smrLoadKw =
    state.activeSource === "smr"
      ? demandKw
      : state.activeSource === "dual"
        ? Math.min(demandKw, state.smrCapacityKw)
        : 0;
  const gridLoadKw =
    state.activeSource === "grid"
      ? demandKw
      : state.activeSource === "dual"
        ? Math.max(demandKw - state.smrCapacityKw, 0)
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
        thermalOutputKwt: Math.round(state.smrCapacityKw * 1.5),
        status: smrLoadKw > state.smrCapacityKw ? "overload" : "nominal",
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

// ---- Standalone Browser Physics Engine ----
function stepLocalPhysics(dt) {
  if (dt <= 0 || state.isScrubbingPosition) return;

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

  let baseKw = 0;
  if (state.mode === "accelerating") baseKw = 1200 * (maxSpeed / 100);
  else if (state.mode === "cruising") baseKw = 600 * (maxSpeed / 100);
  else if (state.mode === "braking") baseKw = -350;

  state.powerKw = baseKw * state.powerMultiplier;

  if (state.powerKw >= 0) {
    state.cumulativeKwh += state.powerKw * (dt / 3600);
  } else {
    state.regenRecoveredKwh += Math.abs(state.powerKw) * (dt / 3600);
  }

  // Loop smoothly back to Origin upon reaching 300.0 km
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

  if (state.zenohConnected && state.dittoReachable) {
    badge.className = "status-pill ditto";
    badgeText.textContent = state.externalSimActive
      ? "Zenoh + Ditto Live (Sim)"
      : "Zenoh + Ditto Live (Web Twin)";
  } else if (state.zenohConnected) {
    badge.className = "status-pill ditto";
    badgeText.textContent = "Zenoh Bus Active (Ditto Offline)";
  } else {
    badge.className = "status-pill local";
    badgeText.textContent = "Standalone Demo Twin";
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

  // Power Allocation by Active Energy Feed
  const demandKw = Math.max(state.powerKw, 0);
  let smrLoadKw = 0;
  let gridLoadKw = 0;
  let activeCapacityKw = state.smrCapacityKw;

  if (state.activeSource === "smr") {
    smrLoadKw = demandKw;
    activeCapacityKw = state.smrCapacityKw;
  } else if (state.activeSource === "grid") {
    gridLoadKw = demandKw;
    activeCapacityKw = state.gridCapacityKw;
  } else if (state.activeSource === "dual") {
    smrLoadKw = Math.min(demandKw, state.smrCapacityKw);
    gridLoadKw = Math.max(demandKw - state.smrCapacityKw, 0);
    activeCapacityKw = state.smrCapacityKw + state.gridCapacityKw;
  }

  state.shortfallKw = Math.max(demandKw - activeCapacityKw, 0);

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
  document.getElementById("smr-thermal").textContent =
    `${Math.round(state.smrCapacityKw * 1.5).toLocaleString()} kWt`;

  const smrStatus = document.getElementById("smr-status");
  if (smrLoadKw > state.smrCapacityKw) {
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
    gridStatus.textContent = state.activeSource === "smr" ? "STANDBY" : "NOMINAL";
  }

  // Cumulative Trip Energy Balance
  document.getElementById("val-cum-kwh").textContent = `${state.cumulativeKwh.toFixed(1)} kWh`;
  document.getElementById("val-regen-kwh").textContent =
    `${state.regenRecoveredKwh.toFixed(1)} kWh`;
}

// ---- Sync & Animation Loops ----
async function syncWithZenoh() {
  await pollZenohState();
  await publishTelemetryToZenoh();
}

setInterval(syncWithZenoh, 500);

let lastFrameTime = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const rawDt = Math.min((now - lastFrameTime) / 1000, 0.1);
  lastFrameTime = now;

  if (!state.externalSimActive && state.simTimeScale > 0) {
    stepLocalPhysics(rawDt * state.simTimeScale);
  }

  updateDashboard();
  scene3D.update(state);
}

requestAnimationFrame(animate);