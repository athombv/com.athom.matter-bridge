import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MatterBridgeServer } from '../lib/MatterBridgeServer.mjs';
import { CapabilityGroups } from '../lib/mappings/CapabilityGroups.mjs';
import { SimulatedDevice } from './mappings/SimulatedDevice.mjs';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';
import { DeviceTypeConformanceService } from '@matter/main';

const writable = (value) => {
  return { value, getable: true, setable: true, type: typeof value };
};

test('unsupported driver fields and incompatible measurement metadata are excluded', () => {
  const device = new SimulatedDevice({
    id: 'policy', class: 'fan', capabilities: {
      onoff: writable(true),
      'number.fixture_fan_speed': { ...writable(13), min: 1, max: 26, step: 1 },
      'boolean.oscillating': writable(false),
      lg_fan_speed: writable(0.5),
      'measure_current.valid': { value: 1.25, units: 'A', type: 'number', getable: true },
      'measure_current.wrong_units': { value: 1250, units: 'mA' },
      'measure_voltage.write_only': { value: 230, units: 'V', getable: false },
      'measure_voltage.wrong_type': { value: '230', units: 'V', type: 'string' },
      'measure_pm1.valid': { value: 12, units: 'μg/m³' },
      'measure_pm1.index': { value: 12, units: 'ticks' },
      'meter_power.daily': { value: 12, units: 'kWh' },
      'onoff.': writable(true),
    },
  });
  const support = MatterBridgeServer.getDeviceSupport(device);
  assert.deepEqual(support.supportedCapabilities, ['onoff', 'measure_current.valid', 'measure_pm1.valid']);
  assert.equal(support.unsupportedCapabilities.length, 9);
});

test('a secondary channel write preserves its Homey capability suffix', async () => {
  const source = new SimulatedDevice({
    id: 'channels', class: 'light', capabilities: { dim: writable(1), 'dim.secondary': writable(0) },
  });
  const secondary = CapabilityGroups.forDevice(source).find((group) => {
    return group.suffix === 'secondary';
  });

  await secondary.device.setCapabilityValue({ capabilityId: 'dim', value: 0.5 });
  assert.deepEqual(source.writes, [{ capabilityId: 'dim.secondary', value: 0.5 }], 'Dim write lost its channel suffix');
});

