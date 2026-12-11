import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { state, SlotId } from './state';
import { parkingController, VehicleMovementState } from './parkingController';
import { PARKING_SPECS, PARKING_SLOTS } from './parkingConfig';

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

interface ParallelogramBarrierRig {
  postGroup: THREE.Group;
  baseX: number;
  armLowerPivot: THREE.Group; // Tay đòn AK (1.6 m)
  armUpperPivot: THREE.Group; // Tay đòn BK' (1.6 m)
  couplerGroup: THREE.Group;  // Giá nối KK' + thanh chắn ngoài KE (2.0 m) giữ phương ngang
  mpuMat: THREE.MeshStandardMaterial;
  dir: 1 | -1;                // +1: Làn Vào (+X), -1: Làn Ra (-X)
}

interface GateUltrasonicVisual {
  beamMat: THREE.MeshBasicMaterial;
  ledMat: THREE.MeshStandardMaterial;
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

function createFloatingBadge(text: string, bgColor: string, textColor: string, scaleX = 2.4, scaleY = 0.55): THREE.Sprite {
  const tex = createLabelCanvasTexture(text, bgColor, textColor, 320, 72);
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(scaleX, scaleY, 1);
  return sprite;
}

export class CityParking3D {
  private container: HTMLElement;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private controls: OrbitControls;
  private animationId: number = 0;
  private lastFrameTime: number = performance.now();

  // Hai Barie gập hình bình hành LEGO chuẩn BV-04/BV-05 (trụ gắn hai bên đảo Cabin)
  private barrierInRig: ParallelogramBarrierRig | null = null;
  private barrierOutRig: ParallelogramBarrierRig | null = null;

  // Hệ thống ánh sáng nền sáng kiến trúc BV-01 & chuyển tối khi mất điện LDR (R4)
  private bgColorLit = new THREE.Color(0xdbe4f0);
  private bgColorDark = new THREE.Color(0x070b14);
  private currentBgColor = new THREE.Color(0xdbe4f0);
  private ambientLight: THREE.HemisphereLight | null = null;
  private mainSun: THREE.DirectionalLight | null = null;
  private fillLight: THREE.DirectionalLight | null = null;
  private ceilingLampMat: THREE.MeshBasicMaterial | null = null;
  private emgLights: THREE.PointLight[] = [];
  private emgLampMats: THREE.MeshStandardMaterial[] = [];

  // Quạt hút thông gió R2, Bơm ngập R3, Hố ga âm sàn & Mặt nước ngập dâng (US-W)
  private exhaustFanRotor: THREE.Group | null = null;
  private fanLedMat: THREE.MeshStandardMaterial | null = null;
  private drainPumpLedMat: THREE.MeshStandardMaterial | null = null;
  private sumpWaterMesh: THREE.Mesh | null = null;
  private floodWaterMesh: THREE.Mesh | null = null;
  private currentSumpY: number = -0.8;
  private currentFloodY: number = 0.13;

  // Đèn còi báo động khẩn cấp, cháy, khí thải & 4 vòi phun H1-H4 (R1)
  private alarmBeacon: THREE.PointLight | null = null;
  private alarmMesh: THREE.Mesh | null = null;
  private r1CabinetLedMat: THREE.MeshStandardMaterial | null = null;
  private fireParticles: THREE.Points | null = null;
  private gasParticles: THREE.Points | null = null;
  private water: THREE.Points | null = null;

  // Dữ liệu 4 ô đỗ (LED RGB + Chùm siêu âm HC-SR04 + Vật thể chỉ báo cảm biến phần cứng)
  private slotsData: Record<SlotId, {
    indicatorLight: THREE.PointLight;
    indicatorMesh: THREE.Mesh;
    usBeamMat: THREE.MeshBasicMaterial;
    hwGhostBox: THREE.Mesh;
  }> = {} as any;

  // 4 Cảm biến siêu âm cổng (US-I1, US-I2, US-O1, US-O2)
  private gateUsVisuals: Record<'usI1' | 'usI2' | 'usO1' | 'usO2', GateUltrasonicVisual> = {} as any;

  // Hai ô cửa sổ giao nhận & quét thẻ gắn trực tiếp trên thân Cabin bảo vệ (bỏ hoàn toàn trụ đứng RF-IN/RF-OUT)
  private entryReaderTargetMesh: THREE.Mesh | null = null;
  private entryReaderBeaconLight: THREE.PointLight | null = null;

  private exitTotemTargetMesh: THREE.Mesh | null = null;
  private exitTotemBeaconLight: THREE.PointLight | null = null;

  // Màn hình LCD 16x2 gắn trên nóc Cabin (đồng bộ thời gian thực từ Wokwi ESP32)
  private cabinLcdCanvas: HTMLCanvasElement | null = null;
  private cabinLcdCtx: CanvasRenderingContext2D | null = null;
  private cabinLcdTex: THREE.CanvasTexture | null = null;
  private lastCabinLcdKey: string = '';

  // Raycaster tương tác click chuột
  private raycaster = new THREE.Raycaster();
  private mouse = new THREE.Vector2();
  private interactiveObjects: THREE.Object3D[] = [];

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

    // 1. Scene sáng kiến trúc BV-01 (tự chuyển tối mượt khi mất điện LDR)
    this.scene = new THREE.Scene();
    this.scene.background = this.currentBgColor.clone();
    this.scene.fog = new THREE.FogExp2(0xdbe4f0, 0.006);

