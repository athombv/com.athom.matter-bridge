import assert from 'node:assert/strict';
import test from 'node:test';
import { BasicInformation } from '@matter/main/clusters/basic-information';
import { BridgedDeviceBasicInformation } from '@matter/main/clusters/bridged-device-basic-information';
import { LevelControl } from '@matter/main/clusters/level-control';
import { OnOff } from '@matter/main/clusters/on-off';
import { Thermostat } from '@matter/main/clusters/thermostat';
import { ManualPairingCodeCodec, QrPairingCodeCodec } from '@matter/main/types';
import { APP_ID } from '../../scripts/integration/config.mjs';
import { createBridge } from './support/bridge.mjs';
import { eventually } from './support/eventually.mjs';
import { HomeyClient } from './support/HomeyClient.mjs';

async function identity(matter) {
  const root = BasicInformation.Cluster;
  const device = BridgedDeviceBasicInformation.Cluster;
  const serials = await matter.read([
    { endpointId: 0, clusterId: root.id, attributeId: root.attributes.serialNumber.id },
    { clusterId: device.id, attributeId: device.attributes.serialNumber.id },
  ]);

  const endpoints = {};
  for (const { path, value } of serials) {
    assert.ok(value);
    endpoints[path.endpointId] = value;
  }
  return endpoints;
}

async function selectedDevices(homey) {
  const devices = await homey.request(`/app/${APP_ID}/devices`);
  return devices.filter((device) => {
    return device.isSelected;
  });
}

test('upgrade from live 0.9.2 preserves pairing, shared devices and control', { timeout: 240000 }, async (t) => {
  const { homey, matter, devices, byType, light, socket } = await createBridge(t, {
    types: ['light', 'socket', 'thermostat'],
  });
  const app = await homey.request(`/manager/apps/app/${APP_ID}`);
  assert.equal(app.version, '0.9.2');
  const selected = await selectedDevices(homey);
  assert.equal(selected.length, devices.length);
  assert.equal(selected[0].support, undefined);

  const serials = await identity(matter);
  assert.equal(Object.keys(serials).length, devices.length + 1);
  const paths = [
    await matter.path(light, LevelControl.Cluster, 'currentLevel'),
    await matter.path(socket, OnOff.Cluster, 'onOff'),
    await matter.path(byType.thermostat, Thermostat.Cluster, 'occupiedHeatingSetpoint'),
  ];

  await matter.expectUpdate(homey, light, 'dim', 1, LevelControl.Cluster, 'currentLevel', 254);
  await homey.report(socket, { onoff: true });
  await homey.report(byType.thermostat, { target_temperature: 22.5 });
  for (const device of devices) {
    await homey.control(device, { operation: 'clear-commands' });
  }

  // Reinstall in place. Only the original controller can prove fabric continuity.
  await matter.disconnect();
  await homey.install('/output/app.tar.gz', { purgeSettings: false, readyProperty: 'commissioned' });
  assert.equal((await homey.state()).commissioned, true);
  const restored = await selectedDevices(homey);
  assert.ok(restored[0]?.support, 'The candidate must serve the new device support metadata');
  const ids = (entries) => {
    return entries.map((entry) => { return entry.id; }).sort();
  };
  assert.deepEqual(ids(restored), ids(selected));
  await matter.reconnect();
  assert.deepEqual(await identity(matter), serials);
  assert.deepEqual(await matter.path(light, LevelControl.Cluster, 'currentLevel'), paths[0]);
  assert.deepEqual(await matter.path(socket, OnOff.Cluster, 'onOff'), paths[1]);
  assert.deepEqual(await matter.path(byType.thermostat, Thermostat.Cluster, 'occupiedHeatingSetpoint'), paths[2]);
  assert.equal(await matter.value(paths[0]), 254);
  assert.equal(await matter.value(paths[1]), true);
  assert.equal(await matter.value(paths[2]), 2250);
  for (const device of devices) {
    assert.deepEqual((await homey.fixture(device)).commands, [], 'Upgrade must not issue driver commands');
  }

  await matter.expectUpdate(homey, light, 'dim', 0.25, LevelControl.Cluster, 'currentLevel', 64, { report: true });
  await matter.command(socket, OnOff.Cluster, 'off');
  await eventually('The original controller must still operate the socket', async () => {
    return await homey.value(socket.id, 'onoff');
  }, false);
});

test('an unpaired 0.9.2 installation gets a new setup code on upgrade', { timeout: 180000 }, async () => {
  const homey = new HomeyClient();
  await homey.connect();
  await homey.install('/output/baseline.tar.gz', { purgeSettings: true });
  const original = await homey.state();
  assert.equal(ManualPairingCodeCodec.decode(original.manualPairingCode).passcode, 20202021);

  await homey.install('/output/app.tar.gz', { purgeSettings: false });
  const upgraded = await homey.state();
  const [qr] = QrPairingCodeCodec.decode(upgraded.qrPairingCode);
  const manual = ManualPairingCodeCodec.decode(upgraded.manualPairingCode);
  assert.equal(upgraded.commissioned, false);
  assert.notEqual(manual.passcode, 20202021);
  assert.equal(manual.passcode, qr.passcode);
});
