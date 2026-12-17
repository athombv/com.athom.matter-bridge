import crypto from 'node:crypto';

import Homey from 'homey';
import PQueue from 'p-queue';
import { HomeyAPI } from 'homey-api';
import { MatterBridgeServer } from './MatterBridgeServer.mjs'
import { VacuumMapping } from './mappings/VacuumMapping.mjs';
import { InitialCommissioningServer } from './InitialCommissioningServer.mjs';

export default class MatterBridgeApp extends Homey.App {

  #selectionQueue = new PQueue({ concurrency: 1 });

  async onInit() {
    this.log('Starting Matter Bridge Server...');

    this.homey.on('cpuwarn', ({ count, limit }) => {
      this.log(`CPU Warning: ${count}/${limit}`);

      if (this.server) {
        if (this.__resumeQueueTimeout) return;

        this.log('Pausing Queues...');
        this.server.pauseQueue();

        this.__resumeQueueTimeout = setTimeout(() => {
          this.log('Resuming Queues...');
          clearTimeout(this.__resumeQueueTimeout);
          this.server.resumeQueue();
        }, 11000); // 11s
      }
    });

    this.api = await HomeyAPI.createAppAPI({
      homey: this.homey,
      // debug: (...props) => this.log(`[HomeyAPI]`, ...props),
    });

    await this.api.zones.connect();
    await this.api.zones.getZones();

    await this.api.drivers.connect();
    await this.api.drivers.getDrivers();

    await this.api.devices.connect();
    await this.api.devices.getDevices();

    // Leave new credentials in Matter.js storage. Retain customized settings on upgrade.
    let passcode = await this.homey.settings.get('passcode');
    const discriminator = await this.homey.settings.get('discriminator');

    if (passcode === InitialCommissioningServer.legacyPasscode) {
      await this.homey.settings.unset('passcode');
      passcode = undefined;
    }

    this.server = new MatterBridgeServer({
      api: this.api,
      debug: (...props) => this.log(`[MatterBridgeServer]`, ...props),
      deviceName: await this.getSetting('deviceName', 'Homey Matter Bridge'),
      vendorName: await this.getSetting('vendorName', 'Athom B.V.'),
      vendorId: await this.getSetting('vendorId', 65521),
      productName: await this.getSetting('productName', 'Homey Matter Bridge'),
      productId: await this.getSetting('productId', 32768),
      uniqueId: await this.getSetting('uniqueId', crypto.randomUUID()),
      serialNumber: await this.getSetting('serialNumber', crypto.randomUUID()),
      passcode: passcode ?? undefined,
      discriminator: discriminator ?? undefined,
      port: await this.getSetting('port', 5540),
      enabledDeviceIds: await this.getEnabledDeviceIds(),
      nativeVacuumIds: new Set(await this.homey.settings.get('nativeVacuumIds') ?? []),
      storageServiceLocation: '/userdata',
      releaseStaleStorageLock: true,
    });
    await this.server.start();
    this.homey.on('unload', async () => {
      await this.server.stop();
    });

    // If this is the first time, create a Timeline notification to guide the user to the settings page.
    const timelineNotificationWelcomeCreated = !(await this.homey.settings.get('timelineNotificationWelcomeCreated'));
    if (timelineNotificationWelcomeCreated) {
      await this.homey.notifications.createNotification({
        excerpt: 'Welcome to Matter Bridge! Visit the app\'s settings to get started.',
      });
      await this.homey.settings.set('timelineNotificationWelcomeCreated', true);
    }
  }

  // We save the default setting value, because if we need to change it later,
  // existing installations will keep using the value specified back then.
  async getSetting(key, defaultValue = null) {
    const value = await this.homey.settings.get(key);
    if (value === null || value === undefined) {
      await this.homey.settings.set(key, defaultValue);
      return defaultValue;
    }
    return value;
  }

  async getEnabledDeviceIds() {
    return new Set(await this.homey.settings.get('enabledDeviceIds') || []);
  }

  async onAPIGetState() {
    if (!this.server) {
      throw new Error('Server Not Ready');
    }

    return this.server.getState();
  }

  async onAPIGetDevices() {
    const enabledDeviceIds = await this.getEnabledDeviceIds();
    const devices = await this.api.devices.getDevices();

    const result = [];
    for (const device of Object.values(devices)) {
      if (device.flags.includes('matter')) continue; // Skip Matter devices
      if (MatterBridgeServer.isGroup(device) && (device.virtualClass || device.class) !== 'light') {
        continue;
      }

      const deviceObj = {
        id: device.id,
        name: device.name,
        iconUrl: device.iconObj?.url,
        iconOverride: device.iconOverride,
        isSelected: enabledDeviceIds.has(device.id),
      };
      const describeCapability = (id) => {
        return { id, title: device.capabilitiesObj[id].title ?? id.replaceAll('_', ' ') };
      };
      const describeSupport = (mode) => {
        const support = MatterBridgeServer.getDeviceSupport(device, mode);
        return {
          canShare: support.canShare,
          supportedCapabilities: support.supportedCapabilities.map(describeCapability),
          unsupportedCapabilities: support.unsupportedCapabilities.map(describeCapability),
        };
      };
      if (VacuumMapping.canChooseMode(device)) {
        deviceObj.vacuumMode = this.server.nativeVacuumIds.has(device.id) ? 'native' : 'socket';
        deviceObj.vacuumOptions = { socket: describeSupport('socket'), native: describeSupport('native') };
        deviceObj.support = deviceObj.vacuumOptions[deviceObj.vacuumMode];
      } else {
        deviceObj.support = describeSupport();
      }

      // Add Zone Name
      const zone = await device.getZone();
      deviceObj.zoneName = zone ? zone.name : null;

      result.push(deviceObj);
    }

    return result;
  }

  async onAPIStartPairing() {
    if (!this.server) throw new Error('Server Not Ready');
    return await this.server.startPairing();
  }

  async onAPIStopPairing() {
    if (!this.server) throw new Error('Server Not Ready');
    return await this.server.stopPairing();
  }

  async onAPIEnableDevice({ deviceId, vacuumMode }) {
    await this.#selectionQueue.add(async () => {
      const enabledDeviceIds = await this.getEnabledDeviceIds();

      if (enabledDeviceIds.has(deviceId)) {
        return;
      }

      await this.server.enableDevice(deviceId, vacuumMode);
      if (vacuumMode !== undefined) {
        await this.homey.settings.set('nativeVacuumIds', [...this.server.nativeVacuumIds]);
      }
      enabledDeviceIds.add(deviceId);
      await this.homey.settings.set('enabledDeviceIds', Array.from(enabledDeviceIds));
    });
  }

  async onAPIDisableDevice({ deviceId }) {
    await this.#selectionQueue.add(async () => {
      const enabledDeviceIds = await this.getEnabledDeviceIds();

      if (!enabledDeviceIds.has(deviceId)) {
        return;
      }

      await this.server.disableDevice(deviceId);
      enabledDeviceIds.delete(deviceId);
      await this.homey.settings.set('enabledDeviceIds', Array.from(enabledDeviceIds));
    });
  }

}
