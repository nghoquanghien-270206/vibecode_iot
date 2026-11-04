import { state, subscribeState, SlotId, ParkingSession, addLog } from './state';
import { initMQTT, dispatchNFCTap, dispatchResetEmergency, dispatchTestFire, dispatchTestGas } from './mqttClient';
import { CityParking3D } from './scene3d';
import { parkingController } from './parkingController';
import { soundFx } from './audio';

document.addEventListener('DOMContentLoaded', () => {
  // 1. Khởi tạo Không gian 3D Thành phố
  const container = document.getElementById('webgl-container')!;
  const city3D = new CityParking3D(container);

  // 1.1 Đăng ký sự kiện tương tác trực tiếp 3D (Click máy cấp thẻ & trụ trả thẻ cabin)
  city3D.onDispenserClick = () => {
    const cardId = (document.getElementById('nfc-card-id') as HTMLInputElement)?.value.trim() || 'CARD_VIP_01';
    dispatchNFCTap(cardId);
  };

  city3D.onExitPostClick = () => {
    parkingController.tapNfcCardAtExit();
  };

  // 2. Khởi tạo kết nối MQTT lắng nghe vi điều khiển ESP32
  initMQTT();

  // Biến lưu slot được chọn để xuất bãi
  let selectedExitSlot: SlotId = 'A1';

  // ==========================================
  // 3. CHUYỂN ĐỔI CHẾ ĐỘ (MÔ PHỎNG vs PHẦN CỨNG)
  // ==========================================
  const btnModeSim = document.getElementById('btn-mode-sim')!;
  const btnModeHw = document.getElementById('btn-mode-hw')!;
  const consoleModeMeta = document.getElementById('console-mode-meta')!;

  btnModeSim.addEventListener('click', () => {
    if (state.activeVehicles.length || state.emergency) { addLog('SYS', 'Chỉ đổi chế độ khi chưa có xe và không báo động. Tải lại trang để bắt đầu phiên mới.', 'WARNING'); return; }
    state.mode = 'SIMULATION';
    btnModeSim.classList.add('active');
    btnModeHw.classList.remove('active');
    consoleModeMeta.textContent = 'Chế độ: Mô phỏng nội bộ (Internal Simulation)';
    addLog('SYS', 'Đã chuyển sang chế độ MÔ PHỎNG NỘI BỘ (Chạy độc lập không cần ESP32).', 'INFO');
  });

  btnModeHw.addEventListener('click', () => {
    if (state.activeVehicles.length || state.emergency) { addLog('SYS', 'Chỉ đổi chế độ khi chưa có xe và không báo động. Tải lại trang để bắt đầu phiên mới.', 'WARNING'); return; }
    state.mode = 'HARDWARE';
    btnModeHw.classList.add('active');
    btnModeSim.classList.remove('active');
    consoleModeMeta.textContent = 'Chế độ: Đồng bộ Phần cứng ESP32 qua MQTT EMQX';
    addLog('SYS', 'Đã chuyển sang chế độ ĐỒNG BỘ PHẦN CỨNG ESP32 (Lắng nghe & gửi lệnh MQTT).', 'INFO');
  });

  btnModeHw.classList.add('active');
  btnModeSim.classList.remove('active');
  consoleModeMeta.textContent = 'Đồng bộ ESP32 — chờ telemetry từ mạch Wokwi';

  // ==========================================
  // 4. CHUYỂN GÓC NHÌN CAMERA 3D & DEBUG QUỸ ĐẠO
  // ==========================================
  const camBtns = document.querySelectorAll('.cam-btn[data-view]');
  camBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      camBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const viewType = (btn as HTMLElement).dataset.view as 'isometric' | 'dispenser' | 'cabin' | 'top' | 'gate' | 'entry_rear' | 'exit_rear';
      city3D.setViewPreset(viewType);
    });
  });

  const btnToggleDebug = document.getElementById('btn-toggle-debug');
  const triggerDebugToggle = () => {
    const isDebug = city3D.toggleDebugMode();
    btnToggleDebug?.classList.toggle('active', isDebug);
    addLog('SYS', `Chế độ Debug Quỹ đạo & Footprint: ${isDebug ? 'BẬT' : 'TẮT'}`, 'INFO');
  };

  btnToggleDebug?.addEventListener('click', triggerDebugToggle);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'd' || e.key === 'D') {
      if ((e.target as HTMLElement)?.tagName !== 'INPUT') {
        triggerDebugToggle();
      }
    }
  });

  // ==========================================
  // 5. QUY TRÌNH XE VÀO BÃI (CHECK-IN)
  // ==========================================
  const nfcInput = document.getElementById('nfc-card-id') as HTMLInputElement;
  const cardPreviewNum = document.getElementById('preview-card-num')!;
  const btnCarApproach = document.getElementById('btn-car-approach') as HTMLButtonElement;
  const btnTapNfc = document.getElementById('btn-tap-nfc') as HTMLButtonElement;

  nfcInput.addEventListener('input', () => {
    cardPreviewNum.textContent = nfcInput.value.trim() || 'CARD_VIP_01';
  });

  // Preset thẻ nhanh (Chỉ chọn mã thẻ, KHÔNG tự động cho xe chạy hay quẹt)
  document.querySelectorAll('.chip-preset').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.chip-preset').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      const card = (chip as HTMLElement).dataset.card!;
      nfcInput.value = card;
      cardPreviewNum.textContent = card;
    });
  });

  // BƯỚC 1: Cho xe đến cổng
  btnCarApproach.addEventListener('click', () => {
    const cardId = nfcInput.value.trim() || 'CARD_VIP_01';
    parkingController.requestCarApproach(cardId);
  });

  // BƯỚC 2: Quẹt thẻ vào (Chỉ bấm được khi xe đã dừng trước vạch STOP)
  btnTapNfc.addEventListener('click', () => {
    const cardId = nfcInput.value.trim() || 'CARD_VIP_01';
    dispatchNFCTap(cardId);
  });

  // ==========================================
  // 6. QUY TRÌNH XE XUẤT BÃI (CHECK-OUT)
  // ==========================================
  const slotButtons = document.querySelectorAll('.btn-slot-select');
  const btnCarExit = document.getElementById('btn-car-exit') as HTMLButtonElement;
  const btnTapExit = document.getElementById('btn-tap-exit') as HTMLButtonElement;
  const btnConfirmPayment = document.getElementById('btn-confirm-payment') as HTMLButtonElement;

  slotButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      slotButtons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      selectedExitSlot = (btn as HTMLElement).dataset.slot as SlotId;
      updateExitControls();
    });
  });

  // BƯỚC 3: Cho xe ra cổng
  btnCarExit.addEventListener('click', () => {
    parkingController.requestCarExit(selectedExitSlot);
  });

  // BƯỚC 4: Quẹt thẻ ra & thanh toán
  btnTapExit.addEventListener('click', () => {
    parkingController.tapNfcCardAtExit();
  });

  // BƯỚC 5: Xác nhận thu tiền (Mở Barie)
  btnConfirmPayment?.addEventListener('click', () => {
    parkingController.confirmPayment();
  });

  // ==========================================
  // 7. KIỂM THỬ KHẨN CẤP & ÂM THANH
  // ==========================================
  document.getElementById('btn-test-fire')?.addEventListener('click', () => {
    dispatchTestFire();
  });

  document.getElementById('btn-test-gas')?.addEventListener('click', () => {
    dispatchTestGas();
  });

  document.getElementById('btn-cancel-alarm')?.addEventListener('click', () => {
    dispatchResetEmergency();
  });

  document.getElementById('btn-banner-reset')?.addEventListener('click', () => {
    dispatchResetEmergency();
  });

  const btnToggleSound = document.getElementById('btn-toggle-sound')!;
  const soundLabel = document.getElementById('sound-label')!;
  btnToggleSound.addEventListener('click', () => {
    const isMuted = soundFx.toggleMute();
    soundLabel.textContent = isMuted ? 'Còi: Tắt' : 'Còi: Bật';
    btnToggleSound.style.opacity = isMuted ? '0.6' : '1.0';
    addLog('SYS', `Âm thanh Web Audio: ${isMuted ? 'ĐÃ TẮT' : 'ĐÃ BẬT'}`, 'INFO');
  });

  function updateExitControls() {
    const isSlotOccupied = (state.slots[selectedExitSlot] === 'OCCUPIED');
    const isParkedVehicleReady = state.activeVehicles.some(
      (v) => v.targetSlot === selectedExitSlot && v.phase === 'PARKED'
    );
    btnCarExit.disabled = !isSlotOccupied || !isParkedVehicleReady || state.emergency;
  }

  // ==========================================
  // 8. ĐỒNG BỘ TRẠNG THÁI GIAO DIỆN (STATE SUBSCRIBER)
  // ==========================================
  subscribeState((curState) => {
    // 1. Chỉ dẫn tiến trình hiện tại
    const stepInstruction = document.getElementById('step-instruction')!;
    stepInstruction.textContent = curState.currentStepDescription;

    // 2. Chỗ trống
    const valSlots = document.getElementById('val-slots')!;
    const dotSlots = document.getElementById('dot-slots')!;
    if (curState.freeSlots === 0) {
      valSlots.textContent = 'BÃI ĐÃ ĐẦY (0/4)';
      dotSlots.className = 'status-indicator ind-red';
    } else {
      valSlots.textContent = `${curState.freeSlots} / ${curState.totalSlots} KHẢ DỤNG`;
      dotSlots.className = 'status-indicator ind-green';
    }

    // 3. Cổng Barie (Hiển thị góc thực tế)
    const valGate = document.getElementById('val-gate')!;
    const dotGate = document.getElementById('dot-gate')!;
    const angleRounded = Math.round(curState.barrierCurrentAngle);

    if (curState.emergency) {
      valGate.textContent = `🚨 KHẨN CẤP (${angleRounded}°)`;
      dotGate.className = 'status-indicator ind-red';
    } else if (curState.barrierState === 'OPENING') {
      valGate.textContent = `ĐANG MỞ (${angleRounded}°)`;
      dotGate.className = 'status-indicator ind-amber';
    } else if (curState.barrierState === 'OPEN') {
      valGate.textContent = `MỞ (${angleRounded}°)`;
      dotGate.className = 'status-indicator ind-green';
    } else if (curState.barrierState === 'CLOSING') {
      valGate.textContent = `ĐANG ĐÓNG (${angleRounded}°)`;
      dotGate.className = 'status-indicator ind-amber';
    } else {
      valGate.textContent = `ĐÓNG (${angleRounded}°)`;
      dotGate.className = 'status-indicator ind-slate';
    }

    // 4. Cảm biến khí gas / khói MQ-2
    const valMq2 = document.getElementById('val-mq2')!;
    const dotMq2 = document.getElementById('dot-mq2')!;
    valMq2.textContent = `${curState.mq2Value} ADC`;
    if (curState.mq2Value >= 500) {
      dotMq2.className = 'status-indicator ind-red';
    } else {
      dotMq2.className = 'status-indicator ind-slate';
    }

    // 5. Kết nối Broker EMQX
    const brokerDot = document.getElementById('broker-dot')!;
    const brokerText = document.getElementById('broker-text')!;
    if (curState.brokerConnected) {
      brokerDot.className = 'conn-dot online';
      brokerText.textContent = 'EMQX Online';
    } else {
      brokerDot.className = 'conn-dot';
      brokerText.textContent = 'EMQX Offline';
    }

    // 6. Kết nối Phần cứng ESP32
    const hwDot = document.getElementById('hw-dot')!;
    const hwText = document.getElementById('hw-text')!;
    if (curState.isHardwareActive) {
      hwDot.className = 'conn-dot online';
      if (curState.isHardwareSlow) {
        hwDot.className = 'conn-dot slow';
        hwText.textContent = 'ESP32 chậm phản hồi (>4.5s)';
        hwText.style.color = '#f59e0b';
      } else {
          hwText.textContent = 'ESP32 Online';
        hwText.style.color = '#10b981';
      }
      return;
      hwText.style.color = '#10b981';
    } else {
      hwDot.className = 'conn-dot';
      hwText.textContent = curState.brokerConnected ? 'ESP32 chưa phản hồi' : 'ESP32 mất kết nối';
      hwText.style.color = '#ef4444';
    }

    // 7. Banner Cảnh báo Khẩn cấp
    const banner = document.getElementById('emergency-banner')!;
    const bannerCause = document.getElementById('banner-cause')!;
    if (curState.emergency) {
      banner.classList.remove('hidden');
      bannerCause.textContent = curState.emergencyReason || 'Thanh chắn Barie đã tự động cưỡng chế mở 90° để xe di tản.';
    } else {
      banner.classList.add('hidden');
    }

    // 8. Quản lý trạng thái nút bấm quy trình (Flow State Machine Buttons)
    const hasCarWaitingAtGate = curState.activeVehicles.some((v) => v.phase === 'WAITING_FOR_NFC');
    const isCarApproaching = curState.activeVehicles.some((v) => v.phase === 'APPROACHING_GATE');
    btnCarApproach.disabled = hasCarWaitingAtGate || isCarApproaching || curState.emergency;
    const isDispensing = curState.dispenserState.status === 'PRESSING' || curState.dispenserState.status === 'DISPENSING';
    btnTapNfc.disabled = !hasCarWaitingAtGate || curState.emergency || isDispensing;

    const hasCarWaitingAtExit = curState.activeVehicles.some((v) => v.phase === 'WAITING_EXIT_NFC');
    const isExitApproved = curState.exitTotemState.status === 'APPROVED';
    const isWaitingPayment = curState.exitTotemState.status === 'WAITING_PAYMENT';
    btnTapExit.disabled = !hasCarWaitingAtExit || curState.emergency || isExitApproved || isWaitingPayment;
    if (btnConfirmPayment) {
      btnConfirmPayment.disabled = !isWaitingPayment || curState.emergency;
    }

    // Cập nhật trạng thái các slot buttons
    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((slotId) => {
      const tag = document.getElementById(`tag-${slotId}`);
      const btn = document.querySelector(`.btn-slot-select[data-slot="${slotId}"]`);
      if (tag && btn) {
        const isOccupied = (curState.slots[slotId] === 'OCCUPIED');
        const isApproaching = (curState.slots[slotId] === 'APPROACHING');
        if (isOccupied) {
          tag.textContent = 'Có xe';
          btn.classList.add('has-car');
        } else if (isApproaching) {
          tag.textContent = 'Đang vào';
          btn.classList.remove('has-car');
        } else {
          tag.textContent = 'Trống';
          btn.classList.remove('has-car');
        }
      }
    });

    updateExitControls();

    // 9. Danh sách phiên gửi xe
    renderSessions(curState.activeSessions);

    // 10. Console Logs
    renderTerminalLogs(curState.logs);
  });
});

