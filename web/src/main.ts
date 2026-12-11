import { state, subscribeState, SlotId, ParkingSession, addLog } from './state';
import {
  initMQTT,
  dispatchNFCTap,
  dispatchResetEmergency,
  dispatchTestFire,
  dispatchTestGas,
  dispatchTestFlood,
  dispatchTestImpact,
  dispatchTestDark,
  dispatchToggleSlotLock,
  dispatchToggleRelay
} from './mqttClient';
import { CityParking3D } from './scene3d';
import { parkingController } from './parkingController';
import { soundFx } from './audio';

document.addEventListener('DOMContentLoaded', () => {
  // 1. Khởi tạo Không gian 3D Thành phố
  const container = document.getElementById('webgl-container')!;
  const city3D = new CityParking3D(container);

  // 1.1 Đăng ký sự kiện tương tác trực tiếp 3D (CHỈ hoạt động ở chế độ Mô phỏng nội bộ)
  city3D.onDispenserClick = () => {
    if (state.mode !== 'SIMULATION') return;
    dispatchNFCTap();
  };

  city3D.onExitPostClick = () => {
    if (state.mode !== 'SIMULATION') return;
    parkingController.tapNfcCardAtExit();
  };

  // 2. Khởi tạo kết nối MQTT lắng nghe vi điều khiển ESP32
  initMQTT();

  // Biến lưu slot được chọn để xuất bãi / khóa bảo trì
  let selectedExitSlot: SlotId = 'A1';

  // ==========================================
  // 3. CHUYỂN ĐỔI CHẾ ĐỘ (MÔ PHỎNG vs PHẦN CỨNG)
  // ==========================================
  const btnModeSim = document.getElementById('btn-mode-sim')!;
  const btnModeHw = document.getElementById('btn-mode-hw')!;
  const consoleModeMeta = document.getElementById('console-mode-meta')!;
  const simTestButtons = document.getElementById('sim-test-buttons');
  const hwWokwiHint = document.getElementById('hw-wokwi-hint');
  const hwEntryGuide = document.getElementById('hw-entry-guide');
  const simCheckinSection = document.getElementById('sim-checkin-section');
  const simCheckoutActions = document.getElementById('sim-checkout-actions');
  const btnCancelAlarm = document.getElementById('btn-cancel-alarm') as HTMLButtonElement | null;
  const btnBannerReset = document.getElementById('btn-banner-reset') as HTMLButtonElement | null;
  const btnCarApproachLabel = document.getElementById('btn-car-approach-label');
  const btnCarExitLabel = document.getElementById('btn-car-exit-label');
  const relayBtns = [
    document.getElementById('relay-pill-r2') as HTMLButtonElement | null,
    document.getElementById('relay-pill-r3') as HTMLButtonElement | null,
    document.getElementById('relay-pill-r4') as HTMLButtonElement | null
  ];

  const syncModeTestVisibility = () => {
    const isSim = state.mode === 'SIMULATION';
    if (simTestButtons) simTestButtons.style.display = isSim ? 'block' : 'none';
    if (hwWokwiHint) hwWokwiHint.style.display = isSim ? 'none' : 'block';
    if (hwEntryGuide) hwEntryGuide.style.display = isSim ? 'none' : 'block';
    if (simCheckinSection) simCheckinSection.style.display = isSim ? 'block' : 'none';
    if (simCheckoutActions) simCheckoutActions.style.display = isSim ? 'flex' : 'none';
    if (btnCancelAlarm) btnCancelAlarm.style.display = isSim ? 'inline-flex' : 'none';
    if (btnBannerReset) btnBannerReset.style.display = isSim ? 'inline-flex' : 'none';
    if (btnCarApproachLabel) {
      btnCarApproachLabel.textContent = isSim ? '1. Cho xe đến cổng' : 'Cho xe vào trước cổng vào';
    }
    if (btnCarExitLabel) {
      btnCarExitLabel.textContent = isSim ? '3. Cho xe ra cổng' : 'Cho xe ra trước cổng ra';
    }
    relayBtns.forEach((btn) => {
      if (!btn) return;
      btn.disabled = !isSim;
      btn.style.cursor = isSim ? 'pointer' : 'default';
      btn.title = isSim
        ? 'Click để bật/tắt Relay trong chế độ mô phỏng nội bộ'
        : 'Trạng thái đồng bộ trực tiếp từ ESP32 (điều khiển trên Wokwi / Node-RED)';
    });
  };

  btnModeSim.addEventListener('click', () => {
    if (state.activeVehicles.length || state.emergency) {
      addLog('SYS', 'Chỉ đổi chế độ khi chưa có xe và không báo động. Tải lại trang để bắt đầu phiên mới.', 'WARNING');
      return;
    }
    state.mode = 'SIMULATION';
    btnModeSim.classList.add('active');
    btnModeHw.classList.remove('active');
    syncModeTestVisibility();
    consoleModeMeta.textContent = 'Chế độ: Mô phỏng nội bộ (Internal Simulation)';
    addLog('SYS', 'Đã chuyển sang chế độ MÔ PHỎNG NỘI BỘ (Chạy độc lập không cần ESP32).', 'INFO');
  });

  btnModeHw.addEventListener('click', () => {
    if (state.activeVehicles.length || state.emergency) {
      addLog('SYS', 'Chỉ đổi chế độ khi chưa có xe và không báo động. Tải lại trang để bắt đầu phiên mới.', 'WARNING');
      return;
    }
    state.mode = 'HARDWARE';
    btnModeHw.classList.add('active');
    btnModeSim.classList.remove('active');
    syncModeTestVisibility();
    consoleModeMeta.textContent = 'Chế độ: Đồng bộ Phần cứng ESP32 qua MQTT EMQX';
    addLog('SYS', 'Đã chuyển sang chế độ ĐỒNG BỘ PHẦN CỨNG ESP32 (Lắng nghe & gửi lệnh MQTT).', 'INFO');
  });

  btnModeHw.classList.add('active');
  btnModeSim.classList.remove('active');
  syncModeTestVisibility();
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
    parkingController.requestCarApproach();
  });

  // BƯỚC 2: Lấy thẻ RFID tại máy cấp thẻ (Chỉ bấm được khi xe đã dừng trước vạch STOP)
  btnTapNfc.addEventListener('click', () => {
    dispatchNFCTap();
  });

  // ==========================================
  // 6. QUY TRÌNH XE XUẤT BÃI (CHECK-OUT) & KHÓA BẢO TRÌ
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

  // Khóa / Mở khóa bảo trì ô đỗ đang chọn (W05 / K24)
  document.getElementById('btn-toggle-lock-slot')?.addEventListener('click', () => {
    dispatchToggleSlotLock(selectedExitSlot);
  });

  // ==========================================
  // 7. KIỂM THỬ KHẨN CẤP, CONTROL OUTPUT & ÂM THANH
  // ==========================================
  document.getElementById('btn-test-fire')?.addEventListener('click', () => {
    dispatchTestFire();
  });

  document.getElementById('btn-test-gas')?.addEventListener('click', () => {
    dispatchTestGas();
  });

  document.getElementById('btn-test-flood')?.addEventListener('click', () => {
    dispatchTestFlood(2);
  });

  document.getElementById('btn-test-impact')?.addEventListener('click', () => {
    dispatchTestImpact();
  });

  document.getElementById('btn-test-dark')?.addEventListener('click', () => {
    dispatchTestDark();
  });

  document.getElementById('relay-pill-r2')?.addEventListener('click', () => {
    if (state.mode !== 'SIMULATION') return;
    dispatchToggleRelay('FAN');
  });

  document.getElementById('relay-pill-r3')?.addEventListener('click', () => {
    if (state.mode !== 'SIMULATION') return;
    dispatchToggleRelay('DRAIN');
  });

  document.getElementById('relay-pill-r4')?.addEventListener('click', () => {
    if (state.mode !== 'SIMULATION') return;
    dispatchToggleRelay('LIGHT');
  });

  document.getElementById('btn-cancel-alarm')?.addEventListener('click', () => {
    if (state.mode !== 'SIMULATION') return;
    dispatchResetEmergency();
  });

  document.getElementById('btn-banner-reset')?.addEventListener('click', () => {
    if (state.mode !== 'SIMULATION') return;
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
    const blockedByEmergency = state.impactAlert || (state.emergency && state.floodLevel < 2);
    btnCarExit.disabled = !isSlotOccupied || !isParkedVehicleReady || blockedByEmergency;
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
      valSlots.textContent = `ĐẦY (0/${curState.totalSlots})`;
      dotSlots.className = 'status-indicator ind-red';
    } else {
      valSlots.textContent = curState.inTransitCount > 0
        ? `${curState.freeSlots} / ${curState.totalSlots} (${curState.inTransitCount} tìm ô)`
        : `${curState.freeSlots} / ${curState.totalSlots}`;
      dotSlots.className = 'status-indicator ind-green';
    }

    // 3. Hai Cổng Barie độc lập (Vào / Ra)
    const valGate = document.getElementById('val-gate')!;
    const dotGate = document.getElementById('dot-gate')!;
    const inDeg = Math.round(curState.barrierInAngle);
    const outDeg = Math.round(curState.barrierOutAngle);

    if (curState.impactAlert) {
      valGate.textContent = `💥 KHÓA (${inDeg}°/${outDeg}°)`;
      dotGate.className = 'status-indicator ind-red';
    } else if (curState.emergency) {
      valGate.textContent = `🚨 ${inDeg}° / ${outDeg}°`;
      dotGate.className = 'status-indicator ind-red';
    } else if (
      curState.barrierInState === 'OPENING' ||
      curState.barrierOutState === 'OPENING' ||
      curState.barrierInState === 'CLOSING' ||
      curState.barrierOutState === 'CLOSING'
    ) {
      valGate.textContent = `V:${inDeg}° R:${outDeg}°`;
      dotGate.className = 'status-indicator ind-amber';
    } else if (inDeg >= 85 || outDeg >= 85) {
      valGate.textContent = `V:${inDeg}° R:${outDeg}°`;
      dotGate.className = 'status-indicator ind-green';
    } else {
      valGate.textContent = `V:${inDeg}° R:${outDeg}°`;
      dotGate.className = 'status-indicator ind-slate';
    }

    // 4. Cảm biến MQ-2, DHT22, Mực nước US-W & Ánh sáng LDR
    const valMq2 = document.getElementById('val-mq2')!;
    const dotMq2 = document.getElementById('dot-mq2')!;
    valMq2.textContent = `${curState.mq2Value} ppm`;
    if (curState.fireAlert) {
      dotMq2.className = 'status-indicator ind-red';
    } else if (curState.gasAlert || curState.mq2Value >= 500) {
      dotMq2.className = 'status-indicator ind-amber';
    } else {
      dotMq2.className = 'status-indicator ind-slate';
    }

    const valDht = document.getElementById('val-dht');
    const dotDht = document.getElementById('dot-dht');
    if (valDht && dotDht) {
      valDht.textContent = `${curState.tempC.toFixed(1)}°C`;
      dotDht.className =
        curState.tempC >= 55
          ? 'status-indicator ind-red'
          : curState.tempC >= 45
            ? 'status-indicator ind-amber'
            : 'status-indicator ind-slate';
    }

    const valWater = document.getElementById('val-water');
    const dotWater = document.getElementById('dot-water');
    if (valWater && dotWater) {
      valWater.textContent = `${Math.round(curState.waterLevelCm)} cm`;
      dotWater.className =
        curState.floodLevel >= 2
          ? 'status-indicator ind-red'
          : curState.floodLevel === 1
            ? 'status-indicator ind-amber'
            : 'status-indicator ind-slate';
    }

    const valLux = document.getElementById('val-lux');
    const dotLux = document.getElementById('dot-lux');
    if (valLux && dotLux) {
      valLux.textContent = `${Math.round(curState.lux)} lx`;
      dotLux.className = curState.darkAlert ? 'status-indicator ind-amber' : 'status-indicator ind-slate';
    }

    const valMpu = document.getElementById('val-mpu');
    const dotMpu = document.getElementById('dot-mpu');
    if (valMpu && dotMpu) {
      valMpu.textContent = `${curState.impactG.toFixed(1)}g/${Math.round(curState.tiltDeg)}°`;
      dotMpu.className = curState.impactAlert ? 'status-indicator ind-red' : 'status-indicator ind-slate';
    }

    const valGateUs = document.getElementById('val-gate-us');
    const dotGateUs = document.getElementById('dot-gate-us');
    if (valGateUs && dotGateUs) {
      const gs = curState.gateSensors;
      if (gs.inObstacle && gs.outObstacle) {
        valGateUs.textContent = 'Cản V+R';
        dotGateUs.className = 'status-indicator ind-red';
      } else if (gs.inObstacle) {
        valGateUs.textContent = `Cản Vào`;
        dotGateUs.className = 'status-indicator ind-amber';
      } else if (gs.outObstacle) {
        valGateUs.textContent = `Cản Ra`;
        dotGateUs.className = 'status-indicator ind-amber';
      } else {
        valGateUs.textContent = 'Trống';
        dotGateUs.className = 'status-indicator ind-green';
      }
    }

    // 4B. Cập nhật trạng thái 4 Relay Control Output & COMMAND_ACK
    const updateRelayPill = (id: string, active: boolean, activeClass: string) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.remove('active-danger', 'active-warn', 'active-info', 'active-success');
      if (active) el.classList.add(activeClass);
      const span = el.querySelector('span');
      if (span) span.textContent = active ? 'ON' : 'OFF';
    };
    updateRelayPill('relay-pill-r1', curState.relays.firePump || curState.sprinklerActive, 'active-danger');
    updateRelayPill('relay-pill-r2', curState.relays.fan, 'active-warn');
    updateRelayPill('relay-pill-r3', curState.relays.drainPump, 'active-info');
    updateRelayPill('relay-pill-r4', curState.relays.emgLight, 'active-success');

    const ackBar = document.getElementById('ack-status-bar');
    if (ackBar && curState.lastControlAck) {
      const prefix = curState.lastControlAck.accepted ? '✅' : '⛔';
      ackBar.textContent = `ACK ${prefix} ${curState.lastControlAck.command}: ${curState.lastControlAck.reason}`;
      ackBar.style.color = curState.lastControlAck.accepted ? '#10b981' : '#f59e0b';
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

    // 6. Kết nối Phần cứng ESP32 (ĐÃ FIX LỖI return; SỚM BỎ QUA CẬP NHẬT UI!)
    const hwDot = document.getElementById('hw-dot')!;
    const hwText = document.getElementById('hw-text')!;
    if (curState.isHardwareActive) {
      if (curState.isHardwareSlow) {
        hwDot.className = 'conn-dot slow';
        hwText.textContent = 'ESP32 chậm (>4.5s)';
        hwText.style.color = '#f59e0b';
      } else {
        hwDot.className = 'conn-dot online';
        hwText.textContent = 'ESP32 Online';
        hwText.style.color = '#10b981';
      }
    } else {
      hwDot.className = 'conn-dot';
      hwText.textContent = curState.brokerConnected ? 'ESP32 chưa phản hồi' : 'ESP32 mất kết nối';
      hwText.style.color = '#ef4444';
    }

    // 7. Banner Cảnh báo Khẩn cấp & Cảnh báo sớm (Cháy / Ngập L1-L2 / Va chạm / Khí thải / Hầm tối)
    const banner = document.getElementById('emergency-banner')!;
    const bannerCause = document.getElementById('banner-cause')!;
    const bannerTitle = banner.querySelector('.banner-title');
    const hasAnyWarning = curState.emergency || curState.gasAlert || curState.floodLevel === 1 || curState.darkAlert;
    if (hasAnyWarning) {
      banner.classList.remove('hidden');
      if (bannerTitle) {
        if (curState.fireAlert) bannerTitle.textContent = 'CẢNH BÁO CHÁY THẬT KHẨN CẤP (R1)';
        else if (curState.floodLevel >= 2) bannerTitle.textContent = 'CẢNH BÁO NGẬP LỤT HẦM CẤP 2 (R3)';
        else if (curState.impactAlert) bannerTitle.textContent = 'CẢNH BÁO VA CHẠM TRỤ BARIE (MPU6050)';
        else if (curState.gasAlert) bannerTitle.textContent = 'CẢNH BÁO KHÍ THẢI / GAS CAO (R2)';
        else if (curState.floodLevel === 1) bannerTitle.textContent = 'CẢNH BÁO NGẬP NHẸ CẤP 1 (R3)';
        else bannerTitle.textContent = 'CẢNH BÁO MẤT CHIẾU SÁNG HẦM TỐI (R4)';
      }
      if (curState.emergency) {
        bannerCause.textContent = curState.emergencyReason || 'Hệ thống đã kích hoạt bảo vệ khẩn cấp tại chỗ.';
      } else if (curState.gasAlert) {
        bannerCause.textContent = `MQ-2=${curState.mq2Value}, T=${curState.tempC.toFixed(1)}°C: Đang bật Quạt hút R2 (KHÔNG phun nước).`;
      } else if (curState.floodLevel === 1) {
        bannerCause.textContent = `Mực nước hố ga ${Math.round(curState.waterLevelCm)} cm (≥20 cm): Đang chạy Bơm thoát nước R3.`;
      } else {
        bannerCause.textContent = `Độ rọi ${Math.round(curState.lux)} lux (<20 lux): Đã tự động bật Đèn khẩn cấp R4.`;
      }
    } else {
      banner.classList.add('hidden');
    }

    // 8. Quản lý trạng thái nút bấm quy trình (Flow State Machine Buttons)
    const hasCarWaitingAtGate = curState.activeVehicles.some((v) => v.phase === 'WAITING_FOR_NFC');
    const isCarApproaching = curState.activeVehicles.some((v) => v.phase === 'APPROACHING_GATE');
    btnCarApproach.disabled = hasCarWaitingAtGate || isCarApproaching || curState.emergency || curState.floodLevel >= 2 || curState.impactAlert;
    const isDispensing =
      curState.dispenserState.status === 'PRESSING' ||
      curState.dispenserState.status === 'DISPENSING' ||
      curState.dispenserState.status === 'CARD_READY';
    btnTapNfc.disabled = !hasCarWaitingAtGate || curState.emergency || isDispensing;

    const hasCarWaitingAtExit = curState.activeVehicles.some((v) => v.phase === 'WAITING_EXIT_NFC');
    const isExitApproved = curState.exitTotemState.status === 'APPROVED';
    const isWaitingPayment = curState.exitTotemState.status === 'WAITING_PAYMENT';
    const exitBlocked = curState.impactAlert || (curState.emergency && curState.floodLevel < 2);
    btnTapExit.disabled = !hasCarWaitingAtExit || exitBlocked || isExitApproved || isWaitingPayment;
    if (btnConfirmPayment) {
      btnConfirmPayment.disabled = !isWaitingPayment || exitBlocked;
    }

    // Cập nhật trạng thái các slot buttons (Có xe / Đang vào / Bảo trì LOCKED / Trống + khoảng cách HC-SR04)
    (['A1', 'A2', 'B1', 'B2'] as SlotId[]).forEach((slotId) => {
      const tag = document.getElementById(`tag-${slotId}`);
      const btn = document.querySelector(`.btn-slot-select[data-slot="${slotId}"]`);
      if (tag && btn) {
        const slotStatus = curState.slots[slotId];
        const distCm = Math.round(curState.slotDistancesCm[slotId] ?? 340);
        btn.classList.remove('has-car', 'is-locked');
        if (slotStatus === 'OCCUPIED') {
          tag.textContent = `Có xe · ${distCm}cm`;
          btn.classList.add('has-car');
        } else if (slotStatus === 'LOCKED') {
          tag.textContent = `Bảo trì`;
          btn.classList.add('is-locked');
        } else if (slotStatus === 'APPROACHING') {
          tag.textContent = `Đang vào`;
        } else {
          tag.textContent = `Trống · ${distCm}cm`;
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
      const plateBadge = s.entryPlate ? ` • <span style="color:#38bdf8">${s.entryPlate}</span>` : '';

      return `
        <div class="session-row">
          <div>
            <div class="session-id">${s.cardId} (Ô ${s.slotId})${plateBadge}</div>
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

let lastRenderedLogsKey = '';
let hasInitializedLogsScroll = false;

function renderTerminalLogs(logs: any[]) {
  const container = document.getElementById('terminal-logs')!;
  const key = logs.length === 0 ? '0' : `${logs.length}:${logs[0].id}:${logs[logs.length - 1].id}`;
  if (key === lastRenderedLogsKey) return;

  const wasNearBottom =
    !hasInitializedLogsScroll ||
    container.scrollHeight - container.scrollTop - container.clientHeight <= 24;
  const prevScrollTop = container.scrollTop;

  container.innerHTML = logs
    .slice(0, 50)
    .reverse()
    .map((l) => `
      <div class="stream-row">
        <span class="stream-time">${l.time}</span>
        <span class="stream-tag ${l.status}">[${l.type}]</span>
        <span class="stream-msg">${l.message}</span>
      </div>
    `)
    .join('');

  lastRenderedLogsKey = key;
  hasInitializedLogsScroll = true;

  if (wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  } else {
    container.scrollTop = prevScrollTop;
  }
}
