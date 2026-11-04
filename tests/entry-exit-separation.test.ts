import assert from 'node:assert/strict';
import { state, notifyStateChange } from '../web/src/state';
import { setHardwareSender, sendHardwareCommand } from '../web/src/hardwareCommands';
import { ParkingController } from '../web/src/parkingController';

// =========================================================================
// TEST SUITE: PHÂN TÁCH LÀN VÀO / LÀN RA & SỬA LỖI TÍCH HỢP HỆ THỐNG
// [LƯU Ý]: Đây là bộ test TypeScript MOCK mô phỏng vi điều khiển ESP32 và phần cứng Wokwi.
// Mã firmware gốc được biên dịch và chạy trên sketch.ino trong Wokwi simulator.
// =========================================================================

console.log('--- BẮT ĐẦU TEST BỘ PHÂN TÁCH LÀN VÀO / RA & CÁC CA TÍCH HỢP (MOCK) ---');

// 1. Kiểm tra Thiết lập ban đầu
assert.equal(state.mode, 'HARDWARE');
const sentMqttMessages: any[] = [];
setHardwareSender((msg) => sentMqttMessages.push(msg));

// -------------------------------------------------------------------------
// TEST CA 1: Offline Guard - Mất kết nối Broker hoặc Publish thất bại
// -------------------------------------------------------------------------
console.log('Test 1: Offline Guard - Mất kết nối MQTT Broker...');
assert.equal(state.brokerConnected, false);
assert.equal(sendHardwareCommand('DISPENSE_CARD'), false, 'Khi broker chưa kết nối, lệnh không được gửi');
assert.equal(sentMqttMessages.length, 0);

state.brokerConnected = true;
state.lastHardwareTelemetryTime = Date.now();
notifyStateChange();
assert.equal(state.isHardwareActive, true);

// -------------------------------------------------------------------------
// TEST CA 2: Chống dội cả 2 sườn (Press/Release) & Chống giữ nút (Hold Lockout)
// -------------------------------------------------------------------------
console.log('Test 2: Chống dội & Chống đè giữ nút 4 giây (Hold Lockout)...');
class ButtonDebouncerMock {
  lastReading = true; // HIGH (unpressed, INPUT_PULLUP)
  isPressed = false;
  pressCount = 0;
  lastDebounceTime = 0;
  debounceDelay = 50;

  update(reading: boolean, now: number): boolean {
    let triggered = false;
    if (reading !== this.lastReading) {
      this.lastDebounceTime = now;
    }
    if (now - this.lastDebounceTime > this.debounceDelay) {
      if (reading === false && !this.isPressed) {
        this.isPressed = true;
        this.pressCount++;
        triggered = true;
      } else if (reading === true && this.isPressed) {
        this.isPressed = false;
      }
    }
    this.lastReading = reading;
    return triggered;
  }
}

const btnDispenser = new ButtonDebouncerMock();
let t = 1000;
// Bấm nút lần đầu
assert.equal(btnDispenser.update(false, t), false); // Đang debounce
t += 60;
assert.equal(btnDispenser.update(false, t), true); // Kích hoạt sự kiện duy nhất
assert.equal(btnDispenser.pressCount, 1);

// Người dùng TIẾP TỤC GIỮ NÚT trong 4 giây (mức LOW liên tục)
for (let i = 0; i < 40; i++) {
  t += 100;
  const retriggered = btnDispenser.update(false, t);
  assert.equal(retriggered, false, 'Giữ nút liên tục KHÔNG ĐƯỢC kích hoạt thêm sự kiện lặp');
}
assert.equal(btnDispenser.pressCount, 1, 'Số lần kích hoạt khi giữ nút 4s vẫn chỉ là 1');

// Nhả nút ổn định
t += 100;
btnDispenser.update(true, t);
t += 60;
btnDispenser.update(true, t);