test('independent light channels route full capability IDs and retain identity after restart', { timeout: 60000 }, async (t) => {
  const fixture = {
    id: 'channels', class: 'light', capabilities: {
      onoff: writable(true), dim: writable(1),
      'onoff.left': writable(false), 'dim.left': writable(0.5),
      'onoff.right': writable(true), 'dim.right': writable(0.25),
      'measure_temperature.probe': { value: 21.25, type: 'number', getable: true },
    },
  };
  const harness = await BridgeHarness.create([{
    ...fixture, capabilities: { onoff: writable(true), dim: writable(1) },
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.channels;
  const originalMain = harness.endpoint(device.id);
  await harness.restart(() => {
    Object.assign(device.capabilitiesObj, fixture.capabilities);
    device.capabilities = Object.keys(device.capabilitiesObj);
  });
  assert.equal(harness.endpoint(device.id), originalMain, 'Adding channels preserves the paired light');
  const main = harness.endpoint(device.id);
  const left = harness.endpoint(device.id, 'channel:left:main');
  const right = harness.endpoint(device.id, 'channel:right:main');
  const probe = harness.endpoint(device.id, 'channel:probe:measure_temperature');
  assert.equal(new Set([main, left, right, probe]).size, 4);
  const tags = new Map();
  for (const number of [main, left, right, probe]) {
    tags.set(number, await harness.read(number, 'Descriptor', 'tagList'));
  }
  const labels = [...tags.values()].map((list) => {
    return list.find((tag) => {
      return tag.mfgCode === 65521;
    }).label;
  });
  assert.equal(new Set(labels).size, 4, 'Channel tags must distinguish sibling endpoints');
  const node = harness.bridge.serverNode;
  const verdict = node.env.get(DeviceTypeConformanceService).validateNodeScope(node, { refuse: false });
  for (const violations of verdict.values()) {
    assert.deepEqual(violations.filter((violation) => {
      return !violation.assertedAtRoot;
    }), []);
  }
  assert.equal(await harness.read(main, 'LevelControl', 'currentLevel'), 254);
  assert.equal(await harness.read(left, 'LevelControl', 'currentLevel'), 128);
  assert.equal(await harness.read(right, 'LevelControl', 'currentLevel'), 64);
  assert.deepEqual((await harness.read(probe, 'Descriptor', 'deviceTypeList')).map((entry) => {
    return entry.deviceType;
  }), [0x302], 'A temperature sub-capability must not advertise light controls');

  await harness.invoke(left, 'LevelControl', 'moveToLevelWithOnOff', { level: 254, transitionTime: 0, optionsMask: {}, optionsOverride: {} });
  await harness.expectReport(left, 'LevelControl', 'currentLevel', 254);
  assert.deepEqual(device.writes.map(({ capabilityId, value }) => {
    return { capabilityId, value };
  }), [{ capabilityId: 'onoff.left', value: true }, { capabilityId: 'dim.left', value: 1 }]);
  assert.equal(await harness.read(right, 'LevelControl', 'currentLevel'), 64);
  assert.equal(await harness.read(main, 'LevelControl', 'currentLevel'), 254);

  const parent = harness.bridge.deviceEndpoints[device.id].number;
  device.emit('onoff.right', null);
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', false);
  device.emit('onoff.right', true);
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', true);
  device.capabilitiesObj['onoff.right'].setable = false;
  device.writes.length = 0;
  await assert.rejects(harness.invoke(right, 'OnOff', 'off', {}));
  assert.deepEqual(device.writes, []);

  await harness.restart(() => {
    for (const listeners of device.listeners.values()) {
      assert.equal(listeners.size, 0);
    }
    device.emit('dim.left', 0.25);
  });
  assert.equal(harness.endpoint(device.id), main);
  assert.equal(harness.endpoint(device.id, 'channel:left:main'), left);
  assert.equal(harness.endpoint(device.id, 'channel:right:main'), right);
  assert.equal(harness.endpoint(device.id, 'channel:probe:measure_temperature'), probe);
  for (const [number, expected] of tags) {
    assert.deepEqual(await harness.read(number, 'Descriptor', 'tagList'), expected);
  }
  await harness.expectReport(left, 'LevelControl', 'currentLevel', 64);
  device.emit('measure_temperature.probe', 0);
  await harness.expectReport(probe, 'TemperatureMeasurement', 'measuredValue', 0);
  for (const listeners of device.listeners.values()) {
    assert.equal(listeners.size, 1);
  }
  await harness.bridge.disableDevice(device.id);
  for (const listeners of device.listeners.values()) {
    assert.equal(listeners.size, 0);
  }
  await harness.bridge.enableDevice(device.id);
  assert.equal(harness.bridge.deviceEndpoints[device.id].number, parent);
  assert.equal(harness.endpoint(device.id), main);
  assert.equal(harness.endpoint(device.id, 'channel:left:main'), left);
  assert.equal(harness.endpoint(device.id, 'channel:right:main'), right);
  assert.equal(harness.endpoint(device.id, 'channel:probe:measure_temperature'), probe);
  device.emit('dim.left', 1);
  await harness.expectReport(harness.endpoint(device.id, 'channel:left:main'), 'LevelControl', 'currentLevel', 254);
  assert.deepEqual(harness.errors, []);
});

test('re-sharing after another device and a restart preserves both thermostat channels', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'zones', class: 'thermostat', capabilities: {
      target_temperature: writable(20),
      'target_temperature.water': writable(40),
    },
  }]);
  t.after(async () => { await harness.close(); });
  const device = harness.devices.zones;
  const parent = harness.bridge.deviceEndpoints.zones.number;
  const heating = harness.endpoint(device.id);
  const water = harness.endpoint(device.id, 'channel:water:main');
  const serial = await harness.read(parent, 'BridgedDeviceBasicInformation', 'serialNumber');

  await harness.bridge.disableDevice(device.id);
  const other = new SimulatedDevice({ id: 'other', class: 'socket', capabilities: { onoff: writable(false) } });
  harness.devices.other = other;
  await harness.bridge.enableDevice(other.id);
  const socket = harness.endpoint(other.id);
  await harness.restart();
  assert.equal(harness.bridge.deviceEndpoints.zones, undefined);
  assert.equal(harness.endpoint(other.id), socket);

  device.name = 'Renamed while unshared';
  device.emit('target_temperature.water', 43);
  device.capabilitiesObj['target_temperature.water'].title = 'Warm water';
  device.capabilitiesObj['target_temperature.extra'] = writable(18);
  device.capabilitiesObj = Object.fromEntries(Object.entries(device.capabilitiesObj).reverse());
  device.capabilities = Object.keys(device.capabilitiesObj);
  await harness.bridge.enableDevice(device.id);
  assert.equal(harness.bridge.deviceEndpoints.zones.number, parent);
  assert.equal(harness.endpoint(device.id), heating);
  assert.equal(harness.endpoint(device.id, 'channel:water:main'), water);
  const extra = harness.endpoint(device.id, 'channel:extra:main');
  assert.equal(new Set([parent, heating, water, socket, extra]).size, 5);
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'serialNumber'), serial);
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'nodeLabel'), device.name);
  assert.equal(await harness.read(water, 'Thermostat', 'occupiedHeatingSetpoint'), 4300);
  assert.deepEqual(device.writes, []);
  device.emit('target_temperature.water', 44);
  await harness.expectReport(water, 'Thermostat', 'occupiedHeatingSetpoint', 4400);
  await harness.write(water, 'Thermostat', 'occupiedHeatingSetpoint', 4500);
  assert.deepEqual(device.writes, [{ capabilityId: 'target_temperature.water', value: 45 }]);
  assert.equal(await harness.read(heating, 'Thermostat', 'occupiedHeatingSetpoint'), 2000);
  assert.deepEqual(other.writes, []);
  assert.deepEqual(harness.errors, []);
});

