import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// =========================================================================
// TEST SUITE: KIỂM THỬ TRỰC TIẾP HÀM PARKING_CORE TỪ NODERED/FLOWS.JSON
// Yêu cầu: Chạy chính mã hàm parking_core lấy từ flows.json (không viết lại mã giả)
// =========================================================================

console.log('--- BẮT ĐẦU TEST PARKING_CORE (TRÍCH XUẤT TRỰC TIẾP TỪ FLOWS.JSON) ---');

// 1. Đọc và parse nodered/flows.json
const flowsPath = path.resolve('nodered/flows.json');
const flows = JSON.parse(fs.readFileSync(flowsPath, 'utf8'));
const coreNode = flows.find((n: any) => n.id === 'parking_core');
assert.ok(coreNode, 'Node parking_core phải tồn tại trong nodered/flows.json');
assert.ok(coreNode.func, 'parking_core.func phải chứa mã logic');

// 2. Tạo Runner mô phỏng môi trường Node-RED
function createParkingCoreRunner() {
  const store: Record<string, any> = {};
  const flowStore: Record<string, any> = {};
  const context = {
    get: (key: string) => store[key],
    set: (key: string, val: any) => { store[key] = val; }
  };
  const flow = {
    get: (key: string) => flowStore[key],
    set: (key: string, val: any) => { flowStore[key] = val; }
  };

  const fn = new Function('context', 'msg', 'flow', coreNode.func);

  return {
    dispatch: (msg: any) => fn(context, msg, flow),
    getContext: () => store['parking'],
    getFlow: () => flowStore
  };
}

const runner = createParkingCoreRunner();

// Thiết lập ban đầu: ESP32 gửi telemetry status để bãi xe online và có 4 ô trống
const now = Date.now();
runner.dispatch({
  topic: 'hcmus/iot/smartparking/status',
  payload: {
    device_id: 'HCMUS_ESP32_SmartParking_Node',
    free_slots: 4,
    total_slots: 4,
    barrier_open: false,
    emergency: false,
    sprinkler_active: false,
    mq2_value: 120,
    slots: { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'FREE' }
  }
});

let ctx = runner.getContext();
assert.ok(ctx, 'Context parking phải được khởi tạo');
assert.equal(ctx.gateOpen, false);
assert.equal(ctx.emergency, false);

// -------------------------------------------------------------------------
// TEST CA 1: Làn vào - Bấm nút phát DISPENSE_REQUEST
// Mong đợi: Node-RED gửi lệnh APPROVE_ENTRY xuống ESP32, emit ENTRY_REQUEST_PENDING
// TUYỆT ĐỐI KHÔNG ĐƯỢC PHÁT TRÙNG NFC_ENTRY_APPROVED Ở THỜI ĐIỂM NÀY!
// -------------------------------------------------------------------------
console.log('Test 1: Làn vào - DISPENSE_REQUEST khi bãi còn chỗ...');
const req1 = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    event: 'DISPENSE_REQUEST',
    command: 'DISPENSE_CARD',
    direction: 'ENTRY',
    request_id: 'disp-test-01',
    timestamp: now
  }
});

const [cmd1, decision1] = req1;
assert.ok(cmd1, 'Phải có lệnh điều khiển gửi xuống ESP32');
assert.equal(cmd1.payload.command, 'APPROVE_ENTRY');
assert.equal(cmd1.payload.card_id, 'CARD_VIP_01');
assert.equal(cmd1.payload.slot_id, 'A1');
assert.ok(cmd1.payload.request_id.startsWith('cmd-entry-'));
const entryCmdId = cmd1.payload.request_id;

assert.ok(decision1, 'Phải có sự kiện nghiệp vụ phát lên hệ thống');
assert.equal(decision1.payload.event, 'ENTRY_REQUEST_PENDING', 'KHÔNG ĐƯỢC PHÁT NFC_ENTRY_APPROVED TRƯỚC KHI CÓ ACK!');
assert.notEqual(decision1.payload.event, 'NFC_ENTRY_APPROVED', 'Đã ngăn chặn thành công lỗi phát trùng lần 1');

// -------------------------------------------------------------------------
// TEST CA 2: ESP32 phản hồi COMMAND_ACK (accepted: true) cho lệnh APPROVE_ENTRY
// Mong đợi: Node-RED chuyển stage sang passage và PHÁT NFC_ENTRY_APPROVED (DUY NHẤT LẦN NÀY)
// -------------------------------------------------------------------------
console.log('Test 2: ESP32 phản hồi COMMAND_ACK (accepted: true)...');
const ack1 = runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: {
    event: 'COMMAND_ACK',
    request_id: entryCmdId,
    command: 'APPROVE_ENTRY',
    accepted: true
  }
});