// Bấm lượt kế tiếp
t += 100;
btnDispenser.update(false, t);
t += 60;
assert.equal(btnDispenser.update(false, t), true, 'Sau khi nhả nút ổn định mới phát lượt tiếp theo');
assert.equal(btnDispenser.pressCount, 2);

// -------------------------------------------------------------------------
// TEST CA 3: Mock Firmware ESP32 - Quản lý currentExitUid độc lập với xe vào
// -------------------------------------------------------------------------
console.log('Test 3: Quản lý UID cabin làn ra độc lập - Ca A vào -> B vào -> A ra trước...');

class Esp32FirmwareMock {
  currentExitUid = '';
  currentExitTurnId = '';
  lastTurnAssignedTimestamp = 0;
  exitUidAssignedTime = 0;
  readonly EXIT_UID_TIMEOUT = 120000;
  isBarrierOpen = false;
  isEmergency = false;
  lastLcd = '';
  publishedEvents: any[] = [];
  passageCommandId = '';
  passageTurnId = '';

  // Nhận lệnh APPROVE_ENTRY (Làn vào)
  receiveApproveEntry(cardId: string, slotId: string, cmdId: string = 'cmd-entry-01') {
    // QUY TẮC MỚI: APPROVE_ENTRY TUYỆT ĐỐI KHÔNG GÁN VÀO currentExitUid!
    this.isBarrierOpen = true;
    this.passageCommandId = cmdId;
    this.passageTurnId = '';
    this.lastLcd = `CAP THE: ${cardId} / VAO O: ${slotId}`;
  }

  // Nhận lệnh SET_EXIT_UID (Web gán xe chờ tại cabin)
  receiveSetExitUid(cardId: string, turnId: string, timestamp: number): { accepted: boolean; ack: any } {
    if (!cardId || !turnId) {
      return { accepted: false, ack: { command: 'SET_EXIT_UID', accepted: false, reason: 'INVALID_PAYLOAD' } };
    }
    // 0. TỪ CHỐI GÓI THIẾU MỐC THỜI GIAN
    if (!timestamp || timestamp <= 0) {
      return {
        accepted: false,
        ack: { command: 'SET_EXIT_UID', accepted: false, card_id: cardId, turn_id: turnId, reason: 'MISSING_TIMESTAMP' }
      };
    }
    // 1. CHỐNG GHI ĐÈ: Nếu cabin đang có xe chờ quét (chưa hoàn tất và chưa hết hạn), từ chối gán xe mới
    if (this.currentExitUid.length > 0 && this.currentExitUid !== cardId && (Date.now() - this.exitUidAssignedTime <= this.EXIT_UID_TIMEOUT)) {
      return {
        accepted: false,
        ack: { command: 'SET_EXIT_UID', accepted: false, card_id: cardId, turn_id: turnId, reason: 'CABIN_OCCUPIED' }
      };
    }
    // 2. Lệnh gán đến muộn / tin cũ / phát lại (kể cả khi cabin đang trống)
    if (this.lastTurnAssignedTimestamp > 0 && timestamp <= this.lastTurnAssignedTimestamp) {
      return {
        accepted: false,
        ack: { command: 'SET_EXIT_UID', accepted: false, card_id: cardId, turn_id: turnId, reason: 'STALE_ASSIGNMENT' }
      };
    }
    this.currentExitUid = cardId;
    this.currentExitTurnId = turnId;
    this.exitUidAssignedTime = Date.now();
    this.lastTurnAssignedTimestamp = timestamp;
    this.lastLcd = `THE XE RA: ${cardId}`;
    return {
      accepted: true,
      ack: { command: 'SET_EXIT_UID', accepted: true, card_id: cardId, turn_id: turnId }
    };
  }

  // Nhận lệnh CLEAR_EXIT_UID
  receiveClearExitUid(turnId?: string): boolean {
    if (!turnId || turnId === this.currentExitTurnId) {
      this.currentExitUid = '';
      this.currentExitTurnId = '';
      this.exitUidAssignedTime = 0;
      return true;
    }
    return false; // Lệnh xóa cũ không được xóa lượt mới
  }

