import * as THREE from 'three';
import { SlotId } from './state';
import { PARKING_SPECS, PARKING_SLOTS } from './parkingConfig';

export interface TrajectoryPoint {
  x: number;
  y: number;
  z: number;
  heading: number;     // Radian: 0 = +Z (mũi xe hướng ra đường lớn), pi = -Z (mũi xe hướng vào bãi), pi/2 = +X, -pi/2 = -X
  curvature: number;   // Độ cong có dấu: > 0 rẽ phải, < 0 rẽ trái (1/m)
  steerAngle: number;  // Góc đánh lái bánh trước theo mô hình xe đạp Ackermann
  speedLimit: number;  // Giới hạn vận tốc an toàn tại điểm này (m/s)
  gear: 'FORWARD' | 'REVERSE';
  cumulativeDist: number; // Quãng đường tích lũy (arc length) tính từ đầu quỹ đạo (m)
}

export class Trajectory {
  public readonly points: TrajectoryPoint[];
  public readonly totalLength: number;

  constructor(points: TrajectoryPoint[]) {
    this.points = points;
    this.totalLength = points.length > 0 ? points[points.length - 1].cumulativeDist : 0;
  }

  /**
   * Nội suy chuẩn xác trạng thái xe tại bất kỳ quãng đường s nào trên quỹ đạo
   * Đảm bảo position, heading, curvature và steerAngle đồng bộ tuyệt đối từ cùng một vị trí s
   */
  public evaluateAt(s: number): TrajectoryPoint {
    const pts = this.points;
    if (pts.length === 0) {
      return {
        x: 0, y: 0.26, z: 0,
        heading: 0, curvature: 0, steerAngle: 0,
        speedLimit: 0, gear: 'FORWARD', cumulativeDist: 0
      };
    }

    if (s <= 0) return { ...pts[0] };
    if (s >= this.totalLength) return { ...pts[pts.length - 1] };

    // Tìm đoạn [k, k+1] chứa s bằng binary search
    let low = 0;
    let high = pts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (pts[mid].cumulativeDist <= s) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const k = Math.max(0, Math.min(pts.length - 2, high));
    const p0 = pts[k];
    const p1 = pts[k + 1];

    const segLen = p1.cumulativeDist - p0.cumulativeDist;
    const t = segLen > 0.0001 ? Math.min(1, Math.max(0, (s - p0.cumulativeDist) / segLen)) : 0;

    return {
      x: p0.x + (p1.x - p0.x) * t,
      y: p0.y + (p1.y - p0.y) * t,
      z: p0.z + (p1.z - p0.z) * t,
      heading: KinematicsEngine.lerpAngle(p0.heading, p1.heading, t),
      curvature: p0.curvature + (p1.curvature - p0.curvature) * t,
      steerAngle: p0.steerAngle + (p1.steerAngle - p0.steerAngle) * t,
      speedLimit: p0.speedLimit + (p1.speedLimit - p0.speedLimit) * t,
      gear: p0.gear,
      cumulativeDist: s
    };
  }
}

export class KinematicsEngine {
  /**
   * Chuẩn hóa góc chênh lệch trong khoảng [-pi, pi] để tránh hiện tượng xoay 360 độ
   */
  public static normalizeAngle(diff: number): number {
    while (diff > Math.PI) diff -= 2 * Math.PI;
    while (diff < -Math.PI) diff += 2 * Math.PI;
    return diff;
  }

  /**
   * Nội suy góc mượt mà qua sườn +/- pi
   */
  public static lerpAngle(current: number, target: number, t: number): number {
    const diff = this.normalizeAngle(target - current);
    return current + diff * Math.min(1, Math.max(0, t));
  }

  /**
   * Tính góc đánh lái bánh trước Ackermann từ độ cong quỹ đạo
   * delta = atan(L * curvature)
   */
  public static computeAckermannSteer(curvature: number): number {
    const rawSteer = Math.atan(PARKING_SPECS.WHEELBASE * curvature);
    return THREE.MathUtils.clamp(rawSteer, -PARKING_SPECS.MAX_STEER_ANGLE, PARKING_SPECS.MAX_STEER_ANGLE);
  }