const [cmdAck1, decisionAck1] = ack1;
assert.equal(cmdAck1, null, 'ACK không sinh thêm lệnh');
assert.ok(decisionAck1, 'Phải phát quyết định duyệt sau ACK');
assert.equal(decisionAck1.payload.event, 'NFC_ENTRY_APPROVED', 'NFC_ENTRY_APPROVED phát duy nhất sau ACK');
assert.equal(decisionAck1.payload.card_id, 'CARD_VIP_01');
assert.equal(decisionAck1.payload.slot_id, 'A1');

// -------------------------------------------------------------------------
// TEST CA 3: Xử lý ACK lặp, ACK sai mã lệnh và ACK hết hạn
// -------------------------------------------------------------------------
console.log('Test 3: Xử lý ACK lặp và ACK sai mã lệnh...');
// 3a. ACK lặp cùng commandId
const dupAck = runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: {
    event: 'COMMAND_ACK',
    request_id: entryCmdId,
    command: 'APPROVE_ENTRY',
    accepted: true
  }
});
assert.equal(dupAck[1], null, 'ACK lặp KHÔNG ĐƯỢC phát thêm sự kiện NFC_ENTRY_APPROVED lần 2!');

// 3b. ACK sai commandId
const wrongAck = runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: {
    event: 'COMMAND_ACK',
    request_id: 'cmd-entry-wrong-999',
    command: 'APPROVE_ENTRY',
    accepted: true
  }
});
assert.equal(wrongAck[1], null, 'ACK sai commandId phải bị bỏ qua hoàn toàn');

// -------------------------------------------------------------------------
// TEST CA 4: Xe vào qua cổng an toàn (BARRIER_CLOSED with passage_confirmed: true)
// -------------------------------------------------------------------------
console.log('Test 4: Xe qua cổng an toàn, xác nhận phiên gửi đỗ xe...');
runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: {
    event: 'BARRIER_CLOSED',
    barrier_open: false,
    passage_confirmed: true,
    gate_command_id: entryCmdId,
    direction: 'ENTRY'
  }
});

ctx = runner.getContext();
assert.equal(ctx.pending, null, 'Pending phải được giải phóng');
assert.ok(ctx.sessions['CARD_VIP_01'], 'Phiên gửi xe CARD_VIP_01 phải được tạo trong RAM');
assert.equal(ctx.sessions['CARD_VIP_01'].slot_id, 'A1');

// -------------------------------------------------------------------------
// TEST CA 5: Xe thứ 2 (CARD_CAR_02) vào đỗ ô A2
// -------------------------------------------------------------------------
console.log('Test 5: Xe thứ hai vào bãi đỗ...');
const reqCar2 = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    event: 'DISPENSE_REQUEST',
    command: 'DISPENSE_CARD',
    direction: 'ENTRY',
    request_id: 'disp-test-02',
    timestamp: now
  }
});
const car2CmdId = reqCar2[0].payload.request_id;
assert.equal(reqCar2[0].payload.card_id, 'CARD_CAR_02');
assert.equal(reqCar2[0].payload.slot_id, 'A2');

// ACK cho xe 2 và hoàn tất vào
runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', request_id: car2CmdId, accepted: true }
});
runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: car2CmdId, direction: 'ENTRY' }
});

ctx = runner.getContext();
assert.ok(ctx.sessions['CARD_VIP_01'], 'Xe 1 vẫn trong bãi');
assert.ok(ctx.sessions['CARD_CAR_02'], 'Xe 2 đã vào bãi');

// -------------------------------------------------------------------------
// TEST CA 6: Ca kiểm thử bắt buộc: A vào -> B vào -> A RA TRƯỚC
// Quét thẻ CARD_VIP_01 tại cabin làn ra
// Mong đợi: Node-RED tính cước, CỔNG VẪN ĐÓNG, emit PAYMENT_PENDING
// -------------------------------------------------------------------------
console.log('Test 6: A vào -> B vào -> A ra trước: Quét thẻ tại cabin làn ra...');
const exitTurnId = 'turn-CARD_VIP_01-' + now;
const exitSwipe = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'SCAN_NFC',
    event: 'CARD_SWIPE_EXIT',
    card_id: 'CARD_VIP_01',
    turn_id: exitTurnId,
    direction: 'EXIT',
    request_id: 'exit-test-01'
  }
});

const [cmdExitSwipe, decisionExitSwipe] = exitSwipe;
assert.equal(cmdExitSwipe, null, 'CỔNG PHẢI VẪN ĐÓNG! Không được phát APPROVE_EXIT trước khi xác nhận thu tiền!');
assert.ok(decisionExitSwipe);
assert.equal(decisionExitSwipe.payload.event, 'PAYMENT_PENDING');
assert.equal(decisionExitSwipe.payload.card_id, 'CARD_VIP_01');
assert.equal(decisionExitSwipe.payload.turn_id, exitTurnId);
assert.equal(typeof decisionExitSwipe.payload.fee, 'number');

