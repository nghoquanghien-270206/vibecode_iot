import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { state, SlotId } from './state';
import { parkingController, VehicleMovementState } from './parkingController';
import { PARKING_SPECS, PARKING_SLOTS, ParkingSlotConfig } from './parkingConfig';

interface Car3DMeshBundle {
  group: THREE.Group;
  wheels: THREE.Mesh[];
  steeringPivots: THREE.Group[];
  bodyMesh: THREE.Mesh;
  reverseLightMat: THREE.MeshStandardMaterial;
  debugFootprint?: THREE.LineSegments;
  driverWindowMesh: THREE.Mesh;
  driverArmGroup: THREE.Group;
  sleeveMesh: THREE.Mesh;
  handMesh: THREE.Mesh;
  heldCardMesh: THREE.Mesh;
  plateSprite: THREE.Sprite;
  lastPlateText: string;
}

function createLicensePlateTexture(plateText: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 72;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 256, 72);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 6;
  ctx.strokeRect(4, 4, 248, 64);
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 34px "JetBrains Mono", Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(plateText, 128, 38);
  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  return tex;
}

function createLabelCanvasTexture(text: string, bgColor: string, textColor: string, width = 256, height = 64): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = textColor;
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, width - 4, height - 4);
  ctx.fillStyle = textColor;
  ctx.font = 'bold 22px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, width / 2, height / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearFilter;
  return texture;
}

export class CityParking3D {
  private container: HTMLElement;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private controls: OrbitControls;
  private animationId: number = 0;
  private lastFrameTime: number = performance.now();

  // Cần chắn 2 Barie cơ khí gập độc lập (Làn Vào & Làn Ra)
  private barrierPivot: THREE.Group | null = null;
  private outerBoom: THREE.Group | null = null;
  private barrierOutPivot: THREE.Group | null = null;
  private outerOutBoom: THREE.Group | null = null;
  private entryCabinet: THREE.Mesh | null = null;
  private mpuIndicatorMat: THREE.MeshStandardMaterial | null = null;

  // Hệ thống ánh sáng chính & đèn khẩn cấp R4 (LDR Mất điện)
  private ambientLight: THREE.HemisphereLight | null = null;
  private mainSun: THREE.DirectionalLight | null = null;
  private fillLight: THREE.DirectionalLight | null = null;
  private ceilingLampMat: THREE.MeshBasicMaterial | null = null;
  private emgLights: THREE.PointLight[] = [];
  private emgLampMats: THREE.MeshStandardMaterial[] = [];

  // Quạt hút thông gió R2, Bơm ngập R3 & Mặt nước ngập dâng (US-W)
  private exhaustFanRotor: THREE.Group | null = null;
  private fanLedMat: THREE.MeshStandardMaterial | null = null;
  private drainPumpLedMat: THREE.MeshStandardMaterial | null = null;
  private floodWaterMesh: THREE.Mesh | null = null;
  private currentFloodY: number = 0.14;

  // Đèn còi báo động khẩn cấp, cháy & khí thải
  private alarmBeacon: THREE.PointLight | null = null;
  private alarmMesh: THREE.Mesh | null = null;
  private fireParticles: THREE.Points | null = null;
  private gasParticles: THREE.Points | null = null;
  private water: THREE.Points | null = null;

  // Dữ liệu đèn LED chỉ thị 4 ô đỗ
  private slotsData: Record<SlotId, {
    indicatorLight: THREE.PointLight;
    indicatorMesh: THREE.Mesh;
  }> = {} as any;

  // Thiết bị kiểm soát cổng làn vào / ra
  private dispenserGroup: THREE.Group | null = null;
  private dispenserButtonMesh: THREE.Mesh | null = null;
  private dispenserButtonTarget: THREE.Object3D | null = null;
  private dispenserCardMesh: THREE.Mesh | null = null;
  private dispenserCardSlotTarget: THREE.Object3D | null = null;
  private dispenserBeaconLight: THREE.PointLight | null = null;
  private dispenserScreenMesh: THREE.Mesh | null = null;

  private exitTotemGroup: THREE.Group | null = null;
  private exitTotemTargetMesh: THREE.Mesh | null = null;
  private exitTotemBeaconLight: THREE.PointLight | null = null;
  private exitTotemScreenMesh: THREE.Mesh | null = null;

  // Cụm Camera CAM_IN và CAM_OUT
  private camInGroup: THREE.Group | null = null;
  private camOutGroup: THREE.Group | null = null;

  // Raycaster tương tác click chuột
  private raycaster = new THREE.Raycaster();
  private mouse = new THREE.Vector2();
  private interactiveObjects: THREE.Object3D[] = [];

  // Callbacks tương tác từ click 3D
  public onDispenserClick?: () => void;
  public onExitPostClick?: () => void;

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

