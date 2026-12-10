import * as THREE from 'three';
import { SlotId } from './state';
import { PARKING_SPECS, PARKING_SLOTS } from './parkingConfig';

export interface TrajectoryPoint {
  x: number;
  y: number;
  z: number;
  heading: number;        // Radian: 0 = +Z (ra cổng), pi = -Z (vào hầm), +pi/2 = +X (vào B), -pi/2 = -X (vào A)
  curvature: number;      // Độ cong có dấu (1/m)
  steerAngle: number;     // Góc đánh lái bánh trước theo Ackermann
  speedLimit: number;     // Giới hạn vận tốc an toàn (m/s)
  gear: 'FORWARD' | 'REVERSE';
  cumulativeDist: number; // Quãng đường tích lũy (m)
}

export class Trajectory {
  public readonly points: TrajectoryPoint[];
  public readonly totalLength: number;

  constructor(points: TrajectoryPoint[]) {
    this.points = points;
    this.totalLength = points.length > 0 ? points[points.length - 1].cumulativeDist : 0;
  }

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

type RawPoint = {
  x: number;
  y: number;
  z: number;
  heading: number;
  curvature: number;
  speedLimit: number;
  gear?: 'FORWARD' | 'REVERSE';
};

export class KinematicsEngine {
  public static normalizeAngle(diff: number): number {
    while (diff > Math.PI) diff -= 2 * Math.PI;
    while (diff < -Math.PI) diff += 2 * Math.PI;
    return diff;
  }

  public static lerpAngle(current: number, target: number, t: number): number {
    const diff = this.normalizeAngle(target - current);
    return current + diff * Math.min(1, Math.max(0, t));
  }

  public static computeAckermannSteer(curvature: number): number {
    const rawSteer = Math.atan(PARKING_SPECS.WHEELBASE * curvature);
    return THREE.MathUtils.clamp(rawSteer, -PARKING_SPECS.MAX_STEER_ANGLE, PARKING_SPECS.MAX_STEER_ANGLE);
  }

  private static appendQuinticLaneShift(
    rawPoints: RawPoint[],
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    steps: number,
    speedLimit: number,
    includeFirst: boolean
  ) {
    const dz = z1 - z0;
    const startIdx = includeFirst ? 0 : 1;
    for (let i = startIdx; i <= steps; i++) {
      const u = i / steps;
      const su = 10 * Math.pow(u, 3) - 15 * Math.pow(u, 4) + 6 * Math.pow(u, 5);
      const dsu = 30 * Math.pow(u, 2) - 60 * Math.pow(u, 3) + 30 * Math.pow(u, 4);
      const d2su = 60 * u - 180 * Math.pow(u, 2) + 120 * Math.pow(u, 3);

      const x = x0 + (x1 - x0) * su;
      const z = z0 + dz * u;
      const dxdu = (x1 - x0) * dsu;
      const dzdu = dz;
      const d2xdu2 = (x1 - x0) * d2su;

      const heading = Math.atan2(dxdu, dzdu);
      // Độ cong có dấu theo chiều tiến dọc trục Z (dz > 0: tiến +Z; dz < 0: tiến -Z)
      const denom = Math.pow(dxdu * dxdu + dzdu * dzdu, 1.5);
      const curvature = denom > 1e-6 ? ((d2xdu2 * dzdu) / denom) * Math.sign(dzdu) : 0;

      rawPoints.push({
        x,
        y: 0.26,
        z,
        heading,
        curvature,
        speedLimit,
        gear: 'FORWARD'
      });
    }
  }

  // ==========================================
  // QUỸ ĐẠO 1: TIẾP CẬN CỔNG VÀO (LÀN PHẢI X = +3.25) TỚI VẠCH STOP
  // ==========================================
  public static generateApproachTrajectory(): Trajectory {
    const points: TrajectoryPoint[] = [];
    const startZ = 22.5;
    const endZ = PARKING_SPECS.ENTRY_STOP_Z;
    const totalDist = Math.abs(startZ - endZ);
    const steps = 65;

    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const z = startZ + (endZ - startZ) * u;
      const distFromStart = totalDist * u;
      const distRemaining = totalDist - distFromStart;

      let speed = PARKING_SPECS.APPROACH_SPEED;
      if (distRemaining < 4.2) {
        const stoppingSpeed = Math.sqrt(2 * PARKING_SPECS.COMFORT_STOP_DECEL * Math.max(0, distRemaining));
        speed = Math.min(speed, Math.max(0.4, stoppingSpeed));
      }

      points.push({
        x: PARKING_SPECS.ENTRY_LANE_X,
        y: 0.26,
        z,
        heading: Math.PI,
        curvature: 0,
        steerAngle: 0,
        speedLimit: i === steps ? 0 : speed,
        gear: 'FORWARD',
        cumulativeDist: distFromStart
      });
    }

