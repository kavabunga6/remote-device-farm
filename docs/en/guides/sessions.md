# Work with a device

[Documentation](../README.md) · [Administrator guide](administration.md)

This guide walks you through starting a device, installing a build, reproducing a problem and collecting the evidence you need to investigate it.

## Start a session

1. Open **Sessions → New session**.
2. Select a profile under **Device**. Check the Android version, system image variant and architecture in its name and description.
3. Choose whether to use **GPU acceleration**. Under **Launch options**, check the CPU, Android and container memory, storage and screen settings. The administrator sets a global policy and can allow or restrict changes for [individual profiles](administration.md#create-a-profile).
4. Open **Launch options → Launch and connection**. Leave node selection on **Automatic** to use an available compatible node. Choose a specific one to investigate a machine-dependent problem.
5. Select an ADB key if you plan to connect from your computer. You can use the web interface without one.
6. Click **Launch**. If the node does not have the image yet, the agent downloads it. Follow the stages on the session page. The screen opens once Android has booted.

Switching tabs preserves the device, key and options. **Reset** restores the profile's resource, storage and argument defaults.

If every compatible slot is busy, join the queue. The administrator sets the maximum waiting time. If no node supports the selected profile, resolve that incompatibility before trying again.

### GPU acceleration

The farm uses NVIDIA/CUDA or DRI according to the node's capabilities. You do not need a separate GPU profile. If acceleration is unavailable, the disabled switch explains why. If a compatible GPU node is busy, you can wait in the queue.

### Repeat a launch

Click **Another like this** on a session card and review the settings before starting. The new session gets a fresh Android installation. To keep apps and data, [save the session](virtual-phones.md) instead.

## Tell instances of the same image apart

The farm assigns each new emulator an Android device name. On current farm images, it also assigns a test serial number starting with `RDF`. The agent checks these values during startup and logs `session.android_identity_unconfirmed` if it cannot verify them. Open the **Information** tab to see the name and serial reported by Android. The session label in the farm is independent of the Android name. For automation, use the session ID and its current ADB endpoint.

Restarting a saved disk preserves its serial and any changes you made to the device name in Android. Older images may reuse serial numbers. For third-party images without Image Kit, the agent passes `android-serialno` only if you explicitly include it in `farmFlags`. Verify that your SDK supports the flag first. Keep the other flags that the agent needs to pass in the same list.

### Virtual device settings without root

For each new disk, the agent also chooses a Wi-Fi address prefix, a locally administered Bluetooth address and, on phones, a simulated phone number. Update the agent and rebuild the image in the [catalog](build-android.md) or with the latest [Image Kit](image-kit.md). Compatible images carry the `remote-device-farm.avd-radios=v1` label. The agent reuses these values when restarting a saved session or restoring a snapshot. Older disks retain their original settings.

Look for `RDF_RADIOS` in the image validation log. The agent reports `confirmed` when Android returns the expected value and `unconfirmed` when it cannot verify a match. For example, Android might hide the phone number or still be loading the SIM. Profiles without a phone number show `SIM=omitted`.

| Setting | How to check it |
| --- | --- |
| Wi-Fi | Look for the adapter address in `adb shell dumpsys wifi`. Some builds hide it. The address used for a connection may differ because Android can [randomize it for each network](https://source.android.com/docs/core/connect/wifi-mac-randomization-behavior). The farm still provides the external ADB endpoint. |
| Bluetooth | On supported builds, `adb shell settings get secure bluetooth_address` returns the address that Android sees. Some versions of Netsim ignore the configured AVD address. |
| SIM number | On a phone that supports a simulated SIM, check the number in the SIM settings. This test number cannot receive calls or messages from a mobile network. |

Wi-Fi prefixes and phone numbers come from finite ranges, so duplicates are possible. Use the session ID for automation. A blank field in Android means the value could not be verified on that build.

The [virtual modem](https://android.googlesource.com/device/google/cuttlefish/+/refs/heads/emu-main-dev/host/commands/modem_simulator/misc_service.cpp#160) supplies the IMEI independently of the phone number. The system image determines the model and [Android build fingerprint](https://developer.android.com/reference/android/os/Build#FINGERPRINT). To compare independent installations, read [ANDROID_ID](https://developer.android.com/reference/android/provider/Settings.Secure#ANDROID_ID) in the same signed application build on separate fresh disks. Apps and services can use their own criteria to identify devices.

## Install an app and control the screen

Click the upload button on the toolbar or drag a file onto the device screen. The farm installs APKs automatically and puts other files in `/sdcard/Download`. You can transfer one file of up to **50 MiB** at a time this way.

To install the same APK across multiple sessions, open **Apps**, upload the file to your personal library and click **Install**. The library survives the end of a session and may have different upload limits.

### Find the controls

The toolbar normally appears on the left of portrait devices and above wide devices and TVs. Use **Toolbar position** to move it to any edge. Your browser remembers the choice for each emulator profile or physical device type. If the controls do not fit, scroll the toolbar. Hover over an icon to see its action. The keyboard button opens a form for sending text.

### Check the video and sound

The label above the screen identifies the current stream. Click it to see the available options.

- **scrcpy** encodes the screen inside Android and is the standard streaming option.
- **NVENC** means the node's NVIDIA GPU encodes the screen in H.264. **VP8** identifies the emulator's built-in video source.
- **WebRTC** delivers media over a separate connection. When unavailable, the menu explains why. See [how it compares with WebSocket](transport-comparison.md).
- **MJPEG** and **Frames** send a sequence of images. Fast motion may look less smooth in these modes.

**When watching video inside Android**, check the player statistics too. A Chrome tab may receive 30 frames per second even when the device screen refreshes faster. NVIDIA decoding of VP9 content is called **NVDEC**. Configure it in the profile. The stream menu has no separate NVDEC button. See [how to diagnose latency](nvenc.md#diagnose-latency).

The audio indicator shows **Audio: silence** when the browser receives silent audio. It returns to a waiting state if the data stops arriving. Some browsers require a click before playing sound.

Use the headphone button to send sound to your browser. The button turns green when the indicator reads **Audio: receiving**. In the **Tools** view, look for it in the status bar. The crossed-out speaker mutes Android itself. Use plus and minus to change the device volume. Audio streaming depends on device support.

### Type using your computer's keyboard

Click a text field in Android and type. This works in **Side by side** and **Desk** while the screen has focus and you have control permission. Choose the desired keyboard layout on your computer. Backspace deletes to the left and Delete to the right. Paste a single line of up to 1,000 characters with Ctrl+V or Cmd+V. Tab moves focus to the next control.

For Cyrillic and other non-ASCII text, the native emulator stream and scrcpy use the Android clipboard. Characters typed in quick succession may be sent together, including spaces and punctuation. This replaces the Android clipboard contents. Typing does not cause the farm to read your computer's clipboard. Fields that block pasting may reject this text. In ADB fallback mode, character support depends on the Android keyboard.

### Show touches in a recording

New emulator sessions enable **Show touches** by default. Change it in **Environment → Screen**. With native emulator input, Android draws the circles, so all viewers see them and they appear in screenshots and video, including recordings made inside the device. Input coordinates account for rotation and display overrides.

When Android combines stylus and touch input, the farm may use scrcpy to send finger touches so that Gboard treats them correctly. In that case, or when native input is unavailable, the web page draws the indicator and includes it in its own PNG and WebM files. A recording made inside Android will omit that overlay. The note below the switch tells you which method is active.

## Workspace

Use the buttons on the right of the status bar to choose a layout.

- **Side by side** is the default. The screen and tools sit next to each other on a wide display and stack on a narrow one. Drag the divider to adjust their widths. You can also resize the console output area vertically.
- **Desk** gives the device and tools separate windows across the page.
- **Screen** and **Tools** each show a single panel.

### Desk

Choose **Desk**, then drag a window by its **Move window** handle. Drag edges and corners to resize it.

Windows snap together when opposite edges meet. You can also align centers or edges while leaving a gap. A dashed guide shows the shared axis until you release the window.

Drag a tab out of the tools panel or press **Alt+Enter** on it to open it as a separate window. To put it back, click **Return to tabs** in the title bar or drag the window back to the tab strip.

Hold the right mouse button and drag the desk to pan. You can place windows outside the visible area and pan back to them later.

Use **Ctrl+wheel** to zoom around the pointer from 50% to 200%. The wheel alone scrolls the window under the pointer. The top bar also has **−** and **+** controls. Click the percentage to return to the initial area at 100%. Refreshing the page restores the previous zoom and position.

Open **Window overview** or press **Alt+Shift+W** to find windows, including ones hidden behind others or outside the visible area. Click a thumbnail to bring the window forward. Closing a detached tab's thumbnail returns that tab to the tools panel.

Click **Exit** or press **Esc** to return to **Side by side**. See [sample Desk layouts](../screenshots/README.md#desk).

### Save or reset a layout

Refreshing a session restores its view. To open future sessions in **Desk**, click the **Default view** star. Click again to use **Side by side** for new sessions.

In **Desk**, choose **Save layout** to remember window sizes, positions and detached tabs. The layout applies to new emulator sessions under the same account in the same browser. Saving again replaces it for future launches.

Choose **Reset layout** to restore the initial position and size of the device and tools windows.

## Run a command

Open **Console** and enter a command without `adb` or a device selector. The farm already knows which device you are using.

| Task | Web console command |
| --- | --- |
| Check Android version | `getprop ro.build.version.release` |
| Check API level | `getprop ro.build.version.sdk` |
| Read the device model | `getprop ro.product.model` |
| List user apps | `pm list packages -3` |
| Check the connection | `get-state` |
| Read the last 200 log lines | `logcat -d -t 200` |

Start typing to see suggestions or search the command reference by task. Replace placeholders in angle brackets with your own values before running a command.

The reference indicates whether an action belongs in **Console**, **Files** or external ADB. For example, run `connect` on your computer and use **Files** to transfer an APK. The web console accepts device commands only. It blocks commands that manage your local ADB server and provides no shell on the farm server or node.

## Collect evidence of an app failure

1. Open **Logcat** and choose the app package.
2. Filter for application errors or set the minimum log level.
3. Search for text. Enable regular expressions or case sensitivity if useful.
4. Pause updates to read the relevant lines.
5. Copy the visible lines or download a `.log` file.

The package filter survives app restarts. Clearing the log also clears the device's logcat buffer.

Use the screenshot button to download a PNG. To record a silent WebM, click the video button once to start recording and again to stop and save. The browser saves automatically at 10 minutes or 256 MiB. Stop and save before closing the page.

Use **Information** to verify the Android version, model and other device properties. **Environment** contains app actions, links, screen, network, location and device settings. Available actions depend on device capabilities. Expand or collapse a section by clicking its heading. This preserves the values you entered.

For network limits, choose a preset and click **Apply**. For location, choose a city or enter coordinates and click **Set**. Selecting a preset alone leaves the device unchanged.

If an operation fails, the notification stays open until dismissed. Expand **Details** to see the device's full response without losing your form entries.

## Inspect emulator performance

Open **Tools → Performance**. This tab requires console access (`sessions.console`).

- **Container load.** While the tab is visible, the farm samples Docker about every five seconds for CPU usage, throttling, memory and read/write rates. It subtracts inactive file cache when Docker reports it. CPU usage and I/O rates require two samples.
- **Android processes.** The list shows up to 20 top CPU consumers. Choose an interval of 2, 4, 6, 8, 10, 15 or 30 seconds. The browser remembers the value and defaults to 6 seconds. Each sample waits for the previous one. Click the CPU or memory heading to sort. A full CPU bar represents one core. A full memory bar represents the largest RSS in the list. **Pause** keeps the last sample on screen. Polling pauses during Perfetto recording.
- **Perfetto trace.** A ten-second capture includes thread switches and, on supported images, frame timings. Closing the page cancels recording or transfer. Download the file to keep it. It may contain process and package names.
- **Failure snapshot.** After a crash, inspect the exit code, reason and most recent load sample, if available. Container log lines require `logs.view`. After the slot is released, open the snapshot from your account's rental history.

## Connect ADB from your computer

When you run `adb connect`, the server verifies the public key chosen for this session. The agent then authenticates to Android with its service key. Your private key stays on your computer. You do not need to approve a dialog on the emulator. Other keys cannot access this session.

### Add a key once

Open **Profile and settings → ADB keys**. Either upload an existing `adbkey.pub` from your computer or generate a personal key in the farm.

- For an existing key, upload only the public file and keep `adbkey` on your computer.
- For a generated key, download both `adbkey` and `adbkey.pub` when you create it. The private key is shown only once.

Choose a default key for new sessions. You can change that choice at launch.

ADB normally stores keys in `~/.android/` on Linux and macOS and `%USERPROFILE%\.android\` on Windows. Keep any existing pair you still use with other devices. Store another key separately and set `ADB_VENDOR_KEYS` to the path to its `adbkey` file.

### Connect for each session

Open **ADB** in the session status bar. Click **Copy** beside `adb connect …`. On a computer with Android Platform Tools, run the command in a terminal.

The address below is an example. Use the actual command from your session.

```bash
adb connect farm.example.com:15555
adb -s farm.example.com:15555 shell getprop ro.build.version.release
adb -s farm.example.com:15555 install app-debug.apk
```

The address belongs to the server and the port to this session. The agent handles the internal connection to the device, so you do not need the node address.

If there is no open port yet, configure the connection under **ADB**. External access also requires the server's ADB ports to be published. Replacing a personal key revokes active ADB ports. Connect again after the change.

## Share a session with a colleague

As the owner, click **Share**, set the expiry time and number of recipients, then choose a permission level.

- **View only** gives the recipient screen and sound.
- **Control screen** also allows touches, keystrokes and text input.

Your colleague signs in with their own account. Console access, file transfer and control over the session lifecycle stay with the owner.

The first person to sign in claims a single-use link. For a group, set a limit of 2–10 people. Copy the link before closing the dialog because it cannot be displayed again. The same menu lets you revoke the whole link or one person's access. Revoking a person does not restore the place already claimed on that link.

## Finish your work

To get a clean device with the same profile, GPU mode and ADB key, click **Recreate** and confirm. This ends the current session, deletes its data and starts another session. Physical phones do not offer this action.

Download logs, screenshots and video, then click **End session**. On a compatible profile, choose **Save session** or **End and delete data**. Temporary sessions without saving support lose their data when they end. Read [how to verify a saved session](virtual-phones.md) and [how Quick Boot and snapshots work](boot-and-snapshots.md).

After the server accepts the request, the page returns to the list. The active session link and ADB access stop working. The slot stays occupied until the agent confirms shutdown and cleanup. If you saved the session, wait for **Stopped** on its card.

If the usual stop fails, contact an administrator. They can choose **Force release slot** from the additional actions menu. This can discard session data. An offline agent may delay release until the node can confirm cleanup.

Closing the browser tab leaves the session running. An administrator can configure an idle timeout or a maximum duration.

**Profile and settings → Rental history** records the device, node, time and outcome of each launch. To reopen Android with its data, use the saved session card. Your personal app library and keys also survive the end of a session.

## Update your profile

Open **Profile and settings** to edit your name, company, job title, theme, font and interface size. Changing your password, where available, ends your other signed-in sessions.

If LDAP, Active Directory or another identity provider supplies your details, update them there and sign back in.

### Resolve launch blockers

The **Launch blockers** panel explains issues with image compatibility, architecture, node availability, GPU support, slot resources and permissions. If a node's capabilities change after you select a GPU mode, the panel explains what needs to change. You can still work in the browser without a personal ADB key.

Administrators can open the affected profile or node settings in a new tab. Returning to the launch dialog refreshes the checks while preserving the selected mode. Other users can share the explanation with their administrator. If all suitable nodes are busy, join the queue with the selected GPU mode. A free node that lacks that GPU mode does not remove the queue option.

## Choose the interface language

Select **Russian** or **English** in the interface settings or on the sign-in page. The browser remembers this choice. You can switch during a session. Device output, profile names and user-entered text stay in their original language.

## Set a device proxy

For SOCKS5, password authentication or protection against direct access, enable [Proxy only](emulator-proxy.md) at launch.

Open **Environment → Network → Device HTTP proxy**. The current proxy or its disabled state appears separately from the editable fields. Enter a host and port and click **Set proxy**. Use **Disable proxy** to turn it off. This setting configures Android's system HTTP proxy without credentials. Individual apps may ignore it.
