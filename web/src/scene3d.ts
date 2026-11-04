import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { state, SlotId } from './state';
import { parkingController } from './parkingController';
import { PARKING_SPECS, PARKING_SLOTS, ParkingSlotConfig } from './parkingConfig';

interface Car3DMeshBundle {
  group: THREE.Group;
  wheels: THREE.Mesh[];
  steeringPivots: THREE.Group[];
  bodyMesh: THREE.Mesh;
  reverseLightMat: THREE.MeshStandardMaterial;
  debugFootprint?: THREE.LineSegments;
}

export class CityParking3D {
  private container: HTMLElement;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private controls: OrbitControls;
  private animationId: number = 0;
  private lastFrameTime: number = performance.now();

  // Cần chắn Barie cơ khí
  private outerBoom: THREE.Group | null = null;
  private water: THREE.Points | null = null;
  private barrierPivot: THREE.Group | null = null;

  // Đèn còi báo động khẩn cấp
  private alarmBeacon: THREE.PointLight | null = null;
  private alarmMesh: THREE.Mesh | null = null;
  private fireParticles: THREE.Points | null = null;

  // Dữ liệu đèn LED chỉ thị 4 ô đỗ
  private slotsData: Record<SlotId, {
    indicatorLight: THREE.PointLight;
    indicatorMesh: THREE.Mesh;
  }> = {} as any;

  // Quản lý Mesh xe 3D
  private carMeshes: Map<string, Car3DMeshBundle> = new Map();

  // Debug visualizer
  private debugMode: boolean = false;
  private debugTrajectoryLines: Map<string, THREE.Line> = new Map();

