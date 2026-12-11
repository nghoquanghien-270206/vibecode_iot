import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { state, notifyStateChange } from '../web/src/state';
import { ParkingController } from '../web/src/parkingController';

// =========================================================================
// TEST SUITE V2: KIỂM THỬ TOÀN BỘ TÍNH NĂNG NÂNG CẤP THEO REPORT MAIN.PDF
// Bao gồm: K08, K10, K11 (W12), K12, K13, K14 (F12), K20, K21, K22, K23,
//          K24 (W05), W10 (Telegram 60s cooldown), W14 (Dynamic Config),
//          Web 3D Dual Barriers + 4 Emergency Scenarios + Wokwi Circuit Check
// =========================================================================

console.log('--- BẮT ĐẦU TEST SUITE V2 (MAIN.PDF FULL COMPLIANCE) ---');

const flowsPath = path.resolve('nodered/flows.json');
const flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
const coreNode = flows.find((n: any) => n.id === 'parking_core');
assert.ok(coreNode && coreNode.func, 'parking_core phải tồn tại trong nodered/flows.json');

function createCoreRunner() {
  const store: Record<string, any> = {};
  const flowStore: Record<string, any> = {};
  const context = {
    get: (k: string) => store[k],
    set: (k: string, v: any) => { store[k] = v; }
  };
  const flow = {
    get: (k: string) => flowStore[k],
    set: (k: string, v: any) => { flowStore[k] = v; }
  };
  const fn = new Function('context', 'msg', 'flow', coreNode.func);
  return {
    dispatch: (msg: any) => fn(context, msg, flow),
    ctx: () => store['parking']
  };
}

function sendOnlineStatus(runner: ReturnType<typeof createCoreRunner>, overrides: Record<string, any> = {}) {
  return runner.dispatch({
    topic: 'hcmus/iot/smartparking/status',
    payload: {
      device_id: 'HCMUS_ESP32_SmartParking_Node',
      free_slots: 4,
      total_slots: 4,
      barrier_open: false,
      barrier_in_open: false,
      barrier_out_open: false,
      emergency: false,
      fire_alert: false,
      gas_alert: false,
      flood_level: 0,
      impact_alert: false,
      dark_alert: false,
      sprinkler_active: false,
      mq2_value: 120,
      temp_c: 28,
      humidity: 55,
      water_level_cm: 0,
      lux: 120,
      impact_g: 1.0,
      tilt_deg: 0,
      relays: { fire_pump: false, fan: false, drain_pump: false, emg_light: false },
      slots: { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'FREE' },
      ...overrides
    }
  });
}

// =========================================================================
// 1. K24 (W05): KHÓA / MỞ KHÓA BẢO TRÌ Ô ĐỖ
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);

  const [cmdLock, evtLock, , , , supaLock] = r.dispatch({
    topic: 'operator_lock_slot',
    payload: { command: 'LOCK_SLOT', slot_id: 'A1', locked: true, request_id: 'ctrl-lock-a1' }
  });
  assert.equal(cmdLock.payload.command, 'LOCK_SLOT');
  assert.equal(evtLock.payload.event, 'SLOT_LOCK_UPDATED');
  assert.equal(evtLock.payload.locked, true);
  assert.equal(supaLock.table, 'slot_monitoring');
  assert.equal(r.ctx().locked_slots.A1, true);

  // Yêu cầu xe vào -> khóa bảo trì 1 ô giảm usable_slots từ 4 xuống 3, không còn gán cứng slot_id A1/A2
  const [cmdEntry, , , dashAfterEntry] = r.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'req-lock-entry' }
  });
  assert.equal(cmdEntry.payload.command, 'APPROVE_ENTRY');
  assert.equal(cmdEntry.payload.slot_id, '', 'Không gán cứng ô đỗ A1-B2 từ cổng vào');
  assert.equal(dashAfterEntry.payload.capacity.usable_slots, 3, 'Khóa bảo trì A1 -> chỉ còn 3 ô vật lý khả dụng');
  assert.equal(dashAfterEntry.payload.capacity.available_slots, 2, '1 xe đang vào -> còn 2/3 chỗ trống');

  // Mở khóa A1
  const [cmdUnlock, evtUnlock] = r.dispatch({
    topic: 'operator_lock_slot',
    payload: { command: 'UNLOCK_SLOT', slot_id: 'A1', request_id: 'ctrl-unlock-a1' }
  });
  assert.equal(cmdUnlock.payload.command, 'UNLOCK_SLOT');
  assert.equal(evtUnlock.payload.locked, false);
  assert.equal(r.ctx().locked_slots.A1, false);
  console.log('  [OK] K24 (W05): Khóa/Mở khóa bảo trì ô đỗ loại trừ khỏi hàng đợi cấp chỗ');
}

// =========================================================================
// 2. K10 (W17/W18): ĐỐI CHIẾU BIỂN SỐ AI (LỆCH 1 KÝ TỰ CHẶN, FORCE OVERRIDE ĐƯỢC)
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);

  // Tạo phiên xe vào có biển số 51F-888.01
  r.ctx().sessions['CARD_VIP_01'] = { slot_id: 'A1', entry: Date.now() - 30 * 60000, entry_plate: '51F-888.01' };
  r.ctx().card_pool['CARD_VIP_01'] = 'IN_USE';

  // Xe ra quẹt thẻ kèm biển số lệch 1 ký tự (51F-888.02)
  const [cmdSwipe, evtSwipe] = r.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: {
      event: 'CARD_SWIPE_EXIT',
      command: 'SCAN_NFC',
      direction: 'EXIT',
      card_id: 'CARD_VIP_01',
      turn_id: 'turn-k10-01',
      exit_plate: '51F-888.02',
      request_id: 'req-exit-k10'
    }
  });
  assert.equal(cmdSwipe.payload.command, 'REJECT_EXIT', 'Phải gửi REJECT_EXIT khi lệch biển số');
  assert.equal(evtSwipe.payload.event, 'PAYMENT_PENDING');
  assert.equal(evtSwipe.payload.plate_mismatch, true);
  assert.equal(evtSwipe.payload.plate_edit_distance, 1);

  // Xác nhận thanh toán thường (không có force_override) -> BỊ CHẶN!
  const [cmdNorm, evtNorm] = r.dispatch({
    topic: 'operator_confirm',
    payload: { command: 'CONFIRM_PAYMENT', turn_id: 'turn-k10-01', request_id: 'conf-norm-k10' }
  });
  assert.equal(cmdNorm, null, 'Không được mở barie khi biển số lệch mà không có force_override');
  assert.equal(evtNorm.payload.event, 'REQUEST_REJECTED');

  // Xác nhận cưỡng bức của bảo vệ (force_override: true) -> CHO QUA!
  const [cmdForce, evtForce] = r.dispatch({
    topic: 'operator_confirm',
    payload: { command: 'CONFIRM_PAYMENT', turn_id: 'turn-k10-01', force_override: true, request_id: 'conf-force-k10' }
  });
  assert.equal(cmdForce.payload.command, 'APPROVE_EXIT');
  assert.equal(evtForce.payload.event, 'EXIT_PAYMENT_CONFIRMED');
  console.log('  [OK] K10 (W17/W18): Chặn xuất bãi khi lệch biển số (1 ký tự), cho phép duyệt cưỡng bức');
}

