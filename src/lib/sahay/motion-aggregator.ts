import type { HardwareMotionEvent, HardwareSensorEvent } from "./hardware-protocol.ts";

export type AbnormalMotionKind =
  | "fall"
  | "impact"
  | "struggle"
  | "jerk"
  | "walking"
  | "running"
  | "idle"
  | "sudden_stop"
  | "sensor_error";

export interface MotionAggregationConfig {
  windowMs: number;
  thresholdCount: number;
  clusterDedupMs: number;
  immediateVerifiedFall: boolean;
  immediateSustainedStruggle: boolean;
}

export const DEFAULT_AGGREGATION_CONFIG: MotionAggregationConfig = {
  windowMs: 60_000,
  thresholdCount: 3,
  clusterDedupMs: 2_500,
  immediateVerifiedFall: true,
  immediateSustainedStruggle: true,
};

export interface MotionIncidentInput {
  /** Stable identifier (e.g. `${boot}:${incidentId}` from firmware) to dedup across reconnects/resends */
  incidentKey: string;
  kind: AbnormalMotionKind;
  timestampMs: number;
  /** True when full multi-stage fall verification or sustained struggle duration passed */
  confident?: boolean;
  /** Optional physical-cluster key when sensors emit overlapping signals for one event */
  physicalClusterId?: string;
  detail?: string;
}

export interface RecordedQualifyingIncident {
  incidentKey: string;
  kind: "fall" | "impact" | "struggle" | "jerk";
  timestampMs: number;
  confident: boolean;
  physicalClusterId?: string;
  detail?: string;
}

export interface MotionAggregationDecision {
  counted: boolean;
  ignoreReason?:
    | "non_qualifying_motion"
    | "sensor_fault"
    | "duplicate_incident_key"
    | "same_physical_incident_cluster";
  shouldTriggerVerification: boolean;
  triggerMode: "none" | "immediate_single" | "rolling_window";
  triggerReason: string | null;
  windowCount: number;
  windowEvents: RecordedQualifyingIncident[];
  deviceHealthWarning: string | null;
}

const QUALIFYING_KINDS = new Set<RecordedQualifyingIncident["kind"]>([
  "fall",
  "impact",
  "struggle",
  "jerk",
]);

function isQualifyingKind(
  kind: AbnormalMotionKind,
): kind is RecordedQualifyingIncident["kind"] {
  return QUALIFYING_KINDS.has(kind as RecordedQualifyingIncident["kind"]);
}

/**
 * Configurable rolling-window abnormal-motion event aggregator.
 * - Defaults to 3 distinct qualifying incidents (fall, impact, struggle, independent jerk) inside 60 seconds.
 * - Counts one physical incident once even if accel, jerk, and orientation thresholds fire together.
 * - Allows verified falls and sustained struggles to independently initiate emergency verification immediately.
 * - Excludes walking, running, idle, sudden stops, and sensor errors.
 */
export class MotionIncidentAggregator {
  private readonly config: MotionAggregationConfig;
  private windowEvents: RecordedQualifyingIncident[] = [];
  private seenKeys = new Set<string>();
  private lastCluster: { timestampMs: number; clusterId?: string } | null = null;

  constructor(config?: Partial<MotionAggregationConfig>) {
    this.config = { ...DEFAULT_AGGREGATION_CONFIG, ...config };
  }

