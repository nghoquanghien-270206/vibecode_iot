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

  // Animation lấy thẻ / trả thẻ tài xế
  interactionStage?: 'IDLE' | 'WINDOW_DOWN' | 'REACHING' | 'PRESSING' | 'DISPENSING' | 'TAKING' | 'RETRACTING' | 'WINDOW_UP' | 'REJECT_RETRACT';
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
    if (state.emergency) {
      addLog('ALARM', 'Hệ thống đang trong tình trạng báo cháy khẩn cấp! Không thể điều xe vào.', 'DANGER');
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
      addLog('NFC', 'Bãi xe hiện tại đã hết chỗ (0/4). Xe sẽ bị từ chối tại máy phát thẻ.', 'WARNING');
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
      ? `Xe [${cardId}] đang di chuyển vào bãi, chuẩn bị dừng trước vạch STOP cạnh máy cấp thẻ RFID...`
      : 'Xe đang di chuyển vào bãi, chuẩn bị dừng trước vạch STOP cạnh máy cấp thẻ RFID...';
    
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

    if (state.freeSlots <= 0) {
      movement.entity.phase = 'REJECTED';
      movement.interactionStage = 'WINDOW_DOWN';
      state.dispenserState.status = 'PRESSING';
      state.dispenserState.message = 'ĐANG KIỂM TRA CHỖ...';
      state.currentStepDescription = `[TỪ CHỐI] BÃI ĐÃ ĐẦY (0/4). Máy không thể cấp thẻ cho xe!`;
      addLog('NFC', `[TỪ CHỐI] Bãi xe đã kín chỗ (0/4)! Máy phát thẻ từ chối cấp thẻ, cổng khóa.`, 'DANGER');
      notifyStateChange();
      return false;
    }

    const targetSlot = (['A1', 'A2', 'B1', 'B2'] as SlotId[]).find(
      (s) => state.slots[s] === 'VACANT'
    );

    if (!targetSlot) {
      movement.entity.phase = 'REJECTED';
      movement.interactionStage = 'WINDOW_DOWN';
      state.dispenserState.status = 'PRESSING';
      state.dispenserState.message = 'HẾT Ô KHẢ DỤNG';
      return false;
    }

    state.slots[targetSlot] = 'APPROACHING';
    movement.entity.targetSlot = targetSlot;
    movement.interactionStage = 'WINDOW_DOWN';
    state.dispenserState.status = 'PRESSING';
    state.dispenserState.message = 'ĐANG CẤP THẺ...';

    addLog('NFC', `Cấp thẻ [${assignedCard}] thành công -> Cấp quyền vào ô [${targetSlot}]. Tài xế đang lấy thẻ RFID...`, 'SUCCESS');
    state.currentStepDescription = `Cấp thẻ [${assignedCard}] thành công. Tài xế đang lấy thẻ và chuẩn bị vào ô ${targetSlot}...`;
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
    addLog('BILL', `Xe [${targetCard || ''}] ĐÃ XÁC NHẬN THANH TOÁN -> Mở Barie xuất bãi.`, 'SUCCESS');
    state.currentStepDescription = 'Đã xác nhận thu tiền. Đang mở Barie gập để xe rời bãi...';
    this.openBarrier();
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
        const slot = payload.slot_id as SlotId;
        if (!['A1', 'A2', 'B1', 'B2'].includes(slot)) return;
        movement.entity.cardId = cardId;
        movement.gateCommandId = String(payload.gate_command_id || payload.commandId || payload.request_id || '');
        state.slots[slot] = 'APPROACHING';
        movement.entity.targetSlot = slot;
        movement.interactionStage = 'WINDOW_DOWN';
        state.dispenserState.status = 'PRESSING';
        state.dispenserState.message = 'ĐANG CẤP THẺ...';
        addLog('NFC', `[CẤP THẺ THÀNH CÔNG] Thẻ [${cardId}] -> Mở cổng vào ô [${slot}] (cmd: ${movement.gateCommandId})`, 'SUCCESS');
        state.currentStepDescription = `Cấp thẻ [${cardId}] thành công. Xe chuẩn bị tiến vào ô ${slot}...`;
        const cardPreviewNum = document.getElementById('preview-card-num');
        if (cardPreviewNum) cardPreviewNum.textContent = cardId;
      }

    } else if (eventName === 'CARD_RECOVERED') {
      addLog('SYS', `[THU HỒI THẺ] ${payload.message || 'Đã thu hồi thẻ về kho rảnh'}`, 'SUCCESS');

    } else if (eventName === 'ENTRY_REQUEST_PENDING') {
      addLog('NFC', `Yêu cầu cấp thẻ xe [${payload.card_id || ''}] đang chờ ESP32 mở cổng...`, 'INFO');

    } else if (eventName === 'COMMAND_ACK') {
      const cmd = payload.command;
      const accepted = payload.accepted;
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
      state.currentStepDescription = `Đã quét thẻ ra. Phí: ${fee.toLocaleString('vi-VN')} đ. Bấm "Xác nhận thu phí" trên Web/Dashboard để mở barie.`;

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
      this.openBarrier();
    } else if (eventName === 'BARRIER_CLOSED') {
      this.closeBarrier();
      if (this.pendingExitAssignment) {
        this.pendingExitAssignment = null;
        this.currentCabinTurnId = '';
      }
    } else if (eventName === 'EMERGENCY_ALERT') {
      this.triggerEmergency('HARDWARE', payload.cause || 'Khói gas MQ-2 vượt ngưỡng');
    } else if (eventName === 'EMERGENCY_RESOLVED') {
      this.resetEmergency();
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
            // Chạm mặt nút bấm và giữ đủ lâu để người xem thấy rõ thao tác
            state.dispenserState.status = 'PRESSING';
            state.dispenserState.message = 'ĐANG BẤM NÚT LẤY THẺ...';
            soundFx.playGateBeep();
            move.interactionStage = 'PRESSING';
            move.interactionTimer = 0.65;
          }
        } else {
          // Làn ra: đưa thẻ chạm đúng mặt đầu đọc sát cabin
          state.exitTotemState.status = 'WAITING_PAYMENT';
          state.exitTotemState.message = 'ĐANG QUÉT THẺ...';
          soundFx.playNfcSuccess();
          move.interactionStage = 'TAKING';
          move.interactionTimer = 0.70;
        }
      }
    } else if (stage === 'PRESSING') {
      // Giữ bàn tay tiếp xúc mặt nút xanh trong 0.65s
      move.interactionTimer = (move.interactionTimer || 0) - dt;
      if (move.interactionTimer <= 0) {
        state.dispenserState.status = 'DISPENSING';
        state.dispenserState.message = 'ĐANG CẤP THẺ...';
        move.interactionStage = 'DISPENSING';
        move.cardSlideProgress = 0;
      }
    } else if (stage === 'DISPENSING') {
      // Thẻ RFID trượt ra từ khe nhả. Tay vẫn giữ gần nút, chưa hạ xuống khe
      move.cardSlideProgress = Math.min(1, move.cardSlideProgress + dt * 2.2);
      state.dispenserState.cardSlide = move.cardSlideProgress;
      if (move.cardSlideProgress >= 1) {
        state.dispenserState.status = 'CARD_READY';
        state.dispenserState.message = 'XIN MỜI NHẬN THẺ';
        soundFx.playNfcSuccess();
        move.interactionStage = 'TAKING';
        move.interactionTimer = 0.70;
      }
    } else if (stage === 'TAKING') {
      if (move.direction === 'ENTRY') {
        // Chỉ sau khi thẻ nhả hoàn toàn mới hạ tay từ nút xuống khe nhận thẻ
        move.slotTargetProgress = Math.min(1, move.slotTargetProgress + dt * 2.8);
        move.interactionTimer = (move.interactionTimer || 0) - dt;
        if (move.slotTargetProgress >= 0.75 && !move.cardHeldByDriver) {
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
          state.dispenserState.message = 'ĐÃ LẤY THẺ THÀNH CÔNG';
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
          this.openBarrier();
          state.currentStepDescription = `Thẻ hợp lệ. Đang nâng Barie gập để xe vào ô ${move.entity.targetSlot}...`;
          notifyStateChange();
        } else if (move.direction === 'EXIT') {
          move.entity.phase = 'WAITING_GATE_OPEN';
          this.openBarrier();
          state.currentStepDescription = 'Đã hoàn tất thanh toán. Đang nâng Barie gập để xe rời bãi...';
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
          this.closeBarrier();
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
      state.dispenserState.status = 'IDLE';
      state.dispenserState.message = 'BẤM NÚT ĐỂ LẤY THẺ';
      state.currentStepDescription = `Xe [${entity.cardId}] đã dừng tại máy cấp thẻ RFID làn vào. Nhấn "Lấy thẻ RFID" (hoặc bấm nút trên máy).`;
      addLog('GATE', `Xe [${entity.cardId}] đã dừng trước vạch STOP cạnh máy cấp thẻ RFID. Chờ lấy thẻ...`, 'INFO');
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