// =========================================================================
// 3. K11 (W12): XỬ LÝ MẤT THẺ RFID (TRA BIỂN SỐ, THU PHÍ + PHỤ THU, LƯU LỊCH SỬ)
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);
  r.ctx().sessions['CARD_CAR_02'] = { slot_id: 'B1', entry: Date.now() - 90 * 60000, entry_plate: '51G-234.56' };
  r.ctx().card_pool['CARD_CAR_02'] = 'IN_USE';

  const [cmdLost, evtLost, , , , supaLost] = r.dispatch({
    topic: 'operator_lost_card',
    payload: {
      command: 'HANDLE_LOST_CARD',
      plate: '51G-234.56',
      penalty_fee: 50000,
      reason: 'Khách làm rơi thẻ, đã kiểm tra CCCD & cà vẹt'
    }
  });
  assert.equal(cmdLost.payload.command, 'APPROVE_EXIT');
  assert.equal(evtLost.payload.event, 'LOST_CARD_PROCESSED');
  assert.equal(evtLost.payload.card_id, 'CARD_CAR_02');
  // 90 phút = 10 phút miễn phí + 80 phút (2 block = 50.000) + 50.000 phụ thu = 100.000 đ
  assert.equal(evtLost.payload.fee, 100000);
  assert.equal(r.ctx().sessions['CARD_CAR_02'], undefined, 'Phiên phải được đóng');
  assert.equal(r.ctx().card_pool['CARD_CAR_02'], 'NEEDS_RECOVERY', 'Thẻ mất phải khóa ở trạng thái NEEDS_RECOVERY');
  assert.equal(r.ctx().history[0].payment_status, 'LOST_CARD_RELEASED');
  assert.equal(supaLost.table, 'parking_sessions');
  console.log('  [OK] K11 (W12): Xử lý mất thẻ theo biển số, tính phụ thu & đánh dấu NEEDS_RECOVERY');
}

// =========================================================================
// 4. K12, K13, K20, K21, K22, K23 & W10: 4 KỊCH BẢN KHẨN CẤP + COOLDOWN TELEGRAM 60s
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);

  // K12: Khí thải / Gas (MQ-2 cao, nhiệt độ thường) -> KHÔNG báo cháy, gửi Telegram 1 lần
  const [, , , , tgGas1] = r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'GAS_WARNING', cause: 'MQ-2 = 620 ADC, T = 30°C' }
  });
  assert.equal(r.ctx().gasAlert, true);
  assert.equal(r.ctx().fireAlert, false);
  assert.equal(r.ctx().emergency, false);
  assert.ok(tgGas1 && tgGas1.alert_key === 'GAS', 'Phải gửi cảnh báo Telegram lần đầu cho GAS');

  // W10: Lặp lại GAS_WARNING trong < 60 giây -> Cooldown chặn spam Telegram!
  const [, , , , tgGas2] = r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'GAS_WARNING', cause: 'Lặp sau 5 giây' }
  });
  assert.equal(tgGas2, null, 'W10: Phải chống spam Telegram trong vòng 60s cho cùng loại sự cố');

  // K20: Ngập lụt Cấp 1 (>= 20cm) -> cảnh báo vàng + Telegram FLOOD_L1, xe vào vẫn được
  const [, , , , tgFlood1] = r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'FLOOD_WARNING', water_level_cm: 25 }
  });
  assert.equal(r.ctx().floodLevel, 1);
  assert.ok(tgFlood1 && tgFlood1.alert_key === 'FLOOD_L1', 'Loại sự cố khác phải gửi Telegram ngay không bị chặn');

  // K21: Ngập lụt Cấp 2 (>= 45cm) -> khóa barie vào (chặn ENTRY), cho phép EXIT thoát hiểm!
  r.ctx().sessions['CARD_CAR_03'] = { slot_id: 'A2', entry: Date.now() - 5 * 60000 };
  r.ctx().card_pool['CARD_CAR_03'] = 'IN_USE';
  const [, , , , tgFlood2] = r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'EMERGENCY_FLOOD', water_level_cm: 52 }
  });
  assert.equal(r.ctx().floodLevel, 2);
  assert.equal(r.ctx().emergency, true);
  assert.ok(tgFlood2 && tgFlood2.alert_key === 'FLOOD_L2');

  const [cmdBlockedEntry, evtBlockedEntry] = r.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'req-flood-in' }
  });
  assert.equal(cmdBlockedEntry.payload.command, 'REJECT_ENTRY');
  assert.equal(cmdBlockedEntry.payload.reason, 'NGAP HAM CAP 2');
  assert.equal(evtBlockedEntry.payload.event, 'REQUEST_REJECTED');

  // Xe trong hầm vẫn được phép quẹt thẻ thoát hiểm ở làn ra!
  const [, evtEvacExit] = r.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: { event: 'CARD_SWIPE_EXIT', command: 'SCAN_NFC', direction: 'EXIT', card_id: 'CARD_CAR_03', turn_id: 'turn-evac-01', request_id: 'req-flood-out' }
  });
  assert.equal(evtEvacExit.payload.event, 'PAYMENT_PENDING', 'Ngập cấp 2 vẫn cho phép xe trong hầm xử lý thoát ra');

  // K22: Va chạm trụ Barie (MPU6050) -> Telegram + Output 6 kích Camera AI chụp biển số!
  const [, , , , tgImpact, , aiTrig] = r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'IMPACT_ALERT', impact_g: 3.4, tilt_deg: 27 }
  });
  assert.equal(r.ctx().impactAlert, true);
  assert.ok(tgImpact && tgImpact.alert_key === 'IMPACT');
  assert.ok(aiTrig && aiTrig.payload.trigger === 'IMPACT_ALERT', 'K22: Va chạm phải kích Output 6 gọi Camera AI');

  // K23: Mất điện hầm tối (LDR < 20 lux)
  r.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'DARK_ALERT', lux: 6 } });
  assert.equal(r.ctx().darkAlert, true);

  // K13: Khôi phục an toàn
  r.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'EMERGENCY_RESOLVED' } });
  assert.equal(r.ctx().emergency, false);
  assert.equal(r.ctx().floodLevel, 0);
  assert.equal(r.ctx().impactAlert, false);
  console.log('  [OK] K12/K13/K20/K21/K22/K23 & W10: 4 kịch bản khẩn cấp + AI trigger + Telegram 60s cooldown');
}