    // 1. Scene & Môi trường hầm xe
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0a0e17);
    this.scene.fog = new THREE.FogExp2(0x0a0e17, 0.012);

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
    this.controls.minDistance = 4;
    this.controls.maxDistance = 80;
    this.controls.maxPolarAngle = Math.PI / 2.02;

    // 3. Xây dựng môi trường không gian
    this.setupLighting();
    this.buildGroundAndRoads();
    this.buildParkingBays();
    this.buildSecurityBoothAndGate();
    this.buildGarage();
    this.buildFireSmokeEffect();

    // 4. Lắng nghe tương tác Raycaster
    this.renderer.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.addEventListener('pointermove', this.onPointerMove);

    // 5. Bắt đầu Render Loop
    this.animate = this.animate.bind(this);
    this.animationId = requestAnimationFrame(this.animate);

    window.addEventListener('resize', this.onWindowResize);
  }

  // ==========================================
  // ÁNH SÁNG & ĐÔ THỊ
  // ==========================================
  private setupLighting() {
    this.ambientLight = new THREE.HemisphereLight(0x94a3b8, 0x0f172a, 1.2);
    this.scene.add(this.ambientLight);

    this.mainSun = new THREE.DirectionalLight(0xf8fafc, 1.8);
    this.mainSun.position.set(25, 45, 20);
    this.mainSun.castShadow = true;
    this.mainSun.shadow.mapSize.width = 1024;
    this.mainSun.shadow.mapSize.height = 1024;
    this.mainSun.shadow.camera.near = 0.5;
    this.mainSun.shadow.camera.far = 120;
    this.mainSun.shadow.camera.left = -20;
    this.mainSun.shadow.camera.right = 20;
    this.mainSun.shadow.camera.top = 22;
    this.mainSun.shadow.camera.bottom = -22;
    this.mainSun.shadow.bias = -0.0003;
    this.scene.add(this.mainSun);

    this.fillLight = new THREE.DirectionalLight(0x38bdf8, 0.4);
    this.fillLight.position.set(-20, 15, -20);
    this.scene.add(this.fillLight);
  }

  private buildGroundAndRoads() {
    const groundGeo = new THREE.PlaneGeometry(100, 100);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x090d16,
      roughness: 0.95,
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

    // Vạch DỪNG STOP trước máy phát thẻ (Làn vào: X = -1.8, Z = 15.8)
    const entryStopLine = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 0.45), lineMat);
    entryStopLine.rotation.x = -Math.PI / 2;
    entryStopLine.position.set(PARKING_SPECS.ENTRY_LANE_X, 0.17, PARKING_SPECS.ENTRY_STOP_Z);
    this.scene.add(entryStopLine);

    // Vạch DỪNG STOP tại cổng ra sát cabin (Làn ra: X = 1.8, Z = 11.2)
    const exitStopLine = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 0.45), lineMat);
    exitStopLine.rotation.x = -Math.PI / 2;
    exitStopLine.position.set(PARKING_SPECS.EXIT_LANE_X, 0.17, 11.2);
    this.scene.add(exitStopLine);

    // Mũi tên sơn chỉ hướng làn đường
    this.drawArrowSymbol(PARKING_SPECS.ENTRY_LANE_X, 18.2, Math.PI);
    this.drawArrowSymbol(PARKING_SPECS.EXIT_LANE_X, 18.2, 0);
  }

  private drawArrowSymbol(x: number, z: number, rotY: number) {
    const arrowGroup = new THREE.Group();
    arrowGroup.position.set(x, 0.17, z);
    arrowGroup.rotation.y = rotY;

    const lineMat = new THREE.MeshBasicMaterial({ color: 0x64748b });
    const stem = new THREE.Mesh(new THREE.PlaneGeometry(0.35, 2.0), lineMat);
    stem.rotation.x = -Math.PI / 2;
    arrowGroup.add(stem);

    const headGeo = new THREE.BufferGeometry();
    const vertices = new Float32Array([
      -0.65, 0, -1.0,
       0.65, 0, -1.0,
       0.0,  0, -2.1
    ]);
    headGeo.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
    headGeo.computeVertexNormals();
    const head = new THREE.Mesh(headGeo, lineMat);
    arrowGroup.add(head);

    this.scene.add(arrowGroup);
  }

  private buildParkingBays() {
    const lineMat = new THREE.MeshBasicMaterial({ color: 0x94a3b8 });
    const wheelStopMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.6 });

    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      const slot = PARKING_SLOTS[id];
      const isLeft = slot.center.x < 0;

      const stallGroup = new THREE.Group();
      stallGroup.position.set(slot.center.x, 0.16, slot.center.z);
      stallGroup.rotation.y = isLeft ? 0 : Math.PI;

      const w = slot.length;
      const l = slot.width;

      const lineTop = new THREE.Mesh(new THREE.PlaneGeometry(w, 0.12), lineMat);
      lineTop.rotation.x = -Math.PI / 2;
      lineTop.position.set(0, 0.01, -l / 2);
      stallGroup.add(lineTop);

      const lineBottom = new THREE.Mesh(new THREE.PlaneGeometry(w, 0.12), lineMat);
      lineBottom.rotation.x = -Math.PI / 2;
      lineBottom.position.set(0, 0.01, l / 2);
      stallGroup.add(lineBottom);

      const lineBack = new THREE.Mesh(new THREE.PlaneGeometry(0.12, l), lineMat);
      lineBack.rotation.x = -Math.PI / 2;
      lineBack.position.set(-w / 2, 0.01, 0);
      stallGroup.add(lineBack);

      const wheelStop = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.16, 2.2), wheelStopMat);
      wheelStop.position.set(-w / 2 + 1.1, 0.08, 0);
      wheelStop.castShadow = true;
      stallGroup.add(wheelStop);

      this.drawStallText(stallGroup, id, -w / 2 + 2.0, 0);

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

      // Cảm biến siêu âm HC-SR04 gắn trần tâm ô đỗ (US-A1..US-B2)
      const usGroup = new THREE.Group();
      usGroup.position.set(0, 3.28, 0);
      const usPcb = new THREE.Mesh(
        new THREE.BoxGeometry(0.45, 0.06, 0.22),
        new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.4, metalness: 0.3 })
      );
      usGroup.add(usPcb);
      const eyeMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.85, roughness: 0.2 });
      for (const offset of [-0.12, 0.12]) {
        const eye = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.065, 0.09, 12), eyeMat);
        eye.position.set(offset, -0.06, 0);
        usGroup.add(eye);
      }
      stallGroup.add(usGroup);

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
  // BỐT BẢO VỆ, CỔNG BARIE GẬP, MÁY PHÁT & TRỤ TRẢ THẺ
  // ==========================================
  private buildSecurityBoothAndGate() {
    const gateZ = PARKING_SPECS.GATE_Z;

    // 1. Cabin bảo vệ tại (4.6, 0, 12.3)
    const boothGroup = new THREE.Group();
    boothGroup.position.set(PARKING_SPECS.CABIN_POS.x, 0, PARKING_SPECS.CABIN_POS.z);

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

    // Cửa sổ giao dịch hướng ra làn xe (+X nhìn ra làn ra)
    const serviceWindow = new THREE.Mesh(
      new THREE.PlaneGeometry(1.2, 0.9),
      new THREE.MeshBasicMaterial({ color: 0x0284c7, transparent: true, opacity: 0.7 })
    );
    serviceWindow.rotation.y = -Math.PI / 2;
    serviceWindow.position.set(-1.22, 1.5, 0);
    boothGroup.add(serviceWindow);

    this.scene.add(boothGroup);

    // 2. Hai trụ Barie tự động màu vàng công nghiệp: Làn Vào (-3.4) & Làn Ra (+3.4)
    const cabinetMat = new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.4, metalness: 0.5 });
    this.entryCabinet = new THREE.Mesh(new THREE.BoxGeometry(0.65, 1.6, 0.65), cabinetMat);
    this.entryCabinet.position.set(PARKING_SPECS.BARRIER_POS.x, 0.8, gateZ);
    this.entryCabinet.castShadow = true;
    this.scene.add(this.entryCabinet);

    // Module gia tốc kế MPU6050 gắn trên trụ Barie làn vào (phát hiện va chạm)
    this.mpuIndicatorMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7, emissiveIntensity: 0.5 });
    const mpuBox = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.12, 0.24), this.mpuIndicatorMat);
    mpuBox.position.set(0, 0.86, 0);
    this.entryCabinet.add(mpuBox);

    const exitCabinet = new THREE.Mesh(new THREE.BoxGeometry(0.65, 1.6, 0.65), cabinetMat);
    exitCabinet.position.set(3.4, 0.8, gateZ);
    exitCabinet.castShadow = true;
    this.scene.add(exitCabinet);

    const addSegment = (parent: THREE.Group, length: number, dir: 1 | -1) => {
      const arm = new THREE.Mesh(
        new THREE.CylinderGeometry(0.065, 0.065, length, 16),
        new THREE.MeshStandardMaterial({ color: 0xdc2626 })
      );
      arm.rotation.z = Math.PI / 2;
      arm.position.x = dir * (length / 2);
      parent.add(arm);

      for (let x = 0.35; x < length - 0.18; x += 0.7) {
        const stripe = new THREE.Mesh(
          new THREE.CylinderGeometry(0.07, 0.07, 0.25, 16),
          new THREE.MeshBasicMaterial({ color: 0xf8fafc })
        );
        stripe.rotation.z = Math.PI / 2;
        stripe.position.x = dir * x;
        parent.add(stripe);
      }
    };

    // 3A. Barie gập Làn Vào (Servo 1): từ X = -3.4 vươn sang phải tới X = -0.2 (L1=1.1m, L2=2.1m)
    this.barrierPivot = new THREE.Group();
    this.barrierPivot.position.set(PARKING_SPECS.BARRIER_POS.x, PARKING_SPECS.BARRIER_POS.y, gateZ);
    this.outerBoom = new THREE.Group();
    this.outerBoom.position.x = 1.1;
    this.barrierPivot.add(this.outerBoom);
    addSegment(this.barrierPivot, 1.1, 1);
    addSegment(this.outerBoom, 2.1, 1);
    this.outerBoom.add(new THREE.Mesh(new THREE.SphereGeometry(0.11), new THREE.MeshStandardMaterial({ color: 0x64748b })));
    this.scene.add(this.barrierPivot);

    // 3B. Barie gập Làn Ra (Servo 2): từ X = +3.4 vươn sang trái tới X = +0.2 (L1=1.1m, L2=2.1m)
    this.barrierOutPivot = new THREE.Group();
    this.barrierOutPivot.position.set(3.4, PARKING_SPECS.BARRIER_POS.y, gateZ);
    this.outerOutBoom = new THREE.Group();
    this.outerOutBoom.position.x = -1.1;
    this.barrierOutPivot.add(this.outerOutBoom);
    addSegment(this.barrierOutPivot, 1.1, -1);
    addSegment(this.outerOutBoom, 2.1, -1);
    this.outerOutBoom.add(new THREE.Mesh(new THREE.SphereGeometry(0.11), new THREE.MeshStandardMaterial({ color: 0x64748b })));
    this.scene.add(this.barrierOutPivot);

    // Đèn còi báo động khẩn cấp
    this.alarmMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.12, 16, 16),
      new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0x000000 })
    );
    this.alarmMesh.position.set(PARKING_SPECS.BARRIER_POS.x, 1.7, gateZ);
    this.scene.add(this.alarmMesh);

    this.alarmBeacon = new THREE.PointLight(0xef4444, 0, 15);
    this.alarmBeacon.position.set(PARKING_SPECS.BARRIER_POS.x, 2.0, gateZ);
    this.scene.add(this.alarmBeacon);

    // 4. Máy phát thẻ RFID tự động bên làn vào
    this.buildCardDispenser();

    // 5. Trụ quét / trả thẻ RFID bên làn ra sát cabin
    this.buildExitTotem();
  }

  // ==========================================
  // MÁY CẤP THẺ RFID TỰ ĐỘNG (LÀN VÀO - BÊN TRÁI XE)
  // Tọa độ (-3.25, 0.15, 15.6) ngay cạnh cửa kính tài xế
  // Nút bấm và khe thẻ được tinh chỉnh cao độ để tay vươn gần ngang qua cửa kính hạ
  // ==========================================
  private buildCardDispenser() {
    const pos = PARKING_SPECS.DISPENSER_POS;
    this.dispenserGroup = new THREE.Group();
    this.dispenserGroup.position.set(pos.x, pos.y, pos.z);

    // Đế kim loại gắn sàn
    const basePlate = new THREE.Mesh(
      new THREE.BoxGeometry(0.55, 0.08, 0.55),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.6, metalness: 0.8 })
    );
    basePlate.position.y = 0.04;
    this.dispenserGroup.add(basePlate);

    // Thân trụ máy màu xanh công nghiệp / slate
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.46, 1.52, 0.46),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.35, metalness: 0.65 })
    );
    body.position.y = 0.80;
    this.dispenserGroup.add(body);

    // Mặt thao tác hướng sang +X (hướng trực diện cửa kính xe vào)
    // Biển hiệu "CẤP THẺ RFID"
    const signTexture = createLabelCanvasTexture('CẤP THẺ RFID', '#0284c7', '#ffffff', 256, 64);
    const signPlate = new THREE.Mesh(
      new THREE.PlaneGeometry(0.42, 0.13),
      new THREE.MeshBasicMaterial({ map: signTexture })
    );
    signPlate.rotation.y = Math.PI / 2;
    signPlate.position.set(0.235, 1.45, 0);
    this.dispenserGroup.add(signPlate);

    // Màn hình hiển thị trạng thái LED mini
    const screenTexture = createLabelCanvasTexture('XIN MỜI BẤM NÚT', '#090d16', '#22c55e', 256, 64);
    this.dispenserScreenMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.38, 0.11),
      new THREE.MeshBasicMaterial({ map: screenTexture })
    );
    this.dispenserScreenMesh.rotation.y = Math.PI / 2;
    this.dispenserScreenMesh.position.set(0.235, 1.30, 0);
    this.dispenserGroup.add(this.dispenserScreenMesh);

    // Nút bấm xanh "LẤY THẺ" nổi bật hình trụ tròn (Cao độ y=1.14 trên trụ -> World Y = 1.29m, gần ngang tầm vai người lái)
    const btnBase = new THREE.Mesh(
      new THREE.CylinderGeometry(0.065, 0.065, 0.02, 24),
      new THREE.MeshStandardMaterial({ color: 0x0284c7, metalness: 0.8 })
    );
    btnBase.rotation.z = Math.PI / 2;
    btnBase.position.set(0.235, 1.14, 0);
    this.dispenserGroup.add(btnBase);

    this.dispenserButtonMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.052, 0.052, 0.035, 24),
      new THREE.MeshStandardMaterial({
        color: 0x22c55e,
        emissive: 0x16a34a,
        emissiveIntensity: 0.8,
        roughness: 0.2
      })
    );
    this.dispenserButtonMesh.rotation.z = Math.PI / 2;
    this.dispenserButtonMesh.position.set(0.255, 1.14, 0);
    this.dispenserButtonMesh.name = 'BTN_TAKE_CARD';
    this.dispenserGroup.add(this.dispenserButtonMesh);
    this.interactiveObjects.push(this.dispenserButtonMesh);

    // Điểm mốc tâm mặt nút bấm để cánh tay tài xế căn tọa độ chạm chuẩn xác
    this.dispenserButtonTarget = new THREE.Object3D();
    this.dispenserButtonTarget.position.set(0.275, 1.14, 0);
    this.dispenserGroup.add(this.dispenserButtonTarget);

    // Nhãn nút bấm
    const btnLabelTexture = createLabelCanvasTexture('BẤM LẤY THẺ', '#1e293b', '#f8fafc', 160, 40);
    const btnLabel = new THREE.Mesh(
      new THREE.PlaneGeometry(0.24, 0.055),
      new THREE.MeshBasicMaterial({ map: btnLabelTexture, transparent: true })
    );
    btnLabel.rotation.y = Math.PI / 2;
    btnLabel.position.set(0.235, 1.03, 0);
    this.dispenserGroup.add(btnLabel);

    // Khe nhả thẻ RFID (Card Slot) tại cao độ y=0.90 trên trụ -> World Y = 1.05m
    const slotRim = new THREE.Mesh(
      new THREE.BoxGeometry(0.02, 0.03, 0.18),
      new THREE.MeshStandardMaterial({ color: 0x090d16, roughness: 0.9 })
    );
    slotRim.position.set(0.235, 0.90, 0);
    this.dispenserGroup.add(slotRim);

    // Thẻ RFID trượt ra từ khe
    const cardGeo = new THREE.BoxGeometry(0.12, 0.005, 0.08);
    const cardMat = new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      emissive: 0x0284c7,
      emissiveIntensity: 0.4,
      roughness: 0.2
    });
    this.dispenserCardMesh = new THREE.Mesh(cardGeo, cardMat);
    this.dispenserCardMesh.position.set(0.235, 0.90, 0);
    this.dispenserCardMesh.visible = false;
    this.dispenserGroup.add(this.dispenserCardMesh);

    // Điểm mốc nhận thẻ tại khe nhả để điều khiển bàn tay hạ xuống kẹp thẻ
    this.dispenserCardSlotTarget = new THREE.Object3D();
    this.dispenserCardSlotTarget.position.set(0.245 + 0.09, 0.90, 0);
    this.dispenserGroup.add(this.dispenserCardSlotTarget);

    // Đèn beacon chỉ thị trạng thái đỉnh máy
    this.dispenserBeaconLight = new THREE.PointLight(0x22c55e, 1.5, 4.0);
    this.dispenserBeaconLight.position.set(0, 1.62, 0);
    this.dispenserGroup.add(this.dispenserBeaconLight);

    const beaconMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.06, 0.06, 0.08, 16),
      new THREE.MeshStandardMaterial({ color: 0x22c55e, emissive: 0x22c55e, emissiveIntensity: 0.9 })
    );
    beaconMesh.position.set(0, 1.58, 0);
    this.dispenserGroup.add(beaconMesh);

    this.scene.add(this.dispenserGroup);
  }

  // ==========================================
  // TRỤ QUÉT / TRẢ THẺ RFID (LÀN RA - SÁT CABIN BÊN PHẢI)
  // ==========================================
  private buildExitTotem() {
    const pos = PARKING_SPECS.EXIT_TOTEM_POS;
    this.exitTotemGroup = new THREE.Group();
    this.exitTotemGroup.position.set(pos.x, pos.y, pos.z);

    // Đế gắn sàn
    const basePlate = new THREE.Mesh(
      new THREE.BoxGeometry(0.48, 0.08, 0.48),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.6, metalness: 0.8 })
    );
    basePlate.position.y = 0.04;
    this.exitTotemGroup.add(basePlate);

    // Thân trụ màu xám đậm
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.38, 1.40, 0.38),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4, metalness: 0.6 })
    );
    body.position.y = 0.74;
    this.exitTotemGroup.add(body);

    // Mặt thao tác hướng sang -X (hướng trực diện cửa xe làn ra)
    const signTexture = createLabelCanvasTexture('TRẢ THẺ RFID', '#ea580c', '#ffffff', 256, 64);
    const signPlate = new THREE.Mesh(
      new THREE.PlaneGeometry(0.34, 0.12),
      new THREE.MeshBasicMaterial({ map: signTexture })
    );
    signPlate.rotation.y = -Math.PI / 2;
    signPlate.position.set(-0.195, 1.30, 0);
    this.exitTotemGroup.add(signPlate);

    // Vùng quẹt thẻ cảm ứng không tiếp xúc (Target pad) ngang tầm cửa xe (World Y = 1.15m)
    const padBorder = new THREE.Mesh(
      new THREE.BoxGeometry(0.015, 0.28, 0.28),
      new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.8 })
    );
    padBorder.position.set(-0.195, 1.00, 0);
    this.exitTotemGroup.add(padBorder);

    this.exitTotemTargetMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.24, 0.24),
      new THREE.MeshStandardMaterial({
        color: 0x0284c7,
        emissive: 0x0284c7,
        emissiveIntensity: 0.6,
        roughness: 0.3
      })
    );
    this.exitTotemTargetMesh.rotation.y = -Math.PI / 2;
    this.exitTotemTargetMesh.position.set(-0.205, 1.00, 0);
    this.exitTotemTargetMesh.name = 'EXIT_RFID_POST';
    this.exitTotemGroup.add(this.exitTotemTargetMesh);
    this.interactiveObjects.push(this.exitTotemTargetMesh);

    // Màn hình hiển thị cước phí / trạng thái
    const screenTexture = createLabelCanvasTexture('QUÉT THẺ RA', '#090d16', '#38bdf8', 256, 64);
    this.exitTotemScreenMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.32, 0.1),
      new THREE.MeshBasicMaterial({ map: screenTexture })
    );
    this.exitTotemScreenMesh.rotation.y = -Math.PI / 2;
    this.exitTotemScreenMesh.position.set(-0.195, 0.76, 0);
    this.exitTotemGroup.add(this.exitTotemScreenMesh);

    // Đèn beacon 3 trạng thái đỉnh trụ
    this.exitTotemBeaconLight = new THREE.PointLight(0x38bdf8, 1.2, 4.0);
    this.exitTotemBeaconLight.position.set(0, 1.52, 0);
    this.exitTotemGroup.add(this.exitTotemBeaconLight);

    const beaconMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.055, 0.08, 16),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 0.8 })
    );
    beaconMesh.position.set(0, 1.48, 0);
    this.exitTotemGroup.add(beaconMesh);

    this.scene.add(this.exitTotemGroup);
  }

  // Getter tọa độ thế giới các đích tương tác
  public getDispenserButtonWorldPos(out = new THREE.Vector3()): THREE.Vector3 {
    if (this.dispenserButtonTarget) {
      this.dispenserButtonTarget.getWorldPosition(out);
    } else {
      out.set(-2.975, 1.29, 15.60);
    }
    return out;
  }

  public getDispenserSlotWorldPos(out = new THREE.Vector3()): THREE.Vector3 {
    if (this.dispenserCardSlotTarget) {
      this.dispenserCardSlotTarget.getWorldPosition(out);
    } else {
      out.set(-2.915, 1.05, 15.60);
    }
    return out;
  }

  public getExitTotemTargetWorldPos(out = new THREE.Vector3()): THREE.Vector3 {
    if (this.exitTotemTargetMesh) {
      this.exitTotemTargetMesh.getWorldPosition(out);
    } else {
      out.set(3.045, 1.15, 10.60);
    }
    return out;
  }

  // ==========================================
  // HẦM XE, TUYẾN ỐNG TRẦN, MQ-2 VÀ CỤM CAMERA
  // ==========================================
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

    // Vách và mặt cắt hầm xe (thông thủy 3.6m, mặt dưới trần Y = 3.75m)
    box([26, 3.6, 0.22], [0, 1.95, -16], concrete);
    box([0.22, 3.6, 36], [-13, 1.95, 2], concrete);
    box([0.22, 3.6, 36], [13, 1.95, 2], concrete);
    box([26, 0.2, 5], [0, 3.85, -13.5], concrete);

    // Tuyến ống PCCC treo trần Y = 3.4m, nhánh WA (-7.5) và WB (7.5)
    box([15, 0.12, 0.12], [0, 3.4, -12], pipe);
    const heads: Array<[number, number]> = [];
    for (const x of [-7.5, 7.5]) {
      box([0.12, 0.12, 20], [x, 3.4, -2], pipe);
      for (const z of [-3, 2.5]) {
        box([0.12, 0.28, 0.12], [x, 3.26, z], pipe);
        heads.push([x, z]);
      }
    }

    // Đèn tuýp LED gắn trần (có thể tối đi khi mô phỏng mất điện LDR)
    this.ceilingLampMat = new THREE.MeshBasicMaterial({ color: 0xe0f2fe });
    for (const x of [-4, 4]) {
      for (const z of [-10, -2, 6, 14]) {
        box([1.8, 0.08, 0.22], [x, 3.58, z], this.ceilingLampMat);
      }
    }

    // Cụm Đèn Chiếu Sáng Khẩn Cấp & Chỉ Dẫn Lối Thoát Hiểm (Relay R4)
    const emgCoords: Array<[number, number, number]> = [
      [-12.6, 3.1, -5.0],
      [12.6, 3.1, -5.0],
      [-12.6, 3.1, 6.0],
      [12.6, 3.1, 6.0]
    ];
    emgCoords.forEach(([ex, ey, ez]) => {
      const mat = new THREE.MeshStandardMaterial({
        color: 0x166534,
        emissive: 0x000000,
        emissiveIntensity: 0
      });
      this.emgLampMats.push(mat);
      const fixture = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.32, 0.95), mat);
      fixture.position.set(ex, ey, ez);
      this.scene.add(fixture);

      const pt = new THREE.PointLight(0x86efac, 0, 14);
      pt.position.set(ex > 0 ? ex - 0.8 : ex + 0.8, ey - 0.3, ez);
      this.scene.add(pt);
      this.emgLights.push(pt);
    });

    // Quạt Hút Thông Gió Gắn Trần (Relay R2 - Chống báo cháy giả MQ-2)
    const fanGroup = new THREE.Group();
    fanGroup.position.set(0, 3.55, -6.5);
    const fanFrame = new THREE.Mesh(
      new THREE.BoxGeometry(1.7, 0.22, 1.7),
      new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.7, roughness: 0.4 })
    );
    fanGroup.add(fanFrame);
    this.exhaustFanRotor = new THREE.Group();
    this.exhaustFanRotor.position.y = -0.06;
    const bladeMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.8, roughness: 0.3 });
    for (let i = 0; i < 4; i++) {
      const blade = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.03, 0.22), bladeMat);
      blade.rotation.y = (i * Math.PI) / 4;
      this.exhaustFanRotor.add(blade);
    }
    fanGroup.add(this.exhaustFanRotor);
    this.fanLedMat = new THREE.MeshStandardMaterial({ color: 0x334155, emissive: 0x000000 });
    const fanLed = new THREE.Mesh(new THREE.SphereGeometry(0.08, 12, 12), this.fanLedMat);
    fanLed.position.set(0.75, -0.12, 0.75);
    fanGroup.add(fanLed);
    this.scene.add(fanGroup);

    // Hố ga thu nước (US-W) + Bơm thoát nước ngập (Relay R3) & Mặt nước ngập dâng
    const sumpGrate = new THREE.Mesh(
      new THREE.BoxGeometry(1.6, 0.04, 1.6),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.9, metalness: 0.6 })
    );
    sumpGrate.position.set(0, 0.16, -11.5);
    this.scene.add(sumpGrate);

    const sumpSensor = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 0.18, 0.22),
      new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.4 })
    );
    sumpSensor.position.set(0, 0.45, -12.3);
    sumpSensor.name = 'US-W';
    this.scene.add(sumpSensor);

    const drainPumpBody = new THREE.Mesh(
      new THREE.CylinderGeometry(0.35, 0.38, 0.75, 16),
      new THREE.MeshStandardMaterial({ color: 0x1d4ed8, metalness: 0.6, roughness: 0.35 })
    );
    drainPumpBody.position.set(-2.4, 0.52, -14.6);
    this.scene.add(drainPumpBody);
    this.drainPumpLedMat = new THREE.MeshStandardMaterial({ color: 0x334155, emissive: 0x000000 });
    const pumpLed = new THREE.Mesh(new THREE.SphereGeometry(0.1, 12, 12), this.drainPumpLedMat);
    pumpLed.position.set(-2.4, 0.95, -14.6);
    this.scene.add(pumpLed);

    const floodGeo = new THREE.PlaneGeometry(25.4, 35.4);
    const floodMat = new THREE.MeshStandardMaterial({
      color: 0x0ea5e9,
      emissive: 0x0369a1,
      emissiveIntensity: 0.25,
      transparent: true,
      opacity: 0.58,
      roughness: 0.12,
      metalness: 0.25,
      side: THREE.DoubleSide
    });
    this.floodWaterMesh = new THREE.Mesh(floodGeo, floodMat);
    this.floodWaterMesh.rotation.x = -Math.PI / 2;
    this.floodWaterMesh.position.set(0, 0.14, 2.0);
    this.floodWaterMesh.visible = false;
    this.scene.add(this.floodWaterMesh);

    // Cảm biến khói MQ-2 + DHT22 + LDR giả lập trên trần trung tâm
    box([0.28, 0.16, 0.28], [0, 3.5, -0.25], device).name = 'MQ-2';
    box([0.22, 0.14, 0.18], [0.5, 3.5, -0.25], new THREE.MeshStandardMaterial({ color: 0xf8fafc })).name = 'DHT22';
    box([0.16, 0.10, 0.16], [-0.5, 3.5, -0.25], new THREE.MeshStandardMaterial({ color: 0x22c55e })).name = 'LDR';

    // Cặp vạch cảm biến quang cổng S1 (16.8) và S2 (9.3)
    for (const [name, z] of [['S1', 16.8], ['S2', 9.3]] as const) {
      box([5.8, 0.012, 0.04], [0, 0.17, z], device).name = name;
    }

    // Dựng hai cụm camera an ninh riêng biệt CAM_IN và CAM_OUT
    this.buildSurveillanceCameras();

    // Hạt nước chữa cháy
    const drops = new Float32Array(heads.length * 48 * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(drops, 3));
    this.water = new THREE.Points(geometry, new THREE.PointsMaterial({ color: 0x67e8f9, size: 0.055 }));
    this.water.userData.heads = heads;
    this.water.visible = false;
    this.water.frustumCulled = false;
    this.scene.add(this.water);
  }

  // ==========================================
  // CỤM CAMERA AN NINH CAM_IN & CAM_OUT
  // Mỗi cụm gồm: chân đế, thanh đứng, tay đỡ và thân camera
  // ==========================================
  private buildSurveillanceCameras() {
    const createCamAssembly = (
      x: number,
      y: number,
      z: number,
      targetX: number,
      targetY: number,
      targetZ: number,
      name: string
    ) => {
      const group = new THREE.Group();
      group.name = name;

      // 1. Chân đế gắn sàn (Base flange)
      const base = new THREE.Mesh(
        new THREE.CylinderGeometry(0.18, 0.22, 0.05, 16),
        new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.8 })
      );
      base.position.set(x, 0.175, z);
      group.add(base);

      // 2. Cột đứng (Vertical Pole) cao 2.05m
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.04, 0.04, y - 0.15, 16),
        new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.75 })
      );
      pole.position.set(x, (y + 0.15) / 2, z);
      group.add(pole);

      // 3. Tay đỡ ngang (Horizontal Bracket Arm)
      const arm = new THREE.Mesh(
        new THREE.CylinderGeometry(0.03, 0.03, 0.35, 12),
        new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.7 })
      );
      arm.rotation.z = Math.PI / 2;
      arm.position.set(x > 0 ? x - 0.15 : x + 0.15, y, z);
      group.add(arm);

      // 4. Thân camera an ninh (CCTV Bullet Camera)
      const camHead = new THREE.Group();
      camHead.position.set(x, y, z);

      // Vỏ thân camera hình trụ
      const camBody = new THREE.Mesh(
        new THREE.CylinderGeometry(0.08, 0.08, 0.32, 16),
        new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.3, metalness: 0.5 })
      );
      camBody.rotation.x = Math.PI / 2;
      camHead.add(camBody);

      // Mái che nắng mưa (Sunshield hood)
      const hood = new THREE.Mesh(
        new THREE.CylinderGeometry(0.09, 0.09, 0.28, 16, 1, true, 0, Math.PI),
        new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.4 })
      );
      hood.rotation.x = Math.PI / 2;
      hood.position.set(0, 0.04, 0.02);
      camHead.add(hood);

      // Ống kính phản quang đen bóng
      const lens = new THREE.Mesh(
        new THREE.CylinderGeometry(0.065, 0.065, 0.03, 16),
        new THREE.MeshBasicMaterial({ color: 0x090d16 })
      );
      lens.rotation.x = Math.PI / 2;
      lens.position.set(0, 0, 0.17);
      camHead.add(lens);

      // Đèn LED chỉ thị nguồn xanh lá
      const led = new THREE.Mesh(
        new THREE.SphereGeometry(0.015, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0x22c55e })
      );
      led.position.set(0, 0.06, -0.15);
      camHead.add(led);

      camHead.lookAt(targetX, targetY, targetZ);
      group.add(camHead);

      this.scene.add(group);
      return group;
    };

    // CAM_IN: (-4, 2, 8.5) nhìn về biển số xe vào (-1.8, 0.6, 13.5)
    this.camInGroup = createCamAssembly(-4.0, 2.0, 8.5, -1.8, 0.6, 13.5, 'CAM_IN');

    // CAM_OUT: (4, 2, 17.5) nhìn về biển số xe ra (1.8, 0.6, 11.5)
    this.camOutGroup = createCamAssembly(4.0, 2.0, 17.5, 1.8, 0.6, 11.5, 'CAM_OUT');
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

    // Hạt khí thải/khói vàng nhạt khi chỉ có cảnh báo MQ-2 (Sensor Fusion không cháy)
    const gasGeo = new THREE.BufferGeometry();
    const gasPos = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount; i++) {
      gasPos[i * 3]     = (Math.random() - 0.5) * 4.0;
      gasPos[i * 3 + 1] = 1.2 + Math.random() * 2.2;
      gasPos[i * 3 + 2] = -6.5 + (Math.random() - 0.5) * 4.0;
    }
    gasGeo.setAttribute('position', new THREE.BufferAttribute(gasPos, 3));
    this.gasParticles = new THREE.Points(
      gasGeo,
      new THREE.PointsMaterial({
        color: 0xeab308,
        size: 0.42,
        transparent: true,
        opacity: 0
      })
    );
    this.scene.add(this.gasParticles);
  }

  // ==========================================
  // DỰNG MÔ HÌNH XE Ô TÔ (KÈM KÍNH HẠ VÀ TAY TÀI XẾ)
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

    // 4. Cửa kính bên tài xế có thể hạ xuống (Driver Window Pane ở vị trí -X)
    const windowMat = new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.45,
      metalness: 0.8
    });
    const driverWindowMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.02, 0.38, 0.65),
      windowMat
    );
    driverWindowMesh.position.set(W * 0.44 + 0.01, 1.18, 0.30);
    carGroup.add(driverWindowMesh);

    // 5. Cánh tay tài xế vươn ra lấy / trả thẻ (Driver Arm Group)
    const driverArmGroup = new THREE.Group();
    const shoulderPos = new THREE.Vector3(W * 0.32, 1.05, 0.25);
    driverArmGroup.position.copy(shoulderPos);
    driverArmGroup.visible = false;

    // Cánh tay áo (Sleeve) - Trụ nằm dọc trục local +X vươn ra
    const sleeveGeo = new THREE.CylinderGeometry(0.045, 0.045, 1.0, 16);
    sleeveGeo.rotateZ(-Math.PI / 2);
    sleeveGeo.translate(0.5, 0, 0); // Gốc vai tại X=0
    const sleeveMesh = new THREE.Mesh(
      sleeveGeo,
      new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.6 })
    );
    driverArmGroup.add(sleeveMesh);

    // Bàn tay (Hand)
    const handMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.08, 0.04, 0.09),
      new THREE.MeshStandardMaterial({ color: 0xe2a785, roughness: 0.5 })
    );
    handMesh.position.set(0.35, 0, 0);
    driverArmGroup.add(handMesh);

    // Thẻ RFID cầm trên tay
    const heldCardMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.12, 0.005, 0.08),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7, emissiveIntensity: 0.5 })
    );
    heldCardMesh.position.set(0.40, 0, 0);
    heldCardMesh.visible = false;
    driverArmGroup.add(heldCardMesh);

    carGroup.add(driverArmGroup);

    // 6. Đèn pha trước
    const headLightMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const hlLeft = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.16, 0.1), headLightMat);
    hlLeft.position.set(0.72, 0.6, L / 2);
    carGroup.add(hlLeft);

    const hlRight = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.16, 0.1), headLightMat);
    hlRight.position.set(-0.72, 0.6, L / 2);
    carGroup.add(hlRight);

    // 7. Đèn hậu đỏ
    const tailLightMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const tlLeft = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.14, 0.1), tailLightMat);
    tlLeft.position.set(0.72, 0.6, -L / 2);
    carGroup.add(tlLeft);

    const tlRight = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.14, 0.1), tailLightMat);
    tlRight.position.set(-0.72, 0.6, -L / 2);
    carGroup.add(tlRight);

    // Đèn lùi màu trắng
    const reverseLightMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: 0x000000,
      roughness: 0.2
    });
    const rlLeft = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.12, 0.1), reverseLightMat);
    rlLeft.position.set(0.35, 0.6, -L / 2);
    carGroup.add(rlLeft);

    const rlRight = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.12, 0.1), reverseLightMat);
    rlRight.position.set(-0.35, 0.6, -L / 2);
    carGroup.add(rlRight);

    // 8. Bánh xe
    const tireGeo = new THREE.CylinderGeometry(PARKING_SPECS.WHEEL_RADIUS, PARKING_SPECS.WHEEL_RADIUS, 0.28, 20);
    tireGeo.rotateZ(Math.PI / 2);
    const tireMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.9 });

    const halfBase = PARKING_SPECS.WHEELBASE / 2;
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

    // 9. Biển số xe 3D nổi phía trên nóc xe (Đồng bộ từ Camera AI / K08)
    const initPlateText = '---';
    const plateSpriteMat = new THREE.SpriteMaterial({
      map: createLicensePlateTexture(initPlateText),
      transparent: true
    });
    const plateSprite = new THREE.Sprite(plateSpriteMat);
    plateSprite.position.set(0, 2.08, -0.2);
    plateSprite.scale.set(1.55, 0.44, 1);
    plateSprite.visible = false;
    carGroup.add(plateSprite);

    this.scene.add(carGroup);

    return {
      group: carGroup,
      wheels,
      steeringPivots,
      bodyMesh: body,
      reverseLightMat,
      driverWindowMesh,
      driverArmGroup,
      sleeveMesh,
      handMesh,
      heldCardMesh,
      plateSprite,
      lastPlateText: initPlateText
    };
  }

  // ==========================================
  // XỬ LÝ RAYCASTER TƯƠNG TÁC CHUỘT 3D
  // ==========================================
  private onPointerDown = (event: MouseEvent) => {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.mouse, this.camera);
    const intersects = this.raycaster.intersectObjects(this.interactiveObjects, true);

    if (intersects.length > 0) {
      let topHit: THREE.Object3D | null = intersects[0].object;
      while (topHit && topHit !== this.scene) {
        if (topHit.name === 'BTN_TAKE_CARD') {
          this.onDispenserClick?.();
          return;
        }
        if (topHit.name === 'EXIT_RFID_POST') {
          this.onExitPostClick?.();
          return;
        }
        topHit = topHit.parent;
      }
    }
  };

  private onPointerMove = (event: MouseEvent) => {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.mouse, this.camera);
    const intersects = this.raycaster.intersectObjects(this.interactiveObjects, true);
    this.renderer.domElement.style.cursor = (intersects.length > 0) ? 'pointer' : 'default';
  };

  // ==========================================
  // DEBUG MODE
  // ==========================================
  public toggleDebugMode(): boolean {
    this.debugMode = !this.debugMode;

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
  public setViewPreset(preset: 'isometric' | 'dispenser' | 'cabin' | 'top' | 'gate' | 'entry_rear' | 'exit_rear') {
    if (preset === 'isometric') {
      this.cameraTargetPos = new THREE.Vector3(22, 26, 28);
      this.cameraLookTarget = new THREE.Vector3(0, 1.2, 3.0);
    } else if (preset === 'dispenser') {
      // Góc nhìn cận cảnh cạnh cửa kính tài xế & máy phát thẻ làn vào
      this.cameraTargetPos = new THREE.Vector3(-1.1, 1.9, 18.2);
      this.cameraLookTarget = new THREE.Vector3(-3.25, 1.2, 15.6);
    } else if (preset === 'cabin') {
      // Góc nhìn cận cảnh làn ra, trụ trả thẻ RFID và cabin bảo vệ
      this.cameraTargetPos = new THREE.Vector3(0.6, 1.9, 8.2);
      this.cameraLookTarget = new THREE.Vector3(3.25, 1.15, 10.6);
    } else if (preset === 'top') {
      this.cameraTargetPos = new THREE.Vector3(0, 38, 0.5);
      this.cameraLookTarget = new THREE.Vector3(0, 0, 0.5);
    } else if (preset === 'gate') {
      this.cameraTargetPos = new THREE.Vector3(-5.8, 3.8, 19.5);
      this.cameraLookTarget = new THREE.Vector3(-1.8, 1.2, 12.8);
    } else if (preset === 'entry_rear') {
      // Góc nhìn sau xe vào nhìn cùng hướng tiến -Z: thấy rõ cửa kính trái, tay vươn và máy cấp thẻ
      this.cameraTargetPos = new THREE.Vector3(-2.3, 1.65, 19.8);
      this.cameraLookTarget = new THREE.Vector3(-3.0, 1.15, 15.6);
    } else if (preset === 'exit_rear') {
      // Góc nhìn sau xe ra nhìn cùng hướng tiến +Z: thấy rõ cửa kính trái, tay cầm thẻ và trụ quét sát cabin
      this.cameraTargetPos = new THREE.Vector3(2.1, 1.65, 6.2);
      this.cameraLookTarget = new THREE.Vector3(3.1, 1.15, 10.6);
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

    // 2. Đồng bộ các thực thể xe 3D di chuyển & hoạt ảnh tài xế
    const activeMovements = parkingController.getActiveMovements();
    const currentVehicleIds = new Set<string>();

    for (const [id, move] of activeMovements.entries()) {
      currentVehicleIds.add(id);

      let bundle = this.carMeshes.get(id);
      if (!bundle) {
        bundle = this.createCarMeshBundle(move.entity.color);
        this.carMeshes.set(id, bundle);
      }

      bundle.group.position.set(move.currentPos.x, move.currentPos.y, move.currentPos.z);
      bundle.group.rotation.y = move.currentHeading;

      bundle.steeringPivots.forEach((pivot) => {
        pivot.rotation.y = move.steerAngle;
      });

      bundle.wheels.forEach((wheel) => {
        wheel.rotation.x = move.wheelRotation;
      });

      // Bật đèn lùi khi xe cài số lùi (REVERSE)
      const isReversing = (move.gear === 'REVERSE');
      bundle.reverseLightMat.emissive.setHex(isReversing ? 0xffffff : 0x000000);

      // Cập nhật biển số nổi trên nóc xe (K08)
      const plateLabel = move.entity.plate || move.entity.cardId || '';
      if (plateLabel) {
        bundle.plateSprite.visible = true;
        if (bundle.lastPlateText !== plateLabel) {
          bundle.lastPlateText = plateLabel;
          const oldMap = bundle.plateSprite.material.map;
          bundle.plateSprite.material.map = createLicensePlateTexture(plateLabel);
          bundle.plateSprite.material.needsUpdate = true;
          oldMap?.dispose();
        }
      } else {
        bundle.plateSprite.visible = false;
      }

      // Cập nhật hoạt ảnh hạ kính xe (hạ sâu 35cm để khoảng hở thoáng đãng)
      bundle.driverWindowMesh.position.y = 1.18 - move.windowProgress * 0.35;

      // Cập nhật hoạt ảnh vươn tay tài xế
      if (move.armProgress > 0) {
        bundle.driverArmGroup.visible = true;
        const shoulderLocal = new THREE.Vector3(PARKING_SPECS.CAR_WIDTH * 0.32, 1.05, 0.25);
        const restLocal = new THREE.Vector3(PARKING_SPECS.CAR_WIDTH * 0.32 + 0.16, 0.98, 0.25);
        let targetLocal = restLocal.clone();

        if (move.direction === 'ENTRY') {
          // 1. Lấy tâm mặt nút xanh và điểm nhận thẻ tại khe nhả trên chính mô hình trụ
          const btnWorld = this.getDispenserButtonWorldPos();
          const btnLocal = bundle.group.worldToLocal(btnWorld.clone());

          const slotWorld = this.getDispenserSlotWorldPos();
          const slotLocal = bundle.group.worldToLocal(slotWorld.clone());

          if (move.interactionStage === 'REACHING') {
            // Vươn từ trong cabin qua cửa kính đã hạ tới tâm mặt nút xanh
            targetLocal = restLocal.clone().lerp(btnLocal, move.armProgress);
          } else if (move.interactionStage === 'PRESSING') {
            // Bàn tay chạm đúng tâm mặt nút xanh và giữ nguyên thao tác bấm
            targetLocal = btnLocal.clone();
          } else if (move.interactionStage === 'DISPENSING') {
            // Thẻ đang trượt ra từ khe: tay vẫn giữ tại nút bấm
            targetLocal = btnLocal.clone();
          } else if (move.interactionStage === 'TAKING') {
            // Chỉ sau khi thẻ nhả hoàn toàn mới hạ tay xuống khe để đón/rút thẻ
            const pSlot = THREE.MathUtils.clamp(move.slotTargetProgress, 0, 1);
            targetLocal = btnLocal.clone().lerp(slotLocal, pSlot);
          } else if (move.interactionStage === 'RETRACTING') {
            // Thu tay cùng thẻ RFID đã lấy vào trong khoang lái
            targetLocal = slotLocal.clone().lerp(restLocal, 1 - move.armProgress);
          } else {
            targetLocal = restLocal.clone();
          }
        } else {
          // LÀN RA: Cánh tay cầm thẻ đi qua cửa trái, chạm đúng mặt pad đọc thẻ sát cabin
          const readerWorld = this.getExitTotemTargetWorldPos();
          const readerLocal = bundle.group.worldToLocal(readerWorld.clone());

          if (move.interactionStage === 'REACHING') {
            targetLocal = restLocal.clone().lerp(readerLocal, move.armProgress);
          } else if (move.interactionStage === 'TAKING') {
            targetLocal = readerLocal.clone();
          } else if (move.interactionStage === 'RETRACTING') {
            targetLocal = readerLocal.clone().lerp(restLocal, 1 - move.armProgress);
          } else {
            targetLocal = restLocal.clone();
          }
        }

        // Điều khiển cánh tay bằng phương pháp Inverse Kinematics vươn tới đích
        const reachVec = targetLocal.clone().sub(shoulderLocal);
        const reachDist = reachVec.length();

        if (reachDist > 0.01) {
          const reachDir = reachVec.clone().normalize();
          bundle.driverArmGroup.position.copy(shoulderLocal);
          bundle.driverArmGroup.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), reachDir);

          const sleeveLen = Math.max(0.12, reachDist - 0.08);
          bundle.sleeveMesh.scale.set(sleeveLen, 1, 1);
          bundle.handMesh.position.set(reachDist - 0.04, 0, 0);
          bundle.heldCardMesh.position.set(reachDist + 0.01, 0, 0);
        }
        bundle.heldCardMesh.visible = move.cardHeldByDriver;
      } else {
        bundle.driverArmGroup.visible = false;
        bundle.heldCardMesh.visible = false;
      }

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
          } else if ((obj as THREE.Sprite).isSprite) {
            const sp = obj as THREE.Sprite;
            sp.material.map?.dispose();
            sp.material.dispose();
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

    // 3. Cập nhật góc 2 Barie gập độc lập (Servo 1 Làn Vào & Servo 2 Làn Ra)
    if (this.barrierPivot) {
      this.barrierPivot.rotation.z = THREE.MathUtils.degToRad(state.barrierInAngle);
    }
    if (this.outerBoom && this.barrierPivot) {
      this.outerBoom.rotation.z = -this.barrierPivot.rotation.z;
    }
    if (this.barrierOutPivot) {
      this.barrierOutPivot.rotation.z = -THREE.MathUtils.degToRad(state.barrierOutAngle);
    }
    if (this.outerOutBoom && this.barrierOutPivot) {
      this.outerOutBoom.rotation.z = -this.barrierOutPivot.rotation.z;
    }

    // Hiệu ứng rung lắc trụ barie khi có va chạm MPU6050 (K22)
    if (this.entryCabinet && this.mpuIndicatorMat) {
      if (state.impactAlert) {
        const shake = Math.sin(now * 0.06) * 0.08;
        this.entryCabinet.position.x = PARKING_SPECS.BARRIER_POS.x + shake;
        this.entryCabinet.rotation.z = Math.sin(now * 0.05) * 0.12;
        this.mpuIndicatorMat.color.setHex(0xef4444);
        this.mpuIndicatorMat.emissive.setHex(0xef4444);
        this.mpuIndicatorMat.emissiveIntensity = 1.6;
      } else {
        this.entryCabinet.position.x = PARKING_SPECS.BARRIER_POS.x;
        this.entryCabinet.rotation.z = 0;
        this.mpuIndicatorMat.color.setHex(0x38bdf8);
        this.mpuIndicatorMat.emissive.setHex(0x0284c7);
        this.mpuIndicatorMat.emissiveIntensity = 0.4;
      }
    }

    // 3B. Cập nhật Quạt hút thông gió R2, Bơm thoát nước R3 & Nước ngập dâng (K12/K20/K21)
    if (this.exhaustFanRotor && this.fanLedMat) {
      if (state.relays.fan) {
        this.exhaustFanRotor.rotation.y += dt * 16;
        this.fanLedMat.color.setHex(0x22c55e);
        this.fanLedMat.emissive.setHex(0x22c55e);
      } else {
        this.fanLedMat.color.setHex(0x334155);
        this.fanLedMat.emissive.setHex(0x000000);
      }
    }

    if (this.drainPumpLedMat) {
      if (state.relays.drainPump) {
        const pulse = Math.sin(now * 0.012) > 0;
        this.drainPumpLedMat.color.setHex(0x38bdf8);
        this.drainPumpLedMat.emissive.setHex(pulse ? 0x38bdf8 : 0x0284c7);
      } else {
        this.drainPumpLedMat.color.setHex(0x334155);
        this.drainPumpLedMat.emissive.setHex(0x000000);
      }
    }

    if (this.floodWaterMesh) {
      const targetWaterY = state.waterLevelCm >= 5 ? 0.17 + Math.min(state.waterLevelCm, 90) * 0.009 : 0.13;
      this.currentFloodY += (targetWaterY - this.currentFloodY) * Math.min(1, dt * 3.0);
      this.floodWaterMesh.visible = this.currentFloodY > 0.165;
      this.floodWaterMesh.position.y = this.currentFloodY + (this.floodWaterMesh.visible ? Math.sin(now * 0.004) * 0.012 : 0);
    }

    // 3C. Cập nhật Chiếu sáng hầm tối (LDR) & Đèn Khẩn Cấp R4 (K23)
    const targetAmbient = state.darkAlert ? 0.16 : 1.2;
    const targetSun = state.darkAlert ? 0.10 : 1.8;
    const targetFill = state.darkAlert ? 0.06 : 0.4;
    if (this.ambientLight) this.ambientLight.intensity += (targetAmbient - this.ambientLight.intensity) * Math.min(1, dt * 4);
    if (this.mainSun) this.mainSun.intensity += (targetSun - this.mainSun.intensity) * Math.min(1, dt * 4);
    if (this.fillLight) this.fillLight.intensity += (targetFill - this.fillLight.intensity) * Math.min(1, dt * 4);
    if (this.ceilingLampMat) {
      this.ceilingLampMat.color.setHex(state.darkAlert ? 0x1e293b : 0xe0f2fe);
    }
    this.emgLights.forEach((pt) => {
      pt.intensity = state.relays.emgLight ? 3.2 : 0;
    });
    this.emgLampMats.forEach((mat) => {
      mat.emissive.setHex(state.relays.emgLight ? 0x4ade80 : 0x000000);
      mat.emissiveIntensity = state.relays.emgLight ? 1.5 : 0;
    });

    this.updateWater(now);

    // 4. Đồng bộ máy phát thẻ RFID (Thẻ trượt & Beacon)
    if (this.dispenserCardMesh) {
      if (state.dispenserState.cardSlide > 0.01) {
        this.dispenserCardMesh.visible = true;
        this.dispenserCardMesh.position.x = 0.235 + state.dispenserState.cardSlide * 0.12;
      } else {
        this.dispenserCardMesh.visible = false;
      }
    }

    if (this.dispenserBeaconLight && this.dispenserButtonMesh) {
      let beaconColor = 0x22c55e;
      let btnEmissive = 0x16a34a;
      let btnIntensity = 0.8;
      let btnPosX = 0.255;

      if (state.dispenserState.status === 'REJECTED') {
        beaconColor = 0xef4444;
        btnEmissive = 0xb91c1c;
      } else if (state.dispenserState.status === 'PRESSING') {
        beaconColor = 0x22c55e;
        btnEmissive = 0x4ade80;
        btnIntensity = 1.5;
        btnPosX = 0.245; // Nút thụt vào 1cm khi bấm
      } else if (state.dispenserState.status === 'DISPENSING') {
        beaconColor = 0xf59e0b;
        btnEmissive = 0xd97706;
      } else if (state.dispenserState.status === 'CARD_READY') {
        beaconColor = 0x38bdf8;
        btnEmissive = 0x0284c7;
      }

      this.dispenserButtonMesh.position.x = btnPosX;
      this.dispenserBeaconLight.color.setHex(beaconColor);
      const btnMat = this.dispenserButtonMesh.material as THREE.MeshStandardMaterial;
      btnMat.color.setHex(beaconColor);
      btnMat.emissive.setHex(btnEmissive);
      btnMat.emissiveIntensity = btnIntensity;
    }

    // 5. Đồng bộ trụ trả thẻ RFID tại cabin làn ra
    if (this.exitTotemBeaconLight && this.exitTotemTargetMesh) {
      let totemColor = 0x0284c7;
      if (state.exitTotemState.status === 'WAITING_CARD') {
        const pulse = (Math.sin(now * 0.008) > 0);
        totemColor = pulse ? 0x38bdf8 : 0x0284c7;
      } else if (state.exitTotemState.status === 'WAITING_PAYMENT') {
        totemColor = 0xf59e0b;
      } else if (state.exitTotemState.status === 'APPROVED') {
        totemColor = 0x10b981;
      }
      this.exitTotemBeaconLight.color.setHex(totemColor);
      (this.exitTotemTargetMesh.material as THREE.MeshStandardMaterial).color.setHex(totemColor);
      (this.exitTotemTargetMesh.material as THREE.MeshStandardMaterial).emissive.setHex(totemColor);
    }

    // 6. Đồng bộ màu đèn LED NeoPixel chỉ thị tại 4 ô đỗ (Xanh=Trống, Đỏ=Có xe, Vàng=Bảo trì LOCKED)
    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      const data = this.slotsData[id];
      if (!data) return;

      const slotStatus = state.slots[id];
      let colorHex = 0x10b981;

      if (slotStatus === 'OCCUPIED') {
        colorHex = 0xef4444;
      } else if (slotStatus === 'LOCKED') {
        colorHex = 0xfacc15;
      } else if (slotStatus === 'APPROACHING' || slotStatus === 'RESERVED') {
        colorHex = 0xf59e0b;
      }

      (data.indicatorMesh.material as THREE.MeshStandardMaterial).color.setHex(colorHex);
      (data.indicatorMesh.material as THREE.MeshStandardMaterial).emissive.setHex(colorHex);
      data.indicatorLight.color.setHex(colorHex);
    });

    // 7. Còi đèn cảnh báo khẩn cấp, cháy thật & khí thải MQ-2
    if (state.emergency) {
      const flash = (Math.sin(now * 0.015) > 0);
      if (this.alarmBeacon) this.alarmBeacon.intensity = flash ? 3.5 : 0.2;
      if (this.alarmMesh) {
        (this.alarmMesh.material as THREE.MeshStandardMaterial).emissive.setHex(flash ? 0xef4444 : 0x000000);
      }
      if (this.fireParticles) {
        (this.fireParticles.material as THREE.PointsMaterial).opacity = state.fireAlert ? 0.65 : 0;
        if (state.fireAlert) this.fireParticles.rotation.y += 0.02;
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

    if (this.gasParticles) {
      const showGas = state.gasAlert && !state.fireAlert;
      (this.gasParticles.material as THREE.PointsMaterial).opacity = showGas ? 0.52 : 0;
      if (showGas) this.gasParticles.rotation.y += 0.015;
    }

    // 8. Camera Orbit interpolation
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
    this.renderer.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('resize', this.onWindowResize);
    this.controls.dispose();
    this.renderer.dispose();
    if (this.container.contains(this.renderer.domElement)) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
