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
const char* TOPIC_REQUESTS = "hcmus/iot/smartparking/requests";

// 2. Định nghĩa Chân GPIO Cảm biến & Cơ cấu chấp hành
const int PIN_SLOT_A1 = 14;      // Cảm biến / Nút bấm ô A1
const int PIN_SLOT_A2 = 27;      // Cảm biến / Nút bấm ô A2
const int PIN_SLOT_B1 = 26;      // Cảm biến / Nút bấm ô B1
const int PIN_SLOT_B2 = 25;      // Cảm biến / Nút bấm ô B2

const int PIN_GATE_S1 = 13;      // Cảm biến quang S1: Trước cổng Barie (Phát hiện xe tới)
const int PIN_GATE_S2 = 12;      // Cảm biến quang S2: Sau cổng Barie (Xác nhận xe đã qua)
const int PIN_BTN_DISPENSER = 17;   // Nút bấm máy phát thẻ RFID tự động (Làn vào)
const int PIN_BTN_EXIT_READER = 15; // Nút quẹt/trả thẻ RFID tại cabin (Làn ra)
const int PIN_NFC_BUTTON = PIN_BTN_EXIT_READER; // Alias tương thích mã cũ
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
String passageCommandId = "";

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

// Biến quản lý UID xe chờ tại cabin làn ra (TÁCH BIỆT HOÀN TOÀN KHỎI XE VÀO)
String currentExitUid = "";
String currentExitTurnId = "";
uint64_t lastTurnAssignedTimestamp = 0;
unsigned long exitUidAssignedTime = 0;
const unsigned long EXIT_UID_TIMEOUT = 120000; // Timeout gán 120s
String passageTurnId = "";

// Biến lưu trạng thái các nút khác (Edge Trigger)
bool lastA1 = HIGH, lastA2 = HIGH, lastB1 = HIGH, lastB2 = HIGH;
bool lastEmg = HIGH, lastS1 = HIGH, lastS2 = HIGH;

// Debounce & Chống giữ nút (Hold Lockout) cho Nút Lấy thẻ (Pin 17) & Quét thẻ ra (Pin 15)
bool lastDispenserReading = HIGH;
bool dispenserPressed = false;
unsigned long lastDispenserDebounceTime = 0;

bool lastExitReaderReading = HIGH;
bool exitReaderPressed = false;
unsigned long lastExitReaderDebounceTime = 0;

const unsigned long DEBOUNCE_DELAY = 50;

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
  if (isBarrierOpen) {
    if (isEmergency) return;
    if (digitalRead(PIN_GATE_S1) == LOW || digitalRead(PIN_GATE_S2) == LOW) {
      Serial.println(F("[GATE] Cảnh báo an toàn: Vùng barie có vật cản (S1/S2 LOW), không thể hạ!"));
      return;
    }
    barrierServo.write(0);
    isBarrierOpen = false;
    passageState = GATE_IDLE;
    pendingClose = false;
    digitalWrite(PIN_LED_GREEN, LOW);

    StaticJsonDocument<256> doc;
    doc["event"] = "BARRIER_CLOSED";
    doc["barrier_open"] = false;
    doc["passage_confirmed"] = passageConfirmed;
    doc["gate_command_id"] = passageCommandId;
    if (passageTurnId.length() > 0) {
      doc["turn_id"] = passageTurnId;
    }
    doc["direction"] = passageExit ? "EXIT" : "ENTRY";
    doc["timestamp"] = millis();
    char buf[256];
    serializeJson(doc, buf);
    mqttClient.publish(TOPIC_EVENTS, buf);

    Serial.printf("[GATE] Đóng thanh chắn 0° an toàn (confirmed: %d, dir: %s, cmd: %s, turn: %s)\n",
                  passageConfirmed, passageExit ? "EXIT" : "ENTRY", passageCommandId.c_str(), passageTurnId.c_str());

    if (passageConfirmed && passageExit) {
      Serial.printf("[CABIN EXIT] Xe thẻ %s (Lượt: %s) đã xuất bãi hoàn tất. Reset UID phiên thử.\n",
                    currentExitUid.c_str(), currentExitTurnId.c_str());
      currentExitUid = "";
      currentExitTurnId = "";
      exitUidAssignedTime = 0;
      passageExit = false;
    }
    passageCommandId = "";
    passageTurnId = "";
  }
}