// =========================================================================
// 5. K14 (F12) & W14: REMOTE CONTROL OUTPUT + COMMAND_ACK + CẤU HÌNH ĐỘNG
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);

  // W09 / F12: Bật quạt hút từ xa & nhận COMMAND_ACK từ ESP32
  const [cmdFan] = r.dispatch({
    topic: 'operator_control',
    payload: { command: 'SET_FAN', state: true, request_id: 'ctrl-fan-01' }
  });
  assert.equal(cmdFan.payload.command, 'SET_FAN');
  assert.equal(r.ctx().last_control_ack.accepted, null);

  r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'COMMAND_ACK', command: 'SET_FAN', request_id: 'ctrl-fan-01', accepted: true, reason: 'Relay 2 Quạt hút ON' }
  });
  assert.equal(r.ctx().last_control_ack.accepted, true);
  assert.equal(r.ctx().control_ack_log.length, 1);

  // ESP32 từ chối lệnh do Interlock Mức 1
  r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'COMMAND_ACK', command: 'MANUAL_GATE', request_id: 'ctrl-gate-02', accepted: false, reason: 'Blocked by Flood L2 Interlock' }
  });
  assert.equal(r.ctx().last_control_ack.accepted, false);
  assert.equal(r.ctx().control_ack_log.length, 2);

  // W14: Cập nhật biểu phí động (30.000 đ/h, 5 phút miễn phí) & đồng bộ ngưỡng xuống ESP32
  const [cmdCfg, evtCfg] = r.dispatch({
    topic: 'operator_config',
    payload: {
      command: 'UPDATE_CONFIG',
      fee_per_hour: 30000,
      free_minutes: 5,
      mq2_threshold: 450,
      temp_fire_c: 58,
      flood_l1_cm: 18,
      flood_l2_cm: 42,
      lux_threshold: 25
    }
  });
  assert.equal(cmdCfg.payload.command, 'UPDATE_CONFIG');
  assert.equal(cmdCfg.payload.mq2_threshold, 450);
  assert.equal(evtCfg.payload.event, 'CONFIG_UPDATED');

  // Kiểm tra tính phí áp dụng ngay đơn giá mới: 70 phút (5p miễn phí + 65p = 2 block * 30.000 = 60.000 đ)
  r.ctx().sessions['CARD_CAR_04'] = { slot_id: 'B2', entry: Date.now() - 70 * 60000 };
  r.ctx().card_pool['CARD_CAR_04'] = 'IN_USE';
  const [, evtNewFee] = r.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: { event: 'CARD_SWIPE_EXIT', command: 'SCAN_NFC', direction: 'EXIT', card_id: 'CARD_CAR_04', turn_id: 'turn-w14-01' }
  });
  assert.equal(evtNewFee.payload.fee, 60000, 'W14: Biểu phí động mới phải có hiệu lực ngay lập tức');
  console.log('  [OK] K14 (F12) & W14: Control Output ACK Interlock & Cấu hình biểu phí/ngưỡng động');
}

// =========================================================================
// 6. WEB 3D PARKINGCONTROLLER: 2 BARIE ĐỘC LẬP, SENSOR FUSION, FLOOD L2, IMPACT FREEZE, LOCKED SLOT, PLATE
// =========================================================================
{
  state.mode = 'SIMULATION';
  state.emergency = false;
  state.fireAlert = false;
  state.gasAlert = false;
  state.floodLevel = 0;
  state.waterLevelCm = 0;
  state.impactAlert = false;
  state.darkAlert = false;
  state.slots = { A1: 'VACANT', A2: 'VACANT', B1: 'VACANT', B2: 'VACANT' };
  state.barrierInState = 'CLOSED';
  state.barrierOutState = 'CLOSED';
  state.barrierInAngle = 0;
  state.barrierOutAngle = 0;
  state.relays = { firePump: false, fan: false, drainPump: false, emgLight: false };
  notifyStateChange();

  const ctrl = new ParkingController();

  // Khóa bảo trì A1 giảm freeSlots còn 3
  assert.equal(ctrl.toggleSlotLock('A1'), true);
  assert.equal(state.slots.A1, 'LOCKED');
  assert.equal(state.freeSlots, 3);
  assert.equal(ctrl.toggleSlotLock('A1'), true);
  assert.equal(state.freeSlots, 4);

  // K12: Sensor Fusion Gas -> Quạt R2 ON, KHÔNG bật bơm cháy R1 / sprinkler
  ctrl.triggerGasWarning(650, 31.0);
  assert.equal(state.gasAlert, true);
  assert.equal(state.relays.fan, true);
  assert.equal(state.relays.firePump, false);
  assert.equal(state.sprinklerActive, false);
  assert.equal(state.emergency, false);

  // K21: Ngập Cấp 2 -> Khóa Barie Vào (0°), Mở Barie Ra (90°), Bơm R3 ON, cấm requestCarApproach
  state.barrierInAngle = 45;
  ctrl.triggerFlood(2, 55);
  for (let i = 0; i < 40; i++) ctrl.update(0.05);
  assert.equal(state.barrierInAngle, 0, 'Ngập cấp 2 phải đóng chặt Barie làn vào về 0°');
  assert.equal(state.barrierOutAngle, 90, 'Ngập cấp 2 phải mở toang Barie làn ra lên 90°');
  assert.equal(state.relays.drainPump, true);
  assert.equal(ctrl.requestCarApproach('CARD_VIP_01'), false, 'Ngập cấp 2 phải cấm xe mới vào hầm');

  // K22: Va chạm MPU6050 -> Đóng băng góc cả 2 Barie (không dịch chuyển dù update() chạy)
  ctrl.resetEmergency();
  state.barrierInState = 'OPENING';
  state.barrierInAngle = 35;
  state.barrierOutAngle = 20;
  ctrl.triggerImpact(3.3, 28);
  for (let i = 0; i < 20; i++) ctrl.update(0.05);
  assert.equal(state.barrierInAngle, 35, 'MPU6050 va chạm phải đóng băng Barie làn vào');
  assert.equal(state.barrierOutAngle, 20, 'MPU6050 va chạm phải đóng băng Barie làn ra');
  assert.equal(state.relays.emgLight, true);

  // K23: Mất điện hầm tối LDR -> Đèn khẩn cấp R4 ON
  ctrl.resetEmergency();
  ctrl.setDarkMode(true, 8);
  assert.equal(state.darkAlert, true);
  assert.equal(state.relays.emgLight, true);

  // K08: Nhận sự kiện PLATE_ASSIGNED ở HARDWARE mode gắn biển số lên xe 3D
  ctrl.resetEmergency();
  state.mode = 'HARDWARE';
  state.brokerConnected = true;
  state.lastHardwareTelemetryTime = Date.now();
  notifyStateChange();
  ctrl.handleHardwareEvent('NFC_ENTRY_APPROVED', {
    card_id: 'CARD_VIP_01',
    slot_id: 'A1',
    gate_command_id: 'cmd-k08-1',
    entry_plate: '51F-888.01'
  });
  const spawned = Array.from(ctrl.getActiveMovements().values()).find(m => m.entity.cardId === 'CARD_VIP_01');
  assert.ok(spawned, 'Phải tạo xe 3D khi nhận NFC_ENTRY_APPROVED');
  assert.equal(spawned.entity.plate, '51F-888.01');
  ctrl.handleHardwareEvent('PLATE_ASSIGNED', { card_id: 'CARD_VIP_01', plate_formatted: '51F-999.99' });
  assert.equal(spawned.entity.plate, '51F-999.99');
  console.log('  [OK] Web 3D ParkingController: 2 Barie độc lập, Sensor Fusion, Flood L2, MPU Freeze, LDR, Slot Lock, Roof Plate');
}

