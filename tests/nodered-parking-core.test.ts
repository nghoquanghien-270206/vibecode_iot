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
assert.equal(cmd1.payload.slot_id, '', 'Không gán cứng ô đỗ A1-B2 từ cổng vào');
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
assert.equal(decisionAck1.payload.slot_id, '');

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

// Giao thẻ mô phỏng có đúng mã lệnh gate_command_id và UID
runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    event: 'CARD_DISPENSED',
    command: 'CONFIRM_CARD_DISPENSED',
    gate_command_id: entryCmdId,
    request_id: entryCmdId,
    card_id: 'CARD_VIP_01',
    timestamp: now + 1000
  }
});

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
assert.equal(ctx.sessions['CARD_VIP_01'].slot_id, '');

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
assert.equal(reqCar2[0].payload.slot_id, '');

// ACK cho xe 2, giao thẻ mô phỏng và hoàn tất vào
runner.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', request_id: car2CmdId, accepted: true }
});
runner.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    event: 'CARD_DISPENSED',
    command: 'CONFIRM_CARD_DISPENSED',
    gate_command_id: car2CmdId,
    request_id: car2CmdId,
    card_id: 'CARD_CAR_02',
    timestamp: now + 2000
  }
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

// =========================================================================
// CÁC CA KIỂM THỬ BỔ SUNG ĐẶC THÙ CHO PROMPT 3 (VÒNG ĐỜI UID & PHIÊN TRÊN PARKING_CORE THẬT):
// 1. Tách thẻ đang giữ (HELD) khỏi thẻ đã giao (DISPENSED)
// 2. Ghi giờ tính phí tại sự kiện xác nhận giao thẻ mô phỏng có mã yêu cầu (request_id)
// 3. Ca mất ACK: timeout khi thẻ còn HELD -> xác định chưa giao -> trả về IDLE
// 4. Ca báo động sau ACK: thẻ đã DISPENSED -> chuyển sang NEEDS_RECOVERY
// 5. Ca thu hồi thiếu UID: RECOVER_CARD thiếu UID hoặc sai trạng thái -> từ chối
// 6. Ca xe qua cổng ra nhưng chưa có xác nhận nhận lại thẻ -> KHÔNG tái cấp UID về IDLE
// 7. Ca xe chưa ra (lùi lại) -> bảo lưu khoản đã thu (paidFee), quẹt lại cước = 0 VNĐ
// 8. Chạy lại ca tổng thể: A vào -> B vào -> A ra trước (cổng đóng khi chưa xác nhận thu)
// =========================================================================

console.log('\n--- BẮT ĐẦU CÁC CA TEST PROMPT 3 (VÒNG ĐỜI UID & PHIÊN ĐỖ XE TRÊN PARKING_CORE THẬT) ---');

// Khởi tạo Runner mới và bãi xe 4 ô trống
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
// TEST 10: TÁCH THẺ ĐANG GIỮ (HELD) KHỎI THẺ ĐÃ GIAO (DISPENSED) & GHI GIỜ TÍNH PHÍ
// -------------------------------------------------------------------------
console.log('Test 10: Tách thẻ HELD khỏi DISPENSED, ghi giờ tính phí khi xác nhận giao thẻ...');
const req10 = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'disp-req-10', timestamp: now }
});
assert.equal(req10[0].payload.command, 'APPROVE_ENTRY');
assert.equal(req10[0].payload.card_id, 'CARD_VIP_01');
assert.equal(runner3.getContext().card_pool['CARD_VIP_01'], 'HELD', 'Thẻ lúc này PHẢI ở trạng thái HELD (chưa giao thẻ)');
assert.equal(runner3.getContext().pending.entry, null, 'Chưa ghi giờ tính phí khi thẻ mới chỉ HELD');

const cmdId10 = req10[0].payload.gate_command_id || req10[0].payload.request_id;
// ESP32 phản hồi ACK
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cmdId10, accepted: true }
});

// Sự kiện xác nhận giao thẻ mô phỏng có mã lệnh gate_command_id và UID
const handoverTime = now + 2500;
const dispenseConfirm = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: {
    event: 'CARD_DISPENSED',
    command: 'CONFIRM_CARD_DISPENSED',
    gate_command_id: cmdId10,
    request_id: 'disp-req-10',
    card_id: 'CARD_VIP_01',
    timestamp: handoverTime
  }
});
assert.equal(dispenseConfirm[1].payload.event, 'CARD_DISPENSE_CONFIRMED');
assert.equal(runner3.getContext().card_pool['CARD_VIP_01'], 'DISPENSED', 'Thẻ chuyển sang DISPENSED sau xác nhận giao thẻ');
assert.equal(runner3.getContext().pending.entry, handoverTime, 'Đã ghi đúng mốc giờ tính phí tại sự kiện xác nhận giao thẻ!');

// Xe qua cổng an toàn -> IN_USE
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: cmdId10, direction: 'ENTRY' }
});
assert.equal(runner3.getContext().card_pool['CARD_VIP_01'], 'IN_USE');
assert.equal(runner3.getContext().sessions['CARD_VIP_01'].entry, handoverTime);

// -------------------------------------------------------------------------
// TEST 11: CA MẤT ACK (TIMEOUT KHI THẺ CÒN HELD -> XÁC ĐỊNH CHƯA GIAO -> TRẢ VỀ IDLE)
// -------------------------------------------------------------------------
console.log('Test 11: Ca mất ACK -> Thẻ còn HELD (xác định chưa giao) -> Trả về IDLE...');
const req11 = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'disp-req-11', timestamp: now }
});
assert.equal(req11[0].payload.card_id, 'CARD_CAR_02');
assert.equal(runner3.getContext().card_pool['CARD_CAR_02'], 'HELD');

// Giả lập timeout (hết 15s mà không nhận được ACK từ ESP32)
ctx3 = runner3.getContext();
ctx3.pending.expires = now - 1; // Làm quá hạn
runner3.dispatch({ topic: 'parking_tick', payload: {} });

ctx3 = runner3.getContext();
assert.equal(ctx3.pending, null, 'Pending đã bị hủy do timeout');
assert.equal(ctx3.card_pool['CARD_CAR_02'], 'IDLE', 'Vì xác định chưa giao (còn HELD), thẻ an toàn trả về kho rảnh IDLE!');

// -------------------------------------------------------------------------
// TEST 12: CA BÁO ĐỘNG SAU ACK (THẺ ĐÃ GIAO DISPENSED -> CHUYỂN SANG NEEDS_RECOVERY)
// -------------------------------------------------------------------------
console.log('Test 12: Ca báo động sau ACK -> Thẻ đã DISPENSED -> Chuyển sang NEEDS_RECOVERY...');
const req12 = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'disp-req-12', timestamp: now }
});
const cmdId12 = req12[0].payload.request_id;
assert.equal(req12[0].payload.card_id, 'CARD_CAR_02');
// ACK từ ESP32
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cmdId12, accepted: true } });
// Xác nhận giao thẻ có đúng mã lệnh gate_command_id
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'CARD_DISPENSED', command: 'CONFIRM_CARD_DISPENSED', gate_command_id: cmdId12, request_id: 'disp-req-12', card_id: 'CARD_CAR_02', timestamp: now }
});
assert.equal(runner3.getContext().card_pool['CARD_CAR_02'], 'DISPENSED');

// Có chuông báo cháy khẩn cấp!
const alertMsg = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'EMERGENCY_ALERT', cause: 'Báo cháy thử nghiệm' }
});
ctx3 = runner3.getContext();
assert.equal(ctx3.emergency, true);
assert.equal(ctx3.pending, null);
assert.equal(ctx3.card_pool['CARD_CAR_02'], 'NEEDS_RECOVERY', 'Vì thẻ đã giao ra ngoài, báo động buộc thẻ chuyển sang NEEDS_RECOVERY!');
assert.ok(alertMsg[2].payload.includes('[CHỜ THU HỒI: CARD_CAR_02]'), 'Dashboard hiển thị cảnh báo thẻ chờ thu hồi!');

