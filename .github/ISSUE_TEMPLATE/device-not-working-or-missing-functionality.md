---
name: Device not working or missing functionality
about: A specific device is missing functionality, or is not working correctly.
title: ''
labels: ''
assignees: ''

---

**This report is public.** Never paste a full device export, logs, pairing codes or QR codes.
Leave out device and room names, device and zone IDs, network addresses, tokens, readings and timestamps.

**What happened?**

- Device brand and model
- Homey OS and Matter Bridge versions
- Matter controller and version (for example, Apple Home)
- Steps to reproduce
- What you expected and what you saw

**Optional device details**

If you have the device JSON, copy only the following fields into the issue.
Use capability names only (for example, `onoff` and `dim`). Omit anything you are unsure about.

- `driverId` (the driver type, never the device's `id`)
- `class`
- `virtualClass` if set
- `capabilities` (names only, never `capabilitiesObj`)
