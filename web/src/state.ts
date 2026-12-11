export type SlotId = 'A1' | 'A2' | 'B1' | 'B2';
export type SlotStatus = 'VACANT' | 'RESERVED' | 'APPROACHING' | 'OCCUPIED' | 'LOCKED';
export type GateState = 'CLOSED' | 'OPENING' | 'OPEN' | 'CLOSING' | 'EMERGENCY';
export type SystemMode = 'SIMULATION' | 'HARDWARE';

export type VehiclePhase = 
  | 'IDLE' 
  | 'APPROACHING_GATE' 
  | 'WAITING_FOR_NFC' 
  | 'WAITING_GATE_OPEN' 
  | 'PASSING_GATE' 
  | 'PARKING_IN_SLOT' 
  | 'PARKED' 
  | 'REVERSING_OUT'
  | 'STOPPING_TO_SHIFT'
  | 'DRIVING_TO_EXIT'
  | 'EXITING_SLOT' 
  | 'WAITING_EXIT_NFC' 
  | 'EXITING_GATE' 
  | 'DEPARTED' 
  | 'REJECTED';

export interface VehicleEntity {
  id: string;
  cardId: string;
  plate?: string;
  targetSlot: SlotId | null;
  phase: VehiclePhase;
  color: number;
  entryTime?: number;
  speed: number;
}

export interface ParkingSession {
  id: string;
  cardId: string;
  slotId?: SlotId | null;
  entryPlate?: string;
  exitPlate?: string;
  entryTime: number;
  exitTime?: number;
  durationMinutes: number;
  fee: number;
  status: 'ACTIVE' | 'COMPLETED';
}

export interface ActivityLog {
  id: string;
  time: string;
  type: 'SYS' | 'NFC' | 'GATE' | 'SENSOR' | 'ALARM' | 'BILL';
  message: string;
  status: 'SUCCESS' | 'WARNING' | 'DANGER' | 'INFO';
}

export interface SystemState {
  mode: SystemMode;
  
  // Trạng thái kết nối phần cứng
  brokerConnected: boolean;
  lastHardwareTelemetryTime: number;
  isHardwareActive: boolean;
  isHardwareSlow: boolean;

  // Thống kê bãi xe
  freeSlots: number;
  totalSlots: number;
  vehiclesInside: number;
  inTransitCount: number;
  slots: Record<SlotId, SlotStatus>;

  // Trạng thái cơ cấu Barie (Tổng hợp & 2 làn độc lập)
  barrierState: GateState;
  barrierCurrentAngle: number; // Góc thực tế 0 - 90 độ
  barrierInState: GateState;
  barrierOutState: GateState;
  barrierInAngle: number;      // Góc Barie làn vào 0 - 90 độ
  barrierOutAngle: number;     // Góc Barie làn ra 0 - 90 độ

  // Trạng thái thiết bị kiểm soát cổng vào / ra
  dispenserState: {
    status: 'IDLE' | 'PRESSING' | 'DISPENSING' | 'CARD_READY' | 'REJECTED';
    cardSlide: number; // 0 = trong máy, 1 = nhả ra ngoài
    message: string;
  };
  exitTotemState: {
    status: 'IDLE' | 'WAITING_CARD' | 'WAITING_PAYMENT' | 'APPROVED';
    fee: number;
    message: string;
    turnId?: string;
    cardId?: string;
  };

  // An toàn, Sensor Fusion & 4 kịch bản khẩn cấp
  emergency: boolean;
  emergencyReason: string;
  emergencySource: 'HARDWARE' | 'TEST_FLAME' | 'TEST_GAS' | 'TEST_FLOOD' | 'TEST_IMPACT' | 'TEST_DARK' | 'NONE';
  mq2Value: number;
  tempC: number;
  humidity: number;
  waterLevelCm: number;
  floodLevel: 0 | 1 | 2;
  lux: number;
  impactG: number;
  tiltDeg: number;
  fireAlert: boolean;
  gasAlert: boolean;
  impactAlert: boolean;
  darkAlert: boolean;
  sprinklerActive: boolean;
  relays: {
    firePump: boolean;
    fan: boolean;
    drainPump: boolean;
    emgLight: boolean;
  };
  slotDistancesCm: Record<SlotId, number>;
  gateSensors: {
    usI1: number;
    usI2: number;
    usO1: number;
    usO2: number;
    inObstacle: boolean;
    outObstacle: boolean;
  };
  lastControlAck: {
    command: string;
    accepted: boolean;
    reason: string;
    timestamp: number;
  } | null;
  lcdLine1: string;
  lcdLine2: string;

  // Âm thanh Web Audio
  audioMuted: boolean;

  // Hướng dẫn tiến trình trực quan
  currentStepDescription: string;

  // Danh sách xe & phiên gửi
  activeVehicles: VehicleEntity[];
  activeSessions: ParkingSession[];
  logs: ActivityLog[];
}

