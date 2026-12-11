# BLE Integration Progress (`BLE_INTEGRATION_PROGRESS.md`)

## Overall Integration Objective
Bidirectional Bluetooth Low Energy (BLE) integration between the existing SAHAY web application (`C:\Users\ayush\.gemini\antigravity\scratch\sahay-web`) and the ESP32 safety locket firmware (`C:\Users\ayush\Downloads\Sahay_Motion_Firmware_BLE\Sahay_Motion_Firmware_BLE.ino`, `FW_VERSION "sahay-motion-0.4-ble"`), while preserving all existing simulation, USB Serial, Risk Engine, journey, SOS, and local-persistence workflows.

## Architecture Discovered
- **Frontend/App**: React 19 + TanStack Router / TanStack Start + Vite (`npm.cmd run dev` on port 8080; Web Bluetooth `navigator.bluetooth` supported in Chrome/Edge over `http://localhost` or `https://`).
- **State Management & Risk Engine**:
  - `src/lib/sahay/context.tsx`: `SahayProvider` orchestrating auth/profile library, `DeviceStatus`, `PhoneLocation`, `PendingCheckIn`, `EmergencyEvent[]`, `Journey`, `notifications`, BLE transport, and existing USB Serial transport.
  - `src/lib/sahay/safety.ts`: Deterministic rule engine (`MOTION_BASE`, `computeRisk()`, `riskLevelFromScore()`, `eventTypeFromMotion()`) preserved unchanged.
  - `src/lib/sahay/hardware-protocol.ts`: Shared pure protocol layer for both BLE and USB Serial (`NewlineFrameDecoder`, `HardwareEventDeduplicator`, `parseHardwareLine`, `buildAppLocationPayload`, `buildSosAckPayload`, `buildSosCancelPayload`).
  - `src/lib/sahay/ble-hardware.ts`: `Esp32BleAdapter` using Web Bluetooth (`SAHAY-` prefix, Service `8f3a0001-6d5b-4c7a-9e21-534148415941`, TX `8f3a0002-...`, RX `8f3a0003-...`).
  - `src/lib/sahay/serial-hardware.ts`: Preserved Web Serial (`115200` baud) adapter sharing `hardware-protocol.ts`.
- **UI Entry Points**:
  - `src/routes/device.tsx`: Dual BLE / USB Serial pairing controls, connected device identity (`SAHAY-F005`), live MPU6050 telemetry summary (`aMag`, `gMag`, `tempC`, `dyn`, `rms`, `still`, `label`, `baseScore`), authoritative App GPS vs ignored NEO-6M diagnostic display, active hardware SOS banner + `Cancel SOS` control, plus preserved simulation controls.
  - `src/components/sahay/check-in.tsx`: Displays hardware locket SOS metadata and propagates user `"I am okay"` / `"I need help"` responses to firmware (`sos_cancel` / `sos_ack`).

## Actual BLE Protocol Verified from Firmware (`Sahay_Motion_Firmware_BLE.ino`)
- **Advertising Name**: `SAHAY-XXXX` (`SAHAY-F005` on target ESP32).
- **GATT Service & Characteristics**:
  - Service UUID: `8f3a0001-6d5b-4c7a-9e21-534148415941`
  - TX Characteristic (`NOTIFY | READ`, CCCD `BLE2902`): `8f3a0002-6d5b-4c7a-9e21-534148415941`
  - RX Characteristic (`WRITE`): `8f3a0003-6d5b-4c7a-9e21-534148415941`
- **Framing**: Single `\n`-terminated UTF-8 JSON line per message; fragmented TX notifications are reassembled via `NewlineFrameDecoder`, and outgoing RX writes are serialized in `<= 20`-byte chunks ending in `\n`.
- **TX Message Types (`protocolVersion: 1`)**: `system`, `telemetry` (500 ms), `motion`, `sos`, `status`, `sensor`, `command_result`.
- **RX Command Types (`App -> ESP32`)**: `location_update` (requires `source: "app"`, finite coordinates, `accuracyM <= 5000`, strictly increasing `seq`, `ageMs <= 30000`), `sos_ack` (`boot`, `id`, `commandId`), `sos_cancel` (`boot`, `id`, `commandId`).
- **Authoritative GPS Rule**: App browser GPS (`location_update`) overrides NEO-6M on the firmware; NEO-6M is strictly diagnostic (`neo6mFix`) and never used as emergency fallback.