    this.camera = new THREE.PerspectiveCamera(44, width / height, 0.5, 250);
    this.camera.position.set(-19, 17, 23);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.35));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;

    container.appendChild(this.renderer.domElement);

    // 2. OrbitControls
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.target.set(0, 1.4, 0.5);
    this.controls.minDistance = 4;
    this.controls.maxDistance = 68;
    this.controls.maxPolarAngle = Math.PI / 2.02;

    // 3. Dựng toàn bộ không gian hầm 18 × 22 × 3.6 m chuẩn BV-01..BV-07
    this.setupLighting();
    this.buildGroundAndRoads();
    this.buildParkingBays();
    this.buildSecurityBoothAndGate();
    this.buildGarageSystems();
    this.buildFireSmokeEffect();

    // 4. Raycaster tương tác click 3D
    this.renderer.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.addEventListener('pointermove', this.onPointerMove);

    // 5. Render Loop
    this.animate = this.animate.bind(this);
    this.animationId = requestAnimationFrame(this.animate);
    window.addEventListener('resize', this.onWindowResize);
  }

  private setupLighting() {
    this.ambientLight = new THREE.HemisphereLight(0xf8fafc, 0x64748b, 1.35);
    this.scene.add(this.ambientLight);

    this.mainSun = new THREE.DirectionalLight(0xffffff, 1.6);
    this.mainSun.position.set(18, 36, 22);
    this.mainSun.castShadow = true;
    this.mainSun.shadow.mapSize.width = 1024;
    this.mainSun.shadow.mapSize.height = 1024;
    this.mainSun.shadow.camera.near = 0.5;
    this.mainSun.shadow.camera.far = 100;
    this.mainSun.shadow.camera.left = -18;
    this.mainSun.shadow.camera.right = 18;
    this.mainSun.shadow.camera.top = 20;
    this.mainSun.shadow.camera.bottom = -18;
    this.mainSun.shadow.bias = -0.0004;
    this.scene.add(this.mainSun);

    this.fillLight = new THREE.DirectionalLight(0x93c5fd, 0.55);
    this.fillLight.position.set(-22, 16, -15);
    this.scene.add(this.fillLight);
  }

  // ==========================================
  // SÀN HẦM 18 × 22 m, ĐƯỜNG DỐC BÊN NGOÀI & PHÂN LÀN CHUẨN BV-02
  // ==========================================
  private buildGroundAndRoads() {
    // Nền ngoài trời sáng nhẹ
    const outerGround = new THREE.Mesh(
      new THREE.PlaneGeometry(110, 110),
      new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.95 })
    );
    outerGround.rotation.x = -Math.PI / 2;
    outerGround.position.y = -0.01;
    outerGround.receiveShadow = true;
    this.scene.add(outerGround);

    // Sàn hầm bê tông 18.0 × 22.0 m (X ∈ [-9, +9], Z ∈ [-11, +11], chừa hốc hố ga ở giữa cuối hầm!)
    const floorMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.82, metalness: 0.05 });
    const addFloorPiece = (w: number, d: number, x: number, z: number) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, 0.15, d), floorMat);
      m.position.set(x, 0.075, z);
      m.receiveShadow = true;
      this.scene.add(m);
    };
    // Hố ga ở X ∈ [-1.6, +1.6], Z ∈ [-10.7, -8.3]
    addFloorPiece(7.4, 22.0, -5.3, 0);        // Mảng sàn trái (X: -9 .. -1.6)
    addFloorPiece(7.4, 22.0,  5.3, 0);        // Mảng sàn phải (X: +1.6 .. +9)
    addFloorPiece(3.2, 0.3,   0, -10.85);     // Dải sàn hẹp sau hố ga (Z: -11 .. -10.7)
    addFloorPiece(3.2, 19.3,  0,   1.35);     // Lối chính từ mép hố ga đến miệng hầm (Z: -8.3 .. +11.0)

    // Đường dẫn bên ngoài căn THẲNG TUYỆT ĐỐI với 2 làn cổng (Làn Ra [-5.0..-1.5], Đảo giữa [-1.5..+1.5], Làn Vào [+1.5..+5.0])
    const outerRoadMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.88 });
    const outerRoad = new THREE.Mesh(new THREE.BoxGeometry(10.0, 0.14, 14.0), outerRoadMat);
    outerRoad.position.set(0, 0.07, 18.0);
    outerRoad.receiveShadow = true;
    this.scene.add(outerRoad);

    // Lề đường bê tông hai bên ngoài khớp thẳng với lan can chắn cổng (X ∈ [-9..-5] và [+5..+9])
    const shoulderMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.9 });
    for (const sx of [-7.0, 7.0]) {
      const shoulder = new THREE.Mesh(new THREE.BoxGeometry(4.0, 0.14, 14.0), shoulderMat);
      shoulder.position.set(sx, 0.07, 18.0);
      shoulder.receiveShadow = true;
      this.scene.add(shoulder);
    }

    // Dải phân cách bên ngoài (X ∈ [-1.5, +1.5], Z ∈ [+11.2, +25.0]) nối thẳng tắp với đảo Cabin (3.0 m)
    const medianMat = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.8 });
    const outerMedian = new THREE.Mesh(new THREE.BoxGeometry(3.0, 0.02, 13.8), medianMat);
    outerMedian.position.set(0, 0.15, 18.1);
    outerMedian.receiveShadow = true;
    this.scene.add(outerMedian);

    const whiteEdgeMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc });
    const yellowMat = new THREE.MeshBasicMaterial({ color: 0xd97706 });
    const greenArrowMat = new THREE.MeshBasicMaterial({ color: 0x22c55e });

    // Vạch biên ngoài thẳng tắp từ ngoài đường dẫn vào qua 2 cổng (X = -5.0 & X = +5.0, Z = +7.2 .. +25.0)
    for (const x of [-5.0, 5.0]) {
      const edge = new THREE.Mesh(new THREE.PlaneGeometry(0.14, 17.8), whiteEdgeMat);
      edge.rotation.x = -Math.PI / 2;
      edge.position.set(x, 0.158, 16.1);
      this.scene.add(edge);
    }

    // Vạch biên trong dọc dải phân cách ngoài thẳng với mép đảo Cabin (X = -1.5 & X = +1.5, Z = +11.2 .. +25.0)
    for (const x of [-1.5, 1.5]) {
      const innerEdge = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 13.8), yellowMat);
      innerEdge.rotation.x = -Math.PI / 2;
      innerEdge.position.set(x, 0.162, 18.1);
      this.scene.add(innerEdge);
    }

    // Vạch miệng hầm (Z = +11.0) — bên trong hầm (Z ∈ [-11, +7.2]) để TRỐNG HOÀN TOÀN ở giữa cho xe quay đầu & di chuyển thoải mái!
    const mouthLine = new THREE.Mesh(new THREE.PlaneGeometry(18.0, 0.12), yellowMat);
    mouthLine.rotation.x = -Math.PI / 2;
    mouthLine.position.set(0, 0.158, 11.0);
    this.scene.add(mouthLine);

    // Vạch DỪNG STOP Làn Vào (bên PHẢI: X = +3.25) & Làn Ra (bên TRÁI: X = -3.25)
    const entryStop = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 0.32), whiteEdgeMat);
    entryStop.rotation.x = -Math.PI / 2;
    entryStop.position.set(PARKING_SPECS.ENTRY_LANE_X, 0.16, PARKING_SPECS.ENTRY_STOP_Z - 2.1);
    this.scene.add(entryStop);

    const exitStop = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 0.32), whiteEdgeMat);
    exitStop.rotation.x = -Math.PI / 2;
    exitStop.position.set(PARKING_SPECS.EXIT_LANE_X, 0.16, PARKING_SPECS.EXIT_STOP_Z + 2.1);
    this.scene.add(exitStop);

    // Mũi tên chỉ chiều lưu thông thẳng trục làn ngoài (Làn Vào PHẢI đi lên -Z, Làn Ra TRÁI đi xuống +Z)
    this.drawArrowSymbol(PARKING_SPECS.ENTRY_LANE_X, 14.0, Math.PI, greenArrowMat);
    this.drawArrowSymbol(PARKING_SPECS.ENTRY_LANE_X, 20.5, Math.PI, greenArrowMat);
    this.drawArrowSymbol(PARKING_SPECS.EXIT_LANE_X, 14.0, 0, greenArrowMat);
    this.drawArrowSymbol(PARKING_SPECS.EXIT_LANE_X, 20.5, 0, greenArrowMat);

    // Sơn nhãn LÀN RA / LÀN VÀO phẳng trực tiếp lên mặt đường (không dùng biển nổi chắn mũi xe)
    const paintRoadLabel = (text: string, bg: string, x: number, z: number) => {
      const tex = createLabelCanvasTexture(text, bg, '#ffffff', 320, 72);
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(2.7, 0.62),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true })
      );
      m.rotation.x = -Math.PI / 2;
      m.position.set(x, 0.162, z);
      this.scene.add(m);
    };
    paintRoadLabel('LÀN RA (3,5 m)', '#1e3a5f', PARKING_SPECS.EXIT_LANE_X, 17.2);
    paintRoadLabel('LÀN VÀO (3,5 m)', '#065f46', PARKING_SPECS.ENTRY_LANE_X, 17.2);
  }

  private drawArrowSymbol(x: number, z: number, rotY: number, mat: THREE.Material) {
    const arrowGroup = new THREE.Group();
    arrowGroup.position.set(x, 0.162, z);
    arrowGroup.rotation.y = rotY;

    const stem = new THREE.Mesh(new THREE.PlaneGeometry(0.28, 1.8), mat);
    stem.rotation.x = -Math.PI / 2;
    arrowGroup.add(stem);

    const headGeo = new THREE.BufferGeometry();
    const vertices = new Float32Array([
      -0.55, 0,  0.9,
       0.55, 0,  0.9,
       0.0,  0,  1.85
    ]);
    headGeo.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
    headGeo.computeVertexNormals();
    arrowGroup.add(new THREE.Mesh(headGeo, mat));
    this.scene.add(arrowGroup);
  }

  // ==========================================
  // 4 Ô ĐỖ A1, A2, B1, B2 (5.5 × 3.0 m) + LED RGB + HC-SR04 TRẦN (BV-02, BV-03)
  // ==========================================
  private buildParkingBays() {
    const borderMat = new THREE.MeshBasicMaterial({ color: 0x334155 });
    const bayFillMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.9 });
    const wheelStopMat = new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.5 });

    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      const slot = PARKING_SLOTS[id];
      const isLeft = slot.center.x < 0;

      const stallGroup = new THREE.Group();
      stallGroup.position.set(slot.center.x, 0.155, slot.center.z);
      stallGroup.rotation.y = isLeft ? 0 : Math.PI;

      const len = slot.length; // 5.5 m dọc X
      const wid = slot.width;  // 3.0 m dọc Z

      // Nền ô đỗ sáng sạch giống BV-02
      const pad = new THREE.Mesh(new THREE.PlaneGeometry(len, wid), bayFillMat);
      pad.rotation.x = -Math.PI / 2;
      pad.position.y = 0.002;
      pad.receiveShadow = true;
      stallGroup.add(pad);

      // 3 viền ô đỗ
      const lineTop = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.1), borderMat);
      lineTop.rotation.x = -Math.PI / 2;
      lineTop.position.set(0, 0.008, -wid / 2);
      stallGroup.add(lineTop);

      const lineBottom = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.1), borderMat);
      lineBottom.rotation.x = -Math.PI / 2;
      lineBottom.position.set(0, 0.008, wid / 2);
      stallGroup.add(lineBottom);

      const lineBack = new THREE.Mesh(new THREE.PlaneGeometry(0.1, wid), borderMat);
      lineBack.rotation.x = -Math.PI / 2;
      lineBack.position.set(-len / 2, 0.008, 0);
      stallGroup.add(lineBack);

      // Gờ chặn bánh xe
      const wheelStop = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.14, 2.0), wheelStopMat);
      wheelStop.position.set(-len / 2 + 0.75, 0.07, 0);
      wheelStop.castShadow = true;
      stallGroup.add(wheelStop);

      // Nhãn Ô A1..B2 trên sàn
      this.drawStallText(stallGroup, `Ô ${id}`, 0.3, 0);

      // Đèn LED RGB gắn mép tường mỗi ô (chuẩn BV-02)
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.045, 0.045, 2.6, 12),
        new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.7 })
      );
      pole.position.set(-len / 2 - 0.12, 1.3, 0);
      stallGroup.add(pole);

      const indicatorMesh = new THREE.Mesh(
        new THREE.SphereGeometry(0.2, 16, 16),
        new THREE.MeshStandardMaterial({
          color: 0x10b981,
          emissive: 0x10b981,
          emissiveIntensity: 0.85
        })
      );
      indicatorMesh.position.set(-len / 2 - 0.12, 2.68, 0);
      stallGroup.add(indicatorMesh);

      const indicatorLight = new THREE.PointLight(0x10b981, 1.4, 5.5);
      indicatorLight.position.set(-len / 2 + 0.2, 2.7, 0);
      stallGroup.add(indicatorLight);

      // Cảm biến siêu âm HC-SR04 gắn trần tại tâm ô (Y = 3.45 m trên sàn -> 3.60 m thông thủy)
      const usGroup = new THREE.Group();
      usGroup.position.set(0, 3.45, 0);
      const usPcb = new THREE.Mesh(
        new THREE.BoxGeometry(0.46, 0.07, 0.22),
        new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.35 })
      );
      usGroup.add(usPcb);
      const eyeMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.85, roughness: 0.2 });
      for (const offset of [-0.12, 0.12]) {
        const eye = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.065, 0.09, 12), eyeMat);
        eye.position.set(offset, -0.06, 0);
        usGroup.add(eye);
      }
      stallGroup.add(usGroup);

      // Chùm sóng siêu âm 40 kHz chiếu xuống tâm ô (đổi đỏ khi phát hiện vật thể từ Wokwi)
      const usBeamMat = new THREE.MeshBasicMaterial({
        color: 0x22c55e,
        transparent: true,
        opacity: 0.12,
        side: THREE.DoubleSide,
        depthWrite: false
      });
      const usBeam = new THREE.Mesh(new THREE.ConeGeometry(0.85, 3.35, 16, 1, true), usBeamMat);
      usBeam.position.set(0, 1.75, 0);
      stallGroup.add(usBeam);

      // Khung chỉ báo trực quan khi siêu âm Wokwi báo CÓ XE nhưng không có xe animation 3D trong ô
      const hwGhostBox = new THREE.Mesh(
        new THREE.BoxGeometry(4.4, 1.35, 2.0),
        new THREE.MeshStandardMaterial({
          color: 0xef4444,
          emissive: 0x991b1b,
          emissiveIntensity: 0.35,
          transparent: true,
          opacity: 0.42,
          roughness: 0.4
        })
      );
      hwGhostBox.position.set(0, 0.72, 0);
      hwGhostBox.visible = false;
      stallGroup.add(hwGhostBox);

      this.scene.add(stallGroup);

      this.slotsData[id] = {
        indicatorLight,
        indicatorMesh,
        usBeamMat,
        hwGhostBox
      };
    });
  }

  private drawStallText(group: THREE.Group, text: string, x: number, z: number) {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#334155';
    ctx.font = 'bold 64px "Plus Jakarta Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 128, 64);

    const texture = new THREE.CanvasTexture(canvas);
    const textMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(2.2, 1.1),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true })
    );
    textMesh.rotation.x = -Math.PI / 2;
    textMesh.position.set(x, 0.014, z);
    group.add(textMesh);
  }

  // ==========================================
  // CABIN GIỮA (2.4 × 3.0 m), ĐẢO 3.0 m, LAN CAN, 2 BARIE HÌNH BÌNH HÀNH (BV-04/BV-05),
  // RF-IN/OUT, CAM-IN/OUT & 4 SIÊU ÂM CỔNG (BV-07)
  // ==========================================
  private buildSecurityBoothAndGate() {
    const gateZ = PARKING_SPECS.GATE_Z;
    const floorY = PARKING_SPECS.FLOOR_Y;

    // 1. Đảo phân làn trung tâm rộng 3.0 m (X ∈ [-1.5, +1.5], Z ∈ [+7.2, +11.2])
    const island = new THREE.Mesh(
      new THREE.BoxGeometry(3.0, 0.18, 4.0),
      new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.7 })
    );
    island.position.set(0, floorY + 0.09, 9.2);
    island.receiveShadow = true;
    island.castShadow = true;
    this.scene.add(island);

    // Viền vàng an toàn quanh đảo Cabin
    const islandTrim = new THREE.Mesh(
      new THREE.BoxGeometry(3.06, 0.05, 4.06),
      new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.5 })
    );
    islandTrim.position.set(0, floorY + 0.03, 9.2);
    this.scene.add(islandTrim);

    // 2. Cabin bảo vệ 2.4 × 3.0 m đặt giữa đảo (BV-01, BV-02, BV-07)
    const boothGroup = new THREE.Group();
    boothGroup.position.set(0, floorY + 0.18, 9.0);

    const boothLower = new THREE.Mesh(
      new THREE.BoxGeometry(2.4, 1.05, 3.0),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.5, metalness: 0.2 })
    );
    boothLower.position.y = 0.525;
    boothLower.castShadow = true;
    boothGroup.add(boothLower);

    // Khung kính quan sát 4 mặt
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.42,
      roughness: 0.15,
      metalness: 0.6
    });
    const glassCabin = new THREE.Mesh(new THREE.BoxGeometry(2.36, 1.45, 2.96), glassMat);
    glassCabin.position.y = 1.775;
    boothGroup.add(glassCabin);

    // 4 cột góc cabin
    const pillarMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.6, roughness: 0.4 });
    for (const px of [-1.16, 1.16]) {
      for (const pz of [-1.46, 1.46]) {
        const pil = new THREE.Mesh(new THREE.BoxGeometry(0.1, 2.6, 0.1), pillarMat);
        pil.position.set(px, 1.3, pz);
        boothGroup.add(pil);
      }
    }

    // Mái Cabin (tổng cao 2.85 m so với đảo -> 3.18 m < trần 3.75 m)
    const roof = new THREE.Mesh(
      new THREE.BoxGeometry(2.7, 0.18, 3.3),
      new THREE.MeshStandardMaterial({ color: 0x233b54, roughness: 0.5 })
    );
    roof.position.y = 2.6;
    roof.castShadow = true;
    boothGroup.add(roof);

    // Bảng màn hình LCD 16x2 gắn trực tiếp trên nóc Cabin (đồng bộ trực tiếp LCD Wokwi ESP32)
    this.cabinLcdCanvas = document.createElement('canvas');
    this.cabinLcdCanvas.width = 512;
    this.cabinLcdCanvas.height = 144;
    this.cabinLcdCtx = this.cabinLcdCanvas.getContext('2d');
    this.cabinLcdTex = new THREE.CanvasTexture(this.cabinLcdCanvas);
    this.cabinLcdTex.anisotropy = 4;
    this.updateCabinLcdDisplay(state.lcdLine1, state.lcdLine2, state.emergency);

    const lcdHousing = new THREE.Mesh(
      new THREE.BoxGeometry(2.35, 0.72, 0.16),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.45, roughness: 0.35 })
    );
    lcdHousing.position.set(0, 3.08, 0);
    lcdHousing.castShadow = true;
    boothGroup.add(lcdHousing);

    for (const px of [-0.85, 0.85]) {
      const post = new THREE.Mesh(
        new THREE.BoxGeometry(0.1, 0.16, 0.1),
        new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.5 })
      );
      post.position.set(px, 2.71, 0);
      boothGroup.add(post);
    }

    const lcdScreenMat = new THREE.MeshBasicMaterial({ map: this.cabinLcdTex });
    const lcdFront = new THREE.Mesh(new THREE.PlaneGeometry(2.16, 0.56), lcdScreenMat);
    lcdFront.position.set(0, 3.08, 0.085);
    boothGroup.add(lcdFront);

    const lcdBack = new THREE.Mesh(new THREE.PlaneGeometry(2.16, 0.56), lcdScreenMat);
    lcdBack.position.set(0, 3.08, -0.085);
    lcdBack.rotation.y = Math.PI;
    boothGroup.add(lcdBack);

    // Biển hiệu CABIN BẢO VỆ trên đỉnh LCD
    const cabinSign = createFloatingBadge('CABIN BẢO VỆ (ESP32 • LCD • CÒI)', '#233b54', '#ffffff', 3.0, 0.46);
    cabinSign.position.set(0, 3.62, 0);
    boothGroup.add(cabinSign);

    // Đèn còi báo động khẩn cấp gắn góc phải nóc Cabin
    this.alarmMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.16, 16, 16),
      new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0x000000 })
    );
    this.alarmMesh.position.set(1.05, 2.82, 0.85);
    boothGroup.add(this.alarmMesh);

    this.alarmBeacon = new THREE.PointLight(0xef4444, 0, 16);
    this.alarmBeacon.position.set(1.05, 3.05, 0.85);
    boothGroup.add(this.alarmBeacon);

    // Bàn trực nhân viên + màn hình đôi bên trong Cabin (thể hiện nhân viên ngồi trực quét & đưa thẻ qua cửa sổ)
    const deskMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.6 });
    const desk = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.08, 1.8), deskMat);
    desk.position.set(0, 1.08, 0);
    boothGroup.add(desk);

    const monitorMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.35 });
    const screenMat = new THREE.MeshBasicMaterial({ map: createLabelCanvasTexture('NHÂN VIÊN TRỰC', '#0f172a', '#38bdf8', 256, 64) });
    for (const [mx, rotY] of [[-0.45, Math.PI / 2], [0.45, -Math.PI / 2]] as Array<[number, number]>) {
      const mon = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.32, 0.04), monitorMat);
      mon.position.set(mx, 1.32, 0);
      mon.rotation.y = rotY;
      boothGroup.add(mon);
      const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.25), screenMat);
      scr.position.set(mx + (mx > 0 ? 0.025 : -0.025), 1.32, 0);
      scr.rotation.y = -rotY;
      boothGroup.add(scr);
    }

    // Cửa sổ giao nhận thẻ + đầu đọc RF-IN gắn trực tiếp trên vách PHẢI Cabin (làn vào +X)
    const winFrameMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.7 });
    const inSill = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.07, 0.75), winFrameMat);
    inSill.position.set(1.22, 1.06, 0.95);
    boothGroup.add(inSill);

    const inSign = new THREE.Mesh(
      new THREE.PlaneGeometry(0.68, 0.16),
      new THREE.MeshBasicMaterial({ map: createLabelCanvasTexture('CỬA CABIN VÀO • RF-IN', '#16a34a', '#ffffff', 320, 72) })
    );
    inSign.rotation.y = Math.PI / 2;
    inSign.position.set(1.21, 1.46, 0.95);
    boothGroup.add(inSign);

    this.entryReaderTargetMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.24, 0.24),
      new THREE.MeshStandardMaterial({ color: 0x16a34a, emissive: 0x16a34a, emissiveIntensity: 0.65 })
    );
    this.entryReaderTargetMesh.rotation.y = Math.PI / 2;
    this.entryReaderTargetMesh.position.set(1.22, 1.21, 0.95);
    this.entryReaderTargetMesh.name = 'ENTRY_RFID_POST';
    boothGroup.add(this.entryReaderTargetMesh);
    this.interactiveObjects.push(this.entryReaderTargetMesh);

    this.entryReaderBeaconLight = new THREE.PointLight(0x22c55e, 1.0, 3.6);
    this.entryReaderBeaconLight.position.set(1.38, 1.38, 0.95);
    boothGroup.add(this.entryReaderBeaconLight);

    // Cửa sổ thu phí + đầu đọc RF-OUT gắn trực tiếp trên vách TRÁI Cabin (làn ra -X)
    const outSill = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.07, 0.75), winFrameMat);
    outSill.position.set(-1.22, 1.06, -0.95);
    boothGroup.add(outSill);

    const outSign = new THREE.Mesh(
      new THREE.PlaneGeometry(0.68, 0.16),
      new THREE.MeshBasicMaterial({ map: createLabelCanvasTexture('CỬA CABIN RA • RF-OUT', '#ea580c', '#ffffff', 320, 72) })
    );
    outSign.rotation.y = -Math.PI / 2;
    outSign.position.set(-1.21, 1.46, -0.95);
    boothGroup.add(outSign);

    this.exitTotemTargetMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.24, 0.24),
      new THREE.MeshStandardMaterial({ color: 0x0284c7, emissive: 0x0284c7, emissiveIntensity: 0.65 })
    );
    this.exitTotemTargetMesh.rotation.y = -Math.PI / 2;
    this.exitTotemTargetMesh.position.set(-1.22, 1.21, -0.95);
    this.exitTotemTargetMesh.name = 'EXIT_RFID_POST';
    boothGroup.add(this.exitTotemTargetMesh);
    this.interactiveObjects.push(this.exitTotemTargetMesh);

    this.exitTotemBeaconLight = new THREE.PointLight(0x38bdf8, 1.0, 3.6);
    this.exitTotemBeaconLight.position.set(-1.38, 1.38, -0.95);
    boothGroup.add(this.exitTotemBeaconLight);

    this.scene.add(boothGroup);

    // 3. Lan can chắn hai bên cổng ngăn xe đi vòng (X ∈ [-9.0, -5.0] và [+5.0, +9.0] tại Z = GATE_Z)
    this.buildGuardrail(-9.0, -5.0, gateZ);
    this.buildGuardrail(5.0, 9.0, gateZ);

    // 4. Hai Barie gập hình bình hành LEGO (BV-04, BV-05):
    //    - Barie Vào gắn mép phải đảo (X = +1.4) vươn sang +X chắn làn vào 3.5 m
    //    - Barie Ra gắn mép trái đảo (X = -1.4) vươn sang -X chắn làn ra 3.5 m
    this.barrierInRig = this.buildParallelogramBarrier(PARKING_SPECS.BARRIER_IN_POST.x, gateZ, 1);
    this.barrierOutRig = this.buildParallelogramBarrier(PARKING_SPECS.BARRIER_OUT_POST.x, gateZ, -1);

    // 5. Hai Camera AI gắn trên hai góc đối chéo của đảo Cabin cao 1.85 m (BV-07)
    this.buildSurveillanceCameras();

    // 7. 4 Cảm biến siêu âm cổng HC-SR04 (US-I1, US-I2, US-O1, US-O2)
    this.buildGateUltrasonics();
  }

  private buildGuardrail(xStart: number, xEnd: number, z: number) {
    const len = xEnd - xStart;
    const midX = (xStart + xEnd) / 2;
    const postMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.7, roughness: 0.4 });
    const railMat = new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.4, metalness: 0.3 });

    for (let x = xStart + 0.25; x <= xEnd - 0.1; x += 1.2) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.05, 10), postMat);
      post.position.set(x, 0.15 + 0.525, z);
      this.scene.add(post);
    }
    for (const h of [0.55, 0.95]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(len, 0.08, 0.08), railMat);
      rail.position.set(midX, 0.15 + h, z);
      this.scene.add(rail);
    }
  }

  // ==========================================
  // CƠ CẤU BARIE GẬP HÌNH BÌNH HÀNH CHUẨN BV-04 / BV-05
  // AK = BK' = 1.60 m (2 tay đòn song song màu xanh dương)
  // Lệch khớp A/B = 0.40 m ngang, 0.20 m đứng (đúng tỷ lệ thanh L 32140: 16mm × 8mm)
  // Thanh chắn ngoài KE = 2.00 m (đỏ-trắng), luôn giữ phương ngang khi nâng 0° -> 90°!
  // ==========================================
  private buildParallelogramBarrier(postX: number, gateZ: number, dir: 1 | -1): ParallelogramBarrierRig {
    const postGroup = new THREE.Group();
    postGroup.position.set(postX, PARKING_SPECS.FLOOR_Y, gateZ);

    // Thân trụ barie màu xám-vàng công nghiệp
    const postBody = new THREE.Mesh(
      new THREE.BoxGeometry(0.32, 1.45, 0.36),
      new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.38, metalness: 0.45 })
    );
    postBody.position.set(0, 0.725, 0);
    postBody.castShadow = true;
    postGroup.add(postBody);

    // Thanh giá đỡ cố định nối khớp A (0, 1.20) và khớp B (-dir*0.40, 1.40) trên đảo
    const bracketMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.7 });
    const bracket = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.24, 0.1), bracketMat);
    bracket.position.set(-dir * 0.2, 1.3, 0);
    postGroup.add(bracket);

    // Cảm biến gia tốc MPU6050 hình thoi tím/xanh gắn trực tiếp trên trụ barie (BV-04, BV-07)
    const mpuMat = new THREE.MeshStandardMaterial({
      color: 0x8b5cf6,
      emissive: 0x6d28d9,
      emissiveIntensity: 0.55,
      roughness: 0.3
    });
    const mpuDiamond = new THREE.Mesh(new THREE.OctahedronGeometry(0.14, 0), mpuMat);
    mpuDiamond.position.set(0, 0.78, 0.22);
    postGroup.add(mpuDiamond);

    const linkMat = new THREE.MeshStandardMaterial({ color: 0x0284c7, metalness: 0.55, roughness: 0.3 });
    const jointMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, metalness: 0.6, roughness: 0.3 });

    const L_ARM = 1.6;  // AK = BK' = 1.60 m (Beam 9)
    const L_OUT = 2.0;  // KE = 2.00 m (Beam 11)

    // Tay đòn dưới AK quay tại A = (0, 1.20, 0)
    const armLowerPivot = new THREE.Group();
    armLowerPivot.position.set(0, 1.2, 0.06);
    const armLowerMesh = new THREE.Mesh(new THREE.BoxGeometry(L_ARM, 0.075, 0.055), linkMat);
    armLowerMesh.position.x = dir * (L_ARM / 2);
    armLowerPivot.add(armLowerMesh);
    armLowerPivot.add(new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.1, 14).rotateX(Math.PI / 2), jointMat));

    // Giá nối KK' + Thanh chắn ngoài KE = 2.0 m gắn tại khớp K = (dir * 1.6, 0, 0)
    // Khi armLowerPivot quay +angle, couplerGroup quay -angle => KE luôn nằm ngang tuyệt đối!
    const couplerGroup = new THREE.Group();
    couplerGroup.position.set(dir * L_ARM, 0, 0);

    // Khớp K
    couplerGroup.add(new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.11, 14).rotateX(Math.PI / 2), jointMat));
    // Thanh giá nối KK' (lệch -dir*0.40, +0.20 khớp hình bình hành với AB)
    const couplerLink = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.065, 0.07), bracketMat);
    couplerLink.position.set(-dir * 0.2, 0.1, 0);
    couplerLink.rotation.z = -dir * Math.atan2(0.2, 0.4);
    couplerGroup.add(couplerLink);
    // Khớp K'
    const kPrimeJoint = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.11, 14).rotateX(Math.PI / 2), jointMat);
    kPrimeJoint.position.set(-dir * 0.4, 0.2, 0);
    couplerGroup.add(kPrimeJoint);

    // Thanh chắn ngoài KE = 2.0 m màu đỏ-trắng phản quang
    const outerBoom = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.055, L_OUT, 14).rotateZ(Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.35 })
    );
    outerBoom.position.x = dir * (L_OUT / 2);
    couplerGroup.add(outerBoom);
    for (let d = 0.32; d < L_OUT - 0.15; d += 0.55) {
      const stripe = new THREE.Mesh(
        new THREE.CylinderGeometry(0.06, 0.06, 0.2, 14).rotateZ(Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: 0xf8fafc })
      );
      stripe.position.x = dir * d;
      couplerGroup.add(stripe);
    }

    armLowerPivot.add(couplerGroup);
    postGroup.add(armLowerPivot);

    // Tay đòn trên BK' quay song song tại B = (-dir * 0.40, 1.40, 0.06)
    const armUpperPivot = new THREE.Group();
    armUpperPivot.position.set(-dir * 0.4, 1.4, 0.06);
    const armUpperMesh = new THREE.Mesh(new THREE.BoxGeometry(L_ARM, 0.065, 0.05), linkMat);
    armUpperMesh.position.x = dir * (L_ARM / 2);
    armUpperPivot.add(armUpperMesh);
    armUpperPivot.add(new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.1, 14).rotateX(Math.PI / 2), jointMat));
    postGroup.add(armUpperPivot);

    this.scene.add(postGroup);

    return {
      postGroup,
      baseX: postX,
      armLowerPivot,
      armUpperPivot,
      couplerGroup,
      mpuMat,
      dir
    };
  }

  // ==========================================
  // 4 CẢM BIẾN SIÊU ÂM CỔNG HC-SR04 (US-I1, US-I2, US-O1, US-O2 — BV-02 & BV-07)
  // ==========================================
  private buildGateUltrasonics() {
    const configs: Array<{ key: 'usI1' | 'usI2' | 'usO1' | 'usO2'; postX: number; beamCenterX: number; z: number }> = [
      { key: 'usI1', postX: 4.95, beamCenterX: 3.25, z: PARKING_SPECS.US_I1_POS.z },
      { key: 'usI2', postX: 4.95, beamCenterX: 3.25, z: PARKING_SPECS.US_I2_POS.z },
      { key: 'usO1', postX: -4.95, beamCenterX: -3.25, z: PARKING_SPECS.US_O1_POS.z },
      { key: 'usO2', postX: -4.95, beamCenterX: -3.25, z: PARKING_SPECS.US_O2_POS.z }
    ];

    const poleMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.7 });
    const pcbMat = new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.4 });

    for (const cfg of configs) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.85, 10), poleMat);
      pole.position.set(cfg.postX, 0.15 + 0.425, cfg.z);
      this.scene.add(pole);

      const sensor = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.16, 0.28), pcbMat);
      sensor.position.set(cfg.postX, 0.85, cfg.z);
      this.scene.add(sensor);

      const ledMat = new THREE.MeshStandardMaterial({ color: 0x10b981, emissive: 0x10b981, emissiveIntensity: 0.7 });
      const led = new THREE.Mesh(new THREE.SphereGeometry(0.045, 10, 10), ledMat);
      led.position.set(cfg.postX, 1.0, cfg.z);
      this.scene.add(led);

      // Chùm đo ngang làn (đổi sang cam/đỏ khi cảm biến siêu âm Wokwi < 180 cm)
      const beamMat = new THREE.MeshBasicMaterial({
        color: 0x0ea5e9,
        transparent: true,
        opacity: 0.28
      });
      const beam = new THREE.Mesh(new THREE.BoxGeometry(3.3, 0.03, 0.05), beamMat);
      beam.position.set(cfg.beamCenterX, 0.82, cfg.z);
      this.scene.add(beam);

      this.gateUsVisuals[cfg.key] = { beamMat, ledMat };
    }
  }

  // ==========================================
  // TỌA ĐỘ CỬA SỔ GIAO THẺ RF-IN & RF-OUT GẮN TRÊN CABIN
  // ==========================================
  public getEntryReaderTargetWorldPos(out = new THREE.Vector3()): THREE.Vector3 {
    if (this.entryReaderTargetMesh) this.entryReaderTargetMesh.getWorldPosition(out);
    else out.set(1.22, 1.54, 9.95);
    return out;
  }

  public getExitTotemTargetWorldPos(out = new THREE.Vector3()): THREE.Vector3 {
    if (this.exitTotemTargetMesh) this.exitTotemTargetMesh.getWorldPosition(out);
    else out.set(-1.22, 1.54, 8.05);
    return out;
  }

  // ==========================================
  // KẾT CẤU HẦM CẮT TƯỜNG 18×22×3.6m (BV-01), ỐNG WA/WB + 4 VÒI H1-H4 (BV-06),
  // CỤM TRẦN 3.35m (MQ-2+DHT22, LDR, R2, R4) & HỐ GA ÂM SÀN H0=100cm (BV-03)
  // ==========================================
  private buildGarageSystems() {
    const concrete = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.85 });
    const concreteTrim = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.7 });
    const pipeMat = new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.35, metalness: 0.45 });

    const box = (size: [number, number, number], pos: [number, number, number], material: THREE.Material) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
      mesh.position.set(...pos);
      this.scene.add(mesh);
      return mesh;
    };

    // 1. Vách tường hầm 18.0 × 22.0 m, thông thủy 3.60 m (cắt mở mặt trước & tường trái như BV-01)
    // Tường sau (Z = -11.0, cao 3.60 m)
    box([18.2, 3.6, 0.22], [0, 1.95, -11.0], concrete).receiveShadow = true;
    // Tường phải (X = +9.0, cao 3.60 m)
    box([0.22, 3.6, 22.0], [9.0, 1.95, 0], concrete).receiveShadow = true;
    // Tường trái cắt thấp (X = -9.0, phần chân 1.15 m + khung cắt góc quan sát rõ như BV-01)
    box([0.22, 1.15, 22.0], [-9.0, 0.725, 0], concrete);
    const frameLines = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(18.0, 3.6, 22.0)),
      new THREE.LineBasicMaterial({ color: 0x475569, transparent: true, opacity: 0.45 })
    );
    frameLines.position.set(0, 1.95, 0);
    this.scene.add(frameLines);

    // Dải trần cắt góc phía cuối hầm (Y = 3.75 m, thông thủy đúng 3.60 m)
    box([18.2, 0.16, 4.2], [0, 3.83, -9.0], concreteTrim);

    // 2. Tuyến ống chữa cháy WA (X = -4.5) & WB (X = +4.5, cách nhau 9.0 m) cao 3.40 m (Y = 3.55 m — BV-06)
    box([9.0, 0.1, 0.1], [0, 3.55, -10.2], pipeMat); // Ống chính cuối hầm
    box([3.4, 0.1, 0.1], [6.2, 3.55, -10.2], pipeMat); // Nhánh nối tủ Nguồn cấp & R1
    const heads: Array<[number, number]> = [];
    for (const x of [-4.5, 4.5]) {
      box([0.1, 0.1, 16.4], [x, 3.55, -2.0], pipeMat);
      for (const z of [-5.5, 5.5]) { // Cách nhau 11.0 m phủ 4 vùng V1-V4 (99 m²/vùng)
        box([0.14, 0.24, 0.14], [x, 3.42, z], new THREE.MeshStandardMaterial({ color: 0xdc2626, metalness: 0.5 }));
        heads.push([x, z]);
      }
    }

    // Hộp Nguồn cấp & Bơm chữa cháy R1 ở góc trên-phải cuối hầm (BV-06)
    const r1Box = box([1.4, 0.75, 0.5], [7.8, 3.1, -10.6], new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.4 }));
    r1Box.name = 'R1_FIRE_SOURCE';
    this.r1CabinetLedMat = new THREE.MeshStandardMaterial({ color: 0x475569, emissive: 0x000000 });
    const r1Led = new THREE.Mesh(new THREE.SphereGeometry(0.11, 12, 12), this.r1CabinetLedMat);
    r1Led.position.set(7.8, 3.1, -10.3);
    this.scene.add(r1Led);

    // 3. Đèn tuýp chiếu sáng trần hầm (tối đi khi LDR < 20 lux)
    this.ceilingLampMat = new THREE.MeshBasicMaterial({ color: 0xfefce8 });
    for (const x of [-3.2, 3.2]) {
      for (const z of [-8.0, -1.5, 4.5]) {
        box([1.6, 0.07, 0.2], [x, 3.66, z], this.ceilingLampMat);
      }
    }

    // 4. Cụm trần trung tâm cao 3.35 m trên sàn (Y = 3.50 m, Z = -4.0 — BV-01/BV-02/BV-03/BV-06)
    const clusterPos = PARKING_SPECS.CEILING_CLUSTER_POS;
    const clusterFrame = new THREE.Mesh(
      new THREE.BoxGeometry(3.4, 0.08, 2.2),
      new THREE.MeshStandardMaterial({ color: 0xfef3c7, roughness: 0.6 })
    );
    clusterFrame.position.set(clusterPos.x, 3.62, clusterPos.z);
    this.scene.add(clusterFrame);

    // MQ-2 + DHT22 (đỏ + trắng)
    box([0.32, 0.16, 0.32], [clusterPos.x - 0.85, clusterPos.y, clusterPos.z - 0.45], new THREE.MeshStandardMaterial({ color: 0xdc2626 })).name = 'MQ-2';
    box([0.24, 0.14, 0.2], [clusterPos.x - 0.42, clusterPos.y, clusterPos.z - 0.45], new THREE.MeshStandardMaterial({ color: 0xf8fafc })).name = 'DHT22';
    // LDR (vàng cam)
    box([0.22, 0.12, 0.22], [clusterPos.x + 0.15, clusterPos.y, clusterPos.z - 0.45], new THREE.MeshStandardMaterial({ color: 0xd97706 })).name = 'LDR';

    // Quạt hút thông gió R2 trong cụm trần trung tâm (BV-02, BV-03, BV-06)
    const fanGroup = new THREE.Group();
    fanGroup.position.set(clusterPos.x + 0.85, 3.55, clusterPos.z + 0.25);
    const fanFrame = new THREE.Mesh(
      new THREE.BoxGeometry(1.3, 0.18, 1.3),
      new THREE.MeshStandardMaterial({ color: 0x0f766e, metalness: 0.6, roughness: 0.4 })
    );
    fanGroup.add(fanFrame);
    this.exhaustFanRotor = new THREE.Group();
    this.exhaustFanRotor.position.y = -0.06;
    const bladeMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.8, roughness: 0.25 });
    for (let i = 0; i < 4; i++) {
      const blade = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.03, 0.18), bladeMat);
      blade.rotation.y = (i * Math.PI) / 4;
      this.exhaustFanRotor.add(blade);
    }
    fanGroup.add(this.exhaustFanRotor);
    this.fanLedMat = new THREE.MeshStandardMaterial({ color: 0x334155, emissive: 0x000000 });
    const fanLed = new THREE.Mesh(new THREE.SphereGeometry(0.08, 12, 12), this.fanLedMat);
    fanLed.position.set(0.55, -0.1, 0.55);
    fanGroup.add(fanLed);
    this.scene.add(fanGroup);

    // 5. Đèn chiếu sáng khẩn cấp & EXIT (Relay R4: 1 đèn tại cụm trần + 4 đèn vách lối thoát)
    const emgCoords: Array<[number, number, number]> = [
      [clusterPos.x - 0.65, 3.48, clusterPos.z + 0.45],
      [8.8, 3.1, -4.0],
      [8.8, 3.1,  4.0],
      [-8.8, 1.05, -4.0],
      [-8.8, 1.05,  4.0]
    ];
    emgCoords.forEach(([ex, ey, ez], idx) => {
      const mat = new THREE.MeshStandardMaterial({
        color: 0x166534,
        emissive: 0x000000,
        emissiveIntensity: 0
      });
      this.emgLampMats.push(mat);
      const fixture = new THREE.Mesh(
        idx === 0 ? new THREE.BoxGeometry(0.95, 0.18, 0.35) : new THREE.BoxGeometry(0.18, 0.3, 0.9),
        mat
      );
      fixture.position.set(ex, ey, ez);
      this.scene.add(fixture);

      const pt = new THREE.PointLight(0x86efac, 0, 15);
      pt.position.set(ex === 8.8 ? 8.0 : (ex === -8.8 ? -8.0 : ex), ey - 0.25, ez);
      this.scene.add(pt);
      this.emgLights.push(pt);
    });

    // 6. Hố ga thu nước âm sàn (H0 = 100 cm) tại cuối lối chính giữa A1 và B1 (BV-01/BV-02/BV-03/BV-06)
    const sumpX = PARKING_SPECS.SUMP_POS.x;
    const sumpZ = PARKING_SPECS.SUMP_POS.z;
    const pitMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.85, side: THREE.DoubleSide });
    // Đáy & 4 thành hố ga (sâu 1.0 m: Y từ -0.85 đến +0.15)
    box([3.2, 0.1, 2.4], [sumpX, -0.85, sumpZ], pitMat);
    box([3.2, 1.0, 0.12], [sumpX, -0.35, sumpZ - 1.2], pitMat);
    box([3.2, 1.0, 0.12], [sumpX, -0.35, sumpZ + 1.2], pitMat);
    box([0.12, 1.0, 2.4], [sumpX - 1.6, -0.35, sumpZ], pitMat);
    box([0.12, 1.0, 2.4], [sumpX + 1.6, -0.35, sumpZ], pitMat);

    // Song chắn lưới sắt trên miệng hố ga (nhìn xuyên xuống mực nước & bơm R3 bên trong)
    const grateBarMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.75, roughness: 0.4 });
    for (let gx = -1.4; gx <= 1.41; gx += 0.35) {
      box([0.05, 0.03, 2.35], [sumpX + gx, 0.155, sumpZ], grateBarMat);
    }

    // Siêu âm US-W & LED báo bơm R3 đặt gọn sát mép tường sau hố ga (không nhô giữa lối di chuyển)
    const sumpSensor = box([0.34, 0.08, 0.16], [sumpX - 0.55, 0.19, sumpZ - 1.1], new THREE.MeshStandardMaterial({ color: 0x0284c7 }));
    sumpSensor.name = 'US-W';

    // Bơm thoát nước chìm R3 đặt trong hố ga (BV-02, BV-03, BV-06)
    const pumpBody = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.32, 0.55, 16),
      new THREE.MeshStandardMaterial({ color: 0x1d4ed8, metalness: 0.6, roughness: 0.35 })
    );
    pumpBody.position.set(sumpX + 0.8, -0.5, sumpZ);
    this.scene.add(pumpBody);
    this.drainPumpLedMat = new THREE.MeshStandardMaterial({ color: 0x334155, emissive: 0x000000 });
    const pumpLed = new THREE.Mesh(new THREE.SphereGeometry(0.08, 12, 12), this.drainPumpLedMat);
    pumpLed.position.set(sumpX + 0.8, 0.19, sumpZ - 1.1);
    this.scene.add(pumpLed);

    // Mặt nước bên trong hố ga (dâng 0..100 cm theo US-W)
    const waterMat = new THREE.MeshStandardMaterial({
      color: 0x0ea5e9,
      emissive: 0x0369a1,
      emissiveIntensity: 0.25,
      transparent: true,
      opacity: 0.68,
      roughness: 0.12,
      metalness: 0.25,
      side: THREE.DoubleSide
    });
    this.sumpWaterMesh = new THREE.Mesh(new THREE.PlaneGeometry(3.04, 2.24), waterMat);
    this.sumpWaterMesh.rotation.x = -Math.PI / 2;
    this.sumpWaterMesh.position.set(sumpX, -0.8, sumpZ);
    this.scene.add(this.sumpWaterMesh);

    // Mặt nước tràn ngập sàn 18 × 22 m (khi ngập Cấp 1 / Cấp 2)
    this.floodWaterMesh = new THREE.Mesh(new THREE.PlaneGeometry(17.7, 21.7), waterMat.clone());
    (this.floodWaterMesh.material as THREE.MeshStandardMaterial).opacity = 0.52;
    this.floodWaterMesh.rotation.x = -Math.PI / 2;
    this.floodWaterMesh.position.set(0, 0.13, 0);
    this.floodWaterMesh.visible = false;
    this.scene.add(this.floodWaterMesh);

    // Hạt nước chữa cháy từ 4 vòi H1-H4
    const drops = new Float32Array(heads.length * 56 * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(drops, 3));
    this.water = new THREE.Points(geometry, new THREE.PointsMaterial({ color: 0x38bdf8, size: 0.08 }));
    this.water.userData.heads = heads;
    this.water.visible = false;
    this.water.frustumCulled = false;
    this.scene.add(this.water);
  }

  // ==========================================
  // HAI CAMERA AI (CAM-IN & CAM-OUT) GẮN HAI GÓC ĐẢO CABIN CAO 1.85 m (BV-07)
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

      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.038, 0.038, y - 0.3, 12),
        new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.75 })
      );
      pole.position.set(x, (y + 0.3) / 2, z);
      group.add(pole);

      const camHead = new THREE.Group();
      camHead.position.set(x, y, z);

      const camBody = new THREE.Mesh(
        new THREE.BoxGeometry(0.18, 0.16, 0.32),
        new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.35, metalness: 0.5 })
      );
      camHead.add(camBody);

      const lens = new THREE.Mesh(
        new THREE.CylinderGeometry(0.06, 0.06, 0.04, 14).rotateX(Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: 0x0ea5e9 })
      );
      lens.position.set(0, 0, 0.17);
      camHead.add(lens);

      camHead.lookAt(targetX, targetY, targetZ);
      group.add(camHead);

      this.scene.add(group);
      return group;
    };

    const ci = PARKING_SPECS.CAM_IN_POS;
    const co = PARKING_SPECS.CAM_OUT_POS;
    createCamAssembly(ci.x, ci.y, ci.z, PARKING_SPECS.ENTRY_LANE_X, 0.6, 10.2, 'CAM_IN');
    createCamAssembly(co.x, co.y, co.z, PARKING_SPECS.EXIT_LANE_X, 0.6, 7.2, 'CAM_OUT');
  }

  private updateWater(now: number) {
    if (!this.water) return;
    this.water.visible = state.sprinklerActive;
    if (!this.water.visible) return;
    const positions = this.water.geometry.getAttribute('position');
    const heads = this.water.userData.heads as Array<[number, number]>;
    heads.forEach(([x, z], head) => {
      for (let i = 0; i < 56; i++) {
        const progress = (now / 740 + i / 56) % 1;
        const angle = i * 2.39996;
        const radius = progress * 1.5;
        positions.setXYZ(head * 56 + i, x + Math.cos(angle) * radius, 3.35 - progress * 3.15, z + Math.sin(angle) * radius);
      }
    });
    positions.needsUpdate = true;
  }

  private buildFireSmokeEffect() {
    const c = PARKING_SPECS.CEILING_CLUSTER_POS;
    const particleCount = 55;
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount; i++) {
      positions[i * 3]     = c.x + (Math.random() - 0.5) * 3.2;
      positions[i * 3 + 1] = 1.6 + Math.random() * 1.9;
      positions[i * 3 + 2] = c.z + (Math.random() - 0.5) * 3.2;
    }
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.fireParticles = new THREE.Points(
      geometry,
      new THREE.PointsMaterial({ color: 0xf97316, size: 0.42, transparent: true, opacity: 0, blending: THREE.AdditiveBlending })
    );
    this.scene.add(this.fireParticles);

    const gasGeo = new THREE.BufferGeometry();
    const gasPos = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount; i++) {
      gasPos[i * 3]     = c.x + (Math.random() - 0.5) * 3.6;
      gasPos[i * 3 + 1] = 1.4 + Math.random() * 2.0;
      gasPos[i * 3 + 2] = c.z + (Math.random() - 0.5) * 3.6;
    }
    gasGeo.setAttribute('position', new THREE.BufferAttribute(gasPos, 3));
    this.gasParticles = new THREE.Points(
      gasGeo,
      new THREE.PointsMaterial({ color: 0xca8a04, size: 0.46, transparent: true, opacity: 0 })
    );
    this.scene.add(this.gasParticles);
  }

  // ==========================================
  // MÔ HÌNH XE Ô TÔ 4.6 × 2.1 × 1.4 m + KÍNH & TAY TÀI XẾ TRÁI (+X LOCAL)
  // ==========================================
  private createCarMeshBundle(colorHex: number): Car3DMeshBundle {
    const carGroup = new THREE.Group();
    const wheels: THREE.Mesh[] = [];
    const steeringPivots: THREE.Group[] = [];

    const L = PARKING_SPECS.CAR_LENGTH;
    const W = PARKING_SPECS.CAR_WIDTH;

    const bodyMat = new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.3, metalness: 0.55 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(W, 0.65, L), bodyMat);
    body.position.y = 0.52;
    body.castShadow = true;
    body.receiveShadow = true;
    carGroup.add(body);

    const cabin = new THREE.Mesh(
      new THREE.BoxGeometry(W * 0.88, 0.6, 2.3),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.15, metalness: 0.85 })
    );
    cabin.position.set(0, 1.13, -0.2);
    cabin.castShadow = true;
    carGroup.add(cabin);

    const roof = new THREE.Mesh(new THREE.BoxGeometry(W * 0.82, 0.08, 2.1), bodyMat);
    roof.position.set(0, 1.45, -0.2);
    carGroup.add(roof);

    // Cửa kính bên tài xế (trái xe = +X trong tọa độ local khi +Z là mũi xe)
    // Nhờ Cabin nằm giữa 2 làn (Làn Vào PHẢI, Làn Ra TRÁI), cửa trái tài xế luôn áp sát RF-IN & RF-OUT!
    const driverWindowMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.02, 0.38, 0.65),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.5, metalness: 0.8 })
    );
    driverWindowMesh.position.set(W * 0.44 + 0.01, 1.16, 0.3);
    carGroup.add(driverWindowMesh);

    const driverArmGroup = new THREE.Group();
    driverArmGroup.position.set(W * 0.32, 1.04, 0.25);
    driverArmGroup.visible = false;

    const sleeveGeo = new THREE.CylinderGeometry(0.045, 0.045, 1.0, 14);
    sleeveGeo.rotateZ(-Math.PI / 2);
    sleeveGeo.translate(0.5, 0, 0);
    const sleeveMesh = new THREE.Mesh(sleeveGeo, new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.6 }));
    driverArmGroup.add(sleeveMesh);

    const handMesh = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.04, 0.09), new THREE.MeshStandardMaterial({ color: 0xe2a785 }));
    handMesh.position.set(0.35, 0, 0);
    driverArmGroup.add(handMesh);

    const heldCardMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.12, 0.005, 0.08),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7, emissiveIntensity: 0.5 })
    );
    heldCardMesh.position.set(0.4, 0, 0);
    heldCardMesh.visible = false;
    driverArmGroup.add(heldCardMesh);
    carGroup.add(driverArmGroup);

    const headLightMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    for (const sx of [-0.72, 0.72]) {
      const hl = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.16, 0.1), headLightMat);
      hl.position.set(sx, 0.6, L / 2);
      carGroup.add(hl);
    }

    const tailLightMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    for (const sx of [-0.72, 0.72]) {
      const tl = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.14, 0.1), tailLightMat);
      tl.position.set(sx, 0.6, -L / 2);
      carGroup.add(tl);
    }

    const reverseLightMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x000000, roughness: 0.2 });
    for (const sx of [-0.35, 0.35]) {
      const rl = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.12, 0.1), reverseLightMat);
      rl.position.set(sx, 0.6, -L / 2);
      carGroup.add(rl);
    }

    const tireGeo = new THREE.CylinderGeometry(PARKING_SPECS.WHEEL_RADIUS, PARKING_SPECS.WHEEL_RADIUS, 0.26, 18);
    tireGeo.rotateZ(Math.PI / 2);
    const tireMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.9 });
    const halfBase = PARKING_SPECS.WHEELBASE / 2;

    for (const sx of [-0.96, 0.96]) {
      const rearW = new THREE.Mesh(tireGeo, tireMat);
      rearW.position.set(sx, PARKING_SPECS.WHEEL_RADIUS, -halfBase);
      rearW.castShadow = true;
      carGroup.add(rearW);
      wheels.push(rearW);

      const steerPivot = new THREE.Group();
      steerPivot.position.set(sx, PARKING_SPECS.WHEEL_RADIUS, halfBase);
      const frontW = new THREE.Mesh(tireGeo, tireMat);
      frontW.castShadow = true;
      steerPivot.add(frontW);
      carGroup.add(steerPivot);
      steeringPivots.push(steerPivot);
      wheels.push(frontW);
    }

    const initPlateText = '---';
    const plateSprite = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: createLicensePlateTexture(initPlateText), transparent: true })
    );
    plateSprite.position.set(0, 2.02, -0.2);
    plateSprite.scale.set(1.5, 0.42, 1);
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

  private onPointerDown = (event: MouseEvent) => {
    // Ở chế độ ĐỒNG BỘ ESP32: mọi nút bấm quét thẻ được thao tác trực tiếp trên mạch Wokwi ESP32
    if (state.mode === 'HARDWARE') return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const intersects = this.raycaster.intersectObjects(this.interactiveObjects, true);
    if (intersects.length > 0) {
      let topHit: THREE.Object3D | null = intersects[0].object;
      while (topHit && topHit !== this.scene) {
        if (topHit.name === 'ENTRY_RFID_POST') {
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
    if (state.mode === 'HARDWARE') {
      this.renderer.domElement.style.cursor = 'default';
      return;
    }
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const intersects = this.raycaster.intersectObjects(this.interactiveObjects, true);
    this.renderer.domElement.style.cursor = intersects.length > 0 ? 'pointer' : 'default';
  };

  public toggleDebugMode(): boolean {
    this.debugMode = !this.debugMode;
    if (!this.debugMode) {
      for (const line of this.debugTrajectoryLines.values()) this.scene.remove(line);
      this.debugTrajectoryLines.clear();
    }
    return this.debugMode;
  }

  // ==========================================
  // GÓC NHÌN CAMERA CHUẨN BV-01..BV-07
  // ==========================================
  public setViewPreset(preset: 'isometric' | 'dispenser' | 'cabin' | 'top' | 'gate' | 'entry_rear' | 'exit_rear') {
    if (preset === 'isometric') {
      // Phối cảnh cắt tường chuẩn BV-01
      this.cameraTargetPos = new THREE.Vector3(-19, 17, 23);
      this.cameraLookTarget = new THREE.Vector3(0, 1.4, 0.5);
    } else if (preset === 'dispenser') {
      // Cận cảnh cửa sổ Cabin làn vào & đầu đọc RF-IN
      this.cameraTargetPos = new THREE.Vector3(5.4, 2.4, 13.8);
      this.cameraLookTarget = new THREE.Vector3(1.6, 1.3, 10.2);
    } else if (preset === 'cabin') {
      // Cận cảnh Cabin trung tâm & trụ trả thẻ RF-OUT (Làn Ra bên trái)
      this.cameraTargetPos = new THREE.Vector3(-5.6, 2.3, 3.6);
      this.cameraLookTarget = new THREE.Vector3(-1.4, 1.2, 7.2);
    } else if (preset === 'top') {
      // Mặt bằng chuẩn BV-02 từ trên xuống
      this.cameraTargetPos = new THREE.Vector3(0, 32, 0.2);
      this.cameraLookTarget = new THREE.Vector3(0, 0, 0.2);
    } else if (preset === 'gate') {
      // Mặt đứng Barie gập hình bình hành BV-04
      this.cameraTargetPos = new THREE.Vector3(0, 3.2, 20.5);
      this.cameraLookTarget = new THREE.Vector3(0, 1.7, 8.9);
    } else if (preset === 'entry_rear') {
      // Sau xe vào (Làn phải X = +3.25 nhìn hướng -Z)
      this.cameraTargetPos = new THREE.Vector3(3.4, 1.9, 16.2);
      this.cameraLookTarget = new THREE.Vector3(2.4, 1.2, 10.6);
    } else if (preset === 'exit_rear') {
      // Sau xe ra (Làn trái X = -3.25 nhìn hướng +Z)
      this.cameraTargetPos = new THREE.Vector3(-3.4, 1.9, 1.6);
      this.cameraLookTarget = new THREE.Vector3(-2.4, 1.2, 7.2);
    }
  }

  private updateParallelogramBarrier(rig: ParallelogramBarrierRig | null, angleDeg: number, now: number) {
    if (!rig) return;
    const rad = THREE.MathUtils.degToRad(angleDeg);
    // dir = +1 (Làn Vào +X): nâng lên xoay +Z; dir = -1 (Làn Ra -X): nâng lên xoay -Z
    rig.armLowerPivot.rotation.z = rig.dir * rad;
    rig.armUpperPivot.rotation.z = rig.dir * rad;
    // Khóa ngang thanh chắn ngoài KE = 2.0 m tuyệt đối ở mọi góc nâng!
    rig.couplerGroup.rotation.z = -rig.dir * rad;

    if (state.impactAlert) {
      rig.postGroup.position.x = rig.baseX + Math.sin(now * 0.06) * 0.06;
      rig.postGroup.rotation.z = Math.sin(now * 0.05) * 0.09;
      rig.mpuMat.color.setHex(0xef4444);
      rig.mpuMat.emissive.setHex(0xef4444);
      rig.mpuMat.emissiveIntensity = 1.6;
    } else {
      rig.postGroup.position.x = rig.baseX;
      rig.postGroup.rotation.z = 0;
      rig.mpuMat.color.setHex(0x8b5cf6);
      rig.mpuMat.emissive.setHex(0x6d28d9);
      rig.mpuMat.emissiveIntensity = 0.45;
    }
  }

  private animate() {
    this.animationId = requestAnimationFrame(this.animate);
    const now = performance.now();
    const dt = Math.min((now - this.lastFrameTime) / 1000, 0.05);
    this.lastFrameTime = now;

    // 1. Động lực học xe & barie
    parkingController.update(dt);

    // 2. Đồng bộ xe 3D
    const activeMovements = parkingController.getActiveMovements();
    const currentVehicleIds = new Set<string>();
    const slotsWith3DCar = new Set<SlotId>();

    for (const [id, move] of activeMovements.entries()) {
      currentVehicleIds.add(id);
      if (move.entity.targetSlot && (move.entity.phase === 'PARKED' || move.entity.phase === 'PASSING_GATE' || move.entity.phase === 'REVERSING_OUT')) {
        slotsWith3DCar.add(move.entity.targetSlot);
      }

      let bundle = this.carMeshes.get(id);
      if (!bundle) {
        bundle = this.createCarMeshBundle(move.entity.color);
        this.carMeshes.set(id, bundle);
      }

      bundle.group.position.set(move.currentPos.x, move.currentPos.y, move.currentPos.z);
      bundle.group.rotation.y = move.currentHeading;
      bundle.steeringPivots.forEach((p) => (p.rotation.y = move.steerAngle));
      bundle.wheels.forEach((w) => (w.rotation.x = move.wheelRotation));
      bundle.reverseLightMat.emissive.setHex(move.gear === 'REVERSE' ? 0xffffff : 0x000000);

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

      bundle.driverWindowMesh.position.y = 1.16 - move.windowProgress * 0.35;

      if (move.armProgress > 0) {
        bundle.driverArmGroup.visible = true;
        const shoulderLocal = new THREE.Vector3(PARKING_SPECS.CAR_WIDTH * 0.32, 1.04, 0.25);
        const restLocal = new THREE.Vector3(PARKING_SPECS.CAR_WIDTH * 0.32 + 0.16, 0.98, 0.25);
        let targetLocal = restLocal.clone();

        if (move.direction === 'ENTRY') {
          const readerInLocal = bundle.group.worldToLocal(this.getEntryReaderTargetWorldPos());
          if (move.interactionStage === 'REACHING') targetLocal = restLocal.clone().lerp(readerInLocal, move.armProgress);
          else if (move.interactionStage === 'TAKING') targetLocal = readerInLocal;
          else if (move.interactionStage === 'RETRACTING' || move.interactionStage === 'REJECT_RETRACT') targetLocal = readerInLocal.clone().lerp(restLocal, 1 - move.armProgress);
        } else {
          const readerLocal = bundle.group.worldToLocal(this.getExitTotemTargetWorldPos());
          if (move.interactionStage === 'REACHING') targetLocal = restLocal.clone().lerp(readerLocal, move.armProgress);
          else if (move.interactionStage === 'TAKING') targetLocal = readerLocal;
          else if (move.interactionStage === 'RETRACTING') targetLocal = readerLocal.clone().lerp(restLocal, 1 - move.armProgress);
        }

        const reachVec = targetLocal.clone().sub(shoulderLocal);
        const reachDist = reachVec.length();
        const visualDist = Math.min(reachDist, 0.78);
        if (reachDist > 0.01) {
          bundle.driverArmGroup.position.copy(shoulderLocal);
          bundle.driverArmGroup.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), reachVec.clone().normalize());
          bundle.sleeveMesh.scale.set(Math.max(0.12, visualDist - 0.08), 1, 1);
          bundle.handMesh.position.set(visualDist - 0.04, 0, 0);
          bundle.heldCardMesh.position.set(visualDist + 0.01, 0, 0);
        }
        bundle.heldCardMesh.visible = move.cardHeldByDriver;
      } else {
        bundle.driverArmGroup.visible = false;
        bundle.heldCardMesh.visible = false;
      }

      if (this.debugMode && !this.debugTrajectoryLines.has(id) && move.trajectory.points.length > 0) {
        const linePts = move.trajectory.points.map((p) => new THREE.Vector3(p.x, 0.28, p.z));
        const line = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(linePts),
          new THREE.LineBasicMaterial({ color: 0x059669 })
        );
        this.scene.add(line);
        this.debugTrajectoryLines.set(id, line);
      }
    }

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
        const dl = this.debugTrajectoryLines.get(id);
        if (dl) {
          this.scene.remove(dl);
          this.debugTrajectoryLines.delete(id);
        }
      }
    }

    // 3. Cập nhật 2 Barie gập hình bình hành + MPU6050
    this.updateParallelogramBarrier(this.barrierInRig, state.barrierInAngle, now);
    this.updateParallelogramBarrier(this.barrierOutRig, state.barrierOutAngle, now);

    // 4. Đồng bộ 4 cảm biến siêu âm cổng (US-I1/I2, US-O1/O2) trực tiếp từ Wokwi
    const gateUsMap: Array<['usI1' | 'usI2' | 'usO1' | 'usO2', number]> = [
      ['usI1', state.gateSensors.usI1],
      ['usI2', state.gateSensors.usI2],
      ['usO1', state.gateSensors.usO1],
      ['usO2', state.gateSensors.usO2]
    ];
    for (const [key, dist] of gateUsMap) {
      const vis = this.gateUsVisuals[key];
      if (!vis) continue;
      const blocked = dist < 180;
      vis.beamMat.color.setHex(blocked ? 0xef4444 : 0x0ea5e9);
      vis.beamMat.opacity = blocked ? 0.85 : 0.22;
      vis.ledMat.color.setHex(blocked ? 0xef4444 : 0x10b981);
      vis.ledMat.emissive.setHex(blocked ? 0xef4444 : 0x10b981);
    }

    // 5. Đồng bộ Quạt hút R2, Bơm ngập R3, R1 cabinet & Mực nước hố ga / tràn sàn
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

    if (this.r1CabinetLedMat) {
      const r1On = state.relays.firePump || state.sprinklerActive;
      this.r1CabinetLedMat.color.setHex(r1On ? 0xef4444 : 0x475569);
      this.r1CabinetLedMat.emissive.setHex(r1On && Math.sin(now * 0.016) > 0 ? 0xef4444 : 0x000000);
    }

    if (this.sumpWaterMesh) {
      const targetSump = -0.8 + Math.min(state.waterLevelCm, 100) * 0.0094;
      this.currentSumpY += (targetSump - this.currentSumpY) * Math.min(1, dt * 3.5);
      this.sumpWaterMesh.position.y = this.currentSumpY;
    }

    if (this.floodWaterMesh) {
      const targetFloorWater = state.waterLevelCm >= 18 ? 0.165 + Math.min(state.waterLevelCm - 15, 70) * 0.006 : 0.12;
      this.currentFloodY += (targetFloorWater - this.currentFloodY) * Math.min(1, dt * 3.0);
      this.floodWaterMesh.visible = this.currentFloodY > 0.16;
      this.floodWaterMesh.position.y = this.currentFloodY + (this.floodWaterMesh.visible ? Math.sin(now * 0.004) * 0.01 : 0);
    }

    // 6. Chuyển đổi chiếu sáng nền sáng kiến trúc ↔ hầm tối mất điện LDR (R4)
    const targetBg = state.darkAlert ? this.bgColorDark : this.bgColorLit;
    this.currentBgColor.lerp(targetBg, Math.min(1, dt * 4));
    this.scene.background = this.currentBgColor;
    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.copy(this.currentBgColor);
    }
    if (this.ambientLight) this.ambientLight.intensity += ((state.darkAlert ? 0.14 : 1.35) - this.ambientLight.intensity) * Math.min(1, dt * 4);
    if (this.mainSun) this.mainSun.intensity += ((state.darkAlert ? 0.08 : 1.6) - this.mainSun.intensity) * Math.min(1, dt * 4);
    if (this.fillLight) this.fillLight.intensity += ((state.darkAlert ? 0.05 : 0.55) - this.fillLight.intensity) * Math.min(1, dt * 4);
    if (this.ceilingLampMat) this.ceilingLampMat.color.setHex(state.darkAlert ? 0x1e293b : 0xfefce8);

    this.emgLights.forEach((pt) => (pt.intensity = state.relays.emgLight ? 3.5 : 0));
    this.emgLampMats.forEach((mat) => {
      mat.emissive.setHex(state.relays.emgLight ? 0x4ade80 : 0x000000);
      mat.emissiveIntensity = state.relays.emgLight ? 1.6 : 0;
    });

    this.updateWater(now);

    // 6B. Đồng bộ màn hình LCD 16x2 trên nóc Cabin 3D
    if (state.mode === 'HARDWARE') {
      this.updateCabinLcdDisplay(state.lcdLine1, state.lcdLine2, state.emergency);
    } else {
      const simL1 = state.fireAlert
        ? '! CHAY THAT !'
        : state.floodLevel >= 2
          ? '! NGAP CAP 2 !'
          : state.impactAlert
            ? '! VA CHAM TRU !'
            : `TRONG: ${state.freeSlots}/4 O`;
      const simL2 = state.emergency
        ? 'MO BARIE THOAT'
        : state.freeSlots === 0
          ? 'FULL [HET CHO!]'
          : `T:${Math.round(state.tempC)}C W:${Math.round(state.waterLevelCm)}cm`;
      this.updateCabinLcdDisplay(simL1, simL2, state.emergency);
    }

    // 7. Đồng bộ đèn trạng thái đầu đọc RF-IN & RF-OUT trên hai bên đảo Cabin
    if (this.entryReaderBeaconLight && this.entryReaderTargetMesh) {
      let col = 0x16a34a;
      if (state.dispenserState.status === 'REJECTED') col = 0xef4444;
      else if (state.dispenserState.status === 'CARD_READY' || state.dispenserState.status === 'PRESSING' || state.dispenserState.status === 'DISPENSING') {
        col = Math.sin(now * 0.01) > 0 ? 0x38bdf8 : 0x22c55e;
      }
      this.entryReaderBeaconLight.color.setHex(col);
      const em = this.entryReaderTargetMesh.material as THREE.MeshStandardMaterial;
      em.color.setHex(col);
      em.emissive.setHex(col);
    }

    if (this.exitTotemBeaconLight && this.exitTotemTargetMesh) {
      let col = 0x0284c7;
      if (state.exitTotemState.status === 'WAITING_CARD') col = Math.sin(now * 0.008) > 0 ? 0x38bdf8 : 0x0284c7;
      else if (state.exitTotemState.status === 'WAITING_PAYMENT') col = 0xf59e0b;
      else if (state.exitTotemState.status === 'APPROVED') col = 0x10b981;
      this.exitTotemBeaconLight.color.setHex(col);
      const tm = this.exitTotemTargetMesh.material as THREE.MeshStandardMaterial;
      tm.color.setHex(col);
      tm.emissive.setHex(col);
    }

    // 8. Đồng bộ 4 ô đỗ (LED RGB + Chùm siêu âm + Khối chỉ báo cảm biến phần cứng Wokwi)
    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      const data = this.slotsData[id];
      if (!data) return;
      const stSlot = state.slots[id];
      let hex = 0x10b981;
      if (stSlot === 'OCCUPIED') hex = 0xef4444;
      else if (stSlot === 'LOCKED') hex = 0xfacc15;
      else if (stSlot === 'APPROACHING' || stSlot === 'RESERVED') hex = 0xf59e0b;

      const mat = data.indicatorMesh.material as THREE.MeshStandardMaterial;
      mat.color.setHex(hex);
      mat.emissive.setHex(hex);
      data.indicatorLight.color.setHex(hex);

      data.usBeamMat.color.setHex(hex);
      data.usBeamMat.opacity = stSlot === 'OCCUPIED' ? 0.24 : 0.1;
      // Hiển thị khung xe cảm biến khi Wokwi siêu âm báo có xe mà chưa có mesh xe 3D
      data.hwGhostBox.visible = stSlot === 'OCCUPIED' && !slotsWith3DCar.has(id);
    });

    // 9. Còi đèn báo động, khói cháy & khí thải
    if (state.emergency) {
      const flash = Math.sin(now * 0.015) > 0;
      if (this.alarmBeacon) this.alarmBeacon.intensity = flash ? 3.8 : 0.2;
      if (this.alarmMesh) (this.alarmMesh.material as THREE.MeshStandardMaterial).emissive.setHex(flash ? 0xef4444 : 0x000000);
      if (this.fireParticles) {
        (this.fireParticles.material as THREE.PointsMaterial).opacity = state.fireAlert ? 0.72 : 0;
        if (state.fireAlert) this.fireParticles.rotation.y += 0.02;
      }
    } else {
      if (this.alarmBeacon) this.alarmBeacon.intensity = 0;
      if (this.alarmMesh) (this.alarmMesh.material as THREE.MeshStandardMaterial).emissive.setHex(0x000000);
      if (this.fireParticles) (this.fireParticles.material as THREE.PointsMaterial).opacity = 0;
    }

    if (this.gasParticles) {
      const showGas = state.gasAlert && !state.fireAlert;
      (this.gasParticles.material as THREE.PointsMaterial).opacity = showGas ? 0.58 : 0;
      if (showGas) this.gasParticles.rotation.y += 0.015;
    }

    // 10. Nội suy Camera Preset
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

  private updateCabinLcdDisplay(line1: string, line2: string, isEmergency: boolean) {
    if (!this.cabinLcdCtx || !this.cabinLcdTex || !this.cabinLcdCanvas) return;
    const l1 = String(line1 || '').slice(0, 16);
    const l2 = String(line2 || '').slice(0, 16);
    const key = `${l1}|${l2}|${isEmergency}`;
    if (key === this.lastCabinLcdKey) return;
    this.lastCabinLcdKey = key;

    const ctx = this.cabinLcdCtx;
    const w = this.cabinLcdCanvas.width;
    const h = this.cabinLcdCanvas.height;

    ctx.fillStyle = isEmergency ? '#450a0a' : '#0b3d24';
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = isEmergency ? '#991b1b' : '#14532d';
    ctx.fillRect(0, 0, w, 24);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 14px "JetBrains Mono", "Consolas", monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('LCD1602 · ESP32 CABIN', 14, 12);

    ctx.strokeStyle = isEmergency ? '#f87171' : '#34d399';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    ctx.fillStyle = isEmergency ? '#fecaca' : '#86efac';
    ctx.font = 'bold 34px "JetBrains Mono", "Consolas", monospace';
    ctx.fillText(l1, 18, 60);
    ctx.fillText(l2, 18, 112);

    this.cabinLcdTex.needsUpdate = true;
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
