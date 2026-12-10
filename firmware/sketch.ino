#include <WiFi.h>
#include <PubSubClient.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <ESP32Servo.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_NeoPixel.h>
#include <math.h>

// =========================================================================
// ĐỒ ÁN MÔ PHỎNG HỆ THỐNG IoT QUẢN LÝ HẦM ĐỖ XE (SMART PARKING V2)
// KHOA CÔNG NGHỆ THÔNG TIN - ĐH KHOA HỌC TỰ NHIÊN ĐHQG-HCM (PHY00007)
// Đồng bộ đầy đủ Báo cáo cập nhật sau vấn đáp giữa kỳ (main.pdf):
// - 9 Siêu âm HC-SR04 (4 ô A1-B2 lọc 0.3s, 4 cổng US-I1/I2/O1/O2, 1 hố ga US-W)
// - 4 Cụm cảm biến khẩn cấp: MQ-2 + DHT22 (Sensor Fusion), US-W (Ngập 2 cấp),
//   MPU6050 I2C 0x68 (Va chạm trụ barie), LDR (Mất chiếu sáng hầm)
// - 2 Servo Barie độc lập (Vào/Ra), 4 LED RGB NeoPixel (Xanh/Đỏ/Vàng)
// - Module Relay 4 kênh qua 74HC595 + Khóa liên động Interlock + COMMAND_ACK
// =========================================================================

// 1. Cấu hình Wi-Fi & MQTT Broker (EMQX)
const char* WIFI_SSID      = "Wokwi-GUEST";
const char* WIFI_PASSWORD  = "";
const char* MQTT_BROKER    = "broker.emqx.io";
const int   MQTT_PORT      = 1883;
const char* MQTT_CLIENT_ID = "HCMUS_ESP32_SmartParking_Node";

const char* TOPIC_STATUS   = "hcmus/iot/smartparking/status";
const char* TOPIC_EVENTS   = "hcmus/iot/smartparking/events";
const char* TOPIC_COMMANDS = "hcmus/iot/smartparking/commands";
const char* TOPIC_REQUESTS = "hcmus/iot/smartparking/requests";

// 2. Bản đồ chân GPIO chuẩn (khớp 100% firmware/diagram.json)
const int PIN_I2C_SDA     = 21; // LCD1602 (0x27) + MPU6050 (0x68)
const int PIN_I2C_SCL     = 22;
const int PIN_SERVO_IN    = 18; // Barie Làn Vào (PWM 50Hz)
const int PIN_SERVO_OUT   = 5;  // Barie Làn Ra (PWM 50Hz)
const int PIN_BUZZER      = 19; // Còi hú PWM tone()
const int PIN_NEOPIXEL    = 23; // 4 LED RGB cho 4 ô A1..B2

const int PIN_MQ2_AO      = 32; // Cảm biến khí/khói MQ-2 (ADC1)
const int PIN_LDR_AO      = 34; // Quang trở LDR (ADC1, input-only)
const int PIN_DHT22       = 16; // Cảm biến nhiệt độ & độ ẩm DHT22

// Shift Register 74HC595 (Q0: R1 Phun cháy, Q1: R2 Quạt hút, Q2: R3 Bơm ngập, Q3: R4 Đèn KC, Q4: Shared TRIG)
const int PIN_595_DS      = 4;
const int PIN_SR_CLK      = 2;  // Dùng chung chân Clock cho 74HC595 (SHCP) & 74HC165 (CP)
const int PIN_595_LATCH   = 15;

// Shift Register 74HC165 (D0: RF-IN, D1: RF-OUT, D2: EMERGENCY, D3: RESET)
const int PIN_165_PL      = 17;
const int PIN_165_Q7      = 35; // Input-only

// 9 chân ECHO của 9 cảm biến siêu âm HC-SR04 (đo đồng thời bằng ngắt ngoài không chặn)
enum UltrasonicIdx {
  US_W = 0,  // Hố ga đo mực nước (GPIO36 / VP)
  US_A1,     // Ô đỗ A1 (GPIO39 / VN)
  US_A2,     // Ô đỗ A2 (GPIO14)
  US_B1,     // Ô đỗ B1 (GPIO27)
  US_B2,     // Ô đỗ B2 (GPIO26)
  US_I1,     // Trước barie vào (GPIO25)
  US_I2,     // Sau barie vào (GPIO33)
  US_O1,     // Trước barie ra (GPIO13)
  US_O2,     // Sau barie ra (GPIO12)
  US_COUNT
};
const int US_ECHO_PINS[US_COUNT] = { 36, 39, 14, 27, 26, 25, 33, 13, 12 };

volatile uint32_t usStartUs[US_COUNT]    = {0};
volatile uint32_t usDurationUs[US_COUNT] = {0};
volatile bool     usUpdated[US_COUNT]    = {false};
float             usDistanceCm[US_COUNT] = { 100.0f, 340.0f, 340.0f, 340.0f, 340.0f, 300.0f, 300.0f, 300.0f, 300.0f };

#define DEFINE_US_ISR(IDX) void IRAM_ATTR usIsr_##IDX() { \
  if (digitalRead(US_ECHO_PINS[IDX]) == HIGH) { usStartUs[IDX] = micros(); } \
  else { uint32_t d = micros() - usStartUs[IDX]; if (d > 50 && d < 30000) { usDurationUs[IDX] = d; usUpdated[IDX] = true; } } \
}
DEFINE_US_ISR(0)
DEFINE_US_ISR(1)
DEFINE_US_ISR(2)
DEFINE_US_ISR(3)
DEFINE_US_ISR(4)
DEFINE_US_ISR(5)
DEFINE_US_ISR(6)
DEFINE_US_ISR(7)
DEFINE_US_ISR(8)

// 3. Đối tượng ngoại vi
LiquidCrystal_I2C lcd(0x27, 16, 2);
Servo servoIn;
Servo servoOut;
DHT dht(PIN_DHT22, DHT22);
Adafruit_MPU6050 mpu;
bool mpuReady = false;
Adafruit_NeoPixel slotLeds(4, PIN_NEOPIXEL, NEO_GRB + NEO_KHZ800);

WiFiClient espClient;
PubSubClient mqttClient(espClient);

// 4. Tham số cấu hình ngưỡng (có thể cập nhật động qua UPDATE_CONFIG - W14)
int   cfgMq2Threshold      = 500;
float cfgTempGasMaxC       = 45.0f;
float cfgTempFireC         = 55.0f;
float cfgTempCriticalC     = 65.0f;
float cfgFloodH0Cm         = 100.0f;
float cfgFloodL1Cm         = 20.0f;
float cfgFloodL2Cm         = 45.0f;
float cfgFloodOffCm        = 10.0f;
float cfgLuxThreshold      = 20.0f;
float cfgSlotOccDistCm     = 250.0f;
float cfgGateOccDistCm     = 180.0f;
float cfgImpactGThreshold  = 2.5f;
float cfgTiltDegThreshold  = 20.0f;

