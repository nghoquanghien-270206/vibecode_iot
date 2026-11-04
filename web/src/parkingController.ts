import { sendHardwareCommand } from './hardwareCommands';
import * as THREE from 'three';
import { state, notifyStateChange, addLog, SlotId, VehicleEntity, calculateParkingFee } from './state';
import { KinematicsEngine, Trajectory } from './kinematics';
import { PARKING_SPECS, PARKING_SLOTS } from './parkingConfig';
import { soundFx } from './audio';

export interface VehicleMovementState {
  entity: VehicleEntity;
  trajectory: Trajectory;
  currentDist: number;
  currentPos: { x: number; y: number; z: number };
  currentHeading: number;
  currentSpeed: number;
  steerAngle: number;
  wheelRotation: number;
  gear: 'FORWARD' | 'REVERSE';
  direction: 'ENTRY' | 'EXIT';
  barrierCleared: boolean;
  shiftTimer?: number;
  slotReleased?: boolean;
}

export class ParkingController {
  private activeMovements: Map<string, VehicleMovementState> = new Map();
  private movementIdCounter = 1;

  constructor() {
    // Khởi tạo bộ điều phối
  }

  // ==========================================
  // BƯỚC 1: YÊU CẦU "CHO XE ĐẾN CỔNG"
  // ==========================================
  public requestCarApproach(cardId: string = 'CARD_VIP_01'): boolean {
    if (state.emergency) {
      addLog('ALARM', 'Hệ thống đang trong tình trạng báo cháy khẩn cấp! Không thể điều xe vào.', 'DANGER');
      return false;
    }

    const existingAtGate = Array.from(this.activeMovements.values()).find(
      (m) => m.entity.phase === 'APPROACHING_GATE' || m.entity.phase === 'WAITING_FOR_NFC'
    );
    if (existingAtGate) {
      addLog('SYS', 'Đã có xe đang tiếp cận cổng hoặc đang chờ quẹt thẻ. Vui lòng xử lý tuần tự.', 'WARNING');
      return false;
    }

    if (state.freeSlots <= 0) {
      addLog('NFC', 'Bãi xe hiện tại đã hết chỗ (0/4). Xe sẽ bị từ chối tại cổng.', 'WARNING');
    }

    const vehicleId = `VEH_${this.movementIdCounter++}`;
    const vehicleEntity: VehicleEntity = {
      id: vehicleId,
      cardId,
      targetSlot: null,
      phase: 'APPROACHING_GATE',
      color: 0x2563eb,
      speed: 0
    };

    const trajectory = KinematicsEngine.generateApproachTrajectory();
    const initPose = trajectory.evaluateAt(0);

    const movement: VehicleMovementState = {
      entity: vehicleEntity,
      trajectory,
      currentDist: 0,
      currentPos: { x: initPose.x, y: initPose.y, z: initPose.z },
      currentHeading: initPose.heading,
      currentSpeed: 0,
      steerAngle: 0,
      wheelRotation: 0,
      gear: 'FORWARD',
      direction: 'ENTRY',
      barrierCleared: false
    };

    this.activeMovements.set(vehicleId, movement);
    state.activeVehicles = Array.from(this.activeMovements.values()).map((m) => m.entity);
    state.currentStepDescription = `Xe [${cardId}] đang di chuyển vào bãi, chuẩn bị dừng trước vạch STOP...`;
    
    addLog('SYS', `Xe [${cardId}] xuất phát tiếp cận cổng bãi xe...`, 'INFO');
    notifyStateChange();
    return true;
  }

  // ==========================================
  // BƯỚC 2: QUẸT THẺ NFC VÀO BÃI
  // ==========================================
  public tapNfcCardAtGate(cardId: string): boolean {
    if (state.emergency) {
      addLog('ALARM', 'Đang báo cháy! Thanh chắn đã mở sẵn để thoát hiểm.', 'DANGER');
      return false;
    }

    const waitingMovement = Array.from(this.activeMovements.values()).find(
      (m) => m.entity.phase === 'WAITING_FOR_NFC'
    );

    if (!waitingMovement) {
      addLog('NFC', 'Không có xe nào đang dừng trước vạch STOP cổng để quẹt thẻ.', 'WARNING');
      return false;
    }

    waitingMovement.entity.cardId = cardId;

    if (state.mode === 'SIMULATION') {
      return this.handleSimulationNfcEntry(waitingMovement);
    } else {
      addLog('NFC', `[Gửi lệnh] Truyền mã thẻ [${cardId}] xuống ESP32 để thẩm định...`, 'INFO');
      return true;
    }
  }

