import { state, addLog } from './state';

let sender: ((payload: Record<string, unknown>) => void) | undefined;
export function setHardwareSender(fn: typeof sender) { sender = fn; }
export function sendHardwareCommand(command: string, data: Record<string, unknown> = {}): boolean {
  if (!state.brokerConnected || !state.isHardwareActive || !sender) {
    addLog('SYS', 'Chưa kết nối MQTT broker, không gửi được lệnh.', 'WARNING');
    return false;
  }
  sender({ ...data, command, timestamp: Date.now() });
  return true;
}