// 5. Trạng thái 4 ô đỗ (có lọc ổn định 0.3s + tạm khóa bảo trì W05)
const char* SLOT_IDS[4] = { "A1", "A2", "B1", "B2" };
bool hwSlotOccupied[4]      = { false, false, false, false };
bool hwSlotRaw[4]           = { false, false, false, false };
unsigned long hwSlotSince[4]= { 0, 0, 0, 0 };
bool virtualSlotOccupied[4] = { false, false, false, false };
bool slotLocked[4]          = { false, false, false, false };
const unsigned long SLOT_FILTER_MS = 300;
int freeSlots = 4;

// 6. Trạng thái 2 Barie độc lập + FSM S1/S2 riêng cho từng làn
enum GatePassageState {
  GATE_IDLE,
  GATE_OPEN_WAITING_CAR,
  GATE_CAR_AT_FIRST,
  GATE_CAR_AT_SECOND,
  GATE_SAFE_TO_CLOSE
};

struct GateChannel {
  bool isExit;
  bool isOpen;
  bool manualHoldOpen;
  GatePassageState passageState;
  unsigned long openTime;
  unsigned long closeDelayTimer;
  bool pendingClose;
  bool lastFirstObs;
  bool lastSecondObs;
  String commandId;
  String turnId;
};

GateChannel gateIn  = { false, false, false, GATE_IDLE, 0, 0, false, false, false, "", "" };
GateChannel gateOut = { true,  false, false, GATE_IDLE, 0, 0, false, false, false, "", "" };
const unsigned long GATE_MAX_TIMEOUT = 15000;

// 7. Trạng thái 4 cụm cảm biến khẩn cấp & 4 kênh Relay (Control Output)
int   mq2Value       = 120;
float tempC          = 28.0f;
float humidityPct    = 55.0f;
float waterLevelCm   = 0.0f;
float luxValue       = 120.0f;
float impactG        = 1.0f;
float tiltDeg        = 0.0f;

bool fireAlert       = false;
bool gasAlert        = false;
int  floodLevel      = 0;     // 0: khô, 1: ngập nhẹ (>=20cm), 2: ngập sâu (>=45cm)
bool impactAlert     = false;
bool darkAlert       = false;
bool isEmergency     = false; // Mức 1: Cháy thật || Ngập Cấp 2 || Va chạm
String emergencyCause = "";

// Latch test từ xa (giữ cho đến khi bấm Reset)
bool testFireLatched   = false;
bool testGasLatched    = false;
bool testFloodLatched  = false;
bool testImpactLatched = false;
bool testDarkLatched   = false;

// Trạng thái Relay thực tế & điều khiển thủ công từ Dashboard
bool relayFire   = false; // R1: Bơm chữa cháy H1-H4
bool relayFan    = false; // R2: Quạt hút thông gió
bool relayDrain  = false; // R3: Bơm thoát nước hố ga
bool relayLight  = false; // R4: Đèn chiếu sáng khẩn cấp

bool manualFanOn       = false;
bool manualDrainOn     = false;
bool manualLightOn     = false;
bool drainHysteresisOn = false;
bool buzzerMuted       = false;
uint8_t sr595State     = 0;

// 8. Quản lý UID cabin làn ra (chống ghi đè & replay attack)
String currentExitUid = "";
String currentExitTurnId = "";
uint64_t lastTurnAssignedTimestamp = 0;
unsigned long exitUidAssignedTime = 0;
const unsigned long EXIT_UID_TIMEOUT = 120000;

// 9. Debounce & Hold Lockout cho 4 nút trên 74HC165
bool btnLastRead[4] = { true, true, true, true };
bool btnPressed[4]  = { false, false, false, false };
unsigned long btnDebounceTime[4] = { 0, 0, 0, 0 };
const unsigned long DEBOUNCE_DELAY = 50;

// 10. Non-blocking Timers
unsigned long lastUsTriggerMs    = 0;
unsigned long lastEnvReadMs      = 0;
unsigned long lastStatusPubMs    = 0;
unsigned long lastReconnectMs    = 0;
unsigned long lastBuzzerToggleMs = 0;
bool buzzerToneHigh = false;
const unsigned long PUBLISH_INTERVAL = 1500;

// Khai báo trước
void publishStatus();
void publishEvent(const char* eventName, const char* cause = "", const char* extraKey = nullptr, const char* extraVal = nullptr);

// =========================================================================
// GIAO TIẾP SHIFT REGISTER 74HC595 (4 RELAY + SHARED TRIG) & 74HC165 (4 NÚT)
// =========================================================================

void write595(uint8_t value) {
  sr595State = value;
  digitalWrite(PIN_595_LATCH, LOW);
  shiftOut(PIN_595_DS, PIN_SR_CLK, MSBFIRST, value);
  digitalWrite(PIN_595_LATCH, HIGH);
}

void updateRelaysHardware() {
  uint8_t bits = 0;
  if (relayFire)  bits |= (1 << 0); // Q0: Relay 1 Phun cháy
  if (relayFan)   bits |= (1 << 1); // Q1: Relay 2 Quạt hút
  if (relayDrain) bits |= (1 << 2); // Q2: Relay 3 Bơm thoát nước
  if (relayLight) bits |= (1 << 3); // Q3: Relay 4 Đèn khẩn cấp
  // Giữ Q4 = 0 (TRIG idle LOW)
  write595(bits);
}

void triggerAllUltrasonics() {
  uint8_t base = sr595State & 0x0F;
  write595(base | (1 << 4)); // Q4 HIGH
  delayMicroseconds(12);
  write595(base);            // Q4 LOW
}

uint8_t read165Buttons() {
  digitalWrite(PIN_165_PL, LOW);
  delayMicroseconds(5);
  digitalWrite(PIN_165_PL, HIGH);

  uint8_t data = 0;
  for (int i = 7; i >= 0; --i) {
    if (digitalRead(PIN_165_Q7) == HIGH) {
      data |= (1 << i);
    }
    digitalWrite(PIN_SR_CLK, HIGH);
    delayMicroseconds(2);
    digitalWrite(PIN_SR_CLK, LOW);
    delayMicroseconds(2);
  }
  return data; // Bit 0: RF-IN, Bit 1: RF-OUT, Bit 2: EMG, Bit 3: RESET (active LOW)
}

// =========================================================================
// HIỂN THỊ 4 LED RGB NEOPIXEL & LCD1602
// =========================================================================

bool isSlotOccupied(int i) {
  return hwSlotOccupied[i] || virtualSlotOccupied[i];
}

int computeFreeSlots() {
  int count = 0;
  for (int i = 0; i < 4; ++i) {
    if (!isSlotOccupied(i) && !slotLocked[i]) count++;
  }
  freeSlots = count;
  return count;
}

void updateSlotRgbLeds() {
  for (int i = 0; i < 4; ++i) {
    if (slotLocked[i]) {
      slotLeds.setPixelColor(i, slotLeds.Color(255, 190, 0)); // Vàng: Tạm khóa bảo trì (W05)
    } else if (isSlotOccupied(i)) {
      slotLeds.setPixelColor(i, slotLeds.Color(255, 0, 0));   // Đỏ: Có xe
    } else {
      slotLeds.setPixelColor(i, slotLeds.Color(0, 220, 40));  // Xanh: Ô trống
    }
  }
  slotLeds.show();
}

