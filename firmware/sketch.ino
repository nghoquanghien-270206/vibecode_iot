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
#include <SPI.h>
#include <MFRC522.h>
#include <math.h>

// =========================================================================
// ĐỒ ÁN MÔ PHỎNG HỆ THỐNG IoT QUẢN LÝ HẦM ĐỖ XE (SMART PARKING V3)
// KHOA CÔNG NGHỆ THÔNG TIN - ĐH KHOA HỌC TỰ NHIÊN ĐHQG-HCM (PHY00007)
// Đồng bộ đầy đủ Báo cáo cập nhật sau vấn đáp giữa kỳ (main.pdf):
// - 2 Đầu đọc thẻ thật MFRC522 SPI riêng cho Làn Vào (RF-IN) & Làn Ra (RF-OUT)
// - 9 Siêu âm HC-SR04 (3 pha TRIG trên 74HC595 Q4/Q5/Q6 -> 3 kênh ECHO qua cổng OR)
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

// 2. Bản đồ chân GPIO chuẩn (khớp 100% firmware/diagram.json V3)
const int PIN_I2C_SDA     = 21; // LCD1602 (0x27) + MPU6050 (0x68)
const int PIN_I2C_SCL     = 22;
const int PIN_SPI_SCK     = 18; // Bus SPI chung cho 2 đầu đọc MFRC522
const int PIN_SPI_MISO    = 19;
const int PIN_SPI_MOSI    = 23;
const int PIN_RFID_IN_SS  = 5;  // SDA/CS đầu đọc RF-IN (Làn Vào)
const int PIN_RFID_OUT_SS = 17; // SDA/CS đầu đọc RF-OUT (Làn Ra)
const int PIN_RFID_RST    = 12; // Chân RST chung qua breadboard chia bus (đánh thức 2 MFRC522)

const int PIN_SERVO_IN    = 25; // Barie Làn Vào (PWM 50Hz)
const int PIN_SERVO_OUT   = 26; // Barie Làn Ra (PWM 50Hz)
const int PIN_BUZZER      = 27; // Còi hú PWM tone()
const int PIN_NEOPIXEL    = 14; // 4 LED RGB cho 4 ô A1..B2

const int PIN_MQ2_AO      = 32; // Cảm biến khí/khói MQ-2 (ADC1)
const int PIN_LDR_AO      = 34; // Quang trở LDR (ADC1, input-only)
const int PIN_DHT22       = 16; // Cảm biến nhiệt độ & độ ẩm DHT22

// Shift Register 74HC595 (Q0..Q3: R1..R4 Relay, Q4..Q6: 3 pha TRIG siêu âm)
const int PIN_595_DS      = 4;
const int PIN_SR_CLK      = 2;
const int PIN_595_LATCH   = 15;

// 2 Nút nhấn vật lý trực tiếp (INPUT_PULLUP, nhấn = LOW)
const int PIN_BTN_EMG     = 33; // Nút KHẨN CẤP
const int PIN_BTN_RESET   = 13; // Nút RESET AN TOÀN

// 9 cảm biến siêu âm HC-SR04 quét 3 pha TRIG (Q4/Q5/Q6) qua 3 kênh ECHO gom cổng OR
enum UltrasonicIdx {
  US_W = 0,  // Hố ga đo mực nước (Pha 0, Ch2)
  US_A1,     // Ô đỗ A1 (Pha 0, Ch0)
  US_A2,     // Ô đỗ A2 (Pha 1, Ch0)
  US_B1,     // Ô đỗ B1 (Pha 0, Ch1)
  US_B2,     // Ô đỗ B2 (Pha 1, Ch1)
  US_I1,     // Trước barie vào (Pha 1, Ch2)
  US_I2,     // Sau barie vào (Pha 2, Ch1)
  US_O1,     // Trước barie ra (Pha 2, Ch0)
  US_O2,     // Sau barie ra (Pha 2, Ch2)
  US_COUNT
};
const int ECHO_CH_PINS[3] = { 36, 39, 35 }; // Ch0: Trái/VP, Ch1: Phải/VN, Ch2: Cổng & Hố ga/GPIO35
const uint8_t US_PHASE_MAP[3][3] = {
  { US_A1, US_B1, US_W  }, // Pha 0 (Q4)
  { US_A2, US_B2, US_I1 }, // Pha 1 (Q5)
  { US_O1, US_I2, US_O2 }  // Pha 2 (Q6)
};

volatile uint32_t chStartUs[3]    = { 0, 0, 0 };
volatile uint32_t chDurationUs[3] = { 0, 0, 0 };
volatile bool     chUpdated[3]    = { false, false, false };
uint8_t           activeUsPhase   = 0;
float             usDistanceCm[US_COUNT] = { 100.0f, 340.0f, 340.0f, 340.0f, 340.0f, 300.0f, 300.0f, 300.0f, 300.0f };

