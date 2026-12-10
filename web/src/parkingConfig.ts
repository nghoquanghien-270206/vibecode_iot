import { SlotId } from './state';

export interface ParkingSlotConfig {
  id: SlotId;
  center: { x: number; z: number };
  width: number;       // Rộng theo Z: 3.0m (chuẩn BV-02 main.pdf)
  length: number;      // Dài theo X: 5.5m (chuẩn BV-02 main.pdf)
  parkedPose: { x: number; z: number; heading: number };
  wheelStop: { x: number; z: number };
  indicatorPole: { x: number; z: number };
  color: number;
  label: string;
}

// HỆ TỌA ĐỘ CHUẨN BÁO CÁO main.pdf (BV-01 .. BV-07):
// - Sàn hầm: 18.0 m (X ∈ [-9.0, +9.0]) × 22.0 m (Z ∈ [-11.0, +11.0]), cao thông thủy 3.60 m
// - Nhìn từ ngoài hầm (Z > +11) vào trong (-Z):
//     + Làn Ra (3.5 m): bên TRÁI  (X ∈ [-5.0, -1.5], tâm X = -3.25)
//     + Đảo Cabin (3.0 m): ở GIỮA (X ∈ [-1.5, +1.5], Z ∈ [+7.2, +11.2], Cabin 2.4 × 3.0 m)
//     + Làn Vào (3.5 m): bên PHẢI (X ∈ [+1.5, +5.0], tâm X = +3.25)
// - 4 Ô đỗ (5.5 × 3.0 m): cách tường bên 0.5 m, lối chính rộng 6.0 m (X ∈ [-3.0, +3.0]),
//   cách tường sau 2.0 m (A1/B1 tại Z = -7.5), hai ô cùng phía cách mép nhau 4.0 m (A2/B2 tại Z = -0.5).
export const PARKING_SPECS = {
  // Kích thước hầm chuẩn BV-01/BV-02/BV-03
  BASEMENT_WIDTH: 18.0,
  BASEMENT_LENGTH: 22.0,
  CEILING_HEIGHT: 3.6,
  FLOOR_Y: 0.15,

  // Kích thước chuẩn của xe (BV-07: 4.6 × 2.1 m)
  CAR_LENGTH: 4.6,
  CAR_WIDTH: 2.1,
  CAR_HEIGHT: 1.4,
  WHEELBASE: 2.6,
  WHEEL_RADIUS: 0.36,
  FRONT_OVERHANG: 1.0,
  REAR_OVERHANG: 1.0,
  MAX_STEER_ANGLE: 0.65, // ~37.2 độ (xe du lịch 4 chỗ chuẩn)

  // Làn đường & Cổng Barie (Làn Ra TRÁI, Cabin GIỮA, Làn Vào PHẢI)
  EXIT_LANE_X: -3.25,
  ENTRY_LANE_X: 3.25,
  LANE_WIDTH: 3.5,
  ISLAND_WIDTH: 3.0,
  ISLAND_Z_MIN: 7.2,
  ISLAND_Z_MAX: 11.2,
  GATE_Z: 8.9,
  ENTRY_STOP_Z: 11.5, // Mũi xe tại Z = 9.2 (cách Barie Vào 0.3m), cửa tài xế tại Z = 11.25 sát RF-IN
  EXIT_STOP_Z: 6.2,   // Mũi xe tại Z = 8.5 (cách Barie Ra 0.4m), cửa tài xế tại Z = 6.45 sát RF-OUT

  // Tọa độ chuẩn các thiết bị gắn trên đảo Cabin giữa (BV-02 & BV-07)
  CABIN_POS: { x: 0, y: 0, z: 9.0 },
  DISPENSER_POS: { x: 1.55, y: 0.15, z: 10.95 }, // RF-IN gắn mép phải Cabin (Làn Vào)
  EXIT_TOTEM_POS: { x: -1.55, y: 0.15, z: 6.75 }, // RF-OUT gắn mép trái Cabin (Làn Ra)
  BARRIER_IN_POST: { x: 1.4, y: 0.15, z: 8.9 },   // Trụ Barie Vào lùi vào đảo 0.1m (BV-04)
  BARRIER_OUT_POST: { x: -1.4, y: 0.15, z: 8.9 }, // Trụ Barie Ra lùi vào đảo 0.1m (BV-04)
  BARRIER_POS: { x: 1.4, y: 1.35, z: 8.9 },       // Tương thích ngược
  CAM_IN_POS: { x: 1.35, y: 2.0, z: 7.3 },        // Camera vào CAM-IN cao 1.85m trên góc trên-phải đảo
  CAM_OUT_POS: { x: -1.35, y: 2.0, z: 10.9 },     // Camera ra CAM-OUT cao 1.85m trên góc dưới-trái đảo

  // 4 Cảm biến siêu âm cổng HC-SR04 (BV-02 & BV-07)
  US_I1_POS: { x: 3.25, z: 9.8 }, // Trước barie vào (phía ngoài)
  US_I2_POS: { x: 3.25, z: 7.9 }, // Sau barie vào (phía trong)
  US_O1_POS: { x: -3.25, z: 7.9 }, // Trước barie ra (phía trong)
  US_O2_POS: { x: -3.25, z: 9.8 }, // Sau barie ra (phía ngoài)

  // Hố ga thu nước cuối lối chính (H0 = 100 cm) & Cụm trần trung tâm 3.35 m
  SUMP_POS: { x: 0, z: -9.5 },
  CEILING_CLUSTER_POS: { x: 0, y: 3.5, z: -4.0 },

  // Bán kính rẽ hình học cho hầm 18 × 22 m
  CORNER_RADIUS_LEFT: 4.2,
  CORNER_RADIUS_RIGHT: 4.0,

  // Vận tốc & Gia tốc động học
  MAX_SPEED: 5.5,
  APPROACH_SPEED: 3.8,
  CORNER_SPEED: 1.8,
  DOCKING_SPEED: 0.85,
  ACCELERATION: 3.0,
  DECELERATION: 3.6,
  COMFORT_STOP_DECEL: 2.2
};

