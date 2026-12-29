# How the agent manages emulators and USB devices

Emulators and physical phones use the same commands to install APKs, read Logcat and enter text. They differ in how the farm starts them and prepares them for the next user. The modules in `agent/src/providers/` handle those differences. When the server sends a command, `main.mjs` uses `ProviderRegistry` to find the right provider.

```text
main.mjs
  └── ProviderRegistry
      ├── EmulatorProvider
      └── UsbAndroidProvider
```

## Shared device model

`shared/device-contract.schema.json` defines a device's platform, type, ID, state, OS version and capabilities. Devices with unknown types or platforms are excluded from the list. An unknown state means the device has yet to be verified. Older Android records that omit the platform field remain supported.

After changing the schema, install the server dependencies and run `node scripts/sync-device-contract.mjs`. The script updates types and input validation for the agent, server, interface and MCP, together with OpenAPI components and the agent's message dictionary. Check consistency with `node scripts/sync-device-contract.mjs --check`. Edit the source schema and `shared/messages.json`, then regenerate the output files.

## Provider responsibilities

The methods in `base.mjs` define how the agent communicates with each device provider.

| Method | Responsibility |
| --- | --- |
| `start` and `stop` | Reserve a device and end its session |
| `recover` and `reconcile` | Restore state on restart and identify missing devices after a cable disconnect or container exit |
| `inventory` | List the devices for the next agent status report |
| `tunnelTarget` | Select a device address and an isolated or shared ADB server. A `null` result means no tunnel is available. |
| `ops` | Map device actions to handlers. The agent rejects any action without a handler. |
| `nodeOps` | Handle node-wide commands such as emulator slot policy changes |

The agent derives `capabilities` from `ops` and the Android version. Audio requires Android 11 (API 30) or later. Video and control over scrcpy require at least API 21. When the agent cannot determine the version, it withholds these features. The stream still has to pass a codec check when the screen opens. For USB phones, the agent refreshes details at assignment and removes them from memory on disconnect.

## How emulators and phones differ

Common operations in `android-ops.mjs` address devices by their ADB serial. This covers shell commands, Logcat, input, file transfer, APK installation and scrcpy startup.

**An emulator** runs in a container with KVM. The agent accounts for CPU and memory, manages outbound traffic and uses the emulator console to configure the environment. Each session has a separate ADB server. At shutdown, `agent-control` removes the container, temporary data and networks. If the owner [saves the session](guides/virtual-phones.md), the disk remains on the node.

**A USB phone** uses the node's shared ADB server. The agent accepts only `adb devices -l` entries with the `usb:` marker and checks each serial against the allowlist. `AdbServerFilter` restricts commands to the leased phone. Emulator-specific network and environment settings are unavailable. After a cable disconnect the agent reconciles the state and ends the lost session.

## Return a device to the pool

Before a second user can lease a physical phone, the farm needs confirmation that the previous user's data is gone and the phone is ready. A factory reset can remove ADB authorization and return the phone to the setup wizard. The [administrator's reset script](usb-reset-script.md) must also complete provisioning and restore agent access.

### What happens during a lease

1. `AGENT_USB_ALLOWLIST` identifies the phones the agent may manage. When an approved phone first connects, or when its clean record is lost, the agent may **automatically erase its contents before the first lease**. The phone stays unavailable until verification succeeds.
2. Before assignment, the agent writes a marker to Android settings and files in `/data/local/tmp` and `/sdcard`. It marks the device as in use and requiring cleanup in the persistent `AGENT_STATE_DIR` store. If writing fails, the lease is denied.
3. At shutdown, the agent detaches the ended session and starts background cleanup. While the state is `cleaning`, no other user can lease the phone. Only one cleanup can run on a phone at a time.
4. The agent checks ADB, a new `boot_id`, completed setup (`user_setup_complete=1`) and the absence of markers, user apps and unexpected files. Success returns the phone to the pool. A failure moves it to `quarantined` and alerts the administrator.
5. If the agent restarts during cleanup, it starts cleanup again. If a phone remains attached during an active lease, the agent attempts to restore the session and checks it against the server's records. An unrecognized lease triggers cleanup.

After correcting a problem, retry cleanup under **Nodes → Physical devices**. An administrator can also call `POST /api/admin/hosts/:id/devices/sanitize` with `kind` and `deviceId`. Every check must pass again before the phone returns to the pool. If writing the state failed, repair storage, restart the agent and check quarantine.

### When a container cannot be removed

If emulator cleanup fails, the slot stays occupied. The agent records `cleanupPending` and retries on subsequent status reports. After three failed attempts, it alerts administrators.

The agent sends `device-alert`. The server records `device.quarantined` in the journal, notifies administrators, invokes webhooks subscribed to this event and replies with `alert-ack`. In the absence of an acknowledgment, the agent repeats the message after reconnecting.

## How the server assigns a physical device

Send `hostId`, `deviceKind` and `deviceId` with `POST /api/sessions`. Only a device reported as free in the agent's latest inventory is eligible. The `sessions_active_device_idx` unique index in migration 025 prevents two users from leasing one phone simultaneously.

The session stores `device_kind`, `device_id` and a snapshot of capabilities at launch. When the phone's type or capabilities are unknown, the server restricts its operations. Older emulators retain basic support. Audio requires a confirmed Android version.

Team access depends on the allowed profile list. The service profile `device-usb-android` is hidden from the emulator list. In `GET /api/hosts`, a phone with an active lease immediately appears as `busy` under `devices[]`. Only administrators see the quarantine reason.

Choose **Physical device** on the overview page. Device capabilities determine which controls and tabs appear. Use the interface and API for USB sessions. The broker does not allocate an external ADB port for them.

## Enable USB

> **Disconnect personal phones before enabling USB.** Allow only dedicated test devices that may be completely erased. Prepare and verify a [full reset procedure](usb-reset-script.md) for each model and firmware version first.

```dotenv
AGENT_USB_ENABLED=1
AGENT_USB_ALLOWLIST=YOUR_DEVICE_SERIAL
AGENT_USB_WIPE=command
AGENT_USB_WIPE_CMD=/opt/device-tools/reprovision-android
```

Replace `YOUR_DEVICE_SERIAL` with the dedicated phone's serial. For multiple approved devices, separate serials with commas. The agent container needs access to the relevant USB bus under `/dev/bus/usb`. Nodes with phones still require `agent-control`. There is no separate USB-only agent mode.

Partial reset mode is unsupported. If you have no verified way to wipe and reprovision the phone, keep USB leasing disabled. Read the [data protection requirements](security-audit-devices.md) and [verification status](verification.md#not-tested) before testing real hardware.

## Read provider status

Inspect `providers` in `GET /api/hosts` or the MCP `list_nodes` command. A `ready` provider with an empty `devices` list has no devices in its inventory. The `unavailable` state indicates a discovery, session reconciliation or maintenance failure. Older agents may report `unknown`.

When a provider is unavailable, the server pauses new launches of that type. A reconciliation failure alone does not end existing sessions. Open the node card and settings under **Nodes**. When the agent is disconnected, the interface shows the last known information.

The journal records the start and end of an incident. Check the agent process log for details. Recurring failures do not produce a new entry at every status report. When automating, check the stable `code` field because message text depends on the interface language.