## Implementation Phases
| Phase | Description | Status |
|---|---|---|
| Phase 1 | Architecture & Firmware Protocol Audit + Checkpoint Setup | COMPLETED |
| Phase 2 | Shared Hardware Protocol Parser & Payload Builders (`hardware-protocol.ts` + `serial-hardware.ts`) | COMPLETED |
| Phase 3 | Web Bluetooth Connection, TX Reassembly & Queued RX (`ble-hardware.ts`) | COMPLETED |
| Phase 4 | Telemetry & Motion Risk Engine Integration (`context.tsx`) | COMPLETED |
| Phase 5 | Authoritative App GPS Watch & Location Sync (`context.tsx`) | COMPLETED |
| Phase 6 | Bidirectional SOS State Synchronization & Acknowledgement (`context.tsx` + `check-in.tsx`) | COMPLETED |
| Phase 7 | Device Status & Hardware Telemetry / SOS Controls UI (`device.tsx`) | COMPLETED |
| Phase 8 | Unit Tests, Typecheck, Lint & Build Verification | COMPLETED |

## Files Added / Modified
- Added `src/lib/sahay/hardware-protocol.ts`
- Added `src/lib/sahay/ble-hardware.ts`
- Added `src/lib/sahay/ble-hardware.test.ts`
- Added `BLE_INTEGRATION_PROGRESS.md`
- Modified `src/lib/sahay/serial-hardware.ts` (reuses `hardware-protocol.ts`)
- Modified `src/lib/sahay/context.tsx` (BLE adapter lifecycle, real telemetry -> Risk Engine, 15s App GPS watch/heartbeat -> `location_update`, bidirectional `sos` / `sos_ack` / `sos_cancel`)
- Modified `src/routes/device.tsx` (BLE + USB Serial controls, live MPU6050 card, App GPS vs NEO-6M diagnostic status, active SOS + Cancel SOS button)
- Modified `src/components/sahay/check-in.tsx` (hardware locket check-in messaging)
- Modified `package.json` (included `ble-hardware.test.ts` in `test` script)

## Tests Performed & Results
- `node --use-system-ca --experimental-strip-types --test src/lib/sahay/ble-hardware.test.ts`: 6/6 passed (0 failed, 0 skipped).
- `npm.cmd run test`: exited 0 across all unit tests (`scripts/**/*.test.mjs` + all TypeScript tests including `ble-hardware.test.ts`).
- `npm.cmd run typecheck` (`tsc --noEmit`): exited 0.
- `npm.cmd run lint` (`eslint .`): exited 0 (0 errors, 15 pre-existing/unrelated warnings).
- `npm.cmd run build:dev`: exited 0 (`vite build` + Nitro `.vercel/output/nitro.json`).

## Known Issues & Decisions
- **Original Firmware Preserved**: `C:\Users\ayush\Downloads\Sahay_Motion_Firmware_BLE\Sahay_Motion_Firmware_BLE.ino` was left untouched because it already implements non-blocking BLE RX queuing, TX notification subscription checks, paced 12 ms TX fragmentation, App GPS override (`APP_GPS_MAX_AGE_MS = 30000`), GPIO4 double-press cancel, `sos_ack`, and `sos_cancel`.
- **Browser Runtime Hardware Scope**: Physical end-to-end Web Bluetooth pairing with `SAHAY-F005` requires an interactive Chrome/Edge browser gesture (`navigator.bluetooth.requestDevice`) and the powered ESP32 nearby; all BLE protocol framing, deduplication, GPS validation, command serialization, TypeScript types, lint, and Vite production/dev build were verified locally.