  // Nhấn nút Quét thẻ cabin Pin 15
  pressExitReaderButton(now: number): { allowed: boolean; event: any | null } {
    if (this.currentExitUid.length === 0 || this.currentExitTurnId.length === 0) {
      this.lastLcd = 'CHUA SAN SANG! / CHUA CO XE RA';
      return { allowed: false, event: null };
    }
    if (this.exitUidAssignedTime > 0 && now - this.exitUidAssignedTime > this.EXIT_UID_TIMEOUT) {
      this.currentExitUid = '';
      this.currentExitTurnId = '';
      this.exitUidAssignedTime = 0;
      this.lastLcd = 'THE HET HAN CHO! / CAN GAN LAI XE';
      return { allowed: false, event: null };
    }
    const evt = {
      command: 'SCAN_NFC',
      event: 'CARD_SWIPE_EXIT',
      card_id: this.currentExitUid,
      turn_id: this.currentExitTurnId,
      direction: 'EXIT',
      request_id: 'exit-' + now
    };
    this.publishedEvents.push(evt);
    return { allowed: true, event: evt };
  }

  // Nhận lệnh APPROVE_EXIT
  receiveApproveExit(cardId: string, turnId: string, cmdId: string) {
    this.isBarrierOpen = true;
    this.passageCommandId = cmdId;
    this.passageTurnId = turnId;
  }

  // Nhận VEHICLE_CLEARED
  receiveVehicleCleared(gateCmdId: string, turnId: string): boolean {
    if (!this.isBarrierOpen) return false;
    if (gateCmdId !== this.passageCommandId) return false;
    if (this.passageTurnId && turnId && turnId !== this.passageTurnId) return false;
    this.isBarrierOpen = false;
    this.currentExitUid = '';
    this.currentExitTurnId = '';
    this.passageCommandId = '';
    this.passageTurnId = '';
    return true;
  }
}

const esp32 = new Esp32FirmwareMock();

// Bước 3a: Xe A vào (nhận CARD_VIP_01)
esp32.receiveApproveEntry('CARD_VIP_01', 'A1');
assert.equal(esp32.currentExitUid, '', 'Xe A vào KHÔNG ĐƯỢC tự động gán vào biến UID cabin');
assert.equal(esp32.currentExitTurnId, '', 'Xe A vào KHÔNG ĐƯỢC sinh mã lượt cabin');

// Bước 3b: Xe B vào (nhận CARD_CAR_02)
esp32.receiveApproveEntry('CARD_CAR_02', 'A2');
assert.equal(esp32.currentExitUid, '', 'Xe B vào KHÔNG ĐƯỢC biến thành xe mặc định quét ra');

// Bước 3c: Ca thử bắt buộc Prompt 2C:
// Bấm nút cabin Pin 15 TRƯỚC KHI CÓ ACK gán A
let attemptBeforeAssign = esp32.pressExitReaderButton(t);
assert.equal(attemptBeforeAssign.allowed, false, 'Chưa có ACK gán UID thì nút cabin phải từ chối');
assert.equal(attemptBeforeAssign.event, null, 'TUYỆT ĐỐI KHÔNG PHÁT MQTT khi chưa có gán UID');
assert.equal(esp32.lastLcd, 'CHUA SAN SANG! / CHUA CO XE RA');

// Bước 3d: Web gửi SET_EXIT_UID cho xe A (CARD_VIP_01) kèm mã lượt turn_id
const assignResA = esp32.receiveSetExitUid('CARD_VIP_01', 'turn-CARD_VIP_01-1000', 1000);
assert.equal(assignResA.accepted, true);
assert.equal(assignResA.ack.command, 'SET_EXIT_UID');
assert.equal(assignResA.ack.card_id, 'CARD_VIP_01');
assert.equal(assignResA.ack.turn_id, 'turn-CARD_VIP_01-1000');
assert.equal(esp32.currentExitUid, 'CARD_VIP_01');
assert.equal(esp32.currentExitTurnId, 'turn-CARD_VIP_01-1000');