  private handleSimulationNfcEntry(movement: VehicleMovementState): boolean {
    const cardId = movement.entity.cardId;

    if (state.freeSlots <= 0) {
      soundFx.playNfcReject();
      movement.entity.phase = 'REJECTED';
      state.currentStepDescription = `[TỪ CHỐI] BÃI ĐÃ ĐẦY (0/4). Thẻ ${cardId} không được phép vào!`;
      addLog('NFC', `[TỪ CHỐI] Bãi xe đã kín chỗ (0/4)! Cổng Barie giữ nguyên đóng 0°.`, 'DANGER');
      notifyStateChange();
      return false;
    }

    const targetSlot = (['A1', 'A2', 'B1', 'B2'] as SlotId[]).find(
      (s) => state.slots[s] === 'VACANT'
    );

    if (!targetSlot) {
      soundFx.playNfcReject();
      return false;
    }

    state.slots[targetSlot] = 'APPROACHING';
    movement.entity.targetSlot = targetSlot;
    movement.entity.phase = 'WAITING_GATE_OPEN';

    soundFx.playNfcSuccess();
    addLog('NFC', `Thẻ [${cardId}] HỢP LỆ -> Cấp quyền vào đỗ tại ô [${targetSlot}]. Đang mở Barie...`, 'SUCCESS');
    
    this.openBarrier();

    state.currentStepDescription = `Thẻ hợp lệ. Đang nâng Barie để xe vào ô ${targetSlot}...`;
    notifyStateChange();
    return true;
  }

  // ==========================================
  // BƯỚC 3: YÊU CẦU XE RA BÃI (CHECK-OUT)
  // ==========================================
  public requestCarExit(slotId: SlotId): boolean {
    if (state.emergency) {
      addLog('ALARM', 'Đang báo cháy! Tất cả xe có thể tự do di tản.', 'DANGER');
      return false;
    }

    if (state.slots[slotId] !== 'OCCUPIED') {
      addLog('SYS', `Ô [${slotId}] hiện đang không có xe đỗ.`, 'WARNING');
      return false;
    }

    const parkedMovement = Array.from(this.activeMovements.values()).find(
      (m) => m.entity.targetSlot === slotId && m.entity.phase === 'PARKED'
    );

    if (!parkedMovement) {
      addLog('SYS', `Không tìm thấy thực thể xe đỗ tại ô ${slotId}.`, 'WARNING');
      return false;
    }

    // Khởi tạo quỹ đạo lùi ra khỏi ô đỗ (Ackermann Reverse Curve)
    parkedMovement.trajectory = KinematicsEngine.generateReverseOutTrajectory(slotId);
    parkedMovement.currentDist = 0;
    parkedMovement.direction = 'EXIT';
    parkedMovement.barrierCleared = false;
    parkedMovement.slotReleased = false;
    parkedMovement.entity.phase = 'REVERSING_OUT';

    // Không giải phóng ô đỗ ngay lập tức!
    // Tránh việc cấp ô cho xe khác trong khi xe cũ vẫn đang chiếm dụng không gian ô.
    // Chỉ giải phóng khi toàn bộ 4 góc footprint xe đã ra khỏi ranh giới ô.
    state.currentStepDescription = `Xe [${parkedMovement.entity.cardId}] đang bật đèn lùi, lùi chậm và cua ra làn trung tâm...`;

    addLog('SYS', `Xe [${parkedMovement.entity.cardId}] tại ô [${slotId}] bật đèn lùi, bắt đầu lùi ra khỏi ô...`, 'INFO');
    notifyStateChange();
    return true;
  }

