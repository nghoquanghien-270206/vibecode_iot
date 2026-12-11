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
  turnId?: string;
  gateCommandId?: string;
  preApprovedEntry?: boolean;

  // Animation quét thẻ RFID vào / ra tại đảo Cabin
  interactionStage?: 'IDLE' | 'WINDOW_DOWN' | 'REACHING' | 'TAKING' | 'RETRACTING' | 'WINDOW_UP' | 'REJECT_RETRACT';
  interactionTimer?: number;
  windowProgress: number;     // 0 = đóng kính, 1 = hạ kính hoàn toàn
  armProgress: number;        // 0 = trong xe, 1 = vươn ra máy/trụ
  cardSlideProgress: number;  // 0 = trong máy, 1 = trượt ra ngoài khe
  slotTargetProgress: number; // 0 = tay ở nút bấm, 1 = tay hạ xuống khe nhận thẻ
  cardHeldByDriver: boolean;  // true khi tài xế đã cầm thẻ
}

export class ParkingController {
  private activeMovements: Map<string, VehicleMovementState> = new Map();
  private movementIdCounter = 1;
  private handledCommands: Set<string> = new Set();
  private currentCabinTurnId: string = '';
  private pendingExitAssignment: { cardId: string; turnId: string; confirmed: boolean } | null = null;

  constructor() {
    // Khởi tạo bộ điều phối
  }

  // ==========================================
  // BƯỚC 1: YÊU CẦU "CHO XE ĐẾN CỔNG"
  // ==========================================
  public requestCarApproach(cardId: string = ''): boolean {
    if (state.floodLevel >= 2) {
      addLog('ALARM', 'Hầm ngập cấp 2! Barie làn vào đã khóa cứng, cấm xe mới xuống hầm.', 'DANGER');
      return false;
    }
    if (state.impactAlert) {
      addLog('ALARM', 'Trụ barie đang có cảnh báo va chạm MPU6050! Đã khóa quy trình tự động.', 'DANGER');
      return false;
    }
    if (state.emergency) {
      addLog('ALARM', 'Hệ thống đang trong tình trạng báo động khẩn cấp! Không thể điều xe vào.', 'DANGER');
      return false;
    }

    const existingAtGate = Array.from(this.activeMovements.values()).find(
      (m) => m.entity.phase === 'APPROACHING_GATE' || m.entity.phase === 'WAITING_FOR_NFC'
    );
    if (existingAtGate) {
      addLog('SYS', 'Đã có xe đang tiếp cận cổng hoặc đang chờ lấy thẻ. Vui lòng xử lý tuần tự.', 'WARNING');
      return false;
    }

    if (state.freeSlots <= 0) {
      addLog('NFC', 'Bãi xe hiện tại đã hết chỗ (0/4). Xe sẽ bị từ chối tại đầu đọc RF-IN.', 'WARNING');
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
      barrierCleared: false,
      interactionStage: 'IDLE',
      windowProgress: 0,
      armProgress: 0,
      cardSlideProgress: 0,
      slotTargetProgress: 0,
      cardHeldByDriver: false
    };

    this.activeMovements.set(vehicleId, movement);
    state.activeVehicles = Array.from(this.activeMovements.values()).map((m) => m.entity);
    state.currentStepDescription = cardId
      ? `Xe [${cardId}] đang đi thẳng làn vào (phải), chuẩn bị dừng trước vạch STOP tại đầu đọc RF-IN...`
      : 'Xe đang đi thẳng làn vào (phải), chuẩn bị dừng trước vạch STOP tại đầu đọc RF-IN...';
    
    addLog('SYS', cardId ? `Xe [${cardId}] xuất phát tiếp cận cổng bãi xe...` : 'Xe xuất phát tiếp cận cổng bãi xe...', 'INFO');
    notifyStateChange();
    return true;
  }

  // ==========================================
  // BƯỚC 2: TÀI XẾ LẤY THẺ RFID TẠI MÁY PHÁT THẺ
  // ==========================================
  public tapNfcCardAtGate(cardId?: string): boolean {
    if (state.emergency) {
      addLog('ALARM', 'Đang báo cháy! Thanh chắn đã mở sẵn để thoát hiểm.', 'DANGER');
      return false;
    }

    const waitingMovement = Array.from(this.activeMovements.values()).find(
      (m) => m.entity.phase === 'WAITING_FOR_NFC'
    );

    if (!waitingMovement) {
      addLog('NFC', 'Không có xe nào đang dừng trước vạch STOP cổng để lấy thẻ.', 'WARNING');
      return false;
    }

    if (state.mode === 'SIMULATION') {
      return this.handleSimulationNfcEntry(waitingMovement, cardId);
    } else {
      addLog('NFC', `[Gửi lệnh] Yêu cầu cấp thẻ RFID tự động gửi tới hệ thống để thẩm định...`, 'INFO');
      return true;
    }
  }

  private handleSimulationNfcEntry(movement: VehicleMovementState, cardId?: string): boolean {
    let assignedCard = cardId || movement.entity.cardId;
    if (!assignedCard) {
      const demoPool = ['CARD_VIP_01', 'CARD_CAR_02', 'CARD_CAR_03', 'CARD_CAR_04'];
      const activeCards = new Set(state.activeSessions.filter(s => s.status === 'ACTIVE').map(s => s.cardId));
      assignedCard = demoPool.find(c => !activeCards.has(c)) || 'CARD_VIP_01';
    }
    movement.entity.cardId = assignedCard;
    if (!movement.entity.plate) {
      const demoPlates: Record<string, string> = {
        CARD_VIP_01: '51F-888.01',
        CARD_CAR_02: '51G-234.56',
        CARD_CAR_03: '51H-678.90',
        CARD_CAR_04: '30A-123.45'
      };
      movement.entity.plate = demoPlates[assignedCard] || `51F-${Math.floor(100 + Math.random() * 899)}.${Math.floor(10 + Math.random() * 89)}`;
    }

    if (state.freeSlots <= 0) {
      movement.entity.phase = 'REJECTED';
      movement.interactionStage = 'WINDOW_DOWN';
      state.dispenserState.status = 'REJECTED';
      state.dispenserState.message = 'HẾT CHỖ (0/4)';
      state.currentStepDescription = `[TỪ CHỐI] BÃI ĐÃ ĐẦY (0/4). Cổng RF-IN không thể cấp lượt cho xe!`;
      addLog('NFC', `[TỪ CHỐI] Bãi xe đã kín chỗ (0/4)! Đầu đọc RF-IN từ chối, cổng khóa.`, 'DANGER');
      notifyStateChange();
      return false;
    }

    const targetSlot = (['A1', 'A2', 'B1', 'B2'] as SlotId[]).find(
      (s) => state.slots[s] === 'VACANT'
    );

    if (!targetSlot) {
      movement.entity.phase = 'REJECTED';
      movement.interactionStage = 'WINDOW_DOWN';
      state.dispenserState.status = 'REJECTED';
      state.dispenserState.message = 'HẾT Ô KHẢ DỤNG';
      return false;
    }

    state.slots[targetSlot] = 'APPROACHING';
    movement.entity.targetSlot = targetSlot;
    movement.interactionStage = 'WINDOW_DOWN';
    state.dispenserState.status = 'CARD_READY';
    state.dispenserState.message = 'ĐANG QUÉT THẺ RF-IN...';

    addLog('NFC', `Quét thẻ RF-IN [${assignedCard}] thành công -> Cấp quyền vào ô [${targetSlot}].`, 'SUCCESS');
    state.currentStepDescription = `Quét thẻ [${assignedCard}] thành công. Xe chuẩn bị qua Barie vào ô ${targetSlot}...`;
    notifyStateChange();
    return true;
  }

