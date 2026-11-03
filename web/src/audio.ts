import { state } from './state';

class SoundEffectsManager {
  private ctx: AudioContext | null = null;
  private sirenOsc1: OscillatorNode | null = null;
  private sirenOsc2: OscillatorNode | null = null;
  private sirenGain: GainNode | null = null;
  private isSirenPlaying = false;

  private initContext() {
    if (!this.ctx && typeof window !== 'undefined') {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
  }

  // Tiếng chimes thành công khi quét thẻ NFC
  public playNfcSuccess() {
    if (state.audioMuted) return;
    this.initContext();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, now); // A5
    osc.frequency.exponentialRampToValueAtTime(1318.51, now + 0.12); // E6

    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start(now);
    osc.stop(now + 0.3);
  }

  // Tiếng buzzer từ chối khi bãi xe đã đầy
  public playNfcReject() {
    if (state.audioMuted) return;
    this.initContext();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.setValueAtTime(180, now + 0.12);

    gain.gain.setValueAtTime(0.2, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start(now);
    osc.stop(now + 0.3);
  }

  // Tiếng bíp cảnh báo khi Barie bắt đầu nâng/hạ
  public playGateBeep() {
    if (state.audioMuted) return;
    this.initContext();
    if (!this.ctx) return;

    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(1046.5, now); // C6
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start(now);
    osc.stop(now + 0.09);
  }

  // Bật còi hú báo cháy khẩn cấp (Emergency Siren)
  public startEmergencySiren() {
    if (this.isSirenPlaying) return;
    this.initContext();
    if (!this.ctx) return;

    this.isSirenPlaying = true;
    const now = this.ctx.currentTime;

    this.sirenOsc1 = this.ctx.createOscillator();
    this.sirenOsc2 = this.ctx.createOscillator();
    this.sirenGain = this.ctx.createGain();

    this.sirenOsc1.type = 'sawtooth';
    this.sirenOsc2.type = 'sine';

    // Tạo hiệu ứng tần số quét còi cảnh báo (LFO modulation)
    const lfo = this.ctx.createOscillator();
    lfo.frequency.setValueAtTime(2.5, now); // Chu kỳ quét 2.5Hz

    const lfoGain = this.ctx.createGain();
    lfoGain.gain.setValueAtTime(240, now); // Biên độ quét tần số ±240Hz

    this.sirenOsc1.frequency.setValueAtTime(700, now);
    this.sirenOsc2.frequency.setValueAtTime(705, now);

    lfo.connect(this.sirenOsc1.frequency);
    lfo.connect(this.sirenOsc2.frequency);

    this.sirenGain.gain.setValueAtTime(state.audioMuted ? 0 : 0.2, now);

    this.sirenOsc1.connect(this.sirenGain);
    this.sirenOsc2.connect(this.sirenGain);
    this.sirenGain.connect(this.ctx.destination);

    this.sirenOsc1.start(now);
    this.sirenOsc2.start(now);
    lfo.start(now);
  }

  // Tắt còi hú báo cháy
  public stopEmergencySiren() {
    if (!this.isSirenPlaying) return;
    try {
      this.sirenOsc1?.stop();
      this.sirenOsc2?.stop();
      this.sirenOsc1?.disconnect();
      this.sirenOsc2?.disconnect();
      this.sirenGain?.disconnect();
    } catch (e) {
      // Ignore
    }
    this.sirenOsc1 = null;
    this.sirenOsc2 = null;
    this.sirenGain = null;
    this.isSirenPlaying = false;
  }

  public toggleMute(): boolean {
    state.audioMuted = !state.audioMuted;
    this.updateMuteState(state.audioMuted);
    return state.audioMuted;
  }

  public updateMuteState(muted: boolean) {
    if (this.sirenGain && this.ctx) {
      this.sirenGain.gain.setValueAtTime(muted ? 0 : 0.2, this.ctx.currentTime);
    }
  }

  public dispose() {
    this.stopEmergencySiren();
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close();
      this.ctx = null;
    }
  }
}

export const soundFx = new SoundEffectsManager();