// Hủy trạng thái khẩn cấp để tiếp tục thử nghiệm
runner3.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'EMERGENCY_RESOLVED' } });

// -------------------------------------------------------------------------
// TEST 13: CA THU HỒI THIẾU UID & CHỈ ÁP DỤNG CHO THẺ CHỜ THU HỒI
// -------------------------------------------------------------------------
console.log('Test 13: Thu hồi thiếu UID hoặc sai trạng thái -> Từ chối...');
// 13a. Thiếu UID
const recNoUid = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'RECOVER_CARD', request_id: 'rec-fail-1' }
});
assert.equal(recNoUid[1].payload.event, 'REQUEST_REJECTED');
assert.equal(recNoUid[1].payload.reason, 'Từ chối thu hồi: Lệnh yêu cầu cung cấp UID thẻ cụ thể');

// 13b. UID là 'ALL' (không cụ thể)
const recAll = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'RECOVER_CARD', card_id: 'ALL', request_id: 'rec-fail-2' }
});
assert.equal(recAll[1].payload.event, 'REQUEST_REJECTED');

// 13c. Thu hồi thẻ đang IDLE (không ở trạng thái NEEDS_RECOVERY)
const recIdle = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'RECOVER_CARD', card_id: 'CARD_CAR_03', request_id: 'rec-fail-3' }
});
assert.equal(recIdle[1].payload.event, 'REQUEST_REJECTED');
assert.ok(recIdle[1].payload.reason.includes('không ở trạng thái chờ thu hồi'));

// 13d. Thu hồi đúng thẻ CARD_CAR_02 đang ở NEEDS_RECOVERY -> Thành công!
const recValid = runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'RECOVER_CARD', card_id: 'CARD_CAR_02', request_id: 'rec-success' }
});
assert.equal(recValid[1].payload.event, 'CARD_RECOVERED');
assert.equal(recValid[1].payload.success, true);
assert.equal(runner3.getContext().card_pool['CARD_CAR_02'], 'IDLE', 'CARD_CAR_02 đã được thu hồi an toàn về kho rảnh IDLE');

// -------------------------------------------------------------------------
// TEST 14: XE QUA NHƯNG CHƯA CÓ XÁC NHẬN NHẬN LẠI THẺ -> KHÔNG TÁI CẤP UID
// -------------------------------------------------------------------------
console.log('Test 14: Xe qua cổng ra nhưng chưa có xác nhận nhận lại thẻ -> KHÔNG tái cấp UID về IDLE...');
// Xe CARD_VIP_01 đang trong bãi, tới cabin quẹt thẻ
const turnId14 = 'turn-CARD_VIP_01-test14';
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'SCAN_NFC', event: 'CARD_SWIPE_EXIT', card_id: 'CARD_VIP_01', turn_id: turnId14, direction: 'EXIT', request_id: 'exit-14' }
});
assert.equal(runner3.getContext().pending.cardCollected, false, 'Chưa xác nhận nhận lại thẻ');

// Giả định xe qua cổng mà KHÔNG CÓ xác nhận CONFIRM_PAYMENT (hoặc bypass)
runner3.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: undefined, direction: 'EXIT' }
});
// Thẻ TUYỆT ĐỐI KHÔNG được đưa về IDLE!
assert.notEqual(runner3.getContext().card_pool['CARD_VIP_01'], 'IDLE', 'Chưa xác nhận nhận lại thẻ thì KHÔNG ĐƯỢC tái cấp UID!');

// -------------------------------------------------------------------------
// TEST 15: CHẠY LẠI KỊCH BẢN CHUẨN: A VÀO -> B VÀO -> A RA TRƯỚC (CỔNG ĐÓNG KHI CHƯA XÁC NHẬN THU)
// -------------------------------------------------------------------------
console.log('Test 15: Chạy lại kịch bản chuẩn: A vào -> B vào -> A ra trước (cổng đóng khi chưa xác nhận)...');

// Dọn sạch và khởi tạo lại trạng thái bãi
const runnerFinal = createParkingCoreRunner();
runnerFinal.dispatch({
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

// 1. Xe A vào
const rA = runnerFinal.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'final-disp-A', timestamp: now }
});
const cIdA = rA[0].payload.request_id;
assert.equal(rA[0].payload.card_id, 'CARD_VIP_01');
runnerFinal.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cIdA, accepted: true } });
runnerFinal.dispatch({ topic: 'hcmus/iot/smartparking/requests', payload: { event: 'CARD_DISPENSED', command: 'CONFIRM_CARD_DISPENSED', gate_command_id: cIdA, request_id: 'final-disp-A', card_id: 'CARD_VIP_01', timestamp: now } });
runnerFinal.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: cIdA, direction: 'ENTRY' } });
assert.equal(runnerFinal.getContext().card_pool['CARD_VIP_01'], 'IN_USE');

// 2. Xe B vào
const rB = runnerFinal.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', request_id: 'final-disp-B', timestamp: now }
});
const cIdB = rB[0].payload.request_id;
assert.equal(rB[0].payload.card_id, 'CARD_CAR_02');
runnerFinal.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cIdB, accepted: true } });
runnerFinal.dispatch({ topic: 'hcmus/iot/smartparking/requests', payload: { event: 'CARD_DISPENSED', command: 'CONFIRM_CARD_DISPENSED', gate_command_id: cIdB, request_id: 'final-disp-B', card_id: 'CARD_CAR_02', timestamp: now } });
runnerFinal.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: cIdB, direction: 'ENTRY' } });
assert.equal(runnerFinal.getContext().card_pool['CARD_CAR_02'], 'IN_USE');

// 3. Xe A ra trước: Dừng tại cabin làn ra, quét thẻ CARD_VIP_01
const tA = 'turn-CARD_VIP_01-final';
const sA = runnerFinal.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'SCAN_NFC', event: 'CARD_SWIPE_EXIT', card_id: 'CARD_VIP_01', turn_id: tA, direction: 'EXIT', request_id: 'final-exit-A' }
});

// KIỂM TRA QUAN TRỌNG: CỔNG PHẢI VẪN ĐÓNG!
assert.equal(sA[0], null, 'CỔNG VẪN ĐÓNG! Tuyệt đối không phát APPROVE_EXIT khi chưa xác nhận thu tiền');
assert.equal(sA[1].payload.event, 'PAYMENT_PENDING');
assert.equal(runnerFinal.getContext().pending.stage, 'review');

// Nhân viên xác nhận đã thu tiền VÀ đã nhận lại thẻ đúng turn_id
const confA = runnerFinal.dispatch({
  topic: 'operator_confirm',
  payload: { command: 'CONFIRM_PAYMENT', turn_id: tA, card_id: 'CARD_VIP_01' }
});
assert.ok(confA[0], 'Sau khi xác nhận đúng turn_id, Node-RED duyệt phát lệnh APPROVE_EXIT mở barie');
const eCmdA = confA[0].payload.request_id;
assert.equal(runnerFinal.getContext().pending.cardCollected, true, 'Đã xác nhận nhận lại thẻ');
runnerFinal.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', command: 'APPROVE_EXIT', request_id: eCmdA, accepted: true } });

// Giả định xe A lùi lại chưa ra (passage_confirmed: false) -> BẢO LƯU KHOẢN ĐÃ THU
runnerFinal.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', passage_confirmed: false, gate_command_id: eCmdA, direction: 'EXIT' }
});
assert.ok(runnerFinal.getContext().sessions['CARD_VIP_01'], 'Phiên của A KHÔNG bị xóa khi xe chưa ra');
assert.equal(runnerFinal.getContext().sessions['CARD_VIP_01'].paidFee, 0, 'Khoản đã thu được bảo lưu');