  // ==========================================
  // BƯỚC 3: YÊU CẦU XE RA BÃI (CHECK-OUT)
  // ==========================================
  private pickFreeSlotForDriver(): SlotId | null {
    const busyTargets = new Set(
      Array.from(this.activeMovements.values())
        .map((m) => m.entity.targetSlot)
        .filter((s): s is SlotId => Boolean(s))
    );
    return (
      (['A1', 'A2', 'B1', 'B2'] as SlotId[]).find(
        (s) => state.slots[s] === 'VACANT' && !busyTargets.has(s)
      ) || null
    );
  }

  public requestCarExit(slotId: SlotId): boolean {
    if (state.impactAlert) {
      addLog('ALARM', 'Trụ barie vừa chịu va chạm MPU6050! Đã khóa quy trình tự động chờ kiểm tra.', 'DANGER');
      return false;
    }
    if (state.emergency && state.floodLevel < 2) {
      addLog('ALARM', 'Đang báo cháy! Tất cả xe có thể tự do di tản qua barie đang mở.', 'DANGER');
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
    parkedMovement.interactionStage = 'IDLE';
    parkedMovement.windowProgress = 0;
    parkedMovement.armProgress = 0;
    parkedMovement.cardSlideProgress = 0;
    parkedMovement.slotTargetProgress = 0;
    parkedMovement.cardHeldByDriver = true;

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
    if (state.mode === 'HARDWARE') {
      if (this.pendingExitAssignment && !this.pendingExitAssignment.confirmed) {
        addLog('NFC', 'Cabin đang kết nối với ESP32 hoặc chưa có ACK gán lượt xe. Vui lòng chờ!', 'WARNING');
        return false;
      }
      return sendHardwareCommand('SCAN_NFC', {
        card_id: cardId,
        turn_id: exitWaitingMovement.turnId || this.currentCabinTurnId,
        direction: 'EXIT'
      });
    }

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

    state.exitTotemState.status = 'WAITING_PAYMENT';
    state.exitTotemState.fee = billing.fee;
    state.exitTotemState.message = `CƯỚC: ${billing.fee.toLocaleString('vi-VN')} Đ`;
    addLog('BILL', `Xe [${cardId}] QUÉT THẺ CABIN • Phí: ${billing.fee.toLocaleString('vi-VN')} VNĐ (Chờ xác nhận thu phí)`, 'INFO');
    state.currentStepDescription = `Đã quẹt thẻ ra. Cước phí: ${billing.fee.toLocaleString('vi-VN')} đ. Bấm "Xác nhận thu phí" để mở Barie.`;
    notifyStateChange();
    return true;
  }

  public confirmPayment(turnId?: string, cardId?: string): boolean {
    const exitWaitingMovement = Array.from(this.activeMovements.values()).find(
      (m) => m.entity.phase === 'WAITING_EXIT_NFC'
    );
    const targetCard = cardId || exitWaitingMovement?.entity.cardId;
    const targetTurn = turnId || exitWaitingMovement?.turnId || this.currentCabinTurnId;

    if (state.mode === 'HARDWARE') {
      if (!targetTurn) {
        addLog('BILL', 'Chưa có thông tin lượt thanh toán (turn_id) để xác nhận.', 'WARNING');
        return false;
      }
      addLog('BILL', `Gửi xác nhận thu tiền lượt [${targetTurn}] cho xe [${targetCard || ''}]...`, 'INFO');
      return sendHardwareCommand('CONFIRM_PAYMENT', {
        turn_id: targetTurn,
        card_id: targetCard,
        timestamp: Date.now()
      });
    }

    if (!exitWaitingMovement) {
      addLog('BILL', 'Không có xe nào đang chờ xuất bãi tại cabin.', 'WARNING');
      return false;
    }

    exitWaitingMovement.trajectory = KinematicsEngine.generateDepartureTrajectory();
    exitWaitingMovement.currentDist = 0;
    exitWaitingMovement.interactionStage = 'WINDOW_DOWN';
    exitWaitingMovement.cardHeldByDriver = true;
    state.exitTotemState.status = 'APPROVED';
    state.exitTotemState.message = 'ĐÃ THANH TOÁN - MỜI ĐI';
    addLog('BILL', `Xe [${targetCard || ''}] ĐÃ XÁC NHẬN THANH TOÁN -> Mở Barie làn ra xuất bãi.`, 'SUCCESS');
    state.currentStepDescription = 'Đã xác nhận thu tiền. Đang mở Barie làn ra để xe rời bãi...';
    this.openBarrier('OUT');
    notifyStateChange();
    return true;
  }

  // ==========================================
  // ĐIỀU KHIỂN CƠ CẤU 2 THANH CHẮN BARIE ĐỘC LẬP
  // ==========================================
  public openBarrier(lane: 'IN' | 'OUT' | 'BOTH' = 'BOTH') {
    if (state.impactAlert) {
      addLog('ALARM', 'Bỏ qua lệnh mở Barie: Hệ thống đang khóa cơ cấu do va chạm MPU6050 (Mức 1).', 'WARNING');
      return;
    }
    if (lane === 'IN' && state.floodLevel >= 2) {
      addLog('ALARM', 'Từ chối mở Barie làn vào: Đang ngập hầm cấp 2 (Interlock Mức 1).', 'WARNING');
      return;
    }

    let changed = false;
    if (lane === 'IN' || lane === 'BOTH') {
      if (state.barrierInState !== 'OPEN' && state.barrierInState !== 'OPENING' && state.floodLevel < 2) {
        state.barrierInState = 'OPENING';
        changed = true;
      }
    }
    if (lane === 'OUT' || lane === 'BOTH') {
      if (state.barrierOutState !== 'OPEN' && state.barrierOutState !== 'OPENING') {
        state.barrierOutState = 'OPENING';
        changed = true;
      }
    }
    if (changed) {
      if (!state.emergency) state.barrierState = 'OPENING';
      soundFx.playGateBeep();
      notifyStateChange();
    }
  }

  public closeBarrier(lane: 'IN' | 'OUT' | 'BOTH' = 'BOTH') {
    if (state.impactAlert) return;
    if (state.emergency && !(state.floodLevel >= 2 && lane === 'IN')) return;

    let changed = false;
    if (lane === 'IN' || lane === 'BOTH') {
      if (state.barrierInState !== 'CLOSED' && state.barrierInState !== 'CLOSING') {
        state.barrierInState = 'CLOSING';
        changed = true;
      }
    }
    if (lane === 'OUT' || lane === 'BOTH') {
      if (state.barrierOutState !== 'CLOSED' && state.barrierOutState !== 'CLOSING' && state.floodLevel < 2) {
        state.barrierOutState = 'CLOSING';
        changed = true;
      }
    }
    if (changed) {
      if (!state.emergency) state.barrierState = 'CLOSING';
      soundFx.playGateBeep();
      notifyStateChange();
    }
  }

  // ==========================================
  // XỬ LÝ KHẨN CẤP: CHÁY / KHÍ THẢI / NGẬP LỤT / VA CHẠM / MẤT ĐIỆN
  // ==========================================
  public triggerEmergency(
    source: 'TEST_FLAME' | 'TEST_GAS' | 'TEST_FLOOD' | 'TEST_IMPACT' | 'TEST_DARK' | 'HARDWARE',
    reason: string
  ) {
    state.emergency = true;
    state.fireAlert = (source === 'TEST_FLAME' || source === 'HARDWARE' || source === 'TEST_GAS');
    if (state.mode === 'SIMULATION' && state.fireAlert) {
      state.mq2Value = Math.max(state.mq2Value, 780);
      state.tempC = Math.max(state.tempC, 68.5);
      state.sprinklerActive = true;
      state.relays.firePump = true;
      state.relays.emgLight = true;
    }
    state.emergencyReason = reason;
    state.emergencySource = source;
    state.barrierState = 'EMERGENCY';
    state.barrierInState = 'EMERGENCY';
    state.barrierOutState = 'EMERGENCY';

    soundFx.startEmergencySiren();

    addLog('ALARM', `🚨 [BÁO ĐỘNG KHẨN CẤP] ${reason} -> Cưỡng chế mở toàn bộ Barie 90°!`, 'DANGER');
    state.currentStepDescription = `🚨 BÁO ĐỘNG KHẨN CẤP: ${reason}. Cổng Barie mở toang để thoát hiểm!`;
    notifyStateChange();
  }

  public triggerGasWarning(mq2: number = 640, tempC: number = 31.5) {
    state.gasAlert = true;
    state.mq2Value = mq2;
    state.tempC = tempC;
    state.relays.fan = true;
    state.relays.firePump = false;
    state.sprinklerActive = false;
    addLog('ALARM', `⚠️ [SENSOR FUSION] MQ-2 cao (${mq2} ppm) nhưng nhiệt độ bình thường (${tempC.toFixed(1)}°C) -> Bật Quạt hút R2, KHÔNG phun nước chữa cháy!`, 'WARNING');
    state.currentStepDescription = `⚠️ Cảnh báo khí thải/gas (${mq2} ppm, ${tempC.toFixed(1)}°C): Quạt hút thông gió R2 đang chạy (chống báo cháy giả).`;
    notifyStateChange();
  }

  public triggerFlood(level: 1 | 2, waterCm?: number) {
    state.floodLevel = level;
    state.waterLevelCm = waterCm ?? (level === 2 ? 55 : 28);
    state.relays.drainPump = true;

    if (level === 1) {
      addLog('ALARM', `💧 [NGẬP CẤP 1] Mực nước ${state.waterLevelCm} cm (≥ 20 cm) -> Tự động bật Bơm thoát nước R3.`, 'WARNING');
      state.currentStepDescription = `💧 Cảnh báo ngập nhẹ (${state.waterLevelCm} cm): Đã kích hoạt Bơm thoát nước R3.`;
      notifyStateChange();
      return;
    }

    // Cấp 2 (>= 45 cm): Khóa Barie vào, Mở toang Barie ra, giữ bơm R3 + bật đèn KC R4 + hú còi
    state.emergency = true;
    state.emergencySource = state.mode === 'HARDWARE' ? 'HARDWARE' : 'TEST_FLOOD';
    state.emergencyReason = `NGẬP LỤT HẦM CẤP 2 (${state.waterLevelCm} cm) — Khóa Barie Vào, Mở Barie Ra thoát hiểm & Bơm R3 tối đa!`;
    state.relays.emgLight = true;
    state.barrierState = 'EMERGENCY';
    state.barrierInState = 'CLOSING';
    state.barrierOutState = 'EMERGENCY';

    soundFx.startEmergencySiren();
    addLog('ALARM', `🌊 [NGẬP LỤT CẤP 2] Nước dâng ${state.waterLevelCm} cm! Khóa Barie Vào, Mở Barie Ra thoát hiểm, bật Bơm R3 + Đèn KC R4!`, 'DANGER');
    state.currentStepDescription = `🌊 NGẬP LỤT CẤP 2 (${state.waterLevelCm} cm): Cấm xe xuống hầm, mở Barie Ra cho xe thoát hiểm!`;
    notifyStateChange();
  }

  public triggerImpact(impactG: number = 3.2, tiltDeg: number = 26) {
    state.impactAlert = true;
    state.impactG = impactG;
    state.tiltDeg = tiltDeg;
    state.emergency = true;
    state.emergencySource = state.mode === 'HARDWARE' ? 'HARDWARE' : 'TEST_IMPACT';
    state.emergencyReason = `VA CHẠM TRỤ BARIE (${impactG.toFixed(1)}g / nghiêng ${tiltDeg.toFixed(0)}°) — Khóa cơ cấu Motor & Kích chụp Camera AI!`;
    state.relays.emgLight = true;
    state.barrierState = 'EMERGENCY';

    soundFx.startEmergencySiren();
    addLog('ALARM', `💥 [VA CHẠM MPU6050] Gia tốc ${impactG.toFixed(1)}g, góc nghiêng ${tiltDeg.toFixed(0)}°! Đóng băng Barie, bật Đèn KC R4 & gọi Camera AI chụp biển số!`, 'DANGER');
    state.currentStepDescription = `💥 VA CHẠM TRỤ BARIE (${impactG.toFixed(1)}g): Đã khóa motor tránh kẹp hỏng & ghi nhận sự cố!`;
    notifyStateChange();
  }

  public setDarkMode(isDark: boolean, lux?: number) {
    state.darkAlert = isDark;
    state.lux = lux ?? (isDark ? 8 : 120);
    state.relays.emgLight = isDark || state.emergency || state.floodLevel >= 2 || state.impactAlert;
    if (isDark) {
      addLog('SENSOR', `🌙 [MẤT ĐIỆN CHIẾU SÁNG] Cường độ sáng giảm còn ${state.lux} lux (< 20 lux) -> Tự động bật Đèn khẩn cấp R4!`, 'WARNING');
      state.currentStepDescription = `🌙 Hầm tối (${state.lux} lux): Đã tự động kích hoạt hệ thống Đèn chiếu sáng khẩn cấp & chỉ dẫn EXIT (R4).`;
    } else {
      addLog('SENSOR', `☀️ [ĐỦ ÁNH SÁNG] Cường độ sáng phục hồi (${state.lux} lux) -> Tắt chế độ tối.`, 'SUCCESS');
      if (!state.emergency) {
        state.currentStepDescription = 'Chiếu sáng hầm xe đã ổn định trở lại.';
      }
    }
    notifyStateChange();
  }

  public toggleSlotLock(slotId: SlotId): boolean {
    if (state.slots[slotId] === 'OCCUPIED' || state.slots[slotId] === 'APPROACHING') {
      addLog('SYS', `Không thể khóa bảo trì ô [${slotId}] vì đang có xe sử dụng.`, 'WARNING');
      return false;
    }
    const willLock = state.slots[slotId] !== 'LOCKED';
    state.slots[slotId] = willLock ? 'LOCKED' : 'VACANT';
    addLog('SYS', willLock ? `🔧 [BẢO TRÌ] Đã khóa ô đỗ [${slotId}] (LED Vàng).` : `✅ [BẢO TRÌ] Đã mở khóa ô đỗ [${slotId}] (Sẵn sàng đón xe).`, willLock ? 'WARNING' : 'SUCCESS');
    notifyStateChange();
    return true;
  }

  public resetEmergency(fromHardwareSync: boolean = false): boolean {
    const hasAnyAlert = state.emergency || state.fireAlert || state.gasAlert || state.floodLevel > 0 || state.impactAlert || state.darkAlert;
    if (!hasAnyAlert) return false;

    if (!fromHardwareSync && state.mode === 'HARDWARE' && state.fireAlert && state.mq2Value >= 500) {
      addLog('ALARM', 'Không thể hủy báo động: Nồng độ khói gas MQ-2 phần cứng vẫn vượt ngưỡng nguy hiểm!', 'WARNING');
      return false;
    }

    const wasEmergency = state.emergency;
    state.emergency = false;
    state.fireAlert = false;
    state.gasAlert = false;
    state.floodLevel = 0;
    if (!fromHardwareSync) {
      state.waterLevelCm = 0;
      state.impactG = 1.0;
      state.tiltDeg = 0;
    }
    state.impactAlert = false;
    state.sprinklerActive = false;
    state.relays.firePump = false;
    state.relays.fan = false;
    state.relays.drainPump = false;
    if (state.mode === 'SIMULATION') {
      state.mq2Value = 120;
      state.tempC = 28.0;
      state.darkAlert = false;
      state.lux = 120;
    } else if (state.lux >= 20) {
      state.darkAlert = false;
    }
    state.relays.emgLight = state.darkAlert;
    state.emergencyReason = '';
    state.emergencySource = 'NONE';
    if (wasEmergency) {
      const nextGateState = state.mode === 'HARDWARE' ? 'OPENING' : 'CLOSING';
      state.barrierState = nextGateState;
      state.barrierInState = nextGateState;
      state.barrierOutState = nextGateState;
    }

    soundFx.stopEmergencySiren();
    addLog('ALARM', 'Đã xác nhận an toàn. Hủy trạng thái khẩn cấp, khôi phục vận hành bình thường.', 'SUCCESS');
    state.currentStepDescription = 'Hệ thống an toàn. Đã khôi phục vận hành bình thường.';
    notifyStateChange();
    return true;
  }

  // ==========================================
  // PHẢN HỒI SỰ KIỆN TỪ ESP32 (HARDWARE MODE)
  // ==========================================
  public handleHardwareEvent(eventName: string, payload: any) {
    if (state.mode !== 'HARDWARE') return;

    if (eventName === 'ENTRY_PLATE_REQUIRED') {
      const cardId = payload.card_id || 'NFC_TAG';
      let movement = Array.from(this.activeMovements.values()).find(
        (m) => m.entity.phase === 'WAITING_FOR_NFC' || m.entity.phase === 'APPROACHING_GATE'
      );
      if (!movement) {
        this.requestCarApproach(cardId);
        movement = Array.from(this.activeMovements.values()).find(
          (m) => m.entity.phase === 'APPROACHING_GATE'
        );
      }
      if (movement) {
        movement.entity.cardId = cardId;
      }
      state.dispenserState.status = 'CARD_READY';
      state.dispenserState.message = 'CHỜ ẢNH BIỂN SỐ';
      state.currentStepDescription = `Đã quét thẻ [${cardId}]. Vui lòng Upload ảnh biển số hoặc nhập tay trên Node-RED để mở Barie Vào!`;
      addLog('NFC', `[RF-IN] Đã quét thẻ [${cardId}] — đang chờ Upload/nhập biển số trên Node-RED trước khi mở Barie Vào.`, 'INFO');
      notifyStateChange();
      return;
    } else if (eventName === 'ENTRY_CANCELLED') {
      const waiting = Array.from(this.activeMovements.values()).find(
        (m) => m.entity.phase === 'WAITING_FOR_NFC' || m.entity.phase === 'APPROACHING_GATE'
      );
      if (waiting) {
        waiting.entity.phase = 'REJECTED';
        waiting.interactionStage = 'WINDOW_DOWN';
      }
      state.dispenserState.status = 'IDLE';
      state.dispenserState.message = 'ĐÃ HỦY LƯỢT';
      state.currentStepDescription = 'Đã hủy lượt quét thẻ chờ biển số.';
      addLog('NFC', payload.reason || 'Đã hủy lượt quét thẻ chờ biển số.', 'WARNING');
      notifyStateChange();
      return;
    }

    if (eventName === 'NFC_ENTRY_APPROVED') {
      const cardId = payload.card_id || 'NFC_TAG';
      const cmdId = String(payload.commandId || payload.request_id || cardId);
      if (this.handledCommands.has(cmdId)) {
        console.warn(`[ENTRY] Bỏ qua NFC_ENTRY_APPROVED lặp cho lệnh: ${cmdId}`);
        return;
      }
      this.handledCommands.add(cmdId);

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
        const requestedSlot = payload.slot_id as SlotId;
        const slot = (['A1', 'A2', 'B1', 'B2'].includes(requestedSlot)
          ? requestedSlot
          : this.pickFreeSlotForDriver()) as SlotId | null;
        if (!slot) {
          addLog('NFC', `[RF-IN ĐƯỢC DUYỆT] Thẻ [${cardId}] mở cổng nhưng hiện chưa thấy ô đèn xanh trống trên mô hình 3D.`, 'WARNING');
          notifyStateChange();
          return;
        }
        movement.entity.cardId = cardId;
        if (payload.plate_formatted || payload.entry_plate || payload.plate) {
          movement.entity.plate = String(payload.plate_formatted || payload.entry_plate || payload.plate);
        }
        movement.gateCommandId = String(payload.gate_command_id || payload.commandId || payload.request_id || '');
        state.slots[slot] = 'APPROACHING';
        movement.entity.targetSlot = slot;
        state.dispenserState.status = 'CARD_READY';
        state.dispenserState.message = 'ĐÃ DUYỆT RF-IN';
        if (movement.entity.phase === 'WAITING_FOR_NFC') {
          movement.interactionStage = 'WINDOW_DOWN';
        } else {
          // Xe vừa được tạo tự động khi bấm nút RF-IN trên Wokwi: chạy thẳng tới cổng rồi mới quét thẻ & qua barie
          movement.preApprovedEntry = true;
        }
        addLog('NFC', `[RF-IN ĐƯỢC DUYỆT] Nhân viên quét & đưa thẻ [${cardId}] -> Mở cổng; tài xế tự chọn ô đèn xanh [${slot}] (cmd: ${movement.gateCommandId})`, 'SUCCESS');
        state.currentStepDescription = `Nhân viên Cabin đã quét & đưa thẻ [${cardId}] cho tài xế -> Mở Barie làn vào, xe tự lái vào ô đèn xanh ${slot}...`;
        if (typeof document !== 'undefined') {
          const cardPreviewNum = document.getElementById('preview-card-num');
          if (cardPreviewNum) cardPreviewNum.textContent = cardId;
        }
      }

    } else if (eventName === 'CARD_RECOVERED') {
      addLog('SYS', `[THU HỒI THẺ] ${payload.message || 'Đã thu hồi thẻ về kho rảnh'}`, 'SUCCESS');

    } else if (eventName === 'ENTRY_REQUEST_PENDING') {
      addLog('NFC', `Yêu cầu cấp thẻ xe [${payload.card_id || ''}] đang chờ ESP32 mở cổng...`, 'INFO');

    } else if (eventName === 'COMMAND_ACK') {
      const cmd = payload.command;
      const accepted = payload.accepted;
      state.lastControlAck = {
        command: String(cmd || 'UNKNOWN'),
        accepted: accepted !== false,
        reason: String(payload.reason || (accepted === false ? 'Bị chặn bởi Interlock' : 'Đã thực thi')),
        timestamp: Date.now()
      };
      if (cmd === 'SET_EXIT_UID') {
        if (accepted && payload.turn_id && this.pendingExitAssignment && payload.turn_id === this.pendingExitAssignment.turnId) {
          this.pendingExitAssignment.confirmed = true;
          this.currentCabinTurnId = payload.turn_id;
          state.exitTotemState.message = 'SẴN SÀNG QUÉT THẺ';
          state.currentStepDescription = `Cabin đã nhận diện xe [${this.pendingExitAssignment.cardId}]. Sẵn sàng quét thẻ RFID tại cabin.`;
          addLog('SYS', `Cabin xác nhận gán xe [${this.pendingExitAssignment.cardId}] (Lượt: ${payload.turn_id})`, 'SUCCESS');
        } else if (!accepted && payload.turn_id && this.pendingExitAssignment && payload.turn_id === this.pendingExitAssignment.turnId) {
          addLog('SYS', `ESP32 từ chối gán xe ra cabin: ${payload.card_id || ''}`, 'WARNING');
        }
      } else {
        addLog('SYS', `[ACK ${cmd}] ${state.lastControlAck.reason}`, accepted === false ? 'WARNING' : 'SUCCESS');
      }

    } else if (eventName === 'REQUEST_REJECTED') {
      const waiting = Array.from(this.activeMovements.values()).find(
        (m) => m.entity.phase === 'WAITING_FOR_NFC' || m.entity.phase === 'APPROACHING_GATE'
      );
      if (waiting) {
        waiting.entity.phase = 'REJECTED';
        waiting.interactionStage = 'WINDOW_DOWN';
      }
      soundFx.playNfcReject();
      state.dispenserState.status = 'REJECTED';
      state.dispenserState.message = payload.reason || 'BÃI ĐÃ ĐẦY - TỪ CHỐI';
      addLog('NFC', `[TỪ CHỐI] ${payload.reason || 'Yêu cầu bị từ chối'}`, 'WARNING');
      state.currentStepDescription = `[TỪ CHỐI] ${payload.reason || 'Yêu cầu bị từ chối'}`;

    } else if (eventName === 'NFC_REJECTED_FULL') {
      const waiting = Array.from(this.activeMovements.values()).find(
        (m) => m.entity.phase === 'WAITING_FOR_NFC'
      );
      if (waiting) {
        waiting.entity.phase = 'REJECTED';
        waiting.interactionStage = 'WINDOW_DOWN';
      }
      soundFx.playNfcReject();
      state.dispenserState.status = 'REJECTED';
      state.dispenserState.message = 'BÃI ĐÃ ĐẦY - TỪ CHỐI';
      addLog('NFC', `[ESP32 TỪ CHỐI] Bãi đã đầy (0/4)! Khóa cổng Barie.`, 'DANGER');
      state.currentStepDescription = '[ESP32 TỪ CHỐI] Bãi đã kín chỗ (0/4)! Cổng khóa.';

    } else if (eventName === 'PAYMENT_PENDING') {
      const fee = payload.fee || 0;
      state.exitTotemState.status = 'WAITING_PAYMENT';
      state.exitTotemState.fee = fee;
      if (payload.turn_id) this.currentCabinTurnId = payload.turn_id;
      state.exitTotemState.message = `CƯỚC: ${fee.toLocaleString('vi-VN')} Đ`;
      addLog('BILL', `[TÍNH PHÍ] Thẻ [${payload.card_id}] • Cước: ${fee.toLocaleString('vi-VN')} VNĐ (Lượt: ${payload.turn_id || ''})`, 'INFO');
      state.currentStepDescription = `Đã quét thẻ ra. Phí: ${fee.toLocaleString('vi-VN')} đ. Xác nhận thu phí trên Node-RED Dashboard để mở barie.`;

    } else if (eventName === 'EXIT_PAYMENT_CONFIRMED') {
      addLog('BILL', `[ĐÃ THU TIỀN] Thẻ [${payload.card_id}] • Đã xác nhận thu phí (Lượt: ${payload.turn_id || ''}) -> Đang mở Barie...`, 'SUCCESS');

    } else if (eventName === 'NFC_EXIT_APPROVED') {
      const cardId = payload.card_id;
      const fee = payload.fee || 0;
      soundFx.playNfcSuccess();
      addLog('BILL', `[ESP32 XUẤT BÃI] Thẻ [${cardId}] • Cước: ${fee.toLocaleString('vi-VN')} đ`, 'SUCCESS');
      
      const waitingExit = Array.from(this.activeMovements.values()).find(
        (m) => m.entity.phase === 'WAITING_EXIT_NFC' && m.entity.cardId === cardId
      );
      if (waitingExit) {
        waitingExit.gateCommandId = String(payload.gate_command_id || payload.commandId || payload.request_id || '');
        if (payload.turn_id) waitingExit.turnId = payload.turn_id;
        const session = state.activeSessions.find(s => s.cardId === cardId && s.status === 'ACTIVE');
        if (session) { session.status = 'COMPLETED'; session.fee = fee; session.exitTime = Date.now(); session.durationMinutes = payload.duration_min || 0; }
        waitingExit.trajectory = KinematicsEngine.generateDepartureTrajectory();
        waitingExit.currentDist = 0;
        waitingExit.interactionStage = 'WINDOW_DOWN';
      }

    } else if (eventName === 'BARRIER_OPENED') {
      const rawLane = String(payload.lane || payload.direction || '').toUpperCase();
      const lane: 'IN' | 'OUT' | 'BOTH' =
        rawLane === 'IN' || rawLane === 'ENTRY' ? 'IN' :
        rawLane === 'OUT' || rawLane === 'EXIT' ? 'OUT' : 'BOTH';
      this.openBarrier(lane);
    } else if (eventName === 'BARRIER_CLOSED') {
      const rawLane = String(payload.lane || payload.direction || '').toUpperCase();
      const lane: 'IN' | 'OUT' | 'BOTH' =
        rawLane === 'IN' || rawLane === 'ENTRY' ? 'IN' :
        rawLane === 'OUT' || rawLane === 'EXIT' ? 'OUT' : 'BOTH';
      this.closeBarrier(lane);
      if (lane !== 'IN' && this.pendingExitAssignment) {
        this.pendingExitAssignment = null;
        this.currentCabinTurnId = '';
      }
    } else if (eventName === 'EMERGENCY_ALERT') {
      const scenario = String(payload.scenario || 'FIRE').toUpperCase();
      if (scenario === 'FLOOD_L2') {
        this.triggerFlood(2, typeof payload.water_level_cm === 'number' ? payload.water_level_cm : Math.max(state.waterLevelCm, 50));
      } else if (scenario === 'IMPACT') {
        this.triggerImpact(
          typeof payload.impact_g === 'number' ? payload.impact_g : Math.max(state.impactG, 3.0),
          typeof payload.tilt_deg === 'number' ? payload.tilt_deg : Math.max(state.tiltDeg, 25)
        );
      } else {
        state.relays.firePump = true;
        state.relays.emgLight = true;
        this.triggerEmergency('HARDWARE', payload.cause || 'Cháy thật (Sensor Fusion MQ-2 + DHT22)');
      }
    } else if (eventName === 'EMERGENCY_RESOLVED') {
      this.resetEmergency(true);
    } else if (eventName === 'GAS_WARNING') {
      this.triggerGasWarning(
        typeof payload.mq2_val === 'number' ? payload.mq2_val : (typeof payload.mq2_value === 'number' ? payload.mq2_value : Math.max(state.mq2Value, 580)),
        typeof payload.temp_c === 'number' ? payload.temp_c : state.tempC
      );
    } else if (eventName === 'GAS_CLEARED') {
      state.gasAlert = false;
      state.relays.fan = false;
      addLog('SENSOR', 'Nồng độ khí thải MQ-2 đã giảm về mức an toàn. Quạt hút R2 tắt.', 'SUCCESS');
    } else if (eventName === 'FLOOD_WARNING') {
      this.triggerFlood(1, typeof payload.water_level_cm === 'number' ? payload.water_level_cm : 25);
    } else if (eventName === 'EMERGENCY_FLOOD') {
      this.triggerFlood(2, typeof payload.water_level_cm === 'number' ? payload.water_level_cm : 50);
    } else if (eventName === 'FLOOD_CLEARED') {
      state.floodLevel = 0;
      state.waterLevelCm = typeof payload.water_level_cm === 'number' ? payload.water_level_cm : 0;
      state.relays.drainPump = false;
      addLog('SENSOR', 'Mực nước hầm đã rút an toàn (< 10 cm). Tắt bơm thoát nước R3.', 'SUCCESS');
      if (state.emergency && !state.fireAlert && !state.impactAlert) {
        this.resetEmergency(true);
      }
    } else if (eventName === 'IMPACT_ALERT') {
      this.triggerImpact(
        typeof payload.impact_g === 'number' ? payload.impact_g : 3.0,
        typeof payload.tilt_deg === 'number' ? payload.tilt_deg : 25
      );
    } else if (eventName === 'DARK_ALERT') {
      this.setDarkMode(payload.dark !== false, typeof payload.lux === 'number' ? payload.lux : 8);
    } else if (eventName === 'DARK_CLEARED') {
      this.setDarkMode(false, typeof payload.lux === 'number' ? payload.lux : 120);
    } else if (eventName === 'SLOT_LOCK_UPDATED') {
      const slot = payload.slot_id as SlotId;
      if (['A1', 'A2', 'B1', 'B2'].includes(slot)) {
        if (payload.locked) {
          state.slots[slot] = 'LOCKED';
          addLog('SYS', `🔧 Ô [${slot}] đã được khóa bảo trì từ Dashboard.`, 'WARNING');
        } else if (state.slots[slot] === 'LOCKED') {
          state.slots[slot] = 'VACANT';
          addLog('SYS', `✅ Ô [${slot}] đã được mở khóa bảo trì.`, 'SUCCESS');
        }
      }
    } else if (eventName === 'PLATE_ASSIGNED') {
      const plate = String(payload.plate_formatted || payload.plate || '');
      const cardId = payload.card_id;
      const slotId = payload.slot_id;
      if (plate) {
        const move = Array.from(this.activeMovements.values()).find(
          (m) => (cardId && m.entity.cardId === cardId) || (slotId && m.entity.targetSlot === slotId)
        );
        if (move) move.entity.plate = plate;
        const sess = state.activeSessions.find(
          (s) => s.status === 'ACTIVE' && ((cardId && s.cardId === cardId) || (slotId && s.slotId === slotId))
        );
        if (sess) sess.entryPlate = plate;
        addLog('SYS', `📷 [AI BIỂN SỐ] Gán biển số [${plate}] cho xe [${cardId || slotId || ''}]`, 'SUCCESS');
      }
    } else if (eventName === 'PLATE_MISMATCH') {
      soundFx.playNfcReject();
      state.exitTotemState.message = 'BIỂN SỐ KHÔNG KHỚP!';
      addLog('ALARM', `🚫 [SAI BIỂN SỐ] Vào: ${payload.entry_plate || '?'} ≠ Ra: ${payload.exit_plate || '?'} -> Chặn xuất bãi, yêu cầu bảo vệ duyệt thủ công!`, 'DANGER');
      state.currentStepDescription = `🚫 BIỂN SỐ KHÔNG KHỚP (${payload.entry_plate || '?'} ≠ ${payload.exit_plate || '?'})! Cần bảo vệ xác minh.`;
    } else if (eventName === 'LOST_CARD_PROCESSED') {
      addLog('BILL', `🪪 [MẤT THẺ] Đã giải phóng xe [${payload.plate || payload.slot_id || ''}] thẻ [${payload.card_id || ''}]`, 'WARNING');
    }

    notifyStateChange();
  }

