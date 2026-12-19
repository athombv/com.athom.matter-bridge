import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';
import { eventually } from './mappings/eventually.mjs';
import { ServerNodeStore } from '@matter/main';
import { BridgedNodeEndpoint } from '@matter/main/endpoints/bridged-node';
import { SimulatedDevice } from './mappings/SimulatedDevice.mjs';

test('deleting an unshared device releases its parent and child numbers immediately', { timeout: 30000 }, async (t) => {
  const socket = { class: 'socket', capabilities: { onoff: { value: false } } };
  const harness = await BridgeHarness.create([{ ...socket, id: 'old' }]);
  t.after(async () => { await harness.close(); });
  const { bridge } = harness;
  const parent = bridge.deviceEndpoints.old.number;
  const child = harness.endpoint('old');
  await bridge.disableDevice('old');
  harness.manager.emit('device.delete', harness.devices.old);
  const store = bridge.serverNode.env.get(ServerNodeStore).storeForEndpoint(bridge.aggregatorEndpoint);
  await eventually(() => {
    assert.equal(store.existingChildStore('old'), undefined);
  }, 'The old device must be erased');

  // Force the SDK allocator to wrap. It skips any numbers still held in memory.
  await bridge.aggregatorEndpoint.add(BridgedNodeEndpoint, { id: 'last', number: 0xfffe });
  harness.devices.replacement = new SimulatedDevice({ ...socket, id: 'replacement' });
  await bridge.enableDevice('replacement');
  assert.equal(bridge.deviceEndpoints.replacement.number, parent);
  assert.equal(harness.endpoint('replacement'), child);
  assert.deepEqual(harness.errors, []);
});

test('restart forgets only confirmed deletions and keeps unshared and unavailable devices', { timeout: 45000 }, async (t) => {
  const ids = ['removed', 'unavailable', 'omitted', 'uncertain', 'shared'];
  const harness = await BridgeHarness.create(ids.map((id) => {
    return { id, class: 'socket', capabilities: { onoff: { value: false } } };
  }));
  t.after(async () => { await harness.close(); });
  const numbers = new Map();
  for (const id of ids) {
    numbers.set(id, [harness.bridge.deviceEndpoints[id].number, harness.endpoint(id)]);
    if (id !== 'shared') {
      await harness.bridge.disableDevice(id);
    }
  }

  const { devices, manager } = harness;
  const originalGetDevice = manager.getDevice;
  const originalGetDevices = manager.getDevices;
  await harness.restart(() => {
    delete devices.removed;
    devices.unavailable.ready = false;
    manager.getDevices = async () => {
      return { shared: devices.shared, unavailable: devices.unavailable };
    };
    manager.getDevice = async ({ id, $cache }) => {
      assert.equal($cache, false);
      if (id === 'removed') {
        throw Object.assign(new Error('Device not found'), { statusCode: 404 });
      }
      if (id === 'uncertain') {
        throw Object.assign(new Error('Homey unavailable'), { statusCode: 503 });
      }
      return devices[id];
    };
  });
  manager.getDevice = originalGetDevice;
  manager.getDevices = originalGetDevices;
  const { bridge } = harness;
  const store = bridge.serverNode.env.get(ServerNodeStore).storeForEndpoint(bridge.aggregatorEndpoint);
  assert.equal(store.existingChildStore('removed'), undefined);
  assert.deepEqual(Object.keys(bridge.deviceEndpoints), ['shared']);
  devices.unavailable.ready = true;
  for (const device of Object.values(devices)) {
    await bridge.enableDevice(device.id);
    assert.deepEqual([bridge.deviceEndpoints[device.id].number, harness.endpoint(device.id)], numbers.get(device.id));
    assert.deepEqual(device.writes, []);
  }
  await harness.restart();
  const restored = harness.bridge;
  const restoredStore = restored.serverNode.env.get(ServerNodeStore).storeForEndpoint(restored.aggregatorEndpoint);
  assert.equal(restoredStore.existingChildStore('removed'), undefined);
  assert.deepEqual(harness.errors, []);
});

test('permanent Homey deletion forgets both shared and unshared endpoints', { timeout: 30000 }, async (t) => {
  const capabilities = { onoff: { value: false } };
  const harness = await BridgeHarness.create([
    { id: 'shared', class: 'socket', capabilities },
    { id: 'unshared', class: 'socket', capabilities },
  ]);
  t.after(async () => { await harness.close(); });

  await harness.bridge.disableDevice('unshared');
  await harness.restart();
  const { bridge } = harness;
  const store = bridge.serverNode.env.get(ServerNodeStore).storeForEndpoint(bridge.aggregatorEndpoint);
  for (const device of Object.values(harness.devices)) {
    assert.ok(store.existingChildStore(device.id));
    harness.manager.emit('device.delete', device);
    await eventually(() => {
      assert.equal(store.existingChildStore(device.id), undefined);
      assert.equal(bridge.deviceEndpoints[device.id], undefined);
    }, 'Deleting the source must erase the endpoint and its children');
    assert.equal(device.listeners.get('onoff').size, 0);
    assert.deepEqual(device.writes, []);
  }
  assert.deepEqual(harness.errors, []);
});