void showLcd(const String& line1, const String& line2) {
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print(line1.substring(0, 16));
  lcd.setCursor(0, 1);
  lcd.print(line2.substring(0, 16));
}

void updateIdleLcd() {
  if (fireAlert) {
    showLcd("! CHAY THAT !", "MO 2 CONG PHUN");
  } else if (floodLevel == 2) {
    showLcd("! NGAP CAP 2 !", "KHOA VAO MO RA");
  } else if (impactAlert) {
    showLcd("! VA CHAM TRU !", "DUNG BARIE+AI");
  } else if (gasAlert) {
    showLcd("KHI THAI CAO!", "BAT QUAT HUT R2");
  } else if (floodLevel == 1) {
    showLcd("NGAP NHE >=20CM", "BOM THOAT R3 ON");
  } else {
    String l1 = "TRONG: " + String(computeFreeSlots()) + "/4 O";
    String l2 = (freeSlots == 0) ? "FULL [HET CHO!]" : ("T:" + String((int)tempC) + "C W:" + String((int)waterLevelCm) + "cm");
    showLcd(l1, l2);
  }
}

// =========================================================================
// ĐIỀU KHIỂN 2 BARIE ĐỘC LẬP & CHỐNG KẸP SIÊU ÂM
// =========================================================================

bool isGateInObstacle() {
  return (usDistanceCm[US_I1] < cfgGateOccDistCm) || (usDistanceCm[US_I2] < cfgGateOccDistCm);
}

bool isGateOutObstacle() {
  return (usDistanceCm[US_O1] < cfgGateOccDistCm) || (usDistanceCm[US_O2] < cfgGateOccDistCm);
}

void setServoAngle(GateChannel& g, int angle) {
  if (g.isExit) servoOut.write(angle);
  else servoIn.write(angle);
}

void openGate(GateChannel& g, const char* reason, bool manualHold = false) {
  if (impactAlert) {
    Serial.println(F("[INTERLOCK] Từ chối mở barie: đang có báo động va chạm trụ MPU6050!"));
    return;
  }
  if (!g.isExit && floodLevel == 2 && !fireAlert) {
    Serial.println(F("[INTERLOCK] Từ chối mở barie vào: ngập sâu Cấp 2 cấm xe xuống hầm!"));
    return;
  }

  setServoAngle(g, 90);
  g.isOpen = true;
  g.manualHoldOpen = manualHold;
  g.openTime = millis();
  g.passageState = manualHold ? GATE_IDLE : GATE_OPEN_WAITING_CAR;
  g.pendingClose = false;

  StaticJsonDocument<256> doc;
  doc["event"] = "BARRIER_OPENED";
  doc["direction"] = g.isExit ? "EXIT" : "ENTRY";
  doc["reason"] = reason;
  doc["free_slots"] = computeFreeSlots();
  doc["timestamp"] = millis();
  char buf[256];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_EVENTS, buf);
}

bool closeGate(GateChannel& g, bool passageConfirmed = false, bool forceForFloodEntry = false) {
  if (!g.isOpen && !forceForFloodEntry) return true;

  // Mức 1 & Mức 2 Interlock chống kẹp / khẩn cấp
  if (fireAlert) return false;
  if (impactAlert) return false;
  if (g.isExit && floodLevel == 2) return false;

  bool obstacle = g.isExit ? isGateOutObstacle() : isGateInObstacle();
  if (obstacle) {
    Serial.printf("[INTERLOCK] Vùng barie %s còn vật cản HC-SR04, chặn hạ barie!\n", g.isExit ? "RA" : "VAO");
    return false;
  }

  setServoAngle(g, 0);
  bool wasOpen = g.isOpen;
  g.isOpen = false;
  g.manualHoldOpen = false;
  g.passageState = GATE_IDLE;
  g.pendingClose = false;

  if (wasOpen) {
    StaticJsonDocument<320> doc;
    doc["event"] = "BARRIER_CLOSED";
    doc["barrier_open"] = (gateIn.isOpen || gateOut.isOpen);
    doc["barrier_in_open"] = gateIn.isOpen;
    doc["barrier_out_open"] = gateOut.isOpen;
    doc["passage_confirmed"] = passageConfirmed;
    doc["gate_command_id"] = g.commandId;
    if (g.turnId.length() > 0) doc["turn_id"] = g.turnId;
    doc["direction"] = g.isExit ? "EXIT" : "ENTRY";
    doc["timestamp"] = millis();
    char buf[320];
    serializeJson(doc, buf);
    mqttClient.publish(TOPIC_EVENTS, buf);

    if (passageConfirmed && g.isExit) {
      currentExitUid = "";
      currentExitTurnId = "";
      exitUidAssignedTime = 0;
    }
    g.commandId = "";
    g.turnId = "";
  }
  return true;
}

// =========================================================================
// PHÁT SỰ KIỆN & ĐÁNH GIÁ 4 KỊCH BẢN KHẨN CẤP (EDGE AUTONOMOUS)
// =========================================================================

void publishEvent(const char* eventName, const char* cause, const char* extraKey, const char* extraVal) {
  if (!mqttClient.connected()) return;
  StaticJsonDocument<384> doc;
  doc["event"] = eventName;
  if (cause && cause[0]) doc["cause"] = cause;
  doc["mq2_val"] = mq2Value;
  doc["temp_c"] = tempC;
  doc["humidity"] = humidityPct;
  doc["water_level_cm"] = waterLevelCm;
  doc["flood_level"] = floodLevel;
  doc["lux"] = luxValue;
  doc["impact_g"] = impactG;
  doc["tilt_deg"] = tiltDeg;
  if (extraKey && extraVal) doc[extraKey] = extraVal;
  doc["timestamp"] = millis();
  char buf[384];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_EVENTS, buf);
}