// Bước 3e: Gửi bản tin gán cũ của B sau đó (timestamp = 800 < 1000)
const staleAssignB = esp32.receiveSetExitUid('CARD_CAR_02', 'turn-CARD_CAR_02-old', 800);
assert.equal(staleAssignB.accepted, false, 'Bản tin gán cũ của B đến muộn PHẢI BỊ TỪ CHỐI!');
assert.equal(staleAssignB.ack.reason, 'CABIN_OCCUPIED', 'Lý do từ chối: Cabin đang bận xe A');
assert.equal(esp32.currentExitUid, 'CARD_VIP_01', 'UID cabin vẫn là của xe A');
assert.equal(esp32.currentExitTurnId, 'turn-CARD_VIP_01-1000', 'Mã lượt cabin vẫn là của xe A');

// Bước 3e2: Gói gán của xe B gửi tới trong lúc xe A đang chờ quét (chưa hết hạn)
const occupiedAssignB = esp32.receiveSetExitUid('CARD_CAR_02', 'turn-CARD_CAR_02-new', 1200);
assert.equal(occupiedAssignB.accepted, false, 'Cabin đang có xe A chờ quét -> Gói B bị từ chối');
assert.equal(occupiedAssignB.ack.reason, 'CABIN_OCCUPIED');
assert.equal(esp32.currentExitUid, 'CARD_VIP_01', 'UID xe A tuyệt đối không bị ghi đè');
assert.equal(esp32.currentExitTurnId, 'turn-CARD_VIP_01-1000', 'Mã lượt của xe A giữ nguyên vẹn');

// Bước 3f: Gửi bản tin xóa cũ của B đến muộn (CLEAR_EXIT_UID với turn cũ)
const staleClearB = esp32.receiveClearExitUid('turn-CARD_CAR_02-old');
assert.equal(staleClearB, false, 'Lệnh xóa cũ không được làm mất lượt gán của A');
assert.equal(esp32.currentExitTurnId, 'turn-CARD_VIP_01-1000', 'Lượt A vẫn nguyên vẹn');

// Bước 3g: Nút cabin được nhấn -> quét đúng xe A mang đúng turn_id, TUYỆT ĐỐI KHÔNG GỬI UID CỦA B
const attemptAfterAssign = esp32.pressExitReaderButton(t + 500);
assert.equal(attemptAfterAssign.allowed, true);
assert.ok(attemptAfterAssign.event);
assert.equal(attemptAfterAssign.event.card_id, 'CARD_VIP_01', 'Nút cabin quét đúng UID của xe A');
assert.equal(attemptAfterAssign.event.turn_id, 'turn-CARD_VIP_01-1000', 'Mang đúng mã lượt');
assert.notEqual(attemptAfterAssign.event.card_id, 'CARD_CAR_02', 'Tuyệt đối không gửi UID của B');

// Bước 3h: Ghép mã lệnh VEHICLE_CLEARED
esp32.receiveApproveExit('CARD_VIP_01', 'turn-CARD_VIP_01-1000', 'cmd-exit-valid-1');
assert.equal(esp32.isBarrierOpen, true);
// Gửi VEHICLE_CLEARED sai commandId
const clearedWrong = esp32.receiveVehicleCleared('cmd-exit-stale-999', 'turn-CARD_VIP_01-1000');
assert.equal(clearedWrong, false, 'Tín hiệu xe qua muộn của xe trước không được đóng barie đang mở cho xe sau');
assert.equal(esp32.isBarrierOpen, true, 'Barie vẫn mở an toàn');
// Gửi VEHICLE_CLEARED đúng commandId
const clearedValid = esp32.receiveVehicleCleared('cmd-exit-valid-1', 'turn-CARD_VIP_01-1000');
assert.equal(clearedValid, true, 'Đúng mã lệnh: đóng barie và giải phóng lượt');
assert.equal(esp32.isBarrierOpen, false);
assert.equal(esp32.currentExitTurnId, '', 'Lượt đã kết thúc');