test('sharing a device again restores Homey updates without duplicate listeners', { timeout: 60000 }, async (t) => {
  const capabilities = { onoff: { value: false }, dim: { value: 0.5 } };
  const harness = await BridgeHarness.create([
    { id: 'light', class: 'light', capabilities },
    { id: 'other', class: 'light', capabilities },
  ]);
  t.after(async () => { await harness.close(); });

  const { bridge, devices: { light, other } } = harness;

  async function reportAndRead(device, capabilityId, value, cluster, attribute, expected) {
    const endpoint = harness.endpoint(device.id);
    device.emit(capabilityId, value);

    await harness.expectReport(endpoint, cluster, attribute, expected);
    assert.equal(await harness.read(endpoint, cluster, attribute), expected);
  }

  const [otherEndpoint] = bridge.deviceEndpointInstances[other.id];

  for (let cycle = 1; cycle <= 3; cycle++) {
    await t.test(`unshare and share cycle ${cycle}`, async () => {
      await bridge.disableDevice(light.id);

      for (const capabilityId of ['onoff', 'dim']) {
        assert.equal(light.listeners.get(capabilityId)?.size, 0, 'Unsharing must detach every source listener');
        assert.equal(other.listeners.get(capabilityId)?.size, 1, 'Other devices must stay subscribed');
      }

      assert.equal(bridge.deviceEndpoints[light.id], undefined);
      assert.equal(bridge.deviceEndpointInstances[light.id], undefined);
      assert.equal(bridge.deviceCapabilityInstances[light.id], undefined);

      // Source changes while unshared must not try to update a deleted endpoint.
      light.emit('onoff', false);
      light.emit('dim', 0.5);
      await bridge.disableDevice(light.id);
      await bridge.enableDevice(light.id);
      await bridge.enableDevice(light.id);

      for (const capabilityId of ['onoff', 'dim']) {
        assert.equal(light.listeners.get(capabilityId)?.size, 1, 'Sharing must attach exactly one fresh listener');
      }

      await reportAndRead(light, 'onoff', true, 'OnOff', 'onOff', true);
      await reportAndRead(light, 'dim', 1, 'LevelControl', 'currentLevel', 254);

      const otherValue = cycle % 2 === 1;
      await reportAndRead(other, 'onoff', otherValue, 'OnOff', 'onOff', otherValue);
      assert.equal([...bridge.deviceEndpointInstances[other.id]][0], otherEndpoint);
      assert.deepEqual(harness.errors, []);
    });
  }
});

test('unsharing waits for a Homey report already writing to Matter', { timeout: 15000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'light', class: 'light', capabilities: { onoff: { value: false }, dim: { value: 0.5 } },
  }]);
  t.after(async () => { await harness.close(); });
  const { bridge, devices: { light } } = harness;
  const number = harness.endpoint(light.id);

  // Let the listener enter Endpoint.set, then unshare before its transaction finishes.
  light.emit('onoff', true);
  await bridge.disableDevice(light.id);
  assert.deepEqual(harness.errors, []);
  assert.equal(light.listeners.get('onoff').size, 0);

  light.emit('onoff', false);
  await bridge.enableDevice(light.id);
  assert.equal(harness.endpoint(light.id), number);
  assert.equal(await harness.read(number, 'OnOff', 'onOff'), false);
  light.emit('onoff', true);
  await harness.expectReport(number, 'OnOff', 'onOff', true);
  assert.equal(await harness.read(number, 'OnOff', 'onOff'), true);
  assert.deepEqual(light.writes, []);
  assert.deepEqual(harness.errors, []);
});

test('a report during subscription sees an initialized endpoint when re-sharing', { timeout: 15000 }, async (t) => {
  const harness = await BridgeHarness.create([{
    id: 'light', class: 'light', capabilities: { onoff: { value: false } },
  }]);
  t.after(async () => { await harness.close(); });
  const { bridge, devices: { light } } = harness;
  await bridge.disableDevice(light.id);

  const subscribe = light.makeCapabilityInstance.bind(light);
  light.makeCapabilityInstance = (id, listener) => {
    const handle = subscribe(id, listener);
    light.emit(id, true);
    return handle;
  };

  await bridge.enableDevice(light.id);
  assert.equal(await harness.read(harness.endpoint(light.id), 'OnOff', 'onOff'), true);
  assert.deepEqual(harness.errors, []);
  assert.deepEqual(light.writes, []);
});