void evaluateEmergencyAndRelays(bool emgBtnPressed) {
  bool prevFire   = fireAlert;
  bool prevGas    = gasAlert;
  int  prevFlood  = floodLevel;
  bool prevImpact = impactAlert;
  bool prevDark   = darkAlert;

  bool mq2High = (mq2Value >= cfgMq2Threshold) || testGasLatched || testFireLatched;

  // 1) Kịch bản 2 — Sensor Fusion Chống báo cháy giả (MQ-2 + DHT22)
  bool realFireNow =
    emgBtnPressed ||
    testFireLatched ||
    (mq2High && tempC >= cfgTempFireC) ||
    (tempC >= cfgTempCriticalC);

  if (realFireNow) {
    fireAlert = true;
    gasAlert = false;
  } else if (!fireAlert) {
    // Chỉ khi MQ-2 cao và nhiệt độ < 45°C -> khí thải/gas -> chỉ bật Quạt hút R2, KHÔNG phun nước!
    gasAlert = (mq2High && tempC < cfgTempGasMaxC);
  }

  // 2) Kịch bản 1 — Ngập lụt 2 cấp (HC-SR04 US-W) + Hysteresis
  float effectiveWater = testFloodLatched ? max(waterLevelCm, cfgFloodL2Cm + 5.0f) : waterLevelCm;
  if (effectiveWater >= cfgFloodL2Cm) {
    floodLevel = 2;
    drainHysteresisOn = true;
  } else if (effectiveWater >= cfgFloodL1Cm) {
    if (floodLevel < 2) floodLevel = 1;
    drainHysteresisOn = true;
  } else if (effectiveWater < cfgFloodOffCm) {
    drainHysteresisOn = false;
    if (!testFloodLatched) floodLevel = 0;
  }

  // 3) Kịch bản 3 — Va chạm trụ barie / Rung chấn (MPU6050)
  if (impactG > cfgImpactGThreshold || tiltDeg > cfgTiltDegThreshold || testImpactLatched) {
    impactAlert = true;
  }

  // 4) Kịch bản 4 — Mất chiếu sáng hầm tối (LDR < 20 lux)
  darkAlert = (luxValue < cfgLuxThreshold) || testDarkLatched;

  // Tổng hợp Mức 1 Khẩn cấp
  bool newEmergency = fireAlert || (floodLevel == 2) || impactAlert;
  if (fireAlert) {
    emergencyCause = emgBtnPressed ? "NUT_NHAN_KHAN_CAP" : (testFireLatched ? "TEST_FIRE_COMMAND" : "CHAY_THAT_MQ2_DHT22");
  } else if (floodLevel == 2) {
    emergencyCause = testFloodLatched ? "TEST_FLOOD_COMMAND" : "NGAP_LUT_CAP_2_USW";
  } else if (impactAlert) {
    emergencyCause = testImpactLatched ? "TEST_IMPACT_COMMAND" : "VA_CHAM_TRU_BARIE_MPU6050";
  } else {
    emergencyCause = "";
  }
  isEmergency = newEmergency;

  // Cập nhật 4 kênh Relay theo Ma trận Bảng 3 (main.pdf)
  relayFire  = fireAlert;                                                // R1: Chỉ phun khi CHÁY THẬT
  relayFan   = gasAlert || manualFanOn || (mq2High && !fireAlert);       // R2: Hút khí thải/gas hoặc thủ công
  relayDrain = drainHysteresisOn || manualDrainOn || (fireAlert && effectiveWater >= cfgFloodOffCm); // R3: Bơm ngập + hỗ trợ khi xả nước chữa cháy
  relayLight = darkAlert || isEmergency || gasAlert || manualLightOn;    // R4: Đèn khẩn cấp khi tối hoặc có báo động
  updateRelaysHardware();

  // Hành động barie theo Mức 1
  if (fireAlert && !prevFire) {
    currentExitUid = "";
    currentExitTurnId = "";
    gateIn.commandId = "";
    gateOut.commandId = "";
    servoIn.write(90);  gateIn.isOpen = true;
    servoOut.write(90); gateOut.isOpen = true;
    publishEvent("EMERGENCY_ALERT", emergencyCause.c_str(), "scenario", "FIRE");
    updateIdleLcd();
    publishStatus();
  }

  if (gasAlert && !prevGas && !fireAlert) {
    publishEvent("GAS_WARNING", "KHI_THAI_CAO_BAT_QUAT_R2", "scenario", "GAS");
    updateIdleLcd();
    publishStatus();
  }

  if (floodLevel != prevFlood) {
    if (floodLevel == 1) {
      publishEvent("FLOOD_WARNING", "NGAP_NHE_CAP_1_BAT_BOM_R3", "scenario", "FLOOD_L1");
    } else if (floodLevel == 2) {
      // Ngập Cấp 2: Khóa barie vào (nếu không cháy & không vướng xe), Mở toang barie ra thoát hiểm!
      if (!fireAlert) closeGate(gateIn, false, true);
      servoOut.write(90); gateOut.isOpen = true;
      publishEvent("EMERGENCY_FLOOD", emergencyCause.c_str(), "scenario", "FLOOD_L2");
      publishEvent("EMERGENCY_ALERT", emergencyCause.c_str(), "scenario", "FLOOD_L2");
    }
    updateIdleLcd();
    publishStatus();
  }

  if (impactAlert && !prevImpact) {
    // Dừng giữ nguyên góc servo hiện tại (không đóng chèn thêm)
    publishEvent("IMPACT_ALERT", emergencyCause.c_str(), "scenario", "IMPACT");
    publishEvent("EMERGENCY_ALERT", emergencyCause.c_str(), "scenario", "IMPACT");
    updateIdleLcd();
    publishStatus();
  }

  if (darkAlert && !prevDark) {
    publishEvent("DARK_ALERT", "MAT_CHIEU_SANG_HAM_TOI_R4", "scenario", "DARK");
    publishStatus();
  }
}

bool tryResetEmergency(String& rejectReason, bool emgBtnStillHeld) {
  if (!isEmergency && !gasAlert && floodLevel == 0 && !darkAlert) {
    return true;
  }
  // Kiểm tra các cảm biến vật lý thực tế đã hạ về ngưỡng an toàn chưa (K15)
  if (emgBtnStillHeld) {
    rejectReason = "NUT_KHAN_CAP_CHUA_NHA";
    return false;
  }
  if (mq2Value >= cfgMq2Threshold) {
    rejectReason = "MQ2_VAN_VUOT_NGUONG";
    return false;
  }
  if (tempC >= cfgTempFireC) {
    rejectReason = "NHIET_DO_VAN_CAO";
    return false;
  }
  if (waterLevelCm >= cfgFloodOffCm) {
    rejectReason = "MUC_NUOC_CHUA_RUT_DUOI_10CM";
    return false;
  }
  if (impactG > cfgImpactGThreshold || tiltDeg > cfgTiltDegThreshold) {
    rejectReason = "TRU_BARIE_CON_NGHIENG_RUNG";
    return false;
  }

  // An toàn -> Hủy toàn bộ chốt báo động & khôi phục
  fireAlert = false;
  gasAlert = false;
  floodLevel = 0;
  impactAlert = false;
  darkAlert = (luxValue < cfgLuxThreshold);
  isEmergency = false;
  emergencyCause = "";

  testFireLatched = false;
  testGasLatched = false;
  testFloodLatched = false;
  testImpactLatched = false;
  testDarkLatched = false;
  drainHysteresisOn = false;

  relayFire = false;
  relayFan = manualFanOn;
  relayDrain = manualDrainOn;
  relayLight = darkAlert || manualLightOn;
  updateRelaysHardware();

  noTone(PIN_BUZZER);
  digitalWrite(PIN_BUZZER, LOW);

  publishEvent("EMERGENCY_RESOLVED", "AN_TOAN_KHOI_PHUC");
  updateIdleLcd();
  publishStatus();
  return true;
}

// =========================================================================
// XỬ LÝ NÚT RFID VÀO (D0) & CABIN RA (D1)
// =========================================================================

