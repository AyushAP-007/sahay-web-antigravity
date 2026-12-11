import type { ComponentType } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Activity,
  ArrowUpRight,
  Ban,
  Battery,
  BatteryCharging,
  Bluetooth,
  Clock,
  Code,
  Cpu,
  Crosshair,
  Info,
  Link as LinkIcon,
  MapPin,
  Radio,
  ShieldAlert,
  Usb,
  Watch,
} from "lucide-react";
import { RequireUser } from "@/components/sahay/guard";
import { RiskMeter } from "@/components/sahay/risk-meter";
import { SahayShell } from "@/components/sahay/shell";
import { HelperText, Panel, SectionTitle, StatusIcon } from "@/components/sahay/ui";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useSahay } from "@/lib/sahay/context";
import { locketSensorProvider } from "@/lib/sahay/sensors";
import type { MotionPattern } from "@/lib/sahay/models";
import { motionLabel } from "@/lib/sahay/safety";
import { formatSahayDate } from "@/lib/sahay/services";

export const Route = createFileRoute("/device")({ component: DevicePage });

const MOTION_OPTIONS: MotionPattern[] = [
  "idle",
  "walking",
  "running",
  "sudden_stop",
  "fall",
  "impact",
  "struggle",
];

function DevicePage() {
  return (
    <RequireUser>
      <DeviceScreen />
    </RequireUser>
  );
}

