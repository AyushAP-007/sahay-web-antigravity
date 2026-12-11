import type {
  EmergencyContact,
  GlobalSosCorrectionRecord,
  GlobalSosIncident,
  GlobalSosTriggerOrigin,
  MotionPattern,
  NotificationStatus,
  PhoneLocation,
  RecipientDeliveryRecord,
} from "./models.ts";

export const AUTO_VERIFICATION_COUNTDOWN_MS = 30_000;
export const FALSE_ALARM_CORRECTION_WINDOW_MS = 300_000;

export interface SosDispatchResult {
  overallStatus: NotificationStatus;
  originalSent: boolean;
  summary: string;
  recipients: RecipientDeliveryRecord[];
}

export interface SosDispatchTransport {
  dispatchAlert: (params: {
    incident: GlobalSosIncident;
    contacts: EmergencyContact[];
    userName: string;
    location: PhoneLocation;
  }) => Promise<SosDispatchResult> | SosDispatchResult;
  dispatchFalseAlarmCorrection: (params: {
    incident: GlobalSosIncident;
    recipients: RecipientDeliveryRecord[];
    userName: string;
  }) => Promise<SosDispatchResult> | SosDispatchResult;
}

export function buildEmergencySmsUri(phone: string, body: string): string {
  const cleaned = phone.replace(/[^\d+]/g, "");
  return `sms:${cleaned}?body=${encodeURIComponent(body)}`;
}

export function formatAlertMessage(params: {
  incidentId: string;
  userName: string;
  reason: string;
  location: PhoneLocation;
  timestampIso: string;
}): string {
  const locText =
    params.location.available &&
    params.location.latitude !== null &&
    params.location.longitude !== null
      ? `Location: ${params.location.latitude.toFixed(5)}, ${params.location.longitude.toFixed(5)} (https://maps.google.com/?q=${params.location.latitude},${params.location.longitude})`
      : `Location: GPS unavailable (${params.location.message ?? "not captured"})`;
  return `SAHAY SOS (${params.incidentId}): ${params.userName} needs help. ${params.reason}. ${locText}. Time: ${params.timestampIso}`;
}

export function formatFalseAlarmCorrectionMessage(params: {
  incidentId: string;
  userName: string;
  timestampIso: string;
}): string {
  return `SAHAY FALSE ALARM (${params.incidentId}): Previous emergency alert from ${params.userName} was accidental and I am safe. Time: ${params.timestampIso}`;
}

export function isConfirmedDispatchStatus(status: NotificationStatus): boolean {
  return (
    status === "submitted" ||
    status === "sent" ||
    status === "confirmed_delivery"
  );
}

/**
 * Honest default browser transport:
 * Without a configured SMS gateway/backend credentials, a browser app cannot
 * auto-send SMS messages silently or guarantee dispatch when closed/offline.
 * Opening an `sms:` URI is therefore marked `user_action_required`, never `sent`.
 */
export const prototypeBrowserTransport: SosDispatchTransport = {
  dispatchAlert({ incident, contacts, userName, location }) {
    const nowIso = new Date().toISOString();
    const enabled = contacts.filter((c) => c.enabled);
    if (enabled.length === 0) {
      return {
        overallStatus: "pending",
        originalSent: false,
        summary:
          "No enabled emergency contacts. Alert saved locally only; browser cannot dispatch without contacts or a server gateway.",
        recipients: [],
      };
    }

    const body = formatAlertMessage({
      incidentId: incident.id,
      userName: userName || "Sahay user",
      reason: incident.reason,
      location,
      timestampIso: incident.dispatchedAt ?? nowIso,
    });

    const recipients: RecipientDeliveryRecord[] = enabled.map((contact) => ({
      contactId: contact.id,
      name: contact.name,
      phone: contact.phone,
      status: "user_action_required",
      channel: "sms_composer",
      smsUri: buildEmergencySmsUri(contact.phone, body),
      detail:
        "No automatic SMS backend configured. Tap Open SMS composer and press Send manually (not marked sent automatically).",
      attemptedAt: nowIso,
    }));

    return {
      overallStatus: "user_action_required",
      originalSent: false,
      summary: `User action required for ${recipients.length} contact${recipients.length === 1 ? "" : "s"} — no automated SMS gateway is configured. Browser cannot dispatch in background or offline.`,
      recipients,
    };
  },

  dispatchFalseAlarmCorrection({ incident }) {
    const nowIso = new Date().toISOString();
    if (!incident.originalDispatchSent) {
      return {
        overallStatus: "pending",
        originalSent: false,
        summary:
          "Original SOS alert was never sent or delivered automatically, so no false-alarm correction message was sent.",
        recipients: [],
      };
    }
    return {
      overallStatus: "user_action_required",
      originalSent: false,
      summary:
        "No automated SMS gateway available in browser mode to send false-alarm correction.",
      recipients: incident.recipients.map((r) => ({
        ...r,
        status: "user_action_required",
        attemptedAt: nowIso,
      })),
    };
  },
};

