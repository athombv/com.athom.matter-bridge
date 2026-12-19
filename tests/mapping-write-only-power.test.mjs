import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeviceTypeConformanceService } from '@matter/main';
import { MatterBridgeServer } from '../lib/MatterBridgeServer.mjs';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';

const toggle = { value: null, type: 'boolean', getable: false, setable: true };
const readable = { ...toggle, getable: true };

test('only an explicitly unreadable power capability is excluded, even with a cached value', () => {
  for (const deviceClass of ['other', 'socket', 'light', 'fan', 'airconditioning']) {
    for (const value of [null, false, true]) {
      const device = { class: deviceClass, capabilitiesObj: { onoff: { ...toggle, value } } };
      assert.deepEqual(MatterBridgeServer.getDeviceSupport(device), {
        canShare: false, supportedCapabilities: [], unsupportedCapabilities: ['onoff'],
      });
    }
  }

  for (const onoff of [readable, { value: null, setable: true }]) {
    const device = { class: 'other', capabilitiesObj: { onoff } };
    assert.deepEqual(MatterBridgeServer.getDeviceSupport(device).supportedCapabilities, ['onoff']);
  }
});

test('write-only power cannot block measurements or a readable sibling switch', { timeout: 40000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'mixed', class: 'other', capabilities: {
      onoff: toggle, measure_temperature: { type: 'number', value: 20 },
      'onoff.left': { ...readable, value: false }, 'onoff.right': toggle,
    },
  }, {
    id: 'legacy', class: 'light', capabilities: { onoff: toggle },
  }]);
  t.after(async () => { await harness.close(); });

  const { mixed, legacy } = harness.devices;
  const parent = harness.bridge.deviceEndpoints.mixed.number;
  const temperature = harness.endpoint('mixed', 'measure_temperature');
  const left = harness.endpoint('mixed', 'channel:left:main');
  const legacyParent = harness.bridge.deviceEndpoints.legacy.number;
  const support = MatterBridgeServer.getDeviceSupport(mixed);
  assert.deepEqual(support.supportedCapabilities, ['measure_temperature', 'onoff.left']);
  assert.deepEqual(support.unsupportedCapabilities, ['onoff', 'onoff.right']);
  assert.deepEqual(await harness.read(legacyParent, 'Descriptor', 'partsList'), []);
  assert.deepEqual(new Set(await harness.read(parent, 'Descriptor', 'partsList')), new Set([temperature, left]));
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), true);
  assert.equal(await harness.read(temperature, 'TemperatureMeasurement', 'measuredValue'), 2000);
  assert.equal(await harness.read(left, 'OnOff', 'onOff'), false);
  assert.equal(mixed.listeners.has('onoff'), false);
  assert.equal(mixed.listeners.has('onoff.right'), false);

  mixed.emit('measure_temperature', 21);
  await harness.expectReport(temperature, 'TemperatureMeasurement', 'measuredValue', 2100);
  assert.deepEqual(mixed.writes, []);
  await harness.invoke(left, 'OnOff', 'on', {});
  await harness.expectReport(left, 'OnOff', 'onOff', true);
  await harness.restart();

  assert.equal(harness.bridge.deviceEndpoints.mixed.number, parent);
  assert.equal(harness.bridge.deviceEndpoints.legacy.number, legacyParent);
  assert.equal(harness.endpoint('mixed', 'measure_temperature'), temperature);
  assert.equal(harness.endpoint('mixed', 'channel:left:main'), left);
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), true);
  assert.deepEqual(mixed.writes, [{ capabilityId: 'onoff.left', value: true }]);
  assert.deepEqual(legacy.writes, []);
  assert.deepEqual(harness.errors, []);
});

test('losing readable socket power preserves the existing power and energy meters', { timeout: 40000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'meter', class: 'socket', capabilities: {
      onoff: { ...readable, value: true }, measure_power: { value: 12 }, meter_power: { value: 4 },
    },
  }]);
  t.after(async () => { await harness.close(); });
  const { meter } = harness.devices;
  const parent = harness.bridge.deviceEndpoints.meter.number;
  const power = harness.endpoint(meter.id);
  const energy = harness.endpoint(meter.id, 'energy');

  await harness.restart(() => {
    meter.capabilitiesObj.onoff = { ...toggle };
  });

  assert.equal(harness.endpoint(meter.id), power);
  assert.equal(harness.endpoint(meter.id, 'energy'), energy);
  const node = harness.bridge.serverNode;
  const verdict = node.env.get(DeviceTypeConformanceService).validateNodeScope(node, { refuse: false });
  for (const violations of verdict.values()) {
    assert.deepEqual(violations.filter((violation) => {
      return !violation.assertedAtRoot;
    }), []);
  }
  const servers = await harness.read(power, 'Descriptor', 'serverList');
  assert.ok(!servers.includes(6), 'The power meter must not advertise OnOff');
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), true);
  assert.equal(await harness.read(power, 'ElectricalPowerMeasurement', 'activePower'), 12000);
  meter.emit('measure_power', 23);
  await harness.expectReport(power, 'ElectricalPowerMeasurement', 'activePower', 23000);
  assert.deepEqual(meter.writes, []);
  assert.deepEqual(harness.errors, []);
});

test('a saved AC mode cannot stand in for unreadable power', () => {
  const support = MatterBridgeServer.getDeviceSupport({
    class: 'airconditioning', driverId: 'homey:app:com.tuyalocal:air_conditioner', capabilitiesObj: {
      onoff: toggle,
      ac_mode: { type: 'enum', value: 'cool', setable: true, values: [{ id: 'cool' }] },
    },
  });
  assert.equal(support.canShare, false);
});

test('dim and thermostat controls work independently of write-only power', { timeout: 40000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'lamp', class: 'light', capabilities: {
      onoff: toggle, dim: { value: 0.6, type: 'number', setable: true },
    },
  }, {
    id: 'ac', class: 'airconditioning', capabilities: {
      onoff: toggle, target_temperature: { value: 21, min: 16, max: 30, setable: true },
      thermostat_mode: { type: 'enum', value: 'cool', setable: true, values: [{ id: 'cool' }, { id: 'off' }] },
    },
  }]);
  t.after(async () => { await harness.close(); });

  const { lamp, ac } = harness.devices;
  const light = harness.endpoint(lamp.id);
  const thermostat = harness.endpoint(ac.id);
  assert.equal(await harness.read(light, 'OnOff', 'onOff'), true);
  assert.deepEqual(MatterBridgeServer.getDeviceSupport(ac).supportedCapabilities, ['target_temperature', 'thermostat_mode']);
  assert.ok(!(await harness.read(thermostat, 'Descriptor', 'serverList')).includes(6));
  assert.equal(await harness.read(thermostat, 'Thermostat', 'occupiedCoolingSetpoint'), 2100);
  ac.emit('target_temperature', 22);
  await harness.expectReport(thermostat, 'Thermostat', 'occupiedCoolingSetpoint', 2200);
  assert.deepEqual(ac.writes, []);
  assert.deepEqual(lamp.writes, []);

  await harness.invoke(light, 'OnOff', 'off', {});
  await harness.expectReport(light, 'OnOff', 'onOff', false);
  await harness.write(thermostat, 'Thermostat', 'occupiedCoolingSetpoint', 2300);
  await harness.expectReport(thermostat, 'Thermostat', 'occupiedCoolingSetpoint', 2300);
  assert.deepEqual(lamp.writes, [{ capabilityId: 'dim', value: 0 }]);
  assert.deepEqual(ac.writes, [{ capabilityId: 'target_temperature', value: 23 }]);
  assert.deepEqual(harness.errors, []);
});