// Quét lặp lại khi chưa thu tiền: không được tính thêm tiền hoặc mở cổng
const repeatExitSwipe = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'SCAN_NFC',
    event: 'CARD_SWIPE_EXIT',
    card_id: 'CARD_VIP_01',
    turn_id: exitTurnId,
    direction: 'EXIT',
    request_id: 'exit-test-02'
  }
});
assert.equal(repeatExitSwipe[0], null, 'Quẹt lặp cổng vẫn đóng');
assert.equal(repeatExitSwipe[1].payload.event, 'PAYMENT_PENDING', 'Chỉ báo lại thông tin cước');
assert.equal(repeatExitSwipe[1].payload.turn_id, exitTurnId);

// -------------------------------------------------------------------------
// TEST CA 6b: Xe B gửi yêu cầu trong khi A đang chờ thu tiền
// Mong đợi: Bị từ chối trạng thái bận, A không bị trôi
// -------------------------------------------------------------------------
console.log('Test 6b: Xe B gửi yêu cầu trong khi A đang chờ thu tiền -> B bị từ chối bận, A không bị trôi...');
const car2ExitAttempt = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'SCAN_NFC',
    event: 'CARD_SWIPE_EXIT',
    card_id: 'CARD_CAR_02',
    turn_id: 'turn-CARD_CAR_02-other',
    direction: 'EXIT',
    request_id: 'exit-b-attempt'
  }
});
assert.equal(car2ExitAttempt[0], null, 'Cổng không được mở cho xe B');
assert.equal(car2ExitAttempt[1].payload.event, 'REQUEST_REJECTED', 'Xe B bị từ chối');
assert.equal(car2ExitAttempt[1].payload.reason, 'Cổng đang bận xử lý thu phí cho xe khác, vui lòng chờ');
assert.equal(runner.getContext().pending.card_id, 'CARD_VIP_01', 'Yêu cầu của xe A vẫn được giữ nguyên vẹn!');

// -------------------------------------------------------------------------
// TEST CA 7a: Xác nhận thanh toán SAI mã lượt turn_id
// Mong đợi: Từ chối xác nhận, barie vẫn đóng, không phát APPROVE_EXIT
// -------------------------------------------------------------------------
console.log('Test 7a: Xác nhận thanh toán sai turn_id -> Từ chối, barie vẫn đóng...');
const wrongTurnConfirm = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'CONFIRM_PAYMENT',
    turn_id: 'turn-WRONG-999',
    card_id: 'CARD_VIP_01'
  }
});
assert.equal(wrongTurnConfirm[0], null, 'Không được phát APPROVE_EXIT khi sai turn_id');
assert.equal(wrongTurnConfirm[1].payload.event, 'REQUEST_REJECTED');
assert.equal(wrongTurnConfirm[1].payload.reason, 'Từ chối: Xác nhận thiếu mã lượt hoặc mã lượt không khớp với lượt hiện tại');
assert.equal(runner.getContext().pending.stage, 'review', 'Vẫn giữ nguyên ở stage review chờ thu');

// -------------------------------------------------------------------------
// TEST CA 7a2: Xác nhận thanh toán THIẾU mã lượt turn_id (ví dụ bấm nút gửi {})
// Mong đợi: Từ chối dứt khoát, không mở cổng ngầm định
// -------------------------------------------------------------------------
console.log('Test 7a2: Xác nhận thanh toán thiếu turn_id -> Từ chối, barie vẫn đóng...');
const missingTurnConfirm = runner.dispatch({
  topic: 'operator_confirm',
  payload: {
    command: 'CONFIRM_PAYMENT'
  }
});
assert.equal(missingTurnConfirm[0], null, 'Không được phát APPROVE_EXIT khi thiếu turn_id');
assert.equal(missingTurnConfirm[1].payload.event, 'REQUEST_REJECTED');
assert.equal(missingTurnConfirm[1].payload.reason, 'Từ chối: Xác nhận thiếu mã lượt hoặc mã lượt không khớp với lượt hiện tại');
assert.equal(runner.getContext().pending.stage, 'review', 'Vẫn giữ nguyên ở stage review chờ thu');

// -------------------------------------------------------------------------
// TEST CA 7b: Dashboard / Web xác nhận ĐÃ THU TIỀN ĐÚNG LƯỢT (turn_id khớp)
// Mong đợi: Node-RED BÂY GIỜ MỚI phát lệnh APPROVE_EXIT xuống ESP32
// -------------------------------------------------------------------------
console.log('Test 7b: Xác nhận thanh toán đúng turn_id -> Gửi APPROVE_EXIT xuống ESP32...');
const confirmPayment = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'CONFIRM_PAYMENT',
    turn_id: exitTurnId,
    card_id: 'CARD_VIP_01'
  }
});

const [cmdApproveExit, decisionPaymentConfirmed] = confirmPayment;
assert.ok(cmdApproveExit, 'Phải gửi lệnh mở barie ra sau khi xác nhận thanh toán đúng lượt');
assert.equal(cmdApproveExit.payload.command, 'APPROVE_EXIT');
assert.equal(cmdApproveExit.payload.card_id, 'CARD_VIP_01');
assert.equal(cmdApproveExit.payload.turn_id, exitTurnId);
assert.ok(cmdApproveExit.payload.request_id.startsWith('cmd-exit-'));
const exitCmdId = cmdApproveExit.payload.request_id;
assert.equal(decisionPaymentConfirmed.payload.event, 'EXIT_PAYMENT_CONFIRMED');
assert.equal(decisionPaymentConfirmed.payload.turn_id, exitTurnId);