export const state: SystemState = {
  mode: 'HARDWARE', // ESP32 là nguồn điều khiển mặc định
  brokerConnected: false,
  lastHardwareTelemetryTime: 0,
  isHardwareActive: false,
  isHardwareSlow: false,

  freeSlots: 4,
  totalSlots: 4,
  vehiclesInside: 0,
  inTransitCount: 0,
  slots: {
    A1: 'VACANT',
    A2: 'VACANT',
    B1: 'VACANT',
    B2: 'VACANT'
  },

  barrierState: 'CLOSED',
  barrierCurrentAngle: 0,
  barrierInState: 'CLOSED',
  barrierOutState: 'CLOSED',
  barrierInAngle: 0,
  barrierOutAngle: 0,

  dispenserState: {
    status: 'IDLE',
    cardSlide: 0,
    message: 'QUÉT THẺ RF-IN'
  },
  exitTotemState: {
    status: 'IDLE',
    fee: 0,
    message: 'QUÉT / TRẢ THẺ RFID'
  },

  emergency: false,
  emergencyReason: '',
  emergencySource: 'NONE',
  mq2Value: 100,
  tempC: 28.0,
  humidity: 55.0,
  waterLevelCm: 0,
  floodLevel: 0,
  lux: 120,
  impactG: 1.0,
  tiltDeg: 0,
  fireAlert: false,
  gasAlert: false,
  impactAlert: false,
  darkAlert: false,
  sprinklerActive: false,
  relays: {
    firePump: false,
    fan: false,
    drainPump: false,
    emgLight: false
  },
  slotDistancesCm: {
    A1: 340,
    A2: 340,
    B1: 340,
    B2: 340
  },
  gateSensors: {
    usI1: 300,
    usI2: 300,
    usO1: 300,
    usO2: 300,
    inObstacle: false,
    outObstacle: false
  },
  lastControlAck: null,
  lcdLine1: 'TRONG: 4/4 O',
  lcdLine2: 'SAN SANG...',

  audioMuted: false,
  currentStepDescription: 'Bấm "Cho xe vào trước cổng vào" để đưa xe tới Cabin, sau đó quét thẻ MFRC522 (RF-IN) trên Wokwi.',

  activeVehicles: [],
  activeSessions: [],
  logs: []
};

type StateListener = (state: SystemState) => void;
const listeners: StateListener[] = [];

export function subscribeState(listener: StateListener) {
  listeners.push(listener);
  listener(state);
}

export function notifyStateChange() {
  // Sức chứa kép (Dual-Source Capacity): kết hợp cảm biến ô và số xe qua cổng
  const slotVals = Object.values(state.slots);
  const lockedCount = slotVals.filter((s) => s === 'LOCKED').length;
  const usable = Math.max(0, state.totalSlots - lockedCount);
  const sensorOccupied = slotVals.filter((s) => s === 'OCCUPIED').length;
  const approachingLocal = slotVals.filter((s) => s === 'APPROACHING' || s === 'RESERVED').length;
  const localActiveCount = state.activeSessions.filter((s) => s.status === 'ACTIVE').length;
  const vehiclesCount = state.mode === 'HARDWARE'
    ? Math.max(state.vehiclesInside, approachingLocal)
    : Math.max(localActiveCount + approachingLocal, state.vehiclesInside);
  const effectiveOccupied = Math.max(sensorOccupied, vehiclesCount);
  state.freeSlots = Math.max(0, usable - effectiveOccupied);
  state.inTransitCount = Math.max(0, vehiclesCount - sensorOccupied);

  // Kiểm tra telemetry phần cứng còn sống không (ngưỡng 15 giây theo Mục 3-5, cảnh báo chậm 4.5 giây)
  const now = Date.now();
  const timeSinceTelemetry = (state.lastHardwareTelemetryTime > 0) ? (now - state.lastHardwareTelemetryTime) : Infinity;
  state.isHardwareActive = (state.brokerConnected && timeSinceTelemetry < 15000);
  state.isHardwareSlow = (state.brokerConnected && timeSinceTelemetry >= 4500 && timeSinceTelemetry < 15000);

  listeners.forEach((listener) => listener(state));
}

export function addLog(
  type: ActivityLog['type'],
  message: string,
  status: ActivityLog['status'] = 'INFO'
) {
  const now = new Date();
  const timeStr = now.toTimeString().split(' ')[0] + `.${now.getMilliseconds().toString().padStart(3, '0')}`;
  
  state.logs.unshift({
    id: Math.random().toString(36).substring(2, 9),
    time: timeStr,
    type,
    message,
    status
  });

  if (state.logs.length > 50) state.logs.pop();
  notifyStateChange();
}

// Tính phí theo đúng công thức đồ án:
// Dưới hoặc bằng 10 phút: Miễn phí (0 VNĐ)
// Trên 10 phút: 25.000 VNĐ cho mỗi block 60 phút
export function calculateParkingFee(checkInTimeMs: number, checkOutTimeMs: number = Date.now()): { minutes: number; fee: number } {
  const elapsedMinutes = Math.max(0, Math.floor((checkOutTimeMs - checkInTimeMs) / 60000));
  if (elapsedMinutes <= 10) {
    return { minutes: elapsedMinutes, fee: 0 };
  }
  const billableHours = Math.ceil((elapsedMinutes - 10) / 60);
  return { minutes: elapsedMinutes, fee: billableHours * 25000 };
}