// =========================================================================
// 7. KIỂM TRA TÍNH TOÀN VẸN MẠCH WOKWI V2 (FIRMWARE/DIAGRAM.JSON)
// =========================================================================
{
  const diagramPath = path.resolve('firmware/diagram.json');
  const diagram = JSON.parse(fs.readFileSync(diagramPath, 'utf8'));
  const partIds = new Set(diagram.parts.map((p: any) => p.id));
  partIds.add('$serialMonitor'); // Built-in Wokwi virtual serial monitor
  const countType = (t: string) => diagram.parts.filter((p: any) => p.type === t).length;

  assert.equal(countType('wokwi-hc-sr04'), 9, 'Phải có đúng 9 HC-SR04 (4 ô + 4 cổng + 1 hố ga)');
  assert.equal(countType('wokwi-servo'), 2, 'Phải có 2 Servo barie độc lập');
  assert.equal(countType('wokwi-relay-module'), 4, 'Phải có 4 Relay Control Output');
  assert.equal(countType('wokwi-neopixel'), 4, 'Phải có 4 NeoPixel RGB cho 4 ô đỗ');
  assert.equal(countType('wokwi-gas-sensor'), 1, 'Phải có cảm biến khói/gas MQ-2');
  assert.equal(countType('wokwi-dht22'), 1, 'Phải có cảm biến nhiệt độ/độ ẩm DHT22');
  assert.equal(countType('wokwi-mpu6050'), 1, 'Phải có gia tốc kế MPU6050');
  assert.equal(countType('wokwi-photoresistor-sensor'), 1, 'Phải có quang trở LDR');
  assert.equal(countType('wokwi-74hc595'), 1, 'Phải có IC mở rộng ngõ ra 74HC595');
  assert.equal(countType('board-mfrc522'), 2, 'Phải có 2 đầu đọc RFID thật MFRC522 riêng cho làn Vào/Ra');
  assert.equal(countType('wokwi-breadboard-half'), 1, 'Phải có 1 breadboard bb_bus chia nguồn 3.3V và bus I2C/SPI/RST giống mạch thật');
  assert.equal(countType('wokwi-gate-or-2'), 6, 'Phải có 6 cổng OR gom 9 chân ECHO siêu âm về 3 kênh ngắt');
  assert.equal(countType('wokwi-text'), 0, 'Sơ đồ Wokwi không còn chữ wokwi-text gây rối');

  const connStrs = diagram.connections.map((c: any) => `${c[0]}<->${c[1]}`);
  const hasEdge = (a: string, b: string) =>
    connStrs.includes(`${a}<->${b}`) || connStrs.includes(`${b}<->${a}`);
  assert.ok(hasEdge('esp:5', 'rfid_in:SDA'), 'RF-IN phải nối CS/SDA về GPIO5');
  assert.ok(hasEdge('esp:17', 'rfid_out:SDA'), 'RF-OUT phải nối CS/SDA về GPIO17');

  // Mỗi chân ESP32 tối đa 1 dây nối (không cắm chồng nhiều dây vào 1 chân ESP32)
  const espPinCounts: Record<string, number> = {};
  for (const [a, b] of diagram.connections) {
    if (String(a).startsWith('esp:')) espPinCounts[a] = (espPinCounts[a] || 0) + 1;
    if (String(b).startsWith('esp:')) espPinCounts[b] = (espPinCounts[b] || 0) + 1;
  }
  for (const [pin, cnt] of Object.entries(espPinCounts)) {
    assert.equal(cnt, 1, `Chân ${pin} bị nối ${cnt} dây thay vì qua breadboard!`);
  }

  // Duyệt mạch liên thông cả bên trong breadboard bb_bus (tp, tn, bp, bn, Nt, Nb)
  const adj: Record<string, Set<string>> = {};
  const addLink = (u: string, v: string) => {
    (adj[u] ||= new Set()).add(v);
    (adj[v] ||= new Set()).add(u);
  };
  const bbStripGroup = (pinName: string): string | null => {
    if (/^(tp|tn|bp|bn)\./.test(pinName)) return `bb_bus:${pinName.split('.')[0]}`;
    const m = /^(\d+[tb])\./.exec(pinName);
    return m ? `bb_bus:${m[1]}` : null;
  };
  for (const [a, b] of diagram.connections) {
    addLink(a, b);
    for (const ep of [a, b]) {
      if (String(ep).startsWith('bb_bus:')) {
        const grp = bbStripGroup(String(ep).slice(7));
        if (grp) addLink(ep, grp);
      }
    }
  }
  const isNetConnected = (start: string, target: string) => {
    const seen = new Set([start]);
    const q = [start];
    while (q.length > 0) {
      const u = q.shift()!;
      if (u === target) return true;
      for (const v of adj[u] || []) if (!seen.has(v)) { seen.add(v); q.push(v); }
    }
    return false;
  };
  assert.ok(isNetConnected('esp:12', 'rfid_in:RST'), 'rfid_in:RST phải nối về esp:12 qua breadboard');
  assert.ok(isNetConnected('esp:12', 'rfid_out:RST'), 'rfid_out:RST phải nối về esp:12 qua breadboard');
  assert.ok(isNetConnected('esp:3V3', 'rfid_in:3.3V'), 'rfid_in:3.3V phải nhận nguồn 3.3V qua thanh nguồn breadboard');
  assert.ok(isNetConnected('esp:3V3', 'rfid_out:3.3V'), 'rfid_out:3.3V phải nhận nguồn 3.3V qua thanh nguồn breadboard');

  for (const id of ['rfid_in', 'rfid_out']) {
    const rf = diagram.parts.find((p: any) => p.id === id);
    assert.notEqual(rf?.attrs?.uid, '01020304', `${id} không được giữ chuỗi uid thiếu dấu hai chấm "01020304"`);
  }

  for (const conn of diagram.connections) {
    const a = String(conn[0]).split(':')[0];
    const b = String(conn[1]).split(':')[0];
    assert.ok(partIds.has(a), `Dây nối trỏ tới linh kiện không tồn tại: ${a}`);
    assert.ok(partIds.has(b), `Dây nối trỏ tới linh kiện không tồn tại: ${b}`);
  }
  console.log(`  [OK] Wokwi Circuit V2: ${diagram.parts.length} linh kiện, ${diagram.connections.length} kết nối hợp lệ 100%`);
}

