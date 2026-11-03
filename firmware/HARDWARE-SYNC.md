# Chạy đồng bộ ESP32

Web mặc định HARDWARE, không tự chuyển sang mô phỏng khi mất mạch.
EMQX Online chỉ xác nhận kết nối broker; ESP32 Online cần telemetry mới trong 4,5 giây.

## Wokwi trên web

Tạo dự án ESP32 và thay cả sketch.ino, diagram.json, libraries.txt bằng các file trong thư mục firmware này. Bấm Play, mở Serial Monitor, đợi Wi-Fi và MQTT kết nối rồi tải lại web localhost:3000. Không chỉ cập nhật diagram.json mà giữ sketch cũ.

## Wokwi trong VS Code

Mở thư mục firmware, dùng PlatformIO chạy `pio run`, sau đó chạy Wokwi. wokwi.toml trỏ tới firmware.bin và firmware.elf đã biên dịch, không trỏ trực tiếp tới sketch.ino.

## Thử chức năng

Cho xe tới cổng, quẹt thẻ vào: ESP32 cấp slot_id và mở servo, web mới cho xe qua. Khi xe 3D qua hết cổng, web gửi VEHICLE_CLEARED; khi đỗ xong gửi VEHICLE_PARKED. Khi lùi hoàn toàn ra khỏi ô gửi SLOT_CLEARED. Đây là tín hiệu cảm biến ảo cho mạch mô phỏng Wokwi, không phải cảm biến đã được đo ngoài đời.

Quẹt thẻ ra gửi SCAN_NFC với direction EXIT; ESP32 tính phí và duyệt ra. Test Lửa/Gas gửi TEST_FIRE/TEST_GAS; web chờ EMERGENCY_ALERT mới bật cảnh báo. Nút đỏ GPIO33 chốt báo động, nút trắng GPIO23 reset khi MQ-2 đã dưới ngưỡng. Vặn biến trở về 0 trước khi reset. Giá trị MQ-2 hiện là ADC thô, chưa phải ppm đã hiệu chuẩn.

Nếu ESP32 Offline: kiểm tra mạch đã Play, Serial có Wi-Fi/MQTT thành công, cả hai bên dùng đúng ba topic hcmus/iot/smartparking/status, events, commands. Firmware tăng bộ đệm MQTT lên 1024 byte và in lỗi nếu publish telemetry thất bại. Chưa chạy Wokwi thì web không thể tự làm ESP32 online.

Chỉ chạy một mạch trên bộ topic dùng chung này để tránh trộn dữ liệu. Khi mất telemetry, chuyển động web dừng chờ kết nối. Nạp lại ESP32 sẽ mất các phiên thẻ trong RAM; tải lại web để bắt đầu lại phiên thử.