export function createGlobalIncidentId(nowMs = Date.now()): string {
  return `sos-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function hardwareSosKey(boot: number, id: number): string {
  return `${Math.floor(boot)}:${Math.floor(id)}`;
}

export interface GlobalSosSnapshot {
  incident: GlobalSosIncident | null;
  processedHardwareKeys: string[];
}

export interface GlobalSosActionOutcome {
  changed: boolean;
  dispatchedNow: boolean;
  correctionDispatchedNow: boolean;
  rejectedReason?: string;
  incident: GlobalSosIncident | null;
  processedHardwareKeys: string[];
}

export class GlobalSosController {
  private incident: GlobalSosIncident | null = null;
  private processedKeys = new Set<string>();
  private dispatchInFlight = false;
  private correctionInFlight = false;
  private readonly transport: SosDispatchTransport;

  constructor(
    transport: SosDispatchTransport = prototypeBrowserTransport,
    initial?: Partial<GlobalSosSnapshot>,
  ) {
    this.transport = transport;
    if (initial) {
      this.rehydrate(initial);
    }
  }

  rehydrate(snapshot: Partial<GlobalSosSnapshot>): void {
    this.incident = snapshot.incident ? { ...snapshot.incident } : null;
    this.processedKeys = new Set(snapshot.processedHardwareKeys ?? []);
  }

  getSnapshot(): GlobalSosSnapshot {
    return {
      incident: this.incident ? { ...this.incident } : null,
      processedHardwareKeys: Array.from(this.processedKeys),
    };
  }

  /**
   * Starts automatic verification countdown (default 30 s) or enriches an active incident
   * without restarting its deadline or creating a duplicate SOS.
   */
  beginVerification(params: {
    origin: GlobalSosTriggerOrigin;
    reason: string;
    motionPattern: MotionPattern | null;
    location: PhoneLocation;
    hardwareBoot?: number | null;
    hardwareSosId?: number | null;
    countdownMs?: number;
    nowMs?: number;
  }): GlobalSosActionOutcome {
    const nowMs = params.nowMs ?? Date.now();
    const hwKey =
      typeof params.hardwareBoot === "number" && typeof params.hardwareSosId === "number"
        ? hardwareSosKey(params.hardwareBoot, params.hardwareSosId)
        : null;

    if (
      hwKey &&
      this.processedKeys.has(hwKey) &&
      !(
        this.incident &&
        this.incident.hardwareBoot === params.hardwareBoot &&
        this.incident.hardwareSosId === params.hardwareSosId &&
        this.incident.phase === "verifying"
      )
    ) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "duplicate_hardware_sos",
        ...this.getSnapshot(),
      };
    }

    // Never restart or duplicate while an active incident is verifying or dispatched
    if (
      this.incident &&
      (this.incident.phase === "verifying" || this.incident.phase === "dispatched")
    ) {
      const label = params.motionPattern ?? params.reason;
      const alreadyListed = this.incident.relatedMotionEvents.includes(label);
      const nextHardwareBoot = this.incident.hardwareBoot ?? params.hardwareBoot ?? null;
      const nextHardwareSosId = this.incident.hardwareSosId ?? params.hardwareSosId ?? null;
      this.incident = {
        ...this.incident,
        hardwareBoot: nextHardwareBoot,
        hardwareSosId: nextHardwareSosId,
        relatedMotionEvents: alreadyListed
          ? this.incident.relatedMotionEvents
          : [...this.incident.relatedMotionEvents, label],
      };
      if (hwKey) this.processedKeys.add(hwKey);
      return {
        changed: !alreadyListed || nextHardwareBoot !== null,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        ...this.getSnapshot(),
      };
    }

    const countdownMs =
      typeof params.countdownMs === "number" && params.countdownMs > 0
        ? params.countdownMs
        : AUTO_VERIFICATION_COUNTDOWN_MS;
    const createdAt = new Date(nowMs).toISOString();
    const deadlineIso = new Date(nowMs + countdownMs).toISOString();

    this.incident = {
      id: createGlobalIncidentId(nowMs),
      hardwareBoot: params.hardwareBoot ?? null,
      hardwareSosId: params.hardwareSosId ?? null,
      origin: params.origin,
      phase: "verifying",
      reason: params.reason,
      motionPattern: params.motionPattern,
      relatedMotionEvents: params.motionPattern ? [params.motionPattern] : [],
      createdAt,
      countdownDeadlineIso: deadlineIso,
      dispatchedAt: null,
      falseAlarmWindowEndsAt: null,
      locationSnapshot: { ...params.location },
      originalDispatchSent: false,
      dispatchStatus: "pending",
      dispatchSummary: "Verification countdown active before dispatch.",
      recipients: [],
      eventId: null,
      correction: null,
      resolvedAt: null,
      resolutionNote: null,
    };

    if (hwKey) this.processedKeys.add(hwKey);

    return {
      changed: true,
      dispatchedNow: false,
      correctionDispatchedNow: false,
      ...this.getSnapshot(),
    };
  }

  /**
   * Enriches an already-active SOS with additional motion evidence without restarting timers.
   */
  enrichActiveIncident(motionLabel: string): GlobalSosActionOutcome {
    if (
      !this.incident ||
      (this.incident.phase !== "verifying" && this.incident.phase !== "dispatched")
    ) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        ...this.getSnapshot(),
      };
    }
    if (this.incident.relatedMotionEvents.includes(motionLabel)) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        ...this.getSnapshot(),
      };
    }
    this.incident = {
      ...this.incident,
      relatedMotionEvents: [...this.incident.relatedMotionEvents, motionLabel],
    };
    return {
      changed: true,
      dispatchedNow: false,
      correctionDispatchedNow: false,
      ...this.getSnapshot(),
    };
  }

  /**
   * Cancels during verification (before dispatch). Sends zero alerts and zero corrections.
   */
  cancelDuringVerification(nowMs = Date.now()): GlobalSosActionOutcome {
    if (!this.incident || this.incident.phase !== "verifying") {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "not_in_verifying_phase",
        ...this.getSnapshot(),
      };
    }
    this.incident = {
      ...this.incident,
      phase: "cancelled",
      countdownDeadlineIso: null,
      resolvedAt: new Date(nowMs).toISOString(),
      dispatchSummary: "Cancelled during verification countdown before any alert was sent.",
    };
    return {
      changed: true,
      dispatchedNow: false,
      correctionDispatchedNow: false,
      ...this.getSnapshot(),
    };
  }

  /**
   * Immediate dispatch for deliberate manual triggers (bypasses 30 s countdown)
   * OR confirms an active verification countdown ("I need help" / expiry / firmware confirmed) once.
   */
  async dispatchNow(params: {
    origin: GlobalSosTriggerOrigin;
    reason: string;
    motionPattern: MotionPattern | null;
    location: PhoneLocation;
    contacts: EmergencyContact[];
    userName: string;
    hardwareBoot?: number | null;
    hardwareSosId?: number | null;
    nowMs?: number;
  }): Promise<GlobalSosActionOutcome> {
    const nowMs = params.nowMs ?? Date.now();
    const hwKey =
      typeof params.hardwareBoot === "number" && typeof params.hardwareSosId === "number"
        ? hardwareSosKey(params.hardwareBoot, params.hardwareSosId)
        : null;

    if (this.dispatchInFlight) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "dispatch_in_flight",
        ...this.getSnapshot(),
      };
    }

    // Same active incident already dispatched or terminally closed (e.g. hardware resend / reconnect)
    if (
      hwKey &&
      this.processedKeys.has(hwKey) &&
      !(
        this.incident &&
        this.incident.hardwareBoot === params.hardwareBoot &&
        this.incident.hardwareSosId === params.hardwareSosId &&
        this.incident.phase === "verifying"
      )
    ) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "already_processed_hardware_sos",
        ...this.getSnapshot(),
      };
    }

    if (this.incident && this.incident.phase === "dispatched") {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "already_dispatched",
        ...this.getSnapshot(),
      };
    }

    this.dispatchInFlight = true;
    try {
      const dispatchedIso = new Date(nowMs).toISOString();
      const windowEndsIso = new Date(
        nowMs + FALSE_ALARM_CORRECTION_WINDOW_MS,
      ).toISOString();

      const baseIncident: GlobalSosIncident =
        this.incident && this.incident.phase === "verifying"
          ? {
              ...this.incident,
              hardwareBoot: this.incident.hardwareBoot ?? params.hardwareBoot ?? null,
              hardwareSosId: this.incident.hardwareSosId ?? params.hardwareSosId ?? null,
              phase: "dispatched",
              countdownDeadlineIso: null,
              dispatchedAt: dispatchedIso,
              falseAlarmWindowEndsAt: windowEndsIso,
              locationSnapshot: { ...params.location },
            }
          : {
              id: createGlobalIncidentId(nowMs),
              hardwareBoot: params.hardwareBoot ?? null,
              hardwareSosId: params.hardwareSosId ?? null,
              origin: params.origin,
              phase: "dispatched",
              reason: params.reason,
              motionPattern: params.motionPattern,
              relatedMotionEvents: params.motionPattern ? [params.motionPattern] : [],
              createdAt: dispatchedIso,
              countdownDeadlineIso: null,
              dispatchedAt: dispatchedIso,
              falseAlarmWindowEndsAt: windowEndsIso,
              locationSnapshot: { ...params.location },
              originalDispatchSent: false,
              dispatchStatus: "pending",
              dispatchSummary: "Dispatching alert...",
              recipients: [],
              eventId: null,
              correction: null,
              resolvedAt: null,
              resolutionNote: null,
            };

      const dispatchResult = await this.transport.dispatchAlert({
        incident: baseIncident,
        contacts: params.contacts,
        userName: params.userName,
        location: params.location,
      });

      const originalSent =
        dispatchResult.originalSent &&
        isConfirmedDispatchStatus(dispatchResult.overallStatus) &&
        dispatchResult.recipients.some((r) => isConfirmedDispatchStatus(r.status));

      this.incident = {
        ...baseIncident,
        originalDispatchSent: originalSent,
        dispatchStatus: dispatchResult.overallStatus,
        dispatchSummary: dispatchResult.summary,
        recipients: dispatchResult.recipients,
      };
      if (hwKey) this.processedKeys.add(hwKey);

      return {
        changed: true,
        dispatchedNow: true,
        correctionDispatchedNow: false,
        ...this.getSnapshot(),
      };
    } finally {
      this.dispatchInFlight = false;
    }
  }

  async expireVerificationIfDue(params: {
    nowMs?: number;
    contacts: EmergencyContact[];
    userName: string;
    location: PhoneLocation;
  }): Promise<GlobalSosActionOutcome> {
    const nowMs = params.nowMs ?? Date.now();
    if (!this.incident || this.incident.phase !== "verifying") {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        ...this.getSnapshot(),
      };
    }
    if (!this.incident.countdownDeadlineIso) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        ...this.getSnapshot(),
      };
    }
    const deadlineMs = Date.parse(this.incident.countdownDeadlineIso);
    if (!Number.isFinite(deadlineMs) || nowMs < deadlineMs) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        ...this.getSnapshot(),
      };
    }
    return this.dispatchNow({
      origin: this.incident.origin,
      reason: this.incident.reason,
      motionPattern: this.incident.motionPattern,
      location: params.location,
      contacts: params.contacts,
      userName: params.userName,
      hardwareBoot: this.incident.hardwareBoot,
      hardwareSosId: this.incident.hardwareSosId,
      nowMs,
    });
  }

  /**
   * 5-minute false-alarm correction workflow after dispatch.
   * - Rejects physical double-press gestures outside the 5-minute window.
   * - Sends ONE correction ONLY if originalDispatchSent was genuinely true.
   */
  async markFalseAlarm(params: {
    source: "esp32_button" | "app";
    userName: string;
    nowMs?: number;
  }): Promise<GlobalSosActionOutcome> {
    const nowMs = params.nowMs ?? Date.now();
    if (this.correctionInFlight) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "correction_in_flight",
        ...this.getSnapshot(),
      };
    }
    if (!this.incident) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "no_active_incident",
        ...this.getSnapshot(),
      };
    }
    if (this.incident.phase === "verifying") {
      return this.cancelDuringVerification(nowMs);
    }
    if (this.incident.phase !== "dispatched") {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "already_closed_or_false_alarm",
        ...this.getSnapshot(),
      };
    }

    const windowEndsMs = this.incident.falseAlarmWindowEndsAt
      ? Date.parse(this.incident.falseAlarmWindowEndsAt)
      : 0;
    if (!Number.isFinite(windowEndsMs) || nowMs > windowEndsMs) {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "false_alarm_window_expired",
        ...this.getSnapshot(),
      };
    }

    this.correctionInFlight = true;
    try {
      const triggeredAt = new Date(nowMs).toISOString();
      let correction: GlobalSosCorrectionRecord;

      if (!this.incident.originalDispatchSent) {
        correction = {
          triggeredAt,
          source: params.source,
          correctionSent: false,
          dispatchStatus: "pending",
          recipients: [],
          summary:
            "Original alert was never delivered automatically; incident marked as false alarm locally without sending a correction.",
        };
      } else {
        const sentTo = this.incident.recipients.filter((r) =>
          isConfirmedDispatchStatus(r.status),
        );
        const result = await this.transport.dispatchFalseAlarmCorrection({
          incident: this.incident,
          recipients: sentTo,
          userName: params.userName,
        });
        const correctionSent =
          result.originalSent || isConfirmedDispatchStatus(result.overallStatus);
        correction = {
          triggeredAt,
          source: params.source,
          correctionSent,
          dispatchStatus: result.overallStatus,
          recipients: result.recipients,
          summary: result.summary,
        };
      }

      this.incident = {
        ...this.incident,
        phase: "false_alarm",
        resolvedAt: triggeredAt,
        correction,
      };

      return {
        changed: true,
        dispatchedNow: false,
        correctionDispatchedNow: correction.correctionSent,
        ...this.getSnapshot(),
      };
    } finally {
      this.correctionInFlight = false;
    }
  }

  /**
   * Deliberate application-only resolution (always permitted, including after 5 minutes).
   */
  resolveIncident(params?: {
    note?: string;
    nowMs?: number;
  }): GlobalSosActionOutcome {
    const nowMs = params?.nowMs ?? Date.now();
    if (!this.incident || this.incident.phase !== "dispatched") {
      return {
        changed: false,
        dispatchedNow: false,
        correctionDispatchedNow: false,
        rejectedReason: "not_dispatched",
        ...this.getSnapshot(),
      };
    }
    const resolvedIso = new Date(nowMs).toISOString();
    this.incident = {
      ...this.incident,
      phase: "resolved",
      resolvedAt: resolvedIso,
      resolutionNote:
        params?.note ?? "Deliberately resolved by user in Sahay application.",
    };
    return {
      changed: true,
      dispatchedNow: false,
      correctionDispatchedNow: false,
      ...this.getSnapshot(),
    };
  }

  attachEventId(eventId: string): void {
    if (!this.incident) return;
    this.incident = { ...this.incident, eventId };
  }
}
