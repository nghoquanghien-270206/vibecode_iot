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

// Bộ nhớ theo dõi thẻ trong bãi để tính phí
struct ActiveCard {
  String cardId;
  unsigned long entryTimeMs;
  bool active;
  int slotIndex;
};
ActiveCard activeCards[4];
const char* SLOT_IDS[] = { "A1", "A2", "B1", "B2" };
bool* SLOT_VALUES[] = { &slotA1, &slotA2, &slotB1, &slotB2 };
const int PIN_RESET = 23;
bool lastReset = HIGH;
String requestedDirection;
void publishStatus();
void recountSlots() {
  int used = 0;
  for (int i = 0; i < 4; ++i) {
    bool reserved = *SLOT_VALUES[i];
    for (int j = 0; j < 4; ++j) if (activeCards[j].active && activeCards[j].slotIndex == i) reserved = true;
    if (reserved) ++used;
  }
  freeSlots = 4 - used;
}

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

void closeBarrier() {
  if (!isEmergency) {
    barrierServo.write(0);
    isBarrierOpen = false;
    digitalWrite(PIN_LED_GREEN, LOW);
    passageState = GATE_IDLE;
    pendingClose = false;

    StaticJsonDocument<200> doc;
    doc["event"] = "BARRIER_CLOSED";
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
  Serial.printf("[ALARM] KÍCH HOẠT BÁO CHÁY: %s (MQ-2: %d PPM)\n", cause, mq2Value);
}

// Hủy trạng thái khẩn cấp (Chỉ hủy khi nguồn nguy hiểm đã an toàn)
bool resetEmergency() {
  if (!isEmergency) return true;

  // Kiểm tra điều kiện an toàn: Nếu nồng độ khói gas MQ-2 vẫn >= 500 thì KHÔNG ĐƯỢC RESET!
  if (mq2Value >= MQ2_THRESHOLD || digitalRead(PIN_BTN_EMERGENCY) == LOW) {
    Serial.printf("[ALARM TỪ CHỐI] Không thể hủy báo động vì MQ-2 vẫn cao (%d PPM)!\n", mq2Value);
    return false;
  }

  isEmergency = false;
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

void processNFCCard(String cardId) {
  if (isEmergency) return;
  recountSlots();
  Serial.printf("[NFC] Thẩm định mã thẻ: %s\n", cardId.c_str());

  int cardIdx = -1;
  for (int i = 0; i < 4; i++) {
    if (activeCards[i].active && activeCards[i].cardId == cardId) {
      cardIdx = i;
      break;
    }
  }

  if (requestedDirection == "ENTRY" && cardIdx != -1) return;
  if (requestedDirection == "EXIT" && cardIdx == -1) return;
  if (cardIdx != -1) {
    // === XE XUẤT BÃI (CHECK-OUT) ===
    unsigned long durationMs = millis() - activeCards[cardIdx].entryTimeMs;
    unsigned long durationMin = durationMs / 60000;
    
    // Công thức tính tiền theo định mức:
    // t <= 5 phút: 0 VNĐ
    // t > 5 phút: 5.000 * ceil((t - 5) / 60)
    long fee = 0;
    if (durationMin > 5) {
      long billableHours = (durationMin - 5 + 59) / 60;
      fee = billableHours * 5000;
    }

    activeCards[cardIdx].active = false;

    // Tiếng bíp ngắn xác nhận
    digitalWrite(PIN_BUZZER, HIGH);

    digitalWrite(PIN_BUZZER, LOW);

    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("XE RA: "); lcd.print(cardId.substring(0, 8));
    lcd.setCursor(0, 1);
    lcd.print("PHI: "); lcd.print(fee); lcd.print(" VND");

    openBarrier("NFC_EXIT_APPROVED");

    StaticJsonDocument<300> doc;
    doc["event"] = "NFC_EXIT_APPROVED";
    doc["card_id"] = cardId;
    doc["duration_min"] = durationMin;
    doc["fee"] = fee;
    doc["timestamp"] = millis();
    char buf[300];
    serializeJson(doc, buf);
    mqttClient.publish(TOPIC_EVENTS, buf);

  } else {
    // === XE VÀO BÃI (CHECK-IN) ===
    if (freeSlots <= 0) {
      // HẾT CHỖ -> BÁO LỖI, KHÔNG MỞ CỔNG!
      Serial.println("[NFC TỪ CHỐI] Bãi xe đã kín chỗ!");
      
      // 2 tiếng bíp cảnh báo từ chối
      tone(PIN_BUZZER, 800, 160);
      

      digitalWrite(PIN_LED_RED, HIGH);

      lcd.clear();
      lcd.setCursor(0, 0);
      lcd.print("BAI DA HET CHO!");
      lcd.setCursor(0, 1);
      lcd.print("KHONG THE VAO");

      StaticJsonDocument<256> doc;
      doc["event"] = "NFC_REJECTED_FULL";
      doc["card_id"] = cardId;
      doc["reason"] = "PARKING_FULL";
      doc["timestamp"] = millis();
      char buf[256];
      serializeJson(doc, buf);
      mqttClient.publish(TOPIC_EVENTS, buf);
      return;
    }

    int assignedSlot = -1;
    for (int i = 0; i < 4; ++i) {
      bool used = *SLOT_VALUES[i];
      for (int j = 0; j < 4; ++j) if (activeCards[j].active && activeCards[j].slotIndex == i) used = true;
      if (!used) { assignedSlot = i; break; }
    }
    if (assignedSlot < 0) return;
    // CÒN CHỖ -> CHO VÀO
    for (int i = 0; i < 4; i++) {
      if (!activeCards[i].active) {
        activeCards[i].cardId = cardId;
        activeCards[i].entryTimeMs = millis();
        activeCards[i].active = true;
        activeCards[i].slotIndex = assignedSlot;
        break;
      }
    }

    tone(PIN_BUZZER, 1200, 120);

    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("THE: "); lcd.print(cardId.substring(0, 10));
    lcd.setCursor(0, 1);
    lcd.print("XIN MOI VAO BAI");

    openBarrier("NFC_ENTRY_APPROVED");

    StaticJsonDocument<256> doc;
    doc["event"] = "NFC_ENTRY_APPROVED";
    doc["slot_id"] = SLOT_IDS[assignedSlot];
    doc["card_id"] = cardId;
    doc["free_slots"] = freeSlots;
    doc["timestamp"] = millis();
    char buf[256];
    serializeJson(doc, buf);
    mqttClient.publish(TOPIC_EVENTS, buf);
  }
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

  if (String(cmd) == "SCAN_NFC") {
    const char* card = doc["card_id"];
    requestedDirection = String(doc["direction"] | "");
    processNFCCard(card ? String(card) : "CARD_VIP_01");
    requestedDirection = "";
  } else if (String(cmd) == "VEHICLE_CLEARED") {
    if (!isEmergency && digitalRead(PIN_GATE_S1) == HIGH && digitalRead(PIN_GATE_S2) == HIGH) closeBarrier();
  } else if (String(cmd) == "VEHICLE_PARKED" || String(cmd) == "SLOT_CLEARED") {
    const String card = String(doc["card_id"] | "");
    const String slot = String(doc["slot_id"] | "");
    for (int i = 0; i < 4; ++i) {
      if (activeCards[i].active && activeCards[i].cardId == card && slot == SLOT_IDS[activeCards[i].slotIndex])
        *SLOT_VALUES[activeCards[i].slotIndex] = String(cmd) == "VEHICLE_PARKED";
    }
  } else if (String(cmd) == "RESET_EMERGENCY") {
    resetEmergency();
  } else if (String(cmd) == "TEST_FIRE") {
    triggerEmergency("TEST_FIRE_COMMAND");
  } else if (String(cmd) == "TEST_GAS") {
    triggerEmergency("TEST_GAS_COMMAND");
  }
  const char* requestId = doc["request_id"] | "";
  if (requestId[0]) {
    StaticJsonDocument<384> ack;
    ack["event"] = "COMMAND_ACK";
    ack["request_id"] = requestId;
    ack["command"] = cmd;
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

  for (int i = 0; i < 4; i++) activeCards[i].active = false;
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

  int occupiedCount = (slotA1 ? 1 : 0) + (slotA2 ? 1 : 0) + (slotB1 ? 1 : 0) + (slotB2 ? 1 : 0);
  recountSlots();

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

  // Tự động kích hoạt khi MQ-2 vượt ngưỡng 500 PPM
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
    processNFCCard("NFC_HARDWARE_TAG");
  }
  lastNfc = curNfc;

  // 5. CƠ CHẾ S1 / S2 XÁC NHẬN XE QUA CỔNG AN TOÀN
  bool curS1 = digitalRead(PIN_GATE_S1);
  bool curS2 = digitalRead(PIN_GATE_S2);

  if (isBarrierOpen && !isEmergency) {
    // Nếu xe chạm S1 (trước cổng)
    if (lastS1 == HIGH && curS1 == LOW) {
      passageState = GATE_CAR_AT_S1;
      Serial.println("[GATE SENSOR] Xe tiếp cận cảm biến S1 (trước cổng)");
    }

    // Nếu xe chạm S2 (sau cổng)
    if (lastS2 == HIGH && curS2 == LOW) {
      passageState = GATE_CAR_AT_S2;
      Serial.println("[GATE SENSOR] Xe tiếp cận cảm biến S2 (sau cổng)");
    }

    // Khi xe nhả khỏi S2 (curS2 chuyển từ LOW -> HIGH): Đuôi xe đã qua hẳn!
    if (lastS2 == LOW && curS2 == HIGH) {
      if (passageState == GATE_CAR_AT_S2 || passageState == GATE_CAR_AT_S1 || passageState == GATE_OPEN_WAITING_CAR) {
        passageState = GATE_SAFE_TO_CLOSE;
        closeDelayTimer = millis();
        pendingClose = true;
        Serial.println("[GATE SENSOR] Đuôi xe đã vượt qua S2 an toàn -> Chuẩn bị đóng Barie");
      }
    }

    // Hẹn giờ đóng không chặn sau 600ms kể từ khi qua hẳn S2
    if (pendingClose && curS1 == HIGH && curS2 == HIGH && (millis() - closeDelayTimer > 600)) {
      closeBarrier();
    }

    // Timeout an toàn: Nếu mở cổng mà sau 12 giây xe không qua, tự hạ Barie
    if (!pendingClose && passageState == GATE_OPEN_WAITING_CAR && curS1 == HIGH && curS2 == HIGH && (millis() - gateOpenTime > GATE_MAX_TIMEOUT)) {
      Serial.println("[GATE TIMEOUT] Quá thời gian chờ (12s) -> Tự động đóng cổng an toàn");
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
  recountSlots();
    StaticJsonDocument<768> doc;
    doc["device_id"] = MQTT_CLIENT_ID;
    doc["free_slots"] = freeSlots;
    doc["total_slots"] = 4;
    doc["barrier_open"] = isBarrierOpen;
    doc["emergency"] = isEmergency;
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