    return new Trajectory(points);
  }

  // ==========================================
  // QUỸ ĐẠO 2: VÀO 4 Ô ĐỖ TRONG HẦM 18 × 22 m (TỪ LÀN VÀO PHẢI X = +3.25)
  // Tránh hoàn toàn đảo Cabin giữa (X ∈ [-1.5, +1.5], Z ∈ [7.2, 11.2]) & tường ±9m
  // ==========================================
  public static generateEntryTrajectory(slotId: SlotId): Trajectory {
    const slot = PARKING_SLOTS[slotId];
    const startZ = PARKING_SPECS.ENTRY_STOP_Z;
    const laneX = PARKING_SPECS.ENTRY_LANE_X;
    const targetX = slot.parkedPose.x;
    const targetZ = slot.parkedPose.z;
    const finalHeading = slot.parkedPose.heading;

    const rawPoints: RawPoint[] = [];

    if (slotId === 'A2') {
      // A2 (-5.75, -0.5): Đi thẳng qua barie vào tới Z = +3.7 -> Rẽ trái cung R = 4.2 -> Căn thẳng vào A2
      const R = 4.2;
      const zTurn = targetZ + R; // 3.7
      const seg1Steps = 60;
      for (let i = 0; i <= seg1Steps; i++) {
        const u = i / seg1Steps;
        rawPoints.push({
          x: laneX,
          y: 0.26,
          z: startZ + (zTurn - startZ) * u,
          heading: Math.PI,
          curvature: 0,
          speedLimit: PARKING_SPECS.APPROACH_SPEED
        });
      }
      const cx = laneX - R;
      const cz = zTurn;
      const arcSteps = 50;
      for (let i = 1; i <= arcSteps; i++) {
        const u = i / arcSteps;
        const phi = u * (Math.PI / 2);
        const ramp = u < 0.12 ? u / 0.12 : (u > 0.88 ? (1 - u) / 0.12 : 1);
        rawPoints.push({
          x: cx + R * Math.cos(phi),
          y: 0.26,
          z: cz - R * Math.sin(phi),
          heading: Math.atan2(-Math.sin(phi), -Math.cos(phi)),
          curvature: (-1 / R) * ramp,
          speedLimit: PARKING_SPECS.CORNER_SPEED
        });
      }
      const dockSteps = 40;
      for (let i = 1; i <= dockSteps; i++) {
        const u = i / dockSteps;
        rawPoints.push({
          x: cx + (targetX - cx) * u,
          y: 0.26,
          z: targetZ,
          heading: finalHeading,
          curvature: 0,
          speedLimit: PARKING_SPECS.DOCKING_SPEED
        });
      }
    } else if (slotId === 'A1') {
      // A1 (-5.75, -7.5): Qua barie -> Nhập làn trung tâm X = +0.5 -> Rẽ trái R = 4.2 -> Căn thẳng vào A1
      const R = 4.2;
      const zMergeStart = 5.8;
      const zTurn = targetZ + R; // -3.3
      const midX = 0.5;
      for (let i = 0; i <= 40; i++) {
        const u = i / 40;
        rawPoints.push({
          x: laneX,
          y: 0.26,
          z: startZ + (zMergeStart - startZ) * u,
          heading: Math.PI,
          curvature: 0,
          speedLimit: PARKING_SPECS.APPROACH_SPEED
        });
      }
      this.appendQuinticLaneShift(rawPoints, laneX, zMergeStart, midX, zTurn, 70, PARKING_SPECS.APPROACH_SPEED, false);
      const cx = midX - R;
      const cz = zTurn;
      const arcSteps = 50;
      for (let i = 1; i <= arcSteps; i++) {
        const u = i / arcSteps;
        const phi = u * (Math.PI / 2);
        const ramp = u < 0.12 ? u / 0.12 : (u > 0.88 ? (1 - u) / 0.12 : 1);
        rawPoints.push({
          x: cx + R * Math.cos(phi),
          y: 0.26,
          z: cz - R * Math.sin(phi),
          heading: Math.atan2(-Math.sin(phi), -Math.cos(phi)),
          curvature: (-1 / R) * ramp,
          speedLimit: PARKING_SPECS.CORNER_SPEED
        });
      }
      for (let i = 1; i <= 25; i++) {
        const u = i / 25;
        rawPoints.push({
          x: cx + (targetX - cx) * u,
          y: 0.26,
          z: targetZ,
          heading: finalHeading,
          curvature: 0,
          speedLimit: PARKING_SPECS.DOCKING_SPEED
        });
      }
    } else if (slotId === 'B1') {
      // B1 (+5.75, -7.5): Qua barie -> Nhập làn trung tâm X = +0.2 -> Rẽ phải R = 4.0 -> Căn thẳng vào B1
      const R = 4.0;
      const zMergeStart = 5.8;
      const zTurn = targetZ + R; // -3.5
      const midX = 0.2;
      for (let i = 0; i <= 40; i++) {
        const u = i / 40;
        rawPoints.push({
          x: laneX,
          y: 0.26,
          z: startZ + (zMergeStart - startZ) * u,
          heading: Math.PI,
          curvature: 0,
          speedLimit: PARKING_SPECS.APPROACH_SPEED
        });
      }
      this.appendQuinticLaneShift(rawPoints, laneX, zMergeStart, midX, zTurn, 75, PARKING_SPECS.APPROACH_SPEED, false);
      const cx = midX + R;
      const cz = zTurn;
      const arcSteps = 50;
      for (let i = 1; i <= arcSteps; i++) {
        const u = i / arcSteps;
        const phi = u * (Math.PI / 2);
        const ramp = u < 0.12 ? u / 0.12 : (u > 0.88 ? (1 - u) / 0.12 : 1);
        rawPoints.push({
          x: cx - R * Math.cos(phi),
          y: 0.26,
          z: cz - R * Math.sin(phi),
          heading: Math.atan2(Math.sin(phi), -Math.cos(phi)),
          curvature: (1 / R) * ramp,
          speedLimit: PARKING_SPECS.CORNER_SPEED
        });
      }
      for (let i = 1; i <= 25; i++) {
        const u = i / 25;
        rawPoints.push({
          x: cx + (targetX - cx) * u,
          y: 0.26,
          z: targetZ,
          heading: finalHeading,
          curvature: 0,
          speedLimit: PARKING_SPECS.DOCKING_SPEED
        });
      }
    } else {
      // B2 (+5.75, -0.5): Cung kép mở rộng sang trái 36° rồi vào phải 126° (R = 3.6m, tránh Cabin >= 0.52m)
      const R1 = 3.6;
      const R2 = 3.6;
      const alpha = (36 * Math.PI) / 180;
      const z0 = targetZ + R2 + (R1 + R2) * Math.sin(alpha);
      const cx1 = laneX - R1;
      const cz1 = z0;
      const x1 = laneX - R1 * (1 - Math.cos(alpha));
      const z1 = z0 - R1 * Math.sin(alpha);
      const cx2 = x1 + R2 * Math.cos(alpha);
      const cz2 = z1 - R2 * Math.sin(alpha);

      for (let i = 0; i <= 40; i++) {
        const u = i / 40;
        rawPoints.push({
          x: laneX,
          y: 0.26,
          z: startZ + (z0 - startZ) * u,
          heading: Math.PI,
          curvature: 0,
          speedLimit: PARKING_SPECS.APPROACH_SPEED
        });
      }
      const arc1Steps = 35;
      for (let i = 1; i <= arc1Steps; i++) {
        const u = i / arc1Steps;
        const ph = alpha * u;
        const ramp = u < 0.12 ? u / 0.12 : (u > 0.88 ? (1 - u) / 0.12 : 1);
        rawPoints.push({
          x: cx1 + R1 * Math.cos(ph),
          y: 0.26,
          z: cz1 - R1 * Math.sin(ph),
          heading: Math.atan2(-Math.sin(ph), -Math.cos(ph)),
          curvature: (-1 / R1) * ramp,
          speedLimit: PARKING_SPECS.CORNER_SPEED
        });
      }
      const arc2Steps = 75;
      for (let i = 1; i <= arc2Steps; i++) {
        const u = i / arc2Steps;
        const psi = (Math.PI / 2 + alpha) * u;
        const ramp = u < 0.1 ? u / 0.1 : (u > 0.9 ? (1 - u) / 0.1 : 1);
        rawPoints.push({
          x: cx2 - R2 * Math.cos(alpha - psi),
          y: 0.26,
          z: cz2 + R2 * Math.sin(alpha - psi),
          heading: Math.atan2(-Math.sin(alpha - psi), -Math.cos(alpha - psi)),
          curvature: (1 / R2) * ramp,
          speedLimit: PARKING_SPECS.CORNER_SPEED
        });
      }
      for (let i = 1; i <= 20; i++) {
        const u = i / 20;
        rawPoints.push({
          x: cx2 + (targetX - cx2) * u,
          y: 0.26,
          z: targetZ,
          heading: finalHeading,
          curvature: 0,
          speedLimit: PARKING_SPECS.DOCKING_SPEED
        });
      }
    }

    return this.buildTrajectoryFromRawPoints(rawPoints, 'FORWARD', true);
  }

