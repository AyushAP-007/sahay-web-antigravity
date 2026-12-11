import type {
  HardwareCommandResultEvent,
  HardwareSosEvent,
} from "./hardware-protocol.ts";
import type { PendingCheckIn } from "./models.ts";

export interface HardwareSosRecord {
  boot: number;
  id: number;
  state: HardwareSosEvent["state"];
  source: string;
  countdownMs?: number;
  eventRecorded: boolean;
  escalatedByUser: boolean;
  acknowledged: boolean;
  cancelRequested: boolean;
}

export interface HardwareActiveSosView {
  boot: number;
  id: number;
  state: "pending" | "confirmed";
  source: string;
  countdownMs?: number;
  acknowledged: boolean;
  cancelRequested: boolean;
}

export interface HardwareSosTransition {
  record: HardwareSosRecord;
  activeSos: HardwareActiveSosView | null;
  recordEvent: boolean;
  shouldSendAck: boolean;
  openCheckIn: boolean;
  updateExistingCheckIn: boolean;
  clearCheckIn: boolean;
  isDuplicateReplay: boolean;
  logActivity: boolean;
}

function sosKey(boot: number, id: number): string {
  return `${Math.floor(boot)}:${Math.floor(id)}`;
}

/**
 * Pure (boot, id)-keyed state tracker for ESP32 hardware SOS lifecycles.
 * Preserves identity across BLE reconnects so resends and initial sync
 * never record duplicate emergency events.
 */
export class HardwareSosTracker {
  private records = new Map<string, HardwareSosRecord>();
  private activeKey: string | null = null;

  ingestSosEvent(ev: HardwareSosEvent): HardwareSosTransition {
    const key = sosKey(ev.boot, ev.id);
    const prev = this.records.get(key);

    if (ev.state === "pending") {
      const record: HardwareSosRecord = prev
        ? {
            ...prev,
            state: prev.escalatedByUser ? prev.state : "pending",
            source: ev.source || prev.source,
            countdownMs: ev.countdownMs ?? prev.countdownMs,
          }
        : {
            boot: ev.boot,
            id: ev.id,
            state: "pending",
            source: ev.source,
            countdownMs: ev.countdownMs,
            eventRecorded: false,
            escalatedByUser: false,
            acknowledged: false,
            cancelRequested: false,
          };

      this.records.set(key, record);
      this.activeKey = record.escalatedByUser || record.state === "cancelled" || record.state === "false_alarm" || record.state === "closed"
        ? (this.activeKey === key ? key : this.activeKey)
        : key;

      const isAlreadyOpen = Boolean(prev);
      const suppressPrompt = record.escalatedByUser || record.cancelRequested;

      return {
        record,
        activeSos: this.toActiveView(record),
        recordEvent: false,
        shouldSendAck: false,
        openCheckIn: !isAlreadyOpen && !suppressPrompt,
        updateExistingCheckIn: isAlreadyOpen && !suppressPrompt,
        clearCheckIn: false,
        isDuplicateReplay: isAlreadyOpen,
        logActivity: !isAlreadyOpen,
      };
    }

    if (ev.state === "confirmed") {
      // Once cancelled locally with firmware or already recorded, do not re-record
      const alreadyTerminal =
        prev?.state === "cancelled" ||
        prev?.state === "false_alarm" ||
        prev?.state === "closed";

      const alreadyRecorded = Boolean(prev?.eventRecorded);
      const record: HardwareSosRecord = prev
        ? {
            ...prev,
            state: alreadyTerminal ? prev.state : "confirmed",
            source: ev.source || prev.source,
            countdownMs: 0,
            eventRecorded: prev.eventRecorded || !alreadyTerminal,
          }
        : {
            boot: ev.boot,
            id: ev.id,
            state: "confirmed",
            source: ev.source,
            countdownMs: 0,
            eventRecorded: true,
            escalatedByUser: false,
            acknowledged: false,
            cancelRequested: false,
          };

      this.records.set(key, record);
      if (!alreadyTerminal) {
        this.activeKey = key;
      }

      return {
        record,
        activeSos: this.toActiveView(record),
        recordEvent: !alreadyRecorded && !alreadyTerminal,
        shouldSendAck: !record.acknowledged && !alreadyTerminal,
        openCheckIn: false,
        updateExistingCheckIn: false,
        clearCheckIn: true,
        isDuplicateReplay: alreadyRecorded,
        logActivity: !alreadyRecorded && !alreadyTerminal,
      };
    }

    // cancelled | false_alarm | closed
    const alreadyClosed =
      prev?.state === "cancelled" ||
      prev?.state === "false_alarm" ||
      prev?.state === "closed";

    const record: HardwareSosRecord = prev
      ? {
          ...prev,
          state: ev.state,
          countdownMs: 0,
          cancelRequested: false,
        }
      : {
          boot: ev.boot,
          id: ev.id,
          state: ev.state,
          source: ev.source,
          countdownMs: 0,
          eventRecorded: false,
          escalatedByUser: false,
          acknowledged: false,
          cancelRequested: false,
        };

    this.records.set(key, record);
    if (this.activeKey === key) {
      this.activeKey = null;
    }

    return {
      record,
      activeSos: null,
      recordEvent: false,
      shouldSendAck: false,
      openCheckIn: false,
      updateExistingCheckIn: false,
      clearCheckIn: true,
      isDuplicateReplay: alreadyClosed,
      logActivity: !alreadyClosed,
    };
  }

