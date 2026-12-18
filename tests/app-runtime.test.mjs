import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { Logger, LogLevel } from '@matter/main';
import { HomeyAPI } from 'homey-api';
import { MatterBridgeServer } from '../lib/MatterBridgeServer.mjs';

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'homey') {
      return { url: 'data:text/javascript,export default { App: class {} }', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { default: MatterBridgeApp } = await import('../lib/MatterBridgeApp.mjs');
hooks.deregister();

test('the installed app keeps Matter warnings and preserves debug logging for development', async (t) => {
  const debug = process.env.DEBUG;
  const level = Logger.level;
  t.after(() => {
    Logger.level = level;
    if (debug === undefined) {
      delete process.env.DEBUG;
    } else {
      process.env.DEBUG = debug;
    }
  });

  Logger.level = LogLevel.DEBUG;
  process.env.DEBUG = '1';
  await import('../app.mjs?debug');
  assert.equal(Logger.level, LogLevel.DEBUG);

  process.env.DEBUG = '0';
  await import('../app.mjs?installed');
  assert.equal(Logger.level, LogLevel.WARN);
});

test('CPU warnings pause the queue once per burst and unloading cancels the pending resume', async (t) => {
  const app = new MatterBridgeApp();
  app.homey = new EventEmitter();
  app.homey.settings = new Map([['timelineNotificationWelcomeCreated', true]]);
  app.log = () => {};
  const noop = async () => {};
  t.mock.method(HomeyAPI, 'createAppAPI', async () => {
    return {
      zones: { connect: noop, getZones: noop },
      drivers: { connect: noop, getDrivers: noop },
      devices: { connect: noop, getDevices: noop },
    };
  });
  t.mock.method(MatterBridgeServer.prototype, 'start', noop);
  t.mock.method(MatterBridgeServer.prototype, 'stop', noop);
  await app.onInit();

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  app.server.pauseQueue = () => { calls.push('pause'); };
  app.server.resumeQueue = () => { calls.push('resume'); };
  app.homey.emit('cpuwarn', { count: 1, limit: 12 });
  t.mock.timers.tick(10000);
  app.homey.emit('cpuwarn', { count: 2, limit: 12 });
  assert.deepEqual(calls, ['pause']);
  t.mock.timers.tick(1000);
  assert.deepEqual(calls, ['pause', 'resume']);

  app.homey.emit('cpuwarn', { count: 1, limit: 12 });
  assert.deepEqual(calls, ['pause', 'resume', 'pause']);
  app.homey.emit('unload');
  t.mock.timers.tick(11000);
  assert.deepEqual(calls, ['pause', 'resume', 'pause']);
});