// -------------------------------------------------------------------------
// TEST CA 7c: Xác nhận cũ / lặp khi đã chuyển sang command stage
// Mong đợi: Không mở thêm cổng, không phát lệnh lặp
// -------------------------------------------------------------------------
console.log('Test 7c: Xác nhận cũ/lặp sau khi lệnh đã duyệt -> Không phát thêm lệnh mở...');
const staleConfirm = runner.dispatch({
  topic: 'operator_confirm',
  payload: { command: 'CONFIRM_PAYMENT', turn_id: exitTurnId }
});
assert.equal(staleConfirm[0], null, 'Xác nhận lặp/cũ không mở thêm cổng');

// ESP32 ACK lệnh APPROVE_EXIT
const ackExit = runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: {
    event: 'COMMAND_ACK',
    request_id: exitCmdId,
    command: 'APPROVE_EXIT',
    accepted: true
  }
});
assert.equal(ackExit[1].payload.event, 'NFC_EXIT_APPROVED');

// -------------------------------------------------------------------------
// TEST CA 7d: Ghép tín hiệu xe qua cổng (VEHICLE_CLEARED)
// Mong đợi: Sai mã lệnh thì bỏ qua; đúng mã lệnh thì forward xuống ESP32
// -------------------------------------------------------------------------
console.log('Test 7d: Ghép mã lệnh VEHICLE_CLEARED từ cảm biến ảo Web 3D...');
const wrongCleared = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'VEHICLE_CLEARED',
    direction: 'EXIT',
    gate_command_id: 'cmd-exit-wrong-999',
    turn_id: exitTurnId,
    source: '3D_VIRTUAL_SENSOR'
  }
});
assert.equal(wrongCleared[0], null, 'Mã lệnh không khớp: Node-RED KHÔNG forward xuống ESP32');

const validCleared = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'VEHICLE_CLEARED',
    direction: 'EXIT',
    gate_command_id: exitCmdId,
    turn_id: exitTurnId,
    source: '3D_VIRTUAL_SENSOR'
  }
});
assert.ok(validCleared[0], 'Mã lệnh khớp: Node-RED forward xuống ESP32 để hạ barie');
assert.equal(validCleared[0].payload.command, 'VEHICLE_CLEARED');
assert.equal(validCleared[0].payload.gate_command_id, exitCmdId);
// -------------------------------------------------------------------------
// TEST CA 8: Xe lùi / Timeout khi ra (passage_confirmed: false)
// Mong đợi: KHÔNG xóa phiên trong database!
// -------------------------------------------------------------------------
console.log('Test 8: Xe hủy / lùi lại (passage_confirmed: false)...');
runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: {
    event: 'BARRIER_CLOSED',
    barrier_open: false,
    passage_confirmed: false,
    gate_command_id: exitCmdId,
    direction: 'EXIT'
  }
});

ctx = runner.getContext();
assert.ok(ctx.sessions['CARD_VIP_01'], 'Khi xe lùi lại, phiên của CARD_VIP_01 KHÔNG ĐƯỢC XÓA!');
assert.notEqual(ctx.sessions['CARD_VIP_01'].paidFee, undefined, 'Trạng thái đã nộp tiền được bảo lưu trong session');

// Cho xe quẹt lại thẻ tại cabin sau khi lùi
console.log('Test 8b: Thử lại: Quẹt lại thẻ cabin -> Xác nhận thu tiền -> Xe qua cổng thành công...');
const retrySwipe = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'SCAN_NFC',
    event: 'CARD_SWIPE_EXIT',
    card_id: 'CARD_VIP_01',
    turn_id: 'turn-retry-01',
    direction: 'EXIT',
    request_id: 'exit-retry-01'
  }
});
assert.equal(retrySwipe[1].payload.fee, 0, 'Xe đã nộp tiền trước đó: phí lần sau là 0 VNĐ!');

const retryConfirm = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'CONFIRM_PAYMENT',
    turn_id: 'turn-retry-01',
    card_id: 'CARD_VIP_01'
  }
});
const retryExitCmdId = retryConfirm[0].payload.request_id;
assert.ok(retryExitCmdId.startsWith('cmd-exit-'));

runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', request_id: retryExitCmdId, accepted: true }
});
runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: {
    event: 'BARRIER_CLOSED',
    barrier_open: false,
    passage_confirmed: true,
    gate_command_id: retryExitCmdId,
    direction: 'EXIT'
  }
});

ctx = runner.getContext();
assert.equal(ctx.sessions['CARD_VIP_01'], undefined, 'Phiên CARD_VIP_01 đã được hoàn tất và xóa');
assert.ok(ctx.sessions['CARD_CAR_02'], 'Xe CARD_CAR_02 vẫn còn trong bãi!');

