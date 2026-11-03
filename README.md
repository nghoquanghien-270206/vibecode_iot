# HỆ THỐNG IoT QUẢN LÝ BÃI ĐỖ XE THÀNH PHỐ 3D (DIGITAL TWIN)
**Trường Đại học Khoa học Tự nhiên - ĐHQG TP.HCM • Khoa Công nghệ Thông tin**  
**Môn học:** Vật lý cho Công nghệ thông tin (IoT) — Mã môn: PHY00007  
**Giảng viên phụ trách:** ThS. Lê Quốc Hòa, Cao Xuân Nam  

---

## 🌟 1. Tổng quan Kiến trúc & Chế độ Vận hành

Dự án cung cấp một hệ thống bản sao số 3D (Digital Twin) thời gian thực kết nối vi điều khiển ESP32 và cảm biến mô phỏng trên Wokwi qua giao thức MQTT (EMQX Broker).

Hệ thống hỗ trợ **2 chế độ vận hành độc lập và rõ ràng**:

1. **Chế độ Mô phỏng Nội bộ (Internal Simulation):**
   * Chạy đầy đủ 100% tất cả các chu trình vật lý, động học xe, mở/đóng Barie, tính cước, kiểm tra sức chứa và thử nghiệm báo cháy/khói gas trực tiếp trên trình duyệt mà không cần kết nối mạng hay mạch Wokwi.
   * Tuyệt đối không gửi lệnh giả lên Broker và không bị dữ liệu ngẫu nhiên từ bên ngoài ghi đè.

2. **Chế độ Đồng bộ Phần cứng (Hardware Sync ESP32):**
   * Lắng nghe gói tin Telemetry thời gian thực từ ESP32 qua MQTT (`hcmus/iot/smartparking/status`).
   * Gửi lệnh quẹt thẻ, kiểm tra an toàn và chẩn đoán xuống vi điều khiển qua `hcmus/iot/smartparking/commands`.
   * Web phân biệt rõ ràng: **"Đã kết nối Broker EMQX"** và **"ESP32 đang gửi dữ liệu (Online)"** dựa trên dấu thời gian thực tế của gói tin.

---

## 🏎️ 2. Hệ Thống Động Học Xe 3D & Chuyển Động Chuẩn Xác

* **Quy ước trục duy nhất:**
  * Trục tiến của xe là **Local $+Z$**.
  * Bánh xe quay quanh trục ngang **Local $X$** với góc lăn $\Delta \theta = \frac{\Delta s}{R_{\text{wheel}}}$.
  * Bánh trước gắn trên các khớp đánh lái (**Steering Pivots**) quay quanh trục đứng **Local $Y$** mượt mà theo tiếp tuyến khúc cua.
* **Động lực học dựa trên Delta Time:**
  * Giới hạn $dt \le 0.05\text{s}$ chống giật hình khi chuyển tab trình duyệt.
  * Xe tăng tốc ($a = 2.4\text{ m/s}^2$), hãm phanh mượt mà trước cổng ($d = 3.2\text{ m/s}^2$) và giảm tốc khi vào cua.
  * Quỹ đạo uốn cong nối tiếp (**Catmull-Rom Spline & Fillet curves**) loại bỏ hoàn toàn các khúc quẹo vuông góc giật cục.
* **Cơ cấu cổng Barie:**
  * Thanh chắn quay góc thực tế từ $0^\circ$ đến $90^\circ$ với vận tốc góc vật lý.
  * Cổng chỉ mở khi thẻ hợp lệ, xe chỉ tiến qua cổng khi cần đã mở đủ $> 80^\circ$.
  * Barie tự động hạ đóng an toàn sau khi **toàn bộ thân xe** (tính cả chiều dài và bán kính an toàn) đã vượt qua hẳn vùng quét cảm biến.

---

## 🔄 3. Quy Trình Vận Hành Xe 4 Bước Tuần Tự

```
[1. Cho xe đến cổng] ──> [Xe dừng tại vạch STOP] ──> [2. Quẹt thẻ vào] ──> [Barie mở 90°]
         │                                                                   │
         └───────────── [Xe đỗ ngay ngắn vào ô] <── [Barie đóng sau đuôi] <──┘
```

1. **Bước 1 — "Cho xe đến cổng":** Xe xuất phát từ đường lớn thành phố, giảm tốc và dừng trước vạch sơn STOP (khoảng cách an toàn 0.7m trước thanh chắn).
2. **Bước 2 — "Quẹt thẻ vào":** Nút chỉ mở khóa khi xe đã dừng hoàn toàn.
   * Nếu còn chỗ ($> 0$): Cấp quyền vào ô trống (`APPROACHING`), Barie nâng lên $90^\circ$. Xe tiến qua cổng, Barie đóng lại và xe rẽ vào đỗ ngay ngắn trước gờ chặn bánh xe (`PARKED`).
   * Nếu hết chỗ ($0/4$): Barie giữ nguyên $0^\circ$, còi bíp từ chối, xe bị chặn ngoài cổng.