export const PARKING_SLOTS: Record<SlotId, ParkingSlotConfig> = {
  A1: {
    id: 'A1',
    center: { x: -5.75, z: -7.5 },
    width: 3.0,
    length: 5.5,
    parkedPose: { x: -5.75, z: -7.5, heading: -Math.PI / 2 },
    wheelStop: { x: -7.9, z: -7.5 },
    indicatorPole: { x: -8.75, z: -7.5 },
    color: 0x2563eb,
    label: 'A1'
  },
  A2: {
    id: 'A2',
    center: { x: -5.75, z: -0.5 },
    width: 3.0,
    length: 5.5,
    parkedPose: { x: -5.75, z: -0.5, heading: -Math.PI / 2 },
    wheelStop: { x: -7.9, z: -0.5 },
    indicatorPole: { x: -8.75, z: -0.5 },
    color: 0xd97706,
    label: 'A2'
  },
  B1: {
    id: 'B1',
    center: { x: 5.75, z: -7.5 },
    width: 3.0,
    length: 5.5,
    parkedPose: { x: 5.75, z: -7.5, heading: Math.PI / 2 },
    wheelStop: { x: 7.9, z: -7.5 },
    indicatorPole: { x: 8.75, z: -7.5 },
    color: 0x475569,
    label: 'B1'
  },
  B2: {
    id: 'B2',
    center: { x: 5.75, z: -0.5 },
    width: 3.0,
    length: 5.5,
    parkedPose: { x: 5.75, z: -0.5, heading: Math.PI / 2 },
    wheelStop: { x: 7.9, z: -0.5 },
    indicatorPole: { x: 8.75, z: -0.5 },
    color: 0xdc2626,
    label: 'B2'
  }
};
