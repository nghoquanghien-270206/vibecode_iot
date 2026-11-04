# HỢP ĐỒNG BẢN TIN VÀ SỰ KIỆN MQTT (PROMPT 3)
## HỆ THỐNG SMART PARKING IOT — FIT HCMUS

Tài liệu này chuẩn hóa tên kênh (topic), tên sự kiện (`event`), tên lệnh (`command`) và cấu trúc `payload` trao đổi giữa ba thành phần:
1. **Web Mô hình 3D (Digital Twin)**
2. **Mạch Vi điều khiển ESP32 (Wokwi Firmware)**
3. **Máy chủ IoT & Dashboard Điều hành (Node-RED)**

---

## 1. DANH SÁCH TOPIC MQTT CHUẨN

| Topic | Chiều truyền | Mục đích sử dụng |
| :--- | :--- | :--- |
| `hcmus/iot/smartparking/requests` | Web / ESP32 $\to$ Node-RED | Gửi yêu cầu từ thiết bị/cảm biến: xin cấp thẻ, quẹt thẻ ra, cảm biến xe qua cổng. |
| `hcmus/iot/smartparking/commands` | Node-RED $\to$ ESP32 / Web | Lệnh điều khiển phần cứng: duyệt mở cổng, từ chối, gán UID cabin, xóa gán. |
| `hcmus/iot/smartparking/events` | ESP32 / Node-RED $\to$ All | Sự kiện phản hồi trạng thái: ACK lệnh, thông báo cước, xác nhận thu tiền, đóng cổng. |
| `hcmus/iot/smartparking/status` | ESP32 $\to$ All | Telemetry nhịp tim định kỳ (1.5s): trạng thái 4 ô đỗ, góc barie, MQ-2, nước. |
| `operator_confirm` | FlowFuse Dashboard / Web $\to$ Node-RED | Nhân viên bấm "Đã thu tiền và nhận lại thẻ" gửi mã lượt `turn_id`. |

---

## 2. BẢNG QUY CHUẨN PAYLOAD CÁC SỰ KIỆN CHÍNH

### 2.1. Làn Vào: Yêu cầu & Cấp Thẻ RFID Tự Động

#### A. Yêu cầu cấp thẻ (Xe dừng trước máy phát thẻ)
- **Topic:** `hcmus/iot/smartparking/requests`
- **Người phát:** ESP32 (Nút GPIO17) hoặc Web 3D (Bấm nút "Lấy thẻ RFID" / Nút xanh máy 3D)
- **Payload:**
  ```json
  {
    "command": "DISPENSE_CARD",
    "event": "DISPENSE_REQUEST",
    "direction": "ENTRY",
    "request_id": "disp-1793800100",
    "timestamp": 1793800100000
  }
  ```
  *(Lưu ý: Không gửi trước `card_id`; Node-RED là bên duy nhất giữ kho thẻ và chọn UID rảnh).*

#### B. Cấp thẻ thành công & Lệnh mở Barie vào
- **Topic:** `hcmus/iot/smartparking/commands`
- **Người phát:** Node-RED $\to$ ESP32
- **Payload:**
  ```json
  {
    "command": "APPROVE_ENTRY",
    "card_id": "CARD_VIP_01",
    "slot_id": "A1",
    "direction": "ENTRY",
    "request_id": "cmd-entry-1793800102"
  }
  ```

#### C. Thông báo cấp thẻ thành công đến Web 3D / Dashboard
- **Topic:** `hcmus/iot/smartparking/events`
- **Người phát:** Node-RED $\to$ Web 3D
- **Payload:**
  ```json
  {
    "event": "NFC_ENTRY_APPROVED",
    "card_id": "CARD_VIP_01",
    "slot_id": "A1",
    "direction": "ENTRY",
    "request_id": "disp-1793800100",
    "commandId": "cmd-entry-1793800102",
    "entry_time": 1793800102000
  }
  ```

#### D. Từ chối cấp thẻ (Bãi đầy hoặc Hết thẻ rảnh)
- **Topic:** `hcmus/iot/smartparking/commands` & `hcmus/iot/smartparking/events`
- **Payload lệnh xuống ESP32 (`commands`):**
  ```json
  {
    "command": "REJECT_ENTRY",
    "reason": "BAI HET CHO", // hoặc "HET THE TRONG KHO"
    "request_id": "disp-1793800100"
  }
  ```
- **Payload sự kiện lên UI (`events`):**
  ```json
  {
    "event": "REQUEST_REJECTED",
    "reason": "Bãi hết ô khả dụng (0/4)", // hoặc "Hết thẻ rảnh trong kho máy phát"
    "request_id": "disp-1793800100",
    "accepted": false
  }
  ```

---

### 2.2. Làn Ra: Tra Phiên, Chốt Cước & Thu Phí

#### A. Gán UID xe chờ tại Cabin làn ra
- **Topic:** `hcmus/iot/smartparking/commands`
- **Người phát:** Web 3D $\to$ ESP32
- **Payload:**
  ```json
  {
    "command": "SET_EXIT_UID",
    "card_id": "CARD_VIP_01",
    "turn_id": "turn-CARD_VIP_01-1793800500",
    "timestamp": 1793800500000,
    "request_id": "assign-exit-1"
  }
  ```

