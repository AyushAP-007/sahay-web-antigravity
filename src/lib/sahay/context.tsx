import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Esp32BleAdapter,
} from "./ble-hardware";
import {
  orientationFromAccel,
  type HardwareCommandResultEvent,
  type HardwareConnectionState,
  type HardwareTelemetryEvent,
  type HardwareTransport,
  type ParsedHardwareEvent,
} from "./hardware-protocol";
import {
  HardwareSosTracker,
  shouldAutoEscalatePendingCheckIn,
  type HardwareActiveSosView,
} from "./hardware-sos";
import { GlobalSosController } from "./global-sos";
import { MotionIncidentAggregator } from "./motion-aggregator";
import {
  Esp32SerialAdapter,
} from "./serial-hardware";
import type {
  AppSettings,
  DeviceStatus,
  EmergencyContact,
  EmergencyEvent,
  EventSource,
  EventType,
  GlobalSosIncident,
  Journey,
  MotionPattern,
  NotificationStatus,
  PendingCheckIn,
  PhoneLocation,
  RecipientDeliveryRecord,
  SahayState,
  UserProfile,
} from "./models";
import {
  chooseResponse,
  CHECKIN_SECONDS_DEFAULT,
  eventTypeFromMotion,
  riskFromState,
} from "./safety";
import { decideResponse } from "./agent";
import { nextDeviationObservation } from "./geo";
import {
  applyOkay,
  claimEscalation,
  escalationCommitAllowed,
  escalationEventType,
  incidentAction,
  journeyIncident,
  type EscalationFlight,
} from "./incidents";
import { simulatedSensorProvider } from "./sensors";
import {
  createActivityEntry,
  createEmergencyEvent,
  createEventNotification,
  createLocalId,
  createLocalNotification,
  createTestActivityEntries,
  getEnabledContactCount,
  requestPhoneLocation,
  simulatedDeviceService,
  watchPhoneLocation,
  locationAfterWatchUpdate,
} from "./services";
import { emptyLibrary, openDemoProfile, registerProfile, renameProfile, restoreProfile, saveActiveSession, signOutProfile, viewFromLibrary, type ProfileAccess, type ProfileLibrary } from "./profiles";
import { loadLocalState, readStoredLibrary, saveProfileLibrary } from "./storage";

function freshState(): SahayState {
  return viewFromLibrary(emptyLibrary());
}

export type HardwareActiveSos = HardwareActiveSosView;

export interface HardwareGpsAuthority {
  status: "app_fresh" | "app_unavailable";
  firmwareLocSource: string | null;
  neo6mDiagnosticFix: boolean;
  lastSentAt: string | null;
}

interface SahayContextValue {
  state: SahayState;
  ready: boolean;
  storageError: string | null;
  signUp: (profile: Omit<UserProfile, "id">) => ProfileAccess;
  signIn: (email: string) => ProfileAccess;
  enterDemo: () => void;
  signOut: () => void;
  updateProfile: (profile: Omit<UserProfile, "id">) => ProfileAccess;
  addContact: (contact: Omit<EmergencyContact, "id" | "userId">) => boolean;
  updateContact: (
    id: string,
    contact: Omit<EmergencyContact, "id" | "userId">,
  ) => boolean;
  deleteContact: (id: string) => boolean;
  toggleContact: (id: string) => boolean;
  requestLocation: () => Promise<PhoneLocation>;
  runTestSOS: () => Promise<EmergencyEvent>;
  triggerManualSos: () => Promise<EmergencyEvent>;
  markSosFalseAlarm: (source?: "app" | "esp32_button") => Promise<boolean>;
  resolveActiveSos: (note?: string) => Promise<boolean>;
  rollingMotionCount: number;
  hardwareHealthWarning: string | null;
  simulateConnection: (connectionStatus: DeviceStatus["connectionStatus"]) => void;
  simulateBattery: (low: boolean) => void;
  simulateGps: (available: boolean) => void;
  simulateMotion: (pattern: MotionPattern) => PendingCheckIn | null;
  startJourney: (input: {
    originLabel: string;
    destinationLabel: string;
    expectedMinutes: number;
    notes: string;
    originLat?: number | null;
    originLng?: number | null;
    destLat?: number | null;
    destLng?: number | null;
    selectedRoute?: Journey["selectedRoute"];
  }) => Promise<Journey>;
  checkInJourney: () => void;
  simulateJourneyDelay: () => void;
  simulateJourneyOffRoute: () => void;
  endJourney: (status?: "completed" | "cancelled") => void;
  setJourneyLocationWatch: (requested: boolean) => void;
  confirmCheckIn: (ok: boolean) => Promise<EmergencyEvent | null>;
  markNotificationsRead: () => void;
  updateSettings: (patch: Partial<AppSettings>) => void;
  setActivityEnabled: (enabled: boolean) => void;
  hardwareTransport: HardwareTransport;
  hardwareStatus: HardwareConnectionState;
  hardwareMessage: string | null;
  hardwareDeviceName: string | null;
  hardwareFirmwareVersion: string | null;
  hardwareLastReceivedAt: string | null;
  hardwareDiagnostics: string[];
  hardwareTelemetry: HardwareTelemetryEvent | null;
  hardwareActiveSos: HardwareActiveSos | null;
  hardwareGpsAuthority: HardwareGpsAuthority;
  hardwareLastCommandResult: HardwareCommandResultEvent | null;
  connectHardwareBle: () => Promise<boolean>;
  disconnectHardwareBle: () => Promise<void>;
  connectHardwareSerial: () => Promise<boolean>;
  disconnectHardwareSerial: () => Promise<void>;
  cancelHardwareSos: () => Promise<boolean>;
  sendHardwareCommand: (cmd: string) => Promise<boolean>;
}

const SahayContext = createContext<SahayContextValue | null>(null);

function withRisk(next: SahayState, extras?: { userConfirmedOk?: boolean }): SahayState {
  return { ...next, currentRisk: riskFromState(next, extras) };
}

function prependActivity(state: SahayState, entry: ReturnType<typeof createActivityEntry>): SahayState["activity"] {
  if (!state.settings.activityEnabled) return state.activity;
  return [entry, ...state.activity].slice(0, 100);
}