  // ==========================================
  // VÒNG LẶP ĐỘNG LỰC HỌC (UPDATE LOOP - DELTA TIME)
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
    // Mức 1 Va chạm MPU6050: Đóng băng cả 2 Barie tránh kẹp hỏng motor
    if (state.impactAlert) return;

    const openSpeed = state.emergency ? 140 : 65;
    const closeSpeed = 45;

    const stepGate = (
      gateState: 'CLOSED' | 'OPENING' | 'OPEN' | 'CLOSING' | 'EMERGENCY',
      angle: number,
      holdEmergencyOpen: boolean
    ): { nextState: 'CLOSED' | 'OPENING' | 'OPEN' | 'CLOSING' | 'EMERGENCY'; nextAngle: number } => {
      let nextState = gateState;
      let nextAngle = angle;
      if (gateState === 'OPENING' || gateState === 'EMERGENCY') {
        nextAngle += openSpeed * dt;
        if (nextAngle >= 90) {
          nextAngle = 90;
          if (!holdEmergencyOpen) nextState = 'OPEN';
        }
      } else if (gateState === 'CLOSING') {
        nextAngle -= closeSpeed * dt;
        if (nextAngle <= 0) {
          nextAngle = 0;
          nextState = 'CLOSED';
        }
      }
      return { nextState, nextAngle };
    };

