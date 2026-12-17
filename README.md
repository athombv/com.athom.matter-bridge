# Matter Bridge

Share devices from Homey with a Matter controller such as Apple Home, Google Home or Home Assistant.
For example, you can dim a Zigbee light from Apple Home and keep using it in your Homey Flows.
The light stays paired with Homey.

[Install from the Homey App Store](https://homey.app/en-us/app/com.athom.matter-bridge/) ·
[Try the test version](https://homey.app/en-us/app/com.athom.matter-bridge/test/) ·
[Questions and release announcements](https://community.homey.app/t/163644)

This README follows the code on `master`. Check the Store links above for the current stable and test
versions. GitHub releases have a separate history.

## Getting started

You'll need a Homey Pro, Homey Pro mini or Homey Self-Hosted Server with Matter support
and Homey OS 12.9.0 or later.

1. Install Matter Bridge. In the Homey app, open **More → Settings → Matter Bridge**.
   In the Homey Web App, open **Settings → Matter Bridge → Configure**.
2. In your controller's app, add a Matter device. Scan the QR code shown by Homey or enter
   the numeric code. Keep both codes private.
3. Back in Matter Bridge, open **Devices** and select what to share. All paired controllers
   receive the same selection. You can change it later without pairing again.

## What can I share?

Supported devices include lights, sockets, thermostats, locks, blinds and sensors. The available
controls and readings depend on the device's Homey capabilities and the controller you use.
Devices already paired to Homey via Matter are omitted from the list.

From **0.10.0**, the Devices tab flags devices with limited or no support. Expand **Partly shared**
to see which features are included and which are left out.

From **0.10.4**, you can share a built-in Homey light group as one light.
A group offers the features its bulbs have in common. A dimmable white bulb and a dimmable
color bulb together give you on/off and brightness. You can also share eligible bulbs individually.
Other group types are omitted.

### Robot vacuums (experimental)

If Homey exposes a writable vacuum state with clean, stop and dock commands, Matter Bridge
can share the device as a robot vacuum. Some drivers pause the current job when you press Stop.
Use Return to base to send the vacuum home. Room selection, suction and mop settings aren't included.

Vacuums with an on/off switch keep their socket controls by default. To try the native controls,
deselect the vacuum in **Devices**, choose **Share as → Robot vacuum**, then select it again.
This changes the device for every paired controller and may require updating automations.
If your controller doesn't show the vacuum, repeat these steps with **On/off socket**.

## Adding or reconnecting a controller

- **No controller paired** — Use the code shown when you open settings. This also applies after
  you remove the last controller. From **0.10.4**, each bridge generates its own initial code.
  If you saved a code before upgrading, use the one now shown in settings. Existing pairings are kept.
- **At least one controller paired** — Open **Pairing → Start pairing**. Use the temporary QR
  or numeric code within five minutes. **Stop pairing** cancels the attempt without removing
  existing connections. If a controller opened pairing, continue in that controller's app.

Closing settings or switching tabs keeps the attempt open. Reopening settings shows the remaining
time. Successful pairing, cancellation, expiry or an app restart ends the temporary session.

## Runtime and tests

Use Node.js 22.20 on the Node 22 release line to reproduce the app tests. Allow local UDP and
multicast. The tests use simulated devices and disposable Matter controllers.

```sh
npm ci
npm test
```

- [Development](docs/development.md) covers the Homey CLI, standalone mode and storage.
- [Mapping tests](tests/mappings/README.md) cover discovery, reports and commands.
- [SHS integration tests](docs/integration-testing.md) install the app in disposable Docker
  environments. Run `npm run test:integration` for smoke or add `-- --scenario home-assistant`
  to exercise every manifest variant through the Home Assistant integration.
- [Combined verification](docs/integration-testing.md#combined-compatibility-report) adds a
  private Homey OS checkout and a separate Node.js 24 executable. Public tests work without them.
- [Release checklist](docs/releasing.md) covers packaging, upgrade tests and controller checks.

To [report a device issue](https://github.com/athombv/com.athom.matter-bridge/issues/new?template=device-not-working-or-missing-functionality.md),
include the model, versions and steps to reproduce. Keep device exports, pairing codes and logs private.
