# Test your first Android app

To test your app, you’ll need a farm URL, permission to start sessions and an APK you can use for testing. If you don’t have a build yet, try the controls in Android settings and skip to the last step to release the device.

## 1. Start a session

1. Sign in and open **Sessions → New session**.
2. Select a profile in **Device**. Match the Android version, form factor and architecture to your app. If there are no profiles, ask an administrator to check [image readiness](build-android.md) and [permissions](roles.md).
3. For the first run, leave the profile defaults and automatic node selection in place. If screen size matters, open **Launch options → Screen** and check width, height and DPI. What you can change depends on your permissions and the profile.
4. To connect from your terminal, [add your public ADB key](sessions.md#add-a-key-once) and select it at launch. Skip this step if you will work entirely in the UI.
5. Click **Launch**. If all compatible slots are busy, join the queue. You can return to the session list while Android boots.

Wait for the device screen to appear. Open Android settings, scroll the list and return home. If the card says the device is running but the picture stays still, check control and frame delivery separately in [session diagnostics](session-diagnostics.md).

## 2. Install the APK

1. For a one-time test, drop the APK on the device screen. Direct upload accepts a single file up to 50 MiB. To reuse a build, open **Apps**, upload the APK to your personal library and click **Install**.
2. If the app has several parts, follow the [split APK and APKS guide](apk-sets.md). Check that the parts are compatible in version, signing identity, ABI and screen density.
3. Open the app and check its first screen. Try a reproducible scenario such as changing a setting, closing the app and checking that it remembers your choice when you reopen it.

If installation fails, compare the minimum API level, ABI, signing certificate and version of any copy already installed. Save any needed data before uninstalling an older version. The library stores a separate copy of the APK.

## 3. Document a bug

1. In [**Side by side** mode](sessions.md#workspace), open **Logcat** and filter for your app. Switch to **Desk** to move or resize panels.
2. Start a screen recording from the control panel. Reproduce the issue and stop the recording. Take a screenshot if you can see an error message. To return to the same device state later, create an [emulator snapshot](boot-and-snapshots.md).
3. Include the profile, app version, time of the failure and steps to reproduce it. Attach the relevant log lines and a recording or screenshot. For issues with an embedded web page, [inspect the WebView and network requests](device-debugging.md). Remove personal data, tokens and passwords from your report and attachments before sharing them.

## 4. Check ADB if you need it

Open **ADB** above the device screen and copy the current connection command. On a computer with Android Platform Tools, set `DEVICE` to the displayed host and port. The address below is an example.

```bash
DEVICE=farm.example.com:15555
adb connect "$DEVICE"
adb -s "$DEVICE" shell getprop sys.boot_completed
adb -s "$DEVICE" shell getprop ro.build.version.release
adb -s "$DEVICE" shell wm size
adb -s "$DEVICE" shell wm density
adb disconnect "$DEVICE"
```

The first `getprop` command should return `1`. If authentication fails, check the selected key and [ADB proxy settings](../deployment/server.md#connect-with-adb-connect). Copy a fresh address each time the device starts. Disconnecting your ADB client leaves the session running.

## 5. Finish the test

Download any files you want to keep, then click **End session**. To resume your test later, select **Save session** if the profile supports it. For a one-time test, choose **End and delete data**. Confirm deletion only when you no longer need the data on this device.

Wait for the slot to become available. A saved session stays under **My sessions** with the **Stopped** status. A deleted session disappears. If you only close the browser tab, the device stays occupied until the session ends or times out.

[Check saved data](virtual-phones.md) · [Automate the test](../ci/README.md) · [Troubleshoot a failure](../troubleshooting.md)
