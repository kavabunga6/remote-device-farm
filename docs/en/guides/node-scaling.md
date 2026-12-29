# Scale Android nodes and ADB access

A slot allows a device to start. An allocated port gives it an `adb connect` address. A tunnel is used only while a client connects. Size these three limits separately. The protocol can represent 128 slots, but only a load test can tell you how many devices a host can actually run.

Before raising the slot count, check the free Docker subnets in `default-address-pools`. Each lease needs two separate networks, one for management and one for outbound traffic. Allow at least 2 × N free subnets for N concurrent devices plus a reserve. Check for overlaps with infrastructure routes.

## Settings

| Location | Setting | Range | Default |
| --- | --- | --- | --- |
| Nodes → node settings | Manual capacity | 0–128 slots | 1 for a new node |
| Agent, `.env.agent` | `AGENT_DYNAMIC_SLOT_LIMIT` | 1–128 | 32 |
| Server, `.env` | `ADB_PORT_COUNT` | 1–512 | The broker stays off until ports are configured |
| Server and agent | `ADB_TUNNELS_PER_HOST` | 1–256 | 32 |
| Server | `ADB_TUNNELS_TOTAL` | 1–512 | 64 |
| Server | `ADB_CONNECTIONS_PER_IP` | 1–128 | 8 |

In dynamic mode, the agent reports a ceiling when it connects. The server reserves 20% of available CPU cores and memory, rounding the reserve up. It divides each remaining resource by the amount needed for one slot, rounds down and takes the smallest of those two results and the ceiling. With no metrics, capacity is zero.

In manual mode the administrator sets the slot count and plans memory headroom. The server still checks the total Android CPU budget with the CPU reserve applied. `AGENT_SLOTS` applies until the agent receives server policy. Change the slot count of a connected node in the panel. Lowering a limit stops new launches when the new capacity is full. Existing leases release their slots as they finish.

The node uses the lower of the server and agent tunnel limits. For older agents that do not report expanded limits, the server assumes up to 32 tunnels and 32 managed slots. The limits per session (8), node and server apply to TCP and WebSocket together.

The TCP broker also caps open connections, including clients still authenticating, at the larger of 128 and `ADB_TUNNELS_TOTAL`. If CI runners share a NAT address, count their connections together and keep the per-address allowance as low as the workload permits.

## Example for a dedicated test host

Measure a single node's sustainable load first. Check free ports, file descriptors, available memory and disk space for device data. This example uses 64 ports on a trusted network with one CI client. Replace the documentation address with your own and restrict network access to authorized clients.

On the server, update `.env`.

```dotenv
ADB_PUBLIC_HOST=192.0.2.10
ADB_PORT_START=15555
ADB_PORT_COUNT=64
ADB_TUNNELS_PER_HOST=64
ADB_TUNNELS_TOTAL=128
ADB_CONNECTIONS_PER_IP=64
```

[Publish the same TCP range in Compose](../deployment/server.md). In this example the range is 15555–15618 inclusive. The first port must be at least 1024 and the last no higher than 65535. Check for conflicts with existing services. If any port cannot be opened, the broker closes listeners already opened. The usual key and session permission checks still apply.

On the agent, update `.env.agent`.

```dotenv
AGENT_DYNAMIC_SLOT_LIMIT=64
ADB_TUNNELS_PER_HOST=64
```

## Upgrade and rollback

1. Back up the database, server configuration, Compose files and node settings. Pause new leases and wait for active ones to finish before changing port ranges or restarting the agent.
2. Upgrade the server. Migration 068 expands the `hosts.manual_slots` constraint while preserving its values and existing slot reservations. Upgrade the agent and verify that it receives the new policy. Downgrading the agent will lower the negotiated ceiling.
3. Increase load in stages. Verify a successful launch, access with the permitted key, rejection with a different key, release and port reuse. Where the measured capacity allows, test 31, 32, 33 and higher concurrency levels. Track startup time, connection errors, CPU, memory, disk and open connections. A full pool returns `adb_ports_full` and leaves occupied ports with their owners.
4. After moving the range, request the address again. The server does not return old registrations outside the new range. Read the address again on every launch.
5. To roll back, first reduce all stored manual values to 32 or fewer, including nodes currently in dynamic mode. Restore the earlier agent and broker settings. Run `SELECT id FROM hosts WHERE manual_slots > 32`. Once the result is empty and no affected leases remain, restore the previous service versions. The expanded database constraint accepts the older values. Keep the migration history intact.
