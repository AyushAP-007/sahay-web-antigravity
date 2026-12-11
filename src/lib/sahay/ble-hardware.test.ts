import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  APP_GPS_MAX_AGE_MS,
  buildAppLocationPayload,
  buildSosAckPayload,
  buildSosCancelPayload,
  HardwareEventDeduplicator,
  NewlineFrameDecoder,
  orientationFromAccel,
  parseHardwareLine,
} from "./hardware-protocol.ts";
import { Esp32BleAdapter } from "./ble-hardware.ts";
import {
  HardwareSosTracker,
  shouldAutoEscalatePendingCheckIn,
} from "./hardware-sos.ts";
import type { DeviceStatus, PendingCheckIn, PhoneLocation } from "./models.ts";
import { computeRisk } from "./safety.ts";
import { createEmergencyEvent } from "./services.ts";

describe("BLE hardware protocol parser & framing", () => {
  it("reassembles multi-chunk BLE TX notifications split mid-JSON", () => {
    const decoder = new NewlineFrameDecoder();
    const fullTelemetry =
      '{"type":"telemetry","protocolVersion":1,"dev":"SAHAY-F005","boot":1,"seq":42,"t":9000,"mpu":true,"ax":0.04,"ay":-0.12,"az":0.99,"aMag":1.00,"gx":1.2,"gy":-0.8,"gz":0.3,"gMag":1.5,"tempC":31.4,"dyn":0.021,"rms":0.018,"gAvg":1.1,"peaks":0,"cvT":0.00,"cvA":0.00,"still":true,"maxA":1.04,"minA":0.96,"maxG":4,"maxJ":12,"label":"idle","baseScore":8}\n';

    const chunkSize = 20;
    const emitted: string[] = [];
    for (let i = 0; i < fullTelemetry.length; i += chunkSize) {
      emitted.push(...decoder.pushText(fullTelemetry.slice(i, i + chunkSize)));
    }

    assert.equal(emitted.length, 1);
    const parsed = parseHardwareLine(emitted[0]);
    assert.equal(parsed.kind, "event");
    assert.equal(parsed.event?.type, "telemetry");
    if (parsed.event?.type === "telemetry") {
      assert.equal(parsed.event.dev, "SAHAY-F005");
      assert.equal(parsed.event.seq, 42);
      assert.equal(parsed.event.aMag, 1.0);
      assert.equal(parsed.event.label, "idle");
      assert.equal(parsed.event.baseScore, 8);
    }
  });

  it("parses both Serial EVENT: lines and bare BLE JSON lines accurately", () => {
    const serialResult = parseHardwareLine(
      'EVENT: {"type":"motion","protocolVersion":1,"dev":"SAHAY-F005","seq":5,"kind":"incident","label":"fall","baseScore":72,"t":4000,"locSource":"app","gpsFix":true,"lat":18.5204,"lon":73.8567,"accuracyM":14.2,"ts":"2026-12-10T10:00:00.000Z","neo6mFix":false}',
      { requireEventPrefix: true },
    );
    assert.equal(serialResult.kind, "event");
    assert.equal(serialResult.event?.type, "motion");

    const bleCmd = parseHardwareLine(
      '{"type":"command_result","protocolVersion":1,"dev":"SAHAY-F005","boot":2,"seq":18,"commandId":3,"command":"sos_cancel","accepted":true,"reason":"sos_cancelled","t":8500}',
    );
    assert.equal(bleCmd.kind, "event");
    assert.equal(bleCmd.event?.type, "command_result");
    if (bleCmd.event?.type === "command_result") {
      assert.equal(bleCmd.event.accepted, true);
      assert.equal(bleCmd.event.command, "sos_cancel");
    }

    const malformed = parseHardwareLine('{"type":"motion","label":"flying"}');
    assert.equal(malformed.kind, "malformed");
  });

  it("deduplicates SOS confirmation resends while allowing new boots and states", () => {
    const dedup = new HardwareEventDeduplicator();

    const firstConfirmed = parseHardwareLine(
      '{"type":"sos","state":"confirmed","source":"button","id":1,"boot":10,"seq":50}',
    ).event!;
    const resendConfirmed = parseHardwareLine(
      '{"type":"sos","state":"confirmed","source":"button","id":1,"boot":10,"seq":55}',
    ).event!;
    const closedSos = parseHardwareLine(
      '{"type":"sos","state":"closed","source":"button","id":1,"boot":10,"seq":60}',
    ).event!;
    const afterReboot = parseHardwareLine(
      '{"type":"sos","state":"confirmed","source":"button","id":1,"boot":11,"seq":2}',
    ).event!;

    assert.equal(dedup.shouldAccept(firstConfirmed), true);
    assert.equal(dedup.shouldAccept(resendConfirmed), false);
    assert.equal(dedup.shouldAccept(closedSos), true);
    assert.equal(dedup.shouldAccept(afterReboot), true);
  });

  it("enforces fresh authoritative App GPS and rejects stale or unavailable fixes", () => {
    const baseTime = Date.parse("2026-12-10T12:00:00.000Z");
    const validLoc: PhoneLocation = {
      latitude: 18.52043,
      longitude: 73.856744,
      accuracy: 12.34,
      available: true,
      permission: "granted",
      updatedAt: new Date(baseTime - 5000).toISOString(),
      message: null,
    };

    const payloadJson = buildAppLocationPayload(validLoc, {
      seq: 7,
      nowMs: baseTime,
    });
    assert.ok(payloadJson);
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    assert.equal(parsed.type, "location_update");
    assert.equal(parsed.source, "app");
    assert.equal(parsed.valid, true);
    assert.equal(parsed.seq, 7);
    assert.equal(parsed.ageMs, 5000);
    assert.equal(parsed.accuracyM, 12.3);

    const staleLoc: PhoneLocation = {
      ...validLoc,
      updatedAt: new Date(baseTime - APP_GPS_MAX_AGE_MS - 1000).toISOString(),
    };
    assert.equal(buildAppLocationPayload(staleLoc, { seq: 8, nowMs: baseTime }), null);

    const unavailableLoc: PhoneLocation = {
      ...validLoc,
      available: false,
      latitude: null,
      longitude: null,
    };
    assert.equal(
      buildAppLocationPayload(unavailableLoc, { seq: 9, nowMs: baseTime }),
      null,
    );
  });

  it("builds valid sos_ack and sos_cancel command payloads and derives orientation", () => {
    assert.deepEqual(
      JSON.parse(buildSosAckPayload({ boot: 4, id: 2, commandId: 11 })),
      { type: "sos_ack", boot: 4, id: 2, commandId: 11 },
    );
    assert.deepEqual(
      JSON.parse(buildSosCancelPayload({ boot: 4, id: 2, commandId: 12 })),
      { type: "sos_cancel", boot: 4, id: 2, commandId: 12 },
    );
    assert.equal(orientationFromAccel(0.05, -0.02, 0.99), "upright (z+)");
    assert.equal(orientationFromAccel(0.05, -0.02, -0.99), "inverted (z-)");
  });

  it("processes incoming fragmented BLE text stream in Esp32BleAdapter", () => {
    const adapter = new Esp32BleAdapter();
    const received: string[] = [];
    (adapter as unknown as { handlers: { onEvent: (ev: { type: string }) => void } }).handlers = {
      onEvent: (ev) => {
        received.push(ev.type);
      },
    };

    adapter.processIncomingText('{"type":"system","status":"connected",');
    assert.equal(received.length, 0);
    adapter.processIncomingText('"fw":"sahay-motion-0.4-ble","boot":1,"seq":1}\n');
    assert.deepEqual(received, ["system"]);
  });
});

