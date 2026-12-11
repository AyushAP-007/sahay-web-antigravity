import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTO_VERIFICATION_COUNTDOWN_MS,
  FALSE_ALARM_CORRECTION_WINDOW_MS,
  GlobalSosController,
  prototypeBrowserTransport,
  type SosDispatchTransport,
} from "./global-sos.ts";
import { MotionIncidentAggregator } from "./motion-aggregator.ts";
import {
  buildAppLocationPayload,
  buildSosAckPayload,
  buildSosCancelPayload,
  buildSosConfirmPayload,
  buildSosTriggerPayload,
  parseHardwareLine,
} from "./hardware-protocol.ts";
import type { EmergencyContact, PhoneLocation } from "./models.ts";
import { emptyLibrary, saveActiveSession, viewFromLibrary, hydrateLibrary } from "./profiles.ts";

const CONTACTS: EmergencyContact[] = [
  {
    id: "c1",
    userId: "u1",
    name: "Priya",
    phone: "+919876543210",
    relationship: "Sister",
    priority: 1,
    enabled: true,
  },
  {
    id: "c2",
    userId: "u1",
    name: "Meera",
    phone: "+919811122233",
    relationship: "Friend",
    priority: 2,
    enabled: true,
  },
];

const AVAILABLE_LOCATION: PhoneLocation = {
  latitude: 18.5204,
  longitude: 73.8567,
  accuracy: 11,
  available: true,
  permission: "granted",
  updatedAt: "2026-12-11T08:00:00.000Z",
  message: null,
};

const UNAVAILABLE_LOCATION: PhoneLocation = {
  latitude: null,
  longitude: null,
  accuracy: null,
  available: false,
  permission: "denied",
  updatedAt: null,
  message: "Location permission denied",
};

function makeRelayTransport(): {
  transport: SosDispatchTransport;
  alertCalls: number;
  correctionCalls: number;
  correctionRecipients: string[][];
} {
  const state = {
    alertCalls: 0,
    correctionCalls: 0,
    correctionRecipients: [] as string[][],
    transport: {
      dispatchAlert: ({ contacts }) => {
        state.alertCalls += 1;
        const enabled = contacts.filter((c) => c.enabled);
        return {
          overallStatus: "submitted" as const,
          originalSent: enabled.length > 0,
          summary: `Submitted alert to ${enabled.length} contacts.`,
          recipients: enabled.map((c) => ({
            contactId: c.id,
            name: c.name,
            phone: c.phone,
            status: "submitted" as const,
            channel: "webhook_relay" as const,
            detail: "Accepted by relay",
            attemptedAt: "2026-12-11T08:00:30.000Z",
          })),
        };
      },
      dispatchFalseAlarmCorrection: ({ recipients }) => {
        state.correctionCalls += 1;
        state.correctionRecipients.push(recipients.map((r) => r.contactId));
        return {
          overallStatus: "sent" as const,
          originalSent: true,
          summary: `Correction dispatched to ${recipients.length} contacts.`,
          recipients: recipients.map((r) => ({
            ...r,
            status: "sent" as const,
            attemptedAt: "2026-12-11T08:01:30.000Z",
          })),
        };
      },
    } satisfies SosDispatchTransport,
  };
  return state;
}

