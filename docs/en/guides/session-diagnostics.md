# Diagnose startup and shutdown

As an administrator, open **Journal → Rentals**, choose the session and open its session log. In the service logs, search by the full session ID or its first eight characters. The text view updates every five seconds. Closing the window leaves logging active.

## Follow the lifecycle

PostgreSQL retains events in `service_logs` even after the session is gone. Start at the reservation and follow the launch options, resource, KVM and GPU checks, image preparation and container creation. Look for the ADB responses and `sys.boot_completed=1`. For shutdown issues, follow the stop request through container, volume and network cleanup to slot release. Agent disconnects, reconnects and errors are recorded too.

While the emulator boots, the agent captures container stdout and stderr every 30 seconds and again before removal. Each capture covers the last 2,000 lines with their original timestamps. Duplicate startup lines are excluded. The farm stores up to 4,000 output lines per launch request and records stages and errors separately.

Check the container state, exit code and `OOMKilled` flag. A separate warning appears if Docker cannot provide diagnostics. The log removes passwords, tokens, keys and arbitrary environment values while keeping standard paths, display settings, CPU and memory readable. Container warnings and errors keep their severity even on stdout. A warning from one component alone does not establish that Android failed to boot.

Use this log for container operations. Android **Logcat** is a separate session tab. Upgrading cannot recover missing output from earlier failures.

Open [Performance](sessions.md#inspect-emulator-performance) or your rental history for a crash or launch failure summary. The snapshot includes a load sample if one was requested before the failure.

## Device HTTP proxy

Open **Environment → Network → Device HTTP proxy**. Enter an IPv4 address or host name and a port from 1 to 65535. The farm writes and verifies Android's global `http_proxy` value. Disabling it writes `:0` and verifies the result. The setting affects apps that honor the system HTTP proxy. Authentication and SOCKS are unsupported.
