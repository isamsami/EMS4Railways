/**
 * Three.js 3D Railway Corridor & Train Tracking Engine
 * Renders the 79 km corridor, 6-car EMU train, spinning wheels,
 * pantograph arc, and smooth train-following camera presets.
 */

class RailwayScene3D {
  constructor(containerId) {
    this.container = document.getElementById(containerId);
    this.trackLength3D = 4500; // Visual 3D length representing 79 km
    this.cameraMode = "chase";
    this.lastTrainX = -this.trackLength3D / 2;
    this.wheels = [];

    this._initScene();
    this._buildEnvironment();
    this._buildTrack();
    this._buildTrain();
    this._bindResize();
  }

  _initScene() {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1b1918);
    this.scene.fog = new THREE.FogExp2(0x1b1918, 0.0022);

    this.camera = new THREE.PerspectiveCamera(
      50,
      window.innerWidth / window.innerHeight,
      0.5,
      5500
    );
    this.camera.position.set(this.lastTrainX - 28, 12, 24);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.container.appendChild(this.renderer.domElement);

    this.controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03;
    this.controls.target.set(this.lastTrainX + 8, 2.5, 0);

    // Golden-Hour Industrial Lighting
    const hemiLight = new THREE.HemisphereLight(0xffedd5, 0x1f2421, 0.85);
    this.scene.add(hemiLight);

