import assert from 'node:assert/strict';
import test from 'node:test';
import { OnOff } from '@matter/main/clusters/on-off';
import { LevelControl } from '@matter/main/clusters/level-control';
import { ElectricalPowerMeasurement } from '@matter/main/clusters/electrical-power-measurement';
import { Thermostat } from '@matter/main/clusters/thermostat';
import { BridgedDeviceBasicInformation } from '@matter/main/clusters/bridged-device-basic-information';
import { APP_ID, FIXTURE_APP_ID } from '../../scripts/integration/config.mjs';
import { loadInitialState } from '../../settings/startup.mjs';
import { createBridge } from './support/bridge.mjs';
import { eventually } from './support/eventually.mjs';

test('restart restores current Homey state without re-pairing or sending device commands', { timeout: 150000 }, async (t) => {
  const { homey, matter, light, byType, devices } = await createBridge(t, {
    types: ['light', 'socket-power', 'thermostat'],
  });
  const api = await homey.realtime();
  const socket = byType['socket-power'];
  const thermostat = byType.thermostat;
  const onOff = await matter.path(light, OnOff.Cluster, 'onOff');
  const level = await matter.path(light, LevelControl.Cluster, 'currentLevel');
  const power = await matter.path(socket, ElectricalPowerMeasurement.Cluster, 'activePower');
  const setpoint = await matter.path(thermostat, Thermostat.Cluster, 'occupiedHeatingSetpoint');

  // Establish values that differ from the changes made while the bridge is off.
  await matter.expectUpdate(homey, light, 'onoff', true, OnOff.Cluster, 'onOff', true);
  await matter.expectUpdate(homey, light, 'dim', 1, LevelControl.Cluster, 'currentLevel', 254);
  assert.equal(await matter.value(power), 12000);

  for (const [cycle, values] of [
    { onoff: false, dim: 0.25, level: 64, power: null, setpoint: 22.5 },
    { onoff: true, dim: 0.75, level: 191, power: 7.25, setpoint: 19.5 },
  ].entries()) {
    const previousName = light.name;
    await matter.disconnect();

    try {
      await homey.stopBridge();
      await homey.report(light, { onoff: values.onoff, dim: values.dim });
      await homey.report(socket, { measure_power: values.power });
      await homey.report(thermostat, { target_temperature: values.setpoint });
      light.name = `Restart light ${cycle + 1}`;
      await homey.request(`/manager/devices/device/${light.id}`, { method: 'PUT', body: { name: light.name } });

      for (const device of devices) {
        await homey.control(device, { operation: 'clear-commands' });
      }
    } finally {
      // Keep cleanup possible even when a backend assertion fails while stopped.
      await homey.request(`/manager/apps/app/${APP_ID}/enable`, { method: 'PUT' });
      const state = await loadInitialState(() => {
        return api.call({ method: 'GET', path: `/api/app/${APP_ID}/state` });
      });
      assert.equal(state.commissioned, true);
      assert.ok(state.pairing);
      await matter.reconnect();
    }

    // First reads, before any post-startup source update, use the original paths.
    assert.equal(await matter.value(onOff), values.onoff, 'Restart must restore current on/off state');
    assert.equal(await matter.value(level), values.level, 'Restart must restore current dim level');
    assert.equal(await matter.value(power), values.power === null ? null : values.power * 1000);
    assert.equal(await matter.value(setpoint), values.setpoint * 100);
    assert.deepEqual(await matter.path(light, OnOff.Cluster, 'onOff'), onOff);
    assert.equal(await matter.endpoint(previousName), undefined, 'Old label must not survive the restart');

    for (const device of devices) {
      assert.deepEqual((await homey.fixture(device)).commands, [], 'Restoring state must not command Homey devices');
    }

    await matter.expectUpdate(homey, light, 'dim', 1, LevelControl.Cluster, 'currentLevel', 254);
    await matter.command(light, OnOff.Cluster, 'off');
    await eventually('Matter commands still reach Homey after restart', async () => {
      return await homey.value(light.id, 'onoff');
    }, false);
    t.diagnostic(`Restart ${cycle + 1}: retained pairing, current values, renamed label, subscription and command checked`);
  }

  // Simulate Homey starting the bridge before the app that owns the devices.
  const info = BridgedDeviceBasicInformation.Cluster;
  const reachability = { clusterId: info.id, attributeId: info.attributes.reachable.id };
  const parents = await matter.read([reachability]);
  assert.equal(parents.length, devices.length);
  const identity = await matter.read(['vendorName', 'productName', 'serialNumber', 'uniqueId'].map((name) => {
    return { clusterId: info.id, attributeId: info.attributes[name].id };
  }));
  assert.equal(identity.length, devices.length * 4);
  await matter.disconnect();
  await homey.stopBridge();
  const fixtureApp = `/manager/apps/app/${FIXTURE_APP_ID}`;
  await homey.request(`${fixtureApp}/disable`, { method: 'PUT' });
  try {
    await eventually('The driver must be unavailable during bridge startup', async () => {
      const device = await homey.request(`/manager/devices/device/${light.id}`);
      return device.ready;
    }, false);
    await homey.startBridge();
    await matter.reconnect();
    for (const { path } of parents) {
      assert.equal(await matter.value(path), false);
    }
    for (const { path, value } of identity) {
      assert.equal(await matter.value(path), value);
    }
    assert.deepEqual(await matter.path(light, LevelControl.Cluster, 'currentLevel'), level);
    assert.deepEqual(await matter.path(socket, ElectricalPowerMeasurement.Cluster, 'activePower'), power);
    assert.deepEqual(await matter.path(thermostat, Thermostat.Cluster, 'occupiedHeatingSetpoint'), setpoint);
  } finally {
    await homey.request(`${fixtureApp}/enable`, { method: 'PUT' });
  }

  for (const { path } of parents) {
    await eventually('The original parent must become reachable', async () => {
      return await matter.value(path);
    }, true, 30000);
  }
  for (const device of devices) {
    assert.deepEqual((await homey.fixture(device)).commands, []);
  }
  const next = !(await matter.value(onOff));
  await matter.expectUpdate(homey, light, 'onoff', next, OnOff.Cluster, 'onOff', next, { report: true });
  await matter.command(light, OnOff.Cluster, next ? 'off' : 'on');
  await eventually('The restored endpoint must still operate the light', async () => {
    return await homey.value(light.id, 'onoff');
  }, !next);
});