// Xe A tiến lên quẹt lại -> cước = 0 VNĐ
const retrySwipeA = runnerFinal.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { command: 'SCAN_NFC', event: 'CARD_SWIPE_EXIT', card_id: 'CARD_VIP_01', turn_id: 'turn-A-retry', direction: 'EXIT', request_id: 'exit-retry-A' }
});
assert.equal(retrySwipeA[1].payload.fee, 0, 'Đã thu tiền trước đó -> cước quẹt lại = 0 VNĐ');

const retryConfA = runnerFinal.dispatch({
  topic: 'operator_confirm',
  payload: { command: 'CONFIRM_PAYMENT', turn_id: 'turn-A-retry', card_id: 'CARD_VIP_01' }
});
const retryCmdA = retryConfA[0].payload.request_id;
runnerFinal.dispatch({ topic: 'hcmus/iot/smartparking/events', payload: { event: 'COMMAND_ACK', request_id: retryCmdA, accepted: true } });

// Xe A qua cổng an toàn -> Thu hồi thẻ về IDLE
runnerFinal.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', passage_confirmed: true, gate_command_id: retryCmdA, direction: 'EXIT' }
});

assert.equal(runnerFinal.getContext().sessions['CARD_VIP_01'], undefined, 'Phiên xe A đã đóng hoàn tất');
assert.equal(runnerFinal.getContext().card_pool['CARD_VIP_01'], 'IDLE', 'CARD_VIP_01 đã được tái cấp về kho rảnh IDLE!');
assert.ok(runnerFinal.getContext().sessions['CARD_CAR_02'], 'Xe B vẫn đang đỗ an toàn trong bãi!');


// =========================================================================
// TEST BỔ SUNG PROMPT 3: KIỂM THỬ QUA ĐƯỜNG SERIALIZE CỦA MQTT CLIENT CHO 3 CA:
// 1. Bản tin giao cũ của cùng UID (stale gate_command_id) -> bị từ chối
// 2. Bản tin giao lặp không đổi giờ -> duplicate: true, giữ nguyên entry ban đầu
// 3. Xe qua nhưng thiếu xác nhận giao -> bỏ fallback, chuyển NEEDS_RECONCILIATION, không tái cấp UID
// =========================================================================
console.log('\n--- BẮT ĐẦU TEST QUA ĐƯỜNG SERIALIZE CỦA MQTT CLIENT CHO 3 CA ĐẶC THÙ ---');

// Helper mô phỏng chính xác đường truyền MQTT client: serialize payload sang JSON string rồi parse lại
function dispatchViaMqtt(runnerInst: any, topic: string, payload: any) {
  const jsonStr = JSON.stringify(payload);
  const parsed = JSON.parse(jsonStr);
  return runnerInst.dispatch({ topic, payload: parsed });
}

const runnerMqtt = createParkingCoreRunner();
dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/status', {
  device_id: 'HCMUS_ESP32_SmartParking_Node',
  free_slots: 4,
  total_slots: 4,
  barrier_open: false,
  emergency: false,
  sprinkler_active: false,
  mq2_value: 120,
  slots: { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'FREE' }
});

// -------------------------------------------------------------------------
// TEST 16A (CA 1): BẢN TIN GIAO CŨ CỦA CÙNG UID (STALE GATE_COMMAND_ID BỊ TỪ CHỐI)
// -------------------------------------------------------------------------
console.log('Test 16a: Bản tin giao cũ của cùng UID (stale gate_command_id) qua đường serialize MQTT...');
const entryReqA = dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/requests', {
  event: 'DISPENSE_REQUEST',
  command: 'DISPENSE_CARD',
  direction: 'ENTRY',
  client_request_id: 'mqtt-client-req-01',
  request_id: 'mqtt-client-req-01',
  timestamp: now
});

assert.ok(entryReqA[0], 'Phát lệnh APPROVE_ENTRY');
assert.equal(entryReqA[0].payload.card_id, 'CARD_VIP_01');
const currentGateCmdId = entryReqA[0].payload.gate_command_id;
assert.ok(currentGateCmdId.startsWith('cmd-entry-'));
assert.equal(runnerMqtt.getContext().card_pool['CARD_VIP_01'], 'HELD');
assert.equal(runnerMqtt.getContext().pending.cardDispensed, false);

// Client gửi bản tin CARD_DISPENSED mang cùng card_id CARD_VIP_01 nhưng mang mã lệnh cũ từ phiên trước
const staleGateCmdId = 'cmd-entry-STALE-OLD-9999';
const staleDispenseMsg = dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/requests', {
  event: 'CARD_DISPENSED',
  command: 'CONFIRM_CARD_DISPENSED',
  direction: 'ENTRY',
  card_id: 'CARD_VIP_01',
  gate_command_id: staleGateCmdId,
  request_id: 'mqtt-client-stale-02',
  timestamp: now + 500
});

assert.equal(staleDispenseMsg[0], null, 'Không phát lệnh phần cứng');
assert.ok(staleDispenseMsg[1], 'Phải trả về phản hồi nghiệp vụ');
assert.equal(staleDispenseMsg[1].payload.event, 'REQUEST_REJECTED', 'Bản tin giao cũ bị từ chối');
assert.ok(staleDispenseMsg[1].payload.reason.includes('Mã lệnh gate_command_id hoặc UID không khớp'));
assert.equal(runnerMqtt.getContext().card_pool['CARD_VIP_01'], 'HELD', 'Thẻ vẫn giữ trạng thái HELD, chưa xác nhận giao');
assert.equal(runnerMqtt.getContext().pending.cardDispensed, false, 'Chưa xác nhận giao thẻ');
assert.equal(runnerMqtt.getContext().pending.entry, null, 'Chưa ghi giờ tính phí');

// -------------------------------------------------------------------------
// TEST 16B (CA 2): BẢN TIN GIAO LẶP KHÔNG ĐỔI GIỜ (DUPLICATE: TRUE, GIỮ NGUYÊN ENTRY TIME)
// -------------------------------------------------------------------------
console.log('Test 16b: Bản tin giao lặp không đổi giờ qua đường serialize MQTT...');
const t1_handover = now + 2000;
// Gửi bản tin giao thẻ hợp lệ lần 1
const validDispense1 = dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/requests', {
  event: 'CARD_DISPENSED',
  command: 'CONFIRM_CARD_DISPENSED',
  direction: 'ENTRY',
  card_id: 'CARD_VIP_01',
  gate_command_id: currentGateCmdId,
  client_request_id: 'mqtt-client-req-01',
  request_id: currentGateCmdId,
  timestamp: t1_handover
});

assert.ok(validDispense1[1], 'Nhận phản hồi CARD_DISPENSE_CONFIRMED');
assert.equal(validDispense1[1].payload.event, 'CARD_DISPENSE_CONFIRMED');
assert.equal(validDispense1[1].payload.duplicate, false, 'Lần 1 không phải duplicate');
assert.equal(validDispense1[1].payload.entry_time, t1_handover);
assert.equal(runnerMqtt.getContext().card_pool['CARD_VIP_01'], 'DISPENSED');
assert.equal(runnerMqtt.getContext().pending.entry, t1_handover);

// Giả lập mạng MQTT chập chờn khiến client gửi lặp lại bản tin giao thẻ sau 8 giây với timestamp mới t2
const t2_retransmit = now + 10000;
const duplicateDispense = dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/requests', {
  event: 'CARD_DISPENSED',
  command: 'CONFIRM_CARD_DISPENSED',
  direction: 'ENTRY',
  card_id: 'CARD_VIP_01',
  gate_command_id: currentGateCmdId,
  client_request_id: 'mqtt-client-req-01-retry',
  request_id: currentGateCmdId,
  timestamp: t2_retransmit
});