    const inStep = stepGate(state.barrierInState, state.barrierInAngle, state.emergency && state.floodLevel < 2);
    state.barrierInState = inStep.nextState;
    state.barrierInAngle = inStep.nextAngle;

    const outStep = stepGate(state.barrierOutState, state.barrierOutAngle, state.emergency);
    state.barrierOutState = outStep.nextState;
    state.barrierOutAngle = outStep.nextAngle;

    // Giữ đồng bộ trường tổng hợp barrierCurrentAngle & barrierState cho tương thích ngược
    state.barrierCurrentAngle = Math.max(state.barrierInAngle, state.barrierOutAngle);
    if (state.emergency) {
      state.barrierState = 'EMERGENCY';
    } else if (state.barrierInState === 'OPENING' || state.barrierOutState === 'OPENING') {
      state.barrierState = 'OPENING';
    } else if (state.barrierInState === 'OPEN' || state.barrierOutState === 'OPEN') {
      state.barrierState = 'OPEN';
    } else if (state.barrierInState === 'CLOSING' || state.barrierOutState === 'CLOSING') {
      state.barrierState = 'CLOSING';
    } else {
      state.barrierState = 'CLOSED';
    }
  }

  private updateInteractionAnimation(move: VehicleMovementState, dt: number) {
    const stage = move.interactionStage;
    if (!stage || stage === 'IDLE') return;

    if (stage === 'WINDOW_DOWN') {
      move.windowProgress = Math.min(1, move.windowProgress + dt * 2.8);
      if (move.windowProgress >= 1) {
        move.interactionStage = 'REACHING';
      }
    } else if (stage === 'REACHING') {
      move.armProgress = Math.min(1, move.armProgress + dt * 2.2);
      move.slotTargetProgress = 0;
      if (move.armProgress >= 1) {
        if (move.direction === 'ENTRY') {
          if (move.entity.phase === 'REJECTED') {
            state.dispenserState.status = 'REJECTED';
            state.dispenserState.message = 'HẾT CHỖ (0/4) - TỪ CHỐI';
            soundFx.playNfcReject();
            move.interactionStage = 'REJECT_RETRACT';
          } else {
            // Quét/nhận thẻ trực tiếp tại đầu đọc RF-IN gắn đảo Cabin (không có máy phát thẻ tự động)
            state.dispenserState.status = 'CARD_READY';
            state.dispenserState.message = 'ĐANG QUÉT THẺ RF-IN...';
            soundFx.playNfcSuccess();
            move.interactionStage = 'TAKING';
            move.interactionTimer = 0.55;
          }
        } else {
          // Làn ra: đưa thẻ chạm đúng mặt đầu đọc sát cabin
          state.exitTotemState.status = 'WAITING_PAYMENT';
          state.exitTotemState.message = 'ĐANG QUÉT THẺ...';
          soundFx.playNfcSuccess();
          move.interactionStage = 'TAKING';
          move.interactionTimer = 0.65;
        }
      }
    } else if (stage === 'TAKING') {
      if (move.direction === 'ENTRY') {
        move.interactionTimer = (move.interactionTimer || 0) - dt;
        if (!move.cardHeldByDriver) {
          move.cardHeldByDriver = true;
          state.dispenserState.cardSlide = 0;
          if (state.mode === 'HARDWARE') {
            sendHardwareCommand('CONFIRM_CARD_DISPENSED', {
              event: 'CARD_DISPENSED',
              direction: 'ENTRY',
              request_id: move.gateCommandId || move.entity.cardId,
              gate_command_id: move.gateCommandId,
              card_id: move.entity.cardId,
              timestamp: Date.now()
            });
          }
        }
        if (move.interactionTimer <= 0) {
          state.dispenserState.status = 'IDLE';
          state.dispenserState.message = 'ĐÃ QUÉT THẺ RF-IN';
          move.interactionStage = 'RETRACTING';
        }
      } else {
        // Ra bãi: giữ thẻ chạm mặt đọc cho đến khi thanh toán xong
        move.interactionTimer = (move.interactionTimer || 0) - dt;
        if (move.interactionTimer <= 0) {
          move.cardHeldByDriver = false;
          state.exitTotemState.status = 'APPROVED';
          state.exitTotemState.message = 'ĐÃ THANH TOÁN - MỜI ĐI';
          soundFx.playNfcSuccess();
          move.interactionStage = 'RETRACTING';
        }
      }
    } else if (stage === 'RETRACTING') {
      move.armProgress = Math.max(0, move.armProgress - dt * 2.2);
      if (move.armProgress <= 0) {
        move.interactionStage = 'WINDOW_UP';
      }
    } else if (stage === 'WINDOW_UP') {
      move.windowProgress = Math.max(0, move.windowProgress - dt * 2.8);
      if (move.windowProgress <= 0) {
        move.interactionStage = 'IDLE';
        if (move.direction === 'ENTRY' && move.entity.phase !== 'REJECTED') {
          move.entity.phase = 'WAITING_GATE_OPEN';
          this.openBarrier('IN');
          state.currentStepDescription = `Thẻ hợp lệ. Đang nâng Barie làn vào để xe vào ô ${move.entity.targetSlot}...`;
          notifyStateChange();
        } else if (move.direction === 'EXIT') {
          move.entity.phase = 'WAITING_GATE_OPEN';
          this.openBarrier('OUT');
          state.currentStepDescription = 'Đã hoàn tất thanh toán. Đang nâng Barie làn ra để xe rời bãi...';
          notifyStateChange();
        }
      }
    } else if (stage === 'REJECT_RETRACT') {
      move.armProgress = Math.max(0, move.armProgress - dt * 2.2);
      if (move.armProgress <= 0) {
        move.windowProgress = Math.max(0, move.windowProgress - dt * 2.8);
        if (move.windowProgress <= 0) {
          move.interactionStage = 'IDLE';
          notifyStateChange();
        }
      }
    }
  }

  private updateVehiclePhysics(move: VehicleMovementState, dt: number) {
    const entity = move.entity;
    if (state.mode === 'HARDWARE' && !state.isHardwareActive) { move.currentSpeed = 0; return; }

    // Xử lý hoạt ảnh tài xế hạ kính, vươn tay lấy thẻ / trả thẻ
    if (move.interactionStage && move.interactionStage !== 'IDLE') {
      this.updateInteractionAnimation(move, dt);
    }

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
          entity.phase = 'DRIVING_TO_EXIT';
          move.trajectory = KinematicsEngine.generateDriveToExitTrajectory({
            ...move.currentPos,
            heading: move.currentHeading
          });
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
      const gateAngle = move.direction === 'ENTRY' ? state.barrierInAngle : state.barrierOutAngle;
      if (gateAngle >= 80) {
        if (move.direction === 'ENTRY' && entity.targetSlot) {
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

    // Kiểm tra giải phóng ô đỗ khi xe đang lùi ra
    if (entity.phase === 'REVERSING_OUT' && !move.slotReleased && entity.targetSlot) {
      if (KinematicsEngine.isFootprintCompletelyCleared(move.currentPos, move.currentHeading, entity.targetSlot)) {
        move.slotReleased = true;
        state.slots[entity.targetSlot] = 'VACANT';
        if (state.mode === 'HARDWARE') sendHardwareCommand('SLOT_CLEARED', { card_id: entity.cardId, slot_id: entity.targetSlot });
        addLog('SYS', `Toàn bộ thân xe [${entity.cardId}] đã rời khỏi ranh giới ô [${entity.targetSlot}]. Ô đỗ được giải phóng (Trống).`, 'INFO');
        notifyStateChange();
      }
    }

    // Tiến trình quỹ đạo
    const trajectory = move.trajectory;
    const totalDist = trajectory.totalLength;
    const remainingDist = Math.max(0, totalDist - move.currentDist);

    // Tính toán vận tốc mục tiêu
    const currentSample = trajectory.evaluateAt(move.currentDist);
    let targetSpeed = currentSample.speedLimit;

    if (remainingDist < 4.0) {
      const comfortStopSpeed = Math.sqrt(2 * PARKING_SPECS.COMFORT_STOP_DECEL * remainingDist);
      targetSpeed = Math.min(targetSpeed, Math.max(0.4, comfortStopSpeed));
    }

    if (move.currentSpeed < targetSpeed) {
      move.currentSpeed = Math.min(targetSpeed, move.currentSpeed + PARKING_SPECS.ACCELERATION * dt);
    } else {
      move.currentSpeed = Math.max(targetSpeed, move.currentSpeed - PARKING_SPECS.DECELERATION * dt);
    }

    const stepDist = move.currentSpeed * dt;
    move.currentDist = Math.min(totalDist, move.currentDist + stepDist);

    const updatedSample = trajectory.evaluateAt(move.currentDist);
    move.currentPos.x = updatedSample.x;
    move.currentPos.y = updatedSample.y;
    move.currentPos.z = updatedSample.z;
    move.currentHeading = updatedSample.heading;
    move.steerAngle = updatedSample.steerAngle;
    move.gear = updatedSample.gear;

    const gearDir = (updatedSample.gear === 'REVERSE' ? -1 : 1);
    move.wheelRotation += gearDir * (stepDist / PARKING_SPECS.WHEEL_RADIUS);

    // Kiểm tra xe đã qua cổng để đóng Barie an toàn
    if ((entity.phase === 'PASSING_GATE' || entity.phase === 'EXITING_GATE') && !move.barrierCleared) {
      if (KinematicsEngine.hasClearedBarrier(move.currentPos.z, move.direction)) {
        move.barrierCleared = true;
        if (state.mode === 'HARDWARE') {
          sendHardwareCommand('VEHICLE_CLEARED', {
            direction: move.direction,
            gate_command_id: move.gateCommandId || '',
            turn_id: move.turnId || '',
            source: '3D_VIRTUAL_SENSOR'
          });
        } else {
          this.closeBarrier(move.direction === 'ENTRY' ? 'IN' : 'OUT');
        }
      }
    }

    // Kiểm tra đến đích quỹ đạo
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
      if (move.preApprovedEntry) {
        move.preApprovedEntry = false;
        move.interactionStage = 'WINDOW_DOWN';
        state.dispenserState.status = 'CARD_READY';
        state.dispenserState.message = 'ĐÃ QUÉT THẺ CABIN';
        state.currentStepDescription = `Nhân viên Cabin đưa thẻ [${entity.cardId}] cho tài xế, đang mở Barie vào ô ${entity.targetSlot}...`;
      } else {
        state.dispenserState.status = 'IDLE';
        state.dispenserState.message = 'CHỜ NHÂN VIÊN QUÉT RF-IN';
        state.currentStepDescription = state.mode === 'HARDWARE'
          ? `Xe đã dừng trước cổng vào cạnh Cabin bảo vệ. Click đầu đọc RF-IN trên Wokwi -> Tap thẻ để nhân viên quét, đưa thẻ và mở Barie.`
          : `Xe [${entity.cardId}] đã dừng cạnh Cabin bảo vệ. Bấm "Quét thẻ RFID vào" để đưa thẻ và mở Barie.`;
        addLog('GATE', `Xe [${entity.cardId}] đã dừng trước vạch STOP cạnh cửa sổ Cabin làn vào.`, 'INFO');
      }
      notifyStateChange();

    } else if (entity.phase === 'PASSING_GATE') {
      if (!entity.targetSlot) return;

      const check = KinematicsEngine.checkFootprintInSlot(move.currentPos, move.currentHeading, entity.targetSlot);

      if (check.isInside) {
        entity.phase = 'PARKED';
        move.currentSpeed = 0;
        move.steerAngle = 0;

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
          entryPlate: entity.plate,
          entryTime: Date.now(),
          durationMinutes: 0,
          fee: 0,
          status: 'ACTIVE'
        });
      } else {
        move.currentDist = Math.max(0, move.trajectory.totalLength - 0.02);
      }

    } else if (entity.phase === 'REVERSING_OUT') {
      if (!move.slotReleased && entity.targetSlot) {
        move.slotReleased = true;
        state.slots[entity.targetSlot] = 'VACANT';
        if (state.mode === 'HARDWARE') sendHardwareCommand('SLOT_CLEARED', { card_id: entity.cardId, slot_id: entity.targetSlot });
        addLog('SYS', `Xe [${entity.cardId}] đã lùi ra khỏi ô [${entity.targetSlot}]. Ô đỗ được giải phóng (Trống).`, 'INFO');
      }
      entity.phase = 'STOPPING_TO_SHIFT';
      move.shiftTimer = 0.6;
      move.currentSpeed = 0;
      state.currentStepDescription = `Xe [${entity.cardId}] đã dừng lại kết thúc số lùi. Đang chuyển sang số tiến...`;
      addLog('SYS', `Xe [${entity.cardId}] dừng hoàn toàn kết thúc số lùi (v=0), tạm dừng 0.6s để gài số tiến...`, 'INFO');

    } else if (entity.phase === 'DRIVING_TO_EXIT' || entity.phase === 'EXITING_SLOT') {
      entity.phase = 'WAITING_EXIT_NFC';
      move.currentSpeed = 0;
      move.steerAngle = 0;
      const turnId = `turn-${entity.cardId}-${Date.now()}`;
      move.turnId = turnId;
      this.currentCabinTurnId = turnId;
      this.pendingExitAssignment = {
        cardId: entity.cardId,
        turnId: turnId,
        confirmed: false
      };
      state.exitTotemState.status = 'WAITING_CARD';
      state.exitTotemState.message = 'ĐANG KẾT NỐI CABIN...';
      state.currentStepDescription = `Xe [${entity.cardId}] đã dừng trước barie cổng ra sát cabin. Đang liên kết phiên với ESP32...`;
      addLog('GATE', `Xe [${entity.cardId}] dừng trước cabin làn ra. Khởi tạo phiên lượt: ${turnId}`, 'INFO');
      if (state.mode === 'HARDWARE') {
        sendHardwareCommand('SET_EXIT_UID', { card_id: entity.cardId, turn_id: turnId, timestamp: Date.now() });
      }
      notifyStateChange();

    } else if (entity.phase === 'EXITING_GATE') {
      entity.phase = 'DEPARTED';
      move.currentSpeed = 0;
      state.currentStepDescription = `Xe [${entity.cardId}] đã xuất bãi thành công. Hệ thống sẵn sàng cho lượt tiếp theo.`;
      addLog('GATE', `Xe [${entity.cardId}] đã rời khỏi bãi xe qua đường lớn. Phiên gửi xe kết thúc.`, 'SUCCESS');
      if (state.mode === 'HARDWARE') {
        sendHardwareCommand('CLEAR_EXIT_UID', { card_id: entity.cardId, turn_id: move.turnId || this.currentCabinTurnId });
      }
      this.pendingExitAssignment = null;
      this.currentCabinTurnId = '';
      notifyStateChange();
    }
  }

  public getActiveMovements(): Map<string, VehicleMovementState> {
    return this.activeMovements;
  }
}

export const parkingController = new ParkingController();