test('aggregate power does not create an extra switch alongside independent channels', { timeout: 30000 }, async (t) => {
  const fixtures = ['socket', 'light'].map((type) => {
    return {
      id: type, class: type,
      capabilities: { measure_power: { value: 15 }, 'onoff.one': writable(true), 'onoff.two': writable(false) },
    };
  });
  const harness = await BridgeHarness.create(fixtures);
  t.after(async () => { await harness.close(); });

  for (const { id } of fixtures) {
    const switches = [];
    for (const endpoint of harness.bridge.deviceEndpointInstances[id]) {
      const clusters = await harness.read(endpoint.number, 'Descriptor', 'serverList');
      if (clusters.includes(BridgeHarness.cluster('OnOff').Cluster.id)) {
        switches.push(endpoint.id);
      }
    }
    assert.deepEqual(switches.sort(), ['channel:one:main', 'channel:two:main']);
    const energy = harness.endpoint(id, 'energy');
    assert.equal(await harness.read(energy, 'ElectricalPowerMeasurement', 'activePower'), 15000);
    harness.devices[id].emit('measure_power', 7);
    await harness.expectReport(energy, 'ElectricalPowerMeasurement', 'activePower', 7000);
    const second = harness.endpoint(id, 'channel:two:main');
    await harness.invoke(second, 'OnOff', 'on', {});
    await harness.expectReport(second, 'OnOff', 'onOff', true);
    assert.deepEqual(harness.devices[id].writes, [{ capabilityId: 'onoff.two', value: true }]);
  }
});
