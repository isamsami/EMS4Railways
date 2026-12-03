/**
 * Red Deer Railway Digital Twin Controller (Zenoh Middleware + SMR Node Edition)
 * - Publishes & subscribes through the Zenoh REST Gateway (http://localhost:8090)
 * - Syncs with Omar's smr_node.py (Xe-100 SMR + Red Deer TSS flywheel/battery EMS)
 * - Seamlessly falls back to standalone browser physics when Zenoh is offline
 */

const ZENOH_CONFIG = {
  gatewayUrl: "http://localhost:8090",
  trainTopic: "railway/train-001/state",
  trainCommandTopic: "railway/train-001/command",
  smrTopic: "railway/source-smr-01/state",
  gridTopic: "railway/source-grid-01/state",
  scenarioCommandTopic: "railway/scenario/command",
};

const state = {
  zenohConnected: false,
  dittoReachable: false,
  externalSimActive: false,
  externalSmrActive: false,
  lastRemotePos: null,
  lastRemoteUpdateMs: 0,
  lastSmrUpdateMs: 0,
  isScrubbingPosition: false,

  segmentLengthKm: 300.0,
  positionKm: 0.0,
  speedKmh: 0.0,
  maxSpeedKmh: 100.0,
  simTimeScale: 10, // Matches default active "10x" button in index.html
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

  // Live SMR Plant & Red Deer TSS Telemetry (from smr_node.py)
  activeScenario: "live", // 'live' | 's1' | 's2' | 's3'
  smrReactorStatus: "NOMINAL",
  smrThermalMwt: 15.0,
  tssData: null,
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

document.querySelectorAll(".waypoint-btn[data-km]").forEach((btn) => {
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

// ---- Scenario & SMR Node Controls ----
const SCENARIO_CONFIGS = {
  live: {
    label: "Live Physics",
    cmd: { scenario: "S1", source: "live", ems: "follow" },
    source: "smr",
    smrCap: 10000,
    gridCap: 3500,
    mult: 1.0,
  },
  s1: {
    label: "Scenario 1 (Simulink Nominal)",
    cmd: { scenario: "S1", source: "replay" },
    source: "smr",
    smrCap: 10000,
    gridCap: 3500,
    mult: 1.0,
  },
  s2: {
    label: "Scenario 2 (Peak Hybrid)",
    cmd: { scenario: "S1", source: "live", ems: "baseload" },
    source: "dual",
    smrCap: 10000,
    gridCap: 3500,
    mult: 1.5,
  },
  s3: {
    label: "Scenario 3 (SMR Trip)",
    cmd: { scenario: "S3", source: "replay" },
    source: "smr",
    smrCap: 0,
    gridCap: 3500,
    mult: 1.0,
  },
};

function applyLocalControls(cfg) {
  state.activeSource = cfg.source;
  document.querySelectorAll(".source-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.source === cfg.source);
  });

  state.gridCapacityKw = cfg.gridCap;
  document.getElementById("slider-grid-cap").value = cfg.gridCap;
  document.getElementById("lbl-grid-cap").textContent = `${cfg.gridCap.toLocaleString()} kW`;

  state.powerMultiplier = cfg.mult;
  document.getElementById("slider-power").value = cfg.mult;
  const peakKw = Math.round(1200 * cfg.mult);
  document.getElementById("lbl-power-mult").textContent =
    `${cfg.mult.toFixed(1)}x (${peakKw.toLocaleString()} kW peak)`;

  if (!state.externalSmrActive) {
    state.smrCapacityKw = cfg.smrCap;
    state.smrReactorStatus = cfg.smrCap === 0 ? "TRIPPED" : "NOMINAL";
    document.getElementById("slider-smr-cap").value = cfg.smrCap;
    document.getElementById("lbl-smr-cap").textContent =
      cfg.smrCap === 0 ? "0 kWe (TRIPPED)" : `${cfg.smrCap.toLocaleString()} kWe`;
  }
}

async function sendScenarioCommand(payload) {
  if (state.zenohConnected) {
    try {
      await fetch(`${ZENOH_CONFIG.gatewayUrl}/${ZENOH_CONFIG.scenarioCommandTopic}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      return;
    } catch (_) {
      // Fall back to local state changes if gateway is unreachable
    }
  }

  // Standalone offline fallback when smr_node.py / Zenoh is offline
  if (payload.command === "smr_trip") {
    state.smrCapacityKw = 0;
    state.smrReactorStatus = "TRIPPED";
    document.getElementById("slider-smr-cap").value = 0;
    document.getElementById("lbl-smr-cap").textContent = "0 kWe (TRIPPED)";
  } else if (payload.command === "smr_restore") {
    state.smrCapacityKw = 10000;
    state.smrReactorStatus = "NOMINAL";
    document.getElementById("slider-smr-cap").value = 10000;
    document.getElementById("lbl-smr-cap").textContent = "10,000 kWe";
  }
}

document.querySelectorAll(".scenario-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".scenario-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");

    const key = btn.dataset.scenario;
    const cfg = SCENARIO_CONFIGS[key] || SCENARIO_CONFIGS.live;
    state.activeScenario = key;
    document.getElementById("lbl-scenario").textContent = cfg.label;

    applyLocalControls(cfg);
    sendScenarioCommand(cfg.cmd);
  });
});

document.getElementById("btn-smr-trip").addEventListener("click", () => {
  sendScenarioCommand({ command: "smr_trip" });
});

document.getElementById("btn-smr-restore").addEventListener("click", () => {
  sendScenarioCommand({ command: "smr_restore" });
});

document.getElementById("btn-scen-restart").addEventListener("click", () => {
  setTrainPosition(0);
  state.speedKmh = 0;
  state.cumulativeKwh = 0;
  state.regenRecoveredKwh = 0;
  sendScenarioCommand({ command: "restart" });
});

// ---- Simulation Speed Button Bar Bindings ----
document.querySelectorAll(".speed-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".speed-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.simTimeScale = parseFloat(btn.dataset.scale);
    document.getElementById("lbl-sim-speed").textContent =
      state.simTimeScale === 0 ? "Paused" : `${state.simTimeScale}x Live`;

    if (state.simTimeScale === 0) {
      sendScenarioCommand({ command: "pause" });
    } else {
      sendScenarioCommand({ command: "play", speed: state.simTimeScale });
    }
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

// ---- Zenoh Middleware Sync (Poll smr_node.py + Publish Browser Train Telemetry) ----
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
    const smrPlant = data.entities?.["smr-plant-01"];
    const tssEntity = data.entities?.["tss-reddeer-01"];
    const scenEntity = data.entities?.["scenario-01"];

    // 1. Sync live SMR output & reactor status from smr_node.py (--drive-dashboard)
    if (smrEntity && smrEntity.source !== "browser-twin") {
      state.externalSmrActive = true;
      state.lastSmrUpdateMs = performance.now();
      const props = smrEntity.features?.supply?.properties || {};
      if (typeof props.availableCapacityKw === "number") {
        state.smrCapacityKw = Math.round(props.availableCapacityKw);
        document.getElementById("slider-smr-cap").value = Math.min(state.smrCapacityKw, 15000);
        document.getElementById("lbl-smr-cap").textContent =
          `${state.smrCapacityKw.toLocaleString()} kWe`;
      }
      state.smrReactorStatus = (props.status || "NOMINAL").toUpperCase();
    } else if (performance.now() - state.lastSmrUpdateMs > 2500) {
      state.externalSmrActive = false;
    }

    if (smrPlant?.features?.reactor?.properties) {
      const rProps = smrPlant.features.reactor.properties;
      state.smrReactorStatus = rProps.status || state.smrReactorStatus;
      if (typeof rProps.thermalPowerMWt === "number") {
        state.smrThermalMwt = rProps.thermalPowerMWt;
      }
    }

    // 2. Sync Red Deer TSS dispatch (10 MW SMR local share, grid ramp, flywheel, battery)
    if (tssEntity?.features) {
      state.tssData = tssEntity.features;
    } else if (!state.externalSmrActive) {
      state.tssData = null;
    }

    // 3. Sync active scenario label if changed externally (e.g., terminal hotkeys)
    if (scenEntity?.features?.scenario?.properties && state.activeScenario !== "live") {
      const sp = scenEntity.features.scenario.properties;
      document.getElementById("lbl-scenario").textContent =
        `${sp.id} (${String(sp.source || "live").toUpperCase()})`;
    }

    // 4. Sync Utility Grid capacity if published externally
    if (gridEntity && gridEntity.source !== "browser-twin") {
      const remoteGridCap = gridEntity.features?.supply?.properties?.availableCapacityKw;
      if (typeof remoteGridCap === "number") {
        state.gridCapacityKw = remoteGridCap;
        document.getElementById("slider-grid-cap").value = remoteGridCap;
        document.getElementById("lbl-grid-cap").textContent =
          `${remoteGridCap.toLocaleString()} kW`;
      }
    }

    // 5. Yield train physics only if an external train sim is actively driving train-001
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
        state.powerKw = rawPower * state.powerMultiplier;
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
    state.externalSmrActive = false;
  }
}

async function publishTelemetryToZenoh() {
  if (!state.zenohConnected) return;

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
    const posts = [postJson(ZENOH_CONFIG.gridTopic, gridFeatures)];
    if (!state.externalSimActive) {
      posts.push(postJson(ZENOH_CONFIG.trainTopic, trainFeatures));
    }
    // Never overwrite source-smr-01 when Omar's smr_node.py is publishing live reactor state
    if (!state.externalSmrActive) {
      posts.push(postJson(ZENOH_CONFIG.smrTopic, smrFeatures));
    }
    await Promise.all(posts);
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
    badgeText.textContent = state.externalSmrActive
      ? "Zenoh + Ditto + SMR Live"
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

  // Red Deer TSS Storage & Dispatch (from smr_node.py when active)
  const tss = state.tssData;
  const tssSmrLocalKw = tss
    ? (tss.supply?.properties?.smrLocalMW ?? 0) * 1000
    : Math.min(smrLoadKw, 10000);
  const flySoc = tss ? (tss.flywheel?.properties?.socPct ?? 80.0) : 80.0;
  const battSoc = tss ? (tss.battery?.properties?.socPct ?? 80.0) : 80.0;
  const tssUnservedKw = tss ? (tss.balance?.properties?.unservedMW ?? 0) * 1000 : 0;
  const tssExportKw = tss ? (tss.balance?.properties?.exportMW ?? 0) * 1000 : 0;

  state.shortfallKw = Math.max(demandKw - activeCapacityKw, tssUnservedKw);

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

  const thermalText = state.externalSmrActive
    ? `${state.smrThermalMwt.toFixed(1)} MWt`
    : `${Math.round(state.smrCapacityKw * 1.5).toLocaleString()} kWt`;
  document.getElementById("smr-thermal").textContent = thermalText;

  const smrStatus = document.getElementById("smr-status");
  const isTripped =
    state.smrReactorStatus === "TRIPPED" || state.smrReactorStatus === "OPTIMAL"
      ? state.smrReactorStatus === "TRIPPED"
      : state.smrCapacityKw <= 0;

  if (isTripped || smrLoadKw > state.smrCapacityKw) {
    smrStatus.className = "pill-warn";
    smrStatus.textContent = isTripped ? "TRIPPED" : "OVERLOAD";
  } else {
    smrStatus.className = "pill-ok";
    smrStatus.textContent =
      state.activeSource === "grid"
        ? "STANDBY"
        : state.smrReactorStatus === "RESTARTING"
          ? "RESTARTING"
          : "NOMINAL";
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
    tssStatus.textContent = tss ? "LIVE EMS" : "BALANCED";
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