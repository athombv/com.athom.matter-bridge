import { CapabilityGroups } from './mappings/CapabilityGroups.mjs';
import { FanMapping } from './mappings/FanMapping.mjs';
import { PowerTelemetry } from './mappings/PowerTelemetry.mjs';
import { HomeyTransitions } from './mappings/HomeyTransitions.mjs';
import { ScenesManagementServer } from '@matter/main/behaviors/scenes-management';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import PQueue from 'p-queue';
import { runInMicrotask } from './runInMicrotask.mjs';
import { Bytes, Endpoint, Environment, Lifecycle, Millis, StorageManager, StorageService, ServerNode, ServerNodeStore, VendorId } from '@matter/main';
import { BridgedNodeEndpoint } from '@matter/main/endpoints/bridged-node';
import { BridgeCommissioningServer } from './BridgeCommissioningServer.mjs';
import { InitialCommissioningServer } from './InitialCommissioningServer.mjs';

import { ElectricalPowerMeasurement } from '@matter/main/clusters/electrical-power-measurement';
import { AirQuality } from '@matter/main/clusters/air-quality';
import { ConcentrationMeasurement } from '@matter/main/clusters/concentration-measurement';
import { Thermostat } from '@matter/main/clusters/thermostat';
import { ColorControl } from '@matter/main/clusters/color-control';
import { SmokeCoAlarm } from '@matter/main/clusters/smoke-co-alarm';
import { OccupancySensing } from '@matter/main/clusters/occupancy-sensing';
import { WindowCovering } from '@matter/main/clusters/window-covering';
import { DoorLock } from '@matter/main/clusters/door-lock';
import { AggregatorEndpoint } from '@matter/main/endpoints/aggregator';
import { OnOffPlugInUnitDevice } from '@matter/main/devices/on-off-plug-in-unit';
import { OnOffLightDevice } from '@matter/main/devices/on-off-light';
import { DimmableLightDevice } from '@matter/main/devices/dimmable-light';
import { ColorTemperatureLightDevice } from '@matter/main/devices/color-temperature-light';
import { ExtendedColorLightDevice } from '@matter/main/devices/extended-color-light';
import { TemperatureSensorDevice } from '@matter/main/devices/temperature-sensor';
import { HumiditySensorDevice } from '@matter/main/devices/humidity-sensor';
import { ThermostatDevice } from '@matter/main/devices/thermostat';
import { RoomAirConditionerDevice } from '@matter/main/devices/room-air-conditioner';
import { SmokeCoAlarmDevice } from '@matter/main/devices/smoke-co-alarm';
import { AirQualitySensorDevice } from '@matter/main/devices/air-quality-sensor';
import { ElectricalSensorEndpoint } from '@matter/main/endpoints/electrical-sensor';
import { PowerTopologyServer } from '@matter/main/behaviors/power-topology';
import { OccupancySensorDevice } from '@matter/main/devices/occupancy-sensor';
import { ContactSensorDevice } from '@matter/main/devices/contact-sensor';
import { WaterLeakDetectorDevice } from '@matter/main/devices/water-leak-detector';
import { WindowCoveringDevice } from '@matter/main/devices/window-covering';
import { DoorLockDevice } from '@matter/main/devices/door-lock';
import { LightSensorDevice } from '@matter/main/devices/light-sensor';
import { OnOffServer } from '@matter/main/behaviors/on-off';
import { LevelControlServer } from '@matter/main/behaviors/level-control';
import { ColorControlServer, hsvToXy, xyToHsv } from '@matter/main/behaviors/color-control';
import { DescriptorServer } from '@matter/main/behaviors/descriptor';
import { TemperatureMeasurementServer } from '@matter/main/behaviors/temperature-measurement';
import { RelativeHumidityMeasurementServer } from '@matter/main/behaviors/relative-humidity-measurement';
import { CarbonMonoxideConcentrationMeasurementServer } from '@matter/main/behaviors/carbon-monoxide-concentration-measurement';
import { CarbonDioxideConcentrationMeasurementServer } from '@matter/main/behaviors/carbon-dioxide-concentration-measurement';
import { Pm1ConcentrationMeasurementServer } from '@matter/main/behaviors/pm1-concentration-measurement';
import { Pm10ConcentrationMeasurementServer } from '@matter/main/behaviors/pm10-concentration-measurement';
import { Pm25ConcentrationMeasurementServer } from '@matter/main/behaviors/pm25-concentration-measurement';
import { SmokeCoAlarmServer } from '@matter/main/behaviors/smoke-co-alarm';
import { ElectricalPowerMeasurementServer } from '@matter/main/behaviors/electrical-power-measurement';
import { ThermostatServer } from '@matter/main/behaviors/thermostat';
import { BooleanStateServer } from '@matter/main/behaviors/boolean-state';
import { WindowCoveringServer } from '@matter/main/behaviors/window-covering';
import { DoorLockServer } from '@matter/main/behaviors/door-lock';
import { OccupancySensingServer } from '@matter/main/behaviors/occupancy-sensing';
import { MeasurementType, Status, StatusResponseError } from '@matter/main/types';

export class MatterBridgeServer {
  // Homey exposes normalized color temperature without physical limits. Use Homey OS's fallback.
  static #minColorTemperatureMireds = 153;
  static #maxColorTemperatureMireds = 400;