  // ==========================================
  // QUỸ ĐẠO 1: TIẾP CẬN CỔNG BARIE (TỪ ĐƯỜNG LỚN TỚI VẠCH STOP)
  // ==========================================
  public static generateApproachTrajectory(): Trajectory {
    const points: TrajectoryPoint[] = [];
    const startZ = 28.0;
    const endZ = PARKING_SPECS.ENTRY_STOP_Z;
    const totalDist = Math.abs(startZ - endZ);
    const steps = 70;

    let distAcc = 0;
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const z = startZ + (endZ - startZ) * u;
      const distFromStart = totalDist * u;

      // Duy trì vận tốc tiếp cận trên đoạn thẳng, phanh êm ái khi cách vạch STOP dưới 4.5m
      const distRemaining = totalDist - distFromStart;
      let speed = PARKING_SPECS.APPROACH_SPEED;
      if (distRemaining < 4.5) {
        const stoppingSpeed = Math.sqrt(2 * PARKING_SPECS.COMFORT_STOP_DECEL * Math.max(0, distRemaining));
        speed = Math.min(speed, Math.max(0.4, stoppingSpeed));
      }

      points.push({
        x: PARKING_SPECS.ENTRY_LANE_X,
        y: 0.26,
        z,
        heading: Math.PI, // Hướng thẳng vào bãi xe (-Z)
        curvature: 0,
        steerAngle: 0,
        speedLimit: (i === steps) ? 0 : speed,
        gear: 'FORWARD',
        cumulativeDist: distFromStart
      });
      distAcc = distFromStart;
    }

