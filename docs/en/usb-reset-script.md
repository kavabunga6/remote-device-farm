# Reset and reprovision physical devices

> **Use a dedicated test phone.** As soon as you enable USB, the agent may start erasing an allowlisted device before anyone leases it. Back up anything you need and disconnect personal phones before configuring the agent.

Before giving a phone to someone else, erase all users' data and prepare the phone for use again. Removing only apps and files through ADB can leave account details, keys, settings and browser data behind.

## Configure the reset command

First prepare a full recovery procedure for the specific model and firmware. Suitable approaches include restoring an approved reference image or using Android Enterprise or MDM to manage a full reset and reprovisioning. Mount verified scripts and firmware read-only. Neither the agent nor users should be able to modify them.

Set the test phone's serial and the absolute path of the prepared script in the agent configuration.

```dotenv
AGENT_USB_ENABLED=1
AGENT_USB_ALLOWLIST=YOUR_DEVICE_SERIAL
AGENT_USB_WIPE=command
AGENT_USB_WIPE_CMD=/opt/device-tools/reprovision-android
```

Replace `YOUR_DEVICE_SERIAL` and the command path with your values. The agent calls `script <serial>` directly. Supply only the path and leave command arguments out of the variable. The provider requires an explicit allowlist, `command` mode and the script path.

The built-in `/opt/rdf/reset-android.sh` performs partial recovery for manual maintenance. The agent rejects it for cleanup between leases.

## Script requirements

1. Erase every user's private data, application data, accounts and shared storage. Restore trusted firmware and configuration according to your organization's policy.
2. Complete device setup and restore the agent's ADB access. A reboot alone is insufficient.
3. Make the operation safe to repeat after an interruption. Return a nonzero exit code if there is any uncertainty. The command has a 20-minute timeout.
4. Return `0` only when the device is ready for independent verification by the agent.

The agent checks for a new `boot_id`, completed setup and the absence of markers, user apps and unexpected files. These checks detect some failures but cannot prove complete erasure. The verified model-specific recovery procedure must provide that assurance. A failure leaves the phone quarantined.

## Verify on physical hardware

On a dedicated test phone, create sample data in apps, the browser, accounts, shared storage and settings. End the session and verify that the next user cannot access those data. Then test a USB disconnect, agent restart and script failure separately. After each failure the phone must remain unavailable until all required checks pass.

Account for manufacturer restrictions, bootloader protection, Factory Reset Protection (FRP) and MDM capabilities. Automated tests use a device model to cover markers, quarantine and simultaneous lease requests. Full reset and reassignment of a real phone between users remain unverified.
