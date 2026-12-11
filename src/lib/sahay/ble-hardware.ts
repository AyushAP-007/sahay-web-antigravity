import type { PhoneLocation } from "./models.ts";
import {
  BLE_RX_SAFE_CHUNK_BYTES,
  buildAppLocationPayload,
  buildSosAckPayload,
  buildSosCancelPayload,
  buildSosConfirmPayload,
  buildSosTriggerPayload,
  HardwareEventDeduplicator,
  NewlineFrameDecoder,
  parseHardwareLine,
  SAHAY_BLE_NAME_PREFIX,
  SAHAY_BLE_RX_CHAR_UUID,
  SAHAY_BLE_SERVICE_UUID,
  SAHAY_BLE_TX_CHAR_UUID,
  type HardwareConnectionState,
  type ParsedHardwareEvent,
} from "./hardware-protocol.ts";

interface BleGattCharacteristicLike {
  value?: DataView | null;
  startNotifications: () => Promise<BleGattCharacteristicLike>;
  stopNotifications?: () => Promise<BleGattCharacteristicLike>;
  writeValueWithResponse?: (value: BufferSource) => Promise<void>;
  writeValue: (value: BufferSource) => Promise<void>;
  addEventListener: (type: string, listener: (event: Event) => void) => void;
  removeEventListener: (type: string, listener: (event: Event) => void) => void;
}

interface BleGattServiceLike {
  getCharacteristic: (uuid: string) => Promise<BleGattCharacteristicLike>;
}

interface BleGattServerLike {
  connected: boolean;
  connect: () => Promise<BleGattServerLike>;
  disconnect: () => void;
  getPrimaryService: (uuid: string) => Promise<BleGattServiceLike>;
}

interface BleDeviceLike {
  id?: string;
  name?: string;
  gatt?: BleGattServerLike;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface BleConnectHandlers {
  onState: (state: HardwareConnectionState, message?: string) => void;
  onEvent: (event: ParsedHardwareEvent) => void;
  onDiagnostic?: (line: string) => void;
  onDeviceInfo?: (info: { name: string; id: string | null }) => void;
}

export function isWebBluetoothSupported(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as unknown as {
    bluetooth?: { requestDevice?: unknown };
  };
  return typeof nav.bluetooth?.requestDevice === "function";
}

export class Esp32BleAdapter {
  private device: BleDeviceLike | null = null;
  private txChar: BleGattCharacteristicLike | null = null;
  private rxChar: BleGattCharacteristicLike | null = null;
  private utf8Decoder = new TextDecoder("utf-8");
  private utf8Encoder = new TextEncoder();
  private frameDecoder = new NewlineFrameDecoder();
  private dedup = new HardwareEventDeduplicator();
  private writeQueue: Promise<boolean> = Promise.resolve(true);
  private locationSeq = 0;
  private commandSeq = 0;
  private manualDisconnect = false;
  private handlers: BleConnectHandlers | null = null;

  private readonly onTxValueChanged = (event: Event) => {
    const target = event.target as unknown as BleGattCharacteristicLike | null;
    const dataView = target?.value;
    if (!dataView) return;
    const chunkText = this.utf8Decoder.decode(dataView, { stream: true });
    this.processIncomingText(chunkText);
  };

  private readonly onGattDisconnected = () => {
    const wasManual = this.manualDisconnect;
    const devName = this.device?.name ?? "ESP32";
    const handlers = this.handlers;
    this.cleanupRefs();
    if (!wasManual) {
      handlers?.onState("disconnected", `${devName} BLE connection closed`);
    }
  };

  isConnected(): boolean {
    return Boolean(this.device?.gatt?.connected && this.txChar && this.rxChar);
  }

  getDeviceName(): string | null {
    return this.device?.name ?? null;
  }

  processIncomingText(text: string): void {
    const lines = this.frameDecoder.pushText(text);
    for (const line of lines) {
      const parsed = parseHardwareLine(line, { requireEventPrefix: false });
      if (parsed.kind === "event" && parsed.event) {
        if (!this.dedup.shouldAccept(parsed.event)) continue;
        this.handlers?.onEvent(parsed.event);
      } else if (parsed.kind === "diagnostic" && parsed.raw.trim()) {
        this.handlers?.onDiagnostic?.(parsed.raw.trim());
      } else if (parsed.kind === "malformed") {
        this.handlers?.onDiagnostic?.(`Malformed BLE frame: ${parsed.raw}`);
      }
    }
  }