function DeviceScreen() {
  const {
    state,
    simulateConnection,
    simulateBattery,
    simulateGps,
    simulateMotion,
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
    rollingMotionCount,
    hardwareHealthWarning,
    connectHardwareBle,
    disconnectHardwareBle,
    connectHardwareSerial,
    disconnectHardwareSerial,
    cancelHardwareSos,
  } = useSahay();
  const { device } = state;
  const isHardwareConnected = hardwareStatus === "connected";
  const transportLabel =
    hardwareTransport === "ble"
      ? "BLE"
      : hardwareTransport === "serial"
        ? "USB Serial"
        : null;
  const batteryTone =
    device.battery <= 20 ? "danger" : device.battery <= 40 ? "warning" : "success";

  const handleDisconnect = async () => {
    if (hardwareTransport === "ble") {
      await disconnectHardwareBle();
    } else {
      await disconnectHardwareSerial();
    }
  };

  return (
    <SahayShell
      title="Device status"
      subtitle={
        isHardwareConnected
          ? `Hardware paired — ${hardwareDeviceName ?? "ESP32 locket"} (${transportLabel}).`
          : "Demo locket — ESP32 is not paired."
      }
      tabbed={false}
      backTo="/"
    >
      <div
        className={`flex items-center gap-2.5 rounded-[13px] p-3 ${
          isHardwareConnected ? "bg-success-soft" : "bg-warning-soft"
        }`}
      >
        <Cpu
          className={`size-4 shrink-0 ${
            isHardwareConnected ? "text-success" : "text-warning"
          }`}
        />
        <p
          className={`flex-1 text-xs font-semibold leading-[1.5] ${
            isHardwareConnected ? "text-success" : "text-warning"
          }`}
        >
          {isHardwareConnected
            ? `Hardware Mode — ${hardwareDeviceName ?? "ESP32"} connected via ${transportLabel}.`
            : "Simulation Mode — Physical locket not connected."}
        </p>
      </div>

      <Panel className="gap-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-sm font-semibold text-fg">
              ESP32 Hardware Link{hardwareDeviceName ? ` · ${hardwareDeviceName}` : ""}
            </p>
            <p className="text-[11px] text-muted-fg">
              {hardwareMessage ??
                "Pair SAHAY locket wirelessly over BLE or via USB Serial (Chrome/Edge)."}
            </p>
          </div>
          <Badge tone={isHardwareConnected ? "success" : "neutral"}>
            {hardwareStatus}
          </Badge>
        </div>
        <div className="flex flex-wrap gap-2">
          {isHardwareConnected ? (
            <Button
              size="compact"
              variant="outline"
              onClick={() => void handleDisconnect()}
            >
              Disconnect {transportLabel ?? "ESP32"}
            </Button>
          ) : (
            <>
              <Button
                size="compact"
                onClick={() => void connectHardwareBle()}
              >
                <Bluetooth className="size-4" />
                Connect ESP32 (BLE)
              </Button>
              <Button
                size="compact"
                variant="outline"
                onClick={() => void connectHardwareSerial()}
              >
                <Usb className="size-4" />
                Connect ESP32 (USB Serial)
              </Button>
            </>
          )}
        </div>

        {hardwareActiveSos ? (
          <div className="flex items-center justify-between gap-2 rounded-[13px] bg-danger-soft p-2.5">
            <div className="flex items-center gap-2">
              <ShieldAlert className="size-4 shrink-0 text-danger" />
              <div>
                <p className="text-xs font-semibold text-danger">
                  Hardware SOS #{hardwareActiveSos.id} ({hardwareActiveSos.state})
                </p>
                <p className="text-[11px] text-muted-fg">
                  Source: {hardwareActiveSos.source}
                  {hardwareActiveSos.acknowledged ? " · App ACK sent" : ""}
                </p>
              </div>
            </div>
            <Button
              size="compact"
              variant="danger"
              onClick={() => void cancelHardwareSos()}
            >
              {hardwareActiveSos.cancelRequested ? "Cancelling..." : "I am okay / Cancel SOS"}
            </Button>
          </div>
        ) : null}

        {hardwareHealthWarning ? (
          <div className="rounded-[13px] bg-warning-soft p-2.5 text-[11px] font-semibold text-warning">
            {hardwareHealthWarning}
          </div>
        ) : null}

        {isHardwareConnected ? (
          <div className="grid grid-cols-2 gap-2 rounded-[13px] bg-muted p-2.5 text-[11px]">
            <div>
              <p className="text-muted-fg">Emergency GPS source</p>
              <p className="font-semibold text-fg">
                {hardwareGpsAuthority.status === "app_fresh"
                  ? "App GPS (authoritative)"
                  : "App GPS unavailable"}
              </p>
            </div>
            <div>
              <p className="text-muted-fg">Rolling abnormal window (60s)</p>
              <p className="font-semibold text-fg">
                {rollingMotionCount} / 3 qualifying incidents
              </p>
            </div>
          </div>
        ) : null}

        {hardwareTelemetry ? (
          <div className="flex flex-col gap-1.5 rounded-[13px] bg-muted p-2.5 text-[11px]">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1 font-semibold text-fg">
                <Activity className="size-3.5 text-primary" />
                Live MPU6050 Telemetry
              </span>
              <span className="tabular-nums text-muted-fg">
                {motionLabel(hardwareTelemetry.label)} · base {hardwareTelemetry.baseScore ?? "--"}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1.5 tabular-nums text-muted-fg">
              <span>|a|: {hardwareTelemetry.aMag.toFixed(2)} g</span>
              <span>|w|: {hardwareTelemetry.gMag.toFixed(1)} dps</span>
              <span>Temp: {hardwareTelemetry.tempC?.toFixed(1) ?? "--"} C</span>
              <span>Dyn: {hardwareTelemetry.dyn?.toFixed(2) ?? "--"} g</span>
              <span>RMS: {hardwareTelemetry.rms?.toFixed(2) ?? "--"} g</span>
              <span>Still: {hardwareTelemetry.still ? "yes" : "no"}</span>
            </div>
          </div>
        ) : null}

        {hardwareLastCommandResult ? (
          <p className="text-[11px] text-muted-fg">
            Last command ({hardwareLastCommandResult.command}):{" "}
            {hardwareLastCommandResult.accepted ? "accepted" : "rejected"} —{" "}
            {hardwareLastCommandResult.reason}
          </p>
        ) : null}
        {hardwareLastReceivedAt ? (
          <p className="text-[11px] text-muted-fg">
            Last hardware packet: {formatSahayDate(hardwareLastReceivedAt)}
          </p>
        ) : null}
        {hardwareDiagnostics.length > 0 ? (
          <div className="max-h-24 overflow-y-auto rounded-lg bg-muted p-2 font-mono text-[10px] text-muted-fg">
            {hardwareDiagnostics.slice(0, 5).map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>
        ) : null}
      </Panel>

      <Panel className="gap-3.5">
        <div className="mb-0.5 flex items-center gap-2.5">
          <StatusIcon className="size-[43px] rounded-[14px] bg-secondary text-primary">
            <Watch className="size-5" />
          </StatusIcon>
          <div className="flex-1">
            <p className="text-sm font-semibold text-fg">
              {hardwareDeviceName ?? "Sahay safety locket"}
            </p>
            <p className="text-[11px] text-muted-fg">
              {hardwareDeviceName ?? device.id}
            </p>
          </div>
          <Badge
            tone={isHardwareConnected ? "success" : "info"}
            className="shrink-0 whitespace-nowrap"
          >
            {isHardwareConnected ? transportLabel ?? "Hardware" : "Demo"}
          </Badge>
        </div>
        <div className="flex flex-col gap-2.5 rounded-[13px] bg-muted p-3">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-fg">Battery</p>
            <Badge tone={batteryTone}>{device.battery}%</Badge>
          </div>
          <div className="h-2 overflow-hidden rounded-[5px] bg-border">
            <div
              className={`h-2 rounded-[5px] ${device.battery <= 20 ? "bg-danger" : "bg-primary"}`}
              style={{ width: `${device.battery}%` }}
            />
          </div>
        </div>
        <StatusLine
          icon={LinkIcon}
          label="Connection"
          value={
            isHardwareConnected
              ? `Connected · ${transportLabel}`
              : device.connectionStatus === "connected"
                ? "Connected · simulated"
                : "Disconnected"
          }
          tone={device.connectionStatus === "connected" ? "success" : "warning"}
        />
        <StatusLine
          icon={MapPin}
          label="Device GPS"
          value={
            isHardwareConnected
              ? `${hardwareGpsAuthority.status === "app_fresh" ? "available" : "unavailable"} · App GPS`
              : `${device.gpsStatus} · simulated`
          }
          tone={device.gpsStatus === "available" ? "success" : "warning"}
        />
        <StatusLine
          icon={Radio}
          label="Communication"
          value={
            isHardwareConnected
              ? `${device.communicationStatus} · ${transportLabel}`
              : `${device.communicationStatus} · simulated`
          }
          tone={device.communicationStatus === "online" ? "success" : "warning"}
        />
        <StatusLine
          icon={Clock}
          label="Last seen"
          value={
            device.lastSeen
              ? formatSahayDate(device.lastSeen)
              : "Not seen in this demo"
          }
        />
        <StatusLine
          icon={Code}
          label="Firmware"
          value={hardwareFirmwareVersion ?? device.firmwareVersion}
        />
      </Panel>

      <Panel className="gap-3">
        <SectionTitle
          title={device.sensor.simulated ? "Simulated motion" : "Live ESP32 motion"}
        />
        <HelperText>
          {device.sensor.simulated
            ? "These patterns stand in for MPU6050 samples. They feed the prototype risk rules. They are not live sensor data."
            : `Live motion classification (${device.sensor.source ?? transportLabel ?? "ESP32"}) feeding the Risk Engine. Selecting a simulation button below switches back to demo patterns.`}
        </HelperText>
        <div className="flex items-center justify-between rounded-[13px] bg-muted px-3 py-2.5">
          <p className="text-xs font-semibold text-fg">
            {motionLabel(device.sensor.motionPattern)}
          </p>
          <p className="text-[11px] tabular-nums text-muted-fg">
            {device.sensor.accelMagnitude.toFixed(2)} g · {device.sensor.orientation}
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {MOTION_OPTIONS.map((pattern) => (
            <Button
              key={pattern}
              size="compact"
              variant={
                device.sensor.motionPattern === pattern ? "default" : "outline"
              }
              data-testid={`motion-${pattern}`}
              onClick={() => simulateMotion(pattern)}
            >
              {motionLabel(pattern)}
            </Button>
          ))}
        </div>
      </Panel>

      <Panel>
        <RiskMeter risk={state.currentRisk} compact />
      </Panel>

      <Panel>
        <SectionTitle title="Demonstration controls" />
        <HelperText>
          These controls change only the local sample status shown in Sahay.
        </HelperText>
        <p className="mt-1 text-xs font-semibold text-fg">Connection</p>
        <div className="grid grid-cols-2 gap-2">
          <Button
            size="compact"
            variant="secondary"
            onClick={() => simulateConnection("connected")}
          >
            <LinkIcon className="size-4" />
            Simulate connected
          </Button>
          <Button
            size="compact"
            variant="outline"
            onClick={() => simulateConnection("disconnected")}
          >
            <Ban className="size-4" />
            Simulate disconnected
          </Button>
        </div>
        <p className="text-xs font-semibold text-fg">Battery</p>
        <div className="grid grid-cols-2 gap-2">
          <Button
            size="compact"
            variant="outline"
            onClick={() => simulateBattery(true)}
          >
            <BatteryCharging className="size-4" />
            Simulate low
          </Button>
          <Button
            size="compact"
            variant="secondary"
            onClick={() => simulateBattery(false)}
          >
            <Battery className="size-4" />
            Restore demo battery
          </Button>
        </div>
        <p className="text-xs font-semibold text-fg">Device GPS</p>
        <div className="grid grid-cols-2 gap-2">
          <Button
            size="compact"
            variant="outline"
            onClick={() => simulateGps(false)}
          >
            <MapPin className="size-4" />
            GPS unavailable
          </Button>
          <Button
            size="compact"
            variant="secondary"
            onClick={() => simulateGps(true)}
          >
            <Crosshair className="size-4" />
            GPS available
          </Button>
        </div>
      </Panel>

      <Panel className="flex-row items-start gap-2.5">
        <Info className="mt-0.5 size-4 shrink-0 text-info" />
        <HelperText>
          Phone location on the Location screen is real browser location when
          permission is granted. It is separate from these simulated locket
          values. {locketSensorProvider.describe()}
        </HelperText>
      </Panel>
      <Link
        to="/lab"
        className="flex items-center justify-center gap-1 self-center py-1.5 text-xs font-semibold text-primary"
      >
        Open simulation lab
        <ArrowUpRight className="size-3.5" />
      </Link>
      <Link
        to="/safety"
        className="flex items-center justify-center gap-1 self-center py-1.5 text-xs font-semibold text-primary"
      >
        Open safety rules
        <ArrowUpRight className="size-3.5" />
      </Link>
    </SahayShell>
  );
}

function StatusLine({
  icon: Icon,
  label,
  value,
  tone,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  value: string;
  tone?: "success" | "warning";
}) {
  return (
    <div className="flex min-h-[37px] items-center gap-2 border-b border-border">
      <Icon className="size-3.5 text-muted-fg" />
      <p className="w-[83px] text-[11px] text-muted-fg">{label}</p>
      <p className="flex-1 text-right text-[11px] font-medium text-fg">{value}</p>
      {tone ? (
        <span
          className={`size-1.5 rounded-full ${tone === "success" ? "bg-success" : "bg-warning"}`}
        />
      ) : null}
    </div>
  );
}