// -------------------------------------------------------------------------
// TEST CA 8c (NGHIỆM THU 1): Nút xác nhận cũ của A không mở cổng cho B
// B ra cabin quét thẻ -> pending chuyển sang lượt B (turn-CARD_CAR_02-9999).
// Dashboard hoặc nút bấm cũ của xe A gửi gói xác nhận cũ (turn-retry-01).
// Mong đợi: Node-RED từ chối dứt khoát, barie giữ đóng, KHÔNG mở cổng cho B!
// -------------------------------------------------------------------------
console.log('Test 8c: Xe B ra cabin quẹt thẻ -> Nút xác nhận cũ của A KHÔNG được mở cổng cho B...');
const carBSwipe = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    command: 'SCAN_NFC',
    event: 'CARD_SWIPE_EXIT',
    card_id: 'CARD_CAR_02',
    turn_id: 'turn-CARD_CAR_02-9999',
    direction: 'EXIT',
    request_id: 'exit-b-valid'
  }
});
assert.equal(carBSwipe[1].payload.event, 'PAYMENT_PENDING');
assert.equal(carBSwipe[1].payload.turn_id, 'turn-CARD_CAR_02-9999');
assert.equal(runner.getContext().pending.turn_id, 'turn-CARD_CAR_02-9999');

// Gửi xác nhận mang turn_id cũ của A
const staleConfirmFromA = runner.dispatch({
  topic: 'operator_confirm',
  payload: {
    command: 'CONFIRM_PAYMENT',
    turn_id: 'turn-retry-01', // Mã cũ của xe A
    card_id: 'CARD_VIP_01'
  }
});
assert.equal(staleConfirmFromA[0], null, 'Tuyệt đối KHÔNG phát lệnh APPROVE_EXIT mở barie cho B');
assert.equal(staleConfirmFromA[1].payload.event, 'REQUEST_REJECTED');
assert.equal(staleConfirmFromA[1].payload.reason, 'Từ chối: Xác nhận thiếu mã lượt hoặc mã lượt không khớp với lượt hiện tại');
assert.equal(runner.getContext().pending.turn_id, 'turn-CARD_CAR_02-9999', 'Lượt của B vẫn ở trạng thái review chờ xác nhận đúng');

// Xác nhận đúng mã lượt của xe B -> Mở barie thành công cho B
const validConfirmB = runner.dispatch({
  topic: 'operator_confirm',
  payload: {
    command: 'CONFIRM_PAYMENT',
    turn_id: 'turn-CARD_CAR_02-9999',
    card_id: 'CARD_CAR_02'
  }
});
assert.ok(validConfirmB[0], 'Đúng mã lượt của B: Node-RED duyệt phát lệnh APPROVE_EXIT cho B');
assert.equal(validConfirmB[0].payload.turn_id, 'turn-CARD_CAR_02-9999');
const exitCmdIdB = validConfirmB[0].payload.request_id;
runner.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', request_id: exitCmdIdB, accepted: true } });
runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: {
    event: 'BARRIER_CLOSED',
    barrier_open: false,
    passage_confirmed: true,
    gate_command_id: exitCmdIdB,
    direction: 'EXIT'
  }
});

// -------------------------------------------------------------------------
// TEST CA 9: Từ chối khi Bãi đầy (0/4)
// Mong đợi: Node-RED gửi REJECT_ENTRY xuống ESP32 và emit REQUEST_REJECTED
// -------------------------------------------------------------------------
console.log('Test 9: Từ chối cấp thẻ khi bãi kín chỗ (0/4)...');
// Lắp đầy 4 ô
ctx.sessions['CARD_CAR_02'] = { slot_id: 'A2', entry: now };
ctx.sessions['CARD_CAR_03'] = { slot_id: 'B1', entry: now };
ctx.sessions['CARD_CAR_04'] = { slot_id: 'B2', entry: now };
ctx.sessions['NFC_HARDWARE_TAG'] = { slot_id: 'A1', entry: now };

const fullEntryReq = runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    event: 'DISPENSE_REQUEST',
    command: 'DISPENSE_CARD',
    direction: 'ENTRY',
    request_id: 'disp-test-full',
    timestamp: now
  }
});

const [cmdFull, decisionFull] = fullEntryReq;
assert.ok(cmdFull, 'Node-RED gửi lệnh từ chối xuống ESP32 để kích hoạt LCD/LED');
assert.equal(cmdFull.payload.command, 'REJECT_ENTRY');
assert.equal(cmdFull.payload.reason, 'BAI HET CHO');
assert.equal(decisionFull.payload.event, 'REQUEST_REJECTED');
assert.equal(decisionFull.payload.accepted, false);


