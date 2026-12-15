import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BridgeHarness } from './mappings/BridgeHarness.mjs';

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
