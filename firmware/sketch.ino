#include <WiFi.h>
#include <PubSubClient.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <ESP32Servo.h>
#include <ArduinoJson.h>

// =========================================================================
// ĐỒ ÁN MÔ PHỎNG HỆ THỐNG IoT BÃI ĐỖ XE THÔNG MINH (SMART CITY PARKING)
// KHOA CÔNG NGHỆ THÔNG TIN - TRƯỜNG ĐH KHOA HỌC TỰ NHIÊN ĐHQG-HCM
// Môn học: Vật lý cho Công nghệ thông tin (PHY00007)
// =========================================================================

// 1. Cấu hình Mạng Wi-Fi & MQTT Broker
const char* WIFI_SSID = "Wokwi-GUEST";
const char* WIFI_PASSWORD = "";

const char* MQTT_BROKER = "broker.emqx.io";
const int MQTT_PORT = 1883;
const char* MQTT_CLIENT_ID = "HCMUS_ESP32_SmartParking_Node";

const char* TOPIC_STATUS   = "hcmus/iot/smartparking/status";
const char* TOPIC_EVENTS   = "hcmus/iot/smartparking/events";
const char* TOPIC_COMMANDS = "hcmus/iot/smartparking/commands";

// 2. Định nghĩa Chân GPIO Cảm biến & Cơ cấu chấp hành
const int PIN_SLOT_A1 = 14;      // Cảm biến / Nút bấm ô A1
const int PIN_SLOT_A2 = 27;      // Cảm biến / Nút bấm ô A2
const int PIN_SLOT_B1 = 26;      // Cảm biến / Nút bấm ô B1
const int PIN_SLOT_B2 = 25;      // Cảm biến / Nút bấm ô B2

const int PIN_GATE_S1 = 13;      // Cảm biến quang S1: Trước cổng Barie (Phát hiện xe tới)
const int PIN_GATE_S2 = 12;      // Cảm biến quang S2: Sau cổng Barie (Xác nhận xe đã qua)
const int PIN_NFC_BUTTON = 15;   // Nút quẹt thẻ NFC/RFID vật lý
const int PIN_BTN_EMERGENCY = 33;// Nút báo cháy khẩn cấp vật lý
const int PIN_MQ2 = 32;          // Cảm biến khói/gas MQ-2 (ADC analog)

const int PIN_SERVO = 18;        // Động cơ Servo điều khiển thanh chắn Barie
const int PIN_BUZZER = 19;       // Còi báo động Buzzer
const int PIN_LED_GREEN = 4;     // Đèn LED xanh: Cho phép xe vào
const int PIN_LED_RED = 2;       // Đèn LED đỏ: Cảnh báo / Hết chỗ

// 3. Khởi tạo Thiết bị Ngoại vi
LiquidCrystal_I2C lcd(0x27, 16, 2);
Servo barrierServo;
WiFiClient espClient;
PubSubClient mqttClient(espClient);

// 4. Biến Quản lý Trạng thái Hệ thống
bool slotA1 = false;
bool slotA2 = false;
bool slotB1 = false;
bool slotB2 = false;
int freeSlots = 4;

bool isBarrierOpen = false;
bool isEmergency = false;
String emergencyCause = "";
int mq2Value = 0;
const int MQ2_THRESHOLD = 500;

// State Machine Quản lý Xe qua Cổng (S1 -> S2 -> Safe Close)
enum GatePassageState {
  GATE_IDLE,
  GATE_OPEN_WAITING_CAR,
  GATE_CAR_AT_S1,
  GATE_CAR_AT_S2,
  GATE_SAFE_TO_CLOSE
};
GatePassageState passageState = GATE_IDLE;

unsigned long gateOpenTime = 0;
const unsigned long GATE_MAX_TIMEOUT = 12000; // Timeout an toàn 12s nếu xe không qua
unsigned long closeDelayTimer = 0;
bool pendingClose = false;
bool passageExit = false;
String passageCommandId;

const char* SLOT_IDS[] = { "A1", "A2", "B1", "B2" };
bool* SLOT_VALUES[] = { &slotA1, &slotA2, &slotB1, &slotB2 };
const int PIN_RESET = 23;
const int PIN_SPRINKLER = 16;
bool lastReset = HIGH;
void publishStatus();