// =========================================================================
// CÁC CA KIỂM THỬ BỔ SUNG ĐẶC THÙ CHO PROMPT 3:
// 1. Vòng đời thẻ & kho UID mẫu trong RAM (card_pool)
// 2. Xe lấy thẻ rồi không vào -> NEEDS_RECOVERY
// 3. Lệnh RECOVER_CARD đưa thẻ về IDLE
// 4. Hết thẻ rảnh trong kho -> REJECT_ENTRY (HET THE TRONG KHO)
// 5. Quẹt sai thẻ ở cabin / không có phiên -> REJECT_EXIT
// 6. Điều phối barie chung (hai làn cùng xin qua)
// 7. Báo động khẩn cấp giữa lượt
// =========================================================================

console.log('\n--- BẮT ĐẦU CÁC CA TEST PROMPT 3 (VÒNG ĐỜI THẺ & PHIÊN ĐỖ XE) ---');

// Tạo runner mới với trạng thái sạch ban đầu
const runner3 = createParkingCoreRunner();
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/status',
  payload: {
    device_id: 'HCMUS_ESP32_SmartParking_Node',
    free_slots: 4,
    total_slots: 4,
    barrier_open: false,
    emergency: false,
    sprinkler_active: false,
    mq2_value: 120,
    slots: { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'FREE' }
  }
});

let ctx3 = runner3.getContext();
assert.equal(ctx3.card_pool['CARD_VIP_01'], 'IDLE');
assert.equal(ctx3.card_pool['CARD_CAR_02'], 'IDLE');
assert.equal(ctx3.card_pool['CARD_CAR_03'], 'IDLE');
assert.equal(ctx3.card_pool['CARD_CAR_04'], 'IDLE');

// -------------------------------------------------------------------------
// TEST 10: CA A VÀO -> B VÀO -> A RA TRƯỚC -> B RA SAU (TỰ ĐỘNG CẤP TỪ KHO)
// -------------------------------------------------------------------------
console.log('Test 10: Ca A vào -> B vào -> A ra trước -> B ra sau (tự động cấp UID từ kho)...');

// 10a. Xe A đến cổng, xin cấp thẻ (KHÔNG gửi card_id)
const reqA = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'req-disp-A', timestamp: now }
});
assert.equal(reqA[0].payload.command, 'APPROVE_ENTRY');
assert.equal(reqA[0].payload.card_id, 'CARD_VIP_01', 'A nhận UID đầu tiên từ kho: CARD_VIP_01');
assert.equal(reqA[0].payload.slot_id, 'A1');
assert.equal(runner3.getContext().card_pool['CARD_VIP_01'], 'DISPENSED', 'Thẻ A chuyển sang DISPENSED');

const cmdIdA = reqA[0].payload.request_id;
// ESP32 ACK -> Duyệt vào
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', request_id: cmdIdA, accepted: true } });
// Xe A qua cổng an toàn
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: cmdIdA, direction: 'ENTRY' } });

ctx3 = runner3.getContext();
assert.ok(ctx3.sessions['CARD_VIP_01'], 'Phiên xe A đã được tạo');
assert.equal(ctx3.card_pool['CARD_VIP_01'], 'IN_USE', 'Thẻ A chuyển sang IN_USE');

// 10b. Xe B đến cổng, xin cấp thẻ (KHÔNG gửi card_id)
const reqB = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'req-disp-B', timestamp: now }
});
assert.equal(reqB[0].payload.card_id, 'CARD_CAR_02', 'B tự động nhận UID rảnh tiếp theo: CARD_CAR_02');
assert.equal(reqB[0].payload.slot_id, 'A2');
assert.equal(runner3.getContext().card_pool['CARD_CAR_02'], 'DISPENSED');

const cmdIdB = reqB[0].payload.request_id;
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', request_id: cmdIdB, accepted: true } });
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: cmdIdB, direction: 'ENTRY' } });

ctx3 = runner3.getContext();
assert.ok(ctx3.sessions['CARD_CAR_02'], 'Phiên xe B đã được tạo');
assert.equal(ctx3.card_pool['CARD_CAR_02'], 'IN_USE', 'Thẻ B chuyển sang IN_USE');

// 10c. Xe A ra trước: Quét thẻ CARD_VIP_01 tại cabin
const turnA = 'turn-CARD_VIP_01-' + now;
const swipeA = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'SCAN_NFC', event: 'CARD_SWIPE_EXIT', card_id: 'CARD_VIP_01', turn_id: turnA, direction: 'EXIT', request_id: 'exit-A' }
});
assert.equal(swipeA[0], null, 'Barie phải giữ đóng 0°, không được mở trước khi thanh toán');
assert.equal(swipeA[1].payload.event, 'PAYMENT_PENDING');
assert.equal(swipeA[1].payload.turn_id, turnA);

// Operator xác nhận thanh toán lượt A
const confirmA = runner3.dispatch({
  topic: 'operator_confirm',
  payload: { command: 'CONFIRM_PAYMENT', turn_id: turnA, card_id: 'CARD_VIP_01' }
});
assert.ok(confirmA[0], 'Phát lệnh APPROVE_EXIT mở barie cho xe A');
const exitCmdA = confirmA[0].payload.request_id;
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', request_id: exitCmdA, accepted: true } });