// =========================================================================
// 8. HỒI QUY: TẮT BÁO ĐỘNG, ĐỒNG BỘ CẢM BIẾN CỔNG, KHÔNG GHI ĐÈ SCENARIO, DASHBOARD THUẦN QUẢN LÝ
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r, {
    gate_sensors: { us_i1: 120, us_i2: 300, us_o1: 300, us_o2: 300, in_obstacle: true, out_obstacle: false }
  });
  assert.equal(r.ctx().gate_sensors.us_i1, 120, 'Node-RED phải đồng bộ khoảng cách siêu âm cổng US-I1');
  assert.equal(r.ctx().gate_sensors.in_obstacle, true);

  // Bật DARK_ALERT rồi EMERGENCY_RESOLVED -> darkAlert phải được xóa khi lux đủ sáng
  r.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'DARK_ALERT', lux: 8 } });
  assert.equal(r.ctx().darkAlert, true);
  r.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'DARK_CLEARED', lux: 120 } });
  assert.equal(r.ctx().darkAlert, false, 'DARK_CLEARED phải tắt darkAlert');

  // GAS_WARNING -> GAS_CLEARED
  r.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'GAS_WARNING' } });
  assert.equal(r.ctx().gasAlert, true);
  r.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'GAS_CLEARED' } });
  assert.equal(r.ctx().gasAlert, false, 'GAS_CLEARED phải tắt gasAlert');

  // BARRIER_CLOSED từ EMERGENCY_RESET không phát REQUEST_REJECTED giả
  const [, evtResetClose] = r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'BARRIER_CLOSED', reason: 'EMERGENCY_RESET', barrier_in_open: false, barrier_out_open: false }
  });
  assert.equal(evtResetClose, null, 'Đóng barie do Reset khẩn cấp không được sinh REQUEST_REJECTED');

  // Chuẩn hóa SET_FAN gửi state -> phải xuất cả on & state xuống ESP32
  const [cmdFanNorm] = r.dispatch({
    topic: 'operator_control',
    payload: { command: 'SET_FAN', state: true }
  });
  assert.equal(cmdFanNorm.payload.on, true, 'Node-RED phải gửi trường on cho ESP32');
  assert.equal(cmdFanNorm.payload.state, true);

  // Kiểm tra Dashboard 5 tab gọn gàng, KHÔNG còn nút test giả lập sự cố trên màn hình quản lý
  const pages = flows.filter((n: any) => n.type === 'ui-page');
  assert.equal(pages.length, 5, 'FlowFuse Dashboard phải có đúng 5 tab phân mục rõ ràng');
  const templates = flows.filter((n: any) => n.type === 'ui-template');
  for (const tpl of templates) {
    const html = String(tpl.format || '');
    for (const forbidden of ['TEST_FIRE', 'TEST_GAS', 'TEST_FLOOD', 'TEST_IMPACT', 'TEST_DARK']) {
      assert.equal(html.includes(forbidden), false, `Template ${tpl.id} không được chứa nút giả lập sự cố ${forbidden}`);
    }
  }

  // Web 3D: EMERGENCY_ALERT với scenario=FLOOD_L2 KHÔNG ghi đè thành fireAlert!
  state.mode = 'HARDWARE';
  state.emergency = false;
  state.fireAlert = false;
  state.floodLevel = 0;
  state.impactAlert = false;
  state.barrierInState = 'CLOSED';
  state.barrierOutState = 'CLOSED';
  state.barrierInAngle = 0;
  state.barrierOutAngle = 0;
  const ctrl = new ParkingController();
  ctrl.handleHardwareEvent('EMERGENCY_FLOOD', { water_level_cm: 55 });
  ctrl.handleHardwareEvent('EMERGENCY_ALERT', { scenario: 'FLOOD_L2', water_level_cm: 55, cause: 'NGAP_LUT_CAP_2_USW' });
  assert.equal(state.floodLevel, 2);
  assert.equal(state.fireAlert, false, 'EMERGENCY_ALERT scenario=FLOOD_L2 tuyệt đối không được ghi đè thành báo cháy!');

  // Web 3D: BARRIER_OPENED chỉ có direction='ENTRY' chỉ mở Barie Vào, không mở nhầm Barie Ra
  ctrl.handleHardwareEvent('EMERGENCY_RESOLVED', {});
  state.barrierInState = 'CLOSED';
  state.barrierOutState = 'CLOSED';
  ctrl.handleHardwareEvent('BARRIER_OPENED', { direction: 'ENTRY' });
  assert.equal(state.barrierInState, 'OPENING', 'direction=ENTRY phải mở Barie Vào');
  assert.equal(state.barrierOutState, 'CLOSED', 'direction=ENTRY không được mở Barie Ra');

  // MQ-2 Wokwi nonlinear calibration formula check (0.1..100000 ppm at VCC=3.3V, 12-bit ADC)
  const rawToPpm = (raw: number) => Math.round(Math.pow((1.5 * raw) / (4095 - raw), 1 / 0.41));
  assert.ok(rawToPpm(843) <= 1, 'raw=843 (0.1 ppm) phải ~0 ppm');
  assert.ok(rawToPpm(3337) >= 95 && rawToPpm(3337) <= 105, 'raw=3337 phải quy đổi về ~100 ppm');
  assert.ok(rawToPpm(3622) < 500, 'raw=3622 (Wokwi default 400 ppm) phải < ngưỡng 500 ppm');
  assert.ok(rawToPpm(3666) >= 500, 'raw=3666 (500 ppm) phải đạt ngưỡng cảnh báo >= 500 ppm');
  assert.ok(rawToPpm(3763) >= 950 && rawToPpm(3763) <= 1050, 'raw=3763 phải quy đổi về ~1000 ppm');

  // Bỏ hoàn toàn trụ đứng RF-IN / RF-OUT & máy phát thẻ tự động, giữ nút Cho xe vào trước cổng vào ở HARDWARE mode
  const sceneSrc = fs.readFileSync(path.resolve('web/src/scene3d.ts'), 'utf8');
  assert.equal(sceneSrc.includes('BTN_TAKE_CARD'), false, 'Không còn nút máy phát thẻ tự động BTN_TAKE_CARD');
  assert.equal(sceneSrc.includes('dispenserCardMesh'), false, 'Không còn khe nhả thẻ tự động dispenserCardMesh');
  assert.equal(sceneSrc.includes('buildEntryRfidReader'), false, 'Không còn trụ đứng riêng RF-IN buildEntryRfidReader');
  assert.equal(sceneSrc.includes('buildCardDispenser'), false, 'Không còn trụ phát thẻ buildCardDispenser');
  assert.equal(sceneSrc.includes('buildExitTotem'), false, 'Không còn trụ đứng riêng RF-OUT buildExitTotem');

  const htmlSrc = fs.readFileSync(path.resolve('web/index.html'), 'utf8');
  const approachIdx = htmlSrc.indexOf('id="btn-car-approach"');
  const simCheckinIdx = htmlSrc.indexOf('id="sim-checkin-section"');
  assert.ok(approachIdx > 0 && simCheckinIdx > 0 && approachIdx < simCheckinIdx, 'Nút Cho xe vào trước cổng vào phải nằm ngoài khối sim-checkin-section để luôn hiển thị ở chế độ ĐỒNG BỘ ESP32');

  const ctrlEntry = new ParkingController();
  state.mode = 'HARDWARE';
  state.emergency = false;
  state.floodLevel = 0;
  state.impactAlert = false;
  state.slots = { A1: 'VACANT', A2: 'VACANT', B1: 'VACANT', B2: 'VACANT' };
  ctrlEntry.handleHardwareEvent('NFC_ENTRY_APPROVED', {
    card_id: 'CARD_WOKWI_01',
    slot_id: 'A2',
    gate_command_id: 'cmd-wokwi-in-1'
  });
  const mEntry = Array.from(ctrlEntry.getActiveMovements().values()).find(m => m.entity.cardId === 'CARD_WOKWI_01');
  assert.ok(mEntry, 'Bấm RF-IN Wokwi phải tự sinh xe 3D tiến vào cổng');
  assert.equal(mEntry.preApprovedEntry, true, 'Xe mới sinh ở đầu đường phải đánh dấu preApprovedEntry và chờ tới cổng mới quét thẻ');
  assert.equal(mEntry.interactionStage, 'IDLE', 'Không được mở cửa/vươn tay giữa đường trước khi dừng tại RF-IN');

  console.log('  [OK] Regression V2.1+V2.2: MQ-2 Wokwi ppm calibration, no card dispenser, Wokwi-only RF-IN flow, 5-tab Dashboard & barrier sync');
}

