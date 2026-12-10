# Tích hợp Telegram Bot & Supabase cho Node-RED (W10 & W15)

## 1. Tạo Telegram Bot & lấy Chat ID
1. Mở Telegram, tìm **@BotFather**, gửi `/newbot` và đặt tên bot để lấy `TELEGRAM_BOT_TOKEN`.
2. Nhắn một tin bất kỳ vào bot mới tạo (hoặc thêm bot vào nhóm bảo vệ).
3. Truy cập `https://api.telegram.org/bot<TOKEN>/getUpdates` để lấy `chat.id` (`TELEGRAM_CHAT_ID`).

## 2. Tạo 5 bảng trên Supabase
1. Tạo project miễn phí tại https://supabase.com.
2. Mở **SQL Editor** và chạy toàn bộ file `supabase/schema.sql`.
3. Vào **Project Settings → API** lấy `Project URL` (`SUPABASE_URL`) và `anon / service_role key` (`SUPABASE_KEY`).

## 3. Khởi chạy Node-RED kèm biến môi trường (PowerShell)
Bạn có thể nạp qua biến môi trường trước khi chạy Node-RED, **hoặc** nhập trực tiếp tại **Tab 4 — Cài đặt Admin** trên FlowFuse Dashboard (`http://localhost:1880/parking/settings`):

```powershell
$env:TELEGRAM_BOT_TOKEN = "123456:ABC-DEF..."
$env:TELEGRAM_CHAT_ID   = "987654321"
$env:SUPABASE_URL       = "https://xxxx.supabase.co"
$env:SUPABASE_KEY       = "eyJhbGciOi..."
$env:LPR_API_URL        = "http://localhost:8000"
npm --prefix nodered start
```

> Hệ thống Node-RED đã tích hợp sẵn **bộ lọc chống spam Telegram 60 giây** riêng cho từng loại sự cố (`FIRE`, `GAS`, `FLOOD_L1`, `FLOOD_L2`, `IMPACT`, `DARK`) theo đúng Mục 5.3 báo cáo.