  public tapNfcCardAtExit(): boolean {
    const exitWaitingMovement = Array.from(this.activeMovements.values()).find(
      (m) => m.entity.phase === 'WAITING_EXIT_NFC'
    );

    if (!exitWaitingMovement) {
      addLog('NFC', 'Không có xe nào đang dừng tại cổng ra chờ thanh toán.', 'WARNING');
      return false;
    }

    const cardId = exitWaitingMovement.entity.cardId;
    if (state.mode === 'HARDWARE') return sendHardwareCommand('SCAN_NFC', { card_id: cardId, direction: 'EXIT' });
    const session = state.activeSessions.find((s) => s.cardId === cardId && s.status === 'ACTIVE');
    const checkInTime = session ? session.entryTime : (Date.now() - 15 * 60000);

    const billing = calculateParkingFee(checkInTime, Date.now());

    if (session) {
      session.status = 'COMPLETED';
      session.exitTime = Date.now();
      session.durationMinutes = billing.minutes;
      session.fee = billing.fee;
    } else {
      state.activeSessions.push({
        id: `sess_${Date.now()}`,
        cardId,
        slotId: exitWaitingMovement.entity.targetSlot || 'A1',
        entryTime: checkInTime,
        exitTime: Date.now(),
        durationMinutes: billing.minutes,
        fee: billing.fee,
        status: 'COMPLETED'
      });
    }

    soundFx.playNfcSuccess();
    addLog('BILL', `Xe [${cardId}] XUẤT BÃI • Thời gian: ${billing.minutes} phút • Cước phí: ${billing.fee.toLocaleString('vi-VN')} VNĐ`, 'SUCCESS');

    // Chuyển sang quỹ đạo chạy ra đường lớn
    exitWaitingMovement.trajectory = KinematicsEngine.generateDepartureTrajectory();
    exitWaitingMovement.currentDist = 0;
    exitWaitingMovement.entity.phase = 'WAITING_GATE_OPEN';

    this.openBarrier();

    state.currentStepDescription = `Đã thanh toán ${billing.fee.toLocaleString('vi-VN')} đ. Đang mở cổng để xe rời bãi...`;
    notifyStateChange();
    return true;
  }

  // ==========================================
  // ĐIỀU KHIỂN CƠ CẤU THANH CHẮN BARIE
  // ==========================================
  public openBarrier() {
    if (state.barrierState !== 'OPEN' && state.barrierState !== 'OPENING') {
      state.barrierState = 'OPENING';
      soundFx.playGateBeep();
      notifyStateChange();
    }
  }

  public closeBarrier() {
    if (state.emergency) return;
    if (state.barrierState !== 'CLOSED' && state.barrierState !== 'CLOSING') {
      state.barrierState = 'CLOSING';
      soundFx.playGateBeep();
      notifyStateChange();
    }
  }

  // ==========================================
  // XỬ LÝ KHẨN CẤP / BÁO CHÁY / GAS MQ-2
  // ==========================================
  public triggerEmergency(source: 'TEST_FLAME' | 'TEST_GAS' | 'HARDWARE', reason: string) {
    state.emergency = true;
    if (state.mode === 'SIMULATION') state.sprinklerActive = true;
    state.emergencyReason = reason;
    state.emergencySource = source;
    state.barrierState = 'EMERGENCY';

    soundFx.startEmergencySiren();

    addLog('ALARM', `🚨 [BÁO ĐỘNG KHẨN CẤP] ${reason} -> Cưỡng chế mở toàn bộ Barie 90°!`, 'DANGER');
    state.currentStepDescription = `🚨 BÁO ĐỘNG KHẨN CẤP: ${reason}. Cổng Barie mở toang để thoát hiểm!`;
    notifyStateChange();
  }

  public resetEmergency(): boolean {
    if (!state.emergency) return false;

    if (state.mode === 'HARDWARE' && state.mq2Value >= 500) {
      addLog('ALARM', 'Không thể hủy báo động: Nồng độ khói gas MQ-2 phần cứng vẫn vượt ngưỡng nguy hiểm!', 'WARNING');
      return false;
    }

    state.emergency = false;
    state.sprinklerActive = false;
    state.emergencyReason = '';
    state.emergencySource = 'NONE';
    state.barrierState = state.mode === 'HARDWARE' ? 'OPENING' : 'CLOSING';

    soundFx.stopEmergencySiren();
    addLog('ALARM', 'Đã xác nhận an toàn. Hủy trạng thái khẩn cấp, khôi phục vận hành.', 'SUCCESS');
    state.currentStepDescription = 'Hệ thống an toàn. Đã khôi phục vận hành bình thường.';
    notifyStateChange();
    return true;
  }

