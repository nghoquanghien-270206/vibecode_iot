-- =========================================================================
-- SMART PARKING IoT (FIT HCMUS - NHÓM 10)
-- Lược đồ 5 bảng dữ liệu PostgreSQL trên Supabase (Bảng 5 - main.pdf)
-- Chạy toàn bộ script này trong Supabase -> SQL Editor
-- =========================================================================

-- 1. Bảng phiên gửi xe (parking_sessions)
CREATE TABLE IF NOT EXISTS public.parking_sessions (
    session_id      TEXT PRIMARY KEY,
    card_id         TEXT NOT NULL,
    slot_id         TEXT NOT NULL CHECK (slot_id IN ('A1', 'A2', 'B1', 'B2')),
    entry_plate     TEXT DEFAULT '',
    exit_plate      TEXT DEFAULT '',
    plate_match     BOOLEAN DEFAULT TRUE,
    entry_time      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    exit_time       TIMESTAMPTZ,
    duration_min    INTEGER DEFAULT 0,
    fee_vnd         INTEGER DEFAULT 0,
    payment_status  TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (payment_status IN ('ACTIVE', 'PAID', 'LOST_CARD_RELEASED', 'CANCELLED')),
    lost_card       BOOLEAN DEFAULT FALSE,
    notes           TEXT DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_parking_sessions_card ON public.parking_sessions (card_id);
CREATE INDEX IF NOT EXISTS idx_parking_sessions_entry_plate ON public.parking_sessions (entry_plate);
CREATE INDEX IF NOT EXISTS idx_parking_sessions_entry_time ON public.parking_sessions (entry_time DESC);

-- 2. Bảng giám sát trạng thái 4 ô đỗ & khoảng cách siêu âm HC-SR04 (slot_monitoring)
CREATE TABLE IF NOT EXISTS public.slot_monitoring (
    slot_id         TEXT PRIMARY KEY CHECK (slot_id IN ('A1', 'A2', 'B1', 'B2')),
    status          TEXT NOT NULL DEFAULT 'FREE' CHECK (status IN ('FREE', 'OCCUPIED', 'RESERVED', 'LOCKED')),
    is_locked       BOOLEAN NOT NULL DEFAULT FALSE,
    distance_cm     NUMERIC(6,1) DEFAULT 340.0,
    active_card_id  TEXT,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.slot_monitoring (slot_id, status, is_locked, distance_cm) VALUES
    ('A1', 'FREE', FALSE, 340.0),
    ('A2', 'FREE', FALSE, 340.0),
    ('B1', 'FREE', FALSE, 340.0),
    ('B2', 'FREE', FALSE, 340.0)
ON CONFLICT (slot_id) DO NOTHING;

-- 3. Bảng nhật ký sự cố khẩn cấp (emergency_logs)
CREATE TABLE IF NOT EXISTS public.emergency_logs (
    log_id          BIGSERIAL PRIMARY KEY,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    event_type      TEXT NOT NULL, -- FIRE | GAS | FLOOD_L1 | FLOOD_L2 | IMPACT | DARK | RESOLVED
    cause           TEXT DEFAULT '',
    mq2_value       INTEGER,
    temp_c          NUMERIC(5,1),
    humidity_pct    NUMERIC(5,1),
    water_level_cm  NUMERIC(5,1),
    lux_value       NUMERIC(7,1),
    impact_g        NUMERIC(5,2),
    tilt_deg        NUMERIC(5,1),
    resolution      TEXT DEFAULT 'ACTIVE'
);

CREATE INDEX IF NOT EXISTS idx_emergency_logs_time ON public.emergency_logs (occurred_at DESC);

-- 4. Bảng cấu hình tham số hệ thống (system_configs - W14)
CREATE TABLE IF NOT EXISTS public.system_configs (
    config_key      TEXT PRIMARY KEY,
    config_value    TEXT NOT NULL,
    description     TEXT DEFAULT '',
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.system_configs (config_key, config_value, description) VALUES
    ('fee_per_hour',   '25000', 'Đơn giá gửi xe mỗi khối 60 phút (VNĐ)'),
    ('free_minutes',   '10',    'Thời gian ân hạn miễn phí (phút)'),
    ('mq2_threshold',  '500',   'Ngưỡng cảnh báo khí/khói MQ-2 (ADC)'),
    ('temp_fire_c',    '55',    'Ngưỡng nhiệt độ xác nhận cháy thật Sensor Fusion (°C)'),
    ('flood_l1_cm',    '20',    'Ngưỡng ngập Cấp 1 tự bật bơm thoát nước (cm)'),
    ('flood_l2_cm',    '45',    'Ngưỡng ngập Cấp 2 khóa vào mở ra (cm)'),
    ('lux_threshold',  '20',    'Ngưỡng hầm tối tự bật đèn khẩn cấp (lux)')
ON CONFLICT (config_key) DO NOTHING;

-- 5. Bảng kết quả nhận dạng & đối chiếu biển số AI (recognition_checks - W17 & W18)
CREATE TABLE IF NOT EXISTS public.recognition_checks (
    check_id        BIGSERIAL PRIMARY KEY,
    request_id      TEXT DEFAULT '',
    session_id      TEXT,
    card_id         TEXT DEFAULT '',
    direction       TEXT NOT NULL CHECK (direction IN ('ENTRY', 'EXIT', 'IMPACT')),
    plate_formatted TEXT DEFAULT '',
    plate_clean     TEXT DEFAULT '',
    confidence      NUMERIC(5,4) DEFAULT 0.0,
    matched         BOOLEAN,
    edit_distance   INTEGER,
    checked_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recognition_checks_time ON public.recognition_checks (checked_at DESC);

-- Bật quyền đọc/ghi qua REST API cho môi trường demo học thuật
-- (Với môi trường production nên siết chặt RLS theo JWT auth)
ALTER TABLE public.parking_sessions   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.slot_monitoring    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_logs     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_configs     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recognition_checks ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['parking_sessions','slot_monitoring','emergency_logs','system_configs','recognition_checks']
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS "demo_allow_all" ON public.%I;', tbl);
        EXECUTE format('CREATE POLICY "demo_allow_all" ON public.%I FOR ALL USING (true) WITH CHECK (true);', tbl);
    END LOOP;
END $$;