void handleRfidInPress() {
  if (fireAlert || impactAlert || floodLevel == 2) {
    showLcd("TU CHOI VAO!", floodLevel == 2 ? "NGAP HAM CAP 2" : "DANG KHAN CAP");
    tone(PIN_BUZZER, 400, 200);
    return;
  }
  if (gateIn.isOpen) return;

  String reqId = "disp-" + String(millis());
  showLcd("RF-IN LAN VAO:", "XIN CAP THE...");
  tone(PIN_BUZZER, 1200, 80);

  if (!mqttClient.connected()) {
    showLcd("LOI BROKER!", "MAT KET NOI");
    return;
  }

  StaticJsonDocument<256> doc;
  doc["event"] = "DISPENSE_REQUEST";
  doc["command"] = "DISPENSE_CARD";
  doc["direction"] = "ENTRY";
  doc["request_id"] = reqId;
  doc["timestamp"] = millis();
  char buf[256];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_REQUESTS, buf);
}

void handleRfidOutPress() {
  if (fireAlert || impactAlert) return;
  if (gateOut.isOpen) return;

  if (currentExitUid.length() == 0 || currentExitTurnId.length() == 0) {
    showLcd("CHUA SAN SANG!", "CHUA CO XE RA");
    tone(PIN_BUZZER, 400, 200);
    return;
  }
  if (exitUidAssignedTime > 0 && (millis() - exitUidAssignedTime > EXIT_UID_TIMEOUT)) {
    currentExitUid = "";
    currentExitTurnId = "";
    exitUidAssignedTime = 0;
    showLcd("THE HET HAN!", "CAN GAN LAI XE");
    tone(PIN_BUZZER, 400, 200);
    return;
  }

  String reqId = "exit-" + String(millis());
  showLcd("QUET THE RA:", currentExitUid);
  tone(PIN_BUZZER, 1800, 100);

  if (!mqttClient.connected()) return;

  StaticJsonDocument<256> doc;
  doc["command"] = "SCAN_NFC";
  doc["event"] = "CARD_SWIPE_EXIT";
  doc["card_id"] = currentExitUid;
  doc["turn_id"] = currentExitTurnId;
  doc["direction"] = "EXIT";
  doc["request_id"] = reqId;
  doc["timestamp"] = millis();
  char buf[256];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_REQUESTS, buf);
}