    return new Trajectory(points);
  }

  // ==========================================
  // QUỸ ĐẠO 2: VÀO Ô ĐỖ (TỪ VẠCH STOP -> CỔNG -> CUNG RẼ -> CĂN THẲNG VÀO Ô)
  // Đường cong Fillet hình học tiếp tuyến chuẩn xác 100%, không bị cắt góc
  // ==========================================
  public static generateEntryTrajectory(slotId: SlotId): Trajectory {
    const slot = PARKING_SLOTS[slotId];
    const isLeft = slot.center.x < 0; // A1, A2 bên trái (-X); B1, B2 bên phải (+X)
    const R = isLeft ? PARKING_SPECS.CORNER_RADIUS_LEFT : PARKING_SPECS.CORNER_RADIUS_RIGHT;

    const startZ = PARKING_SPECS.ENTRY_STOP_Z; // 15.8
    const laneX = PARKING_SPECS.ENTRY_LANE_X;   // -1.8
    const targetZ = slot.parkedPose.z;         // -5.0 hoặc 4.5
    const targetX = slot.parkedPose.x;         // -7.5 (A) hoặc 7.5 (B)
    const finalHeading = slot.parkedPose.heading; // -pi/2 (A) hoặc pi/2 (B)

    // Điểm bắt đầu rẽ trên trục Z: cách tâm ô theo chiều Z đúng bằng bán kính R
    const cornerStartZ = targetZ + R;

    // Tọa độ tâm cung tròn rẽ R:
    // Cung tròn tiếp tuyến với làn x = laneX tại z = cornerStartZ (với heading = pi)
    // Và tiếp tuyến với đường tâm ô z = targetZ tại x = cornerEndX (với heading = finalHeading)
    const circleCenterX = isLeft ? (laneX - R) : (laneX + R);
    const circleCenterZ = cornerStartZ;
    const cornerEndX = circleCenterX;

    const rawPoints: { x: number; y: number; z: number; heading: number; curvature: number; speedLimit: number }[] = [];

    // --- ĐOẠN 1: CHẠY THẲNG QUA CỔNG BARIE (Từ startZ xuống cornerStartZ) ---
    const seg1Dist = startZ - cornerStartZ;
    const seg1Steps = Math.max(20, Math.floor(seg1Dist * 10));
    for (let i = 0; i <= seg1Steps; i++) {
      const u = i / seg1Steps;
      const z = startZ - seg1Dist * u;
      rawPoints.push({
        x: laneX,
        y: 0.26,
        z,
        heading: Math.PI, // Hướng thẳng -Z
        curvature: 0,
        speedLimit: PARKING_SPECS.APPROACH_SPEED
      });
    }

    // --- ĐOẠN 2: CUNG RẼ TRÒN FILLET BÁN KÍNH R (Góc quét từ 0 đến pi/2) ---
    // Phi quét từ 0 -> pi/2
    const arcLength = R * (Math.PI / 2);
    const arcSteps = Math.max(35, Math.floor(arcLength * 12));
    const targetCurvature = isLeft ? (-1 / R) : (1 / R); // Rẽ trái: curvature < 0; Rẽ phải: curvature > 0

    for (let i = 1; i <= arcSteps; i++) {
      const u = i / arcSteps;
      const phi = u * (Math.PI / 2);

      let x = 0;
      let z = 0;
      let heading = Math.PI;

      if (isLeft) {
        // Rẽ trái: x giảm từ laneX về laneX - R; z giảm từ cornerStartZ về targetZ
        x = circleCenterX + R * Math.cos(phi);
        z = circleCenterZ - R * Math.sin(phi);
        // Tiếp tuyến: dx/dphi = -R sin(phi), dz/dphi = -R cos(phi)
        heading = Math.atan2(-Math.sin(phi), -Math.cos(phi));
      } else {
        // Rẽ phải: x tăng từ laneX về laneX + R; z giảm từ cornerStartZ về targetZ
        x = circleCenterX - R * Math.cos(phi);
        z = circleCenterZ - R * Math.sin(phi);
        // Tiếp tuyến: dx/dphi = R sin(phi), dz/dphi = -R cos(phi)
        heading = Math.atan2(Math.sin(phi), -Math.cos(phi));
      }

      // Làm mượt độ cong (Curvature ramp-in & ramp-out) ở 10% đầu và cuối để vô-lăng đánh lái êm
      let ramp = 1.0;
      if (u < 0.12) ramp = u / 0.12;
      else if (u > 0.88) ramp = (1.0 - u) / 0.12;
      const curvature = targetCurvature * ramp;

      rawPoints.push({
        x,
        y: 0.26,
        z,
        heading,
        curvature,
        speedLimit: PARKING_SPECS.CORNER_SPEED
      });
    }

    // --- ĐOẠN 3: ĐOẠN THẲNG CĂN XE VÀO GIỮA Ô ĐỖ (Từ cornerEndX tới targetX) ---
    const seg3Dist = Math.abs(targetX - cornerEndX);
    const seg3Steps = Math.max(20, Math.floor(seg3Dist * 10));

    for (let i = 1; i <= seg3Steps; i++) {
      const u = i / seg3Steps;
      const x = cornerEndX + (targetX - cornerEndX) * u;
      rawPoints.push({
        x,
        y: 0.26,
        z: targetZ,
        heading: finalHeading, // Đã trả thẳng hoàn toàn vào ô!
        curvature: 0,          // Bánh trước trả thẳng
        speedLimit: PARKING_SPECS.DOCKING_SPEED
      });
    }

    // Xây dựng TrajectoryPoint có cumulativeDist và vận tốc hãm phanh êm về 0
    return this.buildTrajectoryFromRawPoints(rawPoints, 'FORWARD', true);
  }

  // ==========================================
  // QUỸ ĐẠO 3A: LÙI RA KHỎI Ô ĐỖ (REVERSE OUT)
  // Quỹ đạo gồm: Lùi thẳng trong ô -> Cung lùi Ackermann mượt mà
  // Heading thân xe liên tục, không bị đảo 180°, vận tốc hãm về 0 ở cuối
  // ==========================================
  public static generateReverseOutTrajectory(slotId: SlotId): Trajectory {
    const slot = PARKING_SLOTS[slotId];
    const isLeft = slot.center.x < 0; // A1, A2: true; B1, B2: false
    const parkedPose = slot.parkedPose;
    const targetZ = parkedPose.z;
    const startX = parkedPose.x;
    const startHeading = parkedPose.heading; // A: -pi/2, B: pi/2

    const rawPoints: { x: number; y: number; z: number; heading: number; curvature: number; speedLimit: number; gear?: 'FORWARD' | 'REVERSE' }[] = [];

    // --- ĐOẠN 1: LÙI THẲNG TRONG Ô ĐỖ RA LÀN TRUNG TÂM ---
    // Điểm kết thúc lùi thẳng (Xs):
    // Xe lùi tới Xs sao cho mũi xe (cách tâm 2.3m) đã vượt qua hoàn toàn vạch mở ô (X = +/- 4.7m)
    // Left: Xs = -2.4m -> Mũi xe tại -2.4 - 2.3 = -4.7m (vừa vặn ra hẳn ô đỗ)
    // Right: Xs = +2.4m -> Mũi xe tại +2.4 + 2.3 = +4.7m (vừa vặn ra hẳn ô đỗ)
    const Xs = isLeft ? -2.4 : 2.4;
    const straightDist = Math.abs(Xs - startX);
    const straightSteps = Math.max(25, Math.floor(straightDist * 10));

    for (let i = 0; i <= straightSteps; i++) {
      const u = i / straightSteps;
      const x = startX + (Xs - startX) * u;
      rawPoints.push({
        x,
        y: 0.26,
        z: targetZ,
        heading: startHeading, // Giữ nguyên heading lúc đỗ, KHÔNG quay đầu 180 độ
        curvature: 0,          // Bánh trước thẳng
        speedLimit: 1.2,
        gear: 'REVERSE'
      });
    }

    // --- ĐOẠN 2: CUNG RẼ LÙI ACKERMANN (Góc quay từ +/- pi/2 về 0 (+Z)) ---
    // Đuôi xe cong về phía -Z (vào lòng bãi), mũi xe xoay hướng dần về +Z (hướng cổng ra)
    // Left (A1, A2):
    // Bán kính R = 4.2m. Tâm quay: Xc = Xs = -2.4m, Zc = targetZ - R = targetZ - 4.2m
    // Điểm kết thúc cung rẽ: X = Xc + R = 1.8m (trùng đúng tâm làn ra EXIT_LANE_X = 1.8m!)
    // Right (B1, B2):
    // Bán kính R = 4.0m. Tâm quay: Xc = Xs = 2.4m, Zc = targetZ - R = targetZ - 4.0m
    // Điểm kết thúc cung rẽ: X = Xc - R = -1.6m (nằm an toàn trong lòng đường giữa)
    const R = isLeft ? 4.2 : 4.0;
    const circleCenterX = Xs;
    const circleCenterZ = targetZ - R;

    const arcLength = R * (Math.PI / 2);
    const arcSteps = Math.max(35, Math.floor(arcLength * 12));

    for (let i = 1; i <= arcSteps; i++) {
      const u = i / arcSteps;
      const phi = u * (Math.PI / 2);

      let x = 0;
      let z = 0;
      let motionDx = 0;
      let motionDz = 0;

      if (isLeft) {
        // Vị trí trên cung tròn
        x = circleCenterX + R * Math.sin(phi);
        z = circleCenterZ + R * Math.cos(phi);
        // Đạo hàm theo phi (hướng chuyển động của xe khi lùi)
        motionDx = R * Math.cos(phi);
        motionDz = -R * Math.sin(phi);
      } else {
        x = circleCenterX - R * Math.sin(phi);
        z = circleCenterZ + R * Math.cos(phi);
        motionDx = -R * Math.cos(phi);
        motionDz = -R * Math.sin(phi);
      }

      // Tiếp tuyến chuyển động của xe:
      const motionTangent = Math.atan2(motionDx, motionDz);
      // Khi lùi (REVERSE), vector vận tốc ngược hướng mũi xe -> heading = normalizeAngle(motionTangent + pi)
      const heading = this.normalizeAngle(motionTangent + Math.PI);

      // Độ cong và góc đánh lái Ackermann:
      // Left: heading tăng từ -pi/2 lên 0 -> dheading/ds = 1/R -> steer = -atan(L / R)
      // Right: heading giảm từ +pi/2 về 0 -> dheading/ds = -1/R -> steer = +atan(L / R)
      let ramp = 1.0;
      if (u < 0.12) ramp = u / 0.12;
      else if (u > 0.88) ramp = (1.0 - u) / 0.12;
      const targetCurvature = isLeft ? (-1 / R) : (1 / R);
      const curvature = targetCurvature * ramp;

      rawPoints.push({
        x,
        y: 0.26,
        z,
        heading,
        curvature,
        speedLimit: 1.2,
        gear: 'REVERSE'
      });
    }

    return this.buildTrajectoryFromRawPoints(rawPoints, 'REVERSE', true);
  }

  // ==========================================
  // QUỸ ĐẠO 3B: TIẾN RA CỔNG KIỂM SOÁT (DRIVE TO EXIT GATE)
  // Xe chuyển số tiến, căn thẳng vào làn ra X = 1.8m, dừng trước vạch STOP tại Z = 10.2m
  // ==========================================
  public static generateDriveToExitTrajectory(startPose: { x: number; y?: number; z: number; heading?: number }): Trajectory {
    const rawPoints: { x: number; y: number; z: number; heading: number; curvature: number; speedLimit: number; gear?: 'FORWARD' | 'REVERSE' }[] = [];

    const startX = startPose.x;
    const startZ = startPose.z;
    const exitLaneX = PARKING_SPECS.EXIT_LANE_X; // 1.8
    const exitStopZ = PARKING_SPECS.EXIT_STOP_Z; // 10.2

    const totalZDist = exitStopZ - startZ;
    const isAlreadyInExitLane = Math.abs(startX - exitLaneX) < 0.25;

    if (isAlreadyInExitLane) {
      // Trường hợp xe từ A1, A2: Điểm kết thúc lùi đã nằm ngay làn ra X = 1.8m, heading = 0
      // Chạy thẳng 100% tới vạch dừng STOP
      const steps = Math.max(30, Math.floor(totalZDist * 10));
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const z = startZ + totalZDist * u;
        rawPoints.push({
          x: exitLaneX,
          y: 0.26,
          z,
          heading: 0, // Thẳng hướng +Z ra cổng
          curvature: 0,
          speedLimit: PARKING_SPECS.APPROACH_SPEED,
          gear: 'FORWARD'
        });
      }
    } else {
      // Trường hợp xe từ B1, B2: Điểm kết thúc lùi tại X = -1.6m, heading = 0
      // Chuyển làn mượt mà bằng đường cong đa thức bậc 5 (Quintic smoothstep C2 continuous)
      // Đoạn chuyển làn dài transLength, đoạn thẳng trước vạch STOP dài ít nhất 2.5m
      const transLength = Math.min(8.0, Math.max(4.0, totalZDist - 2.5));
      const transSteps = Math.max(35, Math.floor(transLength * 12));

      // 1. Giai đoạn chuyển làn S-curve
      for (let i = 0; i <= transSteps; i++) {
        const u = i / transSteps; // 0 -> 1
        // Quintic smoothstep: S(u) = 10u^3 - 15u^4 + 6u^5
        const su = 10 * Math.pow(u, 3) - 15 * Math.pow(u, 4) + 6 * Math.pow(u, 5);
        // Đạo hàm cấp 1: dS/du = 30u^2 - 60u^3 + 30u^4
        const dsu = 30 * Math.pow(u, 2) - 60 * Math.pow(u, 3) + 30 * Math.pow(u, 4);
        // Đạo hàm cấp 2: d2S/du2 = 60u - 180u^2 + 120u^3
        const d2su = 60 * u - 180 * Math.pow(u, 2) + 120 * Math.pow(u, 3);

        const z = startZ + transLength * u;
        const x = startX + (exitLaneX - startX) * su;

        // dx/dz = (exitLaneX - startX) * (dsu / transLength)
        const dxdz = (exitLaneX - startX) * (dsu / transLength);
        // d2x/dz2 = (exitLaneX - startX) * (d2su / (transLength * transLength))
        const d2xdz2 = (exitLaneX - startX) * (d2su / (transLength * transLength));

        const heading = Math.atan2(dxdz, 1.0);
        const curvature = d2xdz2 / Math.pow(1 + dxdz * dxdz, 1.5);

        rawPoints.push({
          x,
          y: 0.26,
          z,
          heading,
          curvature,
          speedLimit: PARKING_SPECS.CORNER_SPEED,
          gear: 'FORWARD'
        });
      }

      // 2. Giai đoạn chạy thẳng căn vào vạch STOP (từ startZ + transLength đến exitStopZ)
      const straightStartZ = startZ + transLength;
      const remainingZ = exitStopZ - straightStartZ;
      const straightSteps = Math.max(15, Math.floor(remainingZ * 10));

      for (let i = 1; i <= straightSteps; i++) {
        const u = i / straightSteps;
        const z = straightStartZ + remainingZ * u;
        rawPoints.push({
          x: exitLaneX,
          y: 0.26,
          z,
          heading: 0, // Thẳng tắp 0 độ
          curvature: 0,
          speedLimit: PARKING_SPECS.APPROACH_SPEED,
          gear: 'FORWARD'
        });
      }
    }

    return this.buildTrajectoryFromRawPoints(rawPoints, 'FORWARD', true);
  }

  public static generateExitTrajectory(slotId: SlotId): Trajectory {
    return this.generateReverseOutTrajectory(slotId);
  }

  // ==========================================
  // QUỸ ĐẠO 4: RỜI BÃI XE RA ĐƯỜNG ĐÔ THỊ
  // ==========================================
  public static generateDepartureTrajectory(): Trajectory {
    const points: TrajectoryPoint[] = [];
    const startZ = PARKING_SPECS.EXIT_STOP_Z;
    const endZ = 32.0;
    const totalDist = Math.abs(endZ - startZ);
    const steps = 60;

    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const z = startZ + (endZ - startZ) * u;
      const distFromStart = totalDist * u;

      points.push({
        x: PARKING_SPECS.EXIT_LANE_X,
        y: 0.26,
        z,
        heading: 0, // Hướng thẳng ra đường lớn (+Z)
        curvature: 0,
        steerAngle: 0,
        speedLimit: PARKING_SPECS.MAX_SPEED,
        gear: 'FORWARD',
        cumulativeDist: distFromStart
      });
    }

    return new Trajectory(points);
  }

  /**
   * Tính toán cumulative arc length và giới hạn tốc độ giảm dần theo khoảng cách còn lại
   */
  private static buildTrajectoryFromRawPoints(
    raw: { x: number; y: number; z: number; heading: number; curvature: number; speedLimit: number; gear?: 'FORWARD' | 'REVERSE' }[],
    defaultGear: 'FORWARD' | 'REVERSE' = 'FORWARD',
    applyComfortStop: boolean = true
  ): Trajectory {
    const points: TrajectoryPoint[] = [];
    let cumDist = 0;

    for (let i = 0; i < raw.length; i++) {
      if (i > 0) {
        const dx = raw[i].x - raw[i - 1].x;
        const dz = raw[i].z - raw[i - 1].z;
        cumDist += Math.hypot(dx, dz);
      }

      const steerAngle = this.computeAckermannSteer(raw[i].curvature);

      points.push({
        x: raw[i].x,
        y: raw[i].y,
        z: raw[i].z,
        heading: raw[i].heading,
        curvature: raw[i].curvature,
        steerAngle,
        speedLimit: raw[i].speedLimit,
        gear: raw[i].gear || defaultGear,
        cumulativeDist: cumDist
      });
    }

    // Áp dụng giới hạn phanh êm ái về 0 khi gần đến đích
    if (applyComfortStop && points.length > 0) {
      const totalLen = points[points.length - 1].cumulativeDist;
      for (let i = 0; i < points.length; i++) {
        const remDist = totalLen - points[i].cumulativeDist;
        const stopSpeed = Math.sqrt(2 * PARKING_SPECS.COMFORT_STOP_DECEL * Math.max(0, remDist));
        points[i].speedLimit = Math.min(points[i].speedLimit, stopSpeed);
      }
      points[points.length - 1].speedLimit = 0;
    }

    return new Trajectory(points);
  }

  /**
   * Kiểm tra xem toàn bộ thân xe đã vượt qua vùng an toàn của Barie chưa
   */
  public static hasClearedBarrier(carZ: number, direction: 'ENTRY' | 'EXIT'): boolean {
    const halfLen = PARKING_SPECS.CAR_LENGTH / 2; // 2.3m
    if (direction === 'ENTRY') {
      // Xe vào chạy theo -Z: Đuôi xe tại carZ + 2.3. Vượt qua khi carZ + 2.3 < GATE_Z - 0.5
      return (carZ + halfLen) < (PARKING_SPECS.GATE_Z - 0.6);
    } else {
      // Xe ra chạy theo +Z: Đuôi xe tại carZ - 2.3. Vượt qua khi carZ - 2.3 > GATE_Z + 0.5
      return (carZ - halfLen) > (PARKING_SPECS.GATE_Z + 0.6);
    }
  }

  /**
   * Kiểm tra Footprint hình chữ nhật của xe có nằm trọn trong ô đỗ với khoảng hở an toàn không
   */
  public static checkFootprintInSlot(
    carPos: { x: number; z: number },
    heading: number,
    slotId: SlotId
  ): { isInside: boolean; posError: number; headingErrorDeg: number; clearances: { front: number; back: number; left: number; right: number } } {
    const slot = PARKING_SLOTS[slotId];
    const targetPose = slot.parkedPose;

    const posError = Math.hypot(carPos.x - targetPose.x, carPos.z - targetPose.z);
    const headingErrorDeg = Math.abs(this.normalizeAngle(heading - targetPose.heading) * (180 / Math.PI));

    // Kích thước ô đỗ
    const halfSlotLen = slot.length / 2; // 2.8m (theo X)
    const halfSlotWid = slot.width / 2;  // 1.6m (theo Z)
    const slotMinX = slot.center.x - halfSlotLen;
    const slotMaxX = slot.center.x + halfSlotLen;
    const slotMinZ = slot.center.z - halfSlotWid;
    const slotMaxZ = slot.center.z + halfSlotWid;

    // 4 góc của footprint xe (Local: X = +/- width/2, Z = +/- length/2)
    const halfCarLen = PARKING_SPECS.CAR_LENGTH / 2; // 2.3m
    const halfCarWid = PARKING_SPECS.CAR_WIDTH / 2;  // 1.05m

    const cosH = Math.cos(heading);
    const sinH = Math.sin(heading);

    const localCorners = [
      { lx: -halfCarWid, lz:  halfCarLen }, // Mũi trái
      { lx:  halfCarWid, lz:  halfCarLen }, // Mũi phải
      { lx: -halfCarWid, lz: -halfCarLen }, // Đuôi trái
      { lx:  halfCarWid, lz: -halfCarLen }  // Đuôi phải
    ];

    let isInside = true;
    for (const c of localCorners) {
      // Biến đổi sang tọa độ thế giới (với local +Z là mũi xe)
      const wx = carPos.x + c.lx * cosH + c.lz * sinH;
      const wz = carPos.z - c.lx * sinH + c.lz * cosH;

      if (wx < slotMinX || wx > slotMaxX || wz < slotMinZ || wz > slotMaxZ) {
        isInside = false;
        break;
      }
    }

    // Khoảng hở biên
    const isSlotLeft = slot.center.x < 0;
    const clearances = {
      front: isSlotLeft ? (carPos.x - halfCarLen - slotMinX) : (slotMaxX - (carPos.x + halfCarLen)),
      back: isSlotLeft ? (slotMaxX - (carPos.x + halfCarLen)) : ((carPos.x - halfCarLen) - slotMinX),
      left: carPos.z + halfCarWid - slotMinZ,
      right: slotMaxZ - (carPos.z - halfCarWid)
    };

    return {
      isInside: isInside && (posError <= 0.1) && (headingErrorDeg <= 2.0),
      posError,
      headingErrorDeg,
      clearances
    };
  }

  /**
   * Kiểm tra xem toàn bộ 4 góc footprint của xe đã rời khỏi ranh giới ô đỗ chưa
   * Chỉ giải phóng trạng thái ô đỗ thành VACANT khi hàm này trả về true
   */
  public static isFootprintCompletelyCleared(
    carPos: { x: number; z: number },
    heading: number,
    slotId: SlotId
  ): boolean {
    const slot = PARKING_SLOTS[slotId];
    const isLeft = slot.center.x < 0;

    const halfCarLen = PARKING_SPECS.CAR_LENGTH / 2; // 2.3m
    const halfCarWid = PARKING_SPECS.CAR_WIDTH / 2;  // 1.05m

    const cosH = Math.cos(heading);
    const sinH = Math.sin(heading);

    const localCorners = [
      { lx: -halfCarWid, lz:  halfCarLen }, // Mũi trái
      { lx:  halfCarWid, lz:  halfCarLen }, // Mũi phải
      { lx: -halfCarWid, lz: -halfCarLen }, // Đuôi trái
      { lx:  halfCarWid, lz: -halfCarLen }  // Đuôi phải
    ];

    const slotOpeningX = isLeft ? -4.7 : 4.7;

    for (const c of localCorners) {
      // Biến đổi sang tọa độ thế giới (với local +Z là mũi xe)
      const wx = carPos.x + c.lx * cosH + c.lz * sinH;
      if (isLeft) {
        // Ô bên trái: Toàn bộ 4 góc phải có wx > -4.7 + 0.15m để chắc chắn ra khỏi ô
        if (wx <= slotOpeningX + 0.15) return false;
      } else {
        // Ô bên phải: Toàn bộ 4 góc phải có wx < +4.7 - 0.15m để chắc chắn ra khỏi ô
        if (wx >= slotOpeningX - 0.15) return false;
      }
    }

    return true;
  }
}
