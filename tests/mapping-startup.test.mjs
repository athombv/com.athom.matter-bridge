import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';
import { SimulatedDevice } from './mappings/SimulatedDevice.mjs';

const lamp = {
  id: 'lamp', class: 'light',
  capabilities: { onoff: { value: true, setable: true }, dim: { value: 0.5, setable: true } },
};
const sensor = {
  id: 'sensor', class: 'sensor',
  capabilities: { 'alarm_contact.left': { value: true }, 'alarm_contact.right': { value: false } },
};

test('a paired controller sees all parts before delayed drivers supply capability metadata', {
  timeout: 40000,
}, async (t) => {
  const harness = await BridgeHarness.create([lamp, sensor]);
  t.after(async () => { await harness.close(); });
  const root = await harness.read(0, 'Descriptor', 'partsList');
  const light = harness.endpoint(lamp.id);
  const contact = harness.endpoint(sensor.id, 'channel:right:alarm_contact');
  const parent = harness.bridge.deviceEndpoints.lamp.number;
  const uniqueId = await harness.read(parent, 'BridgedDeviceBasicInformation', 'uniqueId');

  await harness.restart(() => {
    for (const device of Object.values(harness.devices)) {
      device.ready = false;
      device.capabilitiesObj = {};
      device.driver = undefined;
    }
  });

  assert.deepEqual(await harness.read(0, 'Descriptor', 'partsList'), root);
  assert.deepEqual(await harness.read(parent, 'Descriptor', 'partsList'), [light]);
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'uniqueId'), uniqueId);
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'productName'), 'Synthetic mapping fixture');
  assert.equal(await harness.read(parent, 'BridgedDeviceBasicInformation', 'reachable'), false);
  assert.equal(harness.endpoint(sensor.id, 'channel:right:alarm_contact'), contact);
  await assert.rejects(harness.invoke(light, 'OnOff', 'on', {}));
  assert.equal(harness.devices.lamp.attempts, 0);

  const endpoint = [...harness.bridge.deviceEndpointInstances.lamp][0];
  const ready = new SimulatedDevice(lamp);
  ready.capabilitiesObj.dim.value = 0.25;
  harness.devices.lamp = ready;
  const contacts = harness.devices.sensor;
  contacts.capabilitiesObj = structuredClone(sensor.capabilities);
  contacts.ready = true;
  for (const device of [ready, contacts, ready]) {
    harness.manager.emit('device.update', device);
  }
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', true);
  assert.equal([...harness.bridge.deviceEndpointInstances.lamp][0], endpoint);
  assert.equal(await harness.read(light, 'LevelControl', 'currentLevel'), 64);
  assert.equal(ready.listeners.get('onoff').size, 1);
  await harness.expectReport(contact, 'BooleanState', 'stateValue', true);
  contacts.emit('alarm_contact.right', true);
  await harness.expectReport(contact, 'BooleanState', 'stateValue', false);
  assert.equal(ready.attempts + contacts.attempts, 0);
  await harness.invoke(light, 'OnOff', 'off', {});
  await harness.expectReport(light, 'OnOff', 'onOff', false);
  assert.deepEqual(ready.writes, [{ capabilityId: 'onoff', value: false }]);
  assert.deepEqual(harness.errors, []);
});

test('a successful individual lookup restores a shared device omitted from the startup list', {
  timeout: 30000,
}, async (t) => {
  const harness = await BridgeHarness.create([lamp, sensor]);
  t.after(async () => { await harness.close(); });
  const light = harness.endpoint(lamp.id);
  const parent = harness.bridge.deviceEndpoints.lamp.number;
  await harness.restart(() => {
    harness.manager.getDevices = async () => {
      return { sensor: harness.devices.sensor };
    };
    harness.manager.getDevice = async ({ id, $cache, $updateCache }) => {
      assert.equal(id, lamp.id);
      assert.equal($cache, false);
      assert.notEqual($updateCache, false);
      return harness.devices.lamp;
    };
  });

  assert.deepEqual(await harness.read(parent, 'Descriptor', 'partsList'), [light]);
  assert.equal(await harness.read(light, 'OnOff', 'onOff'), true);
  harness.devices.lamp.emit('onoff', false);
  await harness.expectReport(light, 'OnOff', 'onOff', false);
  assert.equal(harness.devices.lamp.attempts, 0);
  assert.deepEqual(harness.errors, []);
});

test('a late driver can change capabilities without leaving a stale control behind', {
  timeout: 30000,
}, async (t) => {
  const harness = await BridgeHarness.create([lamp]);
  t.after(async () => { await harness.close(); });
  const light = harness.endpoint(lamp.id);
  const parent = harness.bridge.deviceEndpoints.lamp.number;
  const device = harness.devices.lamp;
  await harness.restart(() => {
    device.ready = false;
    device.capabilitiesObj = {};
  });
  assert.equal(harness.endpoint(lamp.id), light);
  device.capabilitiesObj = { onoff: { value: false, setable: true } };
  device.ready = true;
  harness.manager.emit('device.update', device);
  await harness.expectReport(parent, 'BridgedDeviceBasicInformation', 'reachable', true);
  assert.deepEqual(await harness.read(parent, 'Descriptor', 'partsList'), [light]);
  const servers = await harness.read(light, 'Descriptor', 'serverList');
  assert.ok(!servers.includes(BridgeHarness.cluster('LevelControl').Cluster.id));
  assert.equal(device.attempts, 0);
  await harness.invoke(light, 'OnOff', 'on', {});
  await harness.expectReport(light, 'OnOff', 'onOff', true);
  assert.deepEqual(device.writes, [{ capabilityId: 'onoff', value: true }]);
  assert.deepEqual(harness.errors, []);
});
