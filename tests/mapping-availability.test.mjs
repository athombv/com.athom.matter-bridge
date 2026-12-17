import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Read } from '@matter/main/protocol';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';
import { eventually } from './mappings/eventually.mjs';

const readings = [
  ['onoff', 'OnOff', 'onOff', true, false],
  ['alarm_motion', 'OccupancySensing', 'occupancy', { occupied: true }, { occupied: false }],
  ['alarm_occupancy', 'OccupancySensing', 'occupancy', { occupied: true }, { occupied: false }],
  ['alarm_contact', 'BooleanState', 'stateValue', false, true],
  ['alarm_water', 'BooleanState', 'stateValue', true, false],
  ['alarm_smoke', 'SmokeCoAlarm', 'smokeState', 2, 0],
  ['alarm_battery', 'PowerSource', 'batChargeLevel', 1, 0],
];

test('new Homey light groups and virtual sockets work before their first command', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([
    { id: 'group', class: 'light', driverId: 'homey:virtualdrivergroup:driver',
      settings: { deviceIds: ['a', 'b'] }, capabilities: { onoff: { value: null }, dim: { value: null } } },
    { id: 'a', class: 'light', capabilities: { onoff: { value: true }, dim: { value: 0.5 } } },
    { id: 'b', class: 'light', capabilities: { onoff: { value: false }, dim: { value: 0.5 } } },
    { id: 'virtual', class: 'socket', driverId: 'homey:virtualdrivervirtualsocket:driver',
      capabilities: { onoff: { value: null } } },
  ], { bridgeOptions: { enabledDeviceIds: new Set(['group', 'virtual']) } });
  t.after(async () => { await harness.close(); });
  const { group, virtual, a, b } = harness.devices;
  for (const id of ['group', 'virtual']) {
    const parent = harness.bridge.deviceEndpoints[id].number;
    assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), true);
  }
  const light = harness.endpoint(group.id);
  const socket = harness.endpoint(virtual.id);
  assert.equal(await harness.read(light, 'OnOff', 'onOff'), true);
  assert.equal(await harness.read(light, 'LevelControl', 'currentLevel'), 128);
  assert.equal(await harness.read(socket, 'OnOff', 'onOff'), false);
  assert.deepEqual(virtual.writes, []);
  assert.deepEqual(group.writes, []);
  await harness.invoke(socket, 'OnOff', 'on', {});
  await harness.expectReport(socket, 'OnOff', 'onOff', true);
  await harness.invoke(light, 'OnOff', 'off', {});
  await harness.expectReport(light, 'OnOff', 'onOff', false);
  assert.deepEqual(group.writes, [{ capabilityId: 'onoff', value: false }]);
  assert.deepEqual(virtual.writes, [{ capabilityId: 'onoff', value: true }]);
  await harness.restart();
  assert.equal(harness.endpoint(group.id), light);
  assert.equal(await harness.read(light, 'OnOff', 'onOff'), false);
  assert.equal(await harness.read(socket, 'OnOff', 'onOff'), true);
  assert.equal(group.writes.length, 1);
  assert.equal(a.writes.length + b.writes.length, 0);
  assert.deepEqual(harness.errors, []);
});

test('unknown boolean readings stay unavailable until a known reading arrives', { timeout: 60000 }, async (t) => {
  const fixtures = readings.map(([id]) => {
    return {
      id,
      class: 'sensor',
      capabilities: { [id]: { value: null, type: 'boolean' } },
    };
  });
  const harness = await BridgeHarness.create(fixtures);
  t.after(async () => {
    await harness.close();
  });

  for (const [id, cluster, attribute, active, inactive] of readings) {
    const device = harness.devices[id];
    const parent = harness.bridge.deviceEndpoints[id].number;
    let childId = id;

    if (id === 'onoff') {
      childId = 'main';
    } else if (id === 'alarm_battery') {
      childId = 'battery';
    }
    const child = harness.endpoint(id, childId);
    assert.equal(
      await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'),
      false,
      'Unknown boolean must be unavailable',
    );

    for (const [value, expected, reachable] of [
      [true, active, true],
      [null, active, false],
      [false, inactive, true],
    ]) {
      device.emit(id, value);
      await eventually(async () => {
        assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), reachable);
        assert.deepEqual(await harness.read(child, cluster, attribute), expected);
      }, `${id} handles ${value}`);
      await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', reachable);
      await harness.expectReport(child, cluster, attribute, expected);
    }
  }

  assert.deepEqual(harness.errors, []);
});

