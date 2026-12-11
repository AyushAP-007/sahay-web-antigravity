import type { MotionPattern, PhoneLocation } from "./models.ts";

export const SAHAY_BLE_SERVICE_UUID = "8f3a0001-6d5b-4c7a-9e21-534148415941";
export const SAHAY_BLE_TX_CHAR_UUID = "8f3a0002-6d5b-4c7a-9e21-534148415941";
export const SAHAY_BLE_RX_CHAR_UUID = "8f3a0003-6d5b-4c7a-9e21-534148415941";
export const SAHAY_BLE_NAME_PREFIX = "SAHAY-";

export const APP_GPS_MAX_AGE_MS = 30_000;
export const BLE_RX_SAFE_CHUNK_BYTES = 20;

export type HardwareConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "unsupported"
  | "error";

export type HardwareTransport = "none" | "ble" | "serial";

export interface HardwareLocationMeta {
  locSource?: "app" | "none" | string;
  gpsFix?: boolean;
  lat?: number;
  lon?: number;
  accuracyM?: number;
  ts?: string;
  neo6mFix?: boolean;
}

export interface HardwareSosEvent extends HardwareLocationMeta {
  type: "sos";
  state: "pending" | "confirmed" | "cancelled" | "false_alarm" | "closed";
  source: string;
  id: number;
  boot: number;
  countdownMs?: number;
  t?: number;
  seq?: number;
  dev?: string;
  protocolVersion?: number;
}

export interface HardwareMotionEvent extends HardwareLocationMeta {
  type: "motion";
  kind: string;
  label: MotionPattern;
  baseScore?: number;
  t?: number;
  seq?: number;
  boot?: number;
  incidentId?: number;
  confident?: boolean;
  windowCount?: number;
  dev?: string;
  protocolVersion?: number;
  accelMag?: number;
  gyroMag?: number;
}

export interface HardwareTelemetryEvent {
  type: "telemetry";
  protocolVersion?: number;
  dev?: string;
  boot?: number;
  seq?: number;
  t?: number;
  mpu: boolean;
  ax: number;
  ay: number;
  az: number;
  aMag: number;
  gx: number;
  gy: number;
  gz: number;
  gMag: number;
  tempC?: number;
  dyn?: number;
  rms?: number;
  gAvg?: number;
  peaks?: number;
  cvT?: number;
  cvA?: number;
  still?: boolean;
  maxA?: number;
  minA?: number;
  maxG?: number;
  maxJ?: number;
  label: MotionPattern;
  baseScore?: number;
}

export interface HardwareStatusEvent extends HardwareLocationMeta {
  type: "status";
  boot: number;
  sos: string;
  sosId: number;
  gpsData: boolean;
  mpu: boolean;
  label: MotionPattern;
  baseScore?: number;
  t?: number;
  seq?: number;
  dev?: string;
  protocolVersion?: number;
}

export interface HardwareSensorEvent {
  type: "sensor";
  name: "mpu6050" | "button" | string;
  status: "online" | "lost" | "stuck" | string;
  t?: number;
  seq?: number;
}

export interface HardwareSystemEvent {
  type: "system";
  status: string;
  fw?: string;
  boot?: number;
  seq?: number;
  dev?: string;
  t?: number;
  protocolVersion?: number;
}

export interface HardwareCommandResultEvent {
  type: "command_result";
  protocolVersion?: number;
  dev?: string;
  boot?: number;
  seq?: number;
  commandId: number;
  command: string;
  accepted: boolean;
  reason: string;
  t?: number;
}

export type ParsedHardwareEvent =
  | HardwareSosEvent
  | HardwareMotionEvent
  | HardwareTelemetryEvent
  | HardwareStatusEvent
  | HardwareSensorEvent
  | HardwareSystemEvent
  | HardwareCommandResultEvent;

export interface HardwareLineResult {
  kind: "event" | "diagnostic" | "malformed";
  raw: string;
  event?: ParsedHardwareEvent;
}

const VALID_MOTION_LABELS = new Set<MotionPattern>([
  "idle",
  "walking",
  "running",
  "sudden_stop",
  "fall",
  "impact",
  "struggle",
]);