assert.ok(duplicateDispense[1], 'Nhận phản hồi bản tin lặp');
assert.equal(duplicateDispense[1].payload.event, 'CARD_DISPENSE_CONFIRMED');
assert.equal(duplicateDispense[1].payload.duplicate, true, 'Hệ thống nhận diện chính xác bản tin duplicate: true');
assert.equal(duplicateDispense[1].payload.entry_time, t1_handover, 'Entry time trả về giữ nguyên mốc t1');
assert.equal(runnerMqtt.getContext().pending.entry, t1_handover, 'Pending entry TUYỆT ĐỐI KHÔNG BỊ GHI ĐÈ sang t2!');

// ESP32 gửi COMMAND_ACK mở barie thành công
dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/events', {
  event: 'COMMAND_ACK',
  command: 'APPROVE_ENTRY',
  gate_command_id: currentGateCmdId,
  request_id: currentGateCmdId,
  accepted: true
});

// Xe 1 qua cổng an toàn sau ACK -> tạo session thành công với mốc t1
dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/events', {
  event: 'BARRIER_CLOSED',
  barrier_open: false,
  passage_confirmed: true,
  gate_command_id: currentGateCmdId,
  direction: 'ENTRY'
});
assert.equal(runnerMqtt.getContext().sessions['CARD_VIP_01'].entry, t1_handover);
assert.equal(runnerMqtt.getContext().card_pool['CARD_VIP_01'], 'IN_USE');

// -------------------------------------------------------------------------
// TEST 16C (CA 3): XE QUA NHƯNG THIẾU XÁC NHẬN GIAO (BỎ FALLBACK, CHUYỂN NEEDS_RECONCILIATION)
// -------------------------------------------------------------------------
console.log('Test 16c: Xe qua nhưng thiếu xác nhận giao thẻ (bỏ fallback, chuyển NEEDS_RECONCILIATION, không tái cấp)...');
const entryReqB = dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/requests', {
  event: 'DISPENSE_REQUEST',
  command: 'DISPENSE_CARD',
  direction: 'ENTRY',
  client_request_id: 'mqtt-client-req-B',
  request_id: 'mqtt-client-req-B',
  timestamp: now + 15000
});

assert.equal(entryReqB[0].payload.card_id, 'CARD_CAR_02');
const gateCmdIdB = entryReqB[0].payload.gate_command_id;
assert.equal(runnerMqtt.getContext().card_pool['CARD_CAR_02'], 'HELD');

// ESP32 gửi COMMAND_ACK
dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/events', {
  event: 'COMMAND_ACK',
  command: 'APPROVE_ENTRY',
  gate_command_id: gateCmdIdB,
  request_id: gateCmdIdB,
  accepted: true
});

// KHÔNG CÓ BẢN TIN CARD_DISPENSED NÀO ĐƯỢC GỬI! (Giả lập mất bản tin hoặc lỗi kẹt cảm biến máy nhả thẻ)
// Xe tiến qua barie -> ESP32 gửi BARRIER_CLOSED passage_confirmed: true
const barrierClosedWithoutDispense = dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/events', {
  event: 'BARRIER_CLOSED',
  barrier_open: false,
  passage_confirmed: true,
  gate_command_id: gateCmdIdB,
  direction: 'ENTRY'
});

// KIỂM TRA BỎ HOÀN TOÀN FALLBACK 'entry: q.entry || now':
assert.equal(runnerMqtt.getContext().sessions['CARD_CAR_02'], undefined, 'TUYỆT ĐỐI KHÔNG fallback tạo session bình thường khi thiếu bằng chứng giao thẻ!');
assert.equal(runnerMqtt.getContext().card_pool['CARD_CAR_02'], 'NEEDS_RECONCILIATION', 'CARD_CAR_02 lập tức chuyển sang trạng thái NEEDS_RECONCILIATION!');
assert.ok(barrierClosedWithoutDispense[1], 'Phát sự kiện nghiệp vụ kiểm toán');
assert.equal(barrierClosedWithoutDispense[1].payload.event, 'ENTRY_AUDIT_REQUIRED');
assert.equal(barrierClosedWithoutDispense[1].payload.card_id, 'CARD_CAR_02');
assert.ok(barrierClosedWithoutDispense[1].payload.reason.includes('thiếu bằng chứng xác nhận giao thẻ'));

// KIỂM TRA HỒ SƠ ĐỐI SOÁT ĐÃ ĐƯỢC LƯU ĐẦY ĐỦ:
const auditRecB = runnerMqtt.getContext().audit_records['CARD_CAR_02'];
assert.ok(auditRecB, 'Hồ sơ đối soát của CARD_CAR_02 phải được lưu');
assert.equal(auditRecB.card_id, 'CARD_CAR_02');
assert.equal(auditRecB.slot_id, '');
assert.equal(auditRecB.gate_command_id, gateCmdIdB);

// Thử yêu cầu cấp thẻ cho xe tiếp theo: THẺ CARD_CAR_02 VÀ SUẤT TRONG HẦM ĐỀU ĐƯỢC GIỮ KHỎI CẤP LẠI!
const nextReq = dispatchViaMqtt(runnerMqtt, 'hcmus/iot/smartparking/requests', {
  event: 'DISPENSE_REQUEST',
  command: 'DISPENSE_CARD',
  direction: 'ENTRY',
  client_request_id: 'mqtt-client-req-C',
  request_id: 'mqtt-client-req-C',
  timestamp: now + 20000
});
assert.notEqual(nextReq[0].payload.card_id, 'CARD_CAR_02', 'CARD_CAR_02 KHÔNG được tái cấp khi đang chờ đối soát!');
assert.equal(nextReq[0].payload.card_id, 'CARD_CAR_03', 'Hệ thống an toàn cấp thẻ rảnh tiếp theo CARD_CAR_03');
assert.equal(nextReq[3].payload.capacity.audit_count, 1, 'Hồ sơ đối soát vẫn giữ 1 suất trong hầm');
assert.equal(nextReq[3].payload.capacity.available_slots, 1, 'Còn 1 chỗ trống (1 active + 1 audit + 1 pending)');

// Nhân viên kiểm tra đối soát camera và bấm nút thu hồi UID CARD_CAR_02 trên Dashboard
const recoverCar2 = dispatchViaMqtt(runnerMqtt, 'operator_recover', {
  command: 'RECOVER_CARD',
  card_id: 'CARD_CAR_02',
  gate_command_id: gateCmdIdB,
  client_request_id: 'op-recover-01',
  request_id: 'op-recover-01'
});
assert.ok(recoverCar2[1], 'Nhận phản hồi thu hồi thẻ');
assert.equal(recoverCar2[1].payload.event, 'CARD_RECOVERED');
assert.equal(recoverCar2[1].payload.card_id, 'CARD_CAR_02');
assert.equal(recoverCar2[1].payload.freed_slot, null, 'Giải phóng suất đối soát, không còn khái niệm gắn ô cứng');
assert.equal(recoverCar2[3].payload.capacity.audit_count, 0, 'Hồ sơ đối soát đã giải phóng khỏi tổng xe trong hầm');
assert.equal(runnerMqtt.getContext().card_pool['CARD_CAR_02'], 'IDLE', 'CARD_CAR_02 đã được thu hồi an toàn về kho rảnh IDLE!');
assert.equal(runnerMqtt.getContext().audit_records['CARD_CAR_02'], undefined, 'Hồ sơ đối soát đã được dọn sạch');


// =========================================================================
// TEST 17: KIỂM THỬ TRỰC TIẾP TRÊN PARKING_CORE CHO HAI LỖI:
// 1. BARRIER_CLOSED dù true hay false đều phải mang mã lệnh mở hiện tại và chỉ được xử lý ở bước chờ xe qua sau ACK hợp lệ
//    (Bản tin thiếu mã, sai mã hoặc đến trước ACK không được đóng phiên, hủy lượt hay trả UID về kho).
// 2. Xe đã qua cổng vào nhưng thiếu xác nhận giao thẻ: lưu hồ sơ đối soát (UID, ô, mã lệnh),
//    giữ ô và UID khỏi cấp lại cho đến khi nhân viên xác nhận tình trạng xe và thẻ.
// =========================================================================
console.log('\n--- BẮT ĐẦU TEST 17: KIỂM THỬ TRỰC TIẾP HAI NHÁNH KẾT THÚC VÀ ĐỐI SOÁT ---');