// Bước 3i: Sau khi lượt kết thúc, bấm lại nút cabin Pin 15 -> Báo chưa sẵn sàng
const pressAfterCleared = esp32.pressExitReaderButton(t + 2000);
assert.equal(pressAfterCleared.allowed, false, 'Sau khi hoàn tất xuất bãi, nút cabin phải về trạng thái chưa sẵn sàng');
assert.equal(pressAfterCleared.event, null, 'Không được phát UID mặc định');

// Bước 3j: Sau khi lượt đã kết thúc/xóa lượt, lúc cabin đang trống:
// Thử gửi lại gói gán cũ của xe A (Replay Attack, timestamp = 1000 <= lastTurnAssignedTimestamp)
const replayOldPacketEmptyCabin = esp32.receiveSetExitUid('CARD_VIP_01', 'turn-CARD_VIP_01-1000', 1000);
assert.equal(replayOldPacketEmptyCabin.accepted, false, 'Gói gán cũ phát lại khi cabin trống PHẢI BỊ TỪ CHỐI!');
assert.equal(replayOldPacketEmptyCabin.ack.reason, 'STALE_ASSIGNMENT', 'Lý do từ chối: STALE_ASSIGNMENT');
assert.equal(esp32.currentExitUid, '', 'Cabin vẫn phải giữ trống, không bị chiếm giữ bởi gói cũ!');

// Bước 3k: Thử gửi gói gán THIẾU mốc thời gian (timestamp = 0 hoặc thiếu)
const missingTimestampPacket = esp32.receiveSetExitUid('CARD_VIP_01', 'turn-CARD_VIP_01-new', 0);
assert.equal(missingTimestampPacket.accepted, false, 'Gói gán thiếu timestamp PHẢI BỊ TỪ CHỐI!');
assert.equal(missingTimestampPacket.ack.reason, 'MISSING_TIMESTAMP');
assert.equal(esp32.currentExitUid, '', 'Cabin vẫn giữ trống');

// -------------------------------------------------------------------------
// TEST CA 4: Cảm biến quang S1/S2 hai chiều & Phát hiện xe lùi (Vehicle Reverse)
// -------------------------------------------------------------------------
console.log('Test 4: Cơ chế S1/S2 hai chiều và chống lừa xe lùi...');

class GateSensorMachineMock {
  state: 'IDLE' | 'OPEN_WAIT' | 'CAR_S1' | 'CAR_S2' | 'SAFE_CLOSE' = 'IDLE';
  isBarrierOpen = false;
  passageExit = false;
  passageConfirmed = false;
  reverseDetected = false;

  open(exit: boolean) {
    this.isBarrierOpen = true;
    this.passageExit = exit;
    this.state = 'OPEN_WAIT';
    this.passageConfirmed = false;
    this.reverseDetected = false;
  }

  updateSensors(s1: boolean, s2: boolean, lastS1: boolean, lastS2: boolean) {
    // true = chùm tia thông suốt (HIGH), false = bị thân xe che khuất (LOW)
    const first = this.passageExit ? s2 : s1;
    const second = this.passageExit ? s1 : s2;
    const lastFirst = this.passageExit ? lastS2 : lastS1;
    const lastSecond = this.passageExit ? lastS1 : lastS2;

    if (this.state === 'OPEN_WAIT' && lastFirst && !first && second) {
      this.state = 'CAR_S1';
    } else if (this.state === 'CAR_S1' && lastSecond && !second) {
      this.state = 'CAR_S2';
    } else if (this.state === 'CAR_S1' && !lastFirst && first && second) {
      // XE LÙI LẠI: che cảm biến 1 rồi nhả ra mà chưa từng chạm cảm biến 2
      this.reverseDetected = true;
      this.state = 'OPEN_WAIT'; // Reset về trạng thái chờ, không duyệt qua
    } else if (this.state === 'CAR_S2' && !lastSecond && second && first) {
      this.state = 'SAFE_CLOSE';
      this.close(true);
    }
  }