#### B. Quét thẻ tại Cabin xuất bãi
- **Topic:** `hcmus/iot/smartparking/requests`
- **Người phát:** ESP32 (Nút GPIO15) hoặc Web 3D
- **Payload:**
  ```json
  {
    "command": "SCAN_NFC",
    "event": "CARD_SWIPE_EXIT",
    "card_id": "CARD_VIP_01",
    "turn_id": "turn-CARD_VIP_01-1793800500",
    "direction": "EXIT",
    "request_id": "req-exit-1793800510"
  }
  ```

#### C. Thông báo cước phí và chờ xác nhận thu tiền
- **Topic:** `hcmus/iot/smartparking/events`
- **Người phát:** Node-RED
- **Payload:**
  ```json
  {
    "event": "PAYMENT_PENDING",
    "card_id": "CARD_VIP_01",
    "turn_id": "turn-CARD_VIP_01-1793800500",
    "slot_id": "A1",
    "fee": 25000,
    "duration_min": 25,
    "reason": "Đang chờ nhân viên thu phí và nhận lại thẻ RFID"
  }
  ```
  *(Lưu ý: Barie giữ nguyên 0° đóng chặt, không mở cổng).*

#### D. Xác nhận đã thu tiền & đã nhận lại thẻ
- **Topic:** `operator_confirm`
- **Người phát:** FlowFuse Dashboard (`ui-template`) hoặc Web 3D
- **Payload:**
  ```json
  {
    "command": "CONFIRM_PAYMENT",
    "turn_id": "turn-CARD_VIP_01-1793800500",
    "card_id": "CARD_VIP_01"
  }
  ```

#### E. Lệnh mở cổng xuất bãi
- **Topic:** `hcmus/iot/smartparking/commands`
- **Người phát:** Node-RED $\to$ ESP32
- **Payload:**
  ```json
  {
    "command": "APPROVE_EXIT",
    "card_id": "CARD_VIP_01",
    "turn_id": "turn-CARD_VIP_01-1793800500",
    "fee": 25000,
    "direction": "EXIT",
    "request_id": "cmd-exit-1793800520"
  }
  ```

---

### 2.3. Xác nhận Phần cứng & Xe qua cổng an toàn

#### A. Phản hồi xác nhận lệnh (COMMAND_ACK)
- **Topic:** `hcmus/iot/smartparking/events`
- **Người phát:** ESP32 $\to$ All
- **Payload:**
  ```json
  {
    "event": "COMMAND_ACK",
    "request_id": "cmd-exit-1793800520",
    "command": "APPROVE_EXIT",
    "accepted": true
  }
  ```

#### B. Cảm biến ảo Web 3D xác nhận xe qua cổng (VEHICLE_CLEARED)
- **Topic:** `hcmus/iot/smartparking/requests`
- **Người phát:** Web 3D $\to$ Node-RED
- **Payload:**
  ```json
  {
    "command": "VEHICLE_CLEARED",
    "direction": "EXIT", // hoặc "ENTRY"
    "gate_command_id": "cmd-exit-1793800520",
    "turn_id": "turn-CARD_VIP_01-1793800500",
    "source": "3D_VIRTUAL_SENSOR"
  }
  ```

#### C. Đóng Barie và Chốt kết thúc phiên (BARRIER_CLOSED)
- **Topic:** `hcmus/iot/smartparking/events`
- **Người phát:** ESP32 $\to$ Node-RED
- **Payload:**
  ```json
  {
    "event": "BARRIER_CLOSED",
    "barrier_open": false,
    "passage_confirmed": true, // false nếu xe lùi lại/hủy
    "gate_command_id": "cmd-exit-1793800520",
    "direction": "EXIT"
  }
  ```
  *(Khi `passage_confirmed: true` ở chiều ra: Node-RED đóng phiên, thẻ được thu hồi về kho rảnh `IDLE`).*

---

### 2.4. Xử lý Ngoại lệ: Xe Lấy Thẻ Nhưng Không Vào & Thu Hồi Thẻ

#### A. Trạng thái thẻ khi xe lấy thẻ nhưng quay đầu (`passage_confirmed: false`)
- Thẻ chuyển sang trạng thái: `NEEDS_RECOVERY` (Đã giao ra ngoài nhưng chưa qua cổng).
- Ô đỗ được giải phóng ngay lập tức (`FREE`).
- Không tạo phiên đỗ xe trong `sessions`.

#### B. Lệnh xác nhận thu hồi thẻ vật lý về kho
- **Topic:** `hcmus/iot/smartparking/requests`
- **Người phát:** Dashboard / Web 3D
- **Payload:**
  ```json
  {
    "command": "RECOVER_CARD",
    "card_id": "CARD_VIP_01",
    "request_id": "rec-1793800600"
  }
  ```
- **Xử lý:** Node-RED chuyển thẻ từ `NEEDS_RECOVERY` về `IDLE` trong kho rảnh để sẵn sàng cấp cho lượt tiếp theo.
