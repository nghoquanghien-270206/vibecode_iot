import mqtt from 'mqtt';
import { setHardwareSender, sendHardwareCommand } from './hardwareCommands';
import { state, notifyStateChange, addLog, SlotId } from './state';
import { parkingController } from './parkingController';

const MQTT_BROKER_URL = 'wss://broker.emqx.io:8084/mqtt';
const TOPIC_STATUS   = 'hcmus/iot/smartparking/status';
const TOPIC_EVENTS   = 'hcmus/iot/smartparking/events';
const TOPIC_COMMANDS = 'hcmus/iot/smartparking/commands';

let client: mqtt.MqttClient | null = null;
const pending = new Map<string, { command: string; timer: ReturnType<typeof setTimeout> }>();
let sequence = 0;

function acknowledge(data: any) {
  const id = data.request_id;
  const entry = pending.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(id);
  addLog('SYS', data.reason || `Đã nhận phản hồi ${entry.command} (${id}).`, data.accepted === false ? 'WARNING' : 'SUCCESS');
}

export function initMQTT() {
  if (client) return;
  setHardwareSender((payload) => {
    if (!client?.connected) { addLog('SYS', 'MQTT đã ngắt, lệnh chưa gửi.', 'WARNING'); return; }
    const command = String(payload.command);
    if (Array.from(pending.values()).some(p => p.command === command)) {
      addLog('SYS', `Đang chờ ESP32 xác nhận ${command}; không gửi lặp.`, 'WARNING'); return;
    }
    const request_id = `${client.options.clientId}-${++sequence}`;
    const timer = setTimeout(() => {
      pending.delete(request_id);
      addLog('SYS', `ESP32 chưa xác nhận ${command} sau 10 giây. Kiểm tra Wokwi/Serial; không tự coi lệnh thành công.`, 'WARNING');
    }, 10000);
    pending.set(request_id, { command, timer });

    // Các lệnh yêu cầu nghiệp vụ đưa về topic requests, lệnh phần cứng gửi vào commands
    const isRequest = command === 'SCAN_NFC' || command === 'DISPENSE_CARD' || command === 'VEHICLE_CLEARED' || command === 'CONFIRM_PAYMENT' || command === 'CANCEL_PAYMENT' || command === 'RECOVER_CARD' || command === 'CONFIRM_CARD_DISPENSED';
    const destination = isRequest ? 'hcmus/iot/smartparking/requests' : TOPIC_COMMANDS;

    client.publish(destination, JSON.stringify({ ...payload, request_id }), { qos: 0, retain: false }, err => {
      if (err) { clearTimeout(timer); pending.delete(request_id); addLog('SYS', `Gửi ${command} thất bại: ${err.message}`, 'DANGER'); }
    });
    addLog('SYS', `Đã gửi ${command}, đang chờ ESP32 xác nhận.`, 'INFO');
  });

  window.setInterval(() => notifyStateChange(), 1000);
  const clientId = 'SmartParking_Web3D_' + Math.random().toString(16).substring(2, 8);
  addLog('SYS', `Đang kết nối Broker ${MQTT_BROKER_URL}...`, 'INFO');

  try {
    client = mqtt.connect(MQTT_BROKER_URL, {
      clientId,
      clean: true,
      connectTimeout: 5000,
      reconnectPeriod: 2500,
      queueQoSZero: false,
      keepalive: 30
    });

    client.on('connect', () => {
      state.brokerConnected = true;
      notifyStateChange();
      addLog('SYS', 'Đã kết nối thành công Broker EMQX! Chờ dữ liệu từ ESP32...', 'SUCCESS');

      client?.subscribe([TOPIC_STATUS, TOPIC_EVENTS], { qos: 1 }, (err) => {
        if (!err) {
          addLog('SYS', 'Lắng nghe kênh Telemetry & Sự kiện phần cứng thành công.', 'INFO');
        }
      });
    });

    client.on('message', (topic, payload) => {
      try {
        const data = JSON.parse(payload.toString());
        if (!data || typeof data !== 'object') return;

        // XỬ LÝ SỰ KIỆN TỨC THỜI (TOPIC_EVENTS):
        // QUY TẮC MỤC 4 (PROMPT 2C): Chỉ telemetry ESP32 hợp lệ trên kênh TOPIC_STATUS được làm mới heartbeat online.
        // Sự kiện và ACK từ Node-RED / ESP32 KHÔNG được cập nhật lastHardwareTelemetryTime!
        if (topic === TOPIC_EVENTS && typeof data.event === 'string') {
          acknowledge(data);
          handleHardwareEvent(data);
          notifyStateChange();
          return;
        }

        // XỬ LÝ TELEMETRY TRẠNG THÁI (TOPIC_STATUS):
        if (topic === TOPIC_STATUS && typeof data.barrier_open === 'boolean' && data.slots) {
          state.lastHardwareTelemetryTime = Date.now();
          state.isHardwareActive = true;
          handleHardwareStatus(data);
        }
      } catch (e) {
        console.error('Lỗi giải mã gói tin MQTT:', e);
      }
    });

    client.on('close', () => {
      state.brokerConnected = false;
      state.isHardwareActive = false;
      notifyStateChange();
    });

    client.on('error', (err) => {
      console.warn('Lỗi kết nối MQTT:', err);
      state.brokerConnected = false;
      state.isHardwareActive = false;
      notifyStateChange();
    });
  } catch (err) {
    console.error('Không thể khởi tạo MQTT client:', err);
  }
}