// Quản lý thời gian không chặn (Non-blocking Timers)
unsigned long lastStatusPublish = 0;
const unsigned long PUBLISH_INTERVAL = 1500;
unsigned long lastReconnectAttempt = 0;
unsigned long lastBuzzerToggle = 0;
bool buzzerState = false;

// Biến lưu trạng thái trước đó để phát hiện sườn xuống (Edge Trigger & Debounce)
bool lastA1 = HIGH, lastA2 = HIGH, lastB1 = HIGH, lastB2 = HIGH;
bool lastNfc = HIGH, lastEmg = HIGH, lastS1 = HIGH, lastS2 = HIGH;

// ==========================================
// CƠ CHẾ ĐIỀU KHIỂN CƠ KHÍ & CẢNH BÁO
// ==========================================

void openBarrier(const char* reason) {
  barrierServo.write(90);
  isBarrierOpen = true;
  digitalWrite(PIN_LED_GREEN, HIGH);
  gateOpenTime = millis();
  passageState = GATE_OPEN_WAITING_CAR;
  pendingClose = false;

  StaticJsonDocument<256> doc;
  doc["event"] = "BARRIER_OPENED";
  doc["reason"] = reason;
  doc["free_slots"] = freeSlots;
  doc["timestamp"] = millis();
  char buf[256];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_EVENTS, buf);

  Serial.printf("[GATE] Mở thanh chắn 90° (%s)\n", reason);
}

void closeBarrier(bool passageConfirmed = false) {
  if (!isEmergency) {
    barrierServo.write(0);
    isBarrierOpen = false;
    digitalWrite(PIN_LED_GREEN, LOW);
    passageState = GATE_IDLE;
    pendingClose = false;

    StaticJsonDocument<200> doc;
    doc["event"] = "BARRIER_CLOSED";
    doc["passage_confirmed"] = passageConfirmed;
    doc["gate_command_id"] = passageCommandId;
    doc["timestamp"] = millis();
    char buf[200];
    serializeJson(doc, buf);
    mqttClient.publish(TOPIC_EVENTS, buf);

    Serial.println("[GATE] Đóng thanh chắn 0° an toàn");
  }
}

// Báo động khẩn cấp CÓ CHỐT (Latching Emergency)
void triggerEmergency(const char* cause) {
  isEmergency = true;
  digitalWrite(PIN_SPRINKLER, HIGH);
  emergencyCause = String(cause);
  
  // Cưỡng chế mở thanh chắn 90° ngay lập tức
  barrierServo.write(90);
  isBarrierOpen = true;
  digitalWrite(PIN_LED_GREEN, HIGH);
  digitalWrite(PIN_LED_RED, HIGH);

  StaticJsonDocument<256> doc;
  doc["event"] = "EMERGENCY_ALERT";
  doc["cause"] = cause;
  doc["mq2_val"] = mq2Value;
  doc["timestamp"] = millis();
  char buf[256];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_EVENTS, buf);

  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("! CANH BAO CHAY !");
  lcd.setCursor(0, 1);
  lcd.print("MO CONG THOAT");
  Serial.printf("[ALARM] KÍCH HOẠT BÁO CHÁY: %s (MQ-2: %d ADC)\n", cause, mq2Value);
}

// Hủy trạng thái khẩn cấp (Chỉ hủy khi nguồn nguy hiểm đã an toàn)
bool resetEmergency() {
  if (!isEmergency) return true;

  // Kiểm tra điều kiện an toàn: Nếu nồng độ khói gas MQ-2 vẫn >= 500 thì KHÔNG ĐƯỢC RESET!
  if (mq2Value >= MQ2_THRESHOLD || digitalRead(PIN_BTN_EMERGENCY) == LOW) {
    Serial.printf("[ALARM TỪ CHỐI] Không thể hủy báo động vì MQ-2 vẫn cao (%d ADC)!\n", mq2Value);
    return false;
  }

  isEmergency = false;
  digitalWrite(PIN_SPRINKLER, LOW);
  emergencyCause = "";
  digitalWrite(PIN_LED_RED, LOW);
  digitalWrite(PIN_BUZZER, LOW);
  
  // Keep gate open after reset until passage is confirmed.
  noTone(PIN_BUZZER);

  StaticJsonDocument<200> doc;
  doc["event"] = "EMERGENCY_RESOLVED";
  doc["timestamp"] = millis();
  char buf[200];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_EVENTS, buf);

  Serial.println("[ALARM] Đã xác nhận an toàn. Hủy trạng thái khẩn cấp!");
  return true;
}

