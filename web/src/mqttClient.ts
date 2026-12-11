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
    const isRequest =
      command === 'SCAN_NFC' ||
      command === 'DISPENSE_CARD' ||
      command === 'VEHICLE_CLEARED' ||
      command === 'CONFIRM_PAYMENT' ||
      command === 'CANCEL_PAYMENT' ||
      command === 'RECOVER_CARD' ||
      command === 'CONFIRM_CARD_DISPENSED' ||
      command === 'SET_PLATE' ||
      command === 'HANDLE_LOST_CARD' ||
      command === 'LOCK_SLOT' ||
      command === 'UNLOCK_SLOT' ||
      command === 'UPDATE_CONFIG';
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

  const prevGasAlert = state.gasAlert;
  const prevFloodLevel = state.floodLevel;
  const prevDarkAlert = state.darkAlert;

  // Cập nhật các cảm biến môi trường & an toàn
  if (typeof data.mq2_value === 'number') state.mq2Value = data.mq2_value;
  if (typeof data.temp_c === 'number') state.tempC = data.temp_c;
  if (typeof data.humidity === 'number') state.humidity = data.humidity;
  if (typeof data.water_level_cm === 'number') state.waterLevelCm = data.water_level_cm;
  if (data.flood_level === 0 || data.flood_level === 1 || data.flood_level === 2) state.floodLevel = data.flood_level;
  if (typeof data.lux === 'number') state.lux = data.lux;
  if (typeof data.impact_g === 'number') state.impactG = data.impact_g;
  if (typeof data.tilt_deg === 'number') state.tiltDeg = data.tilt_deg;

  if (typeof data.fire_alert === 'boolean') state.fireAlert = data.fire_alert;
  if (typeof data.gas_alert === 'boolean') state.gasAlert = data.gas_alert;
  if (typeof data.impact_alert === 'boolean') state.impactAlert = data.impact_alert;
  if (typeof data.dark_alert === 'boolean') state.darkAlert = data.dark_alert;

  if (data.relays && typeof data.relays === 'object') {
    if (typeof data.relays.fire_pump === 'boolean') state.relays.firePump = data.relays.fire_pump;
    if (typeof data.relays.fan === 'boolean') state.relays.fan = data.relays.fan;
    if (typeof data.relays.drain_pump === 'boolean') state.relays.drainPump = data.relays.drain_pump;
    if (typeof data.relays.emg_light === 'boolean') state.relays.emgLight = data.relays.emg_light;
  }

  if (data.slot_distances_cm && typeof data.slot_distances_cm === 'object') {
    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      if (typeof data.slot_distances_cm[id] === 'number') {
        state.slotDistancesCm[id] = data.slot_distances_cm[id];
      }
    });
  }

  if (data.gate_sensors && typeof data.gate_sensors === 'object') {
    const gs = data.gate_sensors;
    if (typeof gs.us_i1 === 'number') state.gateSensors.usI1 = gs.us_i1;
    if (typeof gs.us_i2 === 'number') state.gateSensors.usI2 = gs.us_i2;
    if (typeof gs.us_o1 === 'number') state.gateSensors.usO1 = gs.us_o1;
    if (typeof gs.us_o2 === 'number') state.gateSensors.usO2 = gs.us_o2;
    if (typeof gs.in_obstacle === 'boolean') state.gateSensors.inObstacle = gs.in_obstacle;
    if (typeof gs.out_obstacle === 'boolean') state.gateSensors.outObstacle = gs.out_obstacle;
  }

  // Đồng bộ trạng thái khẩn cấp TRƯỚC khi đồng bộ góc barie để không bị kẹt cờ emergency cũ
  if (typeof data.emergency === 'boolean') {
    if (data.emergency && !state.emergency) {
      if (data.flood_level >= 2 && !data.fire_alert) {
        parkingController.triggerFlood(2, data.water_level_cm ?? 50);
      } else if (data.impact_alert && !data.fire_alert) {
        parkingController.triggerImpact(data.impact_g ?? 3.0, data.tilt_deg ?? 25);
      } else {
        parkingController.triggerEmergency('HARDWARE', data.emergency_cause || 'ESP32 phát hiện cháy thật (MQ-2 + DHT22) / nút nhấn khẩn cấp');
      }
    } else if (!data.emergency && state.emergency) {
      parkingController.resetEmergency(true);
    }
  }

  // Đồng bộ các cảnh báo mức vàng (Gas / Ngập cấp 1 / Hầm tối) từ telemetry Wokwi
  if (state.gasAlert && !prevGasAlert && !state.fireAlert) {
    parkingController.triggerGasWarning(state.mq2Value, state.tempC);
  }
  if (state.floodLevel === 1 && prevFloodLevel === 0) {
    parkingController.triggerFlood(1, state.waterLevelCm);
  }
  if (state.darkAlert !== prevDarkAlert) {
    parkingController.setDarkMode(state.darkAlert, state.lux);
  }

  // Ở CHẾ ĐỘ PHẦN CỨNG: Đồng bộ trạng thái chỗ trống, xe trong hầm & 2 Barie độc lập từ vi điều khiển
  if (typeof data.vehicles_inside === 'number') state.vehiclesInside = Math.max(0, data.vehicles_inside);
  if (typeof data.free_slots === 'number') state.freeSlots = data.free_slots;
  if (typeof data.total_slots === 'number') state.totalSlots = data.total_slots;

  const hasDualBarriers = typeof data.barrier_in_open === 'boolean' || typeof data.barrier_out_open === 'boolean';
  if (hasDualBarriers && !state.impactAlert) {
    if (typeof data.barrier_in_open === 'boolean') {
      if (data.barrier_in_open && state.barrierInState !== 'OPEN') {
        state.barrierInState = state.emergency && state.floodLevel < 2 ? 'EMERGENCY' : 'OPENING';
      } else if (!data.barrier_in_open && state.barrierInState !== 'CLOSED') {
        state.barrierInState = 'CLOSING';
      }
    }
    if (typeof data.barrier_out_open === 'boolean') {
      if (data.barrier_out_open && state.barrierOutState !== 'OPEN') {
        state.barrierOutState = state.emergency ? 'EMERGENCY' : 'OPENING';
      } else if (!data.barrier_out_open && state.barrierOutState !== 'CLOSED' && !state.emergency) {
        state.barrierOutState = 'CLOSING';
      }
    }
  } else if (typeof data.barrier_open === 'boolean' && !state.emergency && !state.impactAlert) {
    if (data.barrier_open && state.barrierState !== 'OPEN') {
      state.barrierState = 'OPENING';
      state.barrierInState = 'OPENING';
      state.barrierOutState = 'OPENING';
    } else if (!data.barrier_open && state.barrierState !== 'CLOSED') {
      state.barrierState = 'CLOSING';
      state.barrierInState = 'CLOSING';
      state.barrierOutState = 'CLOSING';
    }
  }

  if (typeof data.sprinkler_active === 'boolean') {
    state.sprinklerActive = data.sprinkler_active;
    state.relays.firePump = data.sprinkler_active;
  }
  if (typeof data.lcd_line1 === 'string') state.lcdLine1 = data.lcd_line1;
  if (typeof data.lcd_line2 === 'string') state.lcdLine2 = data.lcd_line2;

  if (data.slots) {
    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((id) => {
      const hwSlot = data.slots[id];
      const isLocked = hwSlot === 'LOCKED' || Boolean(data.locked_slots && data.locked_slots[id]);
      if (isLocked) {
        state.slots[id] = 'LOCKED';
      } else if (hwSlot === 'OCCUPIED') {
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
  sendHardwareCommand('DISPENSE_CARD', { event: 'DISPENSE_REQUEST', direction: 'ENTRY', require_plate: true });
  return;
}

export function dispatchRecoverCard(cardId: string) {
  if (!cardId || cardId === 'ALL') {
    addLog('SYS', 'Cần chỉ định mã thẻ cụ thể để thu hồi (không cho phép thu hồi hàng loạt ALL).', 'WARNING');
    return;
  }
  if (state.mode === 'HARDWARE') {
    sendHardwareCommand('RECOVER_CARD', { card_id: cardId });
  }
}

export function dispatchResetEmergency() {
  if (state.mode === 'SIMULATION') parkingController.resetEmergency();
  else sendHardwareCommand('RESET_EMERGENCY');
}
export function dispatchTestFire() {
  if (state.mode === 'SIMULATION') parkingController.triggerEmergency('TEST_FLAME', 'Test Cháy thật (MQ-2 + DHT22 ≥ 55°C -> R1 Bơm chữa cháy)');
  else sendHardwareCommand('TEST_FIRE');
}
export function dispatchTestGas() {
  if (state.mode === 'SIMULATION') parkingController.triggerGasWarning(640, 31.5);
  else sendHardwareCommand('TEST_GAS');
}
export function dispatchTestFlood(level: 1 | 2 = 2) {
  if (state.mode === 'SIMULATION') parkingController.triggerFlood(level, level === 2 ? 55 : 28);
  else sendHardwareCommand('TEST_FLOOD', { level });
}
export function dispatchTestImpact() {
  if (state.mode === 'SIMULATION') parkingController.triggerImpact(3.2, 26);
  else sendHardwareCommand('TEST_IMPACT');
}
export function dispatchTestDark() {
  if (state.mode === 'SIMULATION') parkingController.setDarkMode(!state.darkAlert);
  else sendHardwareCommand('TEST_DARK', { dark: !state.darkAlert });
}
export function dispatchToggleSlotLock(slotId: SlotId) {
  if (state.mode === 'SIMULATION') {
    parkingController.toggleSlotLock(slotId);
  } else {
    const isLocked = state.slots[slotId] === 'LOCKED';
    sendHardwareCommand(isLocked ? 'UNLOCK_SLOT' : 'LOCK_SLOT', { slot_id: slotId });
  }
}
export function dispatchManualGate(lane: 'IN' | 'OUT', action: 'OPEN' | 'CLOSE') {
  if (state.mode === 'SIMULATION') {
    if (action === 'OPEN') parkingController.openBarrier(lane);
    else parkingController.closeBarrier(lane);
  } else {
    const dir = lane === 'IN' ? 'ENTRY' : 'EXIT';
    sendHardwareCommand('MANUAL_GATE', { lane: dir, direction: dir, action });
  }
}
export function dispatchToggleRelay(relay: 'FAN' | 'DRAIN' | 'LIGHT') {
  if (state.mode === 'SIMULATION') {
    if (relay === 'FAN') state.relays.fan = !state.relays.fan;
    if (relay === 'DRAIN') state.relays.drainPump = !state.relays.drainPump;
    if (relay === 'LIGHT') state.relays.emgLight = !state.relays.emgLight;
    addLog('SYS', `[CONTROL OUTPUT] Chuyển trạng thái Relay ${relay} thủ công.`, 'INFO');
    notifyStateChange();
  } else {
    const map = {
      FAN: { cmd: 'SET_FAN', on: !state.relays.fan },
      DRAIN: { cmd: 'SET_DRAIN_PUMP', on: !state.relays.drainPump },
      LIGHT: { cmd: 'SET_EMG_LIGHT', on: !state.relays.emgLight }
    }[relay];
    sendHardwareCommand(map.cmd, { on: map.on, state: map.on });
  }
}