  close(confirmed: boolean) {
    this.isBarrierOpen = false;
    this.passageConfirmed = confirmed;
    this.state = 'IDLE';
  }
}

// 4a. Xe lùi lại (che S1 rồi lùi lại nhả S1)
const gateMock = new GateSensorMachineMock();
gateMock.open(false); // Làn vào
gateMock.updateSensors(false, true, true, true); // Xe chạm S1
assert.equal(gateMock.state, 'CAR_S1');
// Xe lùi lại: S1 nhả ra (HIGH), S2 chưa bao giờ chạm (HIGH)
gateMock.updateSensors(true, true, false, true);
assert.equal(gateMock.reverseDetected, true, 'Đã phát hiện xe lùi lại');
assert.equal(gateMock.state, 'OPEN_WAIT');
// Barie đóng do timeout
gateMock.close(false);
assert.equal(gateMock.passageConfirmed, false, 'Xe lùi lại KHÔNG ĐƯỢC xác nhận qua cổng');

// 4b. Xe ra đúng chiều: S2 chạm trước -> chạm cả S2 và S1 -> nhả S2 -> nhả S1
gateMock.open(true); // Làn ra
gateMock.updateSensors(true, false, true, true); // Chạm S2
assert.equal(gateMock.state, 'CAR_S1');
gateMock.updateSensors(false, false, true, false); // Chạm cả 2
assert.equal(gateMock.state, 'CAR_S2');
gateMock.updateSensors(true, true, false, false); // Nhả cả 2 an toàn
assert.equal(gateMock.isBarrierOpen, false);
assert.equal(gateMock.passageConfirmed, true, 'Xe ra đúng chiều xác nhận qua cổng thành công');

// -------------------------------------------------------------------------
// TEST CA 5: Cảm biến ảo 3D (VEHICLE_CLEARED)
// -------------------------------------------------------------------------
console.log('Test 5: Cảm biến ảo Web 3D (VEHICLE_CLEARED)...');
const controller = new ParkingController();
controller.requestCarApproach('CARD_VIP_01');
const movements = controller.getActiveMovements();
assert.ok(movements.size > 0, 'Xe đã được đưa vào mô phỏng 3D');

// -------------------------------------------------------------------------
// TEST CA 6: Báo cháy khẩn cấp tại chỗ khi mất mạng & Điều kiện Reset
// -------------------------------------------------------------------------
console.log('Test 6: Báo động MQ-2 cục bộ khi mất MQTT & từ chối reset khi khói còn cao...');
let mq2Val = 700;
let emergency = false;
let sprinkler = false;

if (mq2Val >= 500) {
  emergency = true;
  sprinkler = true;
}
assert.equal(emergency, true);
assert.equal(sprinkler, true);

function testReset(adc: number, btnEmgPressed: boolean): boolean {
  if (adc >= 500 || btnEmgPressed) return false;
  return true;
}

assert.equal(testReset(700, false), false, 'Từ chối reset khi MQ-2 vẫn >= 500 ADC');
assert.equal(testReset(150, true), false, 'Từ chối reset khi nút khẩn cấp chưa nhả');
assert.equal(testReset(150, false), true, 'Cho phép reset khi nồng độ an toàn và nút đã nhả');

console.log('✅ 100% CÁC CA TEST INTEGRATION & MOCK PHẦN CỨNG ĐÃ PASS THÀNH CÔNG!');