### Post-Review Targeted Repair Checkpoints
- **Firmware Header Comments (`Sahay_Motion_Firmware_BLE.ino`)**: COMPLETED — corrected outdated header lines claiming BLE is not used while preserving all firmware logic.
- **SOS Authority & Lifecycle Tracker (`hardware-sos.ts`, `context.tsx`, `ble-hardware.ts`, `hardware-protocol.ts`)**: COMPLETED — `HardwareSosTracker` tracks `(boot, id)` across BLE reconnects, skips independent app auto-expiry on `PendingCheckIn.hardwareSos`, prevents duplicate events on `"I need help"` + subsequent firmware `"confirmed"`, and sends `sos_cancel` on `"I am okay"` for pending/confirmed SOS with `command_result` response handling.
- **Hardware vs Simulation Source Distinction (`models.ts`, `safety.ts`, `services.ts`, `storage.ts`, `event.$id.tsx`, `device.tsx`)**: COMPLETED — real ESP32 telemetry & events distinguished from simulated mode without altering Risk Engine scores/thresholds.
- **Focused Regression Tests & Verification (`ble-hardware.test.ts`)**: COMPLETED — 12/12 BLE & SOS lifecycle tests passed; 131/131 total TS tests passed (`0` failed, `0` skipped); `typecheck`, `lint`, and `build:dev` exited `0`.

### Final Motion Detection & Global SOS Integration Checkpoints
- **ESP32 Firmware (`C:\Users\ayush\Downloads\Sahay_Motion_Firmware_BLE\Sahay_Motion_Firmware_BLE.ino`, `sahay-motion-0.5-ble`)**: COMPLETED — updated `AUTO_COUNTDOWN_MS` to `30000` (30 s), `FALSE_ALARM_WINDOW_MS` to `300000` (5 min), added `incidentId`/`boot`/`confident`/`windowCount` fields and `3-in-60s` abnormal rolling window (`ABNORMAL_WINDOW_MS = 60000`, `ABNORMAL_THRESHOLD_COUNT = 3`) preserving immediate verified fall & sustained struggle triggers + GPIO4 gestures, and added `sos_confirm` + `sos_trigger` BLE RX commands.
- **Rolling Motion Aggregator (`motion-aggregator.ts`) & BLE RX Commands (`hardware-protocol.ts`, `ble-hardware.ts`)**: COMPLETED.
- **Unified Global SOS Controller & Persistence (`global-sos.ts`, `models.ts`, `profiles.ts`, `storage.ts`, `services.ts`, `context.tsx`)**: COMPLETED — persisted `GlobalSosIncident`, real wall-clock deadlines, manual immediate dispatch, 30s auto verification, 5-min false-alarm correction gating, honest notification dispatch statuses, and sensor health warnings wired.
- **UI Controls & Notification Honest Display (`check-in.tsx`, `index.tsx`, `device.tsx`, `event.$id.tsx`)**: COMPLETED — manual immediate SOS, active SOS 5-min false alarm & deliberate resolve controls, device-health warning display, rolling 60s counter display, and honest recipient delivery / manual SMS composer UI.
- **16-Scenario Test Suite & Final Verification (`global-sos.test.ts` + full checks)**: COMPLETED
  - `node --use-system-ca --experimental-strip-types --test src/lib/sahay/global-sos.test.ts`: **16/16** passed (`0` failed, `0` skipped).
  - `npm.cmd run test`: **147/147** TypeScript tests across 19 suites passed (`0` failed, `0` skipped; `'scripts/**/*.test.mjs'` matched `0` files in PowerShell).
  - `npm.cmd run typecheck` (`tsc --noEmit`): exited `0`.
  - `npm.cmd run lint` (`eslint .`): exited `0` (0 errors).
  - `npm.cmd run build:dev`: exited `0`.
  - **Firmware compile**: `arduino-cli` is not installed locally; Arduino IDE compile & upload of `C:\Users\ayush\Downloads\Sahay_Motion_Firmware_BLE\Sahay_Motion_Firmware_BLE.ino` (`sahay-motion-0.5-ble`) + physical ESP32 hardware testing remain required.

## Global SOS State Transitions & Limitations
- **State Machine**: `verifying` (30 s real wall-clock deadline for automatic trigger; 10 s on physical button hold or bypassed for manual SOS) -> `dispatched` (5-minute false-alarm window `falseAlarmWindowEndsAt = dispatchedAt + 300_000`) -> `cancelled` | `false_alarm` | `resolved`.
- **Correction Dispatch Honesty**: Browser prototype mode marks alerts `user_action_required` (SMS URI composer link) or `pending` (no contacts) rather than falsely reporting SMS delivery; false-alarm corrections dispatch ONCE inside 5 minutes ONLY when `originalDispatchSent === true`. Browser tabs cannot guarantee background dispatch after closure or offline loss.
