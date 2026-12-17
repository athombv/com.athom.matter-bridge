import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { loadInitialState } from '../settings/startup.mjs';

test('settings wait for the SDK routes and bridge state during an update', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const errors = [
    new Error('App Not Running'),
    'App not running',
    new Error('App Not Ready'),
    new Error('Missing implementation for api endpoint "getState"'),
    new Error('Server Not Ready'),
  ];
  const states = [{ commissioned: null }, { commissioned: true }];
  const pending = loadInitialState(async () => {
    if (errors.length) {
      throw errors.shift();
    }
    return states.shift();
  });

  for (let second = 0; second < 6; second++) {
    await setImmediate();
    t.mock.timers.tick(1000);
  }
  assert.deepEqual(await pending, { commissioned: true });
});

test('settings accept an unpaired bridge immediately and surface unrelated failures', async () => {
  const state = await loadInitialState(() => { return { commissioned: false }; });
  assert.equal(state.commissioned, false);

  const error = new Error('Permission denied');
  await assert.rejects(loadInitialState(() => { throw error; }), error);
});

test('settings stop retrying if the app stays offline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = loadInitialState(() => { throw new Error('App Not Running'); });
  const failure = assert.rejects(pending, /reopen settings/);

  for (let second = 0; second < 30; second++) {
    t.mock.timers.tick(1000);
    await setImmediate();
  }
  await failure;
});