export function SahayProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SahayState>(freshState);
  const stateRef = useRef(state);
  const libraryRef = useRef<ProfileLibrary>(emptyLibrary());
  const escalationRef = useRef<{
    flight: EscalationFlight;
    promise: Promise<EmergencyEvent | null>;
  } | null>(null);
  const watchStopRef = useRef<(() => void) | null>(null);
  const [ready, setReady] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [rollingMotionCount, setRollingMotionCount] = useState(0);
  const [hardwareHealthWarning, setHardwareHealthWarning] = useState<string | null>(null);
  const globalSosRef = useRef(new GlobalSosController());
  const motionAggregatorRef = useRef(new MotionIncidentAggregator());

  const publish = useCallback((library: ProfileLibrary) => {
    libraryRef.current = library;
    const view = viewFromLibrary(library);
    globalSosRef.current.rehydrate({
      incident: view.globalSos ?? null,
      processedHardwareKeys: view.processedHardwareSosKeys ?? [],
    });
    stateRef.current = view;
    setState(view);
    try {
      saveProfileLibrary(library);
      setStorageError(null);
    } catch {
      setStorageError("A change could not be saved on this device.");
    }
  }, []);

  useEffect(() => {
    try {
      const stored = loadLocalState();
      publish(readStoredLibrary(stored));
      setReady(true);
    } catch (error: unknown) {
      setStorageError(
        error instanceof Error
          ? `Unable to read this device’s saved data: ${error.message}`
          : "Unable to read this device’s saved data.",
      );
      setReady(true);
    }
  }, [publish]);

  const commit = useCallback(
    (next: SahayState) => {
      const scored = withRisk(next);
      publish(saveActiveSession(libraryRef.current, scored));
    },
    [publish],
  );

  const signUp = useCallback(
    (profile: Omit<UserProfile, "id">) => {
      const base = stateRef.current.user
        ? saveActiveSession(libraryRef.current, stateRef.current)
        : libraryRef.current;
      const result = registerProfile(base, profile, createLocalId("user"));
      if (result.result.ok) publish(result.library);
      return result.result;
    },
    [publish],
  );

  const signIn = useCallback(
    (email: string) => {
      const base = stateRef.current.user
        ? saveActiveSession(libraryRef.current, stateRef.current)
        : libraryRef.current;
      const result = restoreProfile(base, email);
      if (result.result.ok) publish(result.library);
      return result.result;
    },
    [publish],
  );

  const enterDemo = useCallback(() => {
    const base = stateRef.current.user
      ? saveActiveSession(libraryRef.current, stateRef.current)
      : libraryRef.current;
    publish(openDemoProfile(base));
  }, [publish]);

  const signOut = useCallback(() => {
    publish(signOutProfile(libraryRef.current, stateRef.current));
  }, [publish]);

  const updateProfile = useCallback(
    (profile: Omit<UserProfile, "id">) => {
      const current = stateRef.current;
      if (!current.user) return { ok: false, reason: "unknown" } as const;
      const result = renameProfile(libraryRef.current, current.user.id, profile);
      if (result.result.ok) publish(result.library);
      return result.result;
    },
    [publish],
  );

  const addContact = useCallback(
    (contact: Omit<EmergencyContact, "id" | "userId">) => {
      const current = stateRef.current;
      if (!current.user) return false;
      const nextContact: EmergencyContact = {
        id: createLocalId("contact"),
        userId: current.user.id,
        ...contact,
      };
      commit({ ...current, contacts: [...current.contacts, nextContact] });
      return true;
    },
    [commit],
  );

  const updateContact = useCallback(
    (id: string, contact: Omit<EmergencyContact, "id" | "userId">) => {
      const current = stateRef.current;
      if (!current.user) return false;
      commit({
        ...current,
        contacts: current.contacts.map((item) =>
          item.id === id && item.userId === current.user?.id
            ? { ...item, ...contact }
            : item,
        ),
      });
      return true;
    },
    [commit],
  );

  const deleteContact = useCallback(
    (id: string) => {
      const current = stateRef.current;
      if (!current.user) return false;
      commit({
        ...current,
        contacts: current.contacts.filter(
          (item) => item.id !== id || item.userId !== current.user?.id,
        ),
      });
      return true;
    },
    [commit],
  );

  const toggleContact = useCallback(
    (id: string) => {
      const current = stateRef.current;
      const existing = current.contacts.find(
        (item) => item.id === id && item.userId === current.user?.id,
      );
      if (!current.user || !existing) return false;
      commit({
        ...current,
        contacts: current.contacts.map((item) =>
          item.id === id ? { ...item, enabled: !item.enabled } : item,
        ),
      });
      return true;
    },
    [commit],
  );

  const requestLocation = useCallback(async () => {
    const ownerId = stateRef.current.user?.id ?? null;
    const location = await requestPhoneLocation();
    const current = stateRef.current;
    if ((current.user?.id ?? null) !== ownerId) return location;
    commit({
      ...current,
      location,
      activity: current.user
        ? prependActivity(
            current,
            createActivityEntry(
              current.user.id,
              location.available ? "Phone location updated" : "Location check failed",
              location.available
                ? "Foreground phone GPS was captured."
                : location.message ?? "Location was not available.",
              "location",
            ),
          )
        : current.activity,
    });
    return location;
  }, [commit]);

  const recordEvent = useCallback(
    async (input: {
      type: EventType;
      confirmed: boolean | null;
      motionPattern: MotionPattern | null;
      journeyId: string | null;
      forceNotify?: boolean;
      flight?: EscalationFlight;
      requireActiveJourney?: boolean;
      source?: EventSource;
      incidentId?: string | null;
      notificationStatus?: NotificationStatus;
      notificationSummary?: string;
      recipientDeliveries?: RecipientDeliveryRecord[];
      locationOverride?: PhoneLocation;
      globalSosOverride?: GlobalSosIncident | null;
      processedHardwareSosKeysOverride?: string[];
    }): Promise<EmergencyEvent | null> => {
      const current = stateRef.current;
      const ownerId = current.user?.id;
      if (!ownerId) throw new Error("Sign in before recording an event.");
      const location = input.locationOverride ?? (await requestPhoneLocation());
      const refreshed = stateRef.current;
      const user = refreshed.user;
      if (!user || user.id !== ownerId) {
        throw new Error("Sign in before recording an event.");
      }
      if (input.flight && !escalationCommitAllowed(input.flight, refreshed)) {
        return null;
      }
      if (
        input.requireActiveJourney &&
        (!refreshed.journey ||
          refreshed.journey.id !== input.journeyId ||
          refreshed.journey.status !== "active")
      ) {
        return null;
      }
      const enabledContacts = getEnabledContactCount(refreshed.contacts, user.id);
      const risk = riskFromState({ ...refreshed, location });
      const responseAction = input.forceNotify
        ? "notify_contacts"
        : input.type === "TEST" || input.type === "MANUAL_SOS"
          ? "notify_contacts"
          : chooseResponse(risk.level, refreshed.settings.confirmBeforeEscalate);
      const event = createEmergencyEvent({
        userId: user.id,
        type: input.type,
        location,
        device: refreshed.device,
        enabledContacts,
        riskLevel: input.type === "TEST" || input.type === "MANUAL_SOS" ? "critical" : risk.level,
        riskScore: input.type === "TEST" || input.type === "MANUAL_SOS" ? 100 : risk.score,
        riskReasons:
          input.type === "TEST" || input.type === "MANUAL_SOS"
            ? ["Manual test / SOS action"]
            : risk.reasons,
        responseAction,
        motionPattern: input.motionPattern,
        journeyId: input.journeyId,
        confirmed: input.confirmed,
        source: input.source,
        incidentId: input.incidentId,
        notificationStatus: input.notificationStatus,
        notificationSummary: input.notificationSummary,
        recipientDeliveries: input.recipientDeliveries,
      });
      const notes = createEventNotification(user.id, event);
      const activity = createTestActivityEntries(user.id, event);
      const journey =
        refreshed.journey &&
        input.journeyId &&
        refreshed.journey.id === input.journeyId
          ? { ...refreshed.journey, escalationFired: true }
          : refreshed.journey;
      if (input.globalSosOverride !== undefined) {
        globalSosRef.current.attachEventId(event.id);
      }
      const snap = globalSosRef.current.getSnapshot();
      commit({
        ...refreshed,
        location,
        journey,
        events: [event, ...refreshed.events],
        notifications: [notes, ...refreshed.notifications].slice(0, 80),
        activity: refreshed.settings.activityEnabled
          ? [...activity, ...refreshed.activity].slice(0, 100)
          : refreshed.activity,
        pendingCheckIn: null,
        globalSos:
          input.globalSosOverride !== undefined ? snap.incident : refreshed.globalSos,
        processedHardwareSosKeys:
          input.processedHardwareSosKeysOverride ?? snap.processedHardwareKeys,
      });
      return event;
    },
    [commit],
  );

  const escalatePending = useCallback(
    (pending: PendingCheckIn) => {
      const ownerId = stateRef.current.user?.id;
      if (!ownerId) return Promise.resolve(null);
      const existing = escalationRef.current;
      if (existing?.flight.pendingId === pending.id) return existing.promise;
      const claim = claimEscalation(existing?.flight ?? null, pending, ownerId);
      if (!claim.started) return existing?.promise ?? Promise.resolve(null);
      const promise = recordEvent({
        type: escalationEventType(pending),
        confirmed: false,
        motionPattern: pending.motionPattern,
        journeyId: pending.journeyId,
        forceNotify: true,
        flight: claim.flight,
      }).finally(() => {
        if (escalationRef.current?.flight.pendingId === pending.id) {
          escalationRef.current = null;
        }
      });
      escalationRef.current = { flight: claim.flight, promise };
      return promise;
    },
    [recordEvent],
  );

  const runTestSOS = useCallback(async () => {
    const event = await recordEvent({
      type: "TEST",
      confirmed: true,
      motionPattern: null,
      journeyId: stateRef.current.journey?.id ?? null,
      forceNotify: true,
    });
    if (!event) throw new Error("TEST SOS could not be recorded.");
    return event;
  }, [recordEvent]);

  const addDeviceActivity = useCallback((title: string, detail: string) => {
    const current = stateRef.current;
    if (!current.user || !current.settings.activityEnabled) return current.activity;
    return [
      createActivityEntry(current.user.id, title, detail, "device"),
      ...current.activity,
    ].slice(0, 100);
  }, []);

  const simulateConnection = useCallback(
    (connectionStatus: DeviceStatus["connectionStatus"]) => {
      const current = stateRef.current;
      const connected = connectionStatus === "connected";
      commit({
        ...current,
        activity: addDeviceActivity(
          connected
            ? "Device connected (simulated)"
            : "Device disconnected (simulated)",
          "Simulation control changed the demo locket state.",
        ),
        device: {
          ...simulatedDeviceService.setConnection(
            current.device,
            connectionStatus,
          ),
          simulationMode: true,
          transport: "none",
          sensor: {
            ...current.device.sensor,
            simulated: true,
            source: "simulated",
          },
        },
      });
    },
    [addDeviceActivity, commit],
  );

  const simulateBattery = useCallback(
    (low: boolean) => {
      const current = stateRef.current;
      commit({
        ...current,
        device: simulatedDeviceService.setLowBattery(current.device, low),
        activity: addDeviceActivity(
          low ? "Low battery (simulated)" : "Battery restored (simulated)",
          `Demo battery is now ${low ? 14 : 76}%.`,
        ),
        notifications: current.user && low
          ? [
              createLocalNotification({
                userId: current.user.id,
                title: "Low battery (simulated)",
                body: "Demo locket battery is at 14%. This is not a physical device warning.",
                kind: "device",
              }),
              ...current.notifications,
            ].slice(0, 80)
          : current.notifications,
      });
    },
    [addDeviceActivity, commit],
  );

  const simulateGps = useCallback(
    (available: boolean) => {
      const current = stateRef.current;
      commit({
        ...current,
        device: simulatedDeviceService.setGpsAvailability(
          current.device,
          available,
        ),
        activity: addDeviceActivity(
          available
            ? "Device GPS available (simulated)"
            : "GPS unavailable (simulated)",
          "This is a locket demo status; phone location is managed separately.",
        ),
      });
    },
    [addDeviceActivity, commit],
  );

  const simulateMotion = useCallback(
    (pattern: MotionPattern) => {
      const current = stateRef.current;
      const reading = simulatedSensorProvider.read(pattern);
      const device = reading
        ? {
            ...current.device,
            simulationMode: true,
            transport: "none" as const,
            lastSeen: reading.sampledAt,
            sensor: {
              motionPattern: reading.motionPattern,
              accelMagnitude: reading.accelMagnitude,
              orientation: reading.orientation,
              sampledAt: reading.sampledAt,
              simulated: true,
              source: "simulated" as const,
            },
          }
        : {
            ...simulatedDeviceService.setMotion(current.device, pattern),
            simulationMode: true,
            transport: "none" as const,
          };
      const next = withRisk({ ...current, device });
      const decision = incidentAction(
        next.currentRisk.level,
        current.settings.confirmBeforeEscalate,
      );
      const agent = decideResponse({
        risk: next.currentRisk,
        confirmBeforeEscalate: current.settings.confirmBeforeEscalate,
      });
      const pending: PendingCheckIn | null =
        decision === "prompt"
          ? {
              id: createLocalId("checkin"),
              reason: agent.reason,
              motionPattern: pattern,
              risk: next.currentRisk,
              eventType: eventTypeFromMotion(pattern),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(
                Date.now() + (current.settings.checkInSeconds || CHECKIN_SECONDS_DEFAULT) * 1000,
              ).toISOString(),
              journeyId: current.journey?.status === "active" ? current.journey.id : null,
            }
          : decision === "notify"
            ? null
            : current.pendingCheckIn;
      commit({
        ...next,
        pendingCheckIn: pending,
        activity: addDeviceActivity(
          `Motion set to ${pattern.replaceAll("_", " ")} (simulated)`,
          "MPU6050 is not connected. This is a demonstration pattern for the risk rules.",
        ),
      });
      if (decision === "notify" && current.user) {
        void recordEvent({
          type: eventTypeFromMotion(pattern),
          confirmed: false,
          motionPattern: pattern,
          journeyId: current.journey?.status === "active" ? current.journey.id : null,
          forceNotify: true,
        }).catch(() => undefined);
      }
      return pending;
    },
    [addDeviceActivity, commit, recordEvent],
  );

  const startJourney = useCallback(
    async (input: {
      originLabel: string;
      destinationLabel: string;
      expectedMinutes: number;
      notes: string;
      originLat?: number | null;
      originLng?: number | null;
      destLat?: number | null;
      destLng?: number | null;
      selectedRoute?: Journey["selectedRoute"];
    }) => {
      const current = stateRef.current;
      const ownerId = current.user?.id;
      if (!ownerId) throw new Error("Sign in before starting a journey.");
      const location = await requestPhoneLocation();
      const refreshed = stateRef.current;
      const user = refreshed.user;
      if (!user || user.id !== ownerId) {
        throw new Error("Sign in before starting a journey.");
      }
      const startedAt = new Date();
      const originLat = input.originLat ?? location.latitude;
      const originLng = input.originLng ?? location.longitude;
      const journey: Journey = {
        id: createLocalId("journey"),
        userId: user.id,
        status: "active",
        originLabel: input.originLabel.trim() || "Current location",
        destinationLabel: input.destinationLabel.trim(),
        originLat,
        originLng,
        destLat: input.destLat ?? null,
        destLng: input.destLng ?? null,
        expectedMinutes: input.expectedMinutes,
        startedAt: startedAt.toISOString(),
        expectedEndAt: new Date(
          startedAt.getTime() + input.expectedMinutes * 60000,
        ).toISOString(),
        lastCheckInAt: startedAt.toISOString(),
        lastKnownLat: location.latitude ?? originLat,
        lastKnownLng: location.longitude ?? originLng,
        notes: input.notes.trim(),
        offRouteSimulated: false,
        delaySimulated: false,
        escalationFired: false,
        selectedRoute: input.selectedRoute ?? null,
        liveOffRoute: false,
        locationWatchRequested: false,
        deviationStreak: 0,
        locationWatchNote: input.selectedRoute
          ? "Location watching is off until you turn it on. Background tracking is not available."
          : "This journey has no walking line, so GPS deviation will not be judged.",
      };
      commit({
        ...refreshed,
        location,
        journey,
        activity: prependActivity(
          refreshed,
          createActivityEntry(
            user.id,
            "Safe Journey started",
            `${journey.originLabel} → ${journey.destinationLabel} · ${input.expectedMinutes} min`,
            "journey",
          ),
        ),
        notifications: [
          createLocalNotification({
            userId: user.id,
            title: "Safe Journey is on",
            body: `Expected arrival in ${input.expectedMinutes} minutes. Check-ins stay on this device.`,
            kind: "journey",
          }),
          ...refreshed.notifications,
        ].slice(0, 80),
      });
      return journey;
    },
    [commit],
  );

  const checkInJourney = useCallback(() => {
    const current = stateRef.current;
    if (!current.user || !current.journey || current.journey.status !== "active") return;
    const resolved = applyOkay(current);
    commit({
      ...resolved,
      activity: prependActivity(
        current,
        createActivityEntry(
          current.user.id,
          "Journey check-in",
          "You confirmed you are okay. The current warning was cleared, and no contacts were notified.",
          "checkin",
        ),
      ),
    });
  }, [commit]);

  const simulateJourneyDelay = useCallback(() => {
    const current = stateRef.current;
    if (!current.user || !current.journey || current.journey.status !== "active") return;
    const journey: Journey = {
      ...current.journey,
      delaySimulated: true,
      expectedEndAt: new Date(Date.now() - 1000).toISOString(),
    };
    commit({
      ...current,
      journey,
      activity: prependActivity(
        current,
        createActivityEntry(
          current.user.id,
          "Journey delay simulated",
          "Expected arrival was marked overdue for this demonstration.",
          "journey",
        ),
      ),
    });
  }, [commit]);

  const simulateJourneyOffRoute = useCallback(() => {
    const current = stateRef.current;
    if (!current.user || !current.journey || current.journey.status !== "active") return;
    const projectedJourney = { ...current.journey, offRouteSimulated: true };
    const projected = riskFromState({ ...current, journey: projectedJourney });
    const decision = incidentAction(
      projected.level,
      current.settings.confirmBeforeEscalate,
    );
    if (decision === "notify") {
      commit({
        ...current,
        journey: { ...projectedJourney, escalationFired: true },
        pendingCheckIn: null,
        currentRisk: projected,
        activity: prependActivity(
          current,
          createActivityEntry(
            current.user.id,
            "Off-route simulated",
            "Confirmation is off for this score, so a simulated alert was recorded. No map-matching is running.",
            "journey",
          ),
        ),
      });
      void recordEvent({
        type: "JOURNEY_DEVIATION",
        confirmed: false,
        motionPattern: current.device.sensor.motionPattern,
        journeyId: current.journey.id,
        forceNotify: true,
        requireActiveJourney: true,
      }).catch(() => undefined);
      return;
    }
    if (decision === "observe") {
      commit({
        ...current,
        journey: projectedJourney,
        currentRisk: projected,
        activity: prependActivity(
          current,
          createActivityEntry(
            current.user.id,
            "Off-route simulated",
            "The score stayed in the observe band, so Sahay did not ask or send a simulated alert.",
            "journey",
          ),
        ),
      });
      return;
    }
    const seconds = current.settings.checkInSeconds || CHECKIN_SECONDS_DEFAULT;
    const pending: PendingCheckIn = {
      id: createLocalId("checkin"),
      reason: `This demo marked the journey as off the expected route. ${decideResponse({ risk: projected, confirmBeforeEscalate: current.settings.confirmBeforeEscalate }).reason}`,
      motionPattern: current.device.sensor.motionPattern,
      risk: projected,
      eventType: "JOURNEY_DEVIATION",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
      journeyId: current.journey.id,
    };
    commit({
      ...current,
      journey: projectedJourney,
      pendingCheckIn: pending,
      currentRisk: projected,
      activity: prependActivity(
        current,
        createActivityEntry(
          current.user.id,
          "Off-route simulated",
          "No map-matching is running. This flag asks if you are okay.",
          "journey",
        ),
      ),
    });
  }, [commit, recordEvent]);

  const endJourney = useCallback(
    (status: "completed" | "cancelled" = "completed") => {
      const current = stateRef.current;
      if (!current.user || !current.journey) return;
      commit({
        ...current,
        journey: {
          ...current.journey,
          status,
          locationWatchRequested: false,
          locationWatchNote: "Location watching stopped.",
        },
        pendingCheckIn:
          current.pendingCheckIn?.journeyId === current.journey.id
            ? null
            : current.pendingCheckIn,
        activity: prependActivity(
          current,
          createActivityEntry(
            current.user.id,
            status === "completed" ? "Journey ended" : "Journey cancelled",
            `${current.journey.originLabel} → ${current.journey.destinationLabel}`,
            "journey",
          ),
        ),
      });
    },
    [commit],
  );

  const setJourneyLocationWatch = useCallback((requested: boolean) => {
    const current = stateRef.current;
    if (!current.user || !current.journey || current.journey.status !== "active") return;
    commit({
      ...current,
      journey: {
        ...current.journey,
        locationWatchRequested: requested,
        locationWatchNote: requested
          ? "Foreground updates requested. Watching stops when the journey ends, you turn it off, or you sign out. Background tracking is not available."
          : "Location watching is off.",
      },
    });
  }, [commit]);

  const hardwareTransportRef = useRef<HardwareTransport>("none");
  const hardwareActiveSosRef = useRef<HardwareActiveSos | null>(null);
  const sosTrackerRef = useRef(new HardwareSosTracker());

  const cancelHardwareSosCommand = useCallback(
    async (target: { boot: number; id: number }): Promise<boolean> => {
      let sent = false;
      if (hardwareTransportRef.current === "ble" && bleAdapterRef.current?.isConnected()) {
        const res = await bleAdapterRef.current.sendSosCancel({
          boot: target.boot,
          id: target.id,
        });
        sent = res.sent;
      } else if (hardwareTransportRef.current === "serial") {
        sent = Boolean(await serialAdapterRef.current?.sendRaw("o"));
      }
      if (sent) {
        const updated = sosTrackerRef.current.markCancelRequested(target.boot, target.id);
        hardwareActiveSosRef.current = updated;
        setHardwareActiveSos(updated);
      }
      return sent;
    },
    [],
  );

  const dispatchGlobalSosIncident = useCallback(
    async (params: {
      origin: GlobalSosIncident["origin"];
      reason: string;
      motionPattern: MotionPattern | null;
      hardwareBoot?: number | null;
      hardwareSosId?: number | null;
      confirmHardwareOnBle?: boolean;
    }): Promise<EmergencyEvent | null> => {
      const initial = stateRef.current;
      if (!initial.user) throw new Error("Sign in before activating SOS.");
      // Missing/unavailable GPS must never block emergency dispatch
      const location = await requestPhoneLocation().catch(() => stateRef.current.location);
      const refreshed = stateRef.current;
      const user = refreshed.user;
      if (!user) return null;

      const userContacts = refreshed.contacts.filter((c) => c.userId === user.id);
      const outcome = await globalSosRef.current.dispatchNow({
        origin: params.origin,
        reason: params.reason,
        motionPattern: params.motionPattern,
        location,
        contacts: userContacts,
        userName: user.name,
        hardwareBoot: params.hardwareBoot ?? null,
        hardwareSosId: params.hardwareSosId ?? null,
      });

      if (!outcome.dispatchedNow || !outcome.incident) {
        if (refreshed.pendingCheckIn?.incidentId && outcome.incident?.phase === "dispatched") {
          commit({
            ...refreshed,
            pendingCheckIn: null,
            globalSos: outcome.incident,
            processedHardwareSosKeys: outcome.processedHardwareKeys,
          });
        }
        return null;
      }

      const inc = outcome.incident;
      const eventType: EventType =
        inc.origin === "app_manual" || inc.origin === "esp32_button"
          ? "MANUAL_SOS"
          : eventTypeFromMotion(inc.motionPattern ?? refreshed.device.sensor.motionPattern);
      const eventSource: EventSource =
        inc.origin === "app_manual"
          ? "phone"
          : hardwareTransportRef.current === "ble"
            ? "esp32_ble"
            : hardwareTransportRef.current === "serial"
              ? "esp32_serial"
              : "phone";

      const event = await recordEvent({
        type: eventType,
        confirmed: inc.origin !== "esp32_auto_motion",
        motionPattern: inc.motionPattern,
        journeyId: refreshed.journey?.status === "active" ? refreshed.journey.id : null,
        forceNotify: true,
        source: eventSource,
        incidentId: inc.id,
        notificationStatus: inc.dispatchStatus,
        notificationSummary: inc.dispatchSummary,
        recipientDeliveries: inc.recipients,
        locationOverride: location,
        globalSosOverride: inc,
        processedHardwareSosKeysOverride: outcome.processedHardwareKeys,
      });

      if (hardwareTransportRef.current === "ble" && bleAdapterRef.current?.isConnected()) {
        if (params.origin === "app_manual" && params.hardwareSosId == null) {
          await bleAdapterRef.current.sendSosTrigger("app");
        } else if (
          params.confirmHardwareOnBle &&
          typeof params.hardwareBoot === "number" &&
          typeof params.hardwareSosId === "number"
        ) {
          await bleAdapterRef.current.sendSosConfirm({
            boot: params.hardwareBoot,
            id: params.hardwareSosId,
          });
        } else if (
          typeof params.hardwareBoot === "number" &&
          typeof params.hardwareSosId === "number"
        ) {
          const ack = await bleAdapterRef.current.sendSosAck({
            boot: params.hardwareBoot,
            id: params.hardwareSosId,
          });
          if (ack.sent) {
            sosTrackerRef.current.markAcknowledged(
              params.hardwareBoot,
              params.hardwareSosId,
            );
            hardwareActiveSosRef.current = sosTrackerRef.current.getActiveSos();
            setHardwareActiveSos(hardwareActiveSosRef.current);
          }
        }
      } else if (hardwareTransportRef.current === "serial") {
        await serialAdapterRef.current?.sendRaw("a");
      }

      return event;
    },
    [commit, recordEvent],
  );

  const triggerManualSos = useCallback(async () => {
    const current = stateRef.current;
    const event = await dispatchGlobalSosIncident({
      origin: "app_manual",
      reason: "Manual SOS triggered immediately by user in Sahay app.",
      motionPattern: current.device.sensor.motionPattern,
    });
    if (event) return event;
    // Already dispatched active SOS: return linked event without creating a second incident
    const existing = stateRef.current.events.find(
      (item) => item.id === stateRef.current.globalSos?.eventId,
    );
    if (existing) return existing;
    throw new Error("Unable to record SOS event.");
  }, [dispatchGlobalSosIncident]);

  const markSosFalseAlarm = useCallback(
    async (source: "app" | "esp32_button" = "app"): Promise<boolean> => {
      const current = stateRef.current;
      if (!current.user) return false;
      const outcome = await globalSosRef.current.markFalseAlarm({
        source,
        userName: current.user.name,
      });

      if (outcome.rejectedReason === "false_alarm_window_expired") {
        commit({
          ...current,
          activity: prependActivity(
            current,
            createActivityEntry(
              current.user.id,
              "False-alarm gesture ignored after 5-minute window",
              "Dispatched SOS stays open past the 5-minute gesture window. Use deliberate Resolve Incident in the app.",
              "checkin",
            ),
          ),
        });
        return false;
      }

      if (!outcome.changed || !outcome.incident) return false;

      if (source === "app") {
        const hw =
          sosTrackerRef.current.getActiveSos() ?? hardwareActiveSosRef.current;
        if (hw) {
          await cancelHardwareSosCommand({ boot: hw.boot, id: hw.id });
        }
      }

      const inc = outcome.incident;
      const updatedEvents = current.events.map((ev) =>
        ev.id === inc.eventId || ev.incidentId === inc.id
          ? { ...ev, correction: inc.correction }
          : ev,
      );

      commit({
        ...current,
        events: updatedEvents,
        pendingCheckIn: null,
        globalSos: inc,
        processedHardwareSosKeys: outcome.processedHardwareKeys,
        notifications: outcome.correctionDispatchedNow
          ? [
              createLocalNotification({
                userId: current.user.id,
                eventId: inc.eventId,
                title: "False alarm correction dispatched",
                body: inc.correction?.summary ?? "Correction sent to alerted contacts.",
                kind: "checkin",
              }),
              ...current.notifications,
            ].slice(0, 80)
          : current.notifications,
        activity: prependActivity(
          current,
          createActivityEntry(
            current.user.id,
            outcome.correctionDispatchedNow
              ? "False alarm correction sent"
              : "SOS marked false alarm locally",
            inc.correction?.summary ?? "Marked accidental inside the 5-minute window.",
            "checkin",
          ),
        ),
      });
      return true;
    },
    [cancelHardwareSosCommand, commit],
  );

  const resolveActiveSos = useCallback(
    async (note?: string): Promise<boolean> => {
      const current = stateRef.current;
      if (!current.user) return false;
      const outcome = globalSosRef.current.resolveIncident({ note });
      if (!outcome.changed || !outcome.incident) return false;

      const hw =
        sosTrackerRef.current.getActiveSos() ?? hardwareActiveSosRef.current;
      if (hw) {
        await cancelHardwareSosCommand({ boot: hw.boot, id: hw.id });
      }

      commit({
        ...current,
        pendingCheckIn: null,
        globalSos: outcome.incident,
        processedHardwareSosKeys: outcome.processedHardwareKeys,
        activity: prependActivity(
          current,
          createActivityEntry(
            current.user.id,
            "SOS incident resolved in app",
            outcome.incident.resolutionNote ?? "Resolved deliberately by user.",
            "checkin",
          ),
        ),
      });
      return true;
    },
    [cancelHardwareSosCommand, commit],
  );

  const confirmCheckIn = useCallback(
    async (ok: boolean) => {
      const current = stateRef.current;
      const pending = current.pendingCheckIn;
      const gSos = globalSosRef.current.getSnapshot().incident;
      const activeSos =
        pending?.hardwareSos ??
        sosTrackerRef.current.getActiveSos() ??
        hardwareActiveSosRef.current ??
        (typeof gSos?.hardwareBoot === "number" && typeof gSos?.hardwareSosId === "number"
          ? { boot: gSos.hardwareBoot, id: gSos.hardwareSosId, source: gSos.origin }
          : null);

      if (!current.user) return null;
      if (!pending && !(ok && (activeSos || gSos?.phase === "dispatched"))) return null;

      if (ok) {
        if (gSos?.phase === "dispatched") {
          await markSosFalseAlarm("app");
          return null;
        }

        if (activeSos) {
          const sent = await cancelHardwareSosCommand({
            boot: activeSos.boot,
            id: activeSos.id,
          });
          if (!sent) {
            setHardwareDiagnostics((prev) =>
              [`ERR failed to transmit sos_cancel for SOS #${activeSos.id}`, ...prev].slice(0, 25),
            );
            return null;
          }
          const cancelOut = globalSosRef.current.cancelDuringVerification();
          const resolved = pending ? applyOkay(current) : current;
          commit({
            ...resolved,
            pendingCheckIn: null,
            globalSos: cancelOut.incident ?? resolved.globalSos,
            processedHardwareSosKeys: cancelOut.processedHardwareKeys,
            activity: prependActivity(
              current,
              createActivityEntry(
                current.user.id,
                `Sent SOS cancel to ESP32 (#${activeSos.id})`,
                "Sent sos_cancel during verification countdown. No alert was dispatched.",
                "checkin",
              ),
            ),
          });
          return null;
        }

        const cancelOut = globalSosRef.current.cancelDuringVerification();
        const resolved = applyOkay(current);
        commit({
          ...resolved,
          pendingCheckIn: null,
          globalSos: cancelOut.incident ?? resolved.globalSos,
          processedHardwareSosKeys: cancelOut.processedHardwareKeys,
          activity: prependActivity(
            current,
            createActivityEntry(
              current.user.id,
              "You confirmed you are okay",
              "The warning was cleared and the risk score was recalculated. Contacts were not notified.",
              "checkin",
            ),
          ),
        });
        return null;
      }

      if (!pending) return null;

      if (pending.incidentId || gSos?.phase === "verifying") {
        const hwBoot = pending.hardwareSos?.boot ?? gSos?.hardwareBoot ?? null;
        const hwId = pending.hardwareSos?.id ?? gSos?.hardwareSosId ?? null;
        if (typeof hwBoot === "number" && typeof hwId === "number") {
          const decision = sosTrackerRef.current.markEscalatedByUser(hwBoot, hwId);
          if (!decision.recordEventNow) {
            commit({ ...current, pendingCheckIn: null });
            return null;
          }
        }
        return dispatchGlobalSosIncident({
          origin: gSos?.origin ?? "esp32_auto_motion",
          reason: pending.reason,
          motionPattern: pending.motionPattern,
          hardwareBoot: hwBoot,
          hardwareSosId: hwId,
          confirmHardwareOnBle: true,
        });
      }

      return escalatePending(pending);
    },
    [cancelHardwareSosCommand, commit, dispatchGlobalSosIncident, escalatePending, markSosFalseAlarm],
  );

  const markNotificationsRead = useCallback(() => {
    const current = stateRef.current;
    if (current.notifications.every((item) => item.read)) return;
    commit({
      ...current,
      notifications: current.notifications.map((item) => ({ ...item, read: true })),
    });
  }, [commit]);

  const updateSettings = useCallback(
    (patch: Partial<AppSettings>) => {
      const current = stateRef.current;
      commit({ ...current, settings: { ...current.settings, ...patch } });
    },
    [commit],
  );

  const setActivityEnabled = useCallback(
    (enabled: boolean) => {
      updateSettings({ activityEnabled: enabled });
    },
    [updateSettings],
  );

  const handlingExpiry = useRef(false);

  useEffect(() => {
    if (!ready) return;
    const tick = () => {
      const current = stateRef.current;
      if (!current.user) return;

      const activeGlobal = globalSosRef.current.getSnapshot().incident;
      if (
        activeGlobal?.phase === "verifying" &&
        activeGlobal.countdownDeadlineIso &&
        Date.now() >= Date.parse(activeGlobal.countdownDeadlineIso)
      ) {
        if (handlingExpiry.current) return;
        handlingExpiry.current = true;
        if (
          typeof activeGlobal.hardwareBoot === "number" &&
          typeof activeGlobal.hardwareSosId === "number"
        ) {
          sosTrackerRef.current.markEscalatedByUser(
            activeGlobal.hardwareBoot,
            activeGlobal.hardwareSosId,
          );
        }
        void dispatchGlobalSosIncident({
          origin: activeGlobal.origin,
          reason: activeGlobal.reason,
          motionPattern: activeGlobal.motionPattern,
          hardwareBoot: activeGlobal.hardwareBoot,
          hardwareSosId: activeGlobal.hardwareSosId,
          confirmHardwareOnBle: true,
        })
          .catch(() => null)
          .finally(() => {
            handlingExpiry.current = false;
          });
        return;
      }

      if (shouldAutoEscalatePendingCheckIn(current.pendingCheckIn)) {
        if (handlingExpiry.current) return;
        handlingExpiry.current = true;
        const pending = current.pendingCheckIn!;
        void escalatePending(pending)
          .catch(() => null)
          .finally(() => {
            handlingExpiry.current = false;
          });
        return;
      }

      const incident = journeyIncident(current);
      if (incident === "notify" && current.journey) {
        const journey = {
          ...current.journey,
          delaySimulated: true,
          escalationFired: true,
        };
        commit({ ...current, journey, pendingCheckIn: null });
        void recordEvent({
          type: "JOURNEY_TIMEOUT",
          confirmed: false,
          motionPattern: current.device.sensor.motionPattern,
          journeyId: current.journey.id,
          forceNotify: true,
          requireActiveJourney: true,
        }).catch(() => undefined);
        return;
      }
      if (incident === "prompt" && current.journey) {
        const seconds = current.settings.checkInSeconds || CHECKIN_SECONDS_DEFAULT;
        const journey = {
          ...current.journey,
          delaySimulated: true,
          escalationFired: true,
        };
        const risk = riskFromState({ ...current, journey });
        commit({
          ...current,
          journey,
          pendingCheckIn: {
            id: createLocalId("checkin"),
            reason: `This journey is past the expected arrival time. ${decideResponse({ risk, confirmBeforeEscalate: current.settings.confirmBeforeEscalate }).reason}`,
            motionPattern: current.device.sensor.motionPattern,
            risk,
            eventType: "JOURNEY_TIMEOUT",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
            journeyId: current.journey.id,
          },
        });
        return;
      }

      const scored = riskFromState(current);
      if (
        scored.score !== current.currentRisk.score ||
        scored.level !== current.currentRisk.level
      ) {
        commit({ ...current, currentRisk: scored });
      }
    };
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [commit, dispatchGlobalSosIncident, escalatePending, ready, recordEvent]);

  useEffect(() => {
    watchStopRef.current?.();
    watchStopRef.current = null;
    if (!ready || !state.user) return;
    const active = stateRef.current.journey;
    if (!active || active.status !== "active" || !active.locationWatchRequested) return;
    const stop = watchPhoneLocation((location) => {
      const current = stateRef.current;
      const journey = current.journey;
      if (
        !current.user ||
        !journey ||
        journey.status !== "active" ||
        !journey.locationWatchRequested
      ) {
        return;
      }
      const observation = nextDeviationObservation({
        previousStreak: journey.deviationStreak ?? 0,
        previouslyOffRoute: journey.liveOffRoute ?? false,
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy,
        geometry: journey.selectedRoute?.geometry ?? null,
      });
      const note =
        !location.available && location.message ? location.message : observation.note;
      const phone = { ...locationAfterWatchUpdate(current.location, location), message: note };
      const nextJourney: Journey = {
        ...journey,
        deviationStreak: observation.streak,
        liveOffRoute: observation.liveOffRoute,
        locationWatchNote: note,
        lastKnownLat: location.latitude ?? journey.lastKnownLat,
        lastKnownLng: location.longitude ?? journey.lastKnownLng,
      };
      const becameOffRoute = observation.liveOffRoute && !journey.liveOffRoute;
      if (becameOffRoute && !current.pendingCheckIn) {
        const projected = riskFromState({
          ...current,
          journey: nextJourney,
          location,
        });
        const decision = incidentAction(
          projected.level,
          current.settings.confirmBeforeEscalate,
        );
        if (decision === "notify") {
          commit({
            ...current,
            location: phone,
            journey: { ...nextJourney, escalationFired: true },
            pendingCheckIn: null,
            currentRisk: projected,
          });
          void recordEvent({
            type: "JOURNEY_DEVIATION",
            confirmed: false,
            motionPattern: current.device.sensor.motionPattern,
            journeyId: journey.id,
            forceNotify: true,
            requireActiveJourney: true,
          }).catch(() => undefined);
          return;
        }
        if (decision === "prompt") {
          const seconds = current.settings.checkInSeconds || CHECKIN_SECONDS_DEFAULT;
          commit({
            ...current,
            location: phone,
            journey: nextJourney,
            currentRisk: projected,
            pendingCheckIn: {
              id: createLocalId("checkin"),
              reason: observation.note,
              motionPattern: current.device.sensor.motionPattern,
              risk: projected,
              eventType: "JOURNEY_DEVIATION",
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
              journeyId: journey.id,
            },
          });
          return;
        }
      }
      commit({
        ...current,
        location: phone,
        journey: nextJourney,
      });
    });
    watchStopRef.current = stop;
    return () => {
      stop();
      if (watchStopRef.current === stop) watchStopRef.current = null;
    };
  }, [
    commit,
    ready,
    recordEvent,
    state.journey?.id,
    state.journey?.locationWatchRequested,
    state.journey?.status,
    state.user?.id,
  ]);

  const serialAdapterRef = useRef<Esp32SerialAdapter | null>(null);
  const bleAdapterRef = useRef<Esp32BleAdapter | null>(null);
  const hardwareConnectedRef = useRef(false);
  const [hardwareTransport, setHardwareTransport] = useState<HardwareTransport>("none");
  const [hardwareStatus, setHardwareStatus] = useState<HardwareConnectionState>("disconnected");
  const [hardwareMessage, setHardwareMessage] = useState<string | null>(null);
  const [hardwareDeviceName, setHardwareDeviceName] = useState<string | null>(null);
  const [hardwareFirmwareVersion, setHardwareFirmwareVersion] = useState<string | null>(null);
  const [hardwareLastReceivedAt, setHardwareLastReceivedAt] = useState<string | null>(null);
  const [hardwareDiagnostics, setHardwareDiagnostics] = useState<string[]>([]);
  const [hardwareTelemetry, setHardwareTelemetry] = useState<HardwareTelemetryEvent | null>(null);
  const [hardwareActiveSos, setHardwareActiveSos] = useState<HardwareActiveSos | null>(null);
  const [hardwareLastCommandResult, setHardwareLastCommandResult] =
    useState<HardwareCommandResultEvent | null>(null);
  const [hardwareGpsAuthority, setHardwareGpsAuthority] = useState<HardwareGpsAuthority>({
    status: "app_unavailable",
    firmwareLocSource: null,
    neo6mDiagnosticFix: false,
    lastSentAt: null,
  });

  const pushHardwareLocation = useCallback(async (location: PhoneLocation) => {
    if (!hardwareConnectedRef.current || !location.available) {
      setHardwareGpsAuthority((prev) => ({
        ...prev,
        status: location.available ? "app_fresh" : "app_unavailable",
      }));
      return false;
    }
    let sent = false;
    if (hardwareTransportRef.current === "ble" && bleAdapterRef.current?.isConnected()) {
      sent = await bleAdapterRef.current.sendLocationUpdate(location);
    } else if (hardwareTransportRef.current === "serial" && serialAdapterRef.current) {
      sent = await serialAdapterRef.current.sendLocationUpdate(location);
    }
    setHardwareGpsAuthority((prev) => ({
      ...prev,
      status: "app_fresh",
      lastSentAt: sent ? new Date().toISOString() : prev.lastSentAt,
    }));
    return sent;
  }, []);

  useEffect(() => {
    if (hardwareStatus !== "connected") return;
    let active = true;

    const syncLocation = async () => {
      const loc = await requestPhoneLocation();
      if (!active) return;
      const current = stateRef.current;
      const deviceGps = loc.available ? "available" : "unavailable";
      commit({
        ...current,
        location: loc,
        device: {
          ...current.device,
          gpsStatus: deviceGps,
        },
      });
      await pushHardwareLocation(loc);
    };

    void syncLocation();
    const stopWatch = watchPhoneLocation((loc) => {
      if (!active) return;
      const current = stateRef.current;
      const merged = locationAfterWatchUpdate(current.location, loc);
      commit({
        ...current,
        location: merged,
        device: {
          ...current.device,
          gpsStatus: merged.available ? "available" : "unavailable",
        },
      });
      if (merged.available) {
        void pushHardwareLocation(merged);
      } else {
        setHardwareGpsAuthority((prev) => ({ ...prev, status: "app_unavailable" }));
      }
    });

    // Keep ESP32 App GPS within APP_GPS_MAX_AGE_MS (30 s) even when stationary
    const heartbeat = window.setInterval(() => {
      void syncLocation();
    }, 15_000);

    return () => {
      active = false;
      stopWatch();
      window.clearInterval(heartbeat);
    };
  }, [commit, hardwareStatus, pushHardwareLocation]);

  useEffect(() => {
    if (hardwareStatus === "connected" && state.location.available) {
      void pushHardwareLocation(state.location);
    }
  }, [hardwareStatus, pushHardwareLocation, state.location]);

  const applyHardwareSensorState = useCallback(
    (input: {
      pattern: MotionPattern;
      accelMagnitude?: number;
      ax?: number;
      ay?: number;
      az?: number;
      fw?: string;
      recordActivityTitle?: string;
      recordActivityDetail?: string;
      evaluateIncident?: boolean;
    }) => {
      const current = stateRef.current;
      const nowIso = new Date().toISOString();
      const hasVectors =
        typeof input.ax === "number" &&
        typeof input.ay === "number" &&
        typeof input.az === "number";
      const nextOrientation = hasVectors
        ? Math.abs(input.az!) >= Math.abs(input.ax!) &&
          Math.abs(input.az!) >= Math.abs(input.ay!)
          ? input.az! >= 0
            ? "upright"
            : "inverted"
          : "tilted"
        : current.device.sensor.orientation;

      const device: DeviceStatus = {
        ...current.device,
        connectionStatus: "connected",
        communicationStatus: "online",
        gpsStatus: current.location.available ? "available" : "unavailable",
        lastSeen: nowIso,
        firmwareVersion: input.fw ?? hardwareFirmwareVersion ?? current.device.firmwareVersion,
        simulationMode: false,
        transport: hardwareTransportRef.current,
        sensor: {
          motionPattern: input.pattern,
          accelMagnitude:
            typeof input.accelMagnitude === "number" && Number.isFinite(input.accelMagnitude)
              ? input.accelMagnitude
              : current.device.sensor.accelMagnitude,
          orientation: nextOrientation,
          sampledAt: nowIso,
          simulated: false,
          source: hardwareTransportRef.current === "ble" ? "esp32_ble" : "esp32_serial",
        },
      };

      const next = withRisk({ ...current, device });
      let nextPending = current.pendingCheckIn;

      if (input.evaluateIncident && !hardwareActiveSosRef.current && !sosTrackerRef.current.getActiveSos()) {
        const decision = incidentAction(
          next.currentRisk.level,
          current.settings.confirmBeforeEscalate,
        );
        const agent = decideResponse({
          risk: next.currentRisk,
          confirmBeforeEscalate: current.settings.confirmBeforeEscalate,
        });
        const eventSource: EventSource =
          hardwareTransportRef.current === "ble" ? "esp32_ble" : "esp32_serial";
        if (decision === "prompt") {
          nextPending = {
            id: createLocalId("checkin"),
            reason: `${agent.reason} (${orientationFromAccel(
              input.ax ?? 0,
              input.ay ?? 0,
              input.az ?? 1,
            )})`,
            motionPattern: input.pattern,
            risk: next.currentRisk,
            eventType: eventTypeFromMotion(input.pattern),
            createdAt: nowIso,
            expiresAt: new Date(
              Date.now() +
                (current.settings.checkInSeconds || CHECKIN_SECONDS_DEFAULT) * 1000,
            ).toISOString(),
            journeyId:
              current.journey?.status === "active" ? current.journey.id : null,
          };
        } else if (decision === "notify") {
          nextPending = null;
        }
        commit({
          ...next,
          pendingCheckIn: nextPending,
          activity:
            input.recordActivityTitle && current.user && current.settings.activityEnabled
              ? prependActivity(
                  current,
                  createActivityEntry(
                    current.user.id,
                    input.recordActivityTitle,
                    input.recordActivityDetail ?? "Received from physical ESP32 locket.",
                    "device",
                  ),
                )
              : current.activity,
        });
        if (decision === "notify" && current.user) {
          void recordEvent({
            type: eventTypeFromMotion(input.pattern),
            confirmed: false,
            motionPattern: input.pattern,
            journeyId:
              current.journey?.status === "active" ? current.journey.id : null,
            forceNotify: true,
            source: eventSource,
          }).catch(() => undefined);
        }
        return;
      }

      commit({
        ...next,
        activity:
          input.recordActivityTitle && current.user && current.settings.activityEnabled
            ? prependActivity(
                current,
                createActivityEntry(
                  current.user.id,
                  input.recordActivityTitle,
                  input.recordActivityDetail ?? "Received from physical ESP32 locket.",
                  "device",
                ),
              )
            : current.activity,
      });
    },
    [commit, hardwareFirmwareVersion, recordEvent],
  );

  const handleHardwareEvent = useCallback(
    (ev: ParsedHardwareEvent) => {
      const nowIso = new Date().toISOString();
      setHardwareLastReceivedAt(nowIso);

      if ("locSource" in ev || "neo6mFix" in ev) {
        setHardwareGpsAuthority((prev) => ({
          ...prev,
          firmwareLocSource:
            "locSource" in ev && typeof ev.locSource === "string"
              ? ev.locSource
              : prev.firmwareLocSource,
          neo6mDiagnosticFix:
            "neo6mFix" in ev && typeof ev.neo6mFix === "boolean"
              ? ev.neo6mFix
              : prev.neo6mDiagnosticFix,
        }));
      }

      if (ev.type === "system") {
        if (ev.fw) setHardwareFirmwareVersion(ev.fw);
        if (ev.dev) setHardwareDeviceName(ev.dev);
        setHardwareDiagnostics((prev) =>
          [`SYSTEM ${ev.status}${ev.fw ? ` (${ev.fw})` : ""}`, ...prev].slice(0, 25),
        );
        return;
      }

      if (ev.type === "command_result") {
        setHardwareLastCommandResult(ev);
        setHardwareDiagnostics((prev) =>
          [
            `CMD ${ev.command} #${ev.commandId}: ${ev.accepted ? "OK" : "ERR"} (${ev.reason})`,
            ...prev,
          ].slice(0, 25),
        );
        const cmdRes = sosTrackerRef.current.applyCommandResult(ev);
        hardwareActiveSosRef.current = cmdRes.activeSos;
        setHardwareActiveSos(cmdRes.activeSos);
        const current = stateRef.current;
        if (cmdRes.clearedByCancel && current.user) {
          const resolved = current.pendingCheckIn ? applyOkay(current) : current;
          commit({
            ...resolved,
            pendingCheckIn: null,
            activity: prependActivity(
              resolved,
              createActivityEntry(
                current.user.id,
                "ESP32 acknowledged SOS cancellation",
                `Firmware confirmed ${ev.command} (${ev.reason}).`,
                "checkin",
              ),
            ),
          });
        } else if (cmdRes.cancelRejected && current.user) {
          commit({
            ...current,
            activity: prependActivity(
              current,
              createActivityEntry(
                current.user.id,
                "ESP32 rejected SOS cancellation",
                `Firmware returned ${ev.reason} for ${ev.command}.`,
                "device",
              ),
            ),
          });
        }
        return;
      }

      if (ev.type === "sensor") {
        setHardwareDiagnostics((prev) =>
          [`SENSOR ${ev.name}: ${ev.status}`, ...prev].slice(0, 25),
        );
        const health = motionAggregatorRef.current.ingestSensorHealth(ev);
        if (health.isWarning && health.message) {
          setHardwareHealthWarning(health.message);
          const current = stateRef.current;
          if (current.user) {
            commit({
              ...current,
              activity: prependActivity(
                current,
                createActivityEntry(
                  current.user.id,
                  `Device health warning (${ev.name})`,
                  health.message,
                  "device",
                ),
              ),
            });
          }
        } else if (ev.status === "online") {
          setHardwareHealthWarning(null);
        }
        return;
      }

      if (ev.type === "telemetry") {
        setHardwareTelemetry(ev);
        if (ev.dev) setHardwareDeviceName(ev.dev);
        if (ev.mpu) setHardwareHealthWarning(null);
        applyHardwareSensorState({
          pattern: ev.label,
          accelMagnitude: ev.aMag,
          ax: ev.ax,
          ay: ev.ay,
          az: ev.az,
        });
        return;
      }

      if (ev.type === "status") {
        if (ev.dev) setHardwareDeviceName(ev.dev);
        applyHardwareSensorState({ pattern: ev.label });
        return;
      }

      if (ev.type === "motion") {
        if (ev.dev) setHardwareDeviceName(ev.dev);
        const isIncident = ev.kind === "incident";
        applyHardwareSensorState({
          pattern: ev.label,
          accelMagnitude: ev.accelMag,
          evaluateIncident: false,
          recordActivityTitle: isIncident
            ? `ESP32 motion incident: ${ev.label.replaceAll("_", " ")}`
            : undefined,
          recordActivityDetail: isIncident
            ? `Live MPU6050 base score ${ev.baseScore ?? "--"}, source location ${
                ev.locSource === "app" ? "App GPS" : "none"
              }.`
            : undefined,
        });

        if (isIncident) {
          const decision = motionAggregatorRef.current.ingestHardwareMotion(ev, Date.now());
          if (decision) {
            setRollingMotionCount(decision.windowCount);
            const activeGlobal = globalSosRef.current.getSnapshot().incident;
            if (
              activeGlobal &&
              (activeGlobal.phase === "verifying" || activeGlobal.phase === "dispatched")
            ) {
              const enriched = globalSosRef.current.enrichActiveIncident(ev.label);
              if (enriched.changed) {
                commit({
                  ...stateRef.current,
                  globalSos: enriched.incident,
                });
              }
            } else if (decision.shouldTriggerVerification) {
              const current = stateRef.current;
              const vOutcome = globalSosRef.current.beginVerification({
                origin: "esp32_auto_motion",
                reason:
                  decision.triggerReason ??
                  `ESP32 detected ${ev.label.replaceAll("_", " ")}.`,
                motionPattern: ev.label,
                location: current.location,
                countdownMs: 30_000,
              });
              if (vOutcome.changed && vOutcome.incident && current.user) {
                const inc = vOutcome.incident;
                const projected = riskFromState(current);
                commit({
                  ...current,
                  currentRisk: projected,
                  globalSos: inc,
                  processedHardwareSosKeys: vOutcome.processedHardwareKeys,
                  pendingCheckIn: {
                    id: createLocalId("checkin"),
                    reason: inc.reason,
                    motionPattern: ev.label,
                    risk: projected,
                    eventType: eventTypeFromMotion(ev.label),
                    createdAt: inc.createdAt,
                    expiresAt: inc.countdownDeadlineIso ?? new Date(Date.now() + 30_000).toISOString(),
                    journeyId:
                      current.journey?.status === "active" ? current.journey.id : null,
                    incidentId: inc.id,
                  },
                });
              }
            }
          }
        }
        return;
      }

      if (ev.type === "sos") {
        if (ev.dev) setHardwareDeviceName(ev.dev);
        const transition = sosTrackerRef.current.ingestSosEvent(ev);
        hardwareActiveSosRef.current = transition.activeSos;
        setHardwareActiveSos(transition.activeSos);

        const current = stateRef.current;
        const motionPattern = current.device.sensor.motionPattern;
        const eventType: EventType =
          ev.source === "button" ? "MANUAL_SOS" : eventTypeFromMotion(motionPattern);
        const origin =
          ev.source === "button"
            ? "esp32_button"
            : ev.source === "app"
              ? "app_manual"
              : "esp32_auto_motion";

        if (ev.state === "pending") {
          const timeoutMs =
            ev.countdownMs && ev.countdownMs > 0
              ? ev.countdownMs
              : ev.source === "button"
                ? 10_000
                : 30_000;
          const vOutcome = globalSosRef.current.beginVerification({
            origin,
            hardwareBoot: ev.boot,
            hardwareSosId: ev.id,
            reason:
              ev.source === "button"
                ? "Physical SOS button pressed on ESP32 locket. Confirm you are safe to cancel or escalate immediately."
                : `ESP32 detected ${ev.source.replaceAll("_", " ")}. Confirm you are safe within 30s to cancel before alert dispatch.`,
            motionPattern,
            location: current.location,
            countdownMs: timeoutMs,
          });
          const inc = vOutcome.incident;
          if (current.user && inc && (transition.openCheckIn || transition.updateExistingCheckIn)) {
            const projected = riskFromState(current);
            commit({
              ...current,
              currentRisk: projected,
              globalSos: inc,
              processedHardwareSosKeys: vOutcome.processedHardwareKeys,
              pendingCheckIn: {
                id:
                  current.pendingCheckIn?.incidentId === inc.id
                    ? current.pendingCheckIn.id
                    : createLocalId("checkin"),
                reason: inc.reason,
                motionPattern,
                risk: projected,
                eventType,
                createdAt: inc.createdAt,
                expiresAt: inc.countdownDeadlineIso ?? new Date(Date.now() + timeoutMs).toISOString(),
                journeyId:
                  current.journey?.status === "active" ? current.journey.id : null,
                incidentId: inc.id,
                hardwareSos: {
                  boot: ev.boot,
                  id: ev.id,
                  source: ev.source,
                },
              },
              activity: transition.logActivity
                ? prependActivity(
                    current,
                    createActivityEntry(
                      current.user.id,
                      `Locket SOS pending (${ev.source})`,
                      `SOS #${ev.id} countdown active on ESP32. Double-press button or tap I am okay to cancel.`,
                      "sos",
                    ),
                  )
                : current.activity,
            });
          }
          return;
        }

        if (ev.state === "confirmed") {
          const ackHardware = async () => {
            if (!transition.shouldSendAck) return;
            if (
              hardwareTransportRef.current === "ble" &&
              bleAdapterRef.current?.isConnected()
            ) {
              const ack = await bleAdapterRef.current.sendSosAck({
                boot: ev.boot,
                id: ev.id,
              });
              if (ack.sent) {
                sosTrackerRef.current.markAcknowledged(ev.boot, ev.id);
                hardwareActiveSosRef.current = sosTrackerRef.current.getActiveSos();
                setHardwareActiveSos(hardwareActiveSosRef.current);
              }
            } else if (hardwareTransportRef.current === "serial") {
              const sent = await serialAdapterRef.current?.sendRaw("a");
              if (sent) {
                sosTrackerRef.current.markAcknowledged(ev.boot, ev.id);
                hardwareActiveSosRef.current = sosTrackerRef.current.getActiveSos();
                setHardwareActiveSos(hardwareActiveSosRef.current);
              }
            }
          };

          if (transition.recordEvent) {
            void dispatchGlobalSosIncident({
              origin,
              reason:
                ev.source === "button"
                  ? "Physical SOS confirmed by ESP32 GPIO4 button."
                  : `Automatic ESP32 SOS confirmed (${ev.source}).`,
              motionPattern,
              hardwareBoot: ev.boot,
              hardwareSosId: ev.id,
            });
          } else {
            if (current.pendingCheckIn?.hardwareSos) {
              commit({ ...current, pendingCheckIn: null });
            }
            void ackHardware();
          }
          return;
        }

        if (ev.state === "cancelled") {
          const cancelOut = globalSosRef.current.cancelDuringVerification();
          const resolved = current.pendingCheckIn ? applyOkay(current) : current;
          commit({
            ...resolved,
            pendingCheckIn: null,
            globalSos: cancelOut.incident ?? resolved.globalSos,
            processedHardwareSosKeys: cancelOut.processedHardwareKeys,
            activity:
              current.user && transition.logActivity
                ? prependActivity(
                    resolved,
                    createActivityEntry(
                      current.user.id,
                      `Locket SOS cancelled (#${ev.id})`,
                      "Cancelled on ESP32 during verification countdown before alert dispatch.",
                      "checkin",
                    ),
                  )
                : resolved.activity,
          });
          return;
        }

        if (ev.state === "false_alarm") {
          void markSosFalseAlarm("esp32_button");
          return;
        }

        if (ev.state === "closed") {
          // Firmware 5-minute physical gesture window ended; preserve app dispatched incident for deliberate resolution
          if (current.user && transition.logActivity) {
            commit({
              ...current,
              activity: prependActivity(
                current,
                createActivityEntry(
                  current.user.id,
                  `Locket 5-min gesture window ended (#${ev.id})`,
                  "Physical double-press false-alarm window expired on ESP32. Dispatched alert stays open until resolved in app.",
                  "checkin",
                ),
              ),
            });
          }
        }
      }
    },
    [applyHardwareSensorState, commit, recordEvent],
  );

  const setHardwareDeviceConnection = useCallback(
    (connected: boolean, transport: HardwareTransport) => {
      const current = stateRef.current;
      const nowIso = new Date().toISOString();
      const nextDevice: DeviceStatus = {
        ...current.device,
        connectionStatus: connected ? "connected" : "disconnected",
        communicationStatus: connected ? "online" : "offline",
        simulationMode: !connected,
        transport: connected ? transport : "none",
        lastSeen: connected ? nowIso : current.device.lastSeen,
        sensor: {
          ...current.device.sensor,
          simulated: !connected,
          source:
            connected && transport === "ble"
              ? "esp32_ble"
              : connected && transport === "serial"
                ? "esp32_serial"
                : "simulated",
        },
      };
      commit(
        withRisk({
          ...current,
          device: nextDevice,
          activity: addDeviceActivity(
            connected
              ? `ESP32 connected (${transport.toUpperCase()})`
              : "ESP32 disconnected",
            connected
              ? `Live telemetry active over ${transport === "ble" ? "Bluetooth Low Energy" : "USB Serial"}.`
              : "Hardware link closed; reverted to simulation mode.",
          ),
        }),
      );
    },
    [addDeviceActivity, commit],
  );

  const resetHardwareRuntimeState = useCallback(() => {
    hardwareConnectedRef.current = false;
    hardwareTransportRef.current = "none";
    hardwareActiveSosRef.current = null;
    sosTrackerRef.current.clearActivePointerOnDisconnect();
    setHardwareTransport("none");
    setHardwareDeviceName(null);
    setHardwareFirmwareVersion(null);
    setHardwareTelemetry(null);
    setHardwareActiveSos(null);
    setHardwareLastCommandResult(null);
    setHardwareGpsAuthority({
      status: stateRef.current.location.available ? "app_fresh" : "app_unavailable",
      firmwareLocSource: null,
      neo6mDiagnosticFix: false,
      lastSentAt: null,
    });
  }, []);

  const disconnectHardwareBle = useCallback(async () => {
    await bleAdapterRef.current?.disconnect();
    resetHardwareRuntimeState();
    setHardwareStatus("disconnected");
    setHardwareMessage("BLE disconnected");
    setHardwareDeviceConnection(false, "none");
  }, [resetHardwareRuntimeState, setHardwareDeviceConnection]);

  const disconnectHardwareSerial = useCallback(async () => {
    await serialAdapterRef.current?.disconnect();
    resetHardwareRuntimeState();
    setHardwareStatus("disconnected");
    setHardwareMessage("USB Serial disconnected");
    setHardwareDeviceConnection(false, "none");
  }, [resetHardwareRuntimeState, setHardwareDeviceConnection]);

  const connectHardwareBle = useCallback(async () => {
    if (hardwareTransportRef.current === "serial") {
      await serialAdapterRef.current?.disconnect();
    }
    if (!bleAdapterRef.current) {
      bleAdapterRef.current = new Esp32BleAdapter();
    }
    hardwareTransportRef.current = "ble";
    setHardwareTransport("ble");
    const ok = await bleAdapterRef.current.connect({
      onDeviceInfo: (info) => {
        setHardwareDeviceName(info.name);
      },
      onState: (nextState, msg) => {
        setHardwareStatus(nextState);
        setHardwareMessage(msg ?? null);
        if (nextState === "disconnected" || nextState === "error" || nextState === "unsupported") {
          resetHardwareRuntimeState();
          setHardwareDeviceConnection(false, "none");
        } else if (nextState === "connected") {
          hardwareConnectedRef.current = true;
          hardwareTransportRef.current = "ble";
          setHardwareTransport("ble");
          setHardwareDeviceConnection(true, "ble");
        }
      },
      onEvent: handleHardwareEvent,
      onDiagnostic: (line) => {
        setHardwareDiagnostics((prev) => [line, ...prev].slice(0, 25));
      },
    });
    if (ok && stateRef.current.location.available) {
      await pushHardwareLocation(stateRef.current.location);
    }
    return ok;
  }, [handleHardwareEvent, pushHardwareLocation, resetHardwareRuntimeState, setHardwareDeviceConnection]);

  const connectHardwareSerial = useCallback(async () => {
    if (hardwareTransportRef.current === "ble") {
      await bleAdapterRef.current?.disconnect();
    }
    if (!serialAdapterRef.current) {
      serialAdapterRef.current = new Esp32SerialAdapter();
    }
    hardwareTransportRef.current = "serial";
    setHardwareTransport("serial");
    const ok = await serialAdapterRef.current.connect({
      onState: (nextState, msg) => {
        setHardwareStatus(nextState);
        setHardwareMessage(msg ?? null);
        if (nextState === "disconnected" || nextState === "error" || nextState === "unsupported") {
          resetHardwareRuntimeState();
          setHardwareDeviceConnection(false, "none");
        } else if (nextState === "connected") {
          hardwareConnectedRef.current = true;
          hardwareTransportRef.current = "serial";
          setHardwareTransport("serial");
          setHardwareDeviceConnection(true, "serial");
        }
      },
      onEvent: handleHardwareEvent,
      onDiagnostic: (line) => {
        setHardwareDiagnostics((prev) => [line, ...prev].slice(0, 25));
      },
    });
    if (ok && stateRef.current.location.available) {
      await pushHardwareLocation(stateRef.current.location);
    }
    return ok;
  }, [handleHardwareEvent, pushHardwareLocation, resetHardwareRuntimeState, setHardwareDeviceConnection]);

  const cancelHardwareSos = useCallback(async () => {
    const active =
      stateRef.current.pendingCheckIn?.hardwareSos ??
      sosTrackerRef.current.getActiveSos() ??
      hardwareActiveSosRef.current;
    if (!active) {
      if (stateRef.current.pendingCheckIn) {
        await confirmCheckIn(true);
      }
      return false;
    }
    await confirmCheckIn(true);
    return true;
  }, [confirmCheckIn]);

  const sendHardwareCommand = useCallback(async (cmd: string) => {
    if (hardwareTransportRef.current === "ble" && bleAdapterRef.current?.isConnected()) {
      return bleAdapterRef.current.sendRawLine(cmd);
    }
    if (hardwareTransportRef.current === "serial" && serialAdapterRef.current) {
      return serialAdapterRef.current.sendRaw(cmd);
    }
    return false;
  }, []);

  const value = useMemo<SahayContextValue>(
    () => ({
      state,
      ready,
      storageError,
      signUp,
      signIn,
      enterDemo,
      signOut,
      updateProfile,
      addContact,
      updateContact,
      deleteContact,
      toggleContact,
      requestLocation,
      runTestSOS,
      triggerManualSos,
      markSosFalseAlarm,
      resolveActiveSos,
      rollingMotionCount,
      hardwareHealthWarning,
      simulateConnection,
      simulateBattery,
      simulateGps,
      simulateMotion,
      startJourney,
      checkInJourney,
      simulateJourneyDelay,
      simulateJourneyOffRoute,
      endJourney,
      setJourneyLocationWatch,
      confirmCheckIn,
      markNotificationsRead,
      updateSettings,
      setActivityEnabled,
      hardwareTransport,
      hardwareStatus,
      hardwareMessage,
      hardwareDeviceName,
      hardwareFirmwareVersion,
      hardwareLastReceivedAt,
      hardwareDiagnostics,
      hardwareTelemetry,
      hardwareActiveSos,
      hardwareGpsAuthority,
      hardwareLastCommandResult,
      connectHardwareBle,
      disconnectHardwareBle,
      connectHardwareSerial,
      disconnectHardwareSerial,
      cancelHardwareSos,
      sendHardwareCommand,
    }),
    [
      state,
      ready,
      storageError,
      signUp,
      signIn,
      enterDemo,
      signOut,
      updateProfile,
      addContact,
      updateContact,
      deleteContact,
      toggleContact,
      requestLocation,
      runTestSOS,
      triggerManualSos,
      markSosFalseAlarm,
      resolveActiveSos,
      rollingMotionCount,
      hardwareHealthWarning,
      simulateConnection,
      simulateBattery,
      simulateGps,
      simulateMotion,
      startJourney,
      checkInJourney,
      simulateJourneyDelay,
      simulateJourneyOffRoute,
      endJourney,
      setJourneyLocationWatch,
      confirmCheckIn,
      markNotificationsRead,
      updateSettings,
      setActivityEnabled,
      hardwareTransport,
      hardwareStatus,
      hardwareMessage,
      hardwareDeviceName,
      hardwareFirmwareVersion,
      hardwareLastReceivedAt,
      hardwareDiagnostics,
      hardwareTelemetry,
      hardwareActiveSos,
      hardwareGpsAuthority,
      hardwareLastCommandResult,
      connectHardwareBle,
      disconnectHardwareBle,
      connectHardwareSerial,
      disconnectHardwareSerial,
      cancelHardwareSos,
      sendHardwareCommand,
    ],
  );

  return <SahayContext.Provider value={value}>{children}</SahayContext.Provider>;
}

export function useSahay(): SahayContextValue {
  const context = useContext(SahayContext);
  if (!context) throw new Error("useSahay must be used inside SahayProvider.");
  return context;
}