const VALID_SOS_STATES = new Set<HardwareSosEvent["state"]>([
  "pending",
  "confirmed",
  "cancelled",
  "false_alarm",
  "closed",
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isValidMotionLabel(label: unknown): label is MotionPattern {
  return typeof label === "string" && VALID_MOTION_LABELS.has(label as MotionPattern);
}

/**
 * Parses either `EVENT: {...}` lines (USB Serial) or bare JSON lines (BLE TX).
 */
export function parseHardwareLine(
  rawLine: string,
  options?: { requireEventPrefix?: boolean },
): HardwareLineResult {
  const line = rawLine.trim();
  if (!line) {
    return { kind: "diagnostic", raw: rawLine };
  }

  let jsonPart: string;
  if (line.startsWith("EVENT:")) {
    jsonPart = line.slice("EVENT:".length).trim();
  } else if (!options?.requireEventPrefix && line.startsWith("{")) {
    jsonPart = line;
  } else {
    return { kind: "diagnostic", raw: line };
  }

  try {
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      return { kind: "malformed", raw: line };
    }

    switch (parsed.type) {
      case "motion":
        if (!isValidMotionLabel(parsed.label)) {
          return { kind: "malformed", raw: line };
        }
        return { kind: "event", raw: line, event: parsed as unknown as HardwareMotionEvent };

      case "telemetry":
        if (
          !isValidMotionLabel(parsed.label) ||
          typeof parsed.mpu !== "boolean" ||
          !isFiniteNumber(parsed.ax) ||
          !isFiniteNumber(parsed.ay) ||
          !isFiniteNumber(parsed.az) ||
          !isFiniteNumber(parsed.aMag) ||
          !isFiniteNumber(parsed.gx) ||
          !isFiniteNumber(parsed.gy) ||
          !isFiniteNumber(parsed.gz) ||
          !isFiniteNumber(parsed.gMag)
        ) {
          return { kind: "malformed", raw: line };
        }
        return { kind: "event", raw: line, event: parsed as unknown as HardwareTelemetryEvent };

      case "sos":
        if (
          typeof parsed.state !== "string" ||
          !VALID_SOS_STATES.has(parsed.state as HardwareSosEvent["state"]) ||
          !isFiniteNumber(parsed.id) ||
          !isFiniteNumber(parsed.boot)
        ) {
          return { kind: "malformed", raw: line };
        }
        return { kind: "event", raw: line, event: parsed as unknown as HardwareSosEvent };

      case "status":
        if (
          !isValidMotionLabel(parsed.label) ||
          typeof parsed.mpu !== "boolean" ||
          typeof parsed.sos !== "string" ||
          !isFiniteNumber(parsed.boot) ||
          !isFiniteNumber(parsed.sosId)
        ) {
          return { kind: "malformed", raw: line };
        }
        return { kind: "event", raw: line, event: parsed as unknown as HardwareStatusEvent };

      case "sensor":
        if (typeof parsed.name !== "string" || typeof parsed.status !== "string") {
          return { kind: "malformed", raw: line };
        }
        return { kind: "event", raw: line, event: parsed as unknown as HardwareSensorEvent };

      case "system":
        if (typeof parsed.status !== "string") {
          return { kind: "malformed", raw: line };
        }
        return { kind: "event", raw: line, event: parsed as unknown as HardwareSystemEvent };

      case "command_result":
        if (
          typeof parsed.command !== "string" ||
          typeof parsed.accepted !== "boolean" ||
          !isFiniteNumber(parsed.commandId)
        ) {
          return { kind: "malformed", raw: line };
        }
        return {
          kind: "event",
          raw: line,
          event: parsed as unknown as HardwareCommandResultEvent,
        };

      default:
        return { kind: "malformed", raw: line };
    }
  } catch {
    return { kind: "malformed", raw: line };
  }
}

/**
 * Reassembles newline-delimited frames split across BLE notifications or serial reads.
 */
export class NewlineFrameDecoder {
  private buffer = "";
  private readonly maxBufferChars: number;

  constructor(maxBufferChars = 8192) {
    this.maxBufferChars = maxBufferChars;
  }

  pushText(chunk: string): string[] {
    if (!chunk) return [];
    this.buffer += chunk;
    if (this.buffer.length > this.maxBufferChars && !this.buffer.includes("\n")) {
      // Drop oversized unterminated noise rather than growing unboundedly
      this.buffer = "";
      return [];
    }
    const parts = this.buffer.split(/\r?\n/);
    this.buffer = parts.pop() ?? "";
    return parts.filter((line) => line.length > 0);
  }

  reset(): void {
    this.buffer = "";
  }
}

/**
 * Deduplicates firmware re-transmissions and replay packets cleanly across reboots.
 */
export class HardwareEventDeduplicator {
  private currentBoot: number | null = null;
  private lastSeq = 0;
  private seenSosKeys = new Set<string>();

  shouldAccept(event: ParsedHardwareEvent): boolean {
    const boot =
      "boot" in event && typeof event.boot === "number" && Number.isFinite(event.boot)
        ? event.boot
        : null;

    if (boot !== null && this.currentBoot !== boot) {
      this.currentBoot = boot;
      this.lastSeq = 0;
    }

    if ("seq" in event && typeof event.seq === "number" && Number.isFinite(event.seq) && event.seq > 0) {
      if (event.seq <= this.lastSeq) {
        return false;
      }
      this.lastSeq = event.seq;
    }

    if (event.type === "sos") {
      // Firmware intentionally resends confirmed SOS with incremented seq and identical (boot, id, state)
      const key = `${event.boot}:${event.id}:${event.state}`;
      if (this.seenSosKeys.has(key)) {
        return false;
      }
      this.seenSosKeys.add(key);
    }

    return true;
  }

  reset(): void {
    this.currentBoot = null;
    this.lastSeq = 0;
    this.seenSosKeys.clear();
  }

  /**
   * Resets per-connection packet sequence state across BLE/Serial reconnects so
   * initial sync frames from the firmware are delivered to the SOS lifecycle tracker.
   */
  resetStream(): void {
    this.currentBoot = null;
    this.lastSeq = 0;
    this.seenSosKeys.clear();
  }
}

export function buildAppLocationPayload(
  location: PhoneLocation,
  options?: { seq?: number; nowMs?: number; maxAgeMs?: number },
): string | null {
  if (
    !location.available ||
    location.latitude === null ||
    location.longitude === null ||
    !Number.isFinite(location.latitude) ||
    !Number.isFinite(location.longitude)
  ) {
    return null;
  }

  if (
    location.latitude < -90 ||
    location.latitude > 90 ||
    location.longitude < -180 ||
    location.longitude > 180
  ) {
    return null;
  }

  const rawAccuracy =
    typeof location.accuracy === "number" && Number.isFinite(location.accuracy)
      ? location.accuracy
      : 25;
  if (rawAccuracy < 0 || rawAccuracy > 5000) {
    return null;
  }
  const accuracyM = Math.round(rawAccuracy * 10) / 10;

  const nowMs = options?.nowMs ?? Date.now();
  const updatedMs = location.updatedAt ? Date.parse(location.updatedAt) : nowMs;
  if (!Number.isFinite(updatedMs)) {
    return null;
  }
  const ageMs = Math.max(0, Math.round(nowMs - updatedMs));
  const maxAgeMs = options?.maxAgeMs ?? APP_GPS_MAX_AGE_MS;
  if (ageMs > maxAgeMs) {
    return null;
  }

  const seq =
    typeof options?.seq === "number" && Number.isFinite(options.seq) && options.seq > 0
      ? Math.floor(options.seq)
      : 1;

  return JSON.stringify({
    type: "location_update",
    source: "app",
    valid: true,
    lat: Number(location.latitude.toFixed(6)),
    lon: Number(location.longitude.toFixed(6)),
    accuracyM,
    seq,
    ageMs,
    timestampUtc: location.updatedAt ?? new Date(nowMs).toISOString(),
  });
}

export function buildSosAckPayload(params: {
  boot: number;
  id: number;
  commandId: number;
}): string {
  return JSON.stringify({
    type: "sos_ack",
    boot: Math.floor(params.boot),
    id: Math.floor(params.id),
    commandId: Math.floor(params.commandId),
  });
}

export function buildSosCancelPayload(params: {
  boot: number;
  id: number;
  commandId: number;
}): string {
  return JSON.stringify({
    type: "sos_cancel",
    boot: Math.floor(params.boot),
    id: Math.floor(params.id),
    commandId: Math.floor(params.commandId),
  });
}

export function buildSosConfirmPayload(params: {
  boot: number;
  id: number;
  commandId: number;
}): string {
  return JSON.stringify({
    type: "sos_confirm",
    boot: Math.floor(params.boot),
    id: Math.floor(params.id),
    commandId: Math.floor(params.commandId),
  });
}

export function buildSosTriggerPayload(params: {
  commandId: number;
  source?: string;
}): string {
  return JSON.stringify({
    type: "sos_trigger",
    source: params.source ?? "app",
    commandId: Math.floor(params.commandId),
  });
}

export function orientationFromAccel(ax: number, ay: number, az: number): string {
  const absX = Math.abs(ax);
  const absY = Math.abs(ay);
  const absZ = Math.abs(az);
  if (absZ >= absX && absZ >= absY) {
    return az >= 0 ? "upright (z+)" : "inverted (z-)";
  }
  if (absY >= absX) {
    return ay >= 0 ? "tilted (y+)" : "tilted (y-)";
  }
  return ax >= 0 ? "side (x+)" : "side (x-)";
}