function renderSessions(sessions: ParkingSession[]) {
  const container = document.getElementById('session-list')!;
  if (sessions.length === 0) {
    container.innerHTML = '<div class="empty-state">Chưa có lượt xe gửi trong bãi.</div>';
    return;
  }

  container.innerHTML = sessions
    .slice(-5)
    .reverse()
    .map((s) => {
      const isCompleted = (s.status === 'COMPLETED');
      const timeStr = new Date(s.entryTime).toLocaleTimeString('vi-VN');
      const now = isCompleted ? (s.exitTime || Date.now()) : Date.now();
      const durationMin = Math.max(0, Math.floor((now - s.entryTime) / 60000));
      const fee = s.fee;

      return `
        <div class="session-row">
          <div>
            <div class="session-id">${s.cardId} (Ô ${s.slotId})</div>
            <div style="color: #64748b; font-size: 10px;">Vào: ${timeStr} • ${durationMin} phút</div>
          </div>
          <div style="text-align: right;">
            <div class="session-amount">${fee.toLocaleString('vi-VN')} đ</div>
            <span style="font-size: 9px; color: ${isCompleted ? '#64748b' : '#10b981'}">
              ${isCompleted ? 'Đã xuất bãi' : '● Đang đỗ'}
            </span>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderTerminalLogs(logs: any[]) {
  const container = document.getElementById('terminal-logs')!;
  container.innerHTML = logs
    .slice(0, 10)
    .map((l) => `
      <div class="stream-row">
        <span class="stream-time">${l.time}</span>
        <span class="stream-tag ${l.status}">[${l.type}]</span>
        <span class="stream-msg">${l.message}</span>
      </div>
    `)
    .join('');
}