#define DEFINE_CH_ISR(CH) void IRAM_ATTR usChIsr_##CH() { \
  if (digitalRead(ECHO_CH_PINS[CH]) == HIGH) { chStartUs[CH] = micros(); } \
  else { uint32_t d = micros() - chStartUs[CH]; if (d > 50 && d < 30000) { chDurationUs[CH] = d; chUpdated[CH] = true; } } \
}
DEFINE_CH_ISR(0)
DEFINE_CH_ISR(1)
DEFINE_CH_ISR(2)

// 3. Đối tượng ngoại vi
MFRC522 rfidIn(PIN_RFID_IN_SS, MFRC522::UNUSED_PIN);
MFRC522 rfidOut(PIN_RFID_OUT_SS, MFRC522::UNUSED_PIN);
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
int vehiclesInside = 0;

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
int   mq2Value       = 100;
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

// 9. Debounce & Hold Lockout cho 2 nút vật lý (0: KHẨN CẤP, 1: RESET) + Chống đọc lặp MFRC522
bool btnLastRead[2] = { true, true };
bool btnPressed[2]  = { false, false };
unsigned long btnDebounceTime[2] = { 0, 0 };
const unsigned long DEBOUNCE_DELAY = 50;

unsigned long lastRfidPollMs = 0;
unsigned long lastRfidInMs   = 0;
unsigned long lastRfidOutMs  = 0;
const unsigned long RFID_COOLDOWN_MS = 1500;

// 10. Non-blocking Timers
unsigned long lastUsTriggerMs    = 0;
unsigned long lastEnvReadMs      = 0;
unsigned long lastStatusPubMs    = 0;
unsigned long lastFastPubMs      = 0;
unsigned long lastReconnectMs    = 0;
unsigned long lastBuzzerToggleMs = 0;
bool buzzerToneHigh = false;
bool statusDirty = false;
String lcdLine1 = "HCMUS SMART PARK";
String lcdLine2 = "KHOI DONG V3...";
const unsigned long PUBLISH_INTERVAL = 1500;
const unsigned long FAST_PUB_MIN_MS  = 250;

// Lưu vết thay đổi cảm biến để đẩy telemetry tức thì khi người dùng tương tác trên Wokwi
int   lastPubMq2       = -1;
float lastPubTemp      = -99.0f;
float lastPubWater     = -99.0f;
float lastPubLux       = -99.0f;
float lastPubImpactG   = -99.0f;
float lastPubTiltDeg   = -99.0f;
bool  lastPubGateInObs = false;
bool  lastPubGateOutObs= false;
bool  testFloodLevel1  = false;

// Khai báo trước
void publishStatus();
void publishEvent(const char* eventName, const char* cause = "", const char* extraKey = nullptr, const char* extraVal = nullptr);

// =========================================================================
// GIAO TIẾP SHIFT REGISTER 74HC595 (4 RELAY + 3 PHA TRIG SIÊU ÂM Q4..Q6)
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
  // Giữ Q4..Q6 = 0 (TRIG idle LOW)
  write595(bits);
}

void triggerUltrasonicPhase(uint8_t phase) {
  uint8_t base = sr595State & 0x0F;
  uint8_t trigBit = (uint8_t)(1 << (4 + (phase % 3)));
  write595(base | trigBit); // Q4/Q5/Q6 HIGH
  delayMicroseconds(12);
  write595(base);           // LOW
}

// =========================================================================
// HIỂN THỊ 4 LED RGB NEOPIXEL & LCD1602
// =========================================================================

bool isSlotOccupied(int i) {
  return hwSlotOccupied[i] || virtualSlotOccupied[i];
}

int computeSensorOccupied() {
  int count = 0;
  for (int i = 0; i < 4; ++i) {
    if (!slotLocked[i] && isSlotOccupied(i)) count++;
  }
  return count;
}

int computeLockedSlots() {
  int count = 0;
  for (int i = 0; i < 4; ++i) {
    if (slotLocked[i]) count++;
  }
  return count;
}

int computeInTransit() {
  int diff = vehiclesInside - computeSensorOccupied();
  return (diff > 0) ? diff : 0;
}

int computeFreeSlots() {
  int usable = 4 - computeLockedSlots();
  int sensorOcc = computeSensorOccupied();
  int effectiveOcc = (vehiclesInside > sensorOcc) ? vehiclesInside : sensorOcc;
  int avail = usable - effectiveOcc;
  if (avail < 0) avail = 0;
  freeSlots = avail;
  return avail;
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
  String l1 = line1.substring(0, 16);
  String l2 = line2.substring(0, 16);
  if (l1 == lcdLine1 && l2 == lcdLine2) return;
  lcdLine1 = l1;
  lcdLine2 = l2;
  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print(l1);
  lcd.setCursor(0, 1);
  lcd.print(l2);
  statusDirty = true;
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
    int inTransit = computeInTransit();
    String l2 = (freeSlots == 0)
      ? "FULL [HET CHO!]"
      : (inTransit > 0
          ? ("TIM O:" + String(inTransit) + " T:" + String((int)tempC) + "C")
          : ("T:" + String((int)tempC) + "C W:" + String((int)waterLevelCm) + "cm"));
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
  doc["lane"] = g.isExit ? "OUT" : "IN";
  doc["reason"] = reason;
  doc["free_slots"] = computeFreeSlots();
  doc["timestamp"] = millis();
  char buf[256];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_EVENTS, buf);
  statusDirty = true;
}