  async connect(handlers: BleConnectHandlers): Promise<boolean> {
    if (!isWebBluetoothSupported()) {
      handlers.onState(
        "unsupported",
        "Web Bluetooth requires Chrome or Edge over localhost or HTTPS.",
      );
      return false;
    }

    await this.disconnect();
    this.manualDisconnect = false;
    this.handlers = handlers;
    this.frameDecoder.reset();
    this.dedup.resetStream();
    this.utf8Decoder = new TextDecoder("utf-8");

    try {
      handlers.onState("connecting", "Select SAHAY locket in Bluetooth chooser...");
      const bt = (
        navigator as unknown as {
          bluetooth: {
            requestDevice: (opts: unknown) => Promise<BleDeviceLike>;
          };
        }
      ).bluetooth;

      const device = await bt.requestDevice({
        filters: [{ namePrefix: SAHAY_BLE_NAME_PREFIX }],
        optionalServices: [SAHAY_BLE_SERVICE_UUID],
      });

      if (!device.gatt) {
        handlers.onState("error", "Selected Bluetooth device has no GATT server.");
        return false;
      }

      this.device = device;
      device.addEventListener("gattserverdisconnected", this.onGattDisconnected);
      handlers.onDeviceInfo?.({
        name: device.name || "SAHAY Locket",
        id: device.id ?? null,
      });

      handlers.onState("connecting", `Connecting to ${device.name || "SAHAY"}...`);
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(SAHAY_BLE_SERVICE_UUID);
      const txChar = await service.getCharacteristic(SAHAY_BLE_TX_CHAR_UUID);
      const rxChar = await service.getCharacteristic(SAHAY_BLE_RX_CHAR_UUID);

      this.txChar = txChar;
      this.rxChar = rxChar;

      txChar.addEventListener("characteristicvaluechanged", this.onTxValueChanged);
      await txChar.startNotifications();

      handlers.onState("connected", `Connected via BLE (${device.name || "SAHAY"})`);
      return true;
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      const msg = err instanceof Error ? err.message : "Failed to connect over BLE.";
      await this.disconnect();
      if (name === "NotFoundError" || name === "AbortError") {
        handlers.onState("disconnected", "BLE device selection cancelled.");
      } else {
        handlers.onState("error", msg);
      }
      return false;
    }
  }

  private async writeChunkedLine(line: string): Promise<boolean> {
    if (!this.rxChar || !this.device?.gatt?.connected) return false;
    const payload = line.endsWith("\n") ? line : `${line}\n`;
    const bytes = this.utf8Encoder.encode(payload);
    for (let offset = 0; offset < bytes.length; offset += BLE_RX_SAFE_CHUNK_BYTES) {
      if (!this.rxChar || !this.device?.gatt?.connected) return false;
      const chunk = bytes.slice(offset, offset + BLE_RX_SAFE_CHUNK_BYTES);
      if (typeof this.rxChar.writeValueWithResponse === "function") {
        await this.rxChar.writeValueWithResponse(chunk);
      } else {
        await this.rxChar.writeValue(chunk);
      }
    }
    return true;
  }

  sendRawLine(line: string): Promise<boolean> {
    const trimmed = line.trim();
    if (!trimmed || !this.rxChar || !this.device?.gatt?.connected) {
      return Promise.resolve(false);
    }
    const next = this.writeQueue.then(
      () => this.writeChunkedLine(trimmed),
      () => this.writeChunkedLine(trimmed),
    );
    this.writeQueue = next.catch(() => false);
    return next;
  }

  async sendLocationUpdate(
    location: PhoneLocation,
    nowMs = Date.now(),
  ): Promise<boolean> {
    if (!this.isConnected()) return false;
    const nextSeq = this.locationSeq + 1;
    const payload = buildAppLocationPayload(location, { seq: nextSeq, nowMs });
    if (!payload) return false;
    this.locationSeq = nextSeq;
    return this.sendRawLine(payload);
  }

  async sendSosAck(params: {
    boot: number;
    id: number;
  }): Promise<{ sent: boolean; commandId: number }> {
    const commandId = ++this.commandSeq;
    const payload = buildSosAckPayload({ ...params, commandId });
    const sent = await this.sendRawLine(payload);
    return { sent, commandId };
  }

  async sendSosCancel(params: {
    boot: number;
    id: number;
  }): Promise<{ sent: boolean; commandId: number }> {
    const commandId = ++this.commandSeq;
    const payload = buildSosCancelPayload({ ...params, commandId });
    const sent = await this.sendRawLine(payload);
    return { sent, commandId };
  }

  async sendSosConfirm(params: {
    boot: number;
    id: number;
  }): Promise<{ sent: boolean; commandId: number }> {
    const commandId = ++this.commandSeq;
    const payload = buildSosConfirmPayload({ ...params, commandId });
    const sent = await this.sendRawLine(payload);
    return { sent, commandId };
  }

  async sendSosTrigger(source = "app"): Promise<{ sent: boolean; commandId: number }> {
    const commandId = ++this.commandSeq;
    const payload = buildSosTriggerPayload({ commandId, source });
    const sent = await this.sendRawLine(payload);
    return { sent, commandId };
  }

  private cleanupRefs(): void {
    try {
      this.txChar?.removeEventListener("characteristicvaluechanged", this.onTxValueChanged);
    } catch {
      // ignore
    }
    try {
      this.device?.removeEventListener("gattserverdisconnected", this.onGattDisconnected);
    } catch {
      // ignore
    }
    this.txChar = null;
    this.rxChar = null;
    this.device = null;
    this.frameDecoder.reset();
    this.dedup.resetStream();
    this.locationSeq = 0;
  }

  async disconnect(): Promise<void> {
    this.manualDisconnect = true;
    const dev = this.device;
    const tx = this.txChar;
    this.cleanupRefs();
    try {
      await tx?.stopNotifications?.();
    } catch {
      // ignore
    }
    try {
      if (dev?.gatt?.connected) {
        dev.gatt.disconnect();
      }
    } catch {
      // ignore
    }
    this.handlers = null;
  }
}