  // ==========================================
  // QUỸ ĐẠO 3A: LÙI RA KHỎI Ô ĐỖ (REVERSE OUT ACKERMANN)
  // A1/B1 gần tường sau Z=-11m: lùi cua 30° giữ khoảng hở >= 0.9m với tường sau (hố ga)
  // A2/B2: lùi cua 90° thẳng hướng +Z ra giữa lối chính [-3, +3]
  // ==========================================
  public static generateReverseOutTrajectory(slotId: SlotId): Trajectory {
    const slot = PARKING_SLOTS[slotId];
    const isLeft = slot.center.x < 0;
    const startX = slot.parkedPose.x;
    const targetZ = slot.parkedPose.z;
    const startHeading = slot.parkedPose.heading;

    const rawPoints: RawPoint[] = [];

    let Xs: number;
    let Rrev = 3.8;
    let alpha: number;

    if (slotId === 'A1') {
      Xs = -2.2;
      alpha = (30 * Math.PI) / 180;
    } else if (slotId === 'B1') {
      Xs = 2.2;
      alpha = (30 * Math.PI) / 180;
    } else if (slotId === 'A2') {
      Xs = -2.5;
      alpha = Math.PI / 2;
    } else {
      // B2: lùi thẳng tới X=+1.85, cua 90° R=3.8 -> dừng tại X=-1.95 (nằm gọn trong lối chính [-3, +3], không chạm A1/A2)
      Xs = 1.85;
      alpha = Math.PI / 2;
    }

    const straightSteps = 45;
    for (let i = 0; i <= straightSteps; i++) {
      const u = i / straightSteps;
      rawPoints.push({
        x: startX + (Xs - startX) * u,
        y: 0.26,
        z: targetZ,
        heading: startHeading,
        curvature: 0,
        speedLimit: 1.2,
        gear: 'REVERSE'
      });
    }

    const cx = Xs;
    const cz = targetZ - Rrev;
    const arcSteps = Math.max(32, Math.round(alpha * 50));

    for (let i = 1; i <= arcSteps; i++) {
      const u = i / arcSteps;
      const phi = alpha * u;
      const x = isLeft ? cx + Rrev * Math.sin(phi) : cx - Rrev * Math.sin(phi);
      const z = cz + Rrev * Math.cos(phi);
      const motionDx = isLeft ? Rrev * Math.cos(phi) : -Rrev * Math.cos(phi);
      const motionDz = -Rrev * Math.sin(phi);
      const motionTangent = Math.atan2(motionDx, motionDz);
      const heading = this.normalizeAngle(motionTangent + Math.PI);

      const ramp = u < 0.12 ? u / 0.12 : (u > 0.88 ? (1 - u) / 0.12 : 1);
      const targetCurvature = isLeft ? -1 / Rrev : 1 / Rrev;

      rawPoints.push({
        x,
        y: 0.26,
        z,
        heading,
        curvature: targetCurvature * ramp,
        speedLimit: 1.2,
        gear: 'REVERSE'
      });
    }

    return this.buildTrajectoryFromRawPoints(rawPoints, 'REVERSE', true);
  }