bool closeGate(GateChannel& g, bool passageConfirmed = false, bool forceForFloodEntry = false, const char* closeReason = nullptr) {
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
    if (closeReason && closeReason[0]) doc["reason"] = closeReason;
    doc["direction"] = g.isExit ? "EXIT" : "ENTRY";
    doc["lane"] = g.isExit ? "OUT" : "IN";
    doc["timestamp"] = millis();
    char buf[320];
    serializeJson(doc, buf);
    mqttClient.publish(TOPIC_EVENTS, buf);

    if (passageConfirmed) {
      if (!g.isExit) {
        if (vehiclesInside < 4) vehiclesInside++;
      } else {
        if (vehiclesInside > 0) vehiclesInside--;
        currentExitUid = "";
        currentExitTurnId = "";
        exitUidAssignedTime = 0;
      }
      computeFreeSlots();
      if (!isEmergency && !gasAlert && floodLevel == 0) {
        updateIdleLcd();
      }
    }
    g.commandId = "";
    g.turnId = "";
    statusDirty = true;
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
    // Khí thải/gas cao nhưng nhiệt độ chưa đạt ngưỡng cháy (< 55°C) -> bật Quạt hút R2, KHÔNG phun nước!
    gasAlert = (mq2High && tempC < cfgTempFireC);
  }

  // 2) Kịch bản 1 — Ngập lụt 2 cấp (HC-SR04 US-W) + Hysteresis
  float effectiveWater = waterLevelCm;
  if (testFloodLatched) {
    effectiveWater = max(waterLevelCm, testFloodLevel1 ? (cfgFloodL1Cm + 5.0f) : (cfgFloodL2Cm + 5.0f));
  }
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
    servoIn.write(90);  gateIn.isOpen = true;  gateIn.openTime = millis();
    servoOut.write(90); gateOut.isOpen = true; gateOut.openTime = millis();
    publishEvent("EMERGENCY_ALERT", emergencyCause.c_str(), "scenario", "FIRE");
    updateIdleLcd();
    publishStatus();
  }

  if (gasAlert && !prevGas && !fireAlert) {
    publishEvent("GAS_WARNING", "KHI_THAI_CAO_BAT_QUAT_R2", "scenario", "GAS");
    updateIdleLcd();
    publishStatus();
  } else if (!gasAlert && prevGas && !fireAlert) {
    publishEvent("GAS_CLEARED", "KHI_THAI_AN_TOAN_TAT_QUAT_R2", "scenario", "GAS");
    updateIdleLcd();
    publishStatus();
  }

  if (floodLevel != prevFlood) {
    if (floodLevel == 1) {
      publishEvent("FLOOD_WARNING", "NGAP_NHE_CAP_1_BAT_BOM_R3", "scenario", "FLOOD_L1");
    } else if (floodLevel == 2) {
      // Ngập Cấp 2: Khóa barie vào (nếu không cháy & không vướng xe), Mở toang barie ra thoát hiểm!
      if (!fireAlert) closeGate(gateIn, false, true);
      servoOut.write(90); gateOut.isOpen = true; gateOut.openTime = millis();
      publishEvent("EMERGENCY_FLOOD", emergencyCause.c_str(), "scenario", "FLOOD_L2");
      publishEvent("EMERGENCY_ALERT", emergencyCause.c_str(), "scenario", "FLOOD_L2");
    } else if (floodLevel == 0 && prevFlood > 0) {
      publishEvent("FLOOD_CLEARED", "NUOC_RUT_DUOI_10CM_TAT_BOM_R3", "scenario", "FLOOD");
      if (prevFlood == 2 && !fireAlert && !impactAlert) {
        if (gateOut.isOpen && !gateOut.manualHoldOpen && !isGateOutObstacle()) {
          closeGate(gateOut, false, false, "EMERGENCY_RESET");
        }
        noTone(PIN_BUZZER);
        digitalWrite(PIN_BUZZER, LOW);
        publishEvent("EMERGENCY_RESOLVED", "NUOC_RUT_AN_TOAN_KHOI_PHUC");
      }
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
  } else if (!darkAlert && prevDark) {
    publishEvent("DARK_CLEARED", "ANH_SANG_PHUC_HOI", "scenario", "DARK");
    publishStatus();
  }
}