  // Homey values may be null; these Matter mappings require a known boolean to report reachability.
  static #capabilitiesRequiringKnownBoolean = [
    'onoff', 'alarm_motion', 'alarm_occupancy', 'alarm_contact', 'alarm_smoke', 'alarm_water', 'alarm_battery',
  ];

  // Matter uses hundredths of a degree Celsius. Homey's API uses the unit of each capability.
  static #matterTemperature(capability, value) {
    if (typeof value !== 'number') {
      return null;
    }

    const celsius = capability?.units === '°F' ? (value - 32) / 1.8 : value;
    return Math.round(celsius * 100);
  }

  static #homeyTemperature(capability, value) {
    if (capability?.units === '°F') {
      // One Matter unit is 18 thousandths of a degree Fahrenheit. Leave driver rounding to Homey OS.
      return (value * 18 + 32000) / 1000;
    }

    return value / 100;
  }

  static isGroup(device) {
    return device.driverId === 'homey:virtualdrivergroup:driver';
  }

  static getDeviceSupport(device) {
    const supported = new Set();

    for (const group of CapabilityGroups.forDevice(device)) {
      const support = MatterBridgeServer.#getGroupSupport(group.device);

      for (const id of support.supportedCapabilities) {
        supported.add(group.ids[id]);
      }
    }

    const supportedCapabilities = [];
    const unsupportedCapabilities = [];

    for (const id of Object.keys(device.capabilitiesObj ?? {})) {
      if (supported.has(id)) {
        supportedCapabilities.push(id);
      } else {
        unsupportedCapabilities.push(id);
      }
    }

    return { canShare: supported.size > 0, supportedCapabilities, unsupportedCapabilities };
  }

  static #getGroupSupport(device) {
    const capabilities = device.capabilitiesObj ?? {};
    const deviceClass = device.virtualClass || device.class;
    const candidates = new Set([
      'measure_temperature', 'measure_humidity', 'measure_co', 'measure_co2', 'measure_pm1', 'measure_pm10',
      'measure_pm25', 'measure_luminance', 'alarm_motion', 'alarm_occupancy', 'alarm_contact',
      'alarm_smoke', 'alarm_water', 'measure_power', 'measure_voltage', 'measure_current',
      'measure_battery', 'alarm_battery',
      PowerTelemetry.importedCapability(capabilities), 'meter_power.exported',
    ]);

    switch (deviceClass) {
      case 'fan': {
        candidates.add('onoff');
        const speed = FanMapping.speedCapability(capabilities);

        if (speed) {
          candidates.add(speed.id);
        }
        break;
      }
      case 'socket': {
        candidates.add('onoff');
        candidates.add('measure_power');
        break;
      }
      case 'light': {
        candidates.add('onoff');
        candidates.add('dim');
        const hasColor = capabilities.light_hue && capabilities.light_saturation;
        const incompleteColor = !hasColor && (capabilities.light_hue || capabilities.light_saturation);

        if (hasColor) {
          candidates.add('light_hue');
          candidates.add('light_saturation');
        }
        if (!incompleteColor) {
          candidates.add('light_temperature');
        }
        if (hasColor && capabilities.light_temperature) {
          candidates.add('light_mode');
        }
        break;
      }
      case 'thermostat':
      case 'heatpump':
      case 'heater':
      case 'airconditioning': {
        const mode = capabilities.thermostat_mode;
        const modes = mode?.values?.map((value) => {
          return value.id;
        }) ?? [];
        const heating = !mode || modes.includes('heat');
        const cooling = modes.includes('cool');
        const hasSupportedMode = heating || cooling || modes.includes('off') || modes.includes('auto');

        if (!hasSupportedMode) {
          candidates.clear();
          break;
        }
        candidates.add('thermostat_mode');
        if (heating) {
          candidates.add('target_temperature');
        }
        if (cooling) {
          candidates.add(capabilities['target_temperature.cool'] ? 'target_temperature.cool' : 'target_temperature');
        }
        if (deviceClass === 'airconditioning') {
          candidates.add('onoff');
        }
        break;
      }
      case 'lock': {
        candidates.add('locked');
        break;
      }
      case 'windowcoverings':
      case 'blinds':
      case 'shutterblinds':
      case 'curtain': {
        candidates.add(capabilities.windowcoverings_set ? 'windowcoverings_set' : 'windowcoverings_state');
        if (capabilities.windowcoverings_set && capabilities.windowcoverings_state) {
          candidates.add('windowcoverings_state');
        }
        break;
      }
      default: {
        candidates.add('onoff');
      }
    }

    const supportedCapabilities = [];
    const unsupportedCapabilities = [];

    for (const id of Object.keys(capabilities)) {
      if (candidates.has(id)) {
        supportedCapabilities.push(id);
      } else {
        unsupportedCapabilities.push(id);
      }
    }

    return { canShare: supportedCapabilities.length > 0, supportedCapabilities, unsupportedCapabilities };
  }

  constructor({
    api,
    debug,
    deviceName = null,
    vendorName = null,
    vendorId = null,
    productName = null,
    productId = null,
    uniqueId = null,
    serialNumber = null,
    passcode = -1,
    discriminator = -1,
    port = 5540,
    storageServiceLocation = join(homedir(), '.matter-bridge'),
    enabledDeviceIds = new Set(),
    releaseStaleStorageLock = false,
  }) {
    this.api = api;
    this.debug = debug;

    this.__queue = new PQueue({ concurrency: 1 });
    this.pairingQueue = new PQueue({ concurrency: 1 });

    this.deviceName = deviceName;
    this.vendorName = vendorName;
    this.vendorId = vendorId;
    this.productName = productName;
    this.productId = productId;
    this.uniqueId = uniqueId;
    this.serialNumber = serialNumber;
    this.passcode = passcode;
    this.discriminator = discriminator;
    this.port = port;

    this.enabledDeviceIds = enabledDeviceIds;
    this.storageServiceLocation = storageServiceLocation;
    this.releaseStaleStorageLock = releaseStaleStorageLock;

    this.serverNode = null;
    this.aggregatorEndpoint = null;
    this.deviceEndpoints = {
      // [deviceId]: Endpoint
    };
    this.deviceCapabilityInstances = {
      // [deviceId]: {
      //   [capabilityId]: CapabilityInstance
      // }
    };
    this.deviceEndpointInstances = {
      // [deviceId]: Set()
    };

    // Set storage location
    this.environment = Environment.default;

    this.environment.vars.set('storage.path', storageServiceLocation);
    this.storageService = this.environment.get(StorageService);
  }

  async getState() {
    let pairing = null;
    if (this.serverNode?.lifecycle.isOnline) {
      pairing = await this.serverNode.act((agent) => {
        return agent.get(BridgeCommissioningServer).getLocalPairing();
      });
    }
    const commissioned = this.serverNode?.lifecycle?.isCommissioned ?? null;
    return {
      commissioned,
      qrPairingCode: commissioned
        ? null
        : (this.serverNode?.state?.commissioning?.pairingCodes?.qrPairingCode ?? null),
      manualPairingCode: commissioned
        ? null
        : (this.serverNode?.state?.commissioning?.pairingCodes?.manualPairingCode ?? null),
      pairing,
    };
  }

  async startPairing() {
    return await this.pairingQueue.add(async () => {
      if (!this.serverNode?.lifecycle.isOnline) {
        throw new Error('Server Not Ready');
      }
      await this.serverNode.act(async (agent) => {
        await agent.get(BridgeCommissioningServer).startLocalPairing();
      });
      return await this.getState();
    });
  }

  async stopPairing() {
    return await this.pairingQueue.add(async () => {
      if (!this.serverNode?.lifecycle.isOnline) {
        throw new Error('Server Not Ready');
      }
      await this.serverNode.act(async (agent) => {
        await agent.get(BridgeCommissioningServer).stopLocalPairing();
      });
      return await this.getState();
    });
  }

  async stop() {
    await this.pairingQueue.onIdle();
    if (this.onDeviceDelete) {
      this.api.devices.off('device.delete', this.onDeviceDelete);
    }
    if (this.onDeviceUpdate) {
      this.api.devices.off('device.update', this.onDeviceUpdate);
    }
    this.__queue.start();
    await this.__queue.onIdle();
    const errors = [];
    for (const deviceId of Object.keys(this.deviceCapabilityInstances)) {
      const failures = await this.#unsubscribeDevice(deviceId);
      errors.push(...failures);
    }
    if (this.serverNode) {
      try {
        await this.serverNode.close();
        this.serverNode = null;
        this.deviceEndpoints = {};
        this.deviceEndpointInstances = {};
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, 'Failed to clean up Matter bridge resources');
    }
  }

  async start() {
    if (this.serverNode) {
      throw new Error('Already Started Server');
    }

    // Homey guarantees a single app instance. After a container restart the stale PID
    // may identify an unrelated process, preventing Matter.js from reclaiming its lock.
    if (this.releaseStaleStorageLock) {
      const directory = join(this.storageServiceLocation, this.uniqueId);
      for (const file of ['matter.lock', 'matter.pid']) {
        await rm(join(directory, file), { force: true });
      }
    }

    // Create the Server
    this.serverNode = await ServerNode.create(
      ServerNode.RootEndpoint.with(InitialCommissioningServer, BridgeCommissioningServer),
      {
        id: this.uniqueId,
        network: {
          port: this.port,
        },
        commissioning: {
          passcode: this.passcode,
          discriminator: this.discriminator,
        },
        productDescription: {
          name: this.deviceName,
          deviceType: AggregatorEndpoint.deviceType,
        },
        basicInformation: {
          vendorName: MatterBridgeServer.#ellipsizeString(this.vendorName),
          vendorId: VendorId(this.vendorId),
          nodeLabel: MatterBridgeServer.#ellipsizeString(this.productName),
          productName: MatterBridgeServer.#ellipsizeString(this.productName),
          productLabel: MatterBridgeServer.#ellipsizeString(this.productName),
          productId: this.productId,
          serialNumber: MatterBridgeServer.#ellipsizeString(this.serialNumber),
          uniqueId: MatterBridgeServer.#ellipsizeString(this.uniqueId),
        },
      },
    );

    // Create an Aggregator Endpoint and start the Server
    this.aggregatorEndpoint = new Endpoint(AggregatorEndpoint, {
      id: 'aggregator',
    });
    await this.serverNode.add(this.aggregatorEndpoint);

    // Get all Homey Drivers
    await this.api.drivers.connect();
    await this.api.drivers.getDrivers();

    await this.api.devices.connect();
    this.onDeviceDelete = (device) => {
      this.enabledDeviceIds.delete(device.id);
      runInMicrotask(async () => {
        await this.__uninitEndpoint(device.id, { permanent: true });
      }).catch((err) => {
        this.debug(`Error uninitializing device ${device.id} on delete`, err);
      });
    };
    this.api.devices.on('device.delete', this.onDeviceDelete);

    const devices = await this.api.devices.getDevices({ $cache: false });
    const mappings = await this.#restoreDeviceList(devices);

    // A previous device may become ready while later devices are still starting.
    this.onDeviceUpdate = (device) => {
      if (!this.enabledDeviceIds.has(device.id)) {
        return;
      }

      this.__queue.add(async () => {
        const endpoint = this.deviceEndpoints[device.id];

        if (!this.enabledDeviceIds.has(device.id) || !endpoint) {
          return;
        }

        const nodeLabel = MatterBridgeServer.#ellipsizeString(device.name);

        if (endpoint.state.bridgedDeviceBasicInformation.nodeLabel !== nodeLabel) {
          await endpoint.set({ bridgedDeviceBasicInformation: { nodeLabel } });
        }

        await this.#updateDeviceReachability(device);
      }).catch((err) => {
        this.debug(`Error updating device information for ${device.id}`, err);
      });

      const parent = this.deviceEndpoints[device.id];
      const awaitingDevice = parent && (!this.deviceEndpointInstances[device.id] || this.#deferred.has(parent));
      if (device.ready === true && awaitingDevice) {
        this.debug(`Device ${device.name} (${device.id}) became ready`);
        this.__initDevice(device).catch((err) => {
          this.debug(`Error initializing device ${device.id} on ready:`, err);
        });
      }
    };
    this.api.devices.on('device.update', this.onDeviceUpdate);

    // Initialize all Devices
    for (const device of Object.values(devices)) {
      if (!this.enabledDeviceIds.has(device.id)) {
        continue;
      }
      const mapping = mappings.get(device.id);
      await this.__initEndpoint(device, mapping).catch((err) => {
        this.debug(`Error initializing endpoint for device ${device.id} during startup`, err);
      });

      if ((device.ready === true || mapping) && this.enabledDeviceIds.has(device.id)) {
        await this.__initDevice(device, mapping).catch((err) => {
          this.debug(`Error initializing device ${device.id} during startup`, err);
        });
      }
    }

    // Finish any readiness updates queued alongside the last device.
    await this.__queue.onIdle();
    await this.serverNode.start();
    this.debug('Matter Bridge Server has started.');
  }

  async enableDevice(deviceId) {
    if (this.enabledDeviceIds.has(deviceId)) {
      return;
    }

    // Subscriptions were detached while unshared, so the cached device can be stale.
    const device = await this.api.devices.getDevice({ id: deviceId, $cache: false });
    if (!device) {
      throw new Error(`Device with ID ${deviceId} not found`);
    }

    if (!MatterBridgeServer.getDeviceSupport(device).canShare) {
      throw new Error('This device has no capabilities supported by Matter Bridge.');
    }

    this.enabledDeviceIds.add(deviceId);

    try {
      await this.__initEndpoint(device);

      if (device.ready === true) {
        await this.__initDevice(device);
      }
    } catch (error) {
      this.enabledDeviceIds.delete(deviceId);
      await this.__uninitEndpoint(deviceId).catch((cleanupError) => {
        this.debug(`Error cleaning up failed selection ${deviceId}`, cleanupError);
      });
      throw error;
    }
  }

  async disableDevice(deviceId) {
    if (!this.enabledDeviceIds.has(deviceId)) {
      return;
    }

    const device = await this.api.devices.getDevice({ id: deviceId });
    if (!device) {
      throw new Error(`Device with ID ${deviceId} not found`);
    }

    this.enabledDeviceIds.delete(deviceId);

    try {
      await this.__uninitEndpoint(deviceId);
    } catch (err) {
      if (this.deviceEndpoints[deviceId]) {
        // The endpoint is still present. Keep the selection so removal can be retried.
        this.enabledDeviceIds.add(deviceId);
        throw err;
      }
      this.debug(`Error uninitializing endpoint for device ${device.id} on disable`, err);
    }
  }

  async __initEndpoint(device, mapping) {
    return await this.__queue.add(async () => {
      if (this.deviceEndpoints[device.id]) {
        throw new Error(`Endpoint cleanup incomplete for device ${device.id}`);
      }
      this.debug(`Initializing Endpoint for ${device.name} (${device.id})`);

      // A late driver must not prevent restoration of a selected device.
      let driver;
      if (device.ready || !mapping?.vendorName) {
        try {
          driver = await device.getDriver();
        } catch (error) {
          this.debug(`Driver metadata unavailable for ${device.id}`, error);
        }
      }

      // Create a Matter Endpoint
      this.deviceEndpoints[device.id] = new Endpoint(BridgedNodeEndpoint, {
        id: device.id,
        bridgedDeviceBasicInformation: {
          nodeLabel: MatterBridgeServer.#ellipsizeString(device.name),
          reachable: false,
          vendorName: MatterBridgeServer.#ellipsizeString(driver?.ownerName ?? mapping?.vendorName ?? 'Unknown'),
          productName: MatterBridgeServer.#ellipsizeString(driver?.name ?? mapping?.productName ?? 'Unknown'),
          serialNumber: MatterBridgeServer.#ellipsizeString(device.id.replaceAll('-', '')), // Max length is 32, so if we remove the dashes from the UUIDv4, it fits!
        },
      });
      await this.aggregatorEndpoint.add(this.deviceEndpoints[device.id]);

      // The current Homey name takes precedence over any restored Matter label.
      await this.deviceEndpoints[device.id].set({
        bridgedDeviceBasicInformation: {
          nodeLabel: MatterBridgeServer.#ellipsizeString(device.name),
          reachable: false,
        },
      });
    });
  }

  #deferred = new WeakMap();

  async __initDevice(device, previous) {
    return await this.__queue.add(async () => {
      const deviceEndpoint = this.deviceEndpoints[device.id];
      if (!deviceEndpoint || !this.enabledDeviceIds.has(device.id)) {
        return;
      }

      const deferred = this.#deferred.get(deviceEndpoint);
      if (this.deviceEndpointInstances[device.id] && !deferred) {
        return;
      }

      // Publish the old structure before the controller reconnects. Bind the
      // actual Homey device only once its capabilities are available again.
      if (device.ready !== true) {
        if (previous && !deferred) {
          await this.#restorePendingDevice(device, deviceEndpoint, previous);
        }
        return;
      }

      const definition = CapabilityGroups.definition(device);
      const saved = deferred?.previous ?? previous;
      const unchanged = isDeepStrictEqual(definition, saved?.definition);
      let sourceUpdates;
      if (deferred?.updates && unchanged) {
        deferred.source.live = device;
        sourceUpdates = deferred.updates;
      } else {
        // A real capability change supersedes the saved mapping. Close only
        // the placeholders, retaining their endpoint number reservations.
        if (deferred) {
          for (const child of this.deviceEndpointInstances[device.id] ?? []) {
            await child.close();
          }
          delete this.deviceEndpointInstances[device.id];
        }
        sourceUpdates = await this.#buildEndpoints(device, deviceEndpoint);
      }
      this.#deferred.delete(deviceEndpoint);

      // Subscribe only after all endpoint behaviors are ready. Homey can report immediately.
      const instances = {};
      const pending = new Set();
      this.deviceCapabilityInstances[device.id] = instances;
      this.#pendingReports.set(instances, pending);
      let initializing = true;

      for (const [capabilityId, update] of sourceUpdates) {
        instances[capabilityId] = device.makeCapabilityInstance(capabilityId, (value) => {
          const report = runInMicrotask(async () => {
            try {
              if (this.deviceCapabilityInstances[device.id] !== instances) {
                return;
              }

              await update(value);
              if (!initializing && this.deviceCapabilityInstances[device.id] === instances) {
                await this.#updateDeviceReachability(device);
              }
            } catch (error) {
              this.debug(
                `Error in capability instance callback for device ${device.id} capability ${capabilityId}`,
                error,
              );
            } finally {
              pending.delete(report);
            }
          });

          pending.add(report);
        });
      }

      const refreshFromHomey = async () => {
        initializing = true;
        try {
          const initialValues = await this.#initialGroupValues(device);
          for (const [capabilityId, update] of sourceUpdates) {
            const value = device.capabilitiesObj[capabilityId].value;
            await update(value ?? initialValues[capabilityId] ?? null);
          }
        } finally {
          initializing = false;
        }
        await this.#updateDeviceReachability(device);
      };

      // Losing the last fabric resets Matter's behaviors in place. Homey keeps
      // its subscriptions, so unchanged readings will not be reported again.
      deviceEndpoint.lifecycle.reset.on(() => {
        // Deleting an endpoint also emits reset, after its subscriptions are gone.
        if (!this.deviceCapabilityInstances[device.id]) {
          return;
        }
        this.serverNode.lifecycle.online.once(async () => {
          if (this.deviceEndpoints[device.id] !== deviceEndpoint || !this.deviceCapabilityInstances[device.id]) {
            return;
          }

          try {
            await refreshFromHomey();
          } catch (error) {
            this.debug(`Error restoring device ${device.id} after Matter reset`, error);
          }
        });
      });
      await refreshFromHomey();

      // Store alongside the parent's identity so permanent deletion erases both.
      const { vendorName, productName } = deviceEndpoint.state.bridgedDeviceBasicInformation;
      if (!unchanged || vendorName !== saved?.vendorName || productName !== saved?.productName) {
        const store = this.serverNode.env.get(ServerNodeStore).storeForEndpoint(deviceEndpoint);
        await store.set({ homeyMapping: { definition, vendorName, productName } });
      }
    });
  }

  async #restorePendingDevice(device, parent, previous) {
    const { definition } = previous;
    const source = {
      id: device.id,
      class: definition.class,
      driverId: definition.driverId,
      get capabilitiesObj() {
        return this.live?.capabilitiesObj ?? definition.capabilitiesObj;
      },
      get ready() {
        return this.live?.ready === true;
      },
      async setCapabilityValue(write) {
        return await this.live.setCapabilityValue(write);
      },
    };

    // A ready event can arrive while a later channel is still being added.
    const pending = { source, previous };
    this.#deferred.set(parent, pending);
    pending.updates = await this.#buildEndpoints(source, parent);
  }

  async #buildEndpoints(device, deviceEndpoint) {
    const sourceUpdates = new Map();
    const makeCapabilityInstance = (capabilityId, callback) => {
      if (!device.capabilitiesObj?.[capabilityId] || sourceUpdates.has(capabilityId)) {
        return;
      }

      // Non-nullable Matter attributes retain their last value while the device is unreachable.
      const requiresBoolean = MatterBridgeServer.#capabilitiesRequiringKnownBoolean.includes(capabilityId.split('.')[0]);
      sourceUpdates.set(capabilityId, async (value) => {
        if (!requiresBoolean || typeof value === 'boolean') {
          await callback(value);
        }
      });
    };

    const registerEndpoint = async (endpoint) => {
      this.deviceEndpointInstances[device.id] =
        this.deviceEndpointInstances[device.id] || new Set();
      this.deviceEndpointInstances[device.id].add(endpoint);

      // Tags are additive metadata; endpoint IDs and stored numbers remain the identity.
      // A vendor label disambiguates channels beyond the standard number namespace's 0–30.
      const ordinal = this.deviceEndpointInstances[device.id].size - 1;
      endpoint.behaviors.require(DescriptorServer.with('TagList'), {
        tagList: [
          { mfgCode: null, namespaceId: 7, tag: Math.min(ordinal, 30) },
          { mfgCode: VendorId(this.vendorId), namespaceId: 7, tag: 0, label: endpoint.id.slice(0, 64) },
        ],
      });
      await deviceEndpoint.add(endpoint);
    };

    for (const group of CapabilityGroups.forDevice(device)) {
      const subscriptions = {};
      const subscribe = (id, callback) => {
        const sourceId = group.ids[id];

        if (!sourceId) {
          return;
        }
        subscriptions[id] = true;
        makeCapabilityInstance(sourceId, callback);
      };
      const endpointId = (id) => {
        return group.suffix ? `channel:${encodeURIComponent(group.suffix)}:${id}` : id;
      };

      await this.#addCapabilityGroup({
        device: group.device,
        parent: deviceEndpoint,
        registerEndpoint,
        makeCapabilityInstance: subscribe,
        subscriptions,
        endpointId,
      });
    }

    return sourceUpdates;
  }

  async #addCapabilityGroup({ device, parent, registerEndpoint, makeCapabilityInstance, subscriptions, endpointId }) {
    class HomeyScenesManagementServer extends ScenesManagementServer {
      async recallScene(request) {
        this.internal.sourceError = undefined;
        await super.recallScene(request);

        // Matter.js logs and swallows apply-callback failures. Preserve the source error so the
        // controller cannot report a successful recall when the physical device rejected it.
        const error = this.internal.sourceError;
        this.internal.sourceError = undefined;

        if (error) {
          throw error;
        }
      }

      implementScenes(behavior, fallback) {
        const cluster = behavior.type.id;

        super.implementScenes(behavior, async function applySourceScene(values, durationMs) {
          const writes = {};

          if (cluster === 'onOff' && values.onOff !== undefined) {
            writes.onoff = values.onOff;
          } else if (cluster === 'levelControl' && values.currentLevel !== undefined) {
            writes.dim = MatterBridgeServer.#scaleNumber(values.currentLevel, 1, 254, 0, 1);
          } else if (cluster === 'colorControl') {
            const mode = values.enhancedColorMode ?? this.state.enhancedColorMode;
            const temperatureMode = mode === ColorControl.EnhancedColorMode.ColorTemperatureMireds;
            writes.light_mode = temperatureMode ? 'temperature' : 'color';

            if (temperatureMode && values.colorTemperatureMireds !== undefined) {
              writes.light_temperature = MatterBridgeServer.#scaleNumber(
                values.colorTemperatureMireds, MatterBridgeServer.#minColorTemperatureMireds,
                MatterBridgeServer.#maxColorTemperatureMireds, 0, 1,
              );
            } else if (mode === ColorControl.ColorMode.CurrentXAndCurrentY) {
              const [hue, saturation] = xyToHsv(
                (values.currentX ?? this.state.currentX) / 65536,
                (values.currentY ?? this.state.currentY) / 65536,
              );
              writes.light_hue = hue / 360;
              writes.light_saturation = saturation;
            } else if (values.currentSaturation !== undefined) {
              writes.light_saturation = values.currentSaturation / 254;
            }
          } else if (cluster !== 'onOff' && cluster !== 'levelControl') {
            return await fallback.call(this, values, durationMs);
          }

          this.internal.transitions?.stop();
          try {
            await MatterBridgeServer.#setSupportedCapabilities(device, writes, durationMs);
          } catch (error) {
            this.agent.get(ScenesManagementServer).internal.sourceError ??= error;
            throw error;
          }
        });
      }
    }

    class HomeyOnOffServer extends OnOffServer.with('Lighting') {
      initialize() {
        super.initialize();
        this.agent.maybeGet(ScenesManagementServer)?.implementScenes(this, () => {});
        this.reactTo(this.events.onOff$Changed, this.sourceOnOffChanged);
      }

      async on() {
        await this.writeSourceOnOff(true);
        await super.on();
        // Keep the SDK's timer/scene bookkeeping, but publish only confirmed source state.
        this.state.onOff = this.sourceOnOff;
      }

      async off() {
        await this.writeSourceOnOff(false);
        await super.off();
        this.state.onOff = this.sourceOnOff;
      }

      get sourceOnOff() {
        return device.capabilitiesObj.onoff.value ?? false;
      }

      async writeSourceOnOff(value) {
        await device.setCapabilityValue({ capabilityId: 'onoff', value });
      }

      sourceOnOffChanged(value) {
        // Local Homey changes and scene recalls must cancel timers just like Matter commands.
        if (value) {
          super.on();
        } else {
          super.off();
        }
      }

      // A tick can be waiting for the OnOff lock when Homey cancels or replaces
      // the countdown. A periodic reactor discards ticks from the previous run.
      get timedOnTimer() {
        this.internal.timedOnTimer ??= this.periodicReactorTimer(
          'Timed on', Millis(100), this.countDownOnTime, { lock: true },
        );
        return this.internal.timedOnTimer;
      }

      async countDownOnTime() {
        const remaining = this.state.onTime ?? 0;
        // OnTime is in deciseconds. Zero cancels the timer and 0xffff holds indefinitely.
        if (remaining === 0 || remaining === 0xffff) {
          this.timedOnTimer.stop();
          return;
        }
        if (remaining === 1) {
          this.timedOnTimer.stop();
          this.state.offWaitTime = 0;
          await this.off();
        }
        this.state.onTime = remaining - 1;
      }

      async onWithTimedOff(request) {
        const timers = ['timedOnTimer', 'delayedOffTimer'].map((name) => {
          return { name, wasRunning: this.internal[name]?.isRunning ?? false };
        });

        try {
          await super.onWithTimedOff(request);
        } catch (error) {
          // Attribute changes roll back with the failed command; timer side effects do not.
          // Retain an earlier successful countdown, but never arm one for a rejected command.
          for (const { name, wasRunning } of timers) {
            if (wasRunning) {
              this.internal[name].start();
            } else {
              this.internal[name]?.stop();
            }
          }
          throw error;
        }
      }
    }

    // Add Matter Behaviors based on the device class and capabilities
    const deviceClass = device.virtualClass || device.class;
    switch (deviceClass) {
      case 'socket': {
        const endpointServers = [];
        const endpointProperties = {
          id: endpointId('main'),
        };

        if (device.capabilitiesObj?.onoff) {
          endpointServers.push(HomeyOnOffServer);
          endpointProperties.onOff = {
            onOff: device.capabilitiesObj?.onoff?.value ?? false,
          };

          makeCapabilityInstance('onoff', async (value) => {
            await endpoint.set({
              onOff: {
                onOff: value ?? false,
              },
            });
          });
        }

        if (device.capabilitiesObj?.measure_power) {
          endpointServers.push(ElectricalPowerMeasurementServer.with('AlternatingCurrent', 'DirectCurrent'));
          endpointProperties.electricalPowerMeasurement = {
            powerMode: ElectricalPowerMeasurement.PowerMode.Unknown,
            numberOfMeasurementTypes: 1,
            accuracy: [
              {
                measurementType: MeasurementType.ActivePower, // mW
                measured: true,
                minMeasuredValue: Number.MIN_SAFE_INTEGER,
                maxMeasuredValue: Number.MAX_SAFE_INTEGER,
                accuracyRanges: [
                  {
                    rangeMin: Number.MIN_SAFE_INTEGER,
                    rangeMax: Number.MAX_SAFE_INTEGER,
                    fixedMax: 1,
                  },
                ],
              },
            ],
            activePower:
              typeof device.capabilitiesObj?.measure_power?.value === 'number'
                ? Math.round(device.capabilitiesObj.measure_power.value * 1000)
                : null,
          };

          makeCapabilityInstance('measure_power', async (value) => {
            await endpoint.set({
              electricalPowerMeasurement: {
                activePower: typeof value === 'number' ? Math.round(value * 1000) : null, // W to mW
              },
            });
          });
        }

        // Keep a socket's existing power meter on "main" even when its switch
        // cannot be shared. Its cumulative energy readings stay on "energy".
        const endpointType = device.capabilitiesObj.onoff
          ? OnOffPlugInUnitDevice.with(...endpointServers, HomeyScenesManagementServer)
          : ElectricalSensorEndpoint.with(...endpointServers, PowerTopologyServer.with('TreeTopology'));
        const endpoint = new Endpoint(endpointType, endpointProperties);
        await registerEndpoint(endpoint);

        break;
      }

      case 'light': {
        const hasHueOrSaturation = !!(
          device.capabilitiesObj?.light_hue || device.capabilitiesObj?.light_saturation
        );
        const supportsHueSaturation = !!(
          device.capabilitiesObj?.light_hue && device.capabilitiesObj?.light_saturation
        );
        const supportsColorTemperature = !!device.capabilitiesObj?.light_temperature &&
          (!hasHueOrSaturation || supportsHueSaturation);
        const supportsBothColorModes = supportsHueSaturation && supportsColorTemperature;

        class HomeyLevelControlServer extends LevelControlServer.with('OnOff', 'Lighting') {
          async transition(targetLevel, changePerS, withOnOff = false, options = {}) {
            targetLevel = Math.max(this.minLevel, Math.min(this.maxLevel, targetLevel));
            this.internal.sourceWithOnOff = withOnOff;
            await this.couple(false, options, targetLevel);

            if (typeof changePerS === 'function') {
              changePerS = changePerS(this.currentLevel);
            }

            await this.internal.transitions.start({
              name: 'currentLevel', owner: this, changePerS, targetValue: targetLevel,
            });
          }

          createTransitions(config) {
            return new HomeyTransitions(this.endpoint, config, async (behavior, changes) => {
              const values = {};

              if (changes.currentLevel !== undefined) {
                values.dim = MatterBridgeServer.#scaleNumber(changes.currentLevel, 1, 254, 0, 1);
              }
              if (changes.currentLevel !== undefined && device.capabilitiesObj.onoff && behavior.internal.sourceWithOnOff) {
                const onoff = changes.currentLevel > behavior.minLevel;

                if (device.capabilitiesObj.onoff.value !== onoff) {
                  values.onoff = onoff;
                }
              }

              await MatterBridgeServer.#setSupportedCapabilities(device, values, 0);

              if (values.onoff !== undefined) {
                behavior.agent.get(OnOffServer).state.onOff = values.onoff;
              }
            });
          }

          handleOnOffChange(onOff) {
            // An Off report cancels the SDK timer. Only an explicit Stop command
            // should write the current dim value back to the Homey driver.
            if (!onOff) {
              return super.stopLogic();
            }

            return super.handleOnOffChange(onOff);
          }

          async stopLogic(options) {
            await super.stopLogic(options);
            await device.setCapabilityValue({
              capabilityId: 'dim', value: device.capabilitiesObj.dim.value, opts: { duration: 0 },
            });
          }

          // Let Matter.js apply ExecuteIfOff, clamp the level and convert time to milliseconds.
          async moveToLevelLogic(level, durationMs, withOnOff) {
            this.internal.transitions.stop();
            const values = {};

            if (withOnOff) {
              values.onoff = level > this.minLevel;
            }

            values.dim = MatterBridgeServer.#scaleNumber(level, 1, 254, 0, 1);
            const duration = durationMs ?? (this.state.onOffTransitionTime ?? 0) * 100;
            await MatterBridgeServer.#setSupportedCapabilities(device, values, duration);
          }
        }

        class HomeyColorControlServer extends ColorControlServer.enable({ attributes: { remainingTime: true } }) {
          createTransitions(config) {
            return new HomeyTransitions(this.endpoint, config, async (behavior, changes) => {
              const values = {};

              if (changes.currentX !== undefined || changes.currentY !== undefined) {
                const x = changes.currentX ?? behavior.state.currentX;
                const y = changes.currentY ?? behavior.state.currentY;
                const [hue, saturation] = xyToHsv(x / 65536, y / 65536);
                values.light_hue = hue / 360;
                values.light_saturation = saturation;
              }
              if (changes.currentHue !== undefined) {
                values.light_hue = changes.currentHue / 254;
              }
              if (changes.currentSaturation !== undefined) {
                values.light_saturation = changes.currentSaturation / 254;
              }
              if (changes.colorTemperatureMireds !== undefined) {
                values.light_temperature = MatterBridgeServer.#scaleNumber(
                  changes.colorTemperatureMireds,
                  MatterBridgeServer.#minColorTemperatureMireds,
                  MatterBridgeServer.#maxColorTemperatureMireds, 0, 1,
                );
              }
              const mode = behavior.state.colorMode === ColorControl.ColorMode.ColorTemperatureMireds
                ? 'temperature' : 'color';

              if (device.capabilitiesObj.light_mode?.value !== mode) {
                values.light_mode = mode;
              }

              await MatterBridgeServer.#setSupportedCapabilities(device, values, 0);
            });
          }

          setColorMode(mode) {
            // The source owns inactive color values; switching modes must not synthesize new ones.
            if (this.state.colorMode !== mode) {
              this.internal.transitions.stop();
            }
            this.state.colorMode = mode;
            this.state.enhancedColorMode = mode;
          }

          async moveToColorLogic(colorX, colorY, durationMs) {
            this.internal.transitions.stop();
            const [hue, saturation] = xyToHsv(colorX / 65536, colorY / 65536);
            await MatterBridgeServer.#setSupportedCapabilities(device, {
              light_hue: hue / 360,
              light_saturation: saturation,
              light_mode: 'color',
            }, durationMs);
            this.state.currentX = colorX;
            this.state.currentY = colorY;
          }

          async stopHueAndSaturationMovement() {
            if (this.state.colorMode !== ColorControl.ColorMode.CurrentHueAndCurrentSaturation) {
              return;
            }

            await this.stopAllColorMovement();
          }

          async stopColorTemperatureMovement() {
            if (this.state.colorMode !== ColorControl.ColorMode.ColorTemperatureMireds) {
              return;
            }

            await this.stopAllColorMovement();
          }

          async stopAllColorMovement() {
            this.internal.transitions.stop();
            const values = this.state.colorMode === ColorControl.ColorMode.ColorTemperatureMireds
              ? { light_temperature: device.capabilitiesObj.light_temperature?.value }
              : {
                light_hue: device.capabilitiesObj.light_hue?.value,
                light_saturation: device.capabilitiesObj.light_saturation?.value,
              };
            await MatterBridgeServer.#setSupportedCapabilities(device, values, 0);
          }

          async stopMoveStepLogic() {
            await this.stopAllColorMovement();
          }

          initialize() {
            // Older mappings could persist values outside today's physical limits. Refresh source
            // readings before Matter validates the restored cluster or the whole endpoint is lost.
            for (const name of ['currentHue', 'currentSaturation', 'currentX', 'currentY', 'colorTemperatureMireds']) {
              const value = endpointProperties.colorControl[name];

              if (value !== undefined) {
                this.state[name] = value;
              }
            }

            super.initialize();

            // Persisted Matter state is loaded before initialization. Homey owns the active mode.
            this.state.colorMode = endpointProperties.colorControl.colorMode;
            this.state.enhancedColorMode = endpointProperties.colorControl.enhancedColorMode;
          }

          async moveToHueAndSaturationLogic(hue, saturation, durationMs) {
            this.internal.transitions.stop();
            await MatterBridgeServer.#setSupportedCapabilities(device, {
              light_hue: MatterBridgeServer.#scaleNumber(hue, 0, 254, 0, 1),
              light_saturation: MatterBridgeServer.#scaleNumber(saturation, 0, 254, 0, 1),
              light_mode: 'color',
            }, durationMs);
          }

          async moveToColorTemperatureLogic(colorTemperatureMireds, durationMs) {
            this.internal.transitions.stop();
            await MatterBridgeServer.#setSupportedCapabilities(device, {
              light_temperature: MatterBridgeServer.#scaleNumber(
                colorTemperatureMireds,
                MatterBridgeServer.#minColorTemperatureMireds,
                MatterBridgeServer.#maxColorTemperatureMireds,
                0,
                1,
              ),
              light_mode: 'temperature',
            }, durationMs);
          }
        }

        let endpointClass = OnOffLightDevice;
        const endpointServers = [];
        const endpointProperties = {
          id: endpointId('main'),
        };

        if (device?.capabilitiesObj?.onoff) {
          endpointServers.push(HomeyOnOffServer);
          endpointProperties.onOff = {
            onOff: device.capabilitiesObj?.onoff?.value ?? false,
          };

          makeCapabilityInstance('onoff', async (value) => {
            await endpoint.set({
              onOff: {
                onOff: value ?? false,
              },
            });
          });
        }

        const dimControlsOnOff = !device.capabilitiesObj.onoff && !!device.capabilitiesObj.dim;
        let dimMemory;
        if (dimControlsOnOff) {
          dimMemory = await this.#dimMemory(device.id, endpointId('main'));

          // Keep an existing dim-only channel and its endpoint identity. Never route its switch
          // to the parent device's onoff capability or to another channel.
          endpointServers.push(class extends HomeyOnOffServer {
            get sourceOnOff() {
              return device.capabilitiesObj.dim.value > 0;
            }

            async writeSourceOnOff(value) {
              await device.setCapabilityValue({ capabilityId: 'dim', value: value ? dimMemory.level : 0 });
            }
          });
          endpointProperties.onOff = { onOff: device.capabilitiesObj.dim.value > 0 };
        }

        if (device?.capabilitiesObj?.dim) {
          endpointClass = DimmableLightDevice;
          endpointServers.push(HomeyLevelControlServer);
          endpointProperties.levelControl = {
            currentLevel:
              typeof device.capabilitiesObj.dim.value === 'number'
                ? MatterBridgeServer.#scaleAndRoundNumber(
                    device.capabilitiesObj.dim.value,
                    0,
                    1,
                    1,
                    254,
                  )
                : null,
            minLevel: 1,
            maxLevel: 254,
          };

          makeCapabilityInstance('dim', async (value) => {
            const levelUpdate = dimMemory?.report(value);
            const stateUpdate = endpoint.set({
              ...(dimControlsOnOff ? { onOff: { onOff: value > 0 } } : {}),
              levelControl: {
                currentLevel:
                  typeof value === 'number'
                    ? MatterBridgeServer.#scaleAndRoundNumber(value, 0, 1, 1, 254)
                    : null,
              },
            });
            await Promise.all([levelUpdate, stateUpdate]);
          });
        }

        const sourceXy = () => {
          if (!supportsBothColorModes) {
            return {};
          }
          const [x, y] = hsvToXy(
            (device.capabilitiesObj.light_hue.value ?? 0) * 360,
            device.capabilitiesObj.light_saturation.value ?? 0,
          );
          return { currentX: Math.round(x * 65536), currentY: Math.round(y * 65536) };
        };

        // Homey OS can interpret an XY report without a hue change as the primary
        // color and overwrite the direct saturation reading with a lossy conversion.
        // Initialize both representations but only track XY while it is active.
        const activeXy = () => {
          if (endpoint.state.colorControl.colorMode === ColorControl.ColorMode.CurrentXAndCurrentY) {
            return sourceXy();
          }
          return {};
        };

        if (supportsHueSaturation) {
          endpointProperties.colorControl = {
            ...endpointProperties.colorControl,
            ...sourceXy(),
            colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
            enhancedColorMode: ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
            currentHue:
              MatterBridgeServer.#scaleAndRoundNumber(
                device.capabilitiesObj?.light_hue?.value,
                0,
                1,
                0,
                254,
              ) ?? 0,
            currentSaturation:
              MatterBridgeServer.#scaleAndRoundNumber(
                device.capabilitiesObj?.light_saturation?.value,
                0,
                1,
                0,
                254,
              ) ?? 0,
          };

          makeCapabilityInstance('light_hue', async (value) => {
            await endpoint.set({
              colorControl: {
                ...activeXy(),
                currentHue: MatterBridgeServer.#scaleAndRoundNumber(value, 0, 1, 0, 254) ?? 0,
              },
            });
          });

          makeCapabilityInstance('light_saturation', async (value) => {
            await endpoint.set({
              colorControl: {
                ...activeXy(),
                currentSaturation:
                  MatterBridgeServer.#scaleAndRoundNumber(value, 0, 1, 0, 254) ?? 0,
              },
            });
          });
        }

        if (supportsColorTemperature) {
          endpointProperties.colorControl = {
            ...endpointProperties.colorControl,
            colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
            enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
            colorTemperatureMireds: MatterBridgeServer.#lightTemperatureToMireds(device.capabilitiesObj.light_temperature.value),
            colorTempPhysicalMinMireds: MatterBridgeServer.#minColorTemperatureMireds,
            colorTempPhysicalMaxMireds: MatterBridgeServer.#maxColorTemperatureMireds,
            coupleColorTempToLevelMinMireds: MatterBridgeServer.#minColorTemperatureMireds,
          };

          makeCapabilityInstance('light_temperature', async (value) => {
            await endpoint.set({
              colorControl: {
                colorTemperatureMireds: MatterBridgeServer.#lightTemperatureToMireds(value),
              },
            });
          });
        }

        if (supportsHueSaturation && !supportsColorTemperature) {
          endpointClass = DimmableLightDevice;
          endpointServers.push(HomeyColorControlServer.with(ColorControl.Feature.HueSaturation)); // Only Color
        } else if (!supportsHueSaturation && supportsColorTemperature) {
          endpointClass = ColorTemperatureLightDevice;
          endpointServers.push(
            HomeyColorControlServer.with(ColorControl.Feature.ColorTemperature),
          ); // Only Temperature
        } else if (supportsBothColorModes) {
          endpointClass = ExtendedColorLightDevice;
          endpointServers.push(
            HomeyColorControlServer.with(
              ColorControl.Feature.HueSaturation,
              ColorControl.Feature.ColorTemperature,
              ColorControl.Feature.Xy,
            ),
          ); // Both Color & Temperature
        }

        if (supportsBothColorModes) {
          switch (device.capabilitiesObj?.light_mode?.value) {
            case null:
            case 'color': {
              endpointProperties.colorControl.colorMode =
                ColorControl.ColorMode.CurrentHueAndCurrentSaturation;
              endpointProperties.colorControl.enhancedColorMode =
                ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation;
              break;
            }
            case 'temperature': {
              endpointProperties.colorControl.colorMode =
                ColorControl.ColorMode.ColorTemperatureMireds;
              endpointProperties.colorControl.enhancedColorMode =
                ColorControl.EnhancedColorMode.ColorTemperatureMireds;
              break;
            }
          }
        }

        if (supportsBothColorModes && device.capabilitiesObj?.light_mode) {
          makeCapabilityInstance('light_mode', async (value) => {
            // Both Matter mode attributes must identify the same active color representation.
            switch (value) {
              case 'color': {
                if (endpoint.state.colorControl.colorMode === ColorControl.ColorMode.CurrentXAndCurrentY) {
                  break;
                }
                await endpoint.set({
                  colorControl: {
                    colorMode: ColorControl.ColorMode.CurrentHueAndCurrentSaturation,
                    enhancedColorMode:
                      ColorControl.EnhancedColorMode.CurrentHueAndCurrentSaturation,
                  },
                });
                break;
              }
              case 'temperature': {
                await endpoint.set({
                  colorControl: {
                    colorMode: ColorControl.ColorMode.ColorTemperatureMireds,
                    enhancedColorMode: ColorControl.EnhancedColorMode.ColorTemperatureMireds,
                  },
                });
                break;
              }
            }
          });
        }

        const endpoint = new Endpoint(endpointClass.with(...endpointServers, HomeyScenesManagementServer), endpointProperties);
        await registerEndpoint(endpoint);

        break;
      }

      case 'thermostat':
      case 'heatpump':
      case 'heater':
      case 'airconditioning': {
        const modeCapability = device.capabilitiesObj.thermostat_mode;
        const modes = modeCapability?.values ?? [];
        const hasHeat =
          !modeCapability ||
          modes.some((value) => {
            return value.id === 'heat';
          });
        const hasCool = modes.some((value) => {
          return value.id === 'cool';
        });
        const hasAuto = modes.some((value) => {
          return value.id === 'auto';
        });
        const hasOff =
          !modeCapability ||
          modes.some((value) => {
            return value.id === 'off';
          });

        if (!hasHeat && !hasCool && !hasAuto && !hasOff) {
          return;
        }

        const thermostatServerFeatures = [];
        if (hasHeat) {
          thermostatServerFeatures.push(Thermostat.Feature.Heating);
        }
        if (hasCool) {
          thermostatServerFeatures.push(Thermostat.Feature.Cooling);
        }
        if (hasAuto) {
          thermostatServerFeatures.push(Thermostat.Feature.AutoMode);
        }

        const EndpointClass =
          deviceClass === 'airconditioning' ? RoomAirConditionerDevice : ThermostatDevice;

        const modeValues = {
          off: Thermostat.SystemMode.Off,
          auto: Thermostat.SystemMode.Auto,
          heat: Thermostat.SystemMode.Heat,
          cool: Thermostat.SystemMode.Cool,
        };
        const coolingCapability = device.capabilitiesObj['target_temperature.cool']
          ? 'target_temperature.cool'
          : 'target_temperature';
        const setpoints = {};
        for (const [kind, capabilityId, supported] of [
          ['Heat', 'target_temperature', hasHeat],
          ['Cool', coolingCapability, hasCool],
        ]) {
          if (!supported) {
            continue;
          }
          const capability = device.capabilitiesObj[capabilityId];
          const min = MatterBridgeServer.#matterTemperature(capability, capability?.min) ?? 0;
          const max = MatterBridgeServer.#matterTemperature(capability, capability?.max) ?? 10000;
          const value = MatterBridgeServer.#matterTemperature(capability, capability?.value) ?? min;
          setpoints[`occupied${kind}ingSetpoint`] = value;
          setpoints[`min${kind}SetpointLimit`] = min;
          setpoints[`absMin${kind}SetpointLimit`] = min;
          setpoints[`max${kind}SetpointLimit`] = max;
          setpoints[`absMax${kind}SetpointLimit`] = max;
        }

        let controlSequenceOfOperation = Thermostat.ControlSequenceOfOperation.CoolingOnly;
        if (hasHeat && hasCool) {
          controlSequenceOfOperation = Thermostat.ControlSequenceOfOperation.CoolingAndHeating;
        } else if (hasHeat) {
          controlSequenceOfOperation = Thermostat.ControlSequenceOfOperation.HeatingOnly;
        }

        const servers = [ThermostatServer.with(...thermostatServerFeatures)];
        const supportsOnOff = deviceClass === 'airconditioning' && device.capabilitiesObj.onoff;
        const sharedSetpoint = hasHeat && hasCool && coolingCapability === 'target_temperature';
        const linkAutoTargets = device.separateModePower && hasAuto && sharedSetpoint &&
          device.capabilitiesObj.target_temperature?.setable === true;
        const currentMode = () => {
          if (device.separateModePower && device.capabilitiesObj.onoff.value === false) {
            return Thermostat.SystemMode.Off;
          }

          return modeValues[device.capabilitiesObj.thermostat_mode?.value];
        };

        // A controller may read both setpoints before switching to Auto. Keep the
        // single target at the active end in Heat or Cool and in the middle in Auto.
        const autoOffset = 100; // 1 °C in Matter units
        const linkedTargets = (target, systemMode) => {
          let heat = target;
          let cool = target;
          if (systemMode === Thermostat.SystemMode.Cool) {
            heat -= 2 * autoOffset;
          } else if (systemMode === Thermostat.SystemMode.Heat) {
            cool += 2 * autoOffset;
          } else if (systemMode === Thermostat.SystemMode.Auto) {
            heat -= autoOffset;
            cool += autoOffset;
          }

          return {
            occupiedHeatingSetpoint: Math.max(setpoints.minHeatSetpointLimit, heat),
            occupiedCoolingSetpoint: Math.min(setpoints.maxCoolSetpointLimit, cool),
          };
        };
        const modeReport = (systemMode) => {
          const thermostat = { systemMode };
          if (linkAutoTargets) {
            const capability = device.capabilitiesObj.target_temperature;
            const target = MatterBridgeServer.#matterTemperature(capability, capability?.value);
            if (target !== null) {
              Object.assign(thermostat, linkedTargets(target, systemMode));
            }
          }
          return thermostat;
        };

        if (supportsOnOff) {
          servers.push(
            class extends OnOffServer.with('DeadFrontBehavior') {
              async on() {
                await device.setCapabilityValue({ capabilityId: 'onoff', value: true });
              }
              async off() {
                await device.setCapabilityValue({ capabilityId: 'onoff', value: false });
              }
            },
          );
        }
        const endpoint = new Endpoint(EndpointClass.with(...servers), {
          id: endpointId('main'),
          ...(supportsOnOff
            ? { onOff: { onOff: device.capabilitiesObj.onoff.value ?? false } }
            : {}),
          thermostat: {
            ...setpoints,
            ...modeReport(currentMode() ?? (hasHeat ? Thermostat.SystemMode.Heat : Thermostat.SystemMode.Cool)),
            controlSequenceOfOperation,
            ...(hasAuto ? { minSetpointDeadBand: 0 } : {}),
            localTemperature: MatterBridgeServer.#matterTemperature(
              device.capabilitiesObj.measure_temperature, device.capabilitiesObj.measure_temperature?.value,
            ),
          },
        });
        endpoint.lifecycle.ready.on(() => {
          // Both controller writes and SetpointRaiseLower trigger $Changing. The SDK can
          // move both setpoints together to enforce the dead band.
          const sharedWrites = new WeakMap();
          const derivedTargets = new WeakMap();

          for (const [attribute, capabilityId, supported] of [
            ['occupiedHeatingSetpoint', 'target_temperature', hasHeat],
            ['occupiedCoolingSetpoint', coolingCapability, hasCool],
          ]) {
            if (!supported) {
              continue;
            }
            endpoint.events.thermostat.events[`${attribute}$Changing`].on(
              async (value, oldValue, context) => {
                if (context.offline) {
                  return;
                }

                if (derivedTargets.get(context.transaction)?.[attribute] === value) {
                  return;
                }

                const state = linkAutoTargets ? endpoint.agentFor(context).get(ThermostatServer).state : undefined;
                // A controller can send both setpoints before the mode. An inactive
                // setpoint must not change the AC's single active target.
                if (
                  (state?.systemMode === Thermostat.SystemMode.Cool && attribute === 'occupiedHeatingSetpoint') ||
                  (state?.systemMode === Thermostat.SystemMode.Heat && attribute === 'occupiedCoolingSetpoint')
                ) {
                  return;
                }

                if (state?.systemMode === Thermostat.SystemMode.Auto) {
                  // A controller can write both ends in one request. The first changed
                  // end moves the target. Keep subsequent writes and SDK adjustments in sync.
                  const previous = sharedWrites.get(context.transaction);
                  const offset = attribute === 'occupiedHeatingSetpoint' ? autoOffset : -autoOffset;
                  value = previous ?? Math.min(
                    setpoints.maxCoolSetpointLimit,
                    Math.max(setpoints.minHeatSetpointLimit, value + offset),
                  );
                  Object.assign(state, linkedTargets(value, state.systemMode));
                }

                if (sharedSetpoint && sharedWrites.get(context.transaction) === value) {
                  return;
                }

                if (sharedSetpoint) {
                  sharedWrites.set(context.transaction, value);
                }

                const target = MatterBridgeServer.#homeyTemperature(device.capabilitiesObj[capabilityId], value);
                await device.setCapabilityValue({ capabilityId, value: target });
              },
            );
          }
          endpoint.events.thermostat.events.systemMode$Changing.on(
            async (value, oldValue, context) => {
              if (context.offline) {
                return;
              }
              const mode = Object.keys(modeValues).find((mode) => {
                return modeValues[mode] === value;
              });
              if (device.separateModePower) {
                // Commit power with the mode. A rejected Homey command rolls back both.
                const agent = endpoint.agentFor(context);
                const power = agent.get(OnOffServer);
                await context.transaction.addResources(power);
                agent.asLocalActor(() => {
                  power.state.onOff = value !== Thermostat.SystemMode.Off;
                });
              }
              if (linkAutoTargets) {
                // Commit the mode and its range together, even if Homey reports the mode later.
                // The derived setpoints must never become temperature commands.
                const state = endpoint.agentFor(context).get(ThermostatServer).state;
                const capability = device.capabilitiesObj.target_temperature;
                const target = sharedWrites.get(context.transaction) ??
                  MatterBridgeServer.#matterTemperature(capability, capability.value);
                if (target !== null) {
                  const targets = linkedTargets(target, value);
                  derivedTargets.set(context.transaction, targets);
                  Object.assign(state, targets);
                }
              }
              if (device.separateModePower && mode === 'off') {
                await device.setCapabilityValue({ capabilityId: 'onoff', value: false });
                return;
              }

              const supported = device.capabilitiesObj.thermostat_mode?.values?.some((entry) => {
                return entry.id === mode;
              });
              if (!supported) {
                throw new Error('Cannot Change Thermostat Mode');
              }

              // Select the requested mode before powering on, so a failed mode write
              // cannot start the AC in its previous mode.
              const resumingMode = device.separateModePower && oldValue === Thermostat.SystemMode.Off &&
                device.capabilitiesObj.thermostat_mode.value === mode;
              if (!resumingMode) {
                await device.setCapabilityValue({ capabilityId: 'thermostat_mode', value: mode });
              }
              if (device.separateModePower && oldValue === Thermostat.SystemMode.Off) {
                await device.setCapabilityValue({ capabilityId: 'onoff', value: true });
              }
            },
          );
        });
        await registerEndpoint(endpoint);

        // A mode report carries no power information. Read both clusters in one
        // transaction because Homey can confirm mode and power in either order.
        const applyAcReport = async ({ onOff, systemMode }) => {
          await endpoint.act(async (agent) => {
            const transaction = agent.context.transaction;
            await transaction.begin();
            const power = agent.get(OnOffServer);
            const thermostat = agent.get(ThermostatServer);
            await transaction.addResources(power, thermostat);

            if (onOff !== undefined) {
              power.state.onOff = onOff;
              // A power-on report can restore a remembered mode only while off.
              if (onOff && thermostat.state.systemMode !== Thermostat.SystemMode.Off) {
                return;
              }
            } else if (!power.state.onOff) {
              return;
            }

            if (systemMode !== undefined) {
              Object.assign(thermostat.state, modeReport(systemMode));
            }
          });
        };

        if (supportsOnOff) {
          makeCapabilityInstance('onoff', async (value) => {
            if (device.separateModePower) {
              await applyAcReport({ onOff: value, systemMode: currentMode() });
              return;
            }
            await endpoint.set({ onOff: { onOff: value ?? false } });
          });
        }

        makeCapabilityInstance('measure_temperature', async (value) => {
          await endpoint.set({
            thermostat: {
              localTemperature: MatterBridgeServer.#matterTemperature(device.capabilitiesObj.measure_temperature, value),
            },
          });
        });
        makeCapabilityInstance('target_temperature', async (value) => {
          // Matter setpoints are non-nullable; keep the last known setpoint for unknown reports.
          const target = MatterBridgeServer.#matterTemperature(device.capabilitiesObj.target_temperature, value);
          if (target === null) {
            return;
          }
          if (linkAutoTargets) {
            await endpoint.act(async (agent) => {
              await agent.context.transaction.begin();
              const thermostat = agent.get(ThermostatServer);
              await agent.context.transaction.addResources(thermostat);
              Object.assign(thermostat.state, linkedTargets(target, thermostat.state.systemMode));
            });
            return;
          }
          const thermostat = {};
          if (hasHeat) {
            thermostat.occupiedHeatingSetpoint = target;
          }
          if (hasCool && coolingCapability === 'target_temperature') {
            thermostat.occupiedCoolingSetpoint = target;
          }
          await endpoint.set({ thermostat });
        });
        if (hasCool && coolingCapability !== 'target_temperature') {
          makeCapabilityInstance(coolingCapability, async (value) => {
            const target = MatterBridgeServer.#matterTemperature(device.capabilitiesObj[coolingCapability], value);
            if (target === null) {
              return;
            }
            await endpoint.set({
              thermostat: { occupiedCoolingSetpoint: target },
            });
          });
        }
        makeCapabilityInstance('thermostat_mode', async (value) => {
          const systemMode = modeValues[value];
          if (systemMode === undefined) {
            return;
          }
          if (device.separateModePower) {
            await applyAcReport({ systemMode });
            return;
          }
          await endpoint.set({ thermostat: modeReport(systemMode) });
        });

        // Humidity
        if (device.capabilitiesObj?.measure_humidity) {
          const endpoint = new Endpoint(
            HumiditySensorDevice.with(RelativeHumidityMeasurementServer),
            {
              id: endpointId('measure_humidity'),
              relativeHumidityMeasurement: {
                measuredValue:
                  typeof device.capabilitiesObj?.measure_humidity?.value === 'number'
                    ? Math.round(device.capabilitiesObj?.measure_humidity?.value * 100)
                    : null,
              },
            },
          );
          await registerEndpoint(endpoint);

          makeCapabilityInstance('measure_humidity', async (value) => {
            await endpoint.set({
              relativeHumidityMeasurement: {
                measuredValue: typeof value === 'number' ? Math.round(value * 100) : null,
              },
            });
          });
        }

        break;
      }

      case 'lock': {
        if (device.capabilitiesObj?.locked) {
          // Homey exposes lock/unlock; credential and scheduling features remain on the physical lock.
          class HomeyDoorLockServer extends DoorLockServer.with().enable({
            commands: { unlockWithTimeout: false },
          }) {
            unlockWithTimeout = undefined;

            async lockDoor(request) {
              await super.lockDoor(request);
              // The SDK assumes actuation completed when the hook returns. Homey only accepted
              // the command; restore its latest reading before this transaction publishes state.
              this.state.lockState = MatterBridgeServer.#toLockState(device.capabilitiesObj.locked.value);
            }

            async unlockDoor(request) {
              await super.unlockDoor(request);
              this.state.lockState = MatterBridgeServer.#toLockState(device.capabilitiesObj.locked.value);
            }

            async handleLockOperation({ actuation }) {
              await device.setCapabilityValue({
                capabilityId: 'locked',
                value: actuation === 'lock',
              });
            }
          }

          const endpoint = new Endpoint(DoorLockDevice.with(HomeyDoorLockServer), {
            id: endpointId('main'),
            doorLock: {
              lockType: DoorLock.LockType.Other,
              operatingMode: DoorLock.OperatingMode.Normal,
              lockState: MatterBridgeServer.#toLockState(device.capabilitiesObj.locked.value),
              actuatorEnabled: true,
            },
          });
          await registerEndpoint(endpoint);

          makeCapabilityInstance('locked', async (value) => {
            await endpoint.set({
              doorLock: {
                lockState: MatterBridgeServer.#toLockState(value),
              },
            });
          });
        }

        break;
      }

      case 'windowcoverings':
      case 'blinds':
      case 'shutterblinds':
      case 'curtain': {
        if (device.capabilitiesObj?.windowcoverings_set) {
          const canControlMovement = () => {
            const state = device.capabilitiesObj.windowcoverings_state;
            return state && state.setable !== false;
          };

          const HomeyWindowConveringServer = class extends WindowCoveringServer.with(
            WindowCovering.Feature.Lift,
            WindowCovering.Feature.PositionAwareLift,
          ) {
            async upOrOpen() {
              if (canControlMovement()) {
                await device.setCapabilityValue({ capabilityId: 'windowcoverings_state', value: 'up' });
                return;
              }
              await device.setCapabilityValue({ capabilityId: 'windowcoverings_set', value: 1 });
            }

            async downOrClose() {
              if (canControlMovement()) {
                await device.setCapabilityValue({ capabilityId: 'windowcoverings_state', value: 'down' });
                return;
              }
              await device.setCapabilityValue({ capabilityId: 'windowcoverings_set', value: 0 });
            }

            async goToLiftPercentage({ liftPercent100thsValue }) {
              await device.setCapabilityValue({
                capabilityId: 'windowcoverings_set',
                value:
                  1 - MatterBridgeServer.#scaleNumber(liftPercent100thsValue, 0, 10000, 0, 1),
              });
            }

            async stopMotion() {
              if (!canControlMovement()) {
                throw new StatusResponseError('Source cover has no stop capability', Status.InvalidInState);
              }

              await device.setCapabilityValue({ capabilityId: 'windowcoverings_state', value: 'idle' });
            }
          };

          const endpoint = new Endpoint(WindowCoveringDevice.with(HomeyWindowConveringServer), {
            id: endpointId('main'),
            windowCovering: {
              targetPositionLiftPercent100ths:
                typeof device.capabilitiesObj?.windowcoverings_set?.value === 'number'
                  ? 10000 -
                    MatterBridgeServer.#scaleAndRoundNumber(
                      device.capabilitiesObj?.windowcoverings_set?.value,
                      0,
                      1,
                      0,
                      10000,
                    )
                  : null,
              currentPositionLiftPercent100ths:
                typeof device.capabilitiesObj?.windowcoverings_set?.value === 'number'
                  ? 10000 -
                    MatterBridgeServer.#scaleAndRoundNumber(
                      device.capabilitiesObj?.windowcoverings_set?.value,
                      0,
                      1,
                      0,
                      10000,
                    )
                  : null,
            },
          });
          await registerEndpoint(endpoint);

          const updateMovement = async (value) => {
            const movement = {
              up: WindowCovering.MovementStatus.Opening,
              down: WindowCovering.MovementStatus.Closing,
              idle: WindowCovering.MovementStatus.Stopped,
            }[value];

            if (movement !== undefined) {
              await endpoint.set({ windowCovering: { operationalStatus: { global: movement, lift: movement } } });
            }
          };

          makeCapabilityInstance('windowcoverings_set', async (value) => {
            await endpoint.set({
              windowCovering: {
                currentPositionLiftPercent100ths:
                  typeof value === 'number'
                    ? 10000 - MatterBridgeServer.#scaleAndRoundNumber(value, 0, 1, 0, 10000)
                    : null,
                targetPositionLiftPercent100ths:
                  typeof value === 'number'
                    ? 10000 - MatterBridgeServer.#scaleAndRoundNumber(value, 0, 1, 0, 10000)
                    : null,
              },
            });

            // Matter.js assumes the motor has stopped when current and target positions match.
            // A curtain can keep reporting intermediate positions while it is still moving.
            await updateMovement(device.capabilitiesObj.windowcoverings_state?.value);
          });

          makeCapabilityInstance('windowcoverings_state', updateMovement);
        } else if (device.capabilitiesObj?.windowcoverings_state) {
          const HomeyWindowConveringServer = class extends WindowCoveringServer.with(
            WindowCovering.Feature.Lift,
          ) {
            async upOrOpen() {
              await device.setCapabilityValue({
                capabilityId: 'windowcoverings_state',
                value: 'up',
              });
            }

            async downOrClose() {
              await device.setCapabilityValue({
                capabilityId: 'windowcoverings_state',
                value: 'down',
              });
            }

            async stopMotion() {
              await device.setCapabilityValue({
                capabilityId: 'windowcoverings_state',
                value: 'idle',
              });
            }

            async goToLiftPercentage() {
              throw new StatusResponseError('Source cover has no position capability', Status.InvalidInState);
            }
          };

          const movement =
            {
              up: WindowCovering.MovementStatus.Opening,
              down: WindowCovering.MovementStatus.Closing,
              idle: WindowCovering.MovementStatus.Stopped,
            }[device.capabilitiesObj.windowcoverings_state.value] ??
            WindowCovering.MovementStatus.Stopped;
          const endpoint = new Endpoint(WindowCoveringDevice.with(HomeyWindowConveringServer), {
            id: endpointId('main'),
            windowCovering: {
              operationalStatus: {
                global: movement,
                lift: movement,
              },
            },
          });
          await registerEndpoint(endpoint);

          // Note: The status seems to be synced, but it doesn't show up in Apple Home.
          makeCapabilityInstance('windowcoverings_state', async (value) => {
            switch (value) {
              case 'up': {
                await endpoint.set({
                  windowCovering: {
                    operationalStatus: {
                      global: WindowCovering.MovementStatus.Opening,
                      lift: WindowCovering.MovementStatus.Opening,
                    },
                  },
                });
                break;
              }
              case 'down': {
                await endpoint.set({
                  windowCovering: {
                    operationalStatus: {
                      global: WindowCovering.MovementStatus.Closing,
                      lift: WindowCovering.MovementStatus.Closing,
                    },
                  },
                });
                break;
              }
              case 'idle': {
                await endpoint.set({
                  windowCovering: {
                    operationalStatus: {
                      global: WindowCovering.MovementStatus.Stopped,
                      lift: WindowCovering.MovementStatus.Stopped,
                    },
                  },
                });
                break;
              }
            }
          });
        }

        break;
      }

      case 'fan': {
        const added = await FanMapping.add({ device, registerEndpoint, makeCapabilityInstance, endpointId });

        if (added) {
          break;
        }
        // Fans without a known speed control retain the existing on/off fallback.
      }
      default: {
        // If the device has an onoff capability, add it as an OnOffPlugInUnitDevice.
        if (device.capabilitiesObj?.onoff) {
          const endpoint = new Endpoint(OnOffPlugInUnitDevice.with(HomeyOnOffServer, HomeyScenesManagementServer), {
            id: endpointId('main'),
            onOff: {
              onOff: device.capabilitiesObj?.onoff?.value ?? false,
            },
          });
          await registerEndpoint(endpoint);

          makeCapabilityInstance('onoff', async (value) => {
            await endpoint.set({
              onOff: {
                onOff: value ?? false,
              },
            });
          });
        }

        break;
      }
    }
    if (
      device.capabilitiesObj?.measure_temperature &&
      !subscriptions?.measure_temperature
    ) {
      const endpoint = new Endpoint(TemperatureSensorDevice.with(TemperatureMeasurementServer), {
        id: endpointId('measure_temperature'),
        temperatureMeasurement: {
          measuredValue: MatterBridgeServer.#matterTemperature(
            device.capabilitiesObj.measure_temperature, device.capabilitiesObj.measure_temperature.value,
          ),
        },
      });
      await registerEndpoint(endpoint);

      makeCapabilityInstance('measure_temperature', async (value) => {
        await endpoint.set({
          temperatureMeasurement: {
            measuredValue: MatterBridgeServer.#matterTemperature(device.capabilitiesObj.measure_temperature, value),
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.measure_humidity &&
      !subscriptions?.measure_humidity
    ) {
      const endpoint = new Endpoint(
        HumiditySensorDevice.with(RelativeHumidityMeasurementServer),
        {
          id: endpointId('measure_humidity'),
          relativeHumidityMeasurement: {
            measuredValue:
              typeof device.capabilitiesObj?.measure_humidity?.value === 'number'
                ? Math.round(device.capabilitiesObj?.measure_humidity?.value * 100)
                : null,
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('measure_humidity', async (value) => {
        await endpoint.set({
          relativeHumidityMeasurement: {
            measuredValue: typeof value === 'number' ? Math.round(value * 100) : null,
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.measure_co &&
      !subscriptions?.measure_co
    ) {
      const endpoint = new Endpoint(
        AirQualitySensorDevice.with(
          CarbonMonoxideConcentrationMeasurementServer.with('NumericMeasurement'),
        ),
        {
          id: endpointId('measure_co'),
          airQuality: { airQuality: AirQuality.AirQualityEnum.Unknown },
          carbonMonoxideConcentrationMeasurement: {
            measurementUnit: ConcentrationMeasurement.MeasurementUnit.Ppm,
            measurementMedium: ConcentrationMeasurement.MeasurementMedium.Air,
            measuredValue:
              typeof device.capabilitiesObj?.measure_co?.value === 'number'
                ? device.capabilitiesObj.measure_co.value
                : null,
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('measure_co', async (value) => {
        await endpoint.set({
          carbonMonoxideConcentrationMeasurement: {
            measuredValue: typeof value === 'number' ? value : null,
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.measure_co2 &&
      !subscriptions?.measure_co2
    ) {
      const endpoint = new Endpoint(
        AirQualitySensorDevice.with(
          CarbonDioxideConcentrationMeasurementServer.with('NumericMeasurement'),
        ),
        {
          id: endpointId('measure_co2'),
          airQuality: { airQuality: AirQuality.AirQualityEnum.Unknown },
          carbonDioxideConcentrationMeasurement: {
            measurementUnit: ConcentrationMeasurement.MeasurementUnit.Ppm,
            measurementMedium: ConcentrationMeasurement.MeasurementMedium.Air,
            measuredValue:
              typeof device.capabilitiesObj?.measure_co2?.value === 'number'
                ? device.capabilitiesObj.measure_co2.value
                : null,
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('measure_co2', async (value) => {
        await endpoint.set({
          carbonDioxideConcentrationMeasurement: {
            measuredValue: typeof value === 'number' ? value : null,
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.measure_pm1 &&
      !subscriptions?.measure_pm1
    ) {
      const endpoint = new Endpoint(
        AirQualitySensorDevice.with(
          Pm1ConcentrationMeasurementServer.with('NumericMeasurement'),
        ),
        {
          id: endpointId('measure_pm1'),
          airQuality: { airQuality: AirQuality.AirQualityEnum.Unknown },
          pm1ConcentrationMeasurement: {
            measurementUnit: ConcentrationMeasurement.MeasurementUnit.Ugm3,
            measurementMedium: ConcentrationMeasurement.MeasurementMedium.Air,
            measuredValue:
              typeof device.capabilitiesObj?.measure_pm1?.value === 'number'
                ? device.capabilitiesObj.measure_pm1.value
                : null,
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('measure_pm1', async (value) => {
        await endpoint.set({
          pm1ConcentrationMeasurement: {
            measuredValue: typeof value === 'number' ? value : null,
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.measure_pm10 &&
      !subscriptions?.measure_pm10
    ) {
      const endpoint = new Endpoint(
        AirQualitySensorDevice.with(
          Pm10ConcentrationMeasurementServer.with('NumericMeasurement'),
        ),
        {
          id: endpointId('measure_pm10'),
          airQuality: { airQuality: AirQuality.AirQualityEnum.Unknown },
          pm10ConcentrationMeasurement: {
            measurementUnit: ConcentrationMeasurement.MeasurementUnit.Ugm3,
            measurementMedium: ConcentrationMeasurement.MeasurementMedium.Air,
            measuredValue:
              typeof device.capabilitiesObj?.measure_pm10?.value === 'number'
                ? device.capabilitiesObj.measure_pm10.value
                : null,
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('measure_pm10', async (value) => {
        await endpoint.set({
          pm10ConcentrationMeasurement: {
            measuredValue: typeof value === 'number' ? value : null,
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.measure_pm25 &&
      !subscriptions?.measure_pm25
    ) {
      const endpoint = new Endpoint(
        AirQualitySensorDevice.with(
          Pm25ConcentrationMeasurementServer.with('NumericMeasurement'),
        ),
        {
          id: endpointId('measure_pm25'),
          airQuality: { airQuality: AirQuality.AirQualityEnum.Unknown },
          pm25ConcentrationMeasurement: {
            measurementUnit: ConcentrationMeasurement.MeasurementUnit.Ugm3,
            measurementMedium: ConcentrationMeasurement.MeasurementMedium.Air,
            measuredValue:
              typeof device.capabilitiesObj?.measure_pm25?.value === 'number'
                ? device.capabilitiesObj.measure_pm25.value
                : null,
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('measure_pm25', async (value) => {
        await endpoint.set({
          pm25ConcentrationMeasurement: {
            measuredValue: typeof value === 'number' ? value : null,
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.measure_luminance &&
      !subscriptions?.measure_luminance
    ) {
      const endpoint = new Endpoint(LightSensorDevice, {
        id: endpointId('measure_luminance'),
        illuminanceMeasurement: {
          measuredValue: MatterBridgeServer.#toIlluminance(
            device.capabilitiesObj.measure_luminance.value,
          ),
        },
      });
      await registerEndpoint(endpoint);

      makeCapabilityInstance('measure_luminance', async (value) => {
        await endpoint.set({
          illuminanceMeasurement: {
            measuredValue: MatterBridgeServer.#toIlluminance(value),
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.alarm_motion &&
      !subscriptions?.alarm_motion
    ) {
      const endpoint = new Endpoint(
        OccupancySensorDevice.with(
          OccupancySensingServer.with(OccupancySensing.Feature.PassiveInfrared),
        ),
        {
          id: endpointId('alarm_motion'),
          occupancySensing: {
            occupancy: {
              occupied: device.capabilitiesObj?.alarm_motion?.value === true,
            },
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('alarm_motion', async (value) => {
        await endpoint.set({
          occupancySensing: {
            occupancy: {
              occupied: value === true,
            },
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.alarm_occupancy &&
      !subscriptions?.alarm_occupancy
    ) {
      const endpoint = new Endpoint(
        OccupancySensorDevice.with(
          OccupancySensingServer.with(OccupancySensing.Feature.Ultrasonic),
        ),
        {
          id: endpointId('alarm_occupancy'),
          occupancySensing: {
            occupancySensorType: OccupancySensing.OccupancySensorType.Ultrasonic,
            occupancy: {
              occupied: device.capabilitiesObj?.alarm_occupancy?.value === true,
            },
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('alarm_occupancy', async (value) => {
        await endpoint.set({
          occupancySensing: {
            occupancy: {
              occupied: value === true,
            },
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.alarm_contact &&
      !subscriptions?.alarm_contact
    ) {
      // TODO: See this working in Apple Home
      const endpoint = new Endpoint(ContactSensorDevice.with(BooleanStateServer), {
        id: endpointId('alarm_contact'),
        booleanState: {
          stateValue: device.capabilitiesObj?.alarm_contact?.value === false,
        },
      });
      await registerEndpoint(endpoint);

      makeCapabilityInstance('alarm_contact', async (value) => {
        await endpoint.set({
          booleanState: {
            stateValue: value === false,
          },
        });
      });
    }

    if (
      device.capabilitiesObj?.alarm_water &&
      !subscriptions?.alarm_water
    ) {
      const endpoint = new Endpoint(WaterLeakDetectorDevice, {
        id: endpointId('alarm_water'),
        booleanState: { stateValue: device.capabilitiesObj.alarm_water.value === true },
      });
      await registerEndpoint(endpoint);

      makeCapabilityInstance('alarm_water', async (value) => {
        await endpoint.set({ booleanState: { stateValue: value } });
      });
    }

    if (
      device.capabilitiesObj?.alarm_smoke &&
      !subscriptions?.alarm_smoke
    ) {
      const endpoint = new Endpoint(
        SmokeCoAlarmDevice.with(SmokeCoAlarmServer.with('SmokeAlarm')),
        {
          id: endpointId('alarm_smoke'),
          smokeCoAlarm: {
            expressedState:
              device.capabilitiesObj.alarm_smoke.value === true
                ? SmokeCoAlarm.ExpressedState.SmokeAlarm
                : SmokeCoAlarm.ExpressedState.Normal,
            smokeState:
              device.capabilitiesObj?.alarm_smoke?.value === true
                ? SmokeCoAlarm.AlarmState.Critical
                : SmokeCoAlarm.AlarmState.Normal,
          },
        },
      );
      await registerEndpoint(endpoint);

      makeCapabilityInstance('alarm_smoke', async (value) => {
        await endpoint.set({
          smokeCoAlarm: {
            expressedState:
              value === true
                ? SmokeCoAlarm.ExpressedState.SmokeAlarm
                : SmokeCoAlarm.ExpressedState.Normal,
            smokeState:
              value === true ? SmokeCoAlarm.AlarmState.Critical : SmokeCoAlarm.AlarmState.Normal,
          },
        });
      });
    }

    await PowerTelemetry.add({
      device,
      parent,
      registerEndpoint,
      makeCapabilityInstance,
      subscriptions,
      endpointId,
    });

  }

  async #initialGroupValues(device) {
    if (!MatterBridgeServer.isGroup(device)) {
      return {};
    }

    // A group starts with null readings until Homey synchronizes its members.
    // Only read the bulbs here. Homey handles all writes and subsequent reports.
    const missing = Object.keys(device.capabilitiesObj).filter((id) => {
      return device.capabilitiesObj[id].value == null;
    });
    const members = device.settings?.deviceIds;
    if (missing.length === 0 || !members?.length) {
      return {};
    }

    const devices = await this.api.devices.getDevices({ $cache: false, $updateCache: false });
    const initial = {};
    for (const id of missing) {
      const values = members.map((member) => {
        return devices[member]?.capabilitiesObj?.[id]?.value;
      });
      if (id === 'onoff') {
        initial.onoff = values.includes(true);
        continue;
      }

      const allEqual = values.every((value) => {
        return value === values[0];
      });
      if (allEqual) {
        initial[id] = values[0];
      }
    }
    return initial;
  }

  async #updateDeviceReachability(device) {
    const endpoint = this.deviceEndpoints[device.id];

    if (!endpoint) {
      return;
    }

    const initialized = this.deviceEndpointInstances[device.id] !== undefined && !this.#deferred.has(endpoint);
    const available = device.available !== false && device.ready === true;
    const subscriptions = this.deviceCapabilityInstances[device.id] ?? {};
    const ids = Object.keys(subscriptions);
    // A missing low-battery report must not silence an otherwise valid sensor.
    const hasPrimaryReading = ids.some((id) => {
      const base = id.split('.')[0];
      return base !== 'alarm_battery' && base !== 'measure_battery';
    });
    // Built-in virtual controls can be operated before their first Homey command.
    const virtualControl = MatterBridgeServer.isGroup(device) ||
      device.driverId === 'homey:virtualdrivervirtualsocket:driver';
    const unknownReading = ids.some((id) => {
      const base = id.split('.')[0];
      if (id === 'onoff' && virtualControl) {
        return false;
      }
      if (base === 'alarm_battery' && hasPrimaryReading) {
        return false;
      }

      return MatterBridgeServer.#capabilitiesRequiringKnownBoolean.includes(base) &&
        typeof device.capabilitiesObj[id]?.value !== 'boolean';
    });
    const deviceClass = device.virtualClass || device.class;
    const unknownSpeed = deviceClass === 'fan' && Object.keys(subscriptions).some((id) => {
      return id.split('.')[0] === 'fan_speed' && !Number.isFinite(device.capabilitiesObj[id].value);
    });
    const reachable = initialized && available && !unknownReading && !unknownSpeed;

    if (endpoint.state.bridgedDeviceBasicInformation.reachable !== reachable) {
      await endpoint.set({ bridgedDeviceBasicInformation: { reachable } });
    }
  }

  async #dimMemory(deviceId, channel) {
    // Keep an exact Homey value for each dim-only channel. A switched-off source
    // reports zero and the Matter CurrentLevel has already been quantized.
    const storage = this.serverNode.env.get(StorageManager).createContext('homeyDim');
    const key = createHash('sha256').update(JSON.stringify([deviceId, channel])).digest('hex');
    let saved = await storage.get(key, 1);
    let level = typeof saved === 'number' && saved > 0 && saved <= 1 ? saved : 1;

    return {
      get level() {
        return level;
      },
      async report(value) {
        if (value > 0 && value <= 1) {
          level = value;
        }

        // Persist on switch-off to avoid writing every intermediate step of a fade.
        if (value === 0 && saved !== level) {
          const levelAtSwitchOff = level;
          await storage.set(key, levelAtSwitchOff);
          saved = levelAtSwitchOff;
        }
      },
    };
  }

  #pendingReports = new WeakMap();

  async #unsubscribeDevice(deviceId) {
    const instances = this.deviceCapabilityInstances[deviceId] ?? {};
    delete this.deviceCapabilityInstances[deviceId];

    // Invalidate queued callbacks first. A write already in Matter must release its
    // transaction before close or delete tears down the behavior's datasource.
    const pending = this.#pendingReports.get(instances);
    if (pending?.size) {
      await Promise.all(pending);
    }

    // Homey can fail before detaching a listener. Retry once after attempting every handle.
    const failed = [];
    for (const instance of Object.values(instances)) {
      try {
        await instance.destroy();
      } catch {
        failed.push(instance);
      }
    }

    const errors = [];
    for (const instance of failed) {
      try {
        await instance.destroy();
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  async #restoreDeviceList(devices) {
    const store = this.serverNode.env.get(ServerNodeStore).storeForEndpoint(this.aggregatorEndpoint);
    const parents = new Map();
    store.visit((part) => {
      // Only direct children of the aggregator represent Homey devices.
      if (store.existingChildStore(part.id) === part) {
        parents.set(part.id, part);
      }
    });

    for (const id of new Set([...parents.keys(), ...this.enabledDeviceIds])) {
      if (devices[id]) {
        continue;
      }

      // A partial inventory or a driver that isn't ready must not cost a device its identity.
      try {
        // Homey API delivers updates to cached devices. Keep a recovered
        // selection in that cache as well as in this startup inventory.
        const selected = this.enabledDeviceIds.has(id);
        const device = await this.api.devices.getDevice({ id, $cache: false, $updateCache: selected });
        if (selected && device) {
          devices[id] = device;
        }
      } catch (error) {
        if (error.statusCode !== 404) {
          this.debug(`Keeping endpoint reservations for ${id} because deletion could not be confirmed`, error);
          continue;
        }
        this.enabledDeviceIds.delete(id);
        await this.__uninitEndpoint(id, { permanent: true }).catch((err) => {
          this.debug(`Error removing stored endpoints for deleted device ${id}`, err);
        });
      }
    }

    const mappings = new Map();
    const waiting = new Set();

    for (const device of Object.values(devices)) {
      if (!this.enabledDeviceIds.has(device.id)) {
        continue;
      }

      const parent = parents.get(device.id);
      if (!parent) {
        continue;
      }

      const saved = parent.createStoreForBehavior('homeyMapping').initialValues;
      if (saved?.definition) {
        mappings.set(device.id, saved);
        continue;
      }

      if (device.ready !== true) {
        const definition = CapabilityGroups.definition(device);
        if (Object.keys(definition.capabilitiesObj).length) {
          mappings.set(device.id, { definition });
        } else {
          waiting.add(device.id);
        }
      }
    }

    if (waiting.size) {
      await this.#waitForDriverMetadata(devices, waiting);
    }
    return mappings;
  }

  // Older installations lack saved mappings. Give all their drivers one
  // shared grace period without blocking startup indefinitely on an offline app.
  async #waitForDriverMetadata(devices, waiting) {
    await new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.api.devices.off('device.update', onUpdate);
        resolve();
      };
      const onUpdate = (device) => {
        if (!device.ready || !waiting.delete(device.id)) {
          return;
        }

        devices[device.id] = device;
        if (!waiting.size) {
          finish();
        }
      };
      const timer = setTimeout(finish, 15000);
      this.api.devices.on('device.update', onUpdate);
    });
  }

  async #eraseUnsharedDevice(id) {
    await this.serverNode.lifecycle.mutex.produce(async () => {
      const stores = this.serverNode.env.get(ServerNodeStore).endpointStores;
      if (!stores.storeForEndpoint(this.aggregatorEndpoint).existingChildStore(id)) {
        return;
      }

      // Matter.js walks the owner chain to release all parent and child numbers.
      // Reconstruct that path off the live node so no device is advertised again.
      const root = new Endpoint(ServerNode.RootEndpoint, { number: 0 });
      const aggregator = new Endpoint(AggregatorEndpoint, { owner: root, id: this.aggregatorEndpoint.id });
      const device = new Endpoint(BridgedNodeEndpoint, { owner: aggregator, id });
      await stores.eraseStoreForEndpoint(device);
    });
  }

  async __uninitEndpoint(deviceId, { permanent = false } = {}) {
    return await this.__queue.add(async () => {
      this.debug(`Uninitializing endpoint for device ${deviceId}`);

      const deviceEndpoint = this.deviceEndpoints[deviceId];
      if (!deviceEndpoint) {
        if (permanent) {
          await this.#eraseUnsharedDevice(deviceId);
        }
        return;
      }

      const errors = await this.#unsubscribeDevice(deviceId);
      try {
        // Removing the last fabric temporarily deactivates every endpoint.
        // Serialize removal with the node reset so the endpoint is active.
        await this.serverNode.lifecycle.mutex.produce(async () => {
          if (permanent) {
            await deviceEndpoint.delete();
            return;
          }

          // Unsharing must keep the parent's and children's number reservations.
          // Matter.js restores them by Homey device ID and child path on re-share.
          await deviceEndpoint.close();
        });
      } catch (error) {
        errors.push(error);
      }
      // Matter.js can reject deactivation after completing destruction. Only a
      // destroyed endpoint can safely be replaced using the same reserved IDs.
      if (deviceEndpoint.construction.status === Lifecycle.Status.Destroyed) {
        delete this.deviceEndpoints[deviceId];
        delete this.deviceEndpointInstances[deviceId];
      }
      if (errors.length) {
        throw new AggregateError(errors, `Failed to clean up device ${deviceId}`);
      }
    });
  }

  pauseQueue() {
    this.__queue.pause();
  }

  resumeQueue() {
    this.__queue.start();
  }

  // SDK lighting logic hooks and scene recall supply durations in milliseconds.
  static async #setSupportedCapabilities(device, values, durationMs) {
    const writePromises = [];

    for (const [capabilityId, value] of Object.entries(values)) {
      if (!device.capabilitiesObj[capabilityId]) {
        continue;
      }

      const write = { capabilityId, value };
      const supportsTransition = [
        'onoff', 'dim', 'light_hue', 'light_saturation', 'light_temperature',
      ].includes(capabilityId.split('.')[0]);

      if (supportsTransition && durationMs != null) {
        write.opts = { duration: durationMs };
      }

      writePromises.push(device.setCapabilityValue(write));
    }

    await Promise.all(writePromises);
  }

  static #toLockState(value) {
    if (typeof value !== 'boolean') {
      return null;
    }
    return value ? DoorLock.LockState.Locked : DoorLock.LockState.Unlocked;
  }

  static #toIlluminance(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return null;
    }
    if (value === 0) {
      return 0;
    }
    return Math.min(65534, Math.max(1, Math.round(10000 * Math.log10(value) + 1)));
  }

  static #lightTemperatureToMireds(value) {
    if (!Number.isFinite(value)) {
      return 250;
    }
    return MatterBridgeServer.#scaleAndRoundNumber(
      value, 0, 1, MatterBridgeServer.#minColorTemperatureMireds, MatterBridgeServer.#maxColorTemperatureMireds,
    );
  }

  static #scaleNumber(value, minInput, maxInput, minOutput, maxOutput) {
    const scaledValue =
      ((value - minInput) / (maxInput - minInput)) * (maxOutput - minOutput) + minOutput;
    return Math.min(Math.max(scaledValue, minOutput), maxOutput);
  }

  static #scaleAndRoundNumber(...props) {
    return Math.round(MatterBridgeServer.#scaleNumber(...props));
  }

  static #ellipsizeString(value, maxBytes = 32) {
    if (typeof value !== 'string') {
      return null;
    }

    if (Bytes.utf8Length(value) <= maxBytes) {
      return value;
    }

    // Matter limits strings by UTF-8 bytes; the ellipsis itself occupies three.
    return `${Bytes.truncateUtf8(value, maxBytes - 3)}…`;
  }
}