  // ==========================================
  // PHẢN HỒI SỰ KIỆN TỪ ESP32 (HARDWARE MODE)
  // ==========================================
  public handleHardwareEvent(eventName: string, payload: any) {
    if (state.mode !== 'HARDWARE') return;

    if (eventName === 'NFC_ENTRY_APPROVED') {
      const cardId = payload.card_id || 'NFC_TAG';
      if (Array.from(this.activeMovements.values()).some(m => m.entity.cardId === cardId && m.entity.phase !== 'WAITING_FOR_NFC' && m.entity.phase !== 'APPROACHING_GATE')) return;
      let movement = Array.from(this.activeMovements.values()).find(
        (m) => m.entity.phase === 'WAITING_FOR_NFC'
      );
      if (!movement) {
        this.requestCarApproach(cardId);
        movement = Array.from(this.activeMovements.values()).find(
          (m) => m.entity.phase === 'APPROACHING_GATE'
        );
      }

      if (movement) {
        const slot = payload.slot_id as SlotId;
        if (!['A1', 'A2', 'B1', 'B2'].includes(slot)) return;
        movement.entity.cardId = cardId;
        state.slots[slot] = 'APPROACHING';
        movement.entity.targetSlot = slot;
        movement.entity.phase = 'WAITING_GATE_OPEN';
        this.openBarrier();
        addLog('NFC', `[ESP32 DUYỆT VÀO] Thẻ [${cardId}] -> Mở cổng vào ô [${slot}]`, 'SUCCESS');
      }

    } else if (eventName === 'REQUEST_REJECTED') {
      addLog('NFC', payload.reason || 'Yêu cầu bị từ chối', 'WARNING');
    } else if (eventName === 'NFC_REJECTED_FULL') {
      soundFx.playNfcReject();
      addLog('NFC', `[ESP32 TỪ CHỐI] Bãi đã đầy (0/4)! Khóa cổng Barie.`, 'DANGER');
      state.currentStepDescription = '[ESP32 TỪ CHỐI] Bãi đã kín chỗ (0/4)! Cổng khóa.';
      
      const waiting = Array.from(this.activeMovements.values()).find(
        (m) => m.entity.phase === 'WAITING_FOR_NFC'
      );
      if (waiting) waiting.entity.phase = 'REJECTED';

    } else if (eventName === 'NFC_EXIT_APPROVED') {
      const cardId = payload.card_id;
      const fee = payload.fee || 0;
      soundFx.playNfcSuccess();
      addLog('BILL', `[ESP32 XUẤT BÃI] Thẻ [${cardId}] • Cước: ${fee.toLocaleString('vi-VN')} đ`, 'SUCCESS');
      
      const waitingExit = Array.from(this.activeMovements.values()).find(
        (m) => m.entity.phase === 'WAITING_EXIT_NFC' && m.entity.cardId === cardId
      );
      if (waitingExit) {
        const session = state.activeSessions.find(s => s.cardId === cardId && s.status === 'ACTIVE');
        if (session) { session.status = 'COMPLETED'; session.fee = fee; session.exitTime = Date.now(); session.durationMinutes = payload.duration_min || 0; }
        waitingExit.trajectory = KinematicsEngine.generateDepartureTrajectory();
        waitingExit.currentDist = 0;
        waitingExit.entity.phase = 'WAITING_GATE_OPEN';
        this.openBarrier();
      }

    } else if (eventName === 'BARRIER_OPENED') {
      this.openBarrier();
    } else if (eventName === 'BARRIER_CLOSED') {
      this.closeBarrier();
    } else if (eventName === 'EMERGENCY_ALERT') {
      this.triggerEmergency('HARDWARE', payload.cause || 'Khói gas MQ-2 vượt ngưỡng');
    } else if (eventName === 'EMERGENCY_RESOLVED') {
      this.resetEmergency();
    }

    notifyStateChange();
  }

  // ==========================================
  // VÒNG LẶP ĐỘNG LỰC HỌC (UPDATE LOOP - DELTA TIME)
  // Sử dụng Cumulative Arc Length để cập nhật đồng bộ position, heading, steering, wheelRotation
  // ==========================================
  public update(rawDeltaTime: number) {
    const dt = Math.min(rawDeltaTime, 0.05);

    // 1. Cập nhật góc Barie
    this.updateBarrierPhysics(dt);

    // 2. Cập nhật động lực học của từng xe
    for (const [id, move] of this.activeMovements.entries()) {
      this.updateVehiclePhysics(move, dt);

      if (move.entity.phase === 'DEPARTED') {
        this.activeMovements.delete(id);
      }
    }

    state.activeVehicles = Array.from(this.activeMovements.values()).map((m) => m.entity);
  }