bool tryResetEmergency(String& rejectReason, bool emgBtnStillHeld) {
  bool hadAnyAlert = isEmergency || fireAlert || gasAlert || floodLevel > 0 || darkAlert ||
                     testFireLatched || testGasLatched || testFloodLatched || testImpactLatched || testDarkLatched;
  if (!hadAnyAlert) {
    rejectReason = "HE_THONG_DANG_AN_TOAN";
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
  bool wasFireOrFlood = fireAlert || (floodLevel == 2);
  fireAlert = false;
  gasAlert = false;
  floodLevel = 0;
  impactAlert = false;
  testFireLatched = false;
  testGasLatched = false;
  testFloodLatched = false;
  testFloodLevel1 = false;
  testImpactLatched = false;
  testDarkLatched = false;
  drainHysteresisOn = false;

  darkAlert = (luxValue < cfgLuxThreshold);
  isEmergency = false;
  emergencyCause = "";
  buzzerMuted = false;

  relayFire = false;
  relayFan = manualFanOn;
  relayDrain = manualDrainOn;
  relayLight = darkAlert || manualLightOn;
  updateRelaysHardware();

  noTone(PIN_BUZZER);
  digitalWrite(PIN_BUZZER, LOW);

  // Tự đóng lại hai barie về 0° nếu đang mở do báo động và không có vật cản siêu âm
  if (wasFireOrFlood) {
    if (gateIn.isOpen && !gateIn.manualHoldOpen && !isGateInObstacle()) {
      closeGate(gateIn, false, false, "EMERGENCY_RESET");
    }
    if (gateOut.isOpen && !gateOut.manualHoldOpen && !isGateOutObstacle()) {
      closeGate(gateOut, false, false, "EMERGENCY_RESET");
    }
  }

  publishEvent("EMERGENCY_RESOLVED", "AN_TOAN_KHOI_PHUC");
  updateIdleLcd();
  publishStatus();
  return true;
}

// =========================================================================
// ĐỌC 2 ĐẦU ĐỌC THẺ THẬT MFRC522 RIÊNG BIỆT: RF-IN (SS=5) & RF-OUT (SS=17)
// =========================================================================

String readRfidUidHex(MFRC522& reader) {
  if (!reader.PICC_IsNewCardPresent()) return "";
  if (!reader.PICC_ReadCardSerial()) return "";
  String uid = "";
  for (byte i = 0; i < reader.uid.size; i++) {
    if (reader.uid.uidByte[i] < 0x10) uid += "0";
    uid += String(reader.uid.uidByte[i], HEX);
  }
  uid.toUpperCase();
  reader.PICC_HaltA();
  reader.PCD_StopCrypto1();
  return uid;
}

String mapUidToCardId(const String& uidHex) {
  if (uidHex == "01020304") return "CARD_VIP_01"; // Blue Card (Wokwi)
  if (uidHex == "11223344") return "CARD_CAR_02"; // Green Card
  if (uidHex == "55667788") return "CARD_CAR_03"; // Yellow Card
  if (uidHex == "AABBCCDD") return "CARD_CAR_04"; // Red Card
  return "";
}

void handleRfidInScan(const String& uidHex) {
  if (fireAlert || impactAlert || floodLevel == 2) {
    showLcd("TU CHOI VAO!", floodLevel == 2 ? "NGAP HAM CAP 2" : "DANG KHAN CAP");
    tone(PIN_BUZZER, 400, 200);
    return;
  }
  if (gateIn.isOpen) {
    Serial.println(F("[RF-IN] Bo qua quet the: Barie Vao dang mo!"));
    return;
  }

  String mappedCard = mapUidToCardId(uidHex);
  String reqId = "disp-" + String(millis());
  showLcd("RF-IN:" + uidHex.substring(0, 8), "CHO BIEN SO...");
  tone(PIN_BUZZER, 1200, 80);
  Serial.printf("[RF-IN] Quet the UID=%s -> card=%s\n", uidHex.c_str(), mappedCard.length() > 0 ? mappedCard.c_str() : "AUTO");

  if (!mqttClient.connected()) {
    showLcd("LOI BROKER!", "MAT KET NOI");
    return;
  }

  StaticJsonDocument<320> doc;
  doc["event"] = "DISPENSE_REQUEST";
  doc["command"] = "DISPENSE_CARD";
  doc["direction"] = "ENTRY";
  doc["require_plate"] = true;
  doc["rfid_uid"] = uidHex;
  if (mappedCard.length() > 0) doc["card_id"] = mappedCard;
  doc["request_id"] = reqId;
  doc["timestamp"] = millis();
  char buf[320];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_REQUESTS, buf);
}