// =========================================================================
// 9. TÍCH HỢP AI UPLOAD ẢNH TRÊN NHÁNH MỚI (TAB 2 /operations — KHÔNG WEBCAM)
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);
  r.ctx().sessions['CARD_VIP_01'] = { slot_id: 'A1', entry: Date.now() - 15 * 60000, entry_plate: '' };
  r.ctx().card_pool['CARD_VIP_01'] = 'IN_USE';

  // Gán biển số chiều vào cho xe đang gửi qua card_id (chọn trên Tab 2 hoặc sửa inline trên Tab 3)
  const [, evtEntryPlate, , dashAfterEntry] = r.dispatch({
    topic: 'ai_plate_result',
    payload: { command: 'SET_PLATE', direction: 'ENTRY', card_id: 'CARD_VIP_01', plate_formatted: '51F-888.01', confidence: 0.96 }
  });
  assert.equal(evtEntryPlate.payload.event, 'PLATE_ASSIGNED');
  assert.equal(evtEntryPlate.payload.card_id, 'CARD_VIP_01');
  assert.equal(evtEntryPlate.payload.plate_formatted, '51F-888.01');
  assert.equal(r.ctx().sessions['CARD_VIP_01'].entry_plate, '51F-888.01');
  assert.equal(dashAfterEntry.payload.pending_plates.ENTRY, '', 'Đã gắn trực tiếp vào phiên thì không giữ tồn đọng pending_plates.ENTRY');

  // Xe ra quẹt thẻ -> upload ảnh sai (K10 khóa) -> upload lại ảnh đúng (PLATE_MATCHED mở khóa)
  r.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: { event: 'CARD_SWIPE_EXIT', command: 'SCAN_NFC', direction: 'EXIT', card_id: 'CARD_VIP_01', turn_id: 'turn-ai-fix-1' }
  });
  const [cmdMis, evtMis] = r.dispatch({
    topic: 'ai_plate_result',
    payload: { command: 'SET_PLATE', direction: 'EXIT', plate_formatted: '51F-888.02', confidence: 0.94 }
  });
  assert.equal(cmdMis.payload.command, 'REJECT_EXIT');
  assert.equal(evtMis.payload.event, 'PLATE_MISMATCH');
  assert.equal(r.ctx().pending.plateMismatch, true);

  const [cmdMatch, evtMatch] = r.dispatch({
    topic: 'ai_plate_result',
    payload: { command: 'SET_PLATE', direction: 'EXIT', plate_formatted: '51F-888.01', confidence: 0.98 }
  });
  assert.equal(cmdMatch, null);
  assert.equal(evtMatch.payload.event, 'PLATE_MATCHED');
  assert.equal(r.ctx().pending.plateMismatch, false, 'Upload lại ảnh khớp biển phải tự mở khóa plateMismatch');

  // Kiểm tra giao diện panel_ai_lost & parking_confirm thuần Upload ảnh (không có webcam)
  const aiPanel = flows.find((n: any) => n.id === 'panel_ai_lost');
  const confirmPanel = flows.find((n: any) => n.id === 'parking_confirm');
  assert.ok(aiPanel && aiPanel.format.includes('return_annotated'), 'Tab 2 AI phải yêu cầu ảnh bbox return_annotated');
  assert.ok(aiPanel.format.includes("onUploadPlateImage($event, 'ENTRY')") && aiPanel.format.includes("onUploadPlateImage($event, 'EXIT')"), 'Phải tách rõ 2 nút Upload Ảnh Vào / Ra');
  assert.equal(aiPanel.format.includes('getUserMedia'), false, 'Chỉ upload ảnh, không chứa logic webcam getUserMedia');
  assert.ok(confirmPanel && confirmPanel.format.includes("p.event === 'PLATE_MATCHED'"), 'parking_confirm phải xử lý PLATE_MATCHED để mở lại nút thu phí');
  console.log('  [OK] AI Upload Integration (Tab 2 /operations): ENTRY/EXIT upload, bbox preview, PLATE_MATCHED unlock, zero webcam');
}

// =========================================================================
// 10. HỒI QUY CHỐNG LẶP VÔ TẬN COMMAND_ACK <-> MANUAL_GATE & ĐỒNG BỘ SKETCH.INO
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);

  // Mở Barie Vào -> nhận COMMAND_ACK từ /events -> KHÔNG được phát lặp command mới!
  const [cmdOpen] = r.dispatch({
    topic: 'operator_control',
    payload: { command: 'MANUAL_GATE', lane: 'ENTRY', action: 'OPEN' }
  });
  assert.equal(cmdOpen.payload.command, 'MANUAL_GATE');
  assert.equal(cmdOpen.payload.action, 'OPEN');

  const [echoOpen, , , dashAfterOpenAck] = r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: {
      event: 'COMMAND_ACK',
      request_id: cmdOpen.payload.request_id,
      command: 'MANUAL_GATE',
      accepted: true,
      reason: 'OK'
    }
  });
  assert.equal(echoOpen, null, 'COMMAND_ACK cho MANUAL_GATE OPEN tuyệt đối không được bắn ngược lại command mới!');
  assert.equal(dashAfterOpenAck.payload.last_control_ack.accepted, true);
  assert.equal(dashAfterOpenAck.payload.last_control_ack.command, 'MANUAL_GATE');

  // Đóng Barie Vào -> nhận COMMAND_ACK từ /events -> KHÔNG được echo lệnh đóng/mở ngược lại!
  const [cmdClose] = r.dispatch({
    topic: 'operator_control',
    payload: { command: 'MANUAL_GATE', lane: 'ENTRY', action: 'CLOSE' }
  });
  assert.equal(cmdClose.payload.action, 'CLOSE');

  const [echoClose, , , dashAfterCloseAck] = r.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: {
      event: 'COMMAND_ACK',
      request_id: cmdClose.payload.request_id,
      command: 'MANUAL_GATE',
      accepted: true,
      reason: 'OK'
    }
  });
  assert.equal(echoClose, null, 'COMMAND_ACK cho MANUAL_GATE CLOSE tuyệt đối không được bắn ngược lại command mới!');
  assert.equal(dashAfterCloseAck.payload.last_control_ack.accepted, true);

  // Kiểm tra toàn bộ các lệnh control output & config khác khi nhận COMMAND_ACK trên /events
  for (const cmdName of ['SET_FAN', 'SET_DRAIN_PUMP', 'SET_EMG_LIGHT', 'LOCK_SLOT', 'UNLOCK_SLOT', 'UPDATE_CONFIG', 'RESET_EMERGENCY', 'TEST_BUZZER']) {
    const [echoCtrl] = r.dispatch({
      topic: 'hcmus/iot/smartparking/events',
      payload: {
        event: 'COMMAND_ACK',
        request_id: `ctrl-test-${cmdName}`,
        command: cmdName,
        accepted: true,
        reason: 'OK'
      }
    });
    assert.equal(echoCtrl, null, `COMMAND_ACK cho ${cmdName} không được phát lặp xuống /commands`);
  }

  // Kiểm tra ESP32 firmware sketch.ino cũng chặn COMMAND_ACK & không tự ép action rỗng thành OPEN
  const sketchSrc = fs.readFileSync(path.resolve('firmware/sketch.ino'), 'utf8');
  assert.ok(sketchSrc.includes('String(evt) == "COMMAND_ACK"'), 'sketch.ino phải bỏ qua gói COMMAND_ACK nếu bị phản hồi nhầm');
  assert.equal(sketchSrc.includes('doc["action"] | "OPEN"'), false, 'sketch.ino không được mặc định action thiếu của MANUAL_GATE thành OPEN');

  // Kiểm tra banner phản hồi RFID trên parking_confirm & không chứa chuỗi cấm
  const confirmPanel = flows.find((n: any) => n.id === 'parking_confirm');
  assert.ok(confirmPanel && confirmPanel.format.includes('lastRfidBanner'), 'parking_confirm phải hiển thị lastRfidBanner khi quét thẻ');
  console.log('  [OK] Anti-loop COMMAND_ACK <-> MANUAL_GATE & sketch.ino safety checks passed');
}

