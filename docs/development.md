# Developing Matter Bridge

## Choose a runtime

Homey OS 12.9.0 introduced the [Node.js 22 app runtime](https://apps.developer.homey.app/upgrade-guides/node-22).
Use Node.js 22.20 on that release line to reproduce the app tests. The pinned Matter.js
version requires at least 22.13 on Node 22. The pinned `homey-api` declares Node 24 or
newer. Running it on Node 22 is a tested compatibility exception. Expect an engine
warning during `npm ci`. Recheck compatibility when updating either dependency.

Use a supported Node version for the Homey CLI. For example, [Homey CLI 4.4.4](https://github.com/athombv/node-homey/blob/v4.4.4/package.json#L27-L29)
declares Node 24 or newer. The [SHS workflow](integration-testing.md#requirements-and-first-run)
also exercises that CLI under Node 22.20.

## Run locally

For isolated tests, start with `npm ci` and `npm test`. The bridge and disposable controllers
communicate over UDP and mDNS. The settings tests use simulated Homey responses. A local
HTTP and Socket.IO fixture exercises device discovery, subscriptions and reconnection.

For interactive development on macOS or Linux, configure `HOMEY_ADDRESS` and `HOMEY_TOKEN`
as shown in [the environment example](../.envrc.sample), then run `npm run standalone`.
This starts a separate bridge connected to the specified Homey. Commands can operate real devices.
Use a test installation and keep the token private.

- **D** selects devices. Set `HOMEY_DEVICE_IDS` to a comma-separated list to preselect them on each start.
- **R** restarts the server after code changes. Reapply interactive selections after restarting.
- **Q** exits.

Standalone mode keeps pairing data in `.matter/`. Scan the code in the interactive terminal
to pair the first controller. Removing the last controller displays a fresh code. Pairing
codes are omitted from redirected output.

## Run on a test Homey

Check the selected target first. Use `homey app run --remote` to run with Homey's own
storage, IP address and mDNS advertisements. For a persistent developer installation,
use `homey app install`. Keep the normal build step so the CLI applies `.homeyignore`
and packages production dependencies. Avoid `--clean` when preserving existing settings.

## Check storage and device behavior

Homey runs one app instance. After an interrupted shutdown, the container can reuse a
process ID and prevent Matter.js from reclaiming a stale storage lock. On Homey the
bridge removes `matter.lock` and `matter.pid` at startup. Standalone mode leaves lock
handling to Matter.js. See the [storage lock regression](../tests/storage-lock.test.mjs)
and [historical storage fixtures](../tests/fixtures/README.md).

For a light group with missing initial readings, the bridge checks its members without
sending commands. It reports on if any bulb is on and uses a shared brightness or color
value when all members agree on that value. Subsequent updates follow Homey's group
readings, which may retain the last value while members differ.

See the [mapping guide](../tests/mappings/README.md) for controller assertions, known
conformance exceptions and migration coverage. Consult the [Matter specifications](https://csa-iot.org/developer-resource/specifications-download-request/)
when changing a cluster or device type.