  // ==========================================
  // QUỸ ĐẠO 3B: TIẾN TỚI CỔNG RA (LÀN TRÁI X = -3.25, DỪNG Z = +6.2)
  // ==========================================
  public static generateDriveToExitTrajectory(startPose: { x: number; y?: number; z: number; heading?: number }): Trajectory {
    const rawPoints: RawPoint[] = [];
    const exitLaneX = PARKING_SPECS.EXIT_LANE_X;
    const exitStopZ = PARKING_SPECS.EXIT_STOP_Z;

    let curX = startPose.x;
    let curZ = startPose.z;
    const startH = this.normalizeAngle(startPose.heading ?? 0);

    rawPoints.push({
      x: curX,
      y: 0.26,
      z: curZ,
      heading: startH,
      curvature: 0,
      speedLimit: PARKING_SPECS.CORNER_SPEED,
      gear: 'FORWARD'
    });

    // Nếu xe vừa lùi góc 30° từ A1/B1 (heading ≈ ±60°), tiến cua nốt về heading = 0 (+Z)
    if (Math.abs(startH) > 0.02) {
      const Rfwd = 3.8;
      const dirSign = startH < 0 ? 1 : -1;
      const fcx = curX + dirSign * Rfwd * Math.cos(startH);
      const fcz = curZ - dirSign * Rfwd * Math.sin(startH);
      const arcSteps = 50;
      for (let i = 1; i <= arcSteps; i++) {
        const u = i / arcSteps;
        const h = startH + (0 - startH) * u;
        const x = fcx - dirSign * Rfwd * Math.cos(h);
        const z = fcz + dirSign * Rfwd * Math.sin(h);
        const ramp = u < 0.1 ? u / 0.1 : (u > 0.9 ? (1 - u) / 0.1 : 1);
        rawPoints.push({
          x,
          y: 0.26,
          z,
          heading: h,
          curvature: (dirSign / Rfwd) * ramp,
          speedLimit: PARKING_SPECS.CORNER_SPEED,
          gear: 'FORWARD'
        });
      }
      const lastArc = rawPoints[rawPoints.length - 1];
      curX = lastArc.x;
      curZ = lastArc.z;
    }

    const totalZDist = Math.max(0.5, exitStopZ - curZ);
    const isAlreadyInExitLane = Math.abs(curX - exitLaneX) < 0.15;

    if (isAlreadyInExitLane) {
      const steps = Math.max(30, Math.floor(totalZDist * 10));
      for (let i = 1; i <= steps; i++) {
        const u = i / steps;
        rawPoints.push({
          x: exitLaneX,
          y: 0.26,
          z: curZ + totalZDist * u,
          heading: 0,
          curvature: 0,
          speedLimit: PARKING_SPECS.APPROACH_SPEED,
          gear: 'FORWARD'
        });
      }
    } else {
      const transLength = Math.max(3.5, totalZDist - 1.4);
      const transSteps = Math.max(55, Math.floor(transLength * 10));
      this.appendQuinticLaneShift(rawPoints, curX, curZ, exitLaneX, curZ + transLength, transSteps, PARKING_SPECS.CORNER_SPEED, false);

      const straightStartZ = curZ + transLength;
      const remainingZ = exitStopZ - straightStartZ;
      const straightSteps = Math.max(15, Math.floor(remainingZ * 10));
      for (let i = 1; i <= straightSteps; i++) {
        const u = i / straightSteps;
        rawPoints.push({
          x: exitLaneX,
          y: 0.26,
          z: straightStartZ + remainingZ * u,
          heading: 0,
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
  // QUỸ ĐẠO 4: RỜI HẦM RA ĐƯỜNG LỚN (LÀN TRÁI X = -3.25)
  // ==========================================
  public static generateDepartureTrajectory(): Trajectory {
    const points: TrajectoryPoint[] = [];
    const startZ = PARKING_SPECS.EXIT_STOP_Z;
    const endZ = 24.0;
    const totalDist = Math.abs(endZ - startZ);
    const steps = 60;

    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const z = startZ + (endZ - startZ) * u;
      points.push({
        x: PARKING_SPECS.EXIT_LANE_X,
        y: 0.26,
        z,
        heading: 0,
        curvature: 0,
        steerAngle: 0,
        speedLimit: PARKING_SPECS.MAX_SPEED,
        gear: 'FORWARD',
        cumulativeDist: totalDist * u
      });
    }

    return new Trajectory(points);
  }

  private static buildTrajectoryFromRawPoints(
    raw: RawPoint[],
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

  public static hasClearedBarrier(carZ: number, direction: 'ENTRY' | 'EXIT'): boolean {
    const halfLen = PARKING_SPECS.CAR_LENGTH / 2;
    if (direction === 'ENTRY') {
      return carZ + halfLen < PARKING_SPECS.GATE_Z - 0.5;
    } else {
      return carZ - halfLen > PARKING_SPECS.GATE_Z + 0.5;
    }
  }

  public static checkFootprintInSlot(
    carPos: { x: number; z: number },
    heading: number,
    slotId: SlotId
  ): { isInside: boolean; posError: number; headingErrorDeg: number; clearances: { front: number; back: number; left: number; right: number } } {
    const slot = PARKING_SLOTS[slotId];
    const targetPose = slot.parkedPose;

    const posError = Math.hypot(carPos.x - targetPose.x, carPos.z - targetPose.z);
    const headingErrorDeg = Math.abs(this.normalizeAngle(heading - targetPose.heading) * (180 / Math.PI));

    const halfSlotLen = slot.length / 2; // 2.75 m
    const halfSlotWid = slot.width / 2;  // 1.50 m
    const slotMinX = slot.center.x - halfSlotLen;
    const slotMaxX = slot.center.x + halfSlotLen;
    const slotMinZ = slot.center.z - halfSlotWid;
    const slotMaxZ = slot.center.z + halfSlotWid;

    const halfCarLen = PARKING_SPECS.CAR_LENGTH / 2;
    const halfCarWid = PARKING_SPECS.CAR_WIDTH / 2;
    const cosH = Math.cos(heading);
    const sinH = Math.sin(heading);

    const localCorners = [
      { lx: -halfCarWid, lz:  halfCarLen },
      { lx:  halfCarWid, lz:  halfCarLen },
      { lx: -halfCarWid, lz: -halfCarLen },
      { lx:  halfCarWid, lz: -halfCarLen }
    ];

    let isInside = true;
    for (const c of localCorners) {
      const wx = carPos.x + c.lx * cosH + c.lz * sinH;
      const wz = carPos.z - c.lx * sinH + c.lz * cosH;
      if (wx < slotMinX || wx > slotMaxX || wz < slotMinZ || wz > slotMaxZ) {
        isInside = false;
        break;
      }
    }

    const isSlotLeft = slot.center.x < 0;
    const clearances = {
      front: isSlotLeft ? (carPos.x - halfCarLen - slotMinX) : (slotMaxX - (carPos.x + halfCarLen)),
      back: isSlotLeft ? (slotMaxX - (carPos.x + halfCarLen)) : ((carPos.x - halfCarLen) - slotMinX),
      left: (carPos.z - halfCarWid) - slotMinZ,
      right: slotMaxZ - (carPos.z + halfCarWid)
    };

    return {
      isInside: isInside && posError <= 0.1 && headingErrorDeg <= 2.0,
      posError,
      headingErrorDeg,
      clearances
    };
  }

  public static isFootprintCompletelyCleared(
    carPos: { x: number; z: number },
    heading: number,
    slotId: SlotId
  ): boolean {
    const slot = PARKING_SLOTS[slotId];
    const isLeft = slot.center.x < 0;
    const halfCarLen = PARKING_SPECS.CAR_LENGTH / 2;
    const halfCarWid = PARKING_SPECS.CAR_WIDTH / 2;
    const cosH = Math.cos(heading);
    const sinH = Math.sin(heading);

    const localCorners = [
      { lx: -halfCarWid, lz:  halfCarLen },
      { lx:  halfCarWid, lz:  halfCarLen },
      { lx: -halfCarWid, lz: -halfCarLen },
      { lx:  halfCarWid, lz: -halfCarLen }
    ];

    // Mép mở ô đỗ chuẩn BV-02: X = -3.0 (A1, A2) và X = +3.0 (B1, B2)
    const slotOpeningX = isLeft ? -3.0 : 3.0;

    for (const c of localCorners) {
      const wx = carPos.x + c.lx * cosH + c.lz * sinH;
      if (isLeft) {
        if (wx <= slotOpeningX + 0.15) return false;
      } else {
        if (wx >= slotOpeningX - 0.15) return false;
      }
    }

    return true;
  }
}
