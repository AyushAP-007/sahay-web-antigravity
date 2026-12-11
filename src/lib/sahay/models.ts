import type { PlannedRoute } from "./routing";

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  phone: string;
}

export interface EmergencyContact {
  id: string;
  userId: string;
  name: string;
  phone: string;
  relationship: string;
  priority: number;
  enabled: boolean;
}

export type DeviceConnection = "connected" | "disconnected";
export type NotificationStatus =
  | "pending"
  | "user_action_required"
  | "submitted"
  | "sent"
  | "confirmed_delivery"
  | "simulated_sent"
  | "failed";
export type GlobalSosTriggerOrigin =
  | "esp32_auto_motion"
  | "esp32_button"
  | "app_manual";
export type GlobalSosPhase =
  | "verifying"
  | "dispatched"
  | "cancelled"
  | "false_alarm"
  | "resolved";

export interface RecipientDeliveryRecord {
  contactId: string;
  name: string;
  phone: string;
  status: NotificationStatus;
  channel: "prototype_local" | "sms_composer" | "webhook_relay";
  smsUri?: string;
  detail: string;
  attemptedAt: string;
}

export interface GlobalSosCorrectionRecord {
  triggeredAt: string;
  source: "esp32_button" | "app";
  correctionSent: boolean;
  dispatchStatus: NotificationStatus;
  recipients: RecipientDeliveryRecord[];
  summary: string;
}

export interface GlobalSosIncident {
  id: string;
  hardwareBoot: number | null;
  hardwareSosId: number | null;
  origin: GlobalSosTriggerOrigin;
  phase: GlobalSosPhase;
  reason: string;
  motionPattern: MotionPattern | null;
  relatedMotionEvents: string[];
  createdAt: string;
  countdownDeadlineIso: string | null;
  dispatchedAt: string | null;
  falseAlarmWindowEndsAt: string | null;
  locationSnapshot: PhoneLocation;
  originalDispatchSent: boolean;
  dispatchStatus: NotificationStatus;
  dispatchSummary: string;
  recipients: RecipientDeliveryRecord[];
  eventId: string | null;
  correction: GlobalSosCorrectionRecord | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
}
export type RiskLevel = "low" | "medium" | "high" | "critical";
export type MotionPattern =
  | "idle"
  | "walking"
  | "running"
  | "sudden_stop"
  | "fall"
  | "impact"
  | "struggle";
export type EventType =
  | "TEST"
  | "MANUAL_SOS"
  | "FALL_SUSPECTED"
  | "IMPACT_SUSPECTED"
  | "STRUGGLE_SUSPECTED"
  | "JOURNEY_CHECKIN"
  | "JOURNEY_DEVIATION"
  | "JOURNEY_TIMEOUT"
  | "CHECKIN_TIMEOUT";
export type EventSource = "phone" | "simulated_locket" | "esp32_ble" | "esp32_serial";
export type ResponseAction =
  | "observe"
  | "request_checkin"
  | "monitor"
  | "prepare_alert"
  | "notify_contacts";
export type JourneyStatus =
  | "active"
  | "completed"
  | "cancelled"
  | "escalated";

export interface SensorSnapshot {
  motionPattern: MotionPattern;
  accelMagnitude: number;
  orientation: "upright" | "tilted" | "inverted";
  sampledAt: string;
  simulated: boolean;
  source?: "simulated" | "esp32_ble" | "esp32_serial";
}

export interface DeviceStatus {
  id: string;
  userId: string | null;
  connectionStatus: DeviceConnection;
  battery: number;
  gpsStatus: "available" | "unavailable";
  communicationStatus: "online" | "offline";
  lastSeen: string | null;
  firmwareVersion: string;
  simulationMode: boolean;
  transport?: "none" | "ble" | "serial";
  sensor: SensorSnapshot;
}