// =========================================================================
// 11. FLOW MỚI: QUÉT THẺ RF-IN -> CHỜ UPLOAD/NHẬP BIỂN SỐ -> MỞ BARIE VÀO & LCD CABIN 3D
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);

  // 11a. Quét thẻ RF-IN từ Wokwi (require_plate: true) -> giữ cổng ĐÓNG, phát ENTRY_PLATE_REQUIRED + LCD_MESSAGE
  const [cmdWaitPlate, evtWaitPlate, , dashWait] = r.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: {
      event: 'DISPENSE_REQUEST',
      command: 'DISPENSE_CARD',
      direction: 'ENTRY',
      require_plate: true,
      rfid_uid: '01020304',
      card_id: 'CARD_VIP_01',
      request_id: 'disp-plate-1'
    }
  });
  assert.equal(cmdWaitPlate.payload.command, 'LCD_MESSAGE', 'Chưa có biển số: chỉ gửi LCD_MESSAGE, KHÔNG được mở Barie ngay!');
  assert.equal(evtWaitPlate.payload.event, 'ENTRY_PLATE_REQUIRED');
  assert.equal(evtWaitPlate.payload.card_id, 'CARD_VIP_01');
  assert.equal(evtWaitPlate.payload.slot_id, '');
  assert.equal(r.ctx().pending.stage, 'awaiting_plate');
  assert.equal(dashWait.payload.pending.stage, 'awaiting_plate');

  // 11b. Upload ảnh AI / nhập tay biển số chiều vào -> tự động gửi APPROVE_ENTRY mở Barie Vào!
  const [cmdApproveAfterPlate, evtPendingAfterPlate] = r.dispatch({
    topic: 'ai_plate_result',
    payload: {
      command: 'SET_PLATE',
      direction: 'ENTRY',
      plate_formatted: '51G-123.45',
      confidence: 0.97
    }
  });
  assert.equal(cmdApproveAfterPlate.payload.command, 'APPROVE_ENTRY', 'Sau khi có biển số vào phải tự động phát APPROVE_ENTRY mở Barie');
  assert.equal(cmdApproveAfterPlate.payload.entry_plate, '51G-123.45');
  assert.equal(cmdApproveAfterPlate.payload.slot_id, '');
  assert.equal(evtPendingAfterPlate.payload.event, 'ENTRY_REQUEST_PENDING');
  assert.equal(r.ctx().pending.stage, 'command');

  // 11c. Kiểm tra hủy lượt đang chờ biển số trả thẻ về IDLE
  const r2 = createCoreRunner();
  sendOnlineStatus(r2);
  r2.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', require_plate: true, rfid_uid: '11223344', card_id: 'CARD_CAR_02', request_id: 'disp-cancel-1' }
  });
  assert.equal(r2.ctx().card_pool['CARD_CAR_02'], 'HELD');
  const [cmdCancel, evtCancel] = r2.dispatch({
    topic: 'operator_cancel',
    payload: { command: 'CANCEL_ENTRY' }
  });
  assert.equal(cmdCancel.payload.command, 'LCD_MESSAGE');
  assert.equal(evtCancel.payload.event, 'ENTRY_CANCELLED');
  assert.equal(r2.ctx().pending, null);
  assert.equal(r2.ctx().card_pool['CARD_CAR_02'], 'IDLE', 'Hủy lượt chờ ảnh phải trả thẻ về IDLE');

  // 11d. Kiểm tra firmware sketch.ino & Web 3D scene3d.ts đồng bộ LCD nóc Cabin
  const sketchSrc = fs.readFileSync(path.resolve('firmware/sketch.ino'), 'utf8');
  assert.ok(sketchSrc.includes('PIN_RFID_RST    = 12'), 'sketch.ino phải cấu hình PIN_RFID_RST = 12');
  assert.ok(sketchSrc.includes('doc["require_plate"] = true'), 'sketch.ino phải gửi require_plate khi quét RF-IN');
  assert.ok(sketchSrc.includes('doc["lcd_line1"]') && sketchSrc.includes('doc["lcd_line2"]'), 'sketch.ino phải phát lcd_line1/lcd_line2 trong telemetry');

  const sceneSrc = fs.readFileSync(path.resolve('web/src/scene3d.ts'), 'utf8');
  assert.ok(sceneSrc.includes('updateCabinLcdDisplay') && sceneSrc.includes('cabinLcdTex'), 'scene3d.ts phải dựng màn hình LCD 16x2 trên nóc Cabin 3D');
  console.log('  [OK] Entry flow (RF-IN -> awaiting_plate -> SET_PLATE -> APPROVE_ENTRY), breadboard RST & 3D Cabin LCD passed');
}