  /**
   * Called when user taps "I need help" during the hardware SOS countdown.
   * Ensures a single emergency event is recorded immediately and subsequent
   * firmware `confirmed` emission for the same (boot, id) only sends sos_ack.
   */
  markEscalatedByUser(boot: number, id: number): {
    recordEventNow: boolean;
    shouldAckNow: boolean;
  } {
    const key = sosKey(boot, id);
    const existing = this.records.get(key);
    if (!existing) {
      const created: HardwareSosRecord = {
        boot,
        id,
        state: "pending",
        source: "button",
        eventRecorded: true,
        escalatedByUser: true,
        acknowledged: false,
        cancelRequested: false,
      };
      this.records.set(key, created);
      this.activeKey = key;
      return { recordEventNow: true, shouldAckNow: false };
    }

    const recordEventNow = !existing.eventRecorded;
    const updated: HardwareSosRecord = {
      ...existing,
      eventRecorded: true,
      escalatedByUser: true,
    };
    this.records.set(key, updated);
    const shouldAckNow = updated.state === "confirmed" && !updated.acknowledged;
    return { recordEventNow, shouldAckNow };
  }

  markAcknowledged(boot: number, id: number): void {
    const key = sosKey(boot, id);
    const existing = this.records.get(key);
    if (!existing) return;
    this.records.set(key, { ...existing, acknowledged: true });
  }

  markCancelRequested(boot: number, id: number): HardwareActiveSosView | null {
    const key = sosKey(boot, id);
    const existing = this.records.get(key);
    if (!existing) return null;
    const updated: HardwareSosRecord = { ...existing, cancelRequested: true };
    this.records.set(key, updated);
    return this.toActiveView(updated);
  }

  applyCommandResult(ev: HardwareCommandResultEvent): {
    activeSos: HardwareActiveSosView | null;
    clearedByCancel: boolean;
    cancelRejected: boolean;
  } {
    const current = this.getActiveRecord();
    if (!current) {
      return { activeSos: null, clearedByCancel: false, cancelRejected: false };
    }

    if (ev.command === "sos_ack" && ev.accepted) {
      const updated = { ...current, acknowledged: true };
      this.records.set(sosKey(current.boot, current.id), updated);
      return {
        activeSos: this.toActiveView(updated),
        clearedByCancel: false,
        cancelRejected: false,
      };
    }

    if (ev.command === "sos_cancel") {
      if (
        ev.accepted ||
        ev.reason === "no_active_sos" ||
        ev.reason === "boot_or_sos_id_mismatch"
      ) {
        const updated: HardwareSosRecord = {
          ...current,
          state: ev.accepted ? "cancelled" : "closed",
          cancelRequested: false,
          countdownMs: 0,
        };
        this.records.set(sosKey(current.boot, current.id), updated);
        this.activeKey = null;
        return {
          activeSos: null,
          clearedByCancel: true,
          cancelRejected: false,
        };
      }

      const updated = { ...current, cancelRequested: false };
      this.records.set(sosKey(current.boot, current.id), updated);
      return {
        activeSos: this.toActiveView(updated),
        clearedByCancel: false,
        cancelRejected: true,
      };
    }

    return {
      activeSos: this.toActiveView(current),
      clearedByCancel: false,
      cancelRejected: false,
    };
  }

  getActiveRecord(): HardwareSosRecord | null {
    if (!this.activeKey) return null;
    const rec = this.records.get(this.activeKey);
    if (!rec) return null;
    if (rec.state !== "pending" && rec.state !== "confirmed") return null;
    return rec;
  }

  getActiveSos(): HardwareActiveSosView | null {
    return this.toActiveView(this.getActiveRecord());
  }

  /**
   * Clears live UI pointer on BLE disconnect while keeping (boot, id) history
   * so reconnecting during the same boot never creates duplicate events.
   */
  clearActivePointerOnDisconnect(): void {
    this.activeKey = null;
  }

  private toActiveView(record: HardwareSosRecord | null): HardwareActiveSosView | null {
    if (!record || (record.state !== "pending" && record.state !== "confirmed")) {
      return null;
    }
    return {
      boot: record.boot,
      id: record.id,
      state: record.state,
      source: record.source,
      countdownMs: record.countdownMs,
      acknowledged: record.acknowledged,
      cancelRequested: record.cancelRequested,
    };
  }
}

/**
 * The ESP32 owns its countdown and confirmation timer for hardware SOS.
 * Local app pending check-in auto-expiry only applies to non-hardware check-ins.
 */
export function shouldAutoEscalatePendingCheckIn(
  pending: PendingCheckIn | null,
  nowMs = Date.now(),
): boolean {
  if (!pending) return false;
  if (pending.hardwareSos) return false;
  const expiresMs = Date.parse(pending.expiresAt);
  if (!Number.isFinite(expiresMs)) return false;
  return nowMs >= expiresMs;
}