// ==========================================
// XỬ LÝ QUẸT THẺ NFC VÀO / RA & TÍNH TIỀN
// ==========================================

void publishCardTap(const char* card) {
  StaticJsonDocument<160> doc;
  doc["event"] = "CARD_TAP";
  doc["card_id"] = card;
  char buf[160];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_EVENTS, buf);
}

// ==========================================
// NHẬN LỆNH ĐIỀU KHIỂN QUA MQTT
// ==========================================

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String message = "";
  for (unsigned int i = 0; i < length; i++) message += (char)payload[i];

  StaticJsonDocument<768> doc;
  if (deserializeJson(doc, message)) { Serial.println("[MQTT] Invalid command JSON"); return; }

  const char* cmd = doc["command"];
  if (!cmd) return;

  const String command(cmd);
  bool accepted = false;
  if ((command == "APPROVE_ENTRY" || command == "APPROVE_EXIT") && !isEmergency && !isBarrierOpen) {
    const char* card = doc["card_id"] | "";
    const char* slot = doc["slot_id"] | "";
    int index = -1;
    for (int i = 0; i < 4; ++i) if (String(slot) == SLOT_IDS[i]) index = i;
    if (card[0] && index >= 0) {
      accepted = true;
      const bool entry = command == "APPROVE_ENTRY";
      passageExit = !entry;
      passageCommandId = String(doc["request_id"] | "");
      openBarrier(entry ? "NODE_RED_ENTRY" : "NODE_RED_EXIT");
      lcd.clear();
      lcd.print(entry ? "VAO O: " : "PHI: ");
      if (entry) lcd.print(slot); else lcd.print(doc["fee"] | 0);
    }
  } else if (command == "VEHICLE_CLEARED") {
    if (isBarrierOpen && !isEmergency && digitalRead(PIN_GATE_S1) == HIGH && digitalRead(PIN_GATE_S2) == HIGH) {
      closeBarrier(true);
      accepted = true;
    }
  } else if (command == "VEHICLE_PARKED" || command == "SLOT_CLEARED") {
    const String slot = String(doc["slot_id"] | "");
    for (int i = 0; i < 4; ++i) {
      if (slot != SLOT_IDS[i]) continue;
      *SLOT_VALUES[i] = command == "VEHICLE_PARKED";
      accepted = true;
    }
  } else if (command == "RESET_EMERGENCY") {
    accepted = resetEmergency();
  } else if (command == "TEST_FIRE" || command == "TEST_GAS") {
    if (!isEmergency) triggerEmergency(command == "TEST_FIRE" ? "TEST_FIRE_COMMAND" : "TEST_GAS_COMMAND");
    accepted = true;
  }
  const char* requestId = doc["request_id"] | "";
  if (requestId[0]) {
    StaticJsonDocument<384> ack;
    ack["event"] = "COMMAND_ACK";
    ack["request_id"] = requestId;
    ack["command"] = cmd;
    ack["accepted"] = accepted;
    char ackBuffer[384];
    serializeJson(ack, ackBuffer);
    mqttClient.publish(TOPIC_EVENTS, ackBuffer);
  }
  publishStatus();
}

// Kết nối Wi-Fi
void setupWiFi() {
  Serial.print("[WIFI] Đang kết nối Wokwi-GUEST...");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 25) {
    delay(150);
    attempts++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf(" OK! IP: %s\n", WiFi.localIP().toString().c_str());
  } else {
    Serial.println(" Chế độ chờ kết nối lại...");
  }
}

// Kết nối lại MQTT KHÔNG CHẶN (Non-blocking Reconnect)
void checkMQTTConnection() {
  if (mqttClient.connected()) return;

  unsigned long now = millis();
  if (now - lastReconnectAttempt > 3500) {
    lastReconnectAttempt = now;
    Serial.print("[MQTT] Đang thử kết nối Broker EMQX...");
    if (mqttClient.connect(MQTT_CLIENT_ID)) {
      Serial.println(" Thành công!");
      mqttClient.subscribe(TOPIC_COMMANDS);
      publishStatus();
    } else {
      Serial.println(" Thất bại. Sẽ thử lại sau.");
    }
  }
}