export interface PhoneLocation {
  latitude: number | null;
  longitude: number | null;
  accuracy: number | null;
  available: boolean;
  permission: "not_requested" | "granted" | "denied" | "unknown";
  updatedAt: string | null;
  message: string | null;
}

export type RiskSignalSource =
  | "simulated_motion"
  | "hardware_motion"
  | "browser_gps"
  | "journey"
  | "clock"
  | "simulated_device"
  | "hardware_device"
  | "user";

export interface RiskFactor {
  id: string;
  label: string;
  detail: string;
  points: number;
  source: RiskSignalSource;
  kind: "contribution" | "unavailable" | "inactive";
}

export interface RiskSnapshot {
  score: number;
  level: RiskLevel;
  reasons: string[];
  factors?: RiskFactor[];
  explanation?: string;
  computedAt: string;
}

export interface EmergencyEvent {
  id: string;
  userId: string;
  type: EventType;
  timestamp: string;
  latitude: number | null;
  longitude: number | null;
  accuracy: number | null;
  locationAvailable: boolean;
  enabledContactCount: number;
  source: EventSource;
  deviceStatus: DeviceStatus;
  notificationStatus: NotificationStatus;
  notificationSummary: string;
  riskLevel: RiskLevel;
  riskScore: number;
  riskReasons: string[];
  responseAction: ResponseAction;
  motionPattern: MotionPattern | null;
  journeyId: string | null;
  confirmed: boolean | null;
  incidentId?: string | null;
  recipientDeliveries?: RecipientDeliveryRecord[];
  correction?: GlobalSosCorrectionRecord | null;
}

export interface AppNotification {
  id: string;
  userId: string;
  eventId: string | null;
  title: string;
  body: string;
  timestamp: string;
  read: boolean;
  kind: "sos" | "journey" | "device" | "checkin" | "system";
}

export interface ActivityEntry {
  id: string;
  userId: string;
  title: string;
  detail: string;
  timestamp: string;
  kind: "sos" | "device" | "location" | "system" | "journey" | "checkin";
}

export interface Journey {
  id: string;
  userId: string;
  status: JourneyStatus;
  originLabel: string;
  destinationLabel: string;
  originLat: number | null;
  originLng: number | null;
  destLat: number | null;
  destLng: number | null;
  expectedMinutes: number;
  startedAt: string;
  expectedEndAt: string;
  lastCheckInAt: string | null;
  lastKnownLat: number | null;
  lastKnownLng: number | null;
  notes: string;
  offRouteSimulated: boolean;
  delaySimulated: boolean;
  escalationFired: boolean;
  selectedRoute: PlannedRoute | null;
  /** Foreground GPS stayed past the deviation threshold. Not the demo button. */
  liveOffRoute: boolean;
  locationWatchRequested: boolean;
  deviationStreak: number;
  locationWatchNote: string | null;
}

export interface PendingCheckIn {
  id: string;
  reason: string;
  motionPattern: MotionPattern | null;
  risk: RiskSnapshot;
  eventType: EventType;
  createdAt: string;
  expiresAt: string;
  journeyId: string | null;
  incidentId?: string | null;
  hardwareSos?: {
    boot: number;
    id: number;
    source: string;
  } | null;
}

export interface AppSettings {
  activityEnabled: boolean;
  confirmBeforeEscalate: boolean;
  checkInSeconds: number;
  nightRiskBoost: boolean;
  quietCallName: string;
}

export interface SahayState {
  user: UserProfile | null;
  profiles: UserProfile[];
  contacts: EmergencyContact[];
  events: EmergencyEvent[];
  activity: ActivityEntry[];
  notifications: AppNotification[];
  device: DeviceStatus;
  location: PhoneLocation;
  settings: AppSettings;
  journey: Journey | null;
  pendingCheckIn: PendingCheckIn | null;
  globalSos?: GlobalSosIncident | null;
  processedHardwareSosKeys?: string[];
  currentRisk: RiskSnapshot;
}
