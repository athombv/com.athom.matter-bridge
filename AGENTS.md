# Working on Matter Bridge

## Changing bridge behavior

- Edit the manifest in `.homeycompose/app.json`. Run `homey app build` and include
  the regenerated `app.json` when it changes.
- Trace device selection through `lib/MatterBridgeApp.mjs` and endpoint behavior
  through `lib/MatterBridgeServer.mjs` and `lib/mappings/`. Keep the features
  advertised in `settings/` consistent with what the bridge actually exposes.
- Preserve pairings, device selections, serial numbers and endpoint IDs across
  upgrades. Startup and incoming Homey reports must never send commands back to devices.
- Reproduce bugs with synthetic fixtures and add a regression test. For a mapping
  change, check discovery, initial values, subscription updates and, for writable
  features, the command received by the correct Homey device and channel.
- When upgrading Matter.js, check each custom behavior override against the
  updated SDK and test restoration of previously paired bridges.

## Choosing checks

- Use the [Node.js test setup](README.md#runtime-and-tests). For settings changes,
  run the affected `tests/settings-*.test.mjs` or `tests/pairing-panel.test.mjs`
  and validate the Homey app.
- For mappings, follow the [coverage guide](tests/mappings/README.md#maintaining-coverage)
  and run the relevant [SHS scenarios](docs/integration-testing.md). For pairing
  or storage changes, include restart and upgrade coverage.
- For SDK upgrades and release candidates, use the [release checklist](docs/releasing.md).
  Report skipped checks and distinguish isolated tests from observations on
  real controllers. Claim compatibility only for the platforms actually tested.

## Live systems and public reports

- Use disposable test environments by default. Only install on a live Homey or
  operate physical devices within the user's authorization. Preserve settings
  and existing pairings when updating.
- Keep personal infrastructure details, pairing material, device exports and
  real-world captures out of Git and public posts. Follow the [issue template](.github/ISSUE_TEMPLATE/device-not-working-or-missing-functionality.md)
  when requesting device details.
- Treat release preparation, publishing to test, promoting to stable and posting
  publicly as separate actions. Carry out only the actions the user authorized.
