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
import type { PhoneLocation } from "./models.ts";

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
