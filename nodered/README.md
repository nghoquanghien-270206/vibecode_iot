# Chạy thử hầm xe

1. Tại thư mục gốc chạy `npm run dev` và mở http://localhost:3000.
2. Cài Node-RED và FlowFuse bằng `npm --prefix nodered install`, sau đó chạy `npm --prefix nodered start`. Màn hình điều hành tại http://localhost:1880/parking/control.
3. Trong Wokwi, dùng cùng phiên bản sketch.ino, diagram.json và libraries.txt. Đèn xanh dương GPIO16 biểu diễn một đầu ra cấp chung WA/WB.
4. Ở web 3D chọn đồng bộ ESP32, cho xe đến cổng rồi quẹt thẻ. Trên Dashboard xác nhận lượt demo. Khi xuất bãi, xác nhận đã thu phí mô phỏng. Node-RED chờ ESP32 xác nhận đã qua cổng mới cập nhật phiên.
5. Thử nút đỏ hoặc tăng ADC quá 500. ESP32 mở barie và bật đầu ra nước. Sau khi nhả nút và hạ ADC xuống dưới ngưỡng, nhấn Reset. Kiểm tra đèn GPIO16 và hiệu ứng trên web khi MQTT hoạt động.

Luồng tích hợp hiện dùng danh sách thẻ cố định và phiên trong RAM Node-RED. Xác nhận demo là thao tác thủ công, chưa có đối chiếu biển số hoặc phân quyền nhân viên. Chế độ mô phỏng nội bộ vẫn chạy riêng trên browser. Dùng một bộ Wokwi/Node-RED khi thử vì các topic broker hiện dùng chung.

Ba thư mục ai, supabase và integrations/telegram là chỗ dành cho các bước tích hợp sau.