// =========================================================================
// 12. DUAL-SOURCE CAPACITY (TRỪ CHỖ KHI QUA CỔNG, KHÔNG TRỪ ĐÚP CẢM BIẾN) & NÂNG CẤP TAB 3
// =========================================================================
{
  const r = createCoreRunner();
  sendOnlineStatus(r);

  // 12a. 4 xe vào liên tiếp trong khi cả 4 cảm biến siêu âm A1-B2 đều chưa thấy xe -> trừ ngay 4->3->2->1->0, in_transit tăng 1->4
  const expectedCards = ['CARD_VIP_01', 'CARD_CAR_02', 'CARD_CAR_03', 'CARD_CAR_04'];
  for (let i = 0; i < 4; i++) {
    const [cmdE] = r.dispatch({
      topic: 'hcmus/iot/smartparking/requests',
      payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', card_id: expectedCards[i], request_id: `cap-in-${i}` }
    });
    const gId = cmdE.payload.gate_command_id;
    r.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: gId, accepted: true } });
    r.dispatch({ topic: 'hcmus/iot/smartparking/requests', payload: { event: 'CARD_DISPENSED', command: 'CONFIRM_CARD_DISPENSED', card_id: expectedCards[i], gate_command_id: gId } });
    const [syncCmd, , , dashI] = r.dispatch({
      topic: 'hcmus/iot/smartparking/events',
      payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: gId, direction: 'ENTRY' }
    });
    assert.ok(syncCmd && syncCmd.payload.command === 'SYNC_CAPACITY', 'Hoàn tất xe qua barie vào phải đồng bộ SYNC_CAPACITY xuống ESP32');
    assert.equal(syncCmd.payload.vehicles_inside, i + 1);
    assert.equal(dashI.payload.capacity.vehicles_inside, i + 1);
    assert.equal(dashI.payload.capacity.in_transit, i + 1);
    assert.equal(dashI.payload.free_count, 4 - (i + 1), `Xe thứ ${i + 1} qua cổng phải trừ ngay chỗ trống xuống ${4 - (i + 1)}`);
  }

  // Xe thứ 5 tới cổng khi 4 xe trước mới đang tìm ô (cảm biến vẫn FREE) -> PHẢI CHẶN HẾT CHỖ!
  const [cmd5, evt5] = r.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'cap-in-5' }
  });
  assert.equal(cmd5.payload.command, 'REJECT_ENTRY');
  assert.equal(cmd5.payload.reason, 'BAI HET CHO');
  assert.equal(evt5.payload.event, 'REQUEST_REJECTED');

  // 12b. Xe vào đỗ ô B2 (cảm biến B2 báo OCCUPIED) -> KHÔNG trừ đúp, in_transit giảm từ 4 xuống 3, free_count vẫn = 0
  const [, , , dashAfterB2] = r.dispatch({
    topic: 'hcmus/iot/smartparking/status',
    payload: {
      barrier_open: false,
      emergency: false,
      slots: { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'OCCUPIED' }
    }
  });
  assert.equal(dashAfterB2.payload.capacity.sensor_occupied, 1);
  assert.equal(dashAfterB2.payload.capacity.in_transit, 3, '1 xe đã đậu vào B2 -> chỉ còn 3 xe đang tìm ô');
  assert.equal(dashAfterB2.payload.free_count, 0, 'Không bị trừ đúp khi cảm biến B2 nhận xe');

  // 12c. Xử lý trường hợp có ô khóa bảo trì A1 + vật cản đỗ lụi B1 khi chỉ có 1 xe có thẻ trong hầm
  const rMix = createCoreRunner();
  sendOnlineStatus(rMix);
  rMix.ctx().sessions['CARD_VIP_01'] = { slot_id: '', entry: Date.now() - 60000, entry_plate: '51G-111.11' };
  rMix.ctx().card_pool['CARD_VIP_01'] = 'IN_USE';
  rMix.dispatch({ topic: 'operator_lock_slot', payload: { command: 'LOCK_SLOT', slot_id: 'A1', locked: true } });
  const [, , , dashMix] = rMix.dispatch({
    topic: 'hcmus/iot/smartparking/status',
    payload: {
      barrier_open: false,
      emergency: false,
      slots: { A1: 'LOCKED', A2: 'FREE', B1: 'OCCUPIED', B2: 'FREE' },
      locked_slots: { A1: true, A2: false, B1: false, B2: false }
    }
  });
  assert.equal(dashMix.payload.capacity.usable_slots, 3);
  assert.equal(dashMix.payload.capacity.available_slots, 2, '3 ô dùng được - max(1 cảm biến, 1 thẻ) = 2 chỗ trống');

  // Xe rời cảm biến B2 (B2 về FREE) trước khi ra Barie Ra -> KHÔNG được cộng lại chỗ sớm!
  const rExit = createCoreRunner();
  sendOnlineStatus(rExit);
  rExit.ctx().sessions['CARD_VIP_01'] = { slot_id: '', entry: Date.now() - 5 * 60000, entry_plate: '51F-888.01' };
  rExit.ctx().card_pool['CARD_VIP_01'] = 'IN_USE';
  const [, , , dashBeforeExit] = rExit.dispatch({
    topic: 'hcmus/iot/smartparking/status',
    payload: { barrier_open: false, emergency: false, slots: { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'FREE' } }
  });
  assert.equal(dashBeforeExit.payload.free_count, 3, 'Xe rời ô đang chạy ra cổng -> vẫn giữ 3/4 chỗ cho tới khi qua hẳn Barie Ra');

  // Khi Barie Ra đóng xong (passage_confirmed: true) -> mới cộng lại +1 lên 4/4 và phát SYNC_CAPACITY
  rExit.dispatch({
    topic: 'hcmus/iot/smartparking/requests',
    payload: { event: 'CARD_SWIPE_EXIT', command: 'SCAN_NFC', direction: 'EXIT', card_id: 'CARD_VIP_01', turn_id: 'turn-cap-out-1', exit_plate: '51F-888.01' }
  });
  const [cmdExitApprove] = rExit.dispatch({
    topic: 'operator_confirm',
    payload: { command: 'CONFIRM_PAYMENT', turn_id: 'turn-cap-out-1', card_id: 'CARD_VIP_01' }
  });
  const exitCmdId = cmdExitApprove.payload.gate_command_id;
  rExit.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', command: 'APPROVE_EXIT', request_id: exitCmdId, accepted: true } });
  const [syncAfterExit, , , dashAfterExit] = rExit.dispatch({
    topic: 'hcmus/iot/smartparking/events',
    payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: exitCmdId, direction: 'EXIT' }
  });
  assert.ok(syncAfterExit && syncAfterExit.payload.command === 'SYNC_CAPACITY');
  assert.equal(syncAfterExit.payload.vehicles_inside, 0);
  assert.equal(dashAfterExit.payload.free_count, 4, 'Chỉ cộng lại +1 chỗ trống sau khi xe thực sự qua Barie Ra');

  // 12d. Kiểm tra CLEAR_EMERGENCY_LOGS bị chặn khi đang khẩn cấp và xóa sạch khi an toàn
  rExit.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'EMERGENCY_ALERT', scenario: 'FIRE', cause: 'Test clear block' } });
  const [, evtClearBlocked] = rExit.dispatch({ topic: 'operator_clear_logs', payload: { command: 'CLEAR_EMERGENCY_LOGS' } });
  assert.equal(evtClearBlocked.payload.event, 'REQUEST_REJECTED');
  rExit.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'EMERGENCY_RESOLVED' } });
  const [, evtClearOk, , dashAfterClear] = rExit.dispatch({ topic: 'operator_clear_logs', payload: { command: 'CLEAR_EMERGENCY_LOGS' } });
  assert.equal(evtClearOk.payload.event, 'EMERGENCY_LOGS_CLEARED');
  assert.equal(dashAfterClear.payload.emergency_logs.length, 0);

  // 12e. Kiểm tra Tab 3 (panel_history) đã nối dây về parking_core & có đủ thao tác Việt hóa + firmware sketch.ino
  const historyPanel = flows.find((n: any) => n.id === 'panel_history');
  assert.ok(historyPanel && Array.isArray(historyPanel.wires[0]) && historyPanel.wires[0].includes('parking_core'), 'Tab 3 panel_history phải nối dây về parking_core');
  assert.ok(historyPanel.format.includes('Sửa biển') && historyPanel.format.includes('Mất thẻ') && historyPanel.format.includes('Thu hồi'), 'Tab 3 phải có nút thao tác trực tiếp');
  assert.ok(historyPanel.format.includes('CLEAR_EMERGENCY_LOGS') && historyPanel.format.includes('exportHistoryCsv'), 'Tab 3 phải có lọc/xóa nhật ký & xuất CSV');
  assert.ok(historyPanel.format.includes('Sẵn sàng (Tại quầy)') && historyPanel.format.includes('Đang đánh lái tìm ô'), 'Tab 3 phải Việt hóa trạng thái & hiển thị sức chứa kép');

  const sketchSrc2 = fs.readFileSync(path.resolve('firmware/sketch.ino'), 'utf8');
  assert.ok(sketchSrc2.includes('int vehiclesInside') && sketchSrc2.includes('SYNC_CAPACITY') && sketchSrc2.includes('computeSensorOccupied'), 'sketch.ino phải đồng bộ Dual-Source Capacity & SYNC_CAPACITY');

  console.log('  [OK] Dual-Source Capacity, ESP32 SYNC_CAPACITY & interactive Tab 3 console passed');
}

console.log('PASS: Toàn bộ tính năng V2 theo báo cáo main.pdf đạt chuẩn 100%!');