// =========================================================================
// NHẬN LỆNH TỪ NODE-RED / FLOWFUSE DASHBOARD (CONTROL OUTPUT + INTERLOCK)
// =========================================================================

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String message = "";
  message.reserve(length + 1);
  for (unsigned int i = 0; i < length; i++) message += (char)payload[i];

  StaticJsonDocument<768> doc;
  if (deserializeJson(doc, message)) {
    Serial.println(F("[MQTT] Invalid JSON"));
    return;
  }

  const char* cmd = doc["command"];
  if (!cmd) return;
  const String command(cmd);

  bool accepted = false;
  String ackReason = "OK";

  // 1) Duyệt xe vào (Barie Vào)
  if (command == "APPROVE_ENTRY") {
    const char* card = doc["card_id"] | "";
    const char* slot = doc["slot_id"] | "";
    int idx = -1;
    for (int i = 0; i < 4; ++i) if (String(slot) == SLOT_IDS[i]) idx = i;

    if (fireAlert || impactAlert) {
      ackReason = "EMERGENCY_LOCK";
    } else if (floodLevel == 2) {
      ackReason = "FLOOD_L2_ENTRY_BLOCKED";
    } else if (gateIn.isOpen) {
      ackReason = "GATE_IN_BUSY";
    } else if (card[0] && idx >= 0 && !slotLocked[idx]) {
      accepted = true;
      gateIn.commandId = String(doc["gate_command_id"] | doc["request_id"] | doc["commandId"] | "");
      gateIn.turnId = "";
      openGate(gateIn, "NODE_RED_ENTRY");
      showLcd("CAP THE: " + String(card).substring(0, 7), "VAO O: " + String(slot));
    } else {
      ackReason = "INVALID_SLOT_OR_LOCKED";
    }
  }
  // 2) Duyệt xe ra (Barie Ra)
  else if (command == "APPROVE_EXIT") {
    const char* card = doc["card_id"] | "";
    if (impactAlert) {
      ackReason = "IMPACT_LOCK";
    } else if (gateOut.isOpen && !fireAlert && floodLevel != 2) {
      ackReason = "GATE_OUT_BUSY";
    } else if (card[0]) {
      accepted = true;
      gateOut.commandId = String(doc["gate_command_id"] | doc["request_id"] | doc["commandId"] | "");
      gateOut.turnId = String(doc["turn_id"] | "");
      long fee = (long)(doc["fee"] | 0);
      openGate(gateOut, "NODE_RED_EXIT");
      showLcd("PHI: " + String(fee) + " VND", "MO BARIE RA");
    } else {
      ackReason = "INVALID_CARD";
    }
  }
  else if (command == "REJECT_ENTRY") {
    const char* reason = doc["reason"] | "BAI HET CHO";
    showLcd("TU CHOI VAO:", String(reason));
    tone(PIN_BUZZER, 400, 300);
    accepted = true;
  }
  else if (command == "REJECT_EXIT") {
    const char* reason = doc["reason"] | "SAI BIEN/THE";
    showLcd("TU CHOI RA:", String(reason));
    tone(PIN_BUZZER, 400, 300);
    accepted = true;
  }
  // 3) Gán / Xóa UID Cabin Làn Ra
  else if (command == "SET_EXIT_UID") {
    const char* card = doc["card_id"] | "";
    const char* turn = doc["turn_id"] | "";
    uint64_t assignedTs = doc["timestamp"].as<uint64_t>();
    if (assignedTs == 0) assignedTs = doc["assigned_at"].as<uint64_t>();

    if (assignedTs == 0) {
      ackReason = "MISSING_TIMESTAMP";
    } else if (!card[0] || !turn[0]) {
      ackReason = "INVALID_PAYLOAD";
    } else if (currentExitUid.length() > 0 && currentExitUid != String(card) &&
               (exitUidAssignedTime > 0 && millis() - exitUidAssignedTime <= EXIT_UID_TIMEOUT)) {
      ackReason = "CABIN_OCCUPIED";
    } else if (lastTurnAssignedTimestamp > 0 && assignedTs <= lastTurnAssignedTimestamp) {
      ackReason = "STALE_ASSIGNMENT";
    } else {
      currentExitUid = String(card);
      currentExitTurnId = String(turn);
      exitUidAssignedTime = millis();
      lastTurnAssignedTimestamp = assignedTs;
      accepted = true;
      if (!isEmergency) showLcd("THE XE RA:", currentExitUid);
    }
  }
  else if (command == "CLEAR_EXIT_UID") {
    const char* turn = doc["turn_id"] | "";
    if (!turn[0] || String(turn) == currentExitTurnId) {
      currentExitUid = "";
      currentExitTurnId = "";
      exitUidAssignedTime = 0;
      accepted = true;
    } else {
      ackReason = "STALE_TURN_ID";
    }
  }
  // 4) Cảm biến ảo 3D (VEHICLE_CLEARED / VEHICLE_PARKED / SLOT_CLEARED)
  else if (command == "VEHICLE_CLEARED") {
    const String dir = String(doc["direction"] | "ENTRY");
    GateChannel& g = (dir == "EXIT") ? gateOut : gateIn;
    const char* cmdReqId = doc["gate_command_id"] | doc["request_id"] | "";
    const char* turnId = doc["turn_id"] | "";
    bool idMatch = (g.commandId.length() > 0 && String(cmdReqId) == g.commandId);
    if (g.turnId.length() > 0 && turnId[0] != '\0' && String(turnId) != g.turnId) idMatch = false;

    if (g.isOpen && idMatch && closeGate(g, true)) {
      accepted = true;
    } else {
      ackReason = "CLEARED_REJECTED_OR_OBSTACLE";
    }
  }
  else if (command == "VEHICLE_PARKED" || command == "SLOT_CLEARED") {
    const String slot = String(doc["slot_id"] | "");
    for (int i = 0; i < 4; ++i) {
      if (slot == SLOT_IDS[i]) {
        virtualSlotOccupied[i] = (command == "VEHICLE_PARKED");
        updateSlotRgbLeds();
        accepted = true;
      }
    }
  }
  // 5) PANEL CONTROL OUTPUT TỪ XA (Bảng 3 main.pdf — Interlock + COMMAND_ACK)
  else if (command == "MANUAL_GATE") {
    const String lane   = String(doc["lane"] | doc["direction"] | "ENTRY");
    const String action = String(doc["action"] | "OPEN");

    auto applyLane = [&](GateChannel& g) -> bool {
      if (action == "OPEN") {
        if (impactAlert) { ackReason = "INTERLOCK_IMPACT_ACTIVE"; return false; }
        if (!g.isExit && floodLevel == 2 && !fireAlert) { ackReason = "INTERLOCK_FLOOD_L2_ENTRY_BLOCKED"; return false; }
        openGate(g, "DASHBOARD_MANUAL_OPEN", true);
        return true;
      } else {
        if (fireAlert) { ackReason = "INTERLOCK_FIRE_OPEN_REQUIRED"; return false; }
        if (impactAlert) { ackReason = "INTERLOCK_IMPACT_ACTIVE"; return false; }
        if (g.isExit && floodLevel == 2) { ackReason = "INTERLOCK_FLOOD_L2_EXIT_OPEN"; return false; }
        bool obs = g.isExit ? isGateOutObstacle() : isGateInObstacle();
        if (obs) { ackReason = "INTERLOCK_OBSTACLE_UNDER_BARRIER"; return false; }
        closeGate(g, false);
        return true;
      }
    };

    if (lane == "BOTH") {
      bool ok1 = applyLane(gateIn);
      bool ok2 = applyLane(gateOut);
      accepted = ok1 && ok2;
    } else if (lane == "EXIT") {
      accepted = applyLane(gateOut);
    } else {
      accepted = applyLane(gateIn);
    }
  }
  else if (command == "SET_FAN") {
    bool reqOn = doc["on"] | false;
    bool mq2High = (mq2Value >= cfgMq2Threshold) || testGasLatched;
    if (!reqOn && mq2High) {
      accepted = false;
      ackReason = "INTERLOCK_GAS_ABOVE_THRESHOLD";
    } else {
      manualFanOn = reqOn;
      relayFan = manualFanOn || gasAlert;
      updateRelaysHardware();
      accepted = true;
    }
  }
  else if (command == "SET_DRAIN_PUMP") {
    bool reqOn = doc["on"] | false;
    if (!reqOn && (waterLevelCm >= cfgFloodL1Cm || testFloodLatched)) {
      accepted = false;
      ackReason = "INTERLOCK_FLOOD_ACTIVE";
    } else {
      manualDrainOn = reqOn;
      if (!reqOn) drainHysteresisOn = false;
      relayDrain = manualDrainOn || drainHysteresisOn;
      updateRelaysHardware();
      accepted = true;
    }
  }
  else if (command == "SET_EMG_LIGHT") {
    bool reqOn = doc["on"] | false;
    if (!reqOn && (isEmergency || darkAlert)) {
      accepted = false;
      ackReason = "INTERLOCK_EMERGENCY_OR_DARK";
    } else {
      manualLightOn = reqOn;
      relayLight = manualLightOn || isEmergency || darkAlert;
      updateRelaysHardware();
      accepted = true;
    }
  }
  else if (command == "LOCK_SLOT" || command == "UNLOCK_SLOT") {
    const String slot = String(doc["slot_id"] | "");
    bool lock = (command == "LOCK_SLOT") || (doc["locked"] | false);
    for (int i = 0; i < 4; ++i) {
      if (slot == SLOT_IDS[i]) {
        slotLocked[i] = lock;
        updateSlotRgbLeds();
        accepted = true;
        ackReason = lock ? "SLOT_LOCKED_MAINTENANCE" : "SLOT_UNLOCKED";
      }
    }
    if (!accepted) ackReason = "INVALID_SLOT_ID";
  }
  else if (command == "TEST_FIRE") {
    testFireLatched = true;
    evaluateEmergencyAndRelays(false);
    accepted = true;
  }
  else if (command == "TEST_GAS") {
    testGasLatched = true;
    evaluateEmergencyAndRelays(false);
    accepted = true;
  }
  else if (command == "TEST_FLOOD") {
    testFloodLatched = true;
    evaluateEmergencyAndRelays(false);
    accepted = true;
  }
  else if (command == "TEST_IMPACT") {
    testImpactLatched = true;
    evaluateEmergencyAndRelays(false);
    accepted = true;
  }
  else if (command == "TEST_DARK") {
    testDarkLatched = !testDarkLatched;
    evaluateEmergencyAndRelays(false);
    accepted = true;
  }
  else if (command == "TEST_BUZZER") {
    bool mute = doc["mute"] | false;
    buzzerMuted = mute;
    if (mute) noTone(PIN_BUZZER);
    else tone(PIN_BUZZER, 1600, 180);
    accepted = true;
  }
  else if (command == "LCD_MESSAGE") {
    showLcd(String(doc["line1"] | "SMART PARKING"), String(doc["line2"] | ""));
    accepted = true;
  }
  else if (command == "UPDATE_CONFIG") {
    if (doc.containsKey("mq2_threshold")) cfgMq2Threshold = doc["mq2_threshold"];
    if (doc.containsKey("temp_fire_c"))   cfgTempFireC    = doc["temp_fire_c"];
    if (doc.containsKey("flood_l1_cm"))   cfgFloodL1Cm    = doc["flood_l1_cm"];
    if (doc.containsKey("flood_l2_cm"))   cfgFloodL2Cm    = doc["flood_l2_cm"];
    if (doc.containsKey("lux_threshold")) cfgLuxThreshold = doc["lux_threshold"];
    accepted = true;
    ackReason = "CONFIG_UPDATED";
  }
  else if (command == "RESET_EMERGENCY") {
    uint8_t btns = read165Buttons();
    bool emgDown = ((btns & (1 << 2)) == 0);
    accepted = tryResetEmergency(ackReason, emgDown);
  }

  // Luôn phản hồi COMMAND_ACK cho mọi lệnh có request_id (F12 & K14)
  const char* requestId = doc["request_id"] | "";
  if (requestId[0]) {
    StaticJsonDocument<384> ack;
    ack["event"] = "COMMAND_ACK";
    ack["request_id"] = requestId;
    ack["command"] = cmd;
    ack["accepted"] = accepted;
    ack["reason"] = ackReason;
    if (command == "SET_EXIT_UID") {
      ack["card_id"] = accepted ? currentExitUid : (doc["card_id"] | "");
      ack["turn_id"] = accepted ? currentExitTurnId : (doc["turn_id"] | "");
    } else if (command == "CLEAR_EXIT_UID") {
      ack["turn_id"] = doc["turn_id"] | "";
    }
    char ackBuf[384];
    serializeJson(ack, ackBuf);
    mqttClient.publish(TOPIC_EVENTS, ackBuf);
  }

  publishStatus();
}