describe("Hardware SOS lifecycle authority, deduplication, and source distinction", () => {
  it("prevents app pending check-in auto-expiry from firing for hardware SOS countdowns", () => {
    const now = Date.parse("2026-12-11T07:00:30.000Z");
    const risk = computeRisk({
      motion: "fall",
      hour: 12,
      locationAvailable: true,
      journey: null,
      nightRiskBoost: false,
      lowBattery: false,
      motionSimulated: false,
      deviceSimulated: false,
      now,
    });

    const hwPending: PendingCheckIn = {
      id: "checkin-hw-1",
      reason: "ESP32 detected fall",
      motionPattern: "fall",
      risk,
      eventType: "FALL_SUSPECTED",
      createdAt: "2026-12-11T07:00:00.000Z",
      expiresAt: "2026-12-11T07:00:10.000Z",
      journeyId: null,
      hardwareSos: { boot: 2, id: 1, source: "fall" },
    };
    const simPending: PendingCheckIn = { ...hwPending, id: "checkin-sim-1", hardwareSos: null };

    assert.equal(shouldAutoEscalatePendingCheckIn(hwPending, now), false);
    assert.equal(shouldAutoEscalatePendingCheckIn(simPending, now), true);
  });

  it("handles 'I need help' during countdown and subsequent firmware 'confirmed' without duplicate event", () => {
    const tracker = new HardwareSosTracker();
    const pendingRes = tracker.ingestSosEvent({
      type: "sos",
      state: "pending",
      source: "button",
      boot: 7,
      id: 1,
      countdownMs: 10000,
    });
    assert.equal(pendingRes.openCheckIn, true);
    assert.equal(pendingRes.recordEvent, false);

    // User presses "I need help" before firmware countdown finishes
    const escalate = tracker.markEscalatedByUser(7, 1);
    assert.equal(escalate.recordEventNow, true);

    // Clicking "I need help" again or receiving firmware "confirmed" must not create a second event
    assert.equal(tracker.markEscalatedByUser(7, 1).recordEventNow, false);
    const confirmRes = tracker.ingestSosEvent({
      type: "sos",
      state: "confirmed",
      source: "button",
      boot: 7,
      id: 1,
      countdownMs: 0,
    });
    assert.equal(confirmRes.recordEvent, false);
    assert.equal(confirmRes.shouldSendAck, true);
    assert.equal(confirmRes.clearCheckIn, true);
    assert.equal(confirmRes.activeSos?.state, "confirmed");
  });

  it("handles 'I am okay' sos_cancel lifecycle and firmware command_result responses for pending and confirmed SOS", () => {
    const tracker = new HardwareSosTracker();
    tracker.ingestSosEvent({
      type: "sos",
      state: "confirmed",
      source: "fall",
      boot: 9,
      id: 3,
      countdownMs: 0,
    });

    const cancelPendingView = tracker.markCancelRequested(9, 3);
    assert.equal(cancelPendingView?.cancelRequested, true);

    // Rejected while still active -> keep active SOS, clear cancelRequested
    const rejected = tracker.applyCommandResult({
      type: "command_result",
      command: "sos_cancel",
      commandId: 1,
      accepted: false,
      reason: "busy_retry",
    });
    assert.equal(rejected.cancelRejected, true);
    assert.equal(rejected.clearedByCancel, false);
    assert.equal(rejected.activeSos?.id, 3);

    // Accepted cancellation clears active SOS
    tracker.markCancelRequested(9, 3);
    const accepted = tracker.applyCommandResult({
      type: "command_result",
      command: "sos_cancel",
      commandId: 2,
      accepted: true,
      reason: "sos_cancelled",
    });
    assert.equal(accepted.clearedByCancel, true);
    assert.equal(accepted.activeSos, null);
  });

  it("prevents duplicate confirmed events across SOS resends and BLE reconnect synchronization", () => {
    const tracker = new HardwareSosTracker();
    const firstConfirmed = tracker.ingestSosEvent({
      type: "sos",
      state: "confirmed",
      source: "button",
      boot: 12,
      id: 4,
    });
    assert.equal(firstConfirmed.recordEvent, true);
    assert.equal(firstConfirmed.shouldSendAck, true);
    tracker.markAcknowledged(12, 4);

    // Simulated BLE disconnect + reconnect where firmware bleNeedInitialSync replays (boot: 12, id: 4)
    tracker.clearActivePointerOnDisconnect();
    const adapter = new Esp32BleAdapter();
    adapter.processIncomingText(
      '{"type":"sos","state":"confirmed","source":"button","id":4,"boot":12,"seq":99}\n',
    );
    const reconnectSync = tracker.ingestSosEvent({
      type: "sos",
      state: "confirmed",
      source: "button",
      boot: 12,
      id: 4,
      seq: 99,
    });
    assert.equal(reconnectSync.recordEvent, false);
    assert.equal(reconnectSync.isDuplicateReplay, true);
    assert.equal(reconnectSync.activeSos?.id, 4);
    assert.equal(reconnectSync.activeSos?.acknowledged, true);

    // Same boot/id after another resend while unacked must still never duplicate event
    const trackerUnacked = new HardwareSosTracker();
    assert.equal(
      trackerUnacked.ingestSosEvent({
        type: "sos",
        state: "confirmed",
        source: "impact",
        boot: 15,
        id: 1,
      }).recordEvent,
      true,
    );
    const resend = trackerUnacked.ingestSosEvent({
      type: "sos",
      state: "confirmed",
      source: "impact",
      boot: 15,
      id: 1,
    });
    assert.equal(resend.recordEvent, false);
    assert.equal(resend.shouldSendAck, true);
  });

  it("updates existing pending check-in cleanly when BLE reconnects mid-countdown", () => {
    const tracker = new HardwareSosTracker();
    const initial = tracker.ingestSosEvent({
      type: "sos",
      state: "pending",
      source: "button",
      boot: 18,
      id: 2,
      countdownMs: 10000,
    });
    assert.equal(initial.openCheckIn, true);
    assert.equal(initial.logActivity, true);

    tracker.clearActivePointerOnDisconnect();
    const onReconnect = tracker.ingestSosEvent({
      type: "sos",
      state: "pending",
      source: "button",
      boot: 18,
      id: 2,
      countdownMs: 6000,
    });
    assert.equal(onReconnect.openCheckIn, false);
    assert.equal(onReconnect.updateExistingCheckIn, true);
    assert.equal(onReconnect.logActivity, false);
    assert.equal(onReconnect.recordEvent, false);
  });

  it("distinguishes real ESP32 hardware vs simulated sources without changing Risk Engine scores", () => {
    const hwRisk = computeRisk({
      motion: "fall",
      hour: 14,
      locationAvailable: true,
      journey: null,
      nightRiskBoost: true,
      lowBattery: false,
      motionSimulated: false,
      deviceSimulated: false,
    });
    const simRisk = computeRisk({
      motion: "fall",
      hour: 14,
      locationAvailable: true,
      journey: null,
      nightRiskBoost: true,
      lowBattery: false,
      motionSimulated: true,
      deviceSimulated: true,
    });

    assert.equal(hwRisk.score, simRisk.score);
    assert.equal(hwRisk.level, simRisk.level);
    assert.equal(hwRisk.factors?.find((f) => f.id === "motion")?.source, "hardware_motion");
    assert.equal(simRisk.factors?.find((f) => f.id === "motion")?.source, "simulated_motion");

    const location: PhoneLocation = {
      latitude: 18.52,
      longitude: 73.85,
      accuracy: 10,
      available: true,
      permission: "granted",
      updatedAt: new Date().toISOString(),
      message: null,
    };
    const hwDevice: DeviceStatus = {
      id: "SAHAY-F005",
      userId: "u1",
      connectionStatus: "connected",
      battery: 80,
      gpsStatus: "available",
      communicationStatus: "online",
      lastSeen: new Date().toISOString(),
      firmwareVersion: "sahay-motion-0.4-ble",
      simulationMode: false,
      transport: "ble",
      sensor: {
        motionPattern: "fall",
        accelMagnitude: 2.9,
        orientation: "inverted",
        sampledAt: new Date().toISOString(),
        simulated: false,
        source: "esp32_ble",
      },
    };
    const simDevice: DeviceStatus = {
      ...hwDevice,
      simulationMode: true,
      transport: "none",
      sensor: { ...hwDevice.sensor, simulated: true, source: "simulated" },
    };

    const hwEvent = createEmergencyEvent({
      userId: "u1",
      type: "FALL_SUSPECTED",
      location,
      device: hwDevice,
      enabledContacts: 1,
      riskLevel: hwRisk.level,
      riskScore: hwRisk.score,
      riskReasons: hwRisk.reasons,
      responseAction: "notify_contacts",
      motionPattern: "fall",
      journeyId: null,
      confirmed: false,
    });
    const simEvent = createEmergencyEvent({
      userId: "u1",
      type: "FALL_SUSPECTED",
      location,
      device: simDevice,
      enabledContacts: 1,
      riskLevel: simRisk.level,
      riskScore: simRisk.score,
      riskReasons: simRisk.reasons,
      responseAction: "notify_contacts",
      motionPattern: "fall",
      journeyId: null,
      confirmed: false,
    });

    assert.equal(hwEvent.source, "esp32_ble");
    assert.equal(hwEvent.deviceStatus.simulationMode, false);
    assert.equal(simEvent.source, "phone");
    assert.equal(simEvent.deviceStatus.simulationMode, true);
  });
});