  private updateBarrierPhysics(dt: number) {
    const openSpeed = state.emergency ? 140 : 65;
    const closeSpeed = 45;

    if (state.barrierState === 'OPENING' || state.barrierState === 'EMERGENCY') {
      state.barrierCurrentAngle += openSpeed * dt;
      if (state.barrierCurrentAngle >= 90) {
        state.barrierCurrentAngle = 90;
        if (!state.emergency) state.barrierState = 'OPEN';
      }
    } else if (state.barrierState === 'CLOSING') {
      state.barrierCurrentAngle -= closeSpeed * dt;
      if (state.barrierCurrentAngle <= 0) {
        state.barrierCurrentAngle = 0;
        state.barrierState = 'CLOSED';
      }
    }
  }

  private updateVehiclePhysics(move: VehicleMovementState, dt: number) {
    const entity = move.entity;
    if (state.mode === 'HARDWARE' && !state.isHardwareActive) { move.currentSpeed = 0; return; }

    // Nếu xe đang dừng chờ tĩnh
    if (
      entity.phase === 'WAITING_FOR_NFC' ||
      entity.phase === 'PARKED' ||
      entity.phase === 'REJECTED' ||
      entity.phase === 'WAITING_EXIT_NFC'
    ) {
      move.currentSpeed = 0;
      move.steerAngle = 0;
      return;
    }

    // Nếu đang dừng đổi số giữa lùi và tiến (STOPPING_TO_SHIFT)
    if (entity.phase === 'STOPPING_TO_SHIFT') {
      move.currentSpeed = 0;
      if (move.shiftTimer !== undefined) {
        move.shiftTimer -= dt;
        if (move.shiftTimer <= 0) {
          // Kết thúc thời gian dừng chuyển số -> Bắt đầu chạy tiến ra cổng
          entity.phase = 'DRIVING_TO_EXIT';
          move.trajectory = KinematicsEngine.generateDriveToExitTrajectory(move.currentPos);
          move.currentDist = 0;
          move.steerAngle = 0;
          state.currentStepDescription = `Xe [${entity.cardId}] đã vào số tiến (D), đang di chuyển tới cổng xuất bãi...`;
          addLog('SYS', `Xe [${entity.cardId}] gài số tiến (D), bắt đầu chạy tới cổng kiểm soát xuất bãi...`, 'INFO');
          notifyStateChange();
        }
      }
      return;
    }

    // Nếu đang chờ Barie mở đủ (> 80 độ) mới được tiến hành tiếp
    if (entity.phase === 'WAITING_GATE_OPEN') {
      if (state.barrierCurrentAngle >= 80) {
        if (move.direction === 'ENTRY' && entity.targetSlot) {
          // Bắt đầu vào ô đỗ: nạp Trajectory mới và reset quãng đường về 0
          move.trajectory = KinematicsEngine.generateEntryTrajectory(entity.targetSlot);
          move.currentDist = 0;
          entity.phase = 'PASSING_GATE';
        } else if (move.direction === 'EXIT') {
          entity.phase = 'EXITING_GATE';
        }
      } else {
        move.currentSpeed = 0;
        return;
      }
    }

    // Kiểm tra giải phóng ô đỗ khi xe đang lùi ra (Chỉ giải phóng khi footprint xe đã hoàn toàn ra ngoài ô)
    if (entity.phase === 'REVERSING_OUT' && !move.slotReleased && entity.targetSlot) {
      if (KinematicsEngine.isFootprintCompletelyCleared(move.currentPos, move.currentHeading, entity.targetSlot)) {
        move.slotReleased = true;
        state.slots[entity.targetSlot] = 'VACANT';
        if (state.mode === 'HARDWARE') sendHardwareCommand('SLOT_CLEARED', { card_id: entity.cardId, slot_id: entity.targetSlot });
        addLog('SYS', `Toàn bộ thân xe [${entity.cardId}] đã rời khỏi ranh giới ô [${entity.targetSlot}]. Ô đỗ được giải phóng (Trống).`, 'INFO');
        notifyStateChange();
      }
    }

    // Truy cập trực tiếp trajectory hiện tại của move (tránh lỗi giữ path cũ)
    const trajectory = move.trajectory;
    const totalDist = trajectory.totalLength;
    const remainingDist = Math.max(0, totalDist - move.currentDist);

    // 1. Tính toán vận tốc mục tiêu dựa trên speedLimit và giới hạn hãm phanh êm ái
    const currentSample = trajectory.evaluateAt(move.currentDist);
    let targetSpeed = currentSample.speedLimit;

    // Khi cách đích dưới 4m, áp dụng profile phanh êm nhưng duy trì vận tốc tối thiểu 0.4 m/s để không bị nghẽn
    if (remainingDist < 4.0) {
      const comfortStopSpeed = Math.sqrt(2 * PARKING_SPECS.COMFORT_STOP_DECEL * remainingDist);
      targetSpeed = Math.min(targetSpeed, Math.max(0.4, comfortStopSpeed));
    }

    // 2. Gia tốc và giảm tốc theo động lực học
    if (move.currentSpeed < targetSpeed) {
      move.currentSpeed = Math.min(targetSpeed, move.currentSpeed + PARKING_SPECS.ACCELERATION * dt);
    } else {
      move.currentSpeed = Math.max(targetSpeed, move.currentSpeed - PARKING_SPECS.DECELERATION * dt);
    }

    // 3. Tiến triển quãng đường arc length s theo vận tốc và dt
    const stepDist = move.currentSpeed * dt;
    move.currentDist = Math.min(totalDist, move.currentDist + stepDist);

    // 4. LẤY POSITION, HEADING, STEERING VÀ GEAR TỪ CÙNG VỊ TRÍ TIẾN TRIỂN TRÊN QUỸ ĐẠO
    const updatedSample = trajectory.evaluateAt(move.currentDist);
    move.currentPos.x = updatedSample.x;
    move.currentPos.y = updatedSample.y;
    move.currentPos.z = updatedSample.z;
    move.currentHeading = updatedSample.heading;
    move.steerAngle = updatedSample.steerAngle;
    move.gear = updatedSample.gear;

    // 5. Cập nhật góc lăn bánh xe quanh trục X: ngược chiều nếu lùi (REVERSE)
    const gearDir = (updatedSample.gear === 'REVERSE' ? -1 : 1);
    move.wheelRotation += gearDir * (stepDist / PARKING_SPECS.WHEEL_RADIUS);

    // 6. KIỂM TRA ĐUÔI XE ĐÃ QUA VÙNG AN TOÀN BARIE CHƯA ĐỂ ĐÓNG CỔNG
    if ((entity.phase === 'PASSING_GATE' || entity.phase === 'EXITING_GATE') && !move.barrierCleared) {
      if (KinematicsEngine.hasClearedBarrier(move.currentPos.z, move.direction)) {
        move.barrierCleared = true;
        if (state.mode === 'HARDWARE') sendHardwareCommand('VEHICLE_CLEARED', { direction: move.direction });
        else this.closeBarrier();
      }
    }

    // 7. KIỂM TRA ĐẾN ĐÍCH QUỸ ĐẠO (Khoảng cách còn lại <= 0.06m là hoàn thành đoạn đường)
    if (remainingDist <= 0.06 || move.currentDist >= totalDist) {
      move.currentDist = totalDist;
      move.currentSpeed = 0;
      const finalSample = trajectory.evaluateAt(totalDist);
      move.currentPos.x = finalSample.x;
      move.currentPos.y = finalSample.y;
      move.currentPos.z = finalSample.z;
      move.currentHeading = finalSample.heading;
      move.steerAngle = finalSample.steerAngle;
      this.handlePathArrival(move);
    }
  }