// =========================================================================
// ĐỌC CẢM BIẾN & FSM BARIE KHÔNG CHẶN
// =========================================================================

void processUltrasonicSensors() {
  unsigned long now = millis();
  if (now - lastUsTriggerMs >= 120) {
    lastUsTriggerMs = now;
    // Cập nhật các kết quả đo từ chu kỳ trước
    for (int i = 0; i < US_COUNT; ++i) {
      if (usUpdated[i]) {
        usUpdated[i] = false;
        float cm = (float)usDurationUs[i] / 58.0f;
        usDistanceCm[i] = constrain(cm, 2.0f, 400.0f);
      }
    }
    // Phát xung TRIG đồng bộ cho chu kỳ mới
    triggerAllUltrasonics();
  }

  // Bộ lọc chống nhiễu 0.3s cho 4 cảm biến siêu âm ô đỗ (US-A1..US-B2 - K05)
  bool slotChanged = false;
  for (int i = 0; i < 4; ++i) {
    bool rawOcc = (usDistanceCm[US_A1 + i] < cfgSlotOccDistCm);
    if (rawOcc != hwSlotRaw[i]) {
      hwSlotRaw[i] = rawOcc;
      hwSlotSince[i] = now;
    } else if (rawOcc != hwSlotOccupied[i] && (now - hwSlotSince[i] >= SLOT_FILTER_MS)) {
      hwSlotOccupied[i] = rawOcc;
      slotChanged = true;
      Serial.printf("[US-%s] d=%.1f cm -> %s\n", SLOT_IDS[i], usDistanceCm[US_A1 + i], rawOcc ? "CO XE" : "TRONG");
    }
  }
  if (slotChanged) updateSlotRgbLeds();

  // Tính mực nước hố ga US-W: h = max(0, H0 - d)
  waterLevelCm = constrain(cfgFloodH0Cm - usDistanceCm[US_W], 0.0f, cfgFloodH0Cm);
}

void processEnvironmentSensors() {
  unsigned long now = millis();
  if (now - lastEnvReadMs < 350) return;
  lastEnvReadMs = now;

  // 1) MQ-2 Gas Sensor (ADC 0-4095)
  mq2Value = analogRead(PIN_MQ2_AO);

  // 2) LDR Photoresistor -> Lux (chuẩn wokwi-photoresistor-sensor)
  int ldrRaw = analogRead(PIN_LDR_AO);
  float v = (ldrRaw / 4095.0f) * 3.3f;
  float r = 10000.0f * v / max(0.001f, 3.3f - v);
  luxValue = powf((50000.0f * powf(10.0f, 0.7f)) / max(1.0f, r), 1.0f / 0.7f);
  if (isnan(luxValue) || luxValue > 10000.0f) luxValue = 10000.0f;

  // 3) DHT22 Nhiệt độ & Độ ẩm
  float t = dht.readTemperature();
  float h = dht.readHumidity();
  if (!isnan(t)) tempC = t;
  if (!isnan(h)) humidityPct = h;

  // 4) MPU6050 Gia tốc & Góc nghiêng
  if (mpuReady) {
    sensors_event_t a, g, temp;
    mpu.getEvent(&a, &g, &temp);
    float gx = a.acceleration.x / 9.80665f;
    float gy = a.acceleration.y / 9.80665f;
    float gz = a.acceleration.z / 9.80665f;
    impactG = sqrtf(gx * gx + gy * gy + gz * gz);
    float cosTilt = constrain(fabsf(gz) / max(impactG, 0.01f), 0.0f, 1.0f);
    tiltDeg = acosf(cosTilt) * 180.0f / PI;
  }
}

void updateGateFsm(GateChannel& g, bool firstObs, bool secondObs) {
  if (!g.isOpen || g.manualHoldOpen || isEmergency) {
    g.lastFirstObs = firstObs;
    g.lastSecondObs = secondObs;
    return;
  }

  // 1. Xe chạm siêu âm 1 trước
  if (g.passageState == GATE_OPEN_WAITING_CAR && !g.lastFirstObs && firstObs && !secondObs) {
    g.passageState = GATE_CAR_AT_FIRST;
  }
  // 2. Xe đi tới chạm siêu âm 2
  if (g.passageState == GATE_CAR_AT_FIRST && !g.lastSecondObs && secondObs) {
    g.passageState = GATE_CAR_AT_SECOND;
  }
  // 3. Xe lùi lại (rời 1 mà chưa chạm 2)
  if (g.passageState == GATE_CAR_AT_FIRST && g.lastFirstObs && !firstObs && !secondObs) {
    g.passageState = GATE_OPEN_WAITING_CAR;
  }
  // 4. Xe giải phóng hoàn toàn cả 2 siêu âm cổng
  if (g.passageState == GATE_CAR_AT_SECOND && g.lastSecondObs && !secondObs && !firstObs) {
    g.passageState = GATE_SAFE_TO_CLOSE;
    g.closeDelayTimer = millis();
    g.pendingClose = true;
  }

  if (g.pendingClose && !firstObs && !secondObs && (millis() - g.closeDelayTimer > 600)) {
    closeGate(g, true);
  } else if (!g.pendingClose && !firstObs && !secondObs && (millis() - g.openTime > GATE_MAX_TIMEOUT)) {
    closeGate(g, false);
  }

  g.lastFirstObs = firstObs;
  g.lastSecondObs = secondObs;
}

// =========================================================================
// KẾT NỐI WI-FI, MQTT & PHÁT TELEMETRY ĐỊNH KỲ (1.5s)
// =========================================================================

void setupWiFi() {
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 25) {
    delay(150);
    attempts++;
  }
}

void checkMQTTConnection() {
  if (mqttClient.connected()) return;
  unsigned long now = millis();
  if (now - lastReconnectMs > 3500) {
    lastReconnectMs = now;
    if (mqttClient.connect(MQTT_CLIENT_ID)) {
      mqttClient.subscribe(TOPIC_COMMANDS);
      publishStatus();
    }
  }
}

