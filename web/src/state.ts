export type SlotId = 'A1' | 'A2' | 'B1' | 'B2';
export type SlotStatus = 'VACANT' | 'RESERVED' | 'APPROACHING' | 'OCCUPIED';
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
  targetSlot: SlotId | null;
  phase: VehiclePhase;
  color: number;
  entryTime?: number;
  speed: number;
}

export interface ParkingSession {
  id: string;
  cardId: string;
  slotId: SlotId;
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
  slots: Record<SlotId, SlotStatus>;

  // Trạng thái cơ cấu Barie
  barrierState: GateState;
  barrierCurrentAngle: number; // Góc thực tế 0 - 90 độ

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

  // An toàn & Báo cháy
  emergency: boolean;
  emergencyReason: string;
  emergencySource: 'HARDWARE' | 'TEST_FLAME' | 'TEST_GAS' | 'NONE';
  mq2Value: number;
  sprinklerActive: boolean;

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
  slots: {
    A1: 'VACANT',
    A2: 'VACANT',
    B1: 'VACANT',
    B2: 'VACANT'
  },

  barrierState: 'CLOSED',
  barrierCurrentAngle: 0,

  dispenserState: {
    status: 'IDLE',
    cardSlide: 0,
    message: 'BẤM NÚT ĐỂ LẤY THẺ'
  },
  exitTotemState: {
    status: 'IDLE',
    fee: 0,
    message: 'QUÉT / TRẢ THẺ RFID'
  },

  emergency: false,
  emergencyReason: '',
  emergencySource: 'NONE',
  mq2Value: 120,
  sprinklerActive: false,

  audioMuted: false,
  currentStepDescription: 'Sẵn sàng. Nhấn "Cho xe đến cổng" để bắt đầu quy trình.',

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
  // Cập nhật số chỗ trống tự động dựa trên slot status
  const occupiedCount = Object.values(state.slots).filter(
    (s) => s === 'OCCUPIED' || s === 'APPROACHING' || s === 'RESERVED'
  ).length;
  state.freeSlots = Math.max(0, 4 - occupiedCount);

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