void handleRfidOutScan(const String& uidHex) {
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

  String scannedCard = mapUidToCardId(uidHex);
  if (scannedCard.length() > 0 && scannedCard != currentExitUid) {
    showLcd("SAI THE XE RA!", "CAN:" + currentExitUid.substring(0, 11));
    tone(PIN_BUZZER, 400, 250);
    Serial.printf("[RF-OUT] Tu choi: quet UID=%s (%s) khong khop xe ra %s\n",
                  uidHex.c_str(), scannedCard.c_str(), currentExitUid.c_str());
    return;
  }

  String reqId = "exit-" + String(millis());
  showLcd("RF-OUT:" + uidHex.substring(0, 8), currentExitUid);
  tone(PIN_BUZZER, 1800, 100);
  Serial.printf("[RF-OUT] Quet the ra UID=%s -> card=%s, turn=%s\n",
                uidHex.c_str(), currentExitUid.c_str(), currentExitTurnId.c_str());

  if (!mqttClient.connected()) return;

  StaticJsonDocument<320> doc;
  doc["command"] = "SCAN_NFC";
  doc["event"] = "CARD_SWIPE_EXIT";
  doc["card_id"] = currentExitUid;
  doc["rfid_uid"] = uidHex;
  doc["turn_id"] = currentExitTurnId;
  doc["direction"] = "EXIT";
  doc["request_id"] = reqId;
  doc["timestamp"] = millis();
  char buf[320];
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

  const char* evt = doc["event"] | "";
  if (evt[0] && String(evt) == "COMMAND_ACK") {
    return; // Phòng vệ vòng lặp phản hồi ACK
  }

  const char* cmd = doc["command"];
  if (!cmd) return;
  const String command(cmd);

  bool accepted = false;
  String ackReason = "OK";

  // 1) Duyệt xe vào (Barie Vào) - không gán cứng ô đỗ, kiểm tra theo tổng chỗ trống khả dụng
  if (command == "APPROVE_ENTRY") {
    const char* card = doc["card_id"] | "";

    if (fireAlert || impactAlert) {
      ackReason = "EMERGENCY_LOCK";
    } else if (floodLevel == 2) {
      ackReason = "FLOOD_L2_ENTRY_BLOCKED";
    } else if (gateIn.isOpen) {
      ackReason = "GATE_IN_BUSY";
    } else if (computeFreeSlots() <= 0) {
      ackReason = "PARKING_FULL";
    } else if (card[0]) {
      accepted = true;
      gateIn.commandId = String(doc["gate_command_id"] | doc["request_id"] | doc["commandId"] | "");
      gateIn.turnId = "";
      openGate(gateIn, "NODE_RED_ENTRY");
      const char* entryPlate = doc["entry_plate"] | "";
      if (entryPlate[0]) {
        showLcd(String(entryPlate), "MO BARIE VAO");
      } else {
        showLcd("THE: " + String(card).substring(0, 11), "MO BARIE VAO");
      }
    } else {
      ackReason = "INVALID_CARD";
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
    String lane = String(doc["lane"] | doc["direction"] | "ENTRY");
    lane.toUpperCase();
    String action = String(doc["action"] | "");
    action.toUpperCase();

    if (action != "OPEN" && action != "CLOSE") {
      accepted = false;
      ackReason = "INVALID_GATE_ACTION";
    } else {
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
          closeGate(g, false, false, "MANUAL_CLOSE");
          return true;
        }
      };

      if (lane == "BOTH") {
        bool ok1 = applyLane(gateIn);
        bool ok2 = applyLane(gateOut);
        accepted = ok1 && ok2;
      } else if (lane == "EXIT" || lane == "OUT") {
        accepted = applyLane(gateOut);
      } else {
        accepted = applyLane(gateIn);
      }
    }
  }
  else if (command == "SET_FAN") {
    bool reqOn = doc.containsKey("on") ? (bool)doc["on"] : (bool)(doc["state"] | false);
    bool mq2High = (mq2Value >= cfgMq2Threshold) || testGasLatched;
    if (!reqOn && mq2High) {
      accepted = false;
      ackReason = "INTERLOCK_GAS_ABOVE_THRESHOLD";
    } else {
      manualFanOn = reqOn;
      relayFan = manualFanOn || gasAlert;
      updateRelaysHardware();
      accepted = true;
      ackReason = reqOn ? "RELAY_2_FAN_ON" : "RELAY_2_FAN_OFF";
    }
  }
  else if (command == "SET_DRAIN_PUMP") {
    bool reqOn = doc.containsKey("on") ? (bool)doc["on"] : (bool)(doc["state"] | false);
    if (!reqOn && (waterLevelCm >= cfgFloodL1Cm || testFloodLatched)) {
      accepted = false;
      ackReason = "INTERLOCK_FLOOD_ACTIVE";
    } else {
      manualDrainOn = reqOn;
      if (!reqOn) drainHysteresisOn = false;
      relayDrain = manualDrainOn || drainHysteresisOn;
      updateRelaysHardware();
      accepted = true;
      ackReason = reqOn ? "RELAY_3_DRAIN_ON" : "RELAY_3_DRAIN_OFF";
    }
  }
  else if (command == "SET_EMG_LIGHT") {
    bool reqOn = doc.containsKey("on") ? (bool)doc["on"] : (bool)(doc["state"] | false);
    if (!reqOn && (isEmergency || darkAlert)) {
      accepted = false;
      ackReason = "INTERLOCK_EMERGENCY_OR_DARK";
    } else {
      manualLightOn = reqOn;
      relayLight = manualLightOn || isEmergency || darkAlert;
      updateRelaysHardware();
      accepted = true;
      ackReason = reqOn ? "RELAY_4_LIGHT_ON" : "RELAY_4_LIGHT_OFF";
    }
  }
  else if (command == "LOCK_SLOT" || command == "UNLOCK_SLOT") {
    const String slot = String(doc["slot_id"] | "");
    bool lock = (command == "LOCK_SLOT") ? (doc.containsKey("locked") ? (bool)doc["locked"] : true) : false;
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
    bool active = doc.containsKey("active") ? (bool)doc["active"] : true;
    if (active) {
      testFireLatched = true;
      evaluateEmergencyAndRelays(false);
      accepted = true;
      ackReason = "TEST_FIRE_TRIGGERED";
    } else {
      accepted = tryResetEmergency(ackReason, digitalRead(PIN_BTN_EMG) == LOW);
    }
  }
  else if (command == "TEST_GAS") {
    bool active = doc.containsKey("active") ? (bool)doc["active"] : true;
    testGasLatched = active;
    evaluateEmergencyAndRelays(false);
    accepted = true;
    ackReason = active ? "TEST_GAS_TRIGGERED" : "TEST_GAS_CLEARED";
  }
  else if (command == "TEST_FLOOD") {
    bool active = doc.containsKey("active") ? (bool)doc["active"] : true;
    int lvl = doc["level"] | 2;
    testFloodLatched = active;
    testFloodLevel1 = (lvl == 1);
    if (!active && waterLevelCm < cfgFloodOffCm) {
      floodLevel = 0;
      drainHysteresisOn = false;
    }
    evaluateEmergencyAndRelays(false);
    accepted = true;
    ackReason = active ? "TEST_FLOOD_TRIGGERED" : "TEST_FLOOD_CLEARED";
  }
  else if (command == "TEST_IMPACT") {
    bool active = doc.containsKey("active") ? (bool)doc["active"] : true;
    if (active) {
      testImpactLatched = true;
      evaluateEmergencyAndRelays(false);
      accepted = true;
      ackReason = "TEST_IMPACT_TRIGGERED";
    } else {
      accepted = tryResetEmergency(ackReason, digitalRead(PIN_BTN_EMG) == LOW);
    }
  }
  else if (command == "TEST_DARK") {
    testDarkLatched = doc.containsKey("dark") ? (bool)doc["dark"] : !testDarkLatched;
    evaluateEmergencyAndRelays(false);
    accepted = true;
    ackReason = testDarkLatched ? "TEST_DARK_ON" : "TEST_DARK_OFF";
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
  else if (command == "SYNC_CAPACITY") {
    int nextCount = doc["vehicles_inside"] | vehiclesInside;
    if (nextCount < 0) nextCount = 0;
    if (nextCount > 4) nextCount = 4;
    vehiclesInside = nextCount;
    computeFreeSlots();
    if (!gateIn.isOpen && !gateOut.isOpen && !isEmergency && !gasAlert && floodLevel == 0) {
      updateIdleLcd();
    }
    statusDirty = true;
    accepted = true;
    ackReason = "CAPACITY_SYNCED";
  }
  else if (command == "RESET_EMERGENCY") {
    bool emgDown = (digitalRead(PIN_BTN_EMG) == LOW);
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
  if (now - lastUsTriggerMs >= 45) {
    lastUsTriggerMs = now;
    // Thu thập kết quả ECHO của pha vừa phát từ 3 kênh OR (Ch0, Ch1, Ch2)
    for (int ch = 0; ch < 3; ++ch) {
      if (chUpdated[ch]) {
        chUpdated[ch] = false;
        uint8_t idx = US_PHASE_MAP[activeUsPhase][ch];
        float cm = (float)chDurationUs[ch] / 58.0f;
        usDistanceCm[idx] = constrain(cm, 2.0f, 400.0f);
      }
    }
    // Chuyển sang pha tiếp theo & phát xung TRIG trên Q4/Q5/Q6 của 74HC595
    activeUsPhase = (activeUsPhase + 1) % 3;
    for (int ch = 0; ch < 3; ++ch) chUpdated[ch] = false;
    triggerUltrasonicPhase(activeUsPhase);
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
      if (!rawOcc) virtualSlotOccupied[i] = false; // Cho phép kéo siêu âm Wokwi về trống để giải phóng ô
      slotChanged = true;
      Serial.printf("[US-%s] d=%.1f cm -> %s\n", SLOT_IDS[i], usDistanceCm[US_A1 + i], rawOcc ? "CO XE" : "TRONG");
    }
  }
  if (slotChanged) {
    updateSlotRgbLeds();
    statusDirty = true;
  }

  // Tính mực nước hố ga US-W: h = max(0, H0 - d)
  waterLevelCm = constrain(cfgFloodH0Cm - usDistanceCm[US_W], 0.0f, cfgFloodH0Cm);
  if (fabsf(waterLevelCm - lastPubWater) >= 3.0f) statusDirty = true;

  bool inObsNow = isGateInObstacle();
  bool outObsNow = isGateOutObstacle();
  if (inObsNow != lastPubGateInObs || outObsNow != lastPubGateOutObs) {
    statusDirty = true;
  }
}

