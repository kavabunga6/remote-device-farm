# Physical device security

Leasing physical devices requires a trusted full reset and reprovisioning process. Partial cleanup over ADB cannot establish that all private data has been removed.

## Conditions for granting a lease

- Enable USB only with an explicit device allowlist and an `AGENT_USB_WIPE_CMD` procedure.
- Verify that procedure on every supported model and firmware version. Prevent renters from modifying the script or firmware source.
- Run at most one cleanup per device at a time. Wait for every check to finish before assigning the phone again.
- If cleanup fails or stops midway, keep the device unavailable. Restarting the agent alone cannot establish that a phone is clean.
- Release session connections and associations at shutdown. Complete cleanup before the next lease.
- Restrict control and ADB to the device assigned to the session. Reserve image selection policies and host administration for administrators.

Read the [reset script requirements](usb-reset-script.md) and [agent setup guide](deployment/agent.md).

## What the tests cover

Automated tests use a device model to check allowlist enforcement, the mandatory reset procedure, reservation during cleanup, failure handling, agent state recovery and restrictions on ADB commands.

Test markers can reveal incomplete cleanup. Their removal cannot prove full data erasure or firmware integrity. Passing unit tests alone cannot establish that a real phone is safe to reassign.

A full reset followed by reassignment to another account **has not been verified on real hardware**. Keep USB leasing disabled until each supported model passes that test. See the [verification status](verification.md#not-tested) and [full reset procedure](usb-reset-script.md).

## Trust boundaries

The agent host, Docker and the recovery procedure are trusted components. Administrators with access to them can also access connected devices. Use a dedicated, access-controlled host without personal phones.

Control physical access, cameras and microphones separately at the installation site. Two phones with the same serial number cannot share a node.