  // Camera Target lerping
  private cameraTargetPos: THREE.Vector3 | null = null;
  private cameraLookTarget: THREE.Vector3 | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    // 1. Scene & Môi trường đô thị
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x090b10);
    this.scene.fog = new THREE.FogExp2(0x090b10, 0.012);

    this.camera = new THREE.PerspectiveCamera(45, width / height, 0.5, 300);
    this.camera.position.set(22, 26, 28);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.25));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.25;

    container.appendChild(this.renderer.domElement);

    // 2. OrbitControls
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.target.set(0, 1.2, 3.0);
    this.controls.minDistance = 6;
    this.controls.maxDistance = 75;
    this.controls.maxPolarAngle = Math.PI / 2.05;

    // 3. Xây dựng môi trường không gian
    this.setupLighting();
    this.buildGroundAndRoads();
    this.buildParkingBays();
    this.buildSecurityBoothAndGate();
    this.buildGarage();
    this.buildFireSmokeEffect();

    // 4. Bắt đầu Render Loop
    this.animate = this.animate.bind(this);
    this.animationId = requestAnimationFrame(this.animate);

    window.addEventListener('resize', this.onWindowResize);
  }

  // ==========================================
  // ÁNH SÁNG & ĐÔ THỊ
  // ==========================================
  private setupLighting() {
    const ambient = new THREE.HemisphereLight(0x94a3b8, 0x0f172a, 1.3);
    this.scene.add(ambient);

    const mainSun = new THREE.DirectionalLight(0xf8fafc, 2.2);
    mainSun.position.set(30, 50, 20);
    mainSun.castShadow = true;
    mainSun.shadow.mapSize.width = 1024;
    mainSun.shadow.mapSize.height = 1024;
    mainSun.shadow.camera.near = 0.5;
    mainSun.shadow.camera.far = 150;
    mainSun.shadow.camera.left = -25;
    mainSun.shadow.camera.right = 25;
    mainSun.shadow.camera.top = 25;
    mainSun.shadow.camera.bottom = -25;
    mainSun.shadow.bias = -0.0003;
    this.scene.add(mainSun);

    const fillLight = new THREE.DirectionalLight(0x38bdf8, 0.4);
    fillLight.position.set(-25, 20, -25);
    this.scene.add(fillLight);
  }

  private buildGroundAndRoads() {
    const groundGeo = new THREE.PlaneGeometry(100, 100);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x0f141f,
      roughness: 0.9,
      metalness: 0.1
    });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this.scene.add(ground);

    const yardGeo = new THREE.BoxGeometry(26, 0.15, 36);
    const yardMat = new THREE.MeshStandardMaterial({
      color: 0x161c28,
      roughness: 0.85
    });
    const yard = new THREE.Mesh(yardGeo, yardMat);
    yard.position.set(0, 0.075, 2.0);
    yard.receiveShadow = true;
    this.scene.add(yard);

    const lineMat = new THREE.MeshBasicMaterial({ color: 0x94a3b8 });
    const yellowLineMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });

    // Vạch tim đường đôi màu vàng phân làn vào / ra
    const centerLine1 = new THREE.Mesh(new THREE.PlaneGeometry(0.12, 34), yellowLineMat);
    centerLine1.rotation.x = -Math.PI / 2;
    centerLine1.position.set(-0.15, 0.16, 2.0);
    this.scene.add(centerLine1);

    const centerLine2 = new THREE.Mesh(new THREE.PlaneGeometry(0.12, 34), yellowLineMat);
    centerLine2.rotation.x = -Math.PI / 2;
    centerLine2.position.set(0.15, 0.16, 2.0);
    this.scene.add(centerLine2);

    // Vạch DỪNG STOP trước cổng vào (Làn vào: X = ENTRY_LANE_X = -1.8, Z = 14.5)
    const entryStopLine = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 0.4), lineMat);
    entryStopLine.rotation.x = -Math.PI / 2;
    entryStopLine.position.set(PARKING_SPECS.ENTRY_LANE_X, 0.17, 14.5);
    this.scene.add(entryStopLine);

    // Vạch DỪNG STOP tại cổng ra (Làn ra: X = EXIT_LANE_X = 1.8, Z = 11.4)
    const exitStopLine = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 0.4), lineMat);
    exitStopLine.rotation.x = -Math.PI / 2;
    exitStopLine.position.set(PARKING_SPECS.EXIT_LANE_X, 0.17, 11.4);
    this.scene.add(exitStopLine);

    // Mũi tên sơn chỉ hướng làn đường
    this.drawArrowSymbol(PARKING_SPECS.ENTRY_LANE_X, 18.0, Math.PI);
    this.drawArrowSymbol(PARKING_SPECS.EXIT_LANE_X, 18.0, 0);
  }

  private drawArrowSymbol(x: number, z: number, rotY: number) {
    const arrowGroup = new THREE.Group();
    arrowGroup.position.set(x, 0.17, z);
    arrowGroup.rotation.y = rotY;

    const lineMat = new THREE.MeshBasicMaterial({ color: 0x64748b });
    const stem = new THREE.Mesh(new THREE.PlaneGeometry(0.35, 2.0), lineMat);
    stem.rotation.x = -Math.PI / 2;
    arrowGroup.add(stem);

    const head = new THREE.Mesh(new THREE.ConeGeometry(0.6, 0.9, 3), lineMat);
    head.rotation.x = -Math.PI / 2;
    head.rotation.z = Math.PI;
    head.position.set(0, 0, 1.3);
    arrowGroup.add(head);

    this.scene.add(arrowGroup);
  }

  // ==========================================
  // XÂY DỰNG 4 Ô ĐỖ XE TỪ CẤU HÌNH DUY NHẤT PARKING_SLOTS
  // ==========================================
  private buildParkingBays() {
    const lineMat = new THREE.MeshBasicMaterial({ color: 0x94a3b8 });
    const wheelStopMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.6 });

    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      const slot = PARKING_SLOTS[id];
      const isLeft = slot.center.x < 0;

      const stallGroup = new THREE.Group();
      stallGroup.position.set(slot.center.x, 0.16, slot.center.z);
      // Stall A1/A2 mở về phía +X (hướng làn giữa), Stall B1/B2 mở về phía -X
      stallGroup.rotation.y = isLeft ? 0 : Math.PI;

      const w = slot.length; // 5.6m theo X
      const l = slot.width;  // 3.2m theo Z

      // Vạch sơn biên trên (z = -l/2)
      const lineTop = new THREE.Mesh(new THREE.PlaneGeometry(w, 0.12), lineMat);
      lineTop.rotation.x = -Math.PI / 2;
      lineTop.position.set(0, 0.01, -l / 2);
      stallGroup.add(lineTop);

      // Vạch sơn biên dưới (z = +l/2)
      const lineBottom = new THREE.Mesh(new THREE.PlaneGeometry(w, 0.12), lineMat);
      lineBottom.rotation.x = -Math.PI / 2;
      lineBottom.position.set(0, 0.01, l / 2);
      stallGroup.add(lineBottom);

      // Vạch chặn đuôi ô (x = -w/2)
      const lineBack = new THREE.Mesh(new THREE.PlaneGeometry(0.12, l), lineMat);
      lineBack.rotation.x = -Math.PI / 2;
      lineBack.position.set(-w / 2, 0.01, 0);
      stallGroup.add(lineBack);

      // Gờ chặn bánh xe cao su công nghiệp
      const wheelStop = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.16, 2.2), wheelStopMat);
      wheelStop.position.set(-w / 2 + 1.1, 0.08, 0);
      wheelStop.castShadow = true;
      stallGroup.add(wheelStop);

      // Nhãn tên ô đỗ
      this.drawStallText(stallGroup, id, -w / 2 + 2.0, 0);

      // Trụ đèn LED chỉ thị trạng thái
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.05, 0.05, 3.4, 12),
        new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.8 })
      );
      pole.position.set(-w / 2 + 0.1, 1.7, -l / 2 + 0.1);
      stallGroup.add(pole);

      const indicatorMesh = new THREE.Mesh(
        new THREE.SphereGeometry(0.18, 16, 16),
        new THREE.MeshStandardMaterial({
          color: 0x10b981,
          emissive: 0x10b981,
          emissiveIntensity: 0.8
        })
      );
      indicatorMesh.position.set(-w / 2 + 0.1, 3.4, -l / 2 + 0.1);
      stallGroup.add(indicatorMesh);

      const indicatorLight = new THREE.PointLight(0x10b981, 1.8, 6.0);
      indicatorLight.position.set(-w / 2 + 0.1, 3.4, -l / 2 + 0.1);
      stallGroup.add(indicatorLight);

      this.scene.add(stallGroup);

      this.slotsData[id] = {
        indicatorLight,
        indicatorMesh
      };
    });
  }

  private drawStallText(group: THREE.Group, text: string, x: number, z: number) {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 64px JetBrains Mono, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 64, 64);

    const texture = new THREE.CanvasTexture(canvas);
    const textMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1.4, 1.4),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true })
    );
    textMesh.rotation.x = -Math.PI / 2;
    textMesh.position.set(x, 0.02, z);
    group.add(textMesh);
  }

  // ==========================================
  // BỐT BẢO VỆ & CỔNG BARIE TỰ ĐỘNG
  // ==========================================
  private buildSecurityBoothAndGate() {
    const gateZ = PARKING_SPECS.GATE_Z;

    const boothGroup = new THREE.Group();
    boothGroup.position.set(4.6, 0, gateZ - 0.5);

    const booth = new THREE.Mesh(
      new THREE.BoxGeometry(2.4, 2.8, 3.0),
      new THREE.MeshStandardMaterial({ color: 0x111622, roughness: 0.6 })
    );
    booth.position.y = 1.4;
    boothGroup.add(booth);

    const glass = new THREE.Mesh(
      new THREE.BoxGeometry(2.42, 1.1, 2.2),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.5, metalness: 0.8 })
    );
    glass.position.set(0, 1.6, 0);
    boothGroup.add(glass);

    const roof = new THREE.Mesh(
      new THREE.BoxGeometry(2.8, 0.2, 3.4),
      new THREE.MeshStandardMaterial({ color: 0x1e293b })
    );
    roof.position.y = 2.9;
    boothGroup.add(roof);

    this.scene.add(boothGroup);

    // Trụ Barie tự động màu vàng công nghiệp
    const cabinet = new THREE.Mesh(
      new THREE.BoxGeometry(0.7, 1.6, 0.7),
      new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.4, metalness: 0.5 })
    );
    cabinet.position.set(-3.4, 0.8, gateZ);
    cabinet.castShadow = true;
    this.scene.add(cabinet);

    // Cần chắn Barie cơ học quay quanh trục Z
    this.barrierPivot = new THREE.Group();
    this.barrierPivot.position.set(-3.4, 1.4, gateZ);

    this.outerBoom = new THREE.Group();
    this.outerBoom.position.x = 1.6;
    this.barrierPivot.add(this.outerBoom);
    const addSegment = (parent: THREE.Group, length: number) => {
      const arm = new THREE.Mesh(
        new THREE.CylinderGeometry(0.07, 0.07, length, 16),
        new THREE.MeshStandardMaterial({ color: 0xdc2626 })
      );
      arm.rotation.z = Math.PI / 2;
      arm.position.x = length / 2;
      parent.add(arm);
      for (let x = 0.4; x < length - 0.2; x += 0.8) {
        const stripe = new THREE.Mesh(
          new THREE.CylinderGeometry(0.074, 0.074, 0.28, 16),
          new THREE.MeshBasicMaterial({ color: 0xf8fafc })
        );
        stripe.rotation.z = Math.PI / 2;
        stripe.position.x = x;
        parent.add(stripe);
      }
    };
    addSegment(this.barrierPivot, 1.6);
    addSegment(this.outerBoom, 5.2);
    this.outerBoom.add(new THREE.Mesh(new THREE.SphereGeometry(0.12), new THREE.MeshStandardMaterial({ color: 0x64748b })));
    this.scene.add(this.barrierPivot);

    // Đèn còi báo động khẩn cấp
    this.alarmMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.12, 16, 16),
      new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0x000000 })
    );
    this.alarmMesh.position.set(-3.4, 1.7, gateZ);
    this.scene.add(this.alarmMesh);

    this.alarmBeacon = new THREE.PointLight(0xef4444, 0, 15);
    this.alarmBeacon.position.set(-3.4, 2.0, gateZ);
    this.scene.add(this.alarmBeacon);

    // Trụ Quẹt Thẻ NFC / RFID
    const nfcTotem = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 1.5, 0.4),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4, metalness: 0.6 })
    );
    nfcTotem.position.set(-3.4, 0.75, gateZ + 2.2);
    this.scene.add(nfcTotem);

    const nfcScreen = new THREE.Mesh(
      new THREE.PlaneGeometry(0.28, 0.35),
      new THREE.MeshBasicMaterial({ color: 0x2563eb })
    );
    nfcScreen.position.set(-3.4, 1.1, gateZ + 2.41);
    this.scene.add(nfcScreen);
  }

  private buildGarage() {
    const concrete = new THREE.MeshStandardMaterial({ color: 0x475569 });
    const pipe = new THREE.MeshStandardMaterial({ color: 0xc2413b });
    const device = new THREE.MeshStandardMaterial({ color: 0xf59e0b });
    const lamp = new THREE.MeshBasicMaterial({ color: 0xe0f2fe });
    const box = (size: [number, number, number], pos: [number, number, number], material: THREE.Material) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
      mesh.position.set(...pos);
      this.scene.add(mesh);
      return mesh;
    };
    // Cutaway leaves the approach and most of the ceiling visible from above.
    box([26, 3.6, 0.22], [0, 1.95, -16], concrete);
    box([0.22, 3.6, 36], [-13, 1.95, 2], concrete);
    box([0.22, 3.6, 36], [13, 1.95, 2], concrete);
    box([26, 0.2, 5], [0, 3.85, -13.5], concrete);
    box([15, 0.12, 0.12], [0, 3.4, -12], pipe);
    const heads: Array<[number, number]> = [];
    for (const x of [-7.5, 7.5]) {
      box([0.12, 0.12, 20], [x, 3.4, -2], pipe);
      for (const z of [-3, 2.5]) {
        box([0.12, 0.28, 0.12], [x, 3.26, z], pipe);
        heads.push([x, z]);
      }
    }
    for (const x of [-4, 4]) {
      for (const z of [-10, -2, 6, 14]) {
        box([1.8, 0.08, 0.22], [x, 3.58, z], lamp);
      }
    }
    box([0.28, 0.16, 0.28], [0, 3.5, -0.25], device).name = 'MQ-2';
    for (const [name, x, z, targetX, targetZ] of [
      ['CAM_IN', -4, 8.5, -1.8, 13.5],
      ['CAM_OUT', 4, 17.5, 1.8, 12.5]
    ] as const) {
      const camera = box([0.28, 0.2, 0.42], [x, 2, z], device);
      camera.name = name;
      camera.lookAt(targetX, 0.6, targetZ);
    }
    for (const [name, z] of [['S1', 16.8], ['S2', 9.3]] as const) {
      box([5.8, 0.012, 0.04], [0, 0.17, z], device).name = name;
    }
    const drops = new Float32Array(heads.length * 48 * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(drops, 3));
    this.water = new THREE.Points(geometry, new THREE.PointsMaterial({ color: 0x67e8f9, size: 0.055 }));
    this.water.userData.heads = heads;
    this.water.visible = false;
    this.water.frustumCulled = false;
    this.scene.add(this.water);
  }

  private updateWater(now: number) {
    if (!this.water) return;
    this.water.visible = state.sprinklerActive;
    if (!this.water.visible) return;
    const positions = this.water.geometry.getAttribute('position');
    const heads = this.water.userData.heads as Array<[number, number]>;
    heads.forEach(([x, z], head) => {
      for (let i = 0; i < 48; i++) {
        const progress = (now / 780 + i / 48) % 1;
        const angle = i * 2.39996;
        positions.setXYZ(head * 48 + i, x + Math.cos(angle) * progress, 3.12 - progress * 2.9, z + Math.sin(angle) * progress);
      }
    });
    positions.needsUpdate = true;
  }

  private buildFireSmokeEffect() {
    const particleCount = 45;
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(particleCount * 3);

    for (let i = 0; i < particleCount; i++) {
      positions[i * 3]     = 0 + (Math.random() - 0.5) * 1.5;
      positions[i * 3 + 1] = 2.75 + Math.random() * 0.75;
      positions[i * 3 + 2] = -0.25 + (Math.random() - 0.5) * 1.5;
    }

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({
      color: 0xf59e0b,
      size: 0.35,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending
    });

    this.fireParticles = new THREE.Points(geometry, material);
    this.scene.add(this.fireParticles);
  }

  // ==========================================
  // DỰNG MÔ HÌNH XE Ô TÔ CHUẨN XÁC THEO HỆ TRỤC LOCAL +Z
  // ==========================================
  private createCarMeshBundle(colorHex: number): Car3DMeshBundle {
    const carGroup = new THREE.Group();
    const wheels: THREE.Mesh[] = [];
    const steeringPivots: THREE.Group[] = [];

    const L = PARKING_SPECS.CAR_LENGTH; // 4.6m
    const W = PARKING_SPECS.CAR_WIDTH;  // 2.1m
    const H = PARKING_SPECS.CAR_HEIGHT; // 1.4m

    // 1. Thân xe dưới (Rộng X = 2.1m, Cao Y = 0.65m, Dài Z = 4.6m)
    const bodyMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      roughness: 0.3,
      metalness: 0.6
    });
    const body = new THREE.Mesh(new THREE.BoxGeometry(W, 0.65, L), bodyMat);
    body.position.y = 0.52;
    body.castShadow = true;
    body.receiveShadow = true;
    carGroup.add(body);

    // 2. Cabin kính xe (Mũi xe hướng về +Z)
    const cabin = new THREE.Mesh(
      new THREE.BoxGeometry(W * 0.88, 0.62, 2.3),
      new THREE.MeshStandardMaterial({ color: 0x090d16, roughness: 0.1, metalness: 0.9 })
    );
    cabin.position.set(0, 1.15, -0.2);
    cabin.castShadow = true;
    carGroup.add(cabin);

    // 3. Nóc xe
    const roof = new THREE.Mesh(new THREE.BoxGeometry(W * 0.82, 0.08, 2.1), bodyMat);
    roof.position.set(0, 1.48, -0.2);
    carGroup.add(roof);

    // 4. Đèn pha trước (Tại mũi xe Z = +L/2 = +2.3m)
    const headLightMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const hlLeft = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.16, 0.1), headLightMat);
    hlLeft.position.set(-0.72, 0.6, L / 2);
    carGroup.add(hlLeft);

    const hlRight = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.16, 0.1), headLightMat);
    hlRight.position.set(0.72, 0.6, L / 2);
    carGroup.add(hlRight);

    const frontSpot = new THREE.SpotLight(0xffffff, 2.0, 12, Math.PI / 6, 0.4);
    frontSpot.position.set(0, 0.6, L / 2);
    frontSpot.target.position.set(0, 0.1, 8.0);
    carGroup.add(frontSpot);
    carGroup.add(frontSpot.target);

    // 5. Đèn hậu đỏ (Tại đuôi xe Z = -L/2 = -2.3m)
    const tailLightMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const tlLeft = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.14, 0.1), tailLightMat);
    tlLeft.position.set(-0.72, 0.6, -L / 2);
    carGroup.add(tlLeft);

    const tlRight = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.14, 0.1), tailLightMat);
    tlRight.position.set(0.72, 0.6, -L / 2);
    carGroup.add(tlRight);

    // 5b. Đèn lùi màu trắng (Tại đuôi xe Z = -L/2 = -2.3m, sáng khi gài số lùi REVERSE)
    const reverseLightMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0x000000,
      roughness: 0.2
    });
    const rlLeft = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.12, 0.1), reverseLightMat);
    rlLeft.position.set(-0.35, 0.6, -L / 2);
    carGroup.add(rlLeft);

    const rlRight = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.12, 0.1), reverseLightMat);
    rlRight.position.set(0.35, 0.6, -L / 2);
    carGroup.add(rlRight);

    // 6. 4 Bánh xe (Trục bánh theo Local X, quay quanh X; Bánh trước có steering pivot quanh Y)
    const tireGeo = new THREE.CylinderGeometry(PARKING_SPECS.WHEEL_RADIUS, PARKING_SPECS.WHEEL_RADIUS, 0.28, 20);
    tireGeo.rotateZ(Math.PI / 2); // Trục hình trụ xoay dọc theo trục X
    const tireMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.9 });

    // Trục sau (Z = -WHEELBASE/2 = -1.4m)
    const halfBase = PARKING_SPECS.WHEELBASE / 2; // 1.4m
    const rearPositions = [
      { x: -0.98, z: -halfBase },
      { x:  0.98, z: -halfBase }
    ];
    rearPositions.forEach((p) => {
      const wheel = new THREE.Mesh(tireGeo, tireMat);
      wheel.position.set(p.x, PARKING_SPECS.WHEEL_RADIUS, p.z);
      wheel.castShadow = true;
      carGroup.add(wheel);
      wheels.push(wheel);
    });

    // Trục trước (Z = +WHEELBASE/2 = +1.4m): Có steering pivot bẻ lái quanh trục Y
    const frontPositions = [
      { x: -0.98, z: halfBase },
      { x:  0.98, z: halfBase }
    ];
    frontPositions.forEach((p) => {
      const steerPivot = new THREE.Group();
      steerPivot.position.set(p.x, PARKING_SPECS.WHEEL_RADIUS, p.z);

      const wheel = new THREE.Mesh(tireGeo, tireMat);
      wheel.castShadow = true;
      steerPivot.add(wheel);

      carGroup.add(steerPivot);
      steeringPivots.push(steerPivot);
      wheels.push(wheel);
    });

    // 7. Khung dây footprint debug (khi bật chế độ debug)
    const footprintGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(W, 0.05, L));
    const footprintMat = new THREE.LineBasicMaterial({ color: 0x38bdf8 });
    const debugFootprint = new THREE.LineSegments(footprintGeo, footprintMat);
    debugFootprint.position.y = 0.05;
    debugFootprint.visible = this.debugMode;
    carGroup.add(debugFootprint);

    this.scene.add(carGroup);

    return {
      group: carGroup,
      wheels,
      steeringPivots,
      bodyMesh: body,
      reverseLightMat,
      debugFootprint
    };
  }

  // ==========================================
  // CHẾ ĐỘ DEBUG HIỂN THỊ QUỸ ĐẠO & FOOTPRINT
  // ==========================================
  public toggleDebugMode(): boolean {
    this.debugMode = !this.debugMode;

    for (const bundle of this.carMeshes.values()) {
      if (bundle.debugFootprint) bundle.debugFootprint.visible = this.debugMode;
    }

    if (!this.debugMode) {
      for (const line of this.debugTrajectoryLines.values()) {
        this.scene.remove(line);
      }
      this.debugTrajectoryLines.clear();
    }

    return this.debugMode;
  }

  // ==========================================
  // CHUYỂN GÓC NHÌN CAMERA
  // ==========================================
  public setViewPreset(preset: 'isometric' | 'gate' | 'top') {
    if (preset === 'isometric') {
      this.cameraTargetPos = new THREE.Vector3(22, 26, 28);
      this.cameraLookTarget = new THREE.Vector3(0, 1.2, 3.0);
    } else if (preset === 'gate') {
      this.cameraTargetPos = new THREE.Vector3(-5.8, 3.8, 19.5);
      this.cameraLookTarget = new THREE.Vector3(-1.8, 1.2, 12.8);
    } else if (preset === 'top') {
      this.cameraTargetPos = new THREE.Vector3(0, 38, 0.5);
      this.cameraLookTarget = new THREE.Vector3(0, 0, 0.5);
    }
  }

  // ==========================================
  // VÒNG LẶP RENDER CHÍNH (RENDER LOOP)
  // ==========================================
  private animate() {
    this.animationId = requestAnimationFrame(this.animate);

    const now = performance.now();
    const dt = Math.min((now - this.lastFrameTime) / 1000, 0.05);
    this.lastFrameTime = now;

    // 1. Cập nhật động lực học điều phối từ ParkingController
    parkingController.update(dt);

    // 2. Đồng bộ các thực thể xe 3D di chuyển
    const activeMovements = parkingController.getActiveMovements();
    const currentVehicleIds = new Set<string>();

    for (const [id, move] of activeMovements.entries()) {
      currentVehicleIds.add(id);

      let bundle = this.carMeshes.get(id);
      if (!bundle) {
        bundle = this.createCarMeshBundle(move.entity.color);
        this.carMeshes.set(id, bundle);
      }

      // Cập nhật vị trí & hướng xe đồng bộ từ cùng một mẫu quỹ đạo
      bundle.group.position.set(move.currentPos.x, move.currentPos.y, move.currentPos.z);
      bundle.group.rotation.y = move.currentHeading;

      // Cập nhật góc đánh lái bánh trước (Steering Pivot Y)
      bundle.steeringPivots.forEach((pivot) => {
        pivot.rotation.y = move.steerAngle;
      });

      // Cập nhật góc lăn bánh xe quanh trục X
      bundle.wheels.forEach((wheel) => {
        wheel.rotation.x = move.wheelRotation;
      });

      // Bật đèn lùi khi xe cài số lùi (REVERSE)
      const isReversing = (move.gear === 'REVERSE');
      bundle.reverseLightMat.emissive.setHex(isReversing ? 0xffffff : 0x000000);

      // Hiển thị đường chạy debug
      if (this.debugMode) {
        if (!this.debugTrajectoryLines.has(id) && move.trajectory.points.length > 0) {
          const linePts = move.trajectory.points.map((p) => new THREE.Vector3(p.x, 0.28, p.z));
          const lineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
          const lineMat = new THREE.LineBasicMaterial({ color: 0x10b981, linewidth: 2 });
          const line = new THREE.Line(lineGeo, lineMat);
          this.scene.add(line);
          this.debugTrajectoryLines.set(id, line);
        }
      }
    }

    // Xóa xe đã xuất bãi
    for (const [id, bundle] of this.carMeshes.entries()) {
      if (!currentVehicleIds.has(id)) {
        this.scene.remove(bundle.group);
        bundle.group.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const m = obj as THREE.Mesh;
            m.geometry.dispose();
            if (Array.isArray(m.material)) m.material.forEach((mat) => mat.dispose());
            else m.material.dispose();
          }
        });
        this.carMeshes.delete(id);

        const debugLine = this.debugTrajectoryLines.get(id);
        if (debugLine) {
          this.scene.remove(debugLine);
          this.debugTrajectoryLines.delete(id);
        }
      }
    }

    // 3. Cập nhật góc Barie
    if (this.barrierPivot) {
      this.barrierPivot.rotation.z = THREE.MathUtils.degToRad(state.barrierCurrentAngle);
    }

    if (this.outerBoom && this.barrierPivot) this.outerBoom.rotation.z = -this.barrierPivot.rotation.z;
    this.updateWater(now);

    // 4. Đồng bộ màu đèn LED chỉ thị tại 4 ô đỗ
    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      const data = this.slotsData[id];
      if (!data) return;

      const slotStatus = state.slots[id];
      let colorHex = 0x10b981; // Xanh: Trống (VACANT)

      if (slotStatus === 'OCCUPIED') {
        colorHex = 0xef4444; // Đỏ: Đã có xe đỗ
      } else if (slotStatus === 'APPROACHING' || slotStatus === 'RESERVED') {
        colorHex = 0xf59e0b; // Vàng hổ phách: Đang có xe tiến vào
      }

      (data.indicatorMesh.material as THREE.MeshStandardMaterial).color.setHex(colorHex);
      (data.indicatorMesh.material as THREE.MeshStandardMaterial).emissive.setHex(colorHex);
      data.indicatorLight.color.setHex(colorHex);
    });

    // 5. Còi đèn cảnh báo khẩn cấp (Emergency Beacon)
    if (state.emergency) {
      const flash = (Math.sin(now * 0.015) > 0);
      if (this.alarmBeacon) this.alarmBeacon.intensity = flash ? 3.5 : 0.2;
      if (this.alarmMesh) {
        (this.alarmMesh.material as THREE.MeshStandardMaterial).emissive.setHex(flash ? 0xef4444 : 0x000000);
      }
      if (this.fireParticles) {
        (this.fireParticles.material as THREE.PointsMaterial).opacity = 0.65;
        this.fireParticles.rotation.y += 0.02;
      }
    } else {
      if (this.alarmBeacon) this.alarmBeacon.intensity = 0;
      if (this.alarmMesh) {
        (this.alarmMesh.material as THREE.MeshStandardMaterial).emissive.setHex(0x000000);
      }
      if (this.fireParticles) {
        (this.fireParticles.material as THREE.PointsMaterial).opacity = 0;
      }
    }

    // 6. Camera Orbit interpolation
    if (this.cameraTargetPos && this.cameraLookTarget) {
      this.camera.position.lerp(this.cameraTargetPos, 0.08);
      this.controls.target.lerp(this.cameraLookTarget, 0.08);

      if (this.camera.position.distanceTo(this.cameraTargetPos) < 0.2) {
        this.cameraTargetPos = null;
        this.cameraLookTarget = null;
      }
    }

    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  private onWindowResize = () => {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  };

  public dispose() {
    cancelAnimationFrame(this.animationId);
    window.removeEventListener('resize', this.onWindowResize);
    this.controls.dispose();
    this.renderer.dispose();
    if (this.container.contains(this.renderer.domElement)) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
