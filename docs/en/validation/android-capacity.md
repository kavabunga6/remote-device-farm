# Measure Android node capacity

`scripts/check-android-capacity.py` tests one concurrency level on one node. It alternates temporary phones across two Android API levels. The script uses the farm's regular queue and sends ADB commands through REST. This measures boot and basic device availability. To estimate capacity for your users, repeat the experiment with the target APK, graphics workload, video and real `adb connect` clients.

## Prepare the test

1. Reserve an idle test node and a separate account with an empty queue. Pause other work. The initial occupancy check does not lock the node exclusively.
2. Verify that the account and node can use both phone profiles and that both images have passed verification. Check slot limits, per-user quotas, lease duration and idle timeout. Agree with the operator on CPU, memory and disk reserves, acceptable p95, error budget, duration and when to stop. See [scaling settings](../guides/node-scaling.md).
3. Store the test user's personal token in a private file. The account needs session and ADB access. For an internal certificate, pass the trusted CA file. Available telemetry depends on the account's permissions. The test can run without elevated privileges.

Start with two devices. The script uses Python 3.10 or later and the standard library. Replace the sample address, node and profile IDs with the values from your test environment.

```sh
python3 scripts/check-android-capacity.py \
  --url https://farm.test:8443 --ca-file /run/secrets/pilot-ca.pem \
  --token-file /run/secrets/pilot-token --host android-lab-01 \
  --profiles phone-api34 phone-api36 --count 2 --parallel 2 \
  --hold 120 --timeout 600 --isolated-test-node > capacity-02.json
```

- `--count` sets the total number of concurrent devices from 2 to 128. Profiles alternate. The script leaves node limits unchanged.
- `--parallel` limits concurrent launch, verification and cleanup operations to 1–3. Each batch waits for the previous one to become ready. Earlier devices keep running. The test account's queue must be empty before the next batch starts.
- `--timeout` allows 30–1800 seconds for each wait for `running` or `off`. HTTP requests have separate deadlines. Set `--hold` to 10–3600 seconds to determine how long all devices must stay up together. The script rechecks the group over ADB roughly every ten seconds, allowing for request processing time.

Exit code zero means the procedure ran and cleanup was confirmed. Compare performance with the agreed thresholds separately.

If a check fails or you press Ctrl+C, the script waits for operations in progress and tries to release only its own leases. Before the next stage, inspect any `cleanupPending` entries and confirm the node is free. After a lost creation response or an interrupted process, look for the unique `rdf-check-…` names from stderr in the test account and compare them with the journal. Never bulk-delete sessions on the node.

## Read the results

- `totals` and `profiles` contain attempt counts, startup failures, ADB readiness checks and ADB failures. The first check reads `sys.boot_completed` and the SDK level. Later checks read `sys.boot_completed`. The first failure stops the load increase.
- `runningSeconds` measures the time from the launch request until the client observes `running` through the API, including time queued. `bootReadySeconds` uses the same starting point and ends at the first successful ADB response with `sys.boot_completed=1`. The client polls status every two seconds. `cleanupSeconds` includes identity checks, stopping, waiting for `off` and deleting the test device.
- For each duration, sort the successful measurements. Use positions ⌈0.50 × n⌉ and ⌈0.95 × n⌉, counting from one, for p50 and p95. No measurements produce `null`. Always report the attempts and failures alongside the percentiles. With a small sample, p95 is close to the maximum.
- `hostSamples` covers the initial node state, each batch, full load and the final state after cleanup. Depending on availability, it reports slots, CPU, memory and free disk space. A `null` value means no measurement was available. Agent reports update server metrics periodically. Use host monitoring to capture brief spikes.

## Choose a working limit

Test separate levels of 2, 4, 8 and more devices up to the agreed ceiling. Use one-slot increments near the limit. Before testing 31, 32 and 33, confirm that resources and agreed limits allow it. Stop increasing load at the first significant degradation. Separate cold pulls from cached runs. Repeat each level at least three times with the same profiles and duration. Include a sustained run at the proposed limit.

The measured capacity is the highest tested concurrency at which **every** repetition met the timing, ADB, resource reserve and cleanup criteria. Report the worst p95 among repetitions, the attempt count and the failure rate. Never average percentiles. If the next level has not been tested, report the verified level as a lower bound.

To test the measurement logic locally with a simulated API, run `python3 -B -m unittest discover -s scripts/test -p test_android_capacity.py`. This check requires no farm access.
