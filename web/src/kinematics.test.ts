import { KinematicsEngine, Trajectory } from './kinematics.ts';
import { PARKING_SLOTS, PARKING_SPECS } from './parkingConfig.ts';
import { SlotId } from './state.ts';

function runTests() {
  console.log('====================================================');
  console.log('KIỂM THỬ ĐỘNG HỌC & QUỸ ĐẠO BÃI XE (KINEMATICS TEST)');
  console.log('====================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`[PASS] ${testName}`);
      passed++;
    } else {
      console.error(`[FAIL] ${testName}`);
      if (detail) console.error(`       Detail: ${detail}`);
      failed++;
    }
  }

  const slots: SlotId[] = ['A1', 'A2', 'B1', 'B2'];

  // ============================================================
  // TEST 1: Kiểm thử Quỹ đạo vào ô (Entry Trajectory) của cả 4 ô
  // ============================================================
  console.log('--- TEST 1: Quỹ đạo vào ô (Entry Fillet Curve) ---');
  for (const slotId of slots) {
    const slot = PARKING_SLOTS[slotId];
    const traj = KinematicsEngine.generateEntryTrajectory(slotId);

    // 1.1 Độ dài và số mẫu (hầm 18 × 22 m: ô gần nhất B2 dài ~14.6 m)
    assert(traj.totalLength > 12 && traj.points.length >= 60,
      `[${slotId}] Trajectory có độ dài hợp lệ (L=${traj.totalLength.toFixed(2)}m, N=${traj.points.length})`);

    // 1.2 Đơn điệu Arc Length
    let monotonic = true;
    for (let i = 1; i < traj.points.length; i++) {
      if (traj.points[i].cumulativeDist <= traj.points[i - 1].cumulativeDist) {
        monotonic = false;
        break;
      }
    }
    assert(monotonic, `[${slotId}] Quãng đường tích lũy (Cumulative Arc Length) đơn điệu tăng ngặt`);

    // 1.3 Tính liên tục của Heading (Không có bước nhảy góc đột ngột)
    let maxHeadingDiff = 0;
    for (let i = 1; i < traj.points.length; i++) {
      const diff = Math.abs(KinematicsEngine.normalizeAngle(traj.points[i].heading - traj.points[i - 1].heading));
      if (diff > maxHeadingDiff) maxHeadingDiff = diff;
    }
    assert(maxHeadingDiff < 0.08,
      `[${slotId}] Heading liên tục, không nhảy góc (Max delta = ${(maxHeadingDiff * 180 / Math.PI).toFixed(2)}°)`);

    // 1.4 Giới hạn góc đánh lái Ackermann
    let maxSteer = 0;
    for (const pt of traj.points) {
      const absSteer = Math.abs(pt.steerAngle);
      if (absSteer > maxSteer) maxSteer = absSteer;
    }
    assert(maxSteer <= PARKING_SPECS.MAX_STEER_ANGLE + 0.02,
      `[${slotId}] Góc đánh lái cực đại phù hợp cơ cấu lái (Max = ${(maxSteer * 180 / Math.PI).toFixed(1)}° <= ${(PARKING_SPECS.MAX_STEER_ANGLE * 180 / Math.PI).toFixed(1)}°)`);

    // 1.5 Bánh trước trả thẳng khi đỗ xong
    const lastPt = traj.points[traj.points.length - 1];
    assert(Math.abs(lastPt.steerAngle) < 0.001,
      `[${slotId}] Bánh trước trả thẳng hoàn toàn tại điểm đỗ (Steer = ${(lastPt.steerAngle * 180 / Math.PI).toFixed(3)}°)`);

    // 1.6 Vị trí và góc đỗ cuối cùng (Final Parked Pose)
    const posErr = Math.hypot(lastPt.x - slot.parkedPose.x, lastPt.z - slot.parkedPose.z);
    const headErrDeg = Math.abs(KinematicsEngine.normalizeAngle(lastPt.heading - slot.parkedPose.heading) * 180 / Math.PI);
    assert(posErr < 0.01 && headErrDeg < 0.01,
      `[${slotId}] Pose cuối khớp tuyệt đối cấu hình (Sai số vị trí = ${(posErr * 100).toFixed(2)}cm, Lệch góc = ${headErrDeg.toFixed(4)}°)`);

    // 1.7 Kiểm tra Footprint xe nằm trọn trong ô đỗ
    const fpCheck = KinematicsEngine.checkFootprintInSlot(
      { x: lastPt.x, z: lastPt.z },
      lastPt.heading,
      slotId
    );
    assert(fpCheck.isInside,
      `[${slotId}] Footprint xe (4.6m x 2.1m) nằm trọn trong ô với khoảng hở an toàn (Hở trước: ${fpCheck.clearances.front.toFixed(2)}m, Hở sau: ${fpCheck.clearances.back.toFixed(2)}m, Hở trái/phải: ${fpCheck.clearances.left.toFixed(2)}m/${fpCheck.clearances.right.toFixed(2)}m)`);

    // 1.8 Kiểm tra KHÔNG va chạm tường hầm 18x22m và đảo Cabin trung tâm (3.0m)
    let minWallClear = 99;
    let minCabinClear = 99;
    const hL = PARKING_SPECS.CAR_LENGTH / 2;
    const hW = PARKING_SPECS.CAR_WIDTH / 2;
    for (const pt of traj.points) {
      const cosH = Math.cos(pt.heading);
      const sinH = Math.sin(pt.heading);
      for (const [lx, lz] of [[-hW, hL], [hW, hL], [-hW, -hL], [hW, -hL]]) {
        const wx = pt.x + lx * cosH + lz * sinH;
        const wz = pt.z - lx * sinH + lz * cosH;
        if (wz <= 11.0) {
          minWallClear = Math.min(minWallClear, 9.0 - Math.abs(wx), wz - (-11.0));
        }
        const dxCab = Math.max(-1.5 - wx, 0, wx - 1.5);
        const dzCab = Math.max(PARKING_SPECS.ISLAND_Z_MIN - wz, 0, wz - PARKING_SPECS.ISLAND_Z_MAX);
        minCabinClear = Math.min(minCabinClear, Math.hypot(dxCab, dzCab));
      }
    }
    assert(minWallClear >= 0.4 && minCabinClear >= 0.45,
      `[${slotId}] Quỹ đạo vào không chạm tường 18×22m (hở ${minWallClear.toFixed(2)}m) và đảo Cabin giữa (hở ${minCabinClear.toFixed(2)}m)`);
  }

  // ============================================================
  // TEST 2: Kiểm thử Mô phỏng tiến trình từng Frame (FPS robustness)
  // ============================================================
  console.log('\n--- TEST 2: Mô phỏng Frame-by-Frame ở các mức FPS khác nhau (30, 60, 120 FPS) ---');
  const fpsList = [30, 60, 120];
  for (const fps of fpsList) {
    const dt = 1 / fps;
    const trajA1 = KinematicsEngine.generateEntryTrajectory('A1');
    let s = 0;
    let speed = 0;
    let steps = 0;
    let allFramesHadValidPose = true;

    while (s < trajA1.totalLength && steps < 3000) {
      steps++;
      const sample = trajA1.evaluateAt(s);
      if (isNaN(sample.x) || isNaN(sample.z) || isNaN(sample.heading) || isNaN(sample.steerAngle)) {
        allFramesHadValidPose = false;
        break;
      }

      const rem = trajA1.totalLength - s;
      const targetSpeed = Math.min(sample.speedLimit, Math.sqrt(2 * PARKING_SPECS.COMFORT_STOP_DECEL * rem));
      if (speed < targetSpeed) speed = Math.min(targetSpeed, speed + PARKING_SPECS.ACCELERATION * dt);
      else speed = Math.max(targetSpeed, speed - PARKING_SPECS.DECELERATION * dt);

      s = Math.min(trajA1.totalLength, s + speed * dt);
    }

    const finalSample = trajA1.evaluateAt(s);
    const posErr = Math.hypot(finalSample.x - PARKING_SLOTS.A1.parkedPose.x, finalSample.z - PARKING_SLOTS.A1.parkedPose.z);

    assert(allFramesHadValidPose && posErr < 0.05,
      `Mô phỏng tại ${fps} FPS thành công (${steps} frames, sai số vị trí cuối: ${(posErr * 100).toFixed(2)}cm)`);
  }

  // ============================================================
  // TEST 3: Kiểm thử Quỹ đạo lùi ra khỏi ô (Reverse Out Trajectory)
  // ============================================================
  console.log('\n--- TEST 3: Quỹ đạo xe lùi ra khỏi ô (Reverse Out Ackermann) ---');
  for (const slotId of slots) {
    const slot = PARKING_SLOTS[slotId];
    const revTraj = KinematicsEngine.generateReverseOutTrajectory(slotId);

    // 3.1 Xuất phát giữ nguyên hướng đỗ
    const startPt = revTraj.points[0];
    const initialHeadingDiff = Math.abs(KinematicsEngine.normalizeAngle(startPt.heading - slot.parkedPose.heading));
    assert(initialHeadingDiff < 0.001,
      `[${slotId}] Xuất phát giữ nguyên hướng đỗ, KHÔNG bị quay đầu 180° (Heading = ${(startPt.heading * 180 / Math.PI).toFixed(1)}°)`);

    // 3.2 Toàn bộ quỹ đạo lùi cài số REVERSE
    const allReverse = revTraj.points.every((p) => p.gear === 'REVERSE');
    assert(allReverse, `[${slotId}] Toàn bộ quỹ đạo lùi cài đúng số REVERSE (Bánh xe lăn ngược)`);

    // 3.3 Heading biến thiên mượt mà, không giật góc
    let maxHeadingDiff = 0;
    for (let i = 1; i < revTraj.points.length; i++) {
      const diff = Math.abs(KinematicsEngine.normalizeAngle(revTraj.points[i].heading - revTraj.points[i - 1].heading));
      if (diff > maxHeadingDiff) maxHeadingDiff = diff;
    }
    assert(maxHeadingDiff < 0.08,
      `[${slotId}] Heading lùi mượt mà liên tục (Max delta = ${(maxHeadingDiff * 180 / Math.PI).toFixed(2)}°)`);

    // 3.4 Điểm kết thúc lùi dừng hẳn v=0, quay mũi hướng dần về cổng ra (+Z) và giữ khoảng hở tường sau Z=-11m
    const endPt = revTraj.points[revTraj.points.length - 1];
    const endHeadingAbsDeg = Math.abs(KinematicsEngine.normalizeAngle(endPt.heading) * 180 / Math.PI);
    const maxExpectedDeg = (slotId === 'A1' || slotId === 'B1') ? 62 : 1;
    let revMinBackWall = 99;
    const hL = PARKING_SPECS.CAR_LENGTH / 2;
    const hW = PARKING_SPECS.CAR_WIDTH / 2;
    for (const pt of revTraj.points) {
      const cosH = Math.cos(pt.heading);
      const sinH = Math.sin(pt.heading);
      for (const [lx, lz] of [[-hW, hL], [hW, hL], [-hW, -hL], [hW, -hL]]) {
        const wz = pt.z - lx * sinH + lz * cosH;
        revMinBackWall = Math.min(revMinBackWall, wz - (-11.0));
      }
    }
    assert(endHeadingAbsDeg <= maxExpectedDeg && endPt.speedLimit === 0 && revMinBackWall >= 0.45,
      `[${slotId}] Kết thúc lùi dừng hẳn v=0, không chạm tường sau Z=-11m (Heading = ${endHeadingAbsDeg.toFixed(1)}°, Hở tường sau = ${revMinBackWall.toFixed(2)}m)`);

    // 3.5 Kiểm tra giải phóng ô đỗ Footprint Clearance
    const parkedCleared = KinematicsEngine.isFootprintCompletelyCleared(
      { x: slot.parkedPose.x, z: slot.parkedPose.z },
      slot.parkedPose.heading,
      slotId
    );
    assert(!parkedCleared, `[${slotId}] Khi xe còn đỗ, ô chưa được giải phóng (isCleared = false)`);

    const endCleared = KinematicsEngine.isFootprintCompletelyCleared(
      { x: endPt.x, z: endPt.z },
      endPt.heading,
      slotId
    );
    assert(endCleared, `[${slotId}] Khi xe lùi ra làn, ô đỗ được giải phóng an toàn (isCleared = true)`);
  }

  // ============================================================
  // TEST 4: Kiểm thử Quỹ đạo tiến tới cổng ra (Drive to Exit Gate)
  // ============================================================
  console.log('\n--- TEST 4: Quỹ đạo tiến tới cổng kiểm soát xuất bãi ---');
  for (const slotId of slots) {
    const revTraj = KinematicsEngine.generateReverseOutTrajectory(slotId);
    const revEnd = revTraj.points[revTraj.points.length - 1];

    const fwdTraj = KinematicsEngine.generateDriveToExitTrajectory(revEnd);
    assert(fwdTraj.points.length >= 25 && fwdTraj.totalLength > 5,
      `[${slotId}] Quỹ đạo tiến ra cổng hợp lệ (L = ${fwdTraj.totalLength.toFixed(2)}m)`);

    // Toàn bộ cài số tiến FORWARD
    const allForward = fwdTraj.points.every((p) => p.gear === 'FORWARD');
    assert(allForward, `[${slotId}] Xe cài số tiến FORWARD`);

    // Điểm kết thúc tại vạch dừng cổng ra
    const fwdEnd = fwdTraj.points[fwdTraj.points.length - 1];
    const atExitLane = Math.abs(fwdEnd.x - PARKING_SPECS.EXIT_LANE_X) < 0.02;
    const atExitStopZ = Math.abs(fwdEnd.z - PARKING_SPECS.EXIT_STOP_Z) < 0.02;
    const straightHeading = Math.abs(fwdEnd.heading) < 0.01;
    const stoppedAtGate = (fwdEnd.speedLimit === 0);

    assert(atExitLane && atExitStopZ && straightHeading && stoppedAtGate,
      `[${slotId}] Dừng chuẩn xác tại vạch xuất bãi (x=${fwdEnd.x.toFixed(2)}, z=${fwdEnd.z.toFixed(2)}, heading=0°, v=0)`);
  }

  console.log('\n====================================================');
  console.log(`KẾT QUẢ KIỂM THỬ: ${passed} PASSED / ${failed} FAILED`);
  console.log('====================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests();
