# Controller observations

## Re-sharing a device in Home Assistant

The [automation scenario](../../docs/integration-testing.md#upgrade-and-home-assistant-checks)
uses Home Assistant Core 2026.12.2 with Matter Server 1.6.2. Run it against
`--ref v0.10.7` to reproduce the loss of a custom light entity ID after unsharing,
adding another device, restarting the bridge and sharing the original devices again.
Both the action and the state trigger that referenced the renamed light stopped
working. The default socket entity ID and the light's device ID happened to stay
the same, so the two automations using those targets continued to work.

Keeping the original Matter endpoint numbers restored both registry entries and
all four automations on 2026.12.2. An ordinary upgrade can keep existing assignments
but cannot recover numbers erased by an earlier release.

On Core 2026.9.2, the Matter integration kept removed endpoint numbers in its
discovery cache. When the same endpoints returned, the devices reappeared without
entities. Reloading the Matter integration restored the original entities and
actions in an isolated check. The 2026.12.2 test requires automatic rediscovery
without a reload. The broader mapping checks still use 2026.9.2.

## Home Assistant bulk discovery with Matter Server 1.4.0

This observation predates the [event ordering fix and the isolated 1.6.2 checks](../../docs/integration-testing.md#upgrade-and-home-assistant-checks).
The current Home Assistant scenario adds two devices after pairing. Repeating the
50-device case on a newer server would require a separate run.

Observed with Home Assistant 2026.9.2 and Matter Server 1.4.0, using the Matter.js server.
Adding bridged endpoints while already paired can cause `endpoint_added_callback` to raise
`KeyError`; a reconnect may recover discovery and leave an unavailable duplicate entity.

An isolated repeat on 15 December 2026 commissioned a bridge with four synthetic devices.
The Home Assistant Matter integration received light saturation at 25%, 75% and 50% with
hue held at 180°, sent a light-off command back to the driver, and received temperature,
water and smoke updates. Adding 50 combined water and temperature devices reproduced
the callback error. All 100 new sensor entities eventually became available and another
water alarm update arrived. Eventual recovery alone does not establish error-free discovery.
This check exercised the integration through Matter Server, without the frontend or physical devices.

The inspected paths explain a possible event ordering:

1. Matter Server's `WebSocketControllerHandler.ts` schedules `node_updated` through
   `sendNodeDetailsEvent`, which batches node snapshots for `setImmediate`.
2. Its `nodeEndpointAdded` listener sends `endpoint_added` immediately.
3. The Python Matter client forwards that event without constructing a new endpoint.
4. Home Assistant's `components/matter/adapter.py` indexes `node.endpoints[endpoint_id]` directly.
   If the snapshot has not arrived yet, that entry is missing and the callback fails.

This source trace is consistent with the observed exception. It is not a packet-level proof of every
failed interview or the duplicate entity's exact origin. The documented WebSocket protocol carries
a full snapshot in `node_updated`; `endpoint_added` contains only the node and endpoint IDs.
See the [Matter Server protocol](https://github.com/matter-js/matterjs-server/blob/main/docs/websockets_api.md).
An [upstream Home Assistant issue](https://github.com/home-assistant/core/issues/180171) reports the
same exception across other bridged devices. Its existence does not prove every report has one cause.

The [direct Matter test](../mapping-discovery.test.mjs) adds 25 sockets and 25 mixed water
and temperature sensors while paired. It checks endpoint structure and reachability,
then verifies power and water values and reports. It does not
claim to fix ordering in the server/client WebSocket connection. No controller code, installed
services, pairings or entity registry entries were changed as part of this investigation.

To verify a controller-side fix, capture a new bulk-add session and require each endpoint-added
notification to have a corresponding cached endpoint, with no callback errors or duplicate entities.
Preserve private captures outside this public repository. Reloading the Matter integration can
refresh discovery; an orphaned unavailable entity should only be removed after checking that the
correct entity works and that no automation references the orphan.

## Numeric air quality

CO₂ and particulate measurements are numeric source readings. They do not supply an overall
qualitative air-quality rating. The required Air Quality cluster remains Unknown; no new thresholds
are inferred. A controller may show both the working measurements and an unknown generic entity.
Selection details now explain the distinction. Entity presentation remains controller-specific.

## Matter.js test-controller structure race

A parallel Node 22 run of the 50-device addition test also exposed a Matter.js 0.17.9 client error:
`Cannot initialize ... because it is already active`, in `ClientStructure.#install`. Both
`ClientNodeInteraction.read` and its subscription callback feed `ClientStructure.mutate`, which
updates shared pending endpoint ownership. The read overlapped ongoing discovery reports.

The harness uses the public `ClientInteraction` protocol API for numeric reads and subscriptions
on the commissioned peer. Both cross Matter transport without installing concurrent endpoint
cache updates. Shutdown keeps the controller socket open until the bridge has finished any
final reports. The SDK cache race may still affect controllers that maintain their own tree.
