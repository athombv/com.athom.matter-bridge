# Testing the installed app against Homey SHS

This suite packages and installs the app in a disposable Homey Self-Hosted Server (SHS), installs a dedicated fixture app and pairs its SDK devices through Homey's pairing API, and commissions a Matter.js controller over UDP/mDNS. The additional `roundtrip` scenario commissions SHS's own Matter controller and imports the shared devices back into the same Homey. It exercises the Homey SDK, homey-api subscriptions, app HTTP routes, persisted Matter endpoints, and the protocol in both directions. No bridge internals or mocked capability subscriptions are used.

## Requirements and first run

Use Linux with a local Docker Engine. The runner needs privileged containers, local bind mounts
and IPv6 Docker networking. Docker Desktop and remote daemons have not been verified.

The [CI workflow](../.github/workflows/integration.yml) runs the following commands on Node.js 22.20.
This is a tested exception to [Homey CLI 4.4.4's declared Node.js 24 minimum](https://github.com/athombv/node-homey/blob/v4.4.4/package.json#L27-L29).
For a supported CLI installation, install it under Node.js 24 and make that executable available
to the runner. See [runtime details](development.md#choose-a-runtime).

```sh
npm ci
npm install --global homey@4.4.4
npm run test:integration
```

No Athom account, Homey CLI login, physical Homey, real devices, activation backup, private repository, or repository secrets are needed. Every test run and lab startup pulls the public `ghcr.io/athombv/homey-shs:latest` image, including when it is already cached. A failed pull stops the run. Each run builds the current working tree, including local source edits and untracked source files not excluded by Git, in a temporary staging directory. The production checkout and its dependencies are not modified by packaging.

The default smoke scenario checks:

- SDK light and socket fixtures shared through the installed bridge app.
- Homey on/off and dim updates arriving as Matter reads and subscription reports.
- A Matter command updating the actual Homey device state.
- Unsharing removing a Matter endpoint while the other device keeps working.

The runner uses a fresh generated seed, isolated network, and Docker volume for every test run. It saves both stdout and stderr and removes its controller, SHS container, network, and volume after success, assertion failure, setup failure, or an ordinary interrupt. Unique resource names permit tests in separate worktrees or concurrent runs. A persistent manual lab is independent of these test runs.

## Combined compatibility report

`npm run verify` adds the private Homey OS comparison to the public mapping contracts and the
two native SHS scenarios, `mappings` and `roundtrip`. The two disposable SHS instances run in
parallel. The other Docker scenarios run separately in CI. Use the requirements above and install
the dependencies of the [pinned backend revision](../tests/mappings/README.md#commands) in its own checkout.

```sh
npm run verify -- --backend-path ../node-homey-os --backend-node /path/to/node24
```

When running the app tests on Node 22, pass a Node 24 executable via `--backend-node` as above
or set `HOMEY_BACKEND_NODE`. Without either option the adapter uses the current Node executable.
The backend defaults to `../node-homey-os`. To compare a different revision or tracked local edits,
append `--allow-backend-revision-mismatch`. The report marks these comparisons as exploratory.

Open the printed `output/verification/run-*/compatibility.md` path. Each run has fresh logs,
the detailed protocol report, backend JSON with allowances, SHS image information, and per-device
report and command counts. A missing variant, incomplete capability list, skipped test or failed
stage makes the command exit nonzero. After a failure, use the linked log and rerun the individual
stage to investigate. The [physical checklist](../tests/mappings/PHYSICAL-CHECKS.md) covers
external controllers and real devices separately.

## Keep a backend running for manual testing

```sh
npm run shs -- up
npm run shs -- devices
npm run shs -- set 'Lab light' onoff true
npm run shs -- set 'Lab light' dim 0.25
npm run shs -- set 'Lab socket' onoff true
# Simulate an incoming measurement or alarm through the device SDK.
npm run shs -- report 'Lab measure-temperature' measure_temperature 23.5
npm run shs -- report 'Lab alarm-motion' alarm_motion true
# Control availability and command failures.
npm run shs -- availability 'Lab thermostat' false
npm run shs -- availability 'Lab thermostat' true
npm run shs -- reject 'Lab light' onoff true
npm run shs -- commands 'Lab light'
npm run shs -- reject 'Lab light' onoff false
npm run shs -- logs
npm run shs -- down
```

`up` installs the fixture app, pairs the complete 28-profile catalogue, installs the current bridge app, and shares the fixtures. Device names are `Lab <profile>`, for example `Lab light`, `Lab thermostat`, and `Lab alarm-motion`. It prints a dynamically allocated loopback HTTP address. The synthetic local login is `bridge-test` / `bridge-test`; these are public test-only credentials. CLI commands reuse an ephemeral session in ignored `output/integration/<run>/session.json` to avoid repeated-login rate limits. The session file is excluded from CI artifact uploads. A web app supporting local SHS login can use that address. The runner does not include or require the private Homey web app.

`set` sends a user/controller command through Homey to the fixture driver. `report` emits a simulated device update through SDK `setCapabilityValue`, including read-only sensors. `availability` changes SDK availability, `reject` controls rejection for a command capability, and `commands` shows the last 100 driver command attempts with their acceptance status. Controls accept a device name or ID and JSON values. They talk only to this runner's disposable backend. `logs` follows complete timestamped SHS/app stdout and stderr. `down` saves the logs and removes the lab and its data. A second `up` refuses to overwrite a running lab; use `down` then `up` to install new source changes.

The HTTP port is loopback-only. SHS remains on an internal Docker network with no outbound route; a fixed-destination proxy exposes only its HTTP service. The Matter controller used by tests shares the SHS network namespace. This lab is intended for local software testing; it does not advertise a bridge to physical controllers on the household LAN.

## Verify a branch or regression

The test harness remains from this checkout while `--ref` selects which version of the app to package. This lets a new regression test demonstrate a failure before a fix and success after it, without cherry-picking the harness into both branches.

```sh
# Run the smoke scenario against a Git ref.
npm run test:integration -- --ref origin/master

# The re-sharing regression fails on this pre-fix framework baseline.
npm run test:integration -- --scenario reshare --ref 3f488d8

# Use the current commit for the passing comparison. Omit --ref to include local changes.
npm run test:integration -- --scenario reshare --ref HEAD

# A persistent lab can also install a specific ref.
npm run shs -- up --ref HEAD
```

The original fix in #40 predates the initial-state checks added for #33. Running today's
scenario against #40 alone can fail on the first on/off read after re-sharing.

`reshare` repeats removal/recreation three times, writes state while unshared, exercises repeated enable/disable calls, and verifies live updates, dimming, unchanged control-device identity, push reports on the original subscription, and commands back to SHS. It runs as a normal CI job alongside the other integration scenarios. Run it locally with `--scenario reshare`; the default local command still selects the smoke scenario. A regression failure exits nonzero.

The re-sharing regression also asserts the first on/off and dim reads after recreation, before sending further source updates. This guards against stale persisted Matter values overriding the current Homey state (#33). Sharing explicitly fetches a fresh Homey device snapshot because capability subscriptions were detached while unshared.

## Upgrade and Home Assistant checks

```sh
npm run test:integration -- --scenario upgrade
npm run test:integration -- --scenario home-assistant
npm run test:integration -- --scenario home-assistant-reshare
```

The upgrade test builds [the 0.9.2 release source](https://github.com/athombv/com.athom.matter-bridge/commit/23c30d576d70c06e6e0b1046565eb673b4d38cf6) and the candidate separately. The baseline commit must be in your local Git history. CI fetches full history for this job. The test pairs a controller with the baseline and shares a light, socket and thermostat. It installs the candidate over the existing app using the SHS developer installation API with settings retained. It checks the original fabric, bridge and device serials, endpoint numbers, selected devices, values, subscription updates and commands. This covers migration of stored app data. App Store delivery and signing are outside this test.

A second test starts with a fresh, unpaired 0.9.2 installation. It upgrades with settings retained and checks that the QR and manual codes agree on a new passcode before the first pairing.

The `home-assistant` scenario packages every mapping in the [manifest](../tests/mappings/manifest.mjs) as a driver-backed fixture. It runs stock Home Assistant Core 2026.9.2 with Matter Server 1.6.2 inside the temporary SHS network. Docker provides Python and the Home Assistant dependencies. The runner installs the separate Matter Server lockfile in the run directory. No household installation, credentials or LAN pairing are needed.

The scenario also adds a light group and virtual socket after commissioning.
Driver-specific cases outside the manifest, such as Tuya Local's `ac_mode` adapter, have
[separate Matter.js tests](../tests/mapping-air-conditioner.test.mjs).

Matter Server 1.4.0 could send `endpoint_added` before `node_updated`, causing Home Assistant to disconnect while looking up the new endpoint. The test server includes the [event ordering fix](https://github.com/matter-js/matterjs-server/blob/main/CHANGELOG.md#150-2026-10-20).

The test matches all devices by serial and endpoints by label. It checks initial and updated Matter attributes, selected HA entity states, exact driver write counts for commands and attribute writes, and native HA service calls. Source updates must never send a command back to a driver. The only discovery exception is an absent lock entity when the initial state is unknown (`lock-null`). HA may create it later. If the entity exists at discovery it must report unknown. The Matter values and both lock operations remain mandatory.

## Reports and troubleshooting

Each run prints its directory under ignored `output/integration/`. It contains:

- `result.json`: outcome, source commit/ref, dirty-worktree flag, requested image reference, resolved image ID/repository digests and timestamps.
- Node scenarios save JUnit and TAP results in `results.xml` and `tests.log`.
- Home Assistant saves probe output in `tests.log` and successful check counts, services and discovery exceptions in `home-assistant.json`.
- `build.log` and `setup.log`: packaging and installation output.
- `image.log`: image pull output, including the registry digest.
- `homey-shs.log`: complete timestamped SHS and app stdout/stderr, including startup.

The `SHS Integration` GitHub workflow runs `smoke`, `fixtures`, `devices`, `reshare`, `power`, `restart`, `color-temperature`, `fahrenheit`, `roundtrip`, `mappings`, `upgrade`, `home-assistant` and `home-assistant-reshare` in separate fresh environments on relevant pull requests and manual dispatch, and uploads reports/logs even on failure. It uses the same runner and pulls `:latest` for each scenario, just like local testing. CI needs no secrets. Compare recorded image digests when comparing runs: a new release can change the backend between runs.

SHS logs may include failed cloud, weather, update and outbound-IP requests because the backend is deliberately offline. Test success is based on device and protocol assertions, not an empty error log. Logs and protocol artifacts may contain ephemeral test tokens or pairing codes; keep them in ignored output or short-lived CI artifacts.

SIGKILL or host failure cannot run cleanup. Docker resources are labeled `matter-bridge.integration` with a checkout-specific owner value. Inspect those labels before manually deleting interrupted runs; never use a global Docker prune for this workflow. A retained manual lab also has an ignored `output/integration/lab.json` manifest for `down`.

## Extend the suite

Device definitions live in `tests/fixtures/homey-app/profiles.json`. Each entry declares the Homey class, initial capability values, supported command capabilities with example command values, and capability options. The fixture app builder generates a distinct SDK driver entry for each profile. The same catalogue drives lab seeding and automated fixture checks; adding a profile automatically adds it to both.

The catalogue includes six light variants, plain and power-reporting sockets (including an unknown initial reading), a generic on/off device, thermostat/heater/heat-pump/air-conditioning profiles, a lock, position/state coverings, and eleven measurement/alarm sensors. The fixture app implements driver reports, recorded commands, availability and explicit rejection controls using the [Homey SDK Device API](https://apps-sdk-v3.developer.homey.app/Device.html). It runs as a separately installed app, with no bridge internals or native virtual driver shortcuts.

Fixture startup pairs and initializes the catalogue **before installing Matter Bridge**. This establishes a stable baseline of existing Homey devices. The `power` scenario additionally pairs an unknown-power socket while the bridge and Matter controller are running, shares it, and verifies discovery, commands and subsequent reports. Live pairing for other device classes remains outside this scenario.

The `power` regression checks the first Matter read before any source update: 12 W must be reported as 12000 mW. Unknown power remains `null`; zero remains zero. Live reports also cover fractional watt readings, negative/exported power, returning to unknown and recovering to a numeric reading. Run `npm run test:integration -- --scenario power --ref ccac276` to reproduce the original unit-conversion and unknown-power initialization failures against the pre-fix app.

The `restart` regression disables the bridge through Homey's app API, waits until it is stopped, and changes fixture values and the light's name while the separate fixture app remains running. It enables the same bridge installation with its existing storage, reconnects the already commissioned Matter peer without opening a pairing window, and checks the first on/off, dim, power and thermostat setpoint reads at their original endpoint paths. Two cycles cover unknown and numeric power, renamed labels, no unintended commands to Homey, resumed subscription reports and commands back to SHS.

A third cycle starts the bridge while the fixture app is stopped. The paired controller checks that the original light, metered socket and thermostat are unreachable with their identities and controls intact, then verifies reachability, reports and control when the driver returns. This exercises Homey-managed app restarts. Verifying room and scene retention in Apple Home requires a separate controller check.

Run `npm run test:integration -- --scenario restart --ref 15821682` or `--scenario reshare --ref 15821682` to reproduce stale state against the pre-#33 app. The current checkout supplies the regression tests while that ref supplies the installed app.

The `color-temperature` scenario verifies the 153–400 mired fallback range for temperature-only lights and combined color/temperature lights starting in either mode. It checks live source readings and subscription reports at both bounds, unknown/recovered values, and Matter commands at the bounds and a warm-white setting. Driver command assertions account for SHS rounding `light_temperature` to two decimals. This range matches Homey's fallback (approximately 6500–2500 K); without per-device limits in the standard capability contract, it is not a physical calibration.

Run `npm run test:integration -- --scenario color-temperature --ref 3141726` to reproduce the old advertised range against the pre-#31 app. The persisted-state migration is covered separately by `tests/color-temperature.test.mjs`.

Run each suite explicitly:

```sh
npm run test:integration -- --scenario fixtures
npm run test:integration -- --scenario devices
npm run test:integration -- --scenario power
npm run test:integration -- --scenario restart
npm run test:integration -- --scenario color-temperature
npm run test:integration -- --scenario fahrenheit
npm run test:integration -- --scenario roundtrip
npm run test:integration -- --scenario mappings
```

- `fixtures` verifies all 28 SDK profiles through SHS: driver identity, class, capabilities, initial state, successful/rejected commands, read-only reports, declared temperature limits and valid boundary values, availability, and invalid-capability rejection. These checks establish simulator behavior independently of Matter mappings.
- `devices` commissions all 28 profiles, checks 25 representative live reports against Matter reads and push subscriptions, and verifies a controller command reaching the SDK driver, including rejection and unchanged state after rejection.
- `smoke` retains the small light/socket lifecycle check.
- `reshare` guards the sharing lifecycle in normal CI, including the regression fixed by #40.
- `restart` guards current device state and labels after a Homey-managed app restart while preserving pairing and endpoint identity.
- `color-temperature` guards the fallback range, source reports and controller commands for white and combined-color lights.
- `fahrenheit` sets the disposable server country to the US and checks thermostat limits, temperature reports and controller writes. Homey OS exposes whole degrees Fahrenheit through its API. The fixture driver uses Celsius and must receive the original half-degree setpoint.
- `power` verifies initial power conversion and a newly paired socket with an unknown reading, including live reports and an on/off command over the existing controller connection.
- `mappings` creates one SDK fixture for each of the 83 mapping variants, imports them back into Homey, and checks every source capability and writable control.
- `home-assistant` checks all mapping variants in stock Home Assistant, including wet and dry reports with an unknown battery alarm, plus Open, Close, Stop and the position slider on a curtain with both movement and position controls. It also exercises a native Homey virtual socket and a built-in group of four different dimmable lights.
- `home-assistant-reshare` uses Home Assistant Core 2026.12.2 and Matter Server 1.6.2.
  It creates automations for a renamed light entity, a socket with its default entity ID and
  the light’s device ID. It also checks a state trigger on the renamed light. The test stops
  sharing both devices, adds a virtual socket, restarts Matter Bridge and shares the original
  devices again. It checks Home Assistant registry identities and the commands the original
  automations send to the Homey drivers. See [controller observations](../tests/mappings/CONTROLLER-ISSUES.md)
  for differences between Home Assistant versions.
- `roundtrip` pairs the bridge into SHS itself, imports all 28 fixture devices plus the root bridge device, and exercises 28 source-report contracts and 17 command paths through Homey's native Matter importer. It also checks driver rejection/recovery, exclusion of imported devices from the sharing list, and control/report recovery with unchanged imported device IDs after an app restart.

This is representative mapping coverage, not every combination or command. Every thermostat mode, all reverse command paths, restart restoration for the remaining device classes, and Matter reachability for unavailable devices still need dedicated scenarios. Fixture availability is currently asserted in Homey; do not infer bridge reachability coverage from it.

`createBridge(t)` selects prepared fixtures, owns sharing and controller/device teardown, and accepts a profile list. `HomeyClient` separates commands (`set`) from device reports (`report`). `MatterController` discovers the child endpoint serving the requested cluster, including multi-endpoint HVAC devices. Add protocol assertions to `devices.test.mjs` or a new scenario when introducing a profile: automatic seeding alone does not verify its Matter mapping.

The existing protocol scenarios retain their independent Matter.js controller and protocol assertions. `roundtrip` instead uses the real Homey Matter daemon bundled in the public SHS image. Together they test two controller implementations; they do not establish Apple Home, Google Home, Home Assistant UI behavior, or compatibility with physical devices.

## Automated Homey round trip

`HomeyMatterController` reads the bridge's pairing payload from `/app/com.athom.matter-bridge/state` (or opens `/pairing/start` when the bridge is already commissioned). This is the string encoded by the settings QR image, so there is no camera, image decoding, or browser step. It opens the normal `homey:virtualdrivermatter:driver` pairing session, subscribes to `pair.message` events before commissioning, sends `commissionDevice` with the payload, maintains heartbeats, and requires a successful `done` event. Errors, unexpected interaction requests, and timeouts fail the test; session deletion and realtime disconnection run during teardown.

The helper answers Homey's uncertified-device prompt only for the development bridge inside this disposable environment. It chooses Homey's generic Matter driver if an app-selection step is requested. Normal discovery, commissioning, interview, device creation, commands, and subscriptions still run through the actual daemon. The internal IPv6 Docker network needs no Bluetooth, phone, cloud account, or access to the household network.

Pairing completion can precede the initial subscription report. The test waits for the imported power socket's initial 12 W reading before starting its assertions. Source reports and controller commands are separate phases: reports must reach the imported capability without producing source-driver commands; commands must appear in the fixture driver's accepted-command log and update its state. This avoids counting Homey's optimistic imported-device state as proof of a completed command. Rapid opposing commands/reports during commissioning are outside this scenario.

After restarting the app, the test allows up to three minutes for Homey's native subscription to recover with the existing pairing. Homey negotiates a reporting interval of roughly two minutes; an immediate command can still encounter a stale session. Recovery requires a changed power reading reported while the bridge was stopped, followed by a successful command through an unchanged imported device ID. The runner gives this scenario a six-minute test-worker deadline, in addition to packaging and startup.

The expectations explicitly account for Homey importing the bridge itself, mapping `alarm_occupancy` to `alarm_motion`, and numeric color/level quantization. The suite uses representative capabilities for each fixture; it does not assume every original capability is reproduced unchanged (for example, separate HVAC cooling targets). The original Matter.js scenarios remain responsible for their numeric protocol contracts.

Smoke reports must both raise and clear the imported alarm. The `mappings` scenario also exercises
intermediate brightness, hue, saturation, color temperature and fan speed. It checks that changing
saturation alone preserves hue, switches HVAC mode to reach a separate cooling setpoint, and
addresses electrical channels individually. It records the successful source capability IDs and
reverse commands for each variant in `mappings.json`. These counts describe the manifest's
capabilities, not every possible Matter command or combination of values.

## Synthetic data and publication boundary

`seed.mjs` creates five bootstrap records from literals: synthetic Homey identity, a synthetic local owner, a root zone, and the power-user/virtual-device flags. The test password hash is generated locally. Nothing is copied from an activated Homey database or the private web-app/backend repositories. Device and pairing records are generated during each run.

Only source scripts, synthetic fixture definitions, image configuration and documentation belong in Git. `output/` is ignored; `AGENTS.md`, `tests/`, `scripts/`, `docs/` and `output/` are excluded from Homey app packages. Runtime device data lives in owned Docker volumes and controller storage in the temporary controller container.

The default image is `:latest` in `scripts/integration/config.mjs`, so new backend regressions surface without a pin update. After pulling, the runner uses the resolved immutable image ID for every container in that run. A retained lab keeps that image until `down` then `up`; device-control commands do not upgrade it midway through testing.

To reproduce a failure against the same backend, set `HOMEY_SHS_IMAGE` to a repository digest recorded in `result.json` (for example, `ghcr.io/athombv/homey-shs@sha256:…`). Explicit overrides are also pulled before starting. Backend bootstrap changes may require updating the synthetic seed schema.