const runner17 = createParkingCoreRunner();
runner17.dispatch({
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

// -------------------------------------------------------------------------
// 17.1. BARRIER_CLOSED ĐẾN TRƯỚC KHI CÓ ACK (stage === 'command')
// -------------------------------------------------------------------------
console.log('Test 17.1: BARRIER_CLOSED đến trước khi có ACK -> Từ chối, không đóng phiên, không trả UID...');
const req17 = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'req-17-01', request_id: 'req-17-01', timestamp: now }
});
const cmdId17 = req17[0].payload.gate_command_id;
assert.equal(runner17.getContext().pending.stage, 'command', 'Lệnh mới phát, đang ở stage command chờ ACK');
assert.equal(runner17.getContext().card_pool['CARD_VIP_01'], 'HELD');

// 17.1a: BARRIER_CLOSED (true) đến trước ACK
const earlyCloseTrue = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: cmdId17, direction: 'ENTRY' }
});
assert.equal(earlyCloseTrue[1].payload.event, 'REQUEST_REJECTED', 'Bản tin đến trước ACK phải bị từ chối');
assert.ok(earlyCloseTrue[1].payload.reason.includes('đến trước khi nhận ACK hợp lệ'));
assert.ok(runner17.getContext().pending, 'Pending TUYỆT ĐỐI KHÔNG BỊ HỦY khi nhận BARRIER_CLOSED trước ACK');
assert.equal(runner17.getContext().pending.stage, 'command', 'Vẫn ở stage command');
assert.equal(runner17.getContext().sessions['CARD_VIP_01'], undefined, 'Chưa tạo session');
assert.equal(runner17.getContext().card_pool['CARD_VIP_01'], 'HELD', 'Thẻ vẫn là HELD');

// 17.1b: BARRIER_CLOSED (false) đến trước ACK
const earlyCloseFalse = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: false, gate_command_id: cmdId17, direction: 'ENTRY' }
});
assert.equal(earlyCloseFalse[1].payload.event, 'REQUEST_REJECTED', 'BARRIER_CLOSED(false) trước ACK cũng bị từ chối');
assert.ok(runner17.getContext().pending, 'Pending không bị hủy');
assert.equal(runner17.getContext().card_pool['CARD_VIP_01'], 'HELD', 'UID không bị trả về kho khi bản tin đến trước ACK');

// -------------------------------------------------------------------------
// 17.2. BARRIER_CLOSED THIẾU MÃ HOẶC SAI MÃ LỆNH (KỂ CẢ SAU KHI ĐÃ CÓ ACK)
// -------------------------------------------------------------------------
console.log('Test 17.2: BARRIER_CLOSED thiếu mã hoặc sai mã lệnh sau ACK -> Từ chối, không đóng phiên, không trả UID...');
// ESP32 gửi ACK hợp lệ -> chuyển stage sang passage
runner17.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', gate_command_id: cmdId17, request_id: cmdId17, accepted: true }
});
assert.equal(runner17.getContext().pending.stage, 'passage', 'Đã chuyển sang stage passage chờ xe qua');

// 17.2a: Thiếu mã lệnh (gate_command_id = undefined hoặc '')
const missingCmdTrue = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, direction: 'ENTRY' }
});
assert.equal(missingCmdTrue[1].payload.event, 'REQUEST_REJECTED');
assert.ok(missingCmdTrue[1].payload.reason.includes('thiếu mã lệnh gate_command_id'));
assert.ok(runner17.getContext().pending, 'Pending vẫn được bảo toàn');

const missingCmdFalse = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: false, direction: 'ENTRY' }
});
assert.equal(missingCmdFalse[1].payload.event, 'REQUEST_REJECTED');
assert.ok(runner17.getContext().pending, 'Pending vẫn được bảo toàn');
assert.equal(runner17.getContext().card_pool['CARD_VIP_01'], 'HELD', 'UID không bị trả về kho');

// 17.2b: Sai mã lệnh (gate_command_id = 'cmd-wrong-999')
const wrongCmdTrue = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: 'cmd-entry-WRONG-999', direction: 'ENTRY' }
});
assert.equal(wrongCmdTrue[1].payload.event, 'REQUEST_REJECTED');
assert.ok(wrongCmdTrue[1].payload.reason.includes('không khớp với lệnh mở hiện tại'));
assert.ok(runner17.getContext().pending, 'Pending vẫn được bảo toàn');

const wrongCmdFalse = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: false, gate_command_id: 'cmd-entry-WRONG-999', direction: 'ENTRY' }
});
assert.equal(wrongCmdFalse[1].payload.event, 'REQUEST_REJECTED');
assert.ok(runner17.getContext().pending, 'Pending vẫn được bảo toàn');
assert.equal(runner17.getContext().card_pool['CARD_VIP_01'], 'HELD', 'UID không bị trả về kho');

// -------------------------------------------------------------------------
// 17.3. XE QUA CỔNG NHƯNG THIẾU XÁC NHẬN GIAO THẺ -> LƯU HỒ SƠ ĐỐI SOÁT (UID, Ô, MÃ LỆNH) & GIỮ Ô + UID
// -------------------------------------------------------------------------
console.log('Test 17.3: Xe qua cổng thiếu xác nhận giao thẻ -> Lưu hồ sơ đối soát (UID, ô, mã lệnh) & giữ ô + UID...');
// Xe qua barie với ĐÚNG mã lệnh mở cmdId17, nhưng KHÔNG có CARD_DISPENSED
const auditClose = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: cmdId17, direction: 'ENTRY' }
});

assert.equal(auditClose[1].payload.event, 'ENTRY_AUDIT_REQUIRED');
assert.equal(runner17.getContext().card_pool['CARD_VIP_01'], 'NEEDS_RECONCILIATION');

// Kiểm tra hồ sơ đối soát gồm đầy đủ: UID, ô và mã lệnh
const auditRec17 = runner17.getContext().audit_records['CARD_VIP_01'];
assert.ok(auditRec17, 'Phải tạo và lưu hồ sơ đối soát');
assert.equal(auditRec17.card_id, 'CARD_VIP_01', 'Lưu đúng UID');
assert.equal(auditRec17.slot_id, '', 'Không gán cứng ô đỗ');
assert.equal(auditRec17.gate_command_id, cmdId17, 'Lưu đúng mã lệnh');

// Kiểm tra giữ suất đối soát và UID CARD_VIP_01 khỏi cấp lại cho xe tiếp theo
const car2Req17 = runner17.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'req-17-02', request_id: 'req-17-02', timestamp: now + 5000 }
});
assert.notEqual(car2Req17[0].payload.card_id, 'CARD_VIP_01', 'CARD_VIP_01 đang chờ đối soát, không cấp lại');
assert.equal(car2Req17[0].payload.card_id, 'CARD_CAR_02', 'Cấp UID rảnh tiếp theo CARD_CAR_02');
assert.equal(car2Req17[3].payload.capacity.audit_count, 1, 'Giữ đúng 1 suất chờ đối soát');
assert.equal(car2Req17[3].payload.capacity.available_slots, 2, '4 - (1 đối soát + 1 xe mới vào) = 2 chỗ trống');

