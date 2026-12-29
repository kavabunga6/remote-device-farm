# Quick Boot and emulator snapshots

For your first test, leave both switches off. You decide whether to keep apps and settings **when you end a session**. Saving those changes works even with Quick Boot off.

## 1. Pick a boot mode

| Goal | What to choose | What to expect |
| --- | --- | --- |
| Start with a clean device | Create a new session with both options off | Android boots normally on a new disk |
| Keep apps and settings | Save the session, then select Cold boot | Android boots again from your saved disk |
| Speed up the next launch | Enable Quick Boot and save the session | The first boot starts from scratch. Shutdown saves state for the next launch |
| Repeat a particular step | Enable emulator snapshots, create a named snapshot and save the session | You can return to that point. Restoring it discards later changes |

**A cold boot of a saved session preserves its disk data.** For a clean comparison, create a separate session so the old one is still available.

## 2. Check the requirements

1. Choose a [profile that supports saving](virtual-phones.md#requirements-for-saving) and a node with snapshot support. New images need the `remote-device-farm.snapshots=avd-snapshots-v1` label. If only the agent has been upgraded, rebuild the image.
2. Under **Sessions → New session → Launch options**, expand **Boot and snapshots**. Enable **Quick Boot**, **Emulator snapshots** or both before you launch.
3. If an option is unavailable, check the selected node, permissions, privileged mode and any conflicting boot, reset, language or country arguments. Leave snapshot flags to the farm.
4. Use a separate cold boot to test `VP9_PLAYBACK=nvdec-gles`. See [hardware decoding requirements](nvenc.md#verify-vp9-on-nvidia).

## 3. Try Quick Boot

1. Launch a new session with Quick Boot enabled. Install a test app and change a setting that you can easily verify.
2. Select **End session → Save session**. Wait for **Stopped**. Writing state can make shutdown take longer.
3. Under **My sessions**, open **Boot mode**, choose **Quick Boot** and click **Launch**. Check the app, the setting you changed, device input and ADB.
4. If resuming fails, check the logs and confirm that the original node, disk and image version are available. If the disk is healthy and the session has stopped, try **Cold boot** on the same card. Keep the only copy of your data intact.

Compare repeat launches on the same node with the same profile. Record the time until you can interact with the screen separately from the time to stop. The first run may include an image download.

## 4. Save and restore a snapshot

1. Start a session with snapshots enabled. Prepare the state you want to revisit, such as a completed form before submission.
2. Open **Information → Emulator snapshots**. Give the snapshot a name such as `before_login` and save it. Use up to 32 ASCII letters, digits, hyphens or underscores, starting with a letter or digit. You can keep five named snapshots.
3. Check that the name appears. If the connection drops, refresh the list before trying again. Record the name, run the test, download your results and **save the session** when you finish.
4. On the stopped session card, choose **Boot mode → From a snapshot**. Enter the exact name, click **Launch** and confirm that you want to replace the current state. Verify that the form is back at the expected step.

A snapshot restores the device. An action the app completed on a remote server, such as submitting an order, will still have taken effect. Use dedicated test data for repeat runs.

## 5. Remove snapshots you no longer need

In a running session, open **Information → Emulator snapshots**. Click the bin next to the correct name, verify it in the confirmation and wait for the list to update. After saving and stopping, check [disk usage and the measurement time](virtual-phones.md#disk-usage). The total already includes snapshot storage.

Deleting all session data also deletes the snapshots. To protect against the loss of a node, keep a [separate disk backup](../deployment/android-disk.md).
