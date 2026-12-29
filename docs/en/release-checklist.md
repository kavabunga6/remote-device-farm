# Verify an installation

[Verification coverage](verification.md) · [Wiki home](README.md)

Before rolling out a release, try it on an isolated test system with a copy of the configuration. Run the tests for each component you changed, then check the actual images, devices and access rules that users will rely on.

## Server and data

1. Build the server, agent and frontend. Run their tests, apply migrations to a copy of the database and check the server log for failures.
2. Set `SECRETS_KEY` before the first start and store it separately from the backup. For an existing installation, [move the key out of the database](deployment/server.md#move-an-existing-key-out-of-the-database).
3. Restore PostgreSQL, `app_store` and `registry_data` from a consistent backup. Sign in, review saved settings, download a test APK and check that pinned image digests still resolve.
4. Set unique values for `LOCAL_ADMIN_PASSWORD` and `AGENT_TOKEN`. Configure HTTPS and `COOKIE_SECURE=true`.
5. Run `nginx -t`. Check that the registry rejects unauthenticated access to `/v2/` and refuses pushes and deletions with pull-only credentials.

## Images and nodes

1. Check that the node can use `/dev/kvm`, Docker and the GPU required by the profile. A slot needs enough resources for the container limits and the Android guest.
2. Match each enabled profile to a compatible node. Pin the image by digest.
3. Complete an SDK build, including the Android checks and publication. Use another node to pull and start that exact digest.
4. Check boot, display, input, resource limits, SELinux and cleanup for every supported SDK package. Test TV, Automotive and Wear separately from phone images.
5. In an isolated network, connect a client with a trusted ADB key. A second client with an independent key must remain `unauthorized`. Keep the device port off the host network.
6. On the appropriate hardware, test NVIDIA and DRI separately. Use `dumpsys SurfaceFlinger` to identify the renderer Android actually selected.
7. Cancel a build, restart the agent and simulate a registry failure in separate runs. Each run should leave an understandable job status and release any temporary resources.
8. Preload the images on the nodes that will use them. Check that an administrator can see any download failures.
9. Review retention policies and take a registry backup. Confirm that cleanup removes only unused images managed by the farm. Schedule garbage collection for a window without pushes.

### Live verification commands

Set up two Docker contexts backed by independent daemons and image stores. Both need free space, registry credentials and a working TLS configuration. From a workstation that can reach both contexts, run the registry check with your own context names and repository.

```bash
python3 deploy/emulator/verify-registry.py \
  --builder-context builder --pull-context node-2 \
  --package 'system-images;android-34;google_apis;x86_64' \
  --repository farm.example.com:8443/rdf-emulator \
  --report artifacts/registry-api34.json
```

The script builds and pushes an image, downloads it by digest through the other daemon and compares the image IDs. After it succeeds, use the `image` value from the report in the next commands.

Run each applicable test on a Linux node with KVM and the hardware named in the command. These tests boot Android and check the `emulator-v1` contract.

```bash
# Replace the example with the image value from the successful registry report.
IMAGE='farm.example.com:8443/rdf-emulator:verify-TAG@sha256:DIGEST'
python3 deploy/emulator/verify-runtime.py --image "$IMAGE" --device phone --gpu off --report artifacts/phone-off.json
python3 deploy/emulator/verify-runtime.py --image "$IMAGE" --device tablet --gpu off --report artifacts/tablet-off.json
python3 deploy/emulator/verify-runtime.py --image "$IMAGE" --device phone --gpu nvidia --report artifacts/phone-nvidia.json
python3 deploy/emulator/verify-runtime.py --image "$IMAGE" --device phone --gpu dri --dri-device /dev/dri/renderD128 --report artifacts/phone-dri.json
```

For TV, Automotive and Wear, use the appropriate SDK package and digest and set `--device` to `tv`, `automotive` or `wear`. Pass `--nginx-container <web-container-name>` to include `nginx -t`. Some NVIDIA installations also need `--nvidia-xorg-dir` pointing to the host driver modules.

Keep the reports in a private location. Check for `passed: true` and review the results for Android boot and both ADB clients. Enable the profile only after all security checks pass.

## Permissions and cleanup

- Sign in as a regular user, an administrator and a user with a restricted role. Check that ordinary users cannot see node hardware details, profile secrets or another owner's session.
- Try both viewing and controlling a shared session. Confirm that sharing grants no ADB access. Revoke a link and let another one expire, checking what happens to connections already open.
- Set up [network isolation](../../deploy/firewall/README.md) and check access to controlled test destinations from an isolated environment.
- On every dedicated USB test device, verify a [full reset](usb-reset-script.md). Check that the previous account's data is gone. If a reset fails or is interrupted, the device must stay unavailable.

## Walk through a session

1. Sign in as an administrator and then as a user. On a desktop, try both interface languages and both themes.
2. Import a profile with a verified image and start a session.
3. Check the display, keyboard, touch input, audio, ADB with the selected key, APK installation and environment controls.
4. Recreate the test session. Android should start with clean data and the same profile settings.
5. Release the slot and start a new session on that node.
6. Fill the test slots and check the queue, user limits, lease extensions and expiration.
7. Restart the server and agent. Check that they agree on the active sessions and release any abandoned resources.

## Update and recover

Record the current release and the digests of the service images. Back up the database and volumes together before following the [upgrade procedure](deployment/maintenance.md). If a migration cannot be reversed, restore the matching database backup as part of the rollback.