test('mixed water sensors follow source availability without inventing readings', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'water-and-temperature',
    class: 'sensor',
    capabilities: {
      alarm_water: { value: true, type: 'boolean' },
      measure_temperature: { value: 21.25, type: 'number', units: '°C' },
    },
  }]);
  t.after(async () => {
    await harness.close();
  });
  const device = harness.devices['water-and-temperature'];
  const parent = harness.bridge.deviceEndpoints[device.id].number;
  const water = harness.endpoint(device.id, 'alarm_water');
  const temperature = harness.endpoint(device.id, 'measure_temperature');
  const setAvailability = async (available, expected) => {
    device.available = available;
    harness.manager.emit('device.update', device);
    await eventually(async () => {
      assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), expected);
    }, 'Source availability is advertised');
    await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', expected);
  };

  assert.equal(await harness.read(water, 'BooleanState', 'stateValue'), true);
  assert.equal(await harness.read(temperature, 'TemperatureMeasurement', 'measuredValue'), 2125);
  await setAvailability(false, false);
  await setAvailability(true, true);

  device.emit('alarm_water', null);
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', false);
  await setAvailability(true, false);
  device.emit('measure_temperature', 22.5);
  await harness.expectReport(temperature, 'TemperatureMeasurement', 'measuredValue', 2250);
  assert.equal(await harness.read(water, 'BooleanState', 'stateValue'), true);
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), false);

  device.emit('alarm_water', false);
  await harness.expectReport(water, 'BooleanState', 'stateValue', false);
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', true);
  await harness.restart(() => {
    device.capabilitiesObj.alarm_water.value = null;
  });
  assert.equal(harness.bridge.deviceEndpoints[device.id].number, parent);
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), false);
  assert.deepEqual(harness.errors, []);
});

test('incomplete light color capabilities retain basic control without advertising color', { timeout: 30000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'partial-color-light', class: 'light', capabilities: {
      onoff: { value: true, setable: true },
      light_temperature: { value: 0.5, setable: true },
      light_hue: { value: 0.25, setable: true },
      light_mode: { value: 'color' },
    },
  }]);
  t.after(async () => {
    await harness.close();
  });
  const device = harness.devices['partial-color-light'];
  const endpoint = harness.endpoint(device.id);
  const support = harness.bridge.constructor.getDeviceSupport(device);
  assert.deepEqual(support.supportedCapabilities, ['onoff']);
  assert.deepEqual(support.unsupportedCapabilities, ['light_temperature', 'light_hue', 'light_mode']);
  assert.equal((await harness.read(endpoint, 'Descriptor', 'serverList')).includes(768), false);
  assert.equal(await harness.read(endpoint, 'OnOff', 'onOff'), true);
  device.emit('onoff', false);
  await harness.expectReport(endpoint, 'OnOff', 'onOff', false);
  await harness.invoke(endpoint, 'OnOff', 'on');
  await harness.expectReport(endpoint, 'OnOff', 'onOff', true);
  assert.deepEqual(device.writes, [{ capabilityId: 'onoff', value: true }]);
  assert.deepEqual(harness.errors, []);
});

test('water and contact sensors stay reachable without a battery alarm reading', { timeout: 30000 }, async (t) => {
  const fixtures = [
    { id: 'badring', class: 'sensor', capabilities: {
      alarm_water: { value: false }, alarm_battery: { value: null },
    } },
    { id: 'contact', class: 'sensor', capabilities: {
      alarm_contact: { value: false }, alarm_battery: { value: null },
    } },
    { id: 'namron', class: 'sensor', capabilities: {
      alarm_water: { value: false }, alarm_battery: { value: false }, measure_battery: { value: 100 },
    } },
  ];
  const harness = await BridgeHarness.create(fixtures);
  t.after(async () => { await harness.close(); });

  for (const { id } of fixtures) {
    const device = harness.devices[id];
    const parent = harness.bridge.deviceEndpoints[id].number;
    const capability = id === 'contact' ? 'alarm_contact' : 'alarm_water';
    const sensor = harness.endpoint(id, capability);
    const battery = harness.endpoint(id, 'battery');

    assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), true, id);
    assert.equal(await harness.read(sensor, 'BooleanState', 'stateValue'), id === 'contact');
    device.emit(capability, true);
    await harness.expectReport(sensor, 'BooleanState', 'stateValue', id !== 'contact');

    device.emit('alarm_battery', true);
    await harness.expectReport(battery, 'PowerSource', 'batReplacementNeeded', true);
    device.emit('alarm_battery', null);
    device.emit(capability, false);
    await harness.expectReport(sensor, 'BooleanState', 'stateValue', id === 'contact');
    assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), true);
    assert.equal(await harness.read(battery, 'PowerSource', 'batReplacementNeeded'), true);

    // Verify the controller can read both StateChange events as well as the final attribute.
    const events = [];
    const path = { endpointId: sensor, clusterId: BridgeHarness.cluster('BooleanState').id, eventId: 0 };
    for await (const chunk of harness.readInteraction.read(Read({ events: [path] }))) {
      for await (const report of chunk) {
        assert.equal(report.kind, 'event-value');
        events.push(report.value.stateValue);
      }
    }
    assert.deepEqual(events.slice(-2), [id !== 'contact', id === 'contact']);

    device.emit(capability, null);
    await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', false);
    device.emit(capability, true);
    await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', true);
    await harness.expectReport(sensor, 'BooleanState', 'stateValue', id !== 'contact');
  }

  await harness.restart();
  for (const { id } of fixtures) {
    const parent = harness.bridge.deviceEndpoints[id].number;
    assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), true);
    const battery = harness.endpoint(id, 'battery');
    assert.equal(await harness.read(battery, 'PowerSource', 'batReplacementNeeded'), true);
    assert.equal(await harness.read(battery, 'PowerSource', 'batChargeLevel'), 1);
    harness.devices[id].emit('alarm_battery', false);
    await harness.expectReport(battery, 'PowerSource', 'batReplacementNeeded', false);
    await harness.expectReport(battery, 'PowerSource', 'batChargeLevel', 0);
  }
  assert.deepEqual(harness.errors, []);
});