void updateLCD() {
  if (isEmergency) return;

  lcd.setCursor(0, 0);
  lcd.print("BAI: ");
  lcd.print(freeSlots);
  lcd.print("/4 TRONG   ");

  lcd.setCursor(0, 1);
  if (freeSlots == 0) {
    lcd.print("FULL [HET CHO!] ");
  } else {
    lcd.print("SAN SANG DON XE ");
  }
}

// ==========================================
// KHỞI ĐỘNG HỆ THỐNG (SETUP)
// ==========================================
void setup() {
  Serial.begin(115200);

  pinMode(PIN_SLOT_A1, INPUT_PULLUP);
  pinMode(PIN_SLOT_A2, INPUT_PULLUP);
  pinMode(PIN_SLOT_B1, INPUT_PULLUP);
  pinMode(PIN_SLOT_B2, INPUT_PULLUP);

  pinMode(PIN_GATE_S1, INPUT_PULLUP);
  pinMode(PIN_GATE_S2, INPUT_PULLUP);
  pinMode(PIN_NFC_BUTTON, INPUT_PULLUP);
  pinMode(PIN_BTN_EMERGENCY, INPUT_PULLUP);
  pinMode(PIN_MQ2, INPUT);
  pinMode(PIN_RESET, INPUT_PULLUP);

  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_SPRINKLER, OUTPUT);
  digitalWrite(PIN_SPRINKLER, LOW);
  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  digitalWrite(PIN_BUZZER, LOW);
  digitalWrite(PIN_LED_GREEN, LOW);
  digitalWrite(PIN_LED_RED, LOW);

  barrierServo.attach(PIN_SERVO);
  barrierServo.write(0);

  Wire.begin();
  lcd.init();
  lcd.backlight();
  lcd.setCursor(0, 0);
  lcd.print("KHOA CNTT-HCMUS");
  lcd.setCursor(0, 1);
  lcd.print("SMART CITY 3D");

  setupWiFi();
  mqttClient.setServer(MQTT_BROKER, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setBufferSize(1024);
  mqttClient.setSocketTimeout(1);
  mqttClient.setKeepAlive(30);

}