// -------------------------------------------------------------------------
// 17.4. NHÂN VIÊN XÁC NHẬN TÌNH TRẠNG XE VÀ THẺ (CONFIRM_AUDIT HOẶC RECOVER_CARD)
// -------------------------------------------------------------------------
console.log('Test 17.4: Nhân viên xác nhận tình trạng xe và thẻ...');
// 17.4a: Nhân viên xác nhận xe thực tế đang đỗ trong hầm -> Kích hoạt phiên đỗ xe
const auditConfirmResult = runner17.dispatch({
  topic: 'operator_audit',
  payload: { command: 'CONFIRM_AUDIT', card_id: 'CARD_VIP_01', gate_command_id: cmdId17 }
});
assert.equal(auditConfirmResult[1].payload.event, 'AUDIT_CONFIRMED');
assert.equal(auditConfirmResult[1].payload.card_id, 'CARD_VIP_01');
assert.equal(auditConfirmResult[1].payload.slot_id, '');
assert.equal(runner17.getContext().card_pool['CARD_VIP_01'], 'IN_USE');
assert.ok(runner17.getContext().sessions['CARD_VIP_01'], 'Phiên đỗ xe của CARD_VIP_01 đã được kích hoạt');
assert.equal(runner17.getContext().sessions['CARD_VIP_01'].slot_id, '');
assert.equal(runner17.getContext().audit_records['CARD_VIP_01'], undefined, 'Hồ sơ đối soát đã được giải phóng sau khi xác nhận');

// -------------------------------------------------------------------------
// TEST 18: NGHIỆM THU ĐẦY ĐỦ THAO TÁC ĐỐI SOÁT TRÊN FLOWFUSE (PROMPT 4)
// Phân biệt thẻ chờ thu hồi vs hồ sơ đối soát
// Nghiệm thu Lựa chọn 1: "Xe đang đỗ — xác nhận phiên" (giữ ô & UID)
// Nghiệm thu Lựa chọn 2: "Xe không còn trong bãi, đã nhận lại thẻ — nhả ô và UID" (giải phóng cả hai)
// Ràng buộc thao tác gắn đúng hồ sơ đang hiển thị
// -------------------------------------------------------------------------
console.log('\n--- BẮT ĐẦU TEST 18: NGHIỆM THU ĐỐI SOÁT FLOWFUSE (LỰA CHỌN 1 & 2) ---');
const runner18 = createParkingCoreRunner();

// Thiết lập bãi xe ban đầu: 4 ô rảnh, kho thẻ đủ 4 thẻ
runner18.dispatch({
  topic: 'hcmus/iot/smartparking/status',
  payload: {
    slots: { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'FREE' },
    barrier_open: false,
    emergency: false,
    mq2_value: 120,
    sprinkler_active: false
  }
});

// 18.1. TẠO ĐỒNG THỜI 1 THẺ CHỜ THU HỒI (NEEDS_RECOVERY) VÀ 1 HỒ SƠ ĐỐI SOÁT (NEEDS_RECONCILIATION)
console.log('Test 18.1: Phân biệt rạch ròi thẻ chờ thu hồi và hồ sơ đối soát...');
// Xe 1: Cấp thẻ CARD_VIP_01 nhưng xe quay đầu không vào (passage_confirmed: false sau khi đã DISPENSED)
const req18_1 = runner18.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'req-18-1', request_id: 'req-18-1', timestamp: now }
});
const cmdId18_1 = req18_1[0].payload.request_id;
runner18.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cmdId18_1, accepted: true }
});
// Xác nhận đã giao thẻ
runner18.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'CARD_DISPENSED', command: 'CONFIRM_CARD_DISPENSED', card_id: 'CARD_VIP_01', gate_command_id: cmdId18_1, request_id: 'disp-ack-18-1', timestamp: now + 500 }
});
// Xe lùi lại không vào cổng
const retreatResult = runner18.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: false, gate_command_id: cmdId18_1, direction: 'ENTRY' }
});
// CARD_VIP_01 chuyển sang NEEDS_RECOVERY (thẻ chờ thu hồi vật lý)
assert.equal(runner18.getContext().card_pool['CARD_VIP_01'], 'NEEDS_RECOVERY');

// Xe 2: Xe vào qua barie nhưng thiếu xác nhận giao thẻ -> Tạo hồ sơ đối soát
const req18_2 = runner18.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'req-18-2', request_id: 'req-18-2', timestamp: now + 1000 }
});
const cmdId18_2 = req18_2[0].payload.request_id;
assert.equal(req18_2[0].payload.card_id, 'CARD_CAR_02');
assert.equal(req18_2[0].payload.slot_id, '');
assert.equal(req18_2[3].payload.capacity.available_slots, 3, 'Xe 1 quay đầu nên sức chứa còn 3/4 khi xe 2 vào');

runner18.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cmdId18_2, accepted: true }
});
// Xe qua barie nhưng KHÔNG có CARD_DISPENSED
const auditEvent18 = runner18.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: cmdId18_2, direction: 'ENTRY' }
});

// KIỂM TRA PHÂN BIỆT RẠCH RÒI TRÊN BẢN TIN TRUYỀN VỀ DASHBOARD:
const decisionPayload = auditEvent18[1].payload;
assert.equal(decisionPayload.event, 'ENTRY_AUDIT_REQUIRED');
// recovery_cards CHỈ chứa thẻ NEEDS_RECOVERY (CARD_VIP_01)
assert.deepEqual(decisionPayload.recovery_cards, ['CARD_VIP_01'], 'recovery_cards chỉ chứa thẻ chờ thu hồi vật lý');
// audit_list CHỈ chứa hồ sơ đối soát chưa rõ xe còn trong bãi
assert.ok(decisionPayload.audit_list && decisionPayload.audit_list.length === 1, 'audit_list chứa đúng 1 hồ sơ đối soát');
assert.equal(decisionPayload.audit_list[0].card_id, 'CARD_CAR_02');
assert.equal(decisionPayload.audit_list[0].slot_id, '');
assert.equal(decisionPayload.audit_list[0].gate_command_id, cmdId18_2);

// 18.2. THAO TÁC SAI HOẶC GẮN SAI HỒ SƠ -> BỊ TỪ CHỐI (KIỂM TRA CẢ UID VÀ GATE_COMMAND_ID)
console.log('Test 18.2: Ràng buộc thao tác gắn đúng hồ sơ đang hiển thị (từ chối khi thiếu/lệch mã lệnh)...');
// 18.2a: Bấm xác nhận đối soát với thẻ không có hồ sơ -> Từ chối
const wrongAuditConfirm = runner18.dispatch({
  topic: 'operator_audit',
  payload: { command: 'CONFIRM_AUDIT', card_id: 'CARD_VIP_01', gate_command_id: 'cmd-dummy' }
});
assert.equal(wrongAuditConfirm[1].payload.event, 'REQUEST_REJECTED');
assert.ok(wrongAuditConfirm[1].payload.reason.includes('Không tìm thấy hồ sơ đối soát'));
assert.ok(runner18.getContext().audit_records['CARD_CAR_02'], 'Hồ sơ CARD_CAR_02 không bị ảnh hưởng');

// 18.2b: Bấm xác nhận đối soát thiếu gate_command_id -> Backend từ chối
const missingCmdConfirm = runner18.dispatch({
  topic: 'operator_audit',
  payload: { command: 'CONFIRM_AUDIT', card_id: 'CARD_CAR_02' }
});
assert.equal(missingCmdConfirm[1].payload.event, 'REQUEST_REJECTED');
assert.ok(missingCmdConfirm[1].payload.reason.includes('thiếu hoặc lệch'));

// 18.2c: Bấm xác nhận đối soát lệch gate_command_id -> Backend từ chối
const wrongCmdConfirm = runner18.dispatch({
  topic: 'operator_audit',
  payload: { command: 'CONFIRM_AUDIT', card_id: 'CARD_CAR_02', gate_command_id: 'cmd-STALE-OLD-001' }
});
assert.equal(wrongCmdConfirm[1].payload.event, 'REQUEST_REJECTED');
assert.ok(wrongCmdConfirm[1].payload.reason.includes('thiếu hoặc lệch'));
assert.ok(runner18.getContext().audit_records['CARD_CAR_02'], 'Hồ sơ CARD_CAR_02 vẫn được bảo toàn');

