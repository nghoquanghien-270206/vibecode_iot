import { SlotId } from './state';

export interface ParkingSlotConfig {
  id: SlotId;
  center: { x: number; z: number };
  width: number;       // Rộng theo Z: 3.2m
  length: number;      // Dài theo X: 5.6m
  parkedPose: { x: number; z: number; heading: number };
  wheelStop: { x: number; z: number };
  indicatorPole: { x: number; z: number };
  color: number;
  label: string;
}

export const PARKING_SPECS = {
  // Kích thước chuẩn của xe
  CAR_LENGTH: 4.6,
  CAR_WIDTH: 2.1,
  CAR_HEIGHT: 1.4,
  WHEELBASE: 2.8,
  WHEEL_RADIUS: 0.38,
  FRONT_OVERHANG: 0.9, // Khoảng cách từ trục trước đến mũi xe
  REAR_OVERHANG: 0.9,  // Khoảng cách từ trục sau đến đuôi xe
  MAX_STEER_ANGLE: 0.58, // ~33.2 độ (giới hạn góc lái thực tế)

  // Làn đường & Cổng Barie
  ENTRY_LANE_X: -1.8,
  EXIT_LANE_X: 1.8,
  GATE_Z: 12.8,
  ENTRY_STOP_Z: 15.8,
  EXIT_STOP_Z: 10.2,

  // Bán kính rẽ hình học fillet (phù hợp chiều dài cơ sở 2.8m và góc lái <= 33 độ)
  CORNER_RADIUS_LEFT: 4.2,  // Rẽ trái vào A1, A2 (delta X = 5.7m -> R = 4.2m, đoạn thẳng vào ô 1.5m)
  CORNER_RADIUS_RIGHT: 4.5, // Rẽ phải vào B1, B2 (delta X = 9.3m -> R = 4.5m, đoạn thẳng vào ô 4.8m)

  // Vận tốc & Gia tốc động học
  MAX_SPEED: 4.0,           // m/s
  APPROACH_SPEED: 2.8,      // m/s
  CORNER_SPEED: 1.8,        // m/s (tốc độ an toàn khi vào cua)
  DOCKING_SPEED: 0.8,       // m/s (tốc độ căn chỉnh thẳng vào ô)
  ACCELERATION: 2.2,        // m/s^2
  DECELERATION: 2.8,        // m/s^2
  COMFORT_STOP_DECEL: 1.6   // m/s^2 (hãm phanh êm ái về 0)
};

export const PARKING_SLOTS: Record<SlotId, ParkingSlotConfig> = {
  A1: {
    id: 'A1',
    center: { x: -7.5, z: -5.0 },
    width: 3.2,
    length: 5.6,
    parkedPose: { x: -7.5, z: -5.0, heading: -Math.PI / 2 },
    wheelStop: { x: -9.2, z: -5.0 },
    indicatorPole: { x: -10.1, z: -6.5 },
    color: 0x2563eb,
    label: 'A1'
  },
  A2: {
    id: 'A2',
    center: { x: -7.5, z: 4.5 },
    width: 3.2,
    length: 5.6,
    parkedPose: { x: -7.5, z: 4.5, heading: -Math.PI / 2 },
    wheelStop: { x: -9.2, z: 4.5 },
    indicatorPole: { x: -10.1, z: 3.0 },
    color: 0xd97706,
    label: 'A2'
  },
  B1: {
    id: 'B1',
    center: { x: 7.5, z: -5.0 },
    width: 3.2,
    length: 5.6,
    parkedPose: { x: 7.5, z: -5.0, heading: Math.PI / 2 },
    wheelStop: { x: 9.2, z: -5.0 },
    indicatorPole: { x: 10.1, z: -6.5 },
    color: 0x475569,
    label: 'B1'
  },
  B2: {
    id: 'B2',
    center: { x: 7.5, z: 4.5 },
    width: 3.2,
    length: 5.6,
    parkedPose: { x: 7.5, z: 4.5, heading: Math.PI / 2 },
    wheelStop: { x: 9.2, z: 4.5 },
    indicatorPole: { x: 10.1, z: 3.0 },
    color: 0xdc2626,
    label: 'B2'
  }
};