// Kích hoạt trạng thái khẩn cấp (Cưỡng chế mở cổng, hú còi, phun nước)
void triggerEmergency(const char* cause) {
  isEmergency = true;
  digitalWrite(PIN_SPRINKLER, HIGH);
  emergencyCause = String(cause);
  
  // Hủy gán UID xe ra nếu đang có
  currentExitUid = "";
  currentExitTurnId = "";
  exitUidAssignedTime = 0;
  passageCommandId = "";
  passageTurnId = "";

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

  // Kiểm tra điều kiện an toàn: Nếu nồng độ khói gas MQ-2 vẫn >= 500 hoặc nút khẩn cấp chưa nhả thì KHÔNG ĐƯỢC RESET!
  if (mq2Value >= MQ2_THRESHOLD || digitalRead(PIN_BTN_EMERGENCY) == LOW) {
    Serial.printf("[ALARM TỪ CHỐI] Không thể hủy báo động vì MQ-2 vẫn cao (%d ADC) hoặc nút khẩn cấp còn giữ!\n", mq2Value);
    return false;
  }

  isEmergency = false;
  digitalWrite(PIN_SPRINKLER, LOW);
  emergencyCause = "";
  digitalWrite(PIN_LED_RED, LOW);
  digitalWrite(PIN_BUZZER, LOW);
  noTone(PIN_BUZZER);

  StaticJsonDocument<200> doc;
  doc["event"] = "EMERGENCY_RESOLVED";
  doc["timestamp"] = millis();
  char buf[200];
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_EVENTS, buf);

  Serial.println("[ALARM] Đã hủy báo cháy an toàn. Khôi phục vận hành.");
  return true;
}

// ==========================================
// XỬ LÝ THAO TÁC CẤP THẺ VÀO & QUÉT THẺ RA
// ==========================================