void processEnvironmentSensors() {
  unsigned long now = millis();
  if (now - lastEnvReadMs < 300) return;
  lastEnvReadMs = now;

  // 1) MQ-2 Gas Sensor (wokwi-gas-sensor, VCC=3.3V, ESP32 ADC 12-bit 0..4095):
  //    Mạch chia áp nội Wokwi: AOUT/VCC = 1 / (1 + 1.5 * ppm^-0.41)
  //    (0.1 ppm -> raw ~843, 100 ppm -> ~3337, 400 ppm -> ~3622, 500 ppm -> ~3665, 100000 ppm -> ~4041)
  int mq2Raw12 = analogRead(PIN_MQ2_AO);
  if (mq2Raw12 <= 10) {
    mq2Value = 0;
  } else if (mq2Raw12 >= 4085) {
    mq2Value = 99999;
  } else {
    float ratio = (1.5f * (float)mq2Raw12) / (4095.0f - (float)mq2Raw12);
    float ppm = powf(ratio, 1.0f / 0.41f);
    mq2Value = (int)constrain(roundf(ppm), 0.0f, 99999.0f);
  }
  if (abs(mq2Value - lastPubMq2) >= 25) {
    Serial.printf("[MQ2] raw=%d -> %d ppm (nguong=%d)\n", mq2Raw12, mq2Value, cfgMq2Threshold);
  }

  // 2) LDR Photoresistor -> Lux (chuẩn wokwi-photoresistor-sensor)
  int ldrRaw = analogRead(PIN_LDR_AO);
  float v = (ldrRaw / 4095.0f) * 3.3f;
  float r = 10000.0f * v / max(0.001f, 3.3f - v);
  luxValue = powf((50000.0f * powf(10.0f, 0.7f)) / max(1.0f, r), 1.0f / 0.7f);
  if (isnan(luxValue) || luxValue > 10000.0f) luxValue = 10000.0f;

  // 3) DHT22 Nhiệt độ & Độ ẩm (chỉ đọc mỗi 2s và sau cửa sổ đo ECHO 28ms để tránh InterruptLock cắt xung siêu âm)
  static unsigned long lastDhtReadMs = 0;
  if ((now - lastDhtReadMs >= 2000) && (now - lastUsTriggerMs >= 28)) {
    lastDhtReadMs = now;
    float t = dht.readTemperature();
    float h = dht.readHumidity();
    if (!isnan(t)) tempC = t;
    if (!isnan(h)) humidityPct = h;
  }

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

  // Đánh dấu cần phát telemetry ngay khi cảm biến biến đổi rõ rệt trên Wokwi
  if (abs(mq2Value - lastPubMq2) >= 20 ||
      fabsf(tempC - lastPubTemp) >= 1.0f ||
      fabsf(luxValue - lastPubLux) >= 15.0f ||
      fabsf(impactG - lastPubImpactG) >= 0.25f ||
      fabsf(tiltDeg - lastPubTiltDeg) >= 3.0f) {
    statusDirty = true;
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

  StaticJsonDocument<1536> doc;
  doc["device_id"]        = MQTT_CLIENT_ID;
  doc["free_slots"]       = freeSlots;
  doc["total_slots"]      = 4;
  doc["vehicles_inside"]  = vehiclesInside;
  doc["sensor_occupied"]  = computeSensorOccupied();
  doc["in_transit"]       = computeInTransit();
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
  doc["lcd_line1"]        = lcdLine1;
  doc["lcd_line2"]        = lcdLine2;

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

  // 4 cảm biến siêu âm cổng HC-SR04 (US-I1/I2, US-O1/O2)
  bool inObs = isGateInObstacle();
  bool outObs = isGateOutObstacle();
  JsonObject gateSensors = doc.createNestedObject("gate_sensors");
  gateSensors["us_i1"]        = roundf(usDistanceCm[US_I1]);
  gateSensors["us_i2"]        = roundf(usDistanceCm[US_I2]);
  gateSensors["us_o1"]        = roundf(usDistanceCm[US_O1]);
  gateSensors["us_o2"]        = roundf(usDistanceCm[US_O2]);
  gateSensors["in_obstacle"]  = inObs;
  gateSensors["out_obstacle"] = outObs;

  char buf[1536];
  serializeJson(doc, buf);
  if (mqttClient.publish(TOPIC_STATUS, buf)) {
    lastFastPubMs     = millis();
    statusDirty       = false;
    lastPubMq2        = mq2Value;
    lastPubTemp       = tempC;
    lastPubWater      = waterLevelCm;
    lastPubLux        = luxValue;
    lastPubImpactG    = impactG;
    lastPubTiltDeg    = tiltDeg;
    lastPubGateInObs  = inObs;
    lastPubGateOutObs = outObs;
  } else {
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
  analogReadResolution(12);
  analogSetPinAttenuation(PIN_MQ2_AO, ADC_11db);
  analogSetPinAttenuation(PIN_LDR_AO, ADC_11db);

  pinMode(PIN_595_DS, OUTPUT);
  pinMode(PIN_SR_CLK, OUTPUT);
  pinMode(PIN_595_LATCH, OUTPUT);
  write595(0);

  pinMode(PIN_BTN_EMG, INPUT_PULLUP);
  pinMode(PIN_BTN_RESET, INPUT_PULLUP);

  for (int ch = 0; ch < 3; ++ch) {
    pinMode(ECHO_CH_PINS[ch], INPUT);
  }
  attachInterrupt(digitalPinToInterrupt(ECHO_CH_PINS[0]), usChIsr_0, CHANGE);
  attachInterrupt(digitalPinToInterrupt(ECHO_CH_PINS[1]), usChIsr_1, CHANGE);
  attachInterrupt(digitalPinToInterrupt(ECHO_CH_PINS[2]), usChIsr_2, CHANGE);

  // Kéo cả 2 chân SS của MFRC522 lên HIGH và phát xung Reset cứng qua GPIO 12 trước khi khởi tạo SPI
  pinMode(PIN_RFID_IN_SS, OUTPUT);
  pinMode(PIN_RFID_OUT_SS, OUTPUT);
  digitalWrite(PIN_RFID_IN_SS, HIGH);
  digitalWrite(PIN_RFID_OUT_SS, HIGH);
  pinMode(PIN_RFID_RST, OUTPUT);
  digitalWrite(PIN_RFID_RST, LOW);
  delay(20);
  digitalWrite(PIN_RFID_RST, HIGH);
  delay(50);
  SPI.begin(PIN_SPI_SCK, PIN_SPI_MISO, PIN_SPI_MOSI);
  rfidIn.PCD_Init();
  rfidIn.PCD_AntennaOn();
  delay(20);
  rfidOut.PCD_Init();
  rfidOut.PCD_AntennaOn();
  Serial.printf("[RFID] RF-IN ver=0x%02X, RF-OUT ver=0x%02X\n",
                rfidIn.PCD_ReadRegister(MFRC522::VersionReg),
                rfidOut.PCD_ReadRegister(MFRC522::VersionReg));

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
  showLcd("HCMUS SMART PARK", "KHOI DONG V3...");

  dht.begin();
  mpuReady = mpu.begin(0x68, &Wire);
  if (mpuReady) {
    mpu.setAccelerometerRange(MPU6050_RANGE_8_G);
    mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);
  }

  setupWiFi();
  mqttClient.setServer(MQTT_BROKER, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setBufferSize(2048);
  mqttClient.setSocketTimeout(1);
  mqttClient.setKeepAlive(30);
}

void loop() {
  checkMQTTConnection();
  if (mqttClient.connected()) mqttClient.loop();

  // 1) Đọc 9 cảm biến siêu âm HC-SR04 (3 pha TRIG qua 3 kênh OR) + 4 cảm biến môi trường
  processUltrasonicSensors();
  processEnvironmentSensors();

  unsigned long now = millis();

  // 2) Quét 2 đầu đọc thẻ RFID thật MFRC522 riêng Làn Vào (RF-IN) & Làn Ra (RF-OUT)
  if (now - lastRfidPollMs >= 50) {
    lastRfidPollMs = now;
    if (now - lastRfidInMs >= RFID_COOLDOWN_MS) {
      String uidIn = readRfidUidHex(rfidIn);
      if (uidIn.length() > 0) {
        lastRfidInMs = now;
        handleRfidInScan(uidIn);
      }
    }
    if (now - lastRfidOutMs >= RFID_COOLDOWN_MS) {
      String uidOut = readRfidUidHex(rfidOut);
      if (uidOut.length() > 0) {
        lastRfidOutMs = now;
        handleRfidOutScan(uidOut);
      }
    }
  }

  // 3) Đọc 2 nút vật lý KHẨN CẤP (GPIO33) & RESET (GPIO13) có chống dội 50ms + chống giữ nút
  const int btnPins[2] = { PIN_BTN_EMG, PIN_BTN_RESET };
  bool emgHeld = (digitalRead(PIN_BTN_EMG) == LOW);
  for (int i = 0; i < 2; ++i) {
    bool reading = (digitalRead(btnPins[i]) != LOW); // true = HIGH (nhả), false = LOW (nhấn)
    if (reading != btnLastRead[i]) btnDebounceTime[i] = now;
    if (now - btnDebounceTime[i] > DEBOUNCE_DELAY) {
      if (!reading && !btnPressed[i]) {
        btnPressed[i] = true;
        if (i == 0) evaluateEmergencyAndRelays(true);
        else {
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

  // 6) Phát Telemetry tức thì khi cảm biến thay đổi (debounce 250ms) hoặc nhịp tim mỗi 1.5s
  if (now - lastStatusPubMs > PUBLISH_INTERVAL) {
    lastStatusPubMs = now;
    updateIdleLcd();
    publishStatus();
  } else if (statusDirty && (now - lastFastPubMs >= FAST_PUB_MIN_MS)) {
    publishStatus();
  }

  delay(15);
}