// 18.2d: Bấm nhả ô & UID thiếu hoặc lệch gate_command_id trên hồ sơ đối soát -> Backend từ chối
const missingCmdRecover = runner18.dispatch({
  topic: 'operator_recover',
  payload: { command: 'RECOVER_CARD', card_id: 'CARD_CAR_02' }
});
assert.equal(missingCmdRecover[1].payload.event, 'REQUEST_REJECTED');
assert.ok(missingCmdRecover[1].payload.reason.includes('thiếu hoặc lệch'));

const wrongCmdRecover = runner18.dispatch({
  topic: 'operator_recover',
  payload: { command: 'RECOVER_CARD', card_id: 'CARD_CAR_02', gate_command_id: 'cmd-WRONG-OLD-002' }
});
assert.equal(wrongCmdRecover[1].payload.event, 'REQUEST_REJECTED');
assert.ok(wrongCmdRecover[1].payload.reason.includes('thiếu hoặc lệch'));
assert.ok(runner18.getContext().audit_records['CARD_CAR_02'], 'Hồ sơ CARD_CAR_02 vẫn được bảo toàn sau khi từ chối lệnh lệch mã');

// 18.3. NGHIỆM THU LỰA CHỌN 1: "Xe đang đỗ — xác nhận phiên" (CONFIRM_AUDIT)
console.log('Test 18.3: Nghiệm thu Lựa chọn 1: Xe đang đỗ — xác nhận phiên...');
const confirmOpt1 = runner18.dispatch({
  topic: 'operator_audit',
  payload: {
    command: 'CONFIRM_AUDIT',
    card_id: decisionPayload.audit_list[0].card_id,
    slot_id: decisionPayload.audit_list[0].slot_id,
    gate_command_id: decisionPayload.audit_list[0].gate_command_id
  }
});
assert.equal(confirmOpt1[1].payload.event, 'AUDIT_CONFIRMED');
assert.equal(confirmOpt1[1].payload.card_id, 'CARD_CAR_02');
assert.equal(confirmOpt1[1].payload.slot_id, '');
// Xác nhận phiên đỗ xe được kích hoạt, giữ 1 suất trong hầm và UID CARD_CAR_02 ở trạng thái IN_USE
assert.equal(runner18.getContext().card_pool['CARD_CAR_02'], 'IN_USE');
assert.ok(runner18.getContext().sessions['CARD_CAR_02'], 'Phiên gửi đã được lưu trong sessions');
assert.equal(runner18.getContext().sessions['CARD_CAR_02'].slot_id, '');
assert.equal(runner18.getContext().audit_records['CARD_CAR_02'], undefined, 'Hồ sơ đối soát đã được xóa');
// Phiên của CARD_CAR_02 đang giữ 1 suất nên khi xe mới vào chỉ còn 2/4 chỗ
const checkA1 = runner18.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'req-check-a1', request_id: 'req-check-a1', timestamp: now + 2000 }
});
assert.equal(checkA1[3].payload.capacity.available_slots, 2, 'Còn 2/4 chỗ (1 đang gửi + 1 đang vào)');

// 18.4. NGHIỆM THU LỰA CHỌN 2: "Xe không còn trong bãi, đã nhận lại thẻ — nhả ô và UID" (RECOVER_CARD)
console.log('Test 18.4: Nghiệm thu Lựa chọn 2: Xe không còn trong bãi — nhả ô và UID...');
// Cấp xe tiếp theo (CARD_CAR_03 vào ô A2), xe qua barie nhưng thiếu xác nhận giao thẻ -> Tạo hồ sơ đối soát thứ hai
const cmdId18_3 = checkA1[0].payload.request_id;
runner18.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cmdId18_3, accepted: true }
});
const auditEvent2 = runner18.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: cmdId18_3, direction: 'ENTRY' }
});
assert.equal(auditEvent2[1].payload.event, 'ENTRY_AUDIT_REQUIRED');
assert.ok(runner18.getContext().audit_records['CARD_CAR_03'], 'Đã tạo hồ sơ đối soát cho CARD_CAR_03');
assert.equal(runner18.getContext().card_pool['CARD_CAR_03'], 'NEEDS_RECONCILIATION');

// Thử bấm nhả ô & UID với mã lệnh cũ/lệch -> Bị từ chối
const wrongRecover18_4 = runner18.dispatch({
  topic: 'operator_recover',
  payload: { command: 'RECOVER_CARD', card_id: 'CARD_CAR_03', gate_command_id: 'cmd-stale-999' }
});
assert.equal(wrongRecover18_4[1].payload.event, 'REQUEST_REJECTED');
assert.ok(runner18.getContext().audit_records['CARD_CAR_03'], 'Hồ sơ CARD_CAR_03 không bị xóa nhầm');

// Nhân viên chọn Lựa chọn 2 từ FlowFuse Dashboard với ĐÚNG gate_command_id của dòng đang hiển thị:
const releaseOpt2 = runner18.dispatch({
  topic: 'operator_recover',
  payload: {
    command: 'RECOVER_CARD',
    card_id: 'CARD_CAR_03',
    slot_id: 'A2',
    gate_command_id: cmdId18_3
  }
});
assert.equal(releaseOpt2[1].payload.event, 'CARD_RECOVERED');
assert.equal(releaseOpt2[1].payload.card_id, 'CARD_CAR_03');
assert.equal(releaseOpt2[1].payload.freed_slot, null, 'Giải phóng suất đối soát');
assert.equal(releaseOpt2[3].payload.capacity.available_slots, 3, 'Còn lại 3/4 chỗ trống sau khi nhả hồ sơ đối soát');
assert.equal(runner18.getContext().card_pool['CARD_CAR_03'], 'IDLE', 'CARD_CAR_03 đã về kho rảnh IDLE');
assert.equal(runner18.getContext().audit_records['CARD_CAR_03'], undefined, 'Hồ sơ đối soát đã được xóa sạch');

// Kiểm tra suất trống và UID CARD_CAR_03 ngay lập tức sẵn sàng cấp lại cho xe mới!
const checkFreeA2 = runner18.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'req-check-free', request_id: 'req-check-free', timestamp: now + 3000 }
});
assert.equal(checkFreeA2[0].payload.card_id, 'CARD_CAR_03', 'CARD_CAR_03 đã được tái cấp ngay lập tức!');
assert.equal(checkFreeA2[3].payload.capacity.available_slots, 2, 'Cấp lại suất trống ngay lập tức (4 -> 3 -> 2)');
// Xóa pending sau kiểm tra để giải phóng cổng
runner18.getContext().pending = null;


// -------------------------------------------------------------------------
// 18.5. CÙNG UID ĐƯỢC CẤP LẠI RỒI THAO TÁC TỪ HỒ SƠ CŨ
// Yêu cầu: Xác nhận phiên, ô và UID mới đều không đổi khi nhận thao tác từ hồ sơ cũ
// -------------------------------------------------------------------------
console.log('Test 18.5: Cùng UID được cấp lại rồi thao tác từ hồ sơ cũ -> Phiên, ô và UID mới không đổi...');
const runner18_5 = createParkingCoreRunner();

// Khởi tạo trạng thái bãi xe ban đầu: 4 ô rảnh, kho thẻ đủ 4 thẻ
runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/status',
  payload: {
    slots: { A1: 'FREE', A2: 'FREE', B1: 'FREE', B2: 'FREE' },
    barrier_open: false,
    emergency: false,
    mq2_value: 120
  }
});

// Bước a: Xe 1 vào nhận CARD_VIP_01 tại ô A1 với mã lệnh cũ cmdOld1
const req18_5_1 = runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'r18-5-1', request_id: 'r18-5-1' }
});
const cmdOld1 = req18_5_1[0].payload.gate_command_id;
assert.equal(req18_5_1[0].payload.card_id, 'CARD_VIP_01');
assert.equal(req18_5_1[0].payload.slot_id, '');