// ==========================================
// VÒNG LẶP CHÍNH (LOOP KHÔNG CHẶN)
// ==========================================
void loop() {
  // 1. Duy trì kết nối MQTT không chặn
  checkMQTTConnection();
  if (mqttClient.connected()) {
    mqttClient.loop();
  }

  // 2. Đọc và Toggle 4 ô đỗ xe khi bấm nút trên Wokwi
  bool curA1 = digitalRead(PIN_SLOT_A1);
  if (lastA1 == HIGH && curA1 == LOW) { slotA1 = !slotA1; Serial.printf("[SENSOR] Ô A1: %s\n", slotA1 ? "CÓ XE" : "TRỐNG"); }
  lastA1 = curA1;

  bool curA2 = digitalRead(PIN_SLOT_A2);
  if (lastA2 == HIGH && curA2 == LOW) { slotA2 = !slotA2; Serial.printf("[SENSOR] Ô A2: %s\n", slotA2 ? "CÓ XE" : "TRỐNG"); }
  lastA2 = curA2;

  bool curB1 = digitalRead(PIN_SLOT_B1);
  if (lastB1 == HIGH && curB1 == LOW) { slotB1 = !slotB1; Serial.printf("[SENSOR] Ô B1: %s\n", slotB1 ? "CÓ XE" : "TRỐNG"); }
  lastB1 = curB1;

  bool curB2 = digitalRead(PIN_SLOT_B2);
  if (lastB2 == HIGH && curB2 == LOW) { slotB2 = !slotB2; Serial.printf("[SENSOR] Ô B2: %s\n", slotB2 ? "CÓ XE" : "TRỐNG"); }
  lastB2 = curB2;

  freeSlots = 4 - slotA1 - slotA2 - slotB1 - slotB2;

  // 3. Đọc Cảm biến MQ-2 và Nút nhấn khẩn cấp (Emergency Latching)
  mq2Value = analogRead(PIN_MQ2);
  bool curEmg = digitalRead(PIN_BTN_EMERGENCY);
  if (lastEmg == HIGH && curEmg == LOW) {
    if (!isEmergency) {
      triggerEmergency("NUT_NHAN_KHAN_CAP");
    }
  }
  lastEmg = curEmg;
  bool curReset = digitalRead(PIN_RESET);
  if (lastReset == HIGH && curReset == LOW) resetEmergency();
  lastReset = curReset;

  // Tự động kích hoạt khi MQ-2 vượt ngưỡng 500 ADC
  if (mq2Value > MQ2_THRESHOLD && !isEmergency) {
    triggerEmergency("RO_RI_KHOI_GAS_MQ2");
  }

  // Tiếng còi hú chu kỳ khi đang khẩn cấp
  if (isEmergency) {
    if (millis() - lastBuzzerToggle > 250) {
      lastBuzzerToggle = millis();
      buzzerState = !buzzerState;
      tone(PIN_BUZZER, buzzerState ? 1400 : 900);
    }
  }

  // 4. Đọc Nút Quẹt Thẻ NFC Vật Lý (Chân 15)
  bool curNfc = digitalRead(PIN_NFC_BUTTON);
  if (lastNfc == HIGH && curNfc == LOW) {
    publishCardTap("NFC_HARDWARE_TAG");
  }
  lastNfc = curNfc;

  // 5. CƠ CHẾ S1 / S2 XÁC NHẬN XE QUA CỔNG AN TOÀN
  bool curS1 = digitalRead(PIN_GATE_S1);
  bool curS2 = digitalRead(PIN_GATE_S2);

  if (isBarrierOpen && !isEmergency) {
    const bool first = passageExit ? curS2 : curS1;
    const bool second = passageExit ? curS1 : curS2;
    const bool lastFirst = passageExit ? lastS2 : lastS1;
    const bool lastSecond = passageExit ? lastS1 : lastS2;
    if (passageState == GATE_OPEN_WAITING_CAR && lastFirst && !first && second) {
      passageState = GATE_CAR_AT_S1;
    }
    if (passageState == GATE_CAR_AT_S1 && lastSecond && !second) {
      passageState = GATE_CAR_AT_S2;
    }
    if (passageState == GATE_CAR_AT_S2 && !lastSecond && second && first) {
      passageState = GATE_SAFE_TO_CLOSE;
      closeDelayTimer = millis();
      pendingClose = true;
    }
    if (pendingClose && curS1 == HIGH && curS2 == HIGH && millis() - closeDelayTimer > 600) {
      closeBarrier(true);
    } else if (!pendingClose && curS1 == HIGH && curS2 == HIGH && millis() - gateOpenTime > GATE_MAX_TIMEOUT) {
      closeBarrier();
    }
  }

  lastS1 = curS1;
  lastS2 = curS2;

  // Đèn đỏ bật khi hết chỗ và không trong báo cháy
  if (!isEmergency) {
    digitalWrite(PIN_LED_RED, (freeSlots == 0) ? HIGH : LOW);
  }

  // 6. Phát Gói Tin Telemetry Lên MQTT Định Kỳ
  if (millis() - lastStatusPublish > PUBLISH_INTERVAL) {
    lastStatusPublish = millis();
    updateLCD();

    publishStatus();
  }

  delay(15);
}

void publishStatus() {
  freeSlots = 4 - slotA1 - slotA2 - slotB1 - slotB2;
    StaticJsonDocument<768> doc;
    doc["device_id"] = MQTT_CLIENT_ID;
    doc["free_slots"] = freeSlots;
    doc["total_slots"] = 4;
    doc["barrier_open"] = isBarrierOpen;
    doc["emergency"] = isEmergency;
    doc["sprinkler_active"] = isEmergency;
    doc["emergency_cause"] = emergencyCause;
    doc["mq2_value"] = mq2Value;

    JsonObject slots = doc.createNestedObject("slots");
    slots["A1"] = slotA1 ? "OCCUPIED" : "FREE";
    slots["A2"] = slotA2 ? "OCCUPIED" : "FREE";
    slots["B1"] = slotB1 ? "OCCUPIED" : "FREE";
    slots["B2"] = slotB2 ? "OCCUPIED" : "FREE";

    char buf[768];
    serializeJson(doc, buf);
    if (!mqttClient.publish(TOPIC_STATUS, buf)) Serial.println("[MQTT] Telemetry publish failed");
}