    const sunLight = new THREE.DirectionalLight(0xfbbf24, 1.35);
    sunLight.position.set(120, 160, 90);
    sunLight.castShadow = true;
    this.scene.add(sunLight);
  }

  _buildEnvironment() {
    // Prairie Ground Plane
    const groundGeo = new THREE.PlaneGeometry(3000, 1200);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x222620,
      roughness: 0.92,
    });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);

    // Track Ballast Bed
    const ballastGeo = new THREE.BoxGeometry(this.trackLength3D + 40, 0.45, 5.2);
    const ballastMat = new THREE.MeshStandardMaterial({
      color: 0x363432,
      roughness: 0.95,
    });
    const ballast = new THREE.Mesh(ballastGeo, ballastMat);
    ballast.position.y = 0.22;
    ballast.receiveShadow = true;
    this.scene.add(ballast);

    // Stylized Conifer Trees & Mileposts along corridor
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x3e2723 });
    const foliageMat = new THREE.MeshStandardMaterial({ color: 0x1e3a2f });

    for (let i = -this.trackLength3D / 2; i <= this.trackLength3D / 2; i += 28) {
      const zOffset = (Math.sin(i * 0.37) > 0 ? 1 : -1) * (14 + (Math.abs(i * 13) % 35));
      const treeGroup = new THREE.Group();
      const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.35, 2.2, 6), trunkMat);
      trunk.position.y = 1.1;
      const cone = new THREE.Mesh(new THREE.ConeGeometry(1.8, 5.5, 7), foliageMat);
      cone.position.y = 4.2;
      treeGroup.add(trunk, cone);
      treeGroup.position.set(i, 0, zOffset);
      this.scene.add(treeGroup);
    }
  }

  _buildTrack() {
    // Steel Rails
    const railGeo = new THREE.BoxGeometry(this.trackLength3D + 40, 0.2, 0.14);
    const railMat = new THREE.MeshStandardMaterial({
      color: 0x9ca3af,
      metalness: 0.85,
      roughness: 0.25,
    });

    const leftRail = new THREE.Mesh(railGeo, railMat);
    leftRail.position.set(0, 0.55, -0.75);
    const rightRail = new THREE.Mesh(railGeo, railMat);
    rightRail.position.set(0, 0.55, 0.75);
    this.scene.add(leftRail, rightRail);

    // Instanced Wooden/Concrete Sleepers
    const sleeperCount = Math.floor(this.trackLength3D / 1.4);
    const sleeperGeo = new THREE.BoxGeometry(0.35, 0.18, 2.6);
    const sleeperMat = new THREE.MeshStandardMaterial({ color: 0x292524 });
    const sleepers = new THREE.InstancedMesh(sleeperGeo, sleeperMat, sleeperCount);

    const dummy = new THREE.Object3D();
    for (let i = 0; i < sleeperCount; i++) {
      dummy.position.set(-this.trackLength3D / 2 + i * 1.4, 0.45, 0);
      dummy.updateMatrix();
      sleepers.setMatrixAt(i, dummy.matrix);
    }
    this.scene.add(sleepers);

    // Overhead Catenary Wire & Support Masts
    const wireGeo = new THREE.CylinderGeometry(0.035, 0.035, this.trackLength3D + 40, 6);
    wireGeo.rotateZ(Math.PI / 2);
    this.catenaryMat = new THREE.MeshBasicMaterial({ color: 0x10b981 });
    const catenaryWire = new THREE.Mesh(wireGeo, this.catenaryMat);
    catenaryWire.position.y = 5.4;
    this.scene.add(catenaryWire);

    const mastMat = new THREE.MeshStandardMaterial({ color: 0x52525b, metalness: 0.7 });
    for (let x = -this.trackLength3D / 2; x <= this.trackLength3D / 2; x += 45) {
      const pole = new THREE.Mesh(new THREE.BoxGeometry(0.25, 6.2, 0.25), mastMat);
      pole.position.set(x, 3.1, -2.4);
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.15, 2.8), mastMat);
      arm.position.set(x, 5.5, -1.1);
      this.scene.add(pole, arm);
    }
  }

  _buildTrain() {
    this.trainGroup = new THREE.Group();
    const carCount = 6;
    const carLength = 5.8;
    const carGap = 0.35;

    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0xe5e7eb,
      metalness: 0.4,
      roughness: 0.3,
    });
    this.stripeMat = new THREE.MeshStandardMaterial({
      color: 0x10b981,
      emissive: 0x10b981,
      emissiveIntensity: 0.35,
    });
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      metalness: 0.9,
      roughness: 0.1,
    });
    const wheelMat = new THREE.MeshStandardMaterial({
      color: 0x1f2937,
      metalness: 0.8,
    });

    for (let c = 0; c < carCount; c++) {
      const car = new THREE.Group();
      const offsetX = -c * (carLength + carGap);

      // Car Hull
      const hull = new THREE.Mesh(new THREE.BoxGeometry(carLength, 2.5, 2.2), bodyMat);
      hull.position.y = 2.05;
      hull.castShadow = true;
      car.add(hull);

      // Livery Accent Stripe
      const stripe = new THREE.Mesh(new THREE.BoxGeometry(carLength + 0.02, 0.32, 2.24), this.stripeMat);
      stripe.position.y = 1.65;
      car.add(stripe);

      // Passenger Windows
      const win = new THREE.Mesh(new THREE.BoxGeometry(carLength - 0.7, 0.75, 2.23), glassMat);
      win.position.y = 2.45;
      car.add(win);

      // Wheels (2 bogies per car)
      [-1.8, 1.8].forEach((wx) => {
        [-0.75, 0.75].forEach((wz) => {
          const wheel = new THREE.Mesh(
            new THREE.CylinderGeometry(0.38, 0.38, 0.16, 12),
            wheelMat
          );
          wheel.rotation.x = Math.PI / 2;
          wheel.position.set(wx, 0.8, wz);
          car.add(wheel);
          this.wheels.push(wheel);
        });
      });

      // Pantograph & Electric Arc on Lead Car
      if (c === 0) {
        const panto = new THREE.Mesh(new THREE.BoxGeometry(0.8, 1.9, 0.9), wheelMat);
        panto.position.set(0, 4.2, 0);
        car.add(panto);

        this.arcLight = new THREE.PointLight(0x10b981, 2.2, 12);
        this.arcLight.position.set(0, 5.3, 0);
        car.add(this.arcLight);
      }

      car.position.x = offsetX;
      this.trainGroup.add(car);
    }

    this.trainGroup.position.x = this.lastTrainX;
    this.scene.add(this.trainGroup);
  }

  setCameraPreset(mode) {
    this.cameraMode = mode;
    const tx = this.trainGroup.position.x;

    if (mode === "chase") {
      this.camera.position.set(tx - 26, 11, 20);
      this.controls.target.set(tx + 8, 2.5, 0);
    } else if (mode === "side") {
      this.camera.position.set(tx - 12, 5.5, 24);
      this.controls.target.set(tx - 12, 2.2, 0);
    } else if (mode === "drone") {
      this.camera.position.set(tx - 18, 48, 42);
      this.controls.target.set(tx - 6, 0, 0);
    }
  }

  update(state) {
    // Map 0..79 km corridor to 3D X coordinates
    const progress = Math.min(Math.max(state.positionKm / state.segmentLengthKm, 0), 1);
    const targetX = -this.trackLength3D / 2 + progress * this.trackLength3D;
    const deltaX = targetX - this.lastTrainX;

    this.trainGroup.position.x = targetX;
    this.lastTrainX = targetX;

    // Smoothly translate camera & target with train
    this.camera.position.x += deltaX;
    this.controls.target.x += deltaX;

    // Rotate wheels proportional to speed
    const wheelSpin = (state.speedKmh / 3600) * 18;
    this.wheels.forEach((w) => {
      w.rotation.z -= wheelSpin;
    });

    // Update Livery & Catenary Color by Active Source / Shortfall
    let activeHex = 0x10b981; // Emerald (SMR)
    if (state.shortfallKw > 0) {
      activeHex = 0xef4444; // Coral Alert
    } else if (state.activeSource === "grid") {
      activeHex = 0xf59e0b; // Amber (Grid)
    } else if (state.activeSource === "dual") {
      activeHex = 0x60a5fa; // Blue (Dual)
    }

    this.catenaryMat.color.setHex(activeHex);
    this.stripeMat.color.setHex(activeHex);
    this.stripeMat.emissive.setHex(activeHex);
    this.arcLight.color.setHex(activeHex);
    this.arcLight.intensity = state.powerKw > 0 ? 1.8 + Math.random() * 1.4 : 0.3;

    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  _bindResize() {
    window.addEventListener("resize", () => {
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(window.innerWidth, window.innerHeight);
    });
  }
}