// Xe A qua cổng an toàn xuất bãi
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: exitCmdA, direction: 'EXIT' }
});

ctx3 = runner3.getContext();
assert.equal(ctx3.sessions['CARD_VIP_01'], undefined, 'Phiên xe A đã đóng');
assert.equal(ctx3.card_pool['CARD_VIP_01'], 'IDLE', 'Thẻ CARD_VIP_01 đã được thu hồi về kho rảnh IDLE!');
assert.ok(ctx3.sessions['CARD_CAR_02'], 'Xe B vẫn còn nguyên trong bãi');

// 10d. Xe B ra sau: Quét thẻ CARD_CAR_02 tại cabin
const turnB = 'turn-CARD_CAR_02-' + now;
const swipeB = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'SCAN_NFC', event: 'CARD_SWIPE_EXIT', card_id: 'CARD_CAR_02', turn_id: turnB, direction: 'EXIT', request_id: 'exit-B' }
});
assert.equal(swipeB[0], null, 'Barie xe B vẫn đóng');
assert.equal(swipeB[1].payload.event, 'PAYMENT_PENDING');

const confirmB = runner3.dispatch({
  topic: 'operator_confirm',
  payload: { command: 'CONFIRM_PAYMENT', turn_id: turnB, card_id: 'CARD_CAR_02' }
});
const exitCmdB = confirmB[0].payload.request_id;
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', request_id: exitCmdB, accepted: true } });
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: exitCmdB, direction: 'EXIT' }
});

ctx3 = runner3.getContext();
assert.equal(ctx3.sessions['CARD_CAR_02'], undefined, 'Phiên xe B đã đóng');
assert.equal(ctx3.card_pool['CARD_CAR_02'], 'IDLE', 'Thẻ CARD_CAR_02 đã được thu hồi về kho rảnh IDLE!');

// -------------------------------------------------------------------------
// TEST 11: XE LẤY THẺ RỒI KHÔNG VÀO (QUAY ĐẦU) -> THẺ THÀNH NEEDS_RECOVERY
// -------------------------------------------------------------------------
console.log('Test 11: Xe lấy thẻ rồi không vào -> Trả ô, thẻ thành NEEDS_RECOVERY...');
const reqC = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'req-disp-C', timestamp: now }
});
assert.equal(reqC[0].payload.card_id, 'CARD_VIP_01', 'Cấp thẻ CARD_VIP_01 (vừa về kho rảnh)');
const cmdIdC = reqC[0].payload.request_id;

runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', request_id: cmdIdC, accepted: true } });

// Xe lùi lại / không qua cổng (passage_confirmed: false)
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', passage_confirmed: false, gate_command_id: cmdIdC, direction: 'ENTRY' }
});

ctx3 = runner3.getContext();
assert.equal(ctx3.sessions['CARD_VIP_01'], undefined, 'Không được tạo phiên cho xe không vào');
assert.equal(ctx3.card_pool['CARD_VIP_01'], 'NEEDS_RECOVERY', 'Thẻ CARD_VIP_01 chuyển sang trạng thái NEEDS_RECOVERY');

// Xe D xin cấp thẻ -> KHÔNG ĐƯỢC cấp CARD_VIP_01 vì chưa thu hồi vật lý!
const reqD = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'req-disp-D', timestamp: now }
});
assert.equal(reqD[0].payload.card_id, 'CARD_CAR_02', 'Bỏ qua CARD_VIP_01 (đang chờ thu hồi), cấp thẻ rảnh tiếp theo: CARD_CAR_02');

// -------------------------------------------------------------------------
// TEST 12: LỆNH THU HỒI THẺ (RECOVER_CARD)
// -------------------------------------------------------------------------
console.log('Test 12: Lệnh RECOVER_CARD chuyển thẻ từ NEEDS_RECOVERY về IDLE...');
const recoverAction = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'RECOVER_CARD', card_id: 'CARD_VIP_01', request_id: 'rec-01' }
});
assert.ok(recoverAction[1], 'Phát sự kiện CARD_RECOVERED');
assert.equal(recoverAction[1].payload.event, 'CARD_RECOVERED');
assert.equal(runner3.getContext().card_pool['CARD_VIP_01'], 'IDLE', 'CARD_VIP_01 đã quay về kho rảnh IDLE');

// Hủy lượt D đang chờ dở để dọn sạch
const cmdIdD = reqD[0].payload.request_id;
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', request_id: cmdIdD, accepted: true } });
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'BARRIER_CLOSED', passage_confirmed: false, gate_command_id: cmdIdD, direction: 'ENTRY' } });
runner3.dispatch({ topic: 'hcmus/iot/smartparking/requests', payload: { command: 'RECOVER_CARD', card_id: 'ALL' } });