  ingest(input: MotionIncidentInput): MotionAggregationDecision {
    this.prune(input.timestampMs);

    if (input.kind === "sensor_error") {
      return {
        counted: false,
        ignoreReason: "sensor_fault",
        shouldTriggerVerification: false,
        triggerMode: "none",
        triggerReason: null,
        windowCount: this.windowEvents.length,
        windowEvents: [...this.windowEvents],
        deviceHealthWarning:
          input.detail ?? "Motion sensor reported a hardware fault (not treated as movement emergency).",
      };
    }

    if (!isQualifyingKind(input.kind)) {
      return {
        counted: false,
        ignoreReason: "non_qualifying_motion",
        shouldTriggerVerification: false,
        triggerMode: "none",
        triggerReason: null,
        windowCount: this.windowEvents.length,
        windowEvents: [...this.windowEvents],
        deviceHealthWarning: null,
      };
    }

    if (this.seenKeys.has(input.incidentKey)) {
      return {
        counted: false,
        ignoreReason: "duplicate_incident_key",
        shouldTriggerVerification: false,
        triggerMode: "none",
        triggerReason: null,
        windowCount: this.windowEvents.length,
        windowEvents: [...this.windowEvents],
        deviceHealthWarning: null,
      };
    }

    // One physical event firing simultaneous fall + impact + jerk spikes inside clusterDedupMs counts once
    if (this.lastCluster) {
      const sameClusterId =
        Boolean(input.physicalClusterId) &&
        input.physicalClusterId === this.lastCluster.clusterId;
      const withinClusterWindow =
        Math.abs(input.timestampMs - this.lastCluster.timestampMs) <=
        this.config.clusterDedupMs;
      if (sameClusterId || (withinClusterWindow && !input.physicalClusterId && !this.lastCluster.clusterId && input.kind === "jerk")) {
        return {
          counted: false,
          ignoreReason: "same_physical_incident_cluster",
          shouldTriggerVerification: false,
          triggerMode: "none",
          triggerReason: null,
          windowCount: this.windowEvents.length,
          windowEvents: [...this.windowEvents],
          deviceHealthWarning: null,
        };
      }
    }

    const confident = input.confident ?? (input.kind === "fall" || input.kind === "struggle");
    const entry: RecordedQualifyingIncident = {
      incidentKey: input.incidentKey,
      kind: input.kind,
      timestampMs: input.timestampMs,
      confident,
      physicalClusterId: input.physicalClusterId,
      detail: input.detail,
    };

    this.seenKeys.add(input.incidentKey);
    this.windowEvents.push(entry);
    this.lastCluster = {
      timestampMs: input.timestampMs,
      clusterId: input.physicalClusterId,
    };

    const immediateFall =
      this.config.immediateVerifiedFall && input.kind === "fall" && confident;
    const immediateStruggle =
      this.config.immediateSustainedStruggle && input.kind === "struggle" && confident;

    if (immediateFall || immediateStruggle) {
      return {
        counted: true,
        shouldTriggerVerification: true,
        triggerMode: "immediate_single",
        triggerReason: immediateFall
          ? "Verified fall detected (precursor, impact, tilt, and stillness confirmed)."
          : "Sustained irregular struggle pattern detected.",
        windowCount: this.windowEvents.length,
        windowEvents: [...this.windowEvents],
        deviceHealthWarning: null,
      };
    }

    if (this.windowEvents.length >= this.config.thresholdCount) {
      const summary = this.windowEvents.map((ev) => ev.kind).join(" + ");
      return {
        counted: true,
        shouldTriggerVerification: true,
        triggerMode: "rolling_window",
        triggerReason: `${this.windowEvents.length} qualifying abnormal motion events inside ${Math.round(this.config.windowMs / 1000)}s (${summary}).`,
        windowCount: this.windowEvents.length,
        windowEvents: [...this.windowEvents],
        deviceHealthWarning: null,
      };
    }

    return {
      counted: true,
      shouldTriggerVerification: false,
      triggerMode: "none",
      triggerReason: null,
      windowCount: this.windowEvents.length,
      windowEvents: [...this.windowEvents],
      deviceHealthWarning: null,
    };
  }

  ingestHardwareMotion(
    ev: HardwareMotionEvent,
    nowMs = Date.now(),
  ): MotionAggregationDecision | null {
    if (ev.kind !== "incident") {
      return null;
    }
    const boot = typeof ev.boot === "number" ? ev.boot : 0;
    const key =
      typeof ev.incidentId === "number" && ev.incidentId > 0
        ? `hw:${boot}:inc:${ev.incidentId}`
        : `hw:${boot}:seq:${ev.seq ?? nowMs}:${ev.label}`;

    return this.ingest({
      incidentKey: key,
      kind: ev.label,
      timestampMs: nowMs,
      confident: ev.confident,
      detail: `ESP32 ${ev.label} event (base score ${ev.baseScore ?? "--"})`,
    });
  }

  ingestSensorHealth(ev: HardwareSensorEvent): {
    isWarning: boolean;
    message: string | null;
  } {
    if (ev.status === "lost" || ev.status === "stuck" || ev.status === "offline") {
      return {
        isWarning: true,
        message: `Device health warning: ${ev.name} is ${ev.status}. SOS detection via button remains independent.`,
      };
    }
    return { isWarning: false, message: null };
  }

  getWindowCount(nowMs = Date.now()): number {
    this.prune(nowMs);
    return this.windowEvents.length;
  }

  reset(): void {
    this.windowEvents = [];
    this.seenKeys.clear();
    this.lastCluster = null;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.config.windowMs;
    this.windowEvents = this.windowEvents.filter((ev) => ev.timestampMs >= cutoff);
  }
}
