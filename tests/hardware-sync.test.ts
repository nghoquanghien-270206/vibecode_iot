import assert from 'node:assert/strict';
import { state, notifyStateChange } from '../web/src/state';
import { setHardwareSender, sendHardwareCommand } from '../web/src/hardwareCommands';
import { ParkingController } from '../web/src/parkingController';

// =========================================================================
// TEST SUITE: ĐỒNG BỘ PHẦN CỨNG & HEARTBEAT (MOCK TYPESCRIPT)
// =========================================================================

assert.equal(state.mode, 'HARDWARE');
const sent: any[] = [];
setHardwareSender(p => sent.push(p));
assert.equal(sendHardwareCommand('TEST_FIRE'), false);
assert.equal(sent.length, 0);

state.brokerConnected = true;
state.lastHardwareTelemetryTime = Date.now();
notifyStateChange();
assert.equal(sendHardwareCommand('TEST_FIRE'), true);
assert.equal(state.emergency, false, 'Sending a test must not fabricate an ESP32 acknowledgement');

const controller = new ParkingController();
controller.handleHardwareEvent('EMERGENCY_ALERT', { cause: 'TEST_FIRE_COMMAND' });
assert.equal(state.emergency, true);
assert.equal(state.barrierState, 'EMERGENCY');

controller.handleHardwareEvent('BARRIER_CLOSED', {});
assert.equal(state.barrierState, 'EMERGENCY');

state.mq2Value = 0;
controller.handleHardwareEvent('EMERGENCY_RESOLVED', {});
assert.equal(state.emergency, false);
assert.equal(state.barrierState, 'OPENING', 'Reset must not invent a hardware close');

// Kiểm tra quy tắc Prompt 2C: TOPIC_EVENTS không được cập nhật heartbeat
const oldTelemetryTime = Date.now() - 6000;
state.lastHardwareTelemetryTime = oldTelemetryTime;
// Giả lập nhận event từ TOPIC_EVENTS (như COMMAND_ACK, ENTRY_REQUEST_PENDING, ...)
controller.handleHardwareEvent('COMMAND_ACK', { command: 'TEST', accepted: true });
assert.equal(state.lastHardwareTelemetryTime, oldTelemetryTime, 'TOPIC_EVENTS tuyệt đối không làm mới heartbeat!');

// Kiểm tra ngưỡng cảnh báo phản hồi chậm 4.5s
state.lastHardwareTelemetryTime = Date.now() - 5000;
notifyStateChange();
assert.equal(state.isHardwareActive, true, 'Sau 5 giây vi điều khiển vẫn được coi là active (ngưỡng offline 15s)');
assert.equal(state.isHardwareSlow, true, 'Sau 5 giây (>4.5s) phải bật cảnh báo phản hồi chậm');

// Kiểm tra ngưỡng offline chuẩn 15s theo Mục 3-5: Broker online nhưng ESP32 tắt thì sau 15s phải offline
state.lastHardwareTelemetryTime = Date.now() - 16000;
notifyStateChange();
assert.equal(state.brokerConnected, true, 'Broker vẫn online');
assert.equal(state.isHardwareActive, false, 'Sau 16 giây (>15s) không có telemetry, ESP32 phải chuyển sang trạng thái offline');
assert.equal(sendHardwareCommand('SCAN_NFC'), false, 'Khi ESP32 offline, lệnh không được gửi');

console.log('PASS: hardware default, offline guard, acknowledgement, emergency priority, heartbeat 4.5s warning & 15s expiry (TOPIC_EVENTS isolation)');
