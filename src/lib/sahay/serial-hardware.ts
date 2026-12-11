import type { PhoneLocation } from "./models.ts";
import {
  buildAppLocationPayload,
  HardwareEventDeduplicator,
  NewlineFrameDecoder,
  parseHardwareLine,
  type HardwareCommandResultEvent,
  type HardwareConnectionState,
  type HardwareLineResult,
  type HardwareMotionEvent,
  type HardwareSensorEvent,
  type HardwareSosEvent,
  type HardwareStatusEvent,
  type HardwareSystemEvent,
  type HardwareTelemetryEvent,
  type ParsedHardwareEvent,
} from "./hardware-protocol.ts";

export { buildAppLocationPayload };
export type {
  HardwareCommandResultEvent,
  HardwareConnectionState,
  HardwareMotionEvent,
  HardwareSensorEvent,
  HardwareSosEvent,
  HardwareStatusEvent,
  HardwareSystemEvent,
  HardwareTelemetryEvent,
  ParsedHardwareEvent,
};
export type SerialLineResult = HardwareLineResult;

export function isWebSerialSupported(): boolean {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

export function parseSerialLine(rawLine: string): SerialLineResult {
  return parseHardwareLine(rawLine, { requireEventPrefix: true });
}

export class Esp32SerialAdapter {
  private port: any = null;
  private reader: ReadableStreamDefaultReader<string> | null = null;
  private writer: WritableStreamDefaultWriter<string> | null = null;
  private reading = false;
  private decoder = new NewlineFrameDecoder();
  private dedup = new HardwareEventDeduplicator();
  private locationSeq = 0;

  async connect(handlers: {
    onState: (state: HardwareConnectionState, message?: string) => void;
    onEvent: (event: ParsedHardwareEvent) => void;
    onDiagnostic?: (line: string) => void;
  }): Promise<boolean> {
    if (!isWebSerialSupported()) {
      handlers.onState("unsupported", "Web Serial API requires Chrome or Edge on localhost/HTTPS.");
      return false;
    }

    try {
      handlers.onState("connecting");
      const serial = (navigator as any).serial;
      const port = await serial.requestPort();
      await port.open({ baudRate: 115200 });
      this.port = port;
      this.decoder.reset();
      this.dedup.reset();

      const textDecoder = new TextDecoderStream();
      port.readable.pipeTo(textDecoder.writable).catch(() => {});
      this.reader = textDecoder.readable.getReader();

      if (port.writable) {
        const textEncoder = new TextEncoderStream();
        textEncoder.readable.pipeTo(port.writable).catch(() => {});
        this.writer = textEncoder.writable.getWriter();
      }

      this.reading = true;
      handlers.onState("connected", "Connected at 115200 baud");
      void this.readLoop(handlers);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to open serial port.";
      handlers.onState("error", msg);
      return false;
    }
  }

  private async readLoop(handlers: {
    onState: (state: HardwareConnectionState, message?: string) => void;
    onEvent: (event: ParsedHardwareEvent) => void;
    onDiagnostic?: (line: string) => void;
  }): Promise<void> {
    if (!this.reader) return;
    try {
      while (this.reading) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (!value) continue;
        const lines = this.decoder.pushText(value);
        for (const line of lines) {
          const parsed = parseSerialLine(line);
          if (parsed.kind === "event" && parsed.event) {
            if (!this.dedup.shouldAccept(parsed.event)) continue;
            handlers.onEvent(parsed.event);
          } else if (parsed.kind === "diagnostic" && parsed.raw.trim()) {
            handlers.onDiagnostic?.(parsed.raw.trim());
          }
        }
      }
    } catch {
      // Port disconnected
    } finally {
      await this.disconnect();
      handlers.onState("disconnected", "ESP32 USB Serial disconnected");
    }
  }

  async sendRaw(text: string): Promise<boolean> {
    if (!this.writer) return false;
    try {
      await this.writer.write(text);
      return true;
    } catch {
      return false;
    }
  }

  async sendLocationUpdate(location: PhoneLocation): Promise<boolean> {
    const payload = buildAppLocationPayload(location, { seq: this.locationSeq + 1 });
    if (!payload) return false;
    this.locationSeq += 1;
    return this.sendRaw(`${payload}\n`);
  }

  async disconnect(): Promise<void> {
    this.reading = false;
    try {
      await this.reader?.cancel();
    } catch {
      // ignore
    }
    try {
      await this.writer?.close();
    } catch {
      // ignore
    }
    try {
      await this.port?.close();
    } catch {
      // ignore
    }
    this.reader = null;
    this.writer = null;
    this.port = null;
    this.decoder.reset();
    this.dedup.reset();
  }
}