void publishStatus() {
  if (!mqttClient.connected()) return;
  computeFreeSlots();

  StaticJsonDocument<1024> doc;
  doc["device_id"]        = MQTT_CLIENT_ID;
  doc["free_slots"]       = freeSlots;
  doc["total_slots"]      = 4;
  doc["barrier_open"]     = (gateIn.isOpen || gateOut.isOpen);
  doc["barrier_in_open"]  = gateIn.isOpen;
  doc["barrier_out_open"] = gateOut.isOpen;

  // Trạng thái 4 kịch bản khẩn cấp & cảm biến
  doc["emergency"]        = isEmergency;
  doc["fire_alert"]       = fireAlert;
  doc["gas_alert"]        = gasAlert;
  doc["flood_level"]      = floodLevel;
  doc["impact_alert"]     = impactAlert;
  doc["dark_alert"]       = darkAlert;
  doc["sprinkler_active"] = relayFire;
  doc["emergency_cause"]  = emergencyCause;

  doc["mq2_value"]        = mq2Value;
  doc["temp_c"]           = roundf(tempC * 10.0f) / 10.0f;
  doc["humidity"]         = roundf(humidityPct * 10.0f) / 10.0f;
  doc["water_level_cm"]   = roundf(waterLevelCm * 10.0f) / 10.0f;
  doc["lux"]              = roundf(luxValue * 10.0f) / 10.0f;
  doc["impact_g"]         = roundf(impactG * 100.0f) / 100.0f;
  doc["tilt_deg"]         = roundf(tiltDeg * 10.0f) / 10.0f;

  JsonObject relays = doc.createNestedObject("relays");
  relays["fire_pump"]  = relayFire;
  relays["fan"]        = relayFan;
  relays["drain_pump"] = relayDrain;
  relays["emg_light"]  = relayLight;

  JsonObject slots = doc.createNestedObject("slots");
  JsonObject slotDist = doc.createNestedObject("slot_distances_cm");
  JsonObject locked = doc.createNestedObject("locked_slots");
  for (int i = 0; i < 4; ++i) {
    slots[SLOT_IDS[i]]    = slotLocked[i] ? "LOCKED" : (isSlotOccupied(i) ? "OCCUPIED" : "FREE");
    slotDist[SLOT_IDS[i]] = roundf(usDistanceCm[US_A1 + i]);
    locked[SLOT_IDS[i]]   = slotLocked[i];
  }

  char buf[1024];
  serializeJson(doc, buf);
  if (!mqttClient.publish(TOPIC_STATUS, buf)) {
    Serial.println(F("[MQTT] Telemetry publish failed"));
  }
}

// =========================================================================
// SETUP & LOOP KHÔNG CHẶN
// =========================================================================

void setup() {
  Serial.begin(115200);

  pinMode(PIN_BUZZER, OUTPUT);
  digitalWrite(PIN_BUZZER, LOW);

  pinMode(PIN_MQ2_AO, INPUT);
  pinMode(PIN_LDR_AO, INPUT);

  pinMode(PIN_595_DS, OUTPUT);
  pinMode(PIN_SR_CLK, OUTPUT);
  pinMode(PIN_595_LATCH, OUTPUT);
  write595(0);

  pinMode(PIN_165_PL, OUTPUT);
  digitalWrite(PIN_165_PL, HIGH);
  pinMode(PIN_165_Q7, INPUT);

  for (int i = 0; i < US_COUNT; ++i) {
    pinMode(US_ECHO_PINS[i], INPUT);
  }
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[0]), usIsr_0, CHANGE);
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[1]), usIsr_1, CHANGE);
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[2]), usIsr_2, CHANGE);
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[3]), usIsr_3, CHANGE);
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[4]), usIsr_4, CHANGE);
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[5]), usIsr_5, CHANGE);
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[6]), usIsr_6, CHANGE);
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[7]), usIsr_7, CHANGE);
  attachInterrupt(digitalPinToInterrupt(US_ECHO_PINS[8]), usIsr_8, CHANGE);

  servoIn.attach(PIN_SERVO_IN);
  servoOut.attach(PIN_SERVO_OUT);
  servoIn.write(0);
  servoOut.write(0);

  slotLeds.begin();
  slotLeds.setBrightness(180);
  updateSlotRgbLeds();

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  lcd.init();
  lcd.backlight();
  showLcd("HCMUS SMART PARK", "KHOI DONG V2...");

  dht.begin();
  mpuReady = mpu.begin(0x68, &Wire);
  if (mpuReady) {
    mpu.setAccelerometerRange(MPU6050_RANGE_8_G);
    mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);
  }

  setupWiFi();
  mqttClient.setServer(MQTT_BROKER, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setBufferSize(1280);
  mqttClient.setSocketTimeout(1);
  mqttClient.setKeepAlive(30);
}

void loop() {
  checkMQTTConnection();
  if (mqttClient.connected()) mqttClient.loop();

  // 1) Đọc 9 cảm biến siêu âm HC-SR04 (không chặn) + 4 cảm biến môi trường
  processUltrasonicSensors();
  processEnvironmentSensors();

  // 2) Đọc 4 nút nhấn qua 74HC165 có chống dội 50ms + chống giữ nút
  uint8_t btns = read165Buttons();
  bool emgHeld = ((btns & (1 << 2)) == 0);
  unsigned long now = millis();
  for (int i = 0; i < 4; ++i) {
    bool reading = ((btns & (1 << i)) != 0); // true = HIGH (nhả), false = LOW (nhấn)
    if (reading != btnLastRead[i]) btnDebounceTime[i] = now;
    if (now - btnDebounceTime[i] > DEBOUNCE_DELAY) {
      if (!reading && !btnPressed[i]) {
        btnPressed[i] = true;
        if (i == 0) handleRfidInPress();
        else if (i == 1) handleRfidOutPress();
        else if (i == 2) evaluateEmergencyAndRelays(true);
        else if (i == 3) {
          String why;
          if (!tryResetEmergency(why, emgHeld)) {
            showLcd("CHUA THE RESET!", why);
            tone(PIN_BUZZER, 350, 200);
          }
        }
      } else if (reading && btnPressed[i]) {
        btnPressed[i] = false;
      }
    }
    btnLastRead[i] = reading;
  }

  // 3) Đánh giá 4 kịch bản khẩn cấp tại chỗ (hoạt động ngay cả khi mất Wi-Fi/MQTT)
  evaluateEmergencyAndRelays(false);

  // 4) Còi hú chu kỳ khi ở Mức 1 Khẩn cấp
  if (isEmergency && !buzzerMuted) {
    if (now - lastBuzzerToggleMs > 250) {
      lastBuzzerToggleMs = now;
      buzzerToneHigh = !buzzerToneHigh;
      tone(PIN_BUZZER, buzzerToneHigh ? 2400 : 800, 200);
    }
  }

  // 5) FSM chống kẹp & xác nhận xe qua cổng riêng cho 2 làn vào / ra
  updateGateFsm(gateIn,  usDistanceCm[US_I1] < cfgGateOccDistCm, usDistanceCm[US_I2] < cfgGateOccDistCm);
  updateGateFsm(gateOut, usDistanceCm[US_O1] < cfgGateOccDistCm, usDistanceCm[US_O2] < cfgGateOccDistCm);

  // 6) Phát Telemetry nhịp tim mỗi 1.5s
  if (now - lastStatusPubMs > PUBLISH_INTERVAL) {
    lastStatusPubMs = now;
    updateIdleLcd();
    publishStatus();
  }

  delay(15);
}