// ESP32 ACK
runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cmdOld1, accepted: true }
});

// Xe 1 qua barie nhưng THIẾU CARD_DISPENSED -> Rơi vào hồ sơ đối soát (cmdOld1)
const auditClose1 = runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: cmdOld1, direction: 'ENTRY' }
});
assert.equal(auditClose1[1].payload.event, 'ENTRY_AUDIT_REQUIRED');
assert.equal(runner18_5.getContext().audit_records['CARD_VIP_01'].gate_command_id, cmdOld1);
assert.equal(runner18_5.getContext().card_pool['CARD_VIP_01'], 'NEEDS_RECONCILIATION');

// Nhân viên giải quyết hồ sơ 1: chọn Lựa chọn 2 ("Xe không còn trong bãi, đã nhận lại thẻ") với đúng cmdOld1
const release1 = runner18_5.dispatch({
  topic: 'operator_recover',
  payload: { command: 'RECOVER_CARD', card_id: 'CARD_VIP_01', gate_command_id: cmdOld1 }
});
assert.equal(release1[1].payload.event, 'CARD_RECOVERED');
assert.equal(runner18_5.getContext().card_pool['CARD_VIP_01'], 'IDLE', 'CARD_VIP_01 đã về lại kho rảnh IDLE');
assert.equal(runner18_5.getContext().audit_records['CARD_VIP_01'], undefined, 'Hồ sơ 1 đã được dọn sạch');

// Đảm bảo thời gian bước sang mili-giây tiếp theo để sinh mã lệnh mở mới cmdNew2
const tWait = Date.now();
while (Date.now() <= tWait);

// Bước b: Xe 2 vào sau, ĐƯỢC CẤP LẠI CHÍNH THẺ CARD_VIP_01 với MÃ LỆNH MỚI cmdNew2 tại ô A1
const req18_5_2 = runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'r18-5-2', request_id: 'r18-5-2' }
});
const cmdNew2 = req18_5_2[0].payload.gate_command_id;
assert.equal(req18_5_2[0].payload.card_id, 'CARD_VIP_01', 'Cùng thẻ CARD_VIP_01 được cấp lại cho xe 2!');
assert.equal(req18_5_2[0].payload.slot_id, '');
assert.notEqual(cmdNew2, cmdOld1, 'Mã lệnh mới của xe 2 phải khác hoàn toàn mã lệnh cũ của xe 1!');

// ESP32 ACK cho xe 2
runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'COMMAND_ACK', command: 'APPROVE_ENTRY', request_id: cmdNew2, accepted: true }
});

// Xe 2 nhận thẻ thành công (CARD_DISPENSED)
const dispense2 = runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'CARD_DISPENSED', command: 'CONFIRM_CARD_DISPENSED', card_id: 'CARD_VIP_01', gate_command_id: cmdNew2, request_id: 'disp-2' }
});
assert.equal(dispense2[1].payload.event, 'CARD_DISPENSE_CONFIRMED');

// Xe 2 qua barie an toàn -> Phiên đỗ xe MỚI của Xe 2 chính thức hoạt động
const close2 = runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/events',
  payload: { event: 'BARRIER_CLOSED', barrier_open: false, passage_confirmed: true, gate_command_id: cmdNew2, direction: 'ENTRY' }
});
assert.equal(runner18_5.getContext().card_pool['CARD_VIP_01'], 'IN_USE');
assert.ok(runner18_5.getContext().sessions['CARD_VIP_01'], 'Phiên mới của xe 2 đã được tạo');
const session2EntryTime = runner18_5.getContext().sessions['CARD_VIP_01'].entry;
assert.equal(runner18_5.getContext().sessions['CARD_VIP_01'].slot_id, '');

// Bước c: Trình duyệt cũ của nhân viên còn hiển thị dòng hồ sơ đối soát cũ (mang cmdOld1).
// Nhân viên bấm Lựa chọn 1: "Xe đang đỗ — xác nhận phiên" với mã lệnh cũ cmdOld1
console.log('Thử bấm xác nhận phiên đối soát từ hồ sơ cũ (cmdOld1) khi xe 2 đang đỗ...');
const staleConfirmResult = runner18_5.dispatch({
  topic: 'operator_audit',
  payload: { command: 'CONFIRM_AUDIT', card_id: 'CARD_VIP_01', gate_command_id: cmdOld1 }
});
// Backend PHẢI từ chối ngay lập tức!
assert.equal(staleConfirmResult[1].payload.event, 'REQUEST_REJECTED');
assert.ok(staleConfirmResult[1].payload.reason.includes('Không tìm thấy hồ sơ đối soát'));

// Nhân viên bấm Lựa chọn 2: "Xe không còn trong bãi, đã nhận lại thẻ" với mã lệnh cũ cmdOld1
console.log('Thử bấm nhả ô & UID từ hồ sơ cũ (cmdOld1) khi xe 2 đang đỗ...');
const staleRecoverResult = runner18_5.dispatch({
  topic: 'operator_recover',
  payload: { command: 'RECOVER_CARD', card_id: 'CARD_VIP_01', gate_command_id: cmdOld1 }
});
// Backend PHẢI từ chối ngay lập tức!
assert.equal(staleRecoverResult[1].payload.event, 'REQUEST_REJECTED');

// Bước d: XÁC NHẬN PHIÊN, SUẤT VÀ UID MỚI ĐỀU KHÔNG ĐỔI!
console.log('Kiểm tra xác nhận: Phiên, suất và UID mới của xe 2 TUYỆT ĐỐI KHÔNG BỊ BIẾN ĐỔI...');
// 1. Phiên mới của xe 2 vẫn nguyên vẹn
assert.ok(runner18_5.getContext().sessions['CARD_VIP_01'], 'Phiên xe 2 vẫn tồn tại nguyên vẹn');
assert.equal(runner18_5.getContext().sessions['CARD_VIP_01'].slot_id, '');
assert.equal(runner18_5.getContext().sessions['CARD_VIP_01'].entry, session2EntryTime, 'Mốc giờ vào của xe 2 không bị thay đổi');

// 2. Suất trong hầm vẫn đang bị giữ bởi phiên xe 2
const nextCarAttempt = runner18_5.dispatch({
  topic: 'hcmus/iot/smartparking/requests',
  payload: { event: 'DISPENSE_REQUEST', command: 'DISPENSE_CARD', direction: 'ENTRY', client_request_id: 'next-car', request_id: 'next-car' }
});
assert.equal(nextCarAttempt[3].payload.capacity.vehicles_inside, 1, 'Suất xe 2 vẫn được giữ!');
assert.equal(nextCarAttempt[3].payload.capacity.available_slots, 2, 'Xe tiếp theo giảm chỗ trống còn 2/4');
assert.notEqual(nextCarAttempt[0].payload.card_id, 'CARD_VIP_01', 'CARD_VIP_01 vẫn đang IN_USE, không bị cấp trùng!');

// 3. Trạng thái thẻ CARD_VIP_01 vẫn là IN_USE (không bị reset về IDLE)
assert.equal(runner18_5.getContext().card_pool['CARD_VIP_01'], 'IN_USE', 'UID CARD_VIP_01 vẫn là IN_USE cho xe 2!');

console.log('✅ TEST 18 ĐÃ PASS 100%: NGHIỆM THU HOÀN TOÀN CẢ HAI LỰA CHỌN ĐỐI SOÁT VÀ RÀNG BUỘC HỒ SƠ TRÊN FLOWFUSE!');

console.log('\n✅ 100% CÁC CA KIỂM THỬ ĐẶC THÙ PROMPT 3 (KÈM TEST 17 CHUYÊN SÂU HAI NHÁNH) ĐÃ PASS TUYỆT ĐỐI TRÊN PARKING_CORE THẬT!');