void handleDispenserButtonPress() {
  if (isEmergency) {
    Serial.println(F("[DISPENSER] Từ chối: Đang trong tình trạng khẩn cấp!"));
    return;
  }
  if (isBarrierOpen) {
    Serial.println(F("[DISPENSER] Từ chối: Cổng Barie đang mở hoặc đang có lượt xe xử lý."));
    return;
  }
  // LƯU Ý QUAN TRỌNG: ESP32 không tự từ chối bằng freeSlots cục bộ, quyền quyết định sức chứa thuộc về Node-RED!

  String reqId = "disp-" + String(millis());
  Serial.printf("[DISPENSER] Bấm nút lấy thẻ làn vào -> Phát DISPENSE_REQUEST (ID: %s)\n", reqId.c_str());

  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("MAY PHAT THE:");
  lcd.setCursor(0, 1);
  lcd.print("XIN CAP THE...");

  tone(PIN_BUZZER, 1200, 80);

  if (!mqttClient.connected()) {
    Serial.println(F("[DISPENSER] Cảnh báo: MQTT Broker chưa kết nối, yêu cầu chưa thể gửi tới Node-RED."));
    lcd.setCursor(0, 1);
    lcd.print("MAT KET NOI BROKER");
    tone(PIN_BUZZER, 400, 200);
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
  bool pub1 = mqttClient.publish(TOPIC_REQUESTS, buf);
  bool pub2 = mqttClient.publish(TOPIC_EVENTS, buf);
  if (!pub1 && !pub2) {
    Serial.println(F("[DISPENSER] Lỗi: Gửi yêu cầu qua MQTT thất bại!"));
    lcd.setCursor(0, 1);
    lcd.print("GUI YEU CAU LOI!");
    tone(PIN_BUZZER, 400, 200);
  }
}

void handleExitReaderButtonPress() {
  if (isEmergency) {
    Serial.println(F("[CABIN EXIT] Từ chối: Đang trong tình trạng khẩn cấp!"));
    return;
  }
  if (isBarrierOpen) {
    Serial.println(F("[CABIN EXIT] Từ chối: Cổng Barie đang mở hoặc đang có lượt xe xử lý."));
    return;
  }

  if (currentExitUid.length() == 0 || currentExitTurnId.length() == 0) {
    Serial.println(F("[CABIN EXIT] Chưa sẵn sàng! Chưa có UID và mã lượt được gán cho xe đang chờ tại cabin."));
    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("CHUA SAN SANG!");
    lcd.setCursor(0, 1);
    lcd.print("CHUA CO XE RA");
    tone(PIN_BUZZER, 400, 200);
    return;
  }

  if (exitUidAssignedTime > 0 && (millis() - exitUidAssignedTime > EXIT_UID_TIMEOUT)) {
    Serial.printf("[CABIN EXIT] Từ chối: Gán UID (%s / %s) đã hết hạn (>120s)! Reset gán.\n",
                  currentExitUid.c_str(), currentExitTurnId.c_str());
    currentExitUid = "";
    currentExitTurnId = "";
    exitUidAssignedTime = 0;
    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("THE HET HAN CHO!");
    lcd.setCursor(0, 1);
    lcd.print("CAN GAN LAI XE");
    tone(PIN_BUZZER, 400, 200);
    return;
  }

  String reqId = "exit-" + String(millis());
  Serial.printf("[CABIN EXIT] Quét thẻ tại cabin [UID: %s, Turn: %s] -> Phát CARD_SWIPE_EXIT (ID: %s)\n",
                currentExitUid.c_str(), currentExitTurnId.c_str(), reqId.c_str());

  lcd.clear();
  lcd.setCursor(0, 0);
  lcd.print("QUET THE CABIN:");
  lcd.setCursor(0, 1);
  lcd.print(currentExitUid.substring(0, 16));

  tone(PIN_BUZZER, 1800, 100);

  if (!mqttClient.connected()) {
    Serial.println(F("[CABIN EXIT] Cảnh báo: MQTT Broker chưa kết nối, yêu cầu chưa thể gửi tới Node-RED."));
    lcd.setCursor(0, 1);
    lcd.print("MAT KET NOI BROKER");
    tone(PIN_BUZZER, 400, 200);
    return;
  }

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
  bool pub1 = mqttClient.publish(TOPIC_REQUESTS, buf);
  bool pub2 = mqttClient.publish(TOPIC_EVENTS, buf);
  if (!pub1 && !pub2) {
    Serial.println(F("[CABIN EXIT] Lỗi: Gửi sự kiện quét thẻ qua MQTT thất bại!"));
    lcd.setCursor(0, 1);
    lcd.print("GUI YEU CAU LOI!");
    tone(PIN_BUZZER, 400, 200);
  }
}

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
  String setExitRejectReason = "";
  if (command == "APPROVE_ENTRY" && !isEmergency && !isBarrierOpen) {
    const char* card = doc["card_id"] | "";
    const char* slot = doc["slot_id"] | "";
    int index = -1;
    for (int i = 0; i < 4; ++i) if (String(slot) == SLOT_IDS[i]) index = i;
    if (card[0] && index >= 0) {
      accepted = true;
      passageExit = false;
      passageCommandId = String(doc["request_id"] | doc["commandId"] | "");
      passageTurnId = "";
      openBarrier("NODE_RED_ENTRY");
      lcd.clear();
      lcd.setCursor(0, 0);
      lcd.print("CAP THE: ");
      lcd.print(String(card).substring(0, 7));
      lcd.setCursor(0, 1);
      lcd.print("VAO O: ");
      lcd.print(slot);
      Serial.printf("[GATE] Duyệt xe vào: Cấp thẻ %s, Vào ô %s (cmd: %s)\n", card, slot, passageCommandId.c_str());
    }
  } else if (command == "APPROVE_EXIT" && !isEmergency && !isBarrierOpen) {
    const char* card = doc["card_id"] | "";
    if (card[0]) {
      accepted = true;
      passageExit = true;
      passageCommandId = String(doc["request_id"] | doc["commandId"] | "");
      passageTurnId = String(doc["turn_id"] | "");
      long fee = (long)(doc["fee"] | 0);
      openBarrier("NODE_RED_EXIT");
      lcd.clear();
      lcd.setCursor(0, 0);
      lcd.printf("PHI: %ld VND", fee);
      lcd.setCursor(0, 1);
      lcd.print("MO CONG CHO XE RA");
      Serial.printf("[GATE] Duyệt xe ra: Thẻ %s, Phí %ld VNĐ (cmd: %s, turn: %s)\n",
                    card, fee, passageCommandId.c_str(), passageTurnId.c_str());
    }
  } else if (command == "REJECT_ENTRY") {
    const char* reason = doc["reason"] | "BAI HET CHO";
    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("MAY PHAT THE:");
    lcd.setCursor(0, 1);
    if (String(reason) == "HET THE TRONG KHO") {
      lcd.print("HET THE TRONG KHO");
    } else {
      lcd.print("BAI HET CHO! 0/4");
    }
    digitalWrite(PIN_LED_RED, HIGH);
    tone(PIN_BUZZER, 400, 300);
    Serial.printf("[GATE] Nhận lệnh REJECT_ENTRY: %s\n", reason);
    accepted = true;
  } else if (command == "REJECT_EXIT") {
    const char* reason = doc["reason"] | "THE KHONG HOP LE";
    lcd.clear();
    lcd.setCursor(0, 0);
    lcd.print("CABIN LAN RA:");
    lcd.setCursor(0, 1);
    lcd.print("THE KHONG HOP LE");
    digitalWrite(PIN_LED_RED, HIGH);
    tone(PIN_BUZZER, 400, 300);
    Serial.printf("[CABIN EXIT] Nhận lệnh REJECT_EXIT: %s\n", reason);
    accepted = true;
  } else if (command == "SET_EXIT_UID") {
    const char* card = doc["card_id"] | "";
    const char* turn = doc["turn_id"] | "";
    uint64_t assignedTs = doc["timestamp"].as<uint64_t>();
    if (assignedTs == 0) {
      assignedTs = doc["assigned_at"].as<uint64_t>();
    }

    // 1. Từ chối dứt khoát gói thiếu mốc thời gian timestamp
    if (assignedTs == 0) {
      Serial.println(F("[CABIN EXIT] TỪ CHỐI SET_EXIT_UID: Gói tin thiếu mốc timestamp (timestamp=0)!"));
      accepted = false;
      setExitRejectReason = "MISSING_TIMESTAMP";
    }
    // 2. Kiểm tra dữ liệu hợp lệ: card_id hoặc turn_id rỗng
    else if (card[0] == '\0' || turn[0] == '\0') {
      Serial.println(F("[CABIN EXIT] Lỗi SET_EXIT_UID: card_id hoặc turn_id rỗng!"));
      accepted = false;
      setExitRejectReason = "INVALID_PAYLOAD";
    }
    // 3. Chống ghi đè: Nếu cabin đang có xe chờ quét hợp lệ, từ chối gói gán của xe khác
    else if (currentExitUid.length() > 0 && currentExitUid != String(card) &&
        (exitUidAssignedTime > 0 && millis() - exitUidAssignedTime <= EXIT_UID_TIMEOUT)) {
      Serial.printf("[CABIN EXIT] TỪ CHỐI: Cabin đang có xe %s chờ quét (Turn: %s)! Gói gán của xe %s bị chặn.\n",
                    currentExitUid.c_str(), currentExitTurnId.c_str(), card);
      accepted = false;
      setExitRejectReason = "CABIN_OCCUPIED";
    }
    // 4. Chống tin cũ/muộn/phát lại: kiểm tra assignedTs <= lastTurnAssignedTimestamp
    // (LƯU Ý: lastTurnAssignedTimestamp được GIỮ NGUYÊN sau khi xóa gán, do đó nếu gửi lại gói cũ lúc cabin đang trống vẫn bị chặn dứt khoát!)
    else if (lastTurnAssignedTimestamp > 0 && assignedTs <= lastTurnAssignedTimestamp) {
      Serial.printf("[CABIN EXIT] TỪ CHỐI SET_EXIT_UID CŨ/PHÁT LẠI: card=%s, turn=%s (ts <= lastTimestamp)\n",
                    card, turn);
      accepted = false;
      setExitRejectReason = "STALE_ASSIGNMENT";
    }
    // 5. Hợp lệ: Gán UID và cập nhật mốc timestamp
    else {
      currentExitUid = String(card);
      currentExitTurnId = String(turn);
      exitUidAssignedTime = millis();
      lastTurnAssignedTimestamp = assignedTs;
      accepted = true;
      Serial.printf("[CABIN EXIT] ĐÃ GÁN THÀNH CÔNG: UID=%s, Turn=%s (time: %lu)\n",
                    currentExitUid.c_str(), currentExitTurnId.c_str(), exitUidAssignedTime);
      if (!isEmergency && !isBarrierOpen) {
        lcd.clear();
        lcd.setCursor(0, 0);
        lcd.print("THE XE RA:");
        lcd.setCursor(0, 1);
        lcd.print(currentExitUid.substring(0, 16));
      }
    }
  } else if (command == "CLEAR_EXIT_UID") {
    const char* turn = doc["turn_id"] | "";
    if (turn[0] == '\0' || String(turn) == currentExitTurnId) {
      Serial.printf("[CABIN EXIT] Hủy gán UID xe ra (UID cũ: %s, Turn cũ: %s)\n",
                    currentExitUid.c_str(), currentExitTurnId.c_str());
      currentExitUid = "";
      currentExitTurnId = "";
      exitUidAssignedTime = 0;
      accepted = true;
    } else {
      Serial.printf("[CABIN EXIT] Bỏ qua CLEAR_EXIT_UID của lượt cũ (turn nhận: %s != hiện tại: %s)\n",
                    turn, currentExitTurnId.c_str());
      accepted = false;
    }
  } else if (command == "VEHICLE_CLEARED") {
    const char* cmdReqId = doc["gate_command_id"] | doc["request_id"] | "";
    const char* turnId = doc["turn_id"] | "";
    bool idMatch = (passageCommandId.length() > 0 && String(cmdReqId) == passageCommandId);
    if (passageTurnId.length() > 0 && turnId[0] != '\0' && String(turnId) != passageTurnId) {
      idMatch = false;
    }
    if (isBarrierOpen && !isEmergency && idMatch && digitalRead(PIN_GATE_S1) == HIGH && digitalRead(PIN_GATE_S2) == HIGH) {
      Serial.printf("[3D VIRTUAL SENSOR] Cảm biến ảo Web 3D xác nhận xe qua cổng (cmd: %s, turn: %s). Đóng Barie.\n",
                    cmdReqId, turnId);
      closeBarrier(true);
      accepted = true;
    } else {
      Serial.printf("[3D VIRTUAL SENSOR] Từ chối VEHICLE_CLEARED: isBarrierOpen=%d, idMatch=%d, cmd=%s (expected=%s), S1=%d, S2=%d\n",
                    isBarrierOpen, idMatch, cmdReqId, passageCommandId.c_str(), digitalRead(PIN_GATE_S1), digitalRead(PIN_GATE_S2));
      accepted = false;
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
    if (command == "SET_EXIT_UID") {
      ack["card_id"] = accepted ? currentExitUid : (doc["card_id"] | "");
      ack["turn_id"] = accepted ? currentExitTurnId : (doc["turn_id"] | "");
      if (!accepted) {
        ack["reason"] = setExitRejectReason.length() > 0 ? setExitRejectReason :
          ((currentExitUid.length() > 0 && currentExitUid != String(doc["card_id"] | "")) ? "CABIN_OCCUPIED" : "STALE_ASSIGNMENT");
      }
    } else if (command == "CLEAR_EXIT_UID") {
      ack["turn_id"] = doc["turn_id"] | "";
    }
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
  pinMode(PIN_BTN_DISPENSER, INPUT_PULLUP);
  pinMode(PIN_BTN_EXIT_READER, INPUT_PULLUP);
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
      tone(PIN_BUZZER, buzzerState ? 2400 : 800, 200);
    }
  }

  // 4. Xử lý Nút Lấy Thẻ Làn Vào (Pin 17) & Quét Thẻ Cabin Làn Ra (Pin 15) có chống dội & chống giữ
  bool readingDispenser = digitalRead(PIN_BTN_DISPENSER);
  if (readingDispenser != lastDispenserReading) {
    lastDispenserDebounceTime = millis();
  }
  if ((millis() - lastDispenserDebounceTime) > DEBOUNCE_DELAY) {
    if (readingDispenser == LOW && !dispenserPressed) {
      dispenserPressed = true;
      handleDispenserButtonPress();
    } else if (readingDispenser == HIGH && dispenserPressed) {
      dispenserPressed = false;
    }
  }
  lastDispenserReading = readingDispenser;

  bool readingExit = digitalRead(PIN_BTN_EXIT_READER);
  if (readingExit != lastExitReaderReading) {
    lastExitReaderDebounceTime = millis();
  }
  if ((millis() - lastExitReaderDebounceTime) > DEBOUNCE_DELAY) {
    if (readingExit == LOW && !exitReaderPressed) {
      exitReaderPressed = true;
      handleExitReaderButtonPress();
    } else if (readingExit == HIGH && exitReaderPressed) {
      exitReaderPressed = false;
    }
  }
  lastExitReaderReading = readingExit;

  // 5. CƠ CHẾ S1 / S2 XÁC NHẬN XE QUA CỔNG AN TOÀN
  bool curS1 = digitalRead(PIN_GATE_S1);
  bool curS2 = digitalRead(PIN_GATE_S2);

  if (isBarrierOpen && !isEmergency) {
    const bool first = passageExit ? curS2 : curS1;
    const bool second = passageExit ? curS1 : curS2;
    const bool lastFirst = passageExit ? lastS2 : lastS1;
    const bool lastSecond = passageExit ? lastS1 : lastS2;
    
    // 1. Xe bắt đầu đi vào cảm biến đầu tiên theo chiều hợp lệ
    if (passageState == GATE_OPEN_WAITING_CAR && lastFirst == HIGH && first == LOW && second == HIGH) {
      passageState = GATE_CAR_AT_S1;
      Serial.println(F("[GATE S1/S2] Xe đã chạm cảm biến 1"));
    }
    // 2. Xe tiến tiếp chạm cả cảm biến thứ hai
    if (passageState == GATE_CAR_AT_S1 && lastSecond == HIGH && second == LOW) {
      passageState = GATE_CAR_AT_S2;
      Serial.println(F("[GATE S1/S2] Xe đang ở giữa cổng (chạm cả cảm biến 1 và 2)"));
    }
    // 3. Phát hiện xe lùi lại (xe che cảm biến 1 rồi nhả ra mà chưa từng chạm cảm biến 2)
    if (passageState == GATE_CAR_AT_S1 && lastFirst == LOW && first == HIGH && second == HIGH) {
      Serial.println(F("[GATE S1/S2] CẢNH BÁO: Xe đã lùi lại! Hủy tiến trình qua cổng."));
      passageState = GATE_OPEN_WAITING_CAR;
    }
    // 4. Xe giải phóng hoàn toàn cảm biến thứ 2 và cảm biến thứ nhất cũng trống
    if (passageState == GATE_CAR_AT_S2 && lastSecond == LOW && second == HIGH && first == HIGH) {
      passageState = GATE_SAFE_TO_CLOSE;
      closeDelayTimer = millis();
      pendingClose = true;
      Serial.println(F("[GATE S1/S2] Xe đã giải phóng cổng an toàn. Bắt đầu đếm thời gian đóng barie."));
    }
    if (pendingClose && curS1 == HIGH && curS2 == HIGH && millis() - closeDelayTimer > 600) {
      closeBarrier(true);
    } else if (!pendingClose && curS1 == HIGH && curS2 == HIGH && millis() - gateOpenTime > GATE_MAX_TIMEOUT) {
      Serial.println(F("[GATE] Quá thời gian chờ xe qua (TIMEOUT)! Hạ barie không xác nhận xe qua."));
      closeBarrier(false);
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