3. **Bước 3 — "Cho xe ra cổng":** Người dùng chọn ô đang đỗ (`A1 - B2`), xe lùi/tiến ra làn xuất phát và dừng trước vạch xuất bãi.
4. **Bước 4 — "Quẹt thẻ ra (Thanh toán)":** Hệ thống tính toán cước phí, mở Barie và xe hòa vào làn đường thành phố.

---

## 💰 4. Định Mức Tính Cước Phí Gửi Xe

Hệ thống áp dụng chính xác công thức toán học đồ án:

$$\text{Cước phí} = \begin{cases} 
0\text{ VNĐ} & \text{nếu } t \le 5\text{ phút} \\ 
5.000 \times \left\lceil \dfrac{t - 5}{60} \right\rceil\text{ VNĐ} & \text{nếu } t > 5\text{ phút} 
\end{cases}$$

---

## 🚨 5. Hệ Thống An Toàn Khẩn Cấp (Báo Cháy & Khí Gas MQ-2)

* **Ưu tiên khẩn cấp tuyệt đối:**
  * Kích hoạt khi cảm biến MQ-2 vượt $500\text{ PPM}$, nút khẩn cấp phần cứng (Pin 33) hoặc qua nút **"Test Lửa"** / **"Test Gas MQ-2"**.
  * Cần Barie cưỡng chế mở ngay lập tức lên $90^\circ$ (kể cả đang đóng cũng đảo chiều mở lên).
  * Trong suốt thời gian báo động, Barie bị khóa ở trạng thái mở để thoát hiểm.
* **Âm thanh & Thị giác:**
  * Còi hú mô phỏng chuẩn qua **Web Audio API** (tần số quét LFO 700Hz - 940Hz) có nút bật/tắt tiếng riêng biệt.
  * Đèn còi xoay đỏ (Emergency Beacon) nhấp nháy, khói mô phỏng dạng hạt bốc lên nhẹ nhàng không che khuất tầm nhìn.
  * Banner cảnh báo khẩn cấp thanh thoát trên đỉnh màn hình, không làm mờ toàn cảnh bãi xe.
* **Cơ chế chốt an toàn (Latching):**
  * Báo động không tự ý tắt khi thả nút bấm.
  * Chỉ khôi phục khi người dùng nhấn **"Hủy báo động"** VÀ nồng độ khói gas MQ-2 đã thực sự hạ về mức an toàn.

---

## 🖥️ 6. Firmware ESP32 & Sơ Đồ Cảm Biến Wokwi

* **Cảm biến S1 và S2 thông minh:**
  * `PIN_GATE_S1` (Pin 13): Cảm biến quang trước cổng Barie.
  * `PIN_GATE_S2` (Pin 12): Cảm biến quang sau cổng Barie.
  * Logic đóng cổng tuần tự: Xe kích hoạt S1 $\rightarrow$ Xe kích hoạt S2 $\rightarrow$ Xe rời khỏi S2 (Đuôi xe qua an toàn) $\rightarrow$ Đóng Barie sau 600ms.
* **Non-blocking Loop:**
  * Loại bỏ hoàn toàn các hàm `delay()` gây trễ hệ thống và vòng lặp `while (!connected)`. Giữ vi điều khiển phản hồi tức thì với cảm biến khẩn cấp.

---

## 🚀 7. Hướng Dẫn Khởi Chạy

### 1. Chạy Web Dashboard 3D
Từ thư mục gốc dự án:
```powershell
npm run dev
```
Truy cập trình duyệt: **`http://localhost:3000`**

### 2. Chạy Mạch Mô Phỏng ESP32 (Wokwi)
1. Mở [Wokwi ESP32](https://wokwi.com/projects/new/esp32).
2. Dán mã nguồn từ `firmware/sketch.ino`.
3. Dán sơ đồ chân từ `firmware/diagram.json`.
4. Cài các thư viện trong `firmware/libraries.txt`:
   * `PubSubClient`
   * `LiquidCrystal I2C`
   * `ESP32Servo`
   * `ArduinoJson`
5. Nhấn **Play ▶**: ESP32 sẽ kết nối Wi-Fi Wokwi và Broker EMQX, sẵn sàng truyền/nhận lệnh thời gian thực với Website 3D!