function handleHardwareStatus(data: any) {
  if (state.mode !== 'HARDWARE') return;
  // Luôn cập nhật MQ-2 để hiển thị trên HUD
  if (typeof data.mq2_value === 'number') {
    state.mq2Value = data.mq2_value;
  }

  // Ở CHẾ ĐỘ PHẦN CỨNG: Đồng bộ trạng thái từ vi điều khiển
  if (typeof data.free_slots === 'number') state.freeSlots = data.free_slots;
  if (typeof data.total_slots === 'number') state.totalSlots = data.total_slots;

  if (typeof data.barrier_open === 'boolean') {
    if (data.barrier_open && state.barrierState !== 'OPEN' && !state.emergency) {
      state.barrierState = 'OPENING';
    } else if (!data.barrier_open && state.barrierState !== 'CLOSED' && !state.emergency) {
      state.barrierState = 'CLOSING';
    }
  }

  if (typeof data.emergency === 'boolean') {
    if (data.emergency && !state.emergency) {
      parkingController.triggerEmergency('HARDWARE', 'ESP32 phát hiện khói gas / nút nhấn khẩn cấp');
    } else if (!data.emergency && state.emergency && state.emergencySource === 'HARDWARE') {
      parkingController.resetEmergency();
    }
  }

  if (typeof data.sprinkler_active === 'boolean') state.sprinklerActive = data.sprinkler_active;

  if (data.slots) {
    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      const hwSlot = data.slots[id];
      if (hwSlot === 'OCCUPIED') {
        state.slots[id] = 'OCCUPIED';
      } else if (hwSlot === 'FREE') {
        // Chỉ nhả về VACANT nếu slot đó không đang có xe tiếp cận
        if (state.slots[id] !== 'APPROACHING') {
          state.slots[id] = 'VACANT';
        }
      }
    });
  }

  notifyStateChange();
}

function handleHardwareEvent(data: any) {
  // NẾU ĐANG Ở CHẾ ĐỘ MÔ PHỎNG: Bỏ qua hoàn toàn sự kiện phần cứng để tránh xung đột
  if (state.mode === 'SIMULATION') {
    return;
  }

  const eventName = data.event;
  parkingController.handleHardwareEvent(eventName, data);
}

// ==========================================
// CÁC HÀM GỬI LỆNH XUỐNG ESP32 (CHỈ GỬI KHI Ở CHẾ ĐỘ PHẦN CỨNG)
// ==========================================

export function dispatchNFCTap(cardId?: string) {
  if (state.mode === 'SIMULATION') {
    // Chế độ mô phỏng: Xử lý trực tiếp trong ParkingController, không publish broker
    parkingController.tapNfcCardAtGate(cardId);
    return;
  }

  if (!parkingController.tapNfcCardAtGate(cardId)) return;
  sendHardwareCommand('DISPENSE_CARD', { event: 'DISPENSE_REQUEST', direction: 'ENTRY' });
  return;
}

export function dispatchRecoverCard(cardId?: string) {
  if (state.mode === 'HARDWARE') {
    sendHardwareCommand('RECOVER_CARD', { card_id: cardId || 'ALL' });
  }
}

export function dispatchResetEmergency() {
  if (state.mode === 'SIMULATION') parkingController.resetEmergency();
  else sendHardwareCommand('RESET_EMERGENCY');
}
export function dispatchTestFire() {
  if (state.mode === 'SIMULATION') parkingController.triggerEmergency('TEST_FLAME', 'Test lửa');
  else sendHardwareCommand('TEST_FIRE');
}
export function dispatchTestGas() {
  if (state.mode === 'SIMULATION') parkingController.triggerEmergency('TEST_GAS', 'Test gas');
  else sendHardwareCommand('TEST_GAS');
}