describe("Abnormal motion aggregation & global SOS controller (all 16 scenarios)", () => {
  it("1. One physical fall producing simultaneous accel, jerk, and orientation thresholds counts as one incident", () => {
    const aggregator = new MotionIncidentAggregator({
      immediateVerifiedFall: false,
    });
    const t0 = 1_000_000;

    const accelSpike = aggregator.ingest({
      incidentKey: "cluster-1-fall",
      kind: "fall",
      timestampMs: t0,
      physicalClusterId: "phys-fall-1",
    });
    const simultaneousJerk = aggregator.ingest({
      incidentKey: "cluster-1-jerk",
      kind: "jerk",
      timestampMs: t0 + 150,
      physicalClusterId: "phys-fall-1",
    });
    const repeatedPacket = aggregator.ingest({
      incidentKey: "cluster-1-fall",
      kind: "fall",
      timestampMs: t0 + 300,
    });

    assert.equal(accelSpike.counted, true);
    assert.equal(simultaneousJerk.counted, false);
    assert.equal(simultaneousJerk.ignoreReason, "same_physical_incident_cluster");
    assert.equal(repeatedPacket.counted, false);
    assert.equal(repeatedPacket.ignoreReason, "duplicate_incident_key");
    assert.equal(aggregator.getWindowCount(t0 + 500), 1);
  });

  it("2. Two falls + one impact (or fall + jerk + struggle) inside 60s initiate automatic verification", () => {
    const agg1 = new MotionIncidentAggregator({ immediateVerifiedFall: false, immediateSustainedStruggle: false });
    const base = 2_000_000;
    assert.equal(agg1.ingest({ incidentKey: "k1", kind: "fall", timestampMs: base }).shouldTriggerVerification, false);
    assert.equal(agg1.ingest({ incidentKey: "k2", kind: "fall", timestampMs: base + 15_000 }).shouldTriggerVerification, false);
    const third = agg1.ingest({ incidentKey: "k3", kind: "impact", timestampMs: base + 30_000 });
    assert.equal(third.shouldTriggerVerification, true);
    assert.equal(third.triggerMode, "rolling_window");
    assert.equal(third.windowCount, 3);

    const agg2 = new MotionIncidentAggregator({ immediateVerifiedFall: false, immediateSustainedStruggle: false });
    assert.equal(agg2.ingest({ incidentKey: "m1", kind: "fall", timestampMs: base }).shouldTriggerVerification, false);
    assert.equal(agg2.ingest({ incidentKey: "m2", kind: "jerk", timestampMs: base + 10_000 }).shouldTriggerVerification, false);
    const m3 = agg2.ingest({ incidentKey: "m3", kind: "struggle", timestampMs: base + 20_000 });
    assert.equal(m3.shouldTriggerVerification, true);
    assert.equal(m3.triggerMode, "rolling_window");
  });

  it("3. Three events spread outside the 60s rolling window do not accumulate", () => {
    const aggregator = new MotionIncidentAggregator({ immediateVerifiedFall: false });
    const t0 = 3_000_000;
    assert.equal(aggregator.ingest({ incidentKey: "o1", kind: "impact", timestampMs: t0 }).windowCount, 1);
    assert.equal(aggregator.ingest({ incidentKey: "o2", kind: "impact", timestampMs: t0 + 35_000 }).windowCount, 2);
    // At t0 + 75_000, "o1" is 75s old (> 60s) and gets pruned before counting "o3"
    const o3 = aggregator.ingest({ incidentKey: "o3", kind: "impact", timestampMs: t0 + 75_000 });
    assert.equal(o3.windowCount, 2);
    assert.equal(o3.shouldTriggerVerification, false);
  });

  it("4. Confidently verified fall independently initiates verification immediately", () => {
    const aggregator = new MotionIncidentAggregator();
    const res = aggregator.ingest({
      incidentKey: "hw:1:inc:1",
      kind: "fall",
      timestampMs: 4_000_000,
      confident: true,
    });
    assert.equal(res.shouldTriggerVerification, true);
    assert.equal(res.triggerMode, "immediate_single");
  });

  it("5. Sustained qualifying struggle independently initiates verification immediately", () => {
    const aggregator = new MotionIncidentAggregator();
    const res = aggregator.ingest({
      incidentKey: "hw:1:inc:2",
      kind: "struggle",
      timestampMs: 5_000_000,
      confident: true,
    });
    assert.equal(res.shouldTriggerVerification, true);
    assert.equal(res.triggerMode, "immediate_single");
  });

  it("6. Normal walking, running, idle, sudden stops, and sensor errors do not trigger SOS", () => {
    const aggregator = new MotionIncidentAggregator();
    const t = 6_000_000;
    for (const [idx, kind] of (["walking", "running", "idle", "sudden_stop"] as const).entries()) {
      const r = aggregator.ingest({ incidentKey: `n-${idx}`, kind, timestampMs: t + idx * 5_000 });
      assert.equal(r.counted, false);
      assert.equal(r.shouldTriggerVerification, false);
    }
    const err = aggregator.ingest({
      incidentKey: "fault-1",
      kind: "sensor_error",
      timestampMs: t + 25_000,
      detail: "MPU6050 I2C lost",
    });
    assert.equal(err.counted, false);
    assert.equal(err.shouldTriggerVerification, false);
    assert.ok(err.deviceHealthWarning?.includes("MPU6050"));
  });

  it("7. Cancellation during 30-second verification window prevents dispatch and corrections", async () => {
    const relay = makeRelayTransport();
    const ctrl = new GlobalSosController(relay.transport);
    const t0 = 7_000_000;

    ctrl.beginVerification({
      origin: "esp32_auto_motion",
      reason: "Verified fall",
      motionPattern: "fall",
      location: AVAILABLE_LOCATION,
      nowMs: t0,
    });
    const cancelled = ctrl.cancelDuringVerification(t0 + 10_000);
    assert.equal(cancelled.incident?.phase, "cancelled");
    assert.equal(relay.alertCalls, 0);
    assert.equal(relay.correctionCalls, 0);

    // Expiring later must not dispatch cancelled incident
    const afterExpiry = await ctrl.expireVerificationIfDue({
      nowMs: t0 + 40_000,
      contacts: CONTACTS,
      userName: "Asha",
      location: AVAILABLE_LOCATION,
    });
    assert.equal(afterExpiry.dispatchedNow, false);
    assert.equal(relay.alertCalls, 0);
  });

  it("8. Expiry of 30s countdown initiates exactly one notification workflow", async () => {
    assert.equal(AUTO_VERIFICATION_COUNTDOWN_MS, 30_000);
    const relay = makeRelayTransport();
    const ctrl = new GlobalSosController(relay.transport);
    const t0 = 8_000_000;

    ctrl.beginVerification({
      origin: "esp32_auto_motion",
      reason: "Struggle detected",
      motionPattern: "struggle",
      location: AVAILABLE_LOCATION,
      nowMs: t0,
    });

    const beforeDeadline = await ctrl.expireVerificationIfDue({
      nowMs: t0 + 29_999,
      contacts: CONTACTS,
      userName: "Asha",
      location: AVAILABLE_LOCATION,
    });
    assert.equal(beforeDeadline.dispatchedNow, false);

    const atDeadline = await ctrl.expireVerificationIfDue({
      nowMs: t0 + 30_000,
      contacts: CONTACTS,
      userName: "Asha",
      location: AVAILABLE_LOCATION,
    });
    assert.equal(atDeadline.dispatchedNow, true);
    assert.equal(atDeadline.incident?.phase, "dispatched");
    assert.equal(relay.alertCalls, 1);

    const secondCall = await ctrl.expireVerificationIfDue({
      nowMs: t0 + 35_000,
      contacts: CONTACTS,
      userName: "Asha",
      location: AVAILABLE_LOCATION,
    });
    assert.equal(secondCall.dispatchedNow, false);
    assert.equal(relay.alertCalls, 1);
  });

  it("9. Manual SOS bypasses 30s automatic countdown but uses the same global incident manager", async () => {
    const relay = makeRelayTransport();
    const ctrl = new GlobalSosController(relay.transport);
    const t0 = 9_000_000;

    const manual = await ctrl.dispatchNow({
      origin: "app_manual",
      reason: "User tapped Manual SOS",
      motionPattern: "idle",
      location: AVAILABLE_LOCATION,
      contacts: CONTACTS,
      userName: "Asha",
      nowMs: t0,
    });

    assert.equal(manual.dispatchedNow, true);
    assert.equal(manual.incident?.phase, "dispatched");
    assert.equal(manual.incident?.countdownDeadlineIso, null);
    assert.equal(relay.alertCalls, 1);
    assert.ok(manual.incident?.falseAlarmWindowEndsAt);
  });

  it("10. 'I need help' during verification dispatches once without duplicate incidents", async () => {
    const relay = makeRelayTransport();
    const ctrl = new GlobalSosController(relay.transport);
    const t0 = 10_000_000;

    const v = ctrl.beginVerification({
      origin: "esp32_auto_motion",
      hardwareBoot: 4,
      hardwareSosId: 2,
      reason: "Fall",
      motionPattern: "fall",
      location: AVAILABLE_LOCATION,
      nowMs: t0,
    });
    const incidentId = v.incident!.id;

    // User clicks "I need help"
    const help = await ctrl.dispatchNow({
      origin: "esp32_auto_motion",
      hardwareBoot: 4,
      hardwareSosId: 2,
      reason: "Fall",
      motionPattern: "fall",
      location: AVAILABLE_LOCATION,
      contacts: CONTACTS,
      userName: "Asha",
      nowMs: t0 + 5_000,
    });
    assert.equal(help.dispatchedNow, true);
    assert.equal(help.incident?.id, incidentId);
    assert.equal(relay.alertCalls, 1);

    // Firmware later emits `confirmed` for the same (boot: 4, id: 2)
    const fwConfirmed = await ctrl.dispatchNow({
      origin: "esp32_auto_motion",
      hardwareBoot: 4,
      hardwareSosId: 2,
      reason: "Fall",
      motionPattern: "fall",
      location: AVAILABLE_LOCATION,
      contacts: CONTACTS,
      userName: "Asha",
      nowMs: t0 + 30_000,
    });
    assert.equal(fwConfirmed.dispatchedNow, false);
    assert.equal(relay.alertCalls, 1);
  });

  it("11. Double press within 5 minutes after successful dispatch produces exactly one correction workflow", async () => {
    assert.equal(FALSE_ALARM_CORRECTION_WINDOW_MS, 300_000);
    const relay = makeRelayTransport();
    const ctrl = new GlobalSosController(relay.transport);
    const t0 = 11_000_000;

    await ctrl.dispatchNow({
      origin: "esp32_button",
      hardwareBoot: 5,
      hardwareSosId: 1,
      reason: "Button SOS",
      motionPattern: "idle",
      location: AVAILABLE_LOCATION,
      contacts: CONTACTS,
      userName: "Asha",
      nowMs: t0,
    });

    const falseAlarm = await ctrl.markFalseAlarm({
      source: "esp32_button",
      userName: "Asha",
      nowMs: t0 + 120_000,
    });
    assert.equal(falseAlarm.correctionDispatchedNow, true);
    assert.equal(falseAlarm.incident?.phase, "false_alarm");
    assert.equal(relay.correctionCalls, 1);
    assert.deepEqual(relay.correctionRecipients[0], ["c1", "c2"]);

    // Second gesture must never dispatch another correction
    const repeat = await ctrl.markFalseAlarm({
      source: "esp32_button",
      userName: "Asha",
      nowMs: t0 + 130_000,
    });
    assert.equal(repeat.correctionDispatchedNow, false);
    assert.equal(relay.correctionCalls, 1);
  });

  it("12. Correction is never sent when the original alert was not sent", async () => {
    const spyTransport: SosDispatchTransport = {
      dispatchAlert: prototypeBrowserTransport.dispatchAlert,
      dispatchFalseAlarmCorrection: () => {
        throw new Error("Correction transport must NOT be called when original alert was not sent");
      },
    };

    const ctrl = new GlobalSosController(spyTransport);
    const t0 = 12_000_000;
    const d = await ctrl.dispatchNow({
      origin: "app_manual",
      reason: "Manual SOS in browser mode (no SMS gateway)",
      motionPattern: "idle",
      location: AVAILABLE_LOCATION,
      contacts: CONTACTS,
      userName: "Asha",
      nowMs: t0,
    });
    assert.equal(d.incident?.dispatchStatus, "user_action_required");
    assert.equal(d.incident?.originalDispatchSent, false);

    const fa = await ctrl.markFalseAlarm({
      source: "app",
      userName: "Asha",
      nowMs: t0 + 60_000,
    });
    assert.equal(fa.incident?.phase, "false_alarm");
    assert.equal(fa.correctionDispatchedNow, false);
    assert.equal(fa.incident?.correction?.correctionSent, false);
  });

  it("13. Double press after 5-minute window cannot accidentally cancel dispatched incident; explicit resolve succeeds", async () => {
    const relay = makeRelayTransport();
    const ctrl = new GlobalSosController(relay.transport);
    const t0 = 13_000_000;

    await ctrl.dispatchNow({
      origin: "esp32_button",
      hardwareBoot: 6,
      hardwareSosId: 1,
      reason: "Button SOS",
      motionPattern: "idle",
      location: AVAILABLE_LOCATION,
      contacts: CONTACTS,
      userName: "Asha",
      nowMs: t0,
    });

    const lateDoublePress = await ctrl.markFalseAlarm({
      source: "esp32_button",
      userName: "Asha",
      nowMs: t0 + 300_001,
    });
    assert.equal(lateDoublePress.changed, false);
    assert.equal(lateDoublePress.rejectedReason, "false_alarm_window_expired");
    assert.equal(lateDoublePress.incident?.phase, "dispatched");
    assert.equal(relay.correctionCalls, 0);

    const deliberateResolve = ctrl.resolveIncident({
      note: "User resolved intentionally past 5-min window",
      nowMs: t0 + 360_000,
    });
    assert.equal(deliberateResolve.incident?.phase, "resolved");
  });

  it("14. BLE reconnection, retransmission, app refresh, and extra motion incidents preserve deadlines without duplicates", async () => {
    const relay = makeRelayTransport();
    const ctrl1 = new GlobalSosController(relay.transport);
    const t0 = 14_000_000;

    const initial = ctrl1.beginVerification({
      origin: "esp32_auto_motion",
      hardwareBoot: 9,
      hardwareSosId: 3,
      reason: "Fall detected",
      motionPattern: "fall",
      location: AVAILABLE_LOCATION,
      countdownMs: 30_000,
      nowMs: t0,
    });
    const originalDeadline = initial.incident!.countdownDeadlineIso!;

    // Further abnormal motion during active SOS enriches instead of restarting deadline
    ctrl1.beginVerification({
      origin: "esp32_auto_motion",
      hardwareBoot: 9,
      hardwareSosId: 3,
      reason: "Another impact",
      motionPattern: "impact",
      location: AVAILABLE_LOCATION,
      nowMs: t0 + 10_000,
    });
    assert.equal(ctrl1.getSnapshot().incident?.countdownDeadlineIso, originalDeadline);
    assert.deepEqual(ctrl1.getSnapshot().incident?.relatedMotionEvents, ["fall", "impact"]);

    // Persist through ProfileLibrary roundtrip (simulating browser refresh)
    let lib = emptyLibrary();
    const view = viewFromLibrary(lib);
    const saved = saveActiveSession(
      {
        ...lib,
        activeUserId: "u1",
        records: [
          {
            profile: { id: "u1", name: "Asha", email: "asha@example.com", phone: "+919999999999" },
            contacts: CONTACTS,
            events: [],
            activity: [],
            notifications: [],
            device: view.device,
            location: AVAILABLE_LOCATION,
            settings: view.settings,
            journey: null,
            pendingCheckIn: null,
            globalSos: ctrl1.getSnapshot().incident,
            processedHardwareSosKeys: ctrl1.getSnapshot().processedHardwareKeys,
          },
        ],
      },
      {
        ...view,
        user: { id: "u1", name: "Asha", email: "asha@example.com", phone: "+919999999999" },
        globalSos: ctrl1.getSnapshot().incident,
        processedHardwareSosKeys: ctrl1.getSnapshot().processedHardwareKeys,
      },
    );
    lib = hydrateLibrary(JSON.parse(JSON.stringify(saved)));
    const restoredView = viewFromLibrary(lib);

    const ctrl2 = new GlobalSosController(relay.transport, {
      incident: restoredView.globalSos ?? null,
      processedHardwareKeys: restoredView.processedHardwareSosKeys ?? [],
    });

    // BLE reconnect retransmission of pending SOS does not restart deadline
    ctrl2.beginVerification({
      origin: "esp32_auto_motion",
      hardwareBoot: 9,
      hardwareSosId: 3,
      reason: "Fall detected",
      motionPattern: "fall",
      location: AVAILABLE_LOCATION,
      countdownMs: 30_000,
      nowMs: t0 + 20_000,
    });
    assert.equal(ctrl2.getSnapshot().incident?.countdownDeadlineIso, originalDeadline);
  });

  it("15. Missing GPS never blocks SOS dispatch and records unavailable location clearly", async () => {
    const relay = makeRelayTransport();
    const ctrl = new GlobalSosController(relay.transport);
    const outcome = await ctrl.dispatchNow({
      origin: "app_manual",
      reason: "Manual SOS without GPS",
      motionPattern: "idle",
      location: UNAVAILABLE_LOCATION,
      contacts: CONTACTS,
      userName: "Asha",
      nowMs: 15_000_000,
    });
    assert.equal(outcome.dispatchedNow, true);
    assert.equal(outcome.incident?.locationSnapshot.available, false);
    assert.equal(relay.alertCalls, 1);
  });

  it("16. Firmware v0.5 JSON motion/SOS frames and BLE RX confirm/trigger commands remain protocol-compatible", () => {
    const fwMotionLine =
      '{"type":"motion","protocolVersion":1,"dev":"SAHAY-F005","boot":3,"seq":21,"incidentId":4,"confident":true,"windowCount":1,"kind":"incident","label":"fall","baseScore":72,"t":12000,"locSource":"none","gpsFix":false,"neo6mFix":false}';
    const parsed = parseHardwareLine(fwMotionLine);
    assert.equal(parsed.kind, "event");
    if (parsed.event?.type === "motion") {
      assert.equal(parsed.event.incidentId, 4);
      assert.equal(parsed.event.confident, true);
      assert.equal(parsed.event.windowCount, 1);
      const agg = new MotionIncidentAggregator();
      const decision = agg.ingestHardwareMotion(parsed.event, 50_000);
      assert.equal(decision?.shouldTriggerVerification, true);
    }

    assert.deepEqual(
      JSON.parse(buildSosConfirmPayload({ boot: 3, id: 2, commandId: 8 })),
      { type: "sos_confirm", boot: 3, id: 2, commandId: 8 },
    );
    assert.deepEqual(
      JSON.parse(buildSosTriggerPayload({ commandId: 9, source: "app" })),
      { type: "sos_trigger", source: "app", commandId: 9 },
    );
    assert.ok(buildSosAckPayload({ boot: 3, id: 2, commandId: 10 }).includes("sos_ack"));
    assert.ok(buildSosCancelPayload({ boot: 3, id: 2, commandId: 11 }).includes("sos_cancel"));
    assert.ok(
      buildAppLocationPayload(AVAILABLE_LOCATION, {
        seq: 1,
        nowMs: Date.parse(AVAILABLE_LOCATION.updatedAt!) + 2000,
      })?.includes("location_update"),
    );
  });
});