// -------------------------------------------------------------------------
// TEST 13: HẾT THẺ RẢNH TRONG KHO (0 THẺ RẢNH) -> REJECT_ENTRY (HET THE TRONG KHO)
// -------------------------------------------------------------------------
console.log('Test 13: Hết thẻ rảnh trong kho -> REJECT_ENTRY (HET THE TRONG KHO)...');
ctx3 = runner3.getContext();
// Giả lập cả 4 thẻ đều đang bận / cần thu hồi
ctx3.card_pool['CARD_VIP_01'] = 'IN_USE';
ctx3.card_pool['CARD_CAR_02'] = 'IN_USE';
ctx3.card_pool['CARD_CAR_03'] = 'NEEDS_RECOVERY';
ctx3.card_pool['CARD_CAR_04'] = 'DISPENSED';
// Ô bãi vẫn còn trống
ctx3.slots = { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'FREE' };

const noCardReq = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'req-no-card', timestamp: now }
});
assert.ok(noCardReq[0], 'Phát lệnh từ chối xuống ESP32');
assert.equal(noCardReq[0].payload.command, 'REJECT_ENTRY');
assert.equal(noCardReq[0].payload.reason, 'HET THE TRONG KHO');
assert.equal(noCardReq[1].payload.event, 'REQUEST_REJECTED');
assert.equal(noCardReq[1].payload.reason, 'Hết thẻ rảnh trong kho máy phát');

// -------------------------------------------------------------------------
// TEST 14: QUÉT SAI THẺ Ở CABIN / KHÔNG CÓ PHIÊN -> REJECT_EXIT
// -------------------------------------------------------------------------
console.log('Test 14: Quét thẻ không có phiên ở cabin -> REJECT_EXIT, barie giữ đóng...');
const invalidSwipe = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'SCAN_NFC', event: 'CARD_SWIPE_EXIT', card_id: 'CARD_INVALID_99', turn_id: 'turn-inv', direction: 'EXIT', request_id: 'inv-1' }
});
assert.ok(invalidSwipe[0], 'Phát REJECT_EXIT xuống ESP32 để hiển thị LCD và còi');
assert.equal(invalidSwipe[0].payload.command, 'REJECT_EXIT');
assert.equal(invalidSwipe[0].payload.reason, 'THE KHONG HOP LE');
assert.equal(invalidSwipe[1].payload.event, 'REQUEST_REJECTED');
assert.equal(invalidSwipe[1].payload.reason, 'Thẻ không có phiên đỗ xe hợp lệ');
assert.equal(runner3.getContext().pending, null, 'Không tạo pending cho thẻ sai');

// -------------------------------------------------------------------------
// TEST 15: ĐIỀU PHỐI BARIE CHUNG (HAI LÀN CÙNG XIN QUA)
// -------------------------------------------------------------------------
console.log('Test 15: Điều phối barie chung - Hai làn cùng xin qua -> Chiều sau phải chờ...');
// Đưa kho thẻ về rảnh
ctx3.card_pool['CARD_VIP_01'] = 'IDLE';
ctx3.card_pool['CARD_CAR_02'] = 'IDLE';
ctx3.sessions = { 'CARD_CAR_02': { slot_id: 'A2', entry: now } };

// Làn ra quét thẻ và đang ở stage review
const exitReqM = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'SCAN_NFC', event: 'CARD_SWIPE_EXIT', card_id: 'CARD_CAR_02', turn_id: 'turn-ex-mutual', direction: 'EXIT', request_id: 'req-ex-m' }
});
assert.equal(exitReqM[1].payload.event, 'PAYMENT_PENDING');

// Trong lúc làn ra đang chờ thanh toán, xe ở làn vào bấm xin cấp thẻ
const entryReqM = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'req-en-m', timestamp: now }
});
assert.equal(entryReqM[0], null, 'Cổng không được mở cho làn vào');
assert.equal(entryReqM[1].payload.event, 'REQUEST_REJECTED');
assert.equal(entryReqM[1].payload.reason, 'Cổng đang bận phục vụ chiều khác, vui lòng chờ');

// -------------------------------------------------------------------------
// TEST 16: BÁO ĐỘNG KHẨN CẤP GIỮA LƯỢT
// -------------------------------------------------------------------------
console.log('Test 16: Báo động khẩn cấp giữa lượt -> Barie khẩn cấp, hủy lượt thường...');
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/status',
  payload: {
    device_id: 'HCMUS_ESP32_SmartParking_Node',
    free_slots: 3,
    total_slots: 4,
    barrier_open: true,
    emergency: true,
    sprinkler_active: true,
    mq2_value: 850,
    slots: { A1: 'FREE', A2: 'OCCUPIED', B1: 'FREE', B2: 'FREE' }
  }
});
assert.equal(runner3.getContext().emergency, true);
assert.equal(runner3.getContext().pending, null, 'Pending bị hủy hoàn toàn khi có báo cháy');

console.log('✅ 100% CÁC CA TEST PROMPT 3 ĐÃ PASS HOÀN HẢO!');

console.log('✅ 100% CÁC CA TEST PARKING_CORE TỪ FLOWS.JSON ĐÃ PASS XUẤT SẮC!');