  private handlePathArrival(move: VehicleMovementState) {
    const { entity } = move;

    if (entity.phase === 'APPROACHING_GATE') {
      entity.phase = 'WAITING_FOR_NFC';
      move.currentSpeed = 0;
      move.steerAngle = 0;
      state.currentStepDescription = `Xe [${entity.cardId}] đã dừng tại vạch STOP. Sẵn sàng quẹt thẻ NFC.`;
      addLog('GATE', `Xe [${entity.cardId}] đã dừng trước vạch STOP. Chờ quẹt thẻ NFC...`, 'INFO');

    } else if (entity.phase === 'PASSING_GATE') {
      if (!entity.targetSlot) return;

      // KIỂM TRA NGHIỆM THU NGHIÊM NGẶT: Sai số vị trí <= 0.1m, Sai số hướng <= 2°, Footprint nằm trọn trong ô
      const check = KinematicsEngine.checkFootprintInSlot(move.currentPos, move.currentHeading, entity.targetSlot);

      if (check.isInside) {
        entity.phase = 'PARKED';
        move.currentSpeed = 0;
        move.steerAngle = 0; // Trả thẳng lái khi đã đỗ xong

        state.slots[entity.targetSlot] = 'OCCUPIED';
        if (state.mode === 'HARDWARE') sendHardwareCommand('VEHICLE_PARKED', { card_id: entity.cardId, slot_id: entity.targetSlot });
        state.currentStepDescription = `Xe [${entity.cardId}] đã đỗ hoàn tất vào giữa ô ${entity.targetSlot}.`;
        addLog(
          'GATE',
          `Xe [${entity.cardId}] đã đỗ ngay ngắn vào ô [${entity.targetSlot}] (Sai số vị trí: ${(check.posError * 100).toFixed(1)}cm, Lệch góc: ${check.headingErrorDeg.toFixed(2)}°).`,
          'SUCCESS'
        );

        if (state.mode === 'SIMULATION') state.activeSessions.push({
          id: `sess_${Date.now()}`,
          cardId: entity.cardId,
          slotId: entity.targetSlot,
          entryTime: Date.now(),
          durationMinutes: 0,
          fee: 0,
          status: 'ACTIVE'
        });
      } else {
        // Nếu chưa đạt điều kiện pose, tiếp tục ép tốc độ thấp để hoàn tất căn chỉnh
        move.currentDist = Math.max(0, move.trajectory.totalLength - 0.02);
      }

    } else if (entity.phase === 'REVERSING_OUT') {
      // Đã kết thúc quỹ đạo lùi -> Dừng hẳn xe (v = 0), chuyển sang trạng thái tạm dừng đổi số (STOPPING_TO_SHIFT)
      if (!move.slotReleased && entity.targetSlot) {
        move.slotReleased = true;
        state.slots[entity.targetSlot] = 'VACANT';
        if (state.mode === 'HARDWARE') sendHardwareCommand('SLOT_CLEARED', { card_id: entity.cardId, slot_id: entity.targetSlot });
        addLog('SYS', `Xe [${entity.cardId}] đã lùi ra khỏi ô [${entity.targetSlot}]. Ô đỗ được giải phóng (Trống).`, 'INFO');
      }
      entity.phase = 'STOPPING_TO_SHIFT';
      move.shiftTimer = 0.6; // Dừng lại 0.6 giây để chuyển số an toàn
      move.currentSpeed = 0;
      state.currentStepDescription = `Xe [${entity.cardId}] đã dừng lại kết thúc số lùi. Đang chuyển sang số tiến...`;
      addLog('SYS', `Xe [${entity.cardId}] dừng hoàn toàn kết thúc số lùi (v=0), tạm dừng 0.6s để gài số tiến...`, 'INFO');

    } else if (entity.phase === 'DRIVING_TO_EXIT' || entity.phase === 'EXITING_SLOT') {
      entity.phase = 'WAITING_EXIT_NFC';
      move.currentSpeed = 0;
      move.steerAngle = 0;
      state.currentStepDescription = `Xe [${entity.cardId}] đã đến cổng ra. Bấm "Quẹt thẻ ra (Thanh toán)" để chốt cước.`;
      addLog('GATE', `Xe [${entity.cardId}] đã dừng hoàn toàn trước trạm thanh toán cổng ra. Chờ quẹt thẻ...`, 'INFO');

    } else if (entity.phase === 'EXITING_GATE') {
      entity.phase = 'DEPARTED';
      state.currentStepDescription = `Xe [${entity.cardId}] đã rời khỏi bãi xe an toàn.`;
      addLog('SYS', `Xe [${entity.cardId}] đã hoàn tất xuất bãi an toàn ra đại lộ đô thị.`, 'INFO');
    }

    notifyStateChange();
  }

  public getActiveMovements(): Map<string, VehicleMovementState> {
    return this.activeMovements;
  }
}

export const parkingController = new ParkingController();
