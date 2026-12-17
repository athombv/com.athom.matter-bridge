import assert from 'node:assert/strict';
import test from 'node:test';
import fixtureApi from './fixtures/homey-app/api.js';

test('fixture polling waits for SDK registration and returns only the paired device', async () => {
  const devices = [{
    getData() { return { id: 'existing' }; },
    snapshot() { return { initialized: true, values: { onoff: false } }; },
  }];
  const homey = {
    drivers: {
      getDriver(profile) {
        assert.equal(profile, 'light');
        return { getDevices() { return devices; } };
      },
    },
  };
  const request = { homey, params: { profile: 'light', id: 'new' } };
  assert.deepEqual(await fixtureApi.getDevice(request), { initialized: false });

  const snapshot = { initialized: false, values: {} };
  devices.push({
    getData() { return { id: 'new' }; },
    snapshot() { return snapshot; },
  });
  assert.equal(await fixtureApi.getDevice(request), snapshot);

  snapshot.initialized = true;
  snapshot.values.onoff = true;
  assert.equal(await fixtureApi.getDevice(request), snapshot);
});
