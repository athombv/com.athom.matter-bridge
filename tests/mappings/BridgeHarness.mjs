import { RvcRunMode } from '@matter/main/clusters/rvc-run-mode';
import { RvcOperationalState } from '@matter/main/clusters/rvc-operational-state';
import { inspect } from 'node:util';
import { FanControl } from '@matter/main/clusters/fan-control';
import { PowerSource } from '@matter/main/clusters/power-source';
import { PowerTopology } from '@matter/main/clusters/power-topology';
import { ElectricalEnergyMeasurement } from '@matter/main/clusters/electrical-energy-measurement';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ControllerBehavior, Environment, fromJson, Logger, ServerNode } from '@matter/main';
import { ClientInteraction, Invoke, PeerSet, Read, Write, Subscribe } from '@matter/main/protocol';
import { Identify } from '@matter/main/clusters/identify';
import { Groups } from '@matter/main/clusters/groups';
import { BasicInformation } from '@matter/main/clusters/basic-information';
import { GroupKeyManagement } from '@matter/main/clusters/group-key-management';
import { AccessControl } from '@matter/main/clusters/access-control';
import { Descriptor } from '@matter/main/clusters/descriptor';
import { BridgedDeviceBasicInformation } from '@matter/main/clusters/bridged-device-basic-information';
import { ScenesManagement } from '@matter/main/clusters/scenes-management';
import { AirQuality } from '@matter/main/clusters/air-quality';
import { OnOff } from '@matter/main/clusters/on-off';
import { LevelControl } from '@matter/main/clusters/level-control';
import { ColorControl } from '@matter/main/clusters/color-control';
import { Thermostat } from '@matter/main/clusters/thermostat';
import { DoorLock } from '@matter/main/clusters/door-lock';
import { WindowCovering } from '@matter/main/clusters/window-covering';
import { ElectricalPowerMeasurement } from '@matter/main/clusters/electrical-power-measurement';
import { TemperatureMeasurement } from '@matter/main/clusters/temperature-measurement';
import { RelativeHumidityMeasurement } from '@matter/main/clusters/relative-humidity-measurement';
import { CarbonMonoxideConcentrationMeasurement } from '@matter/main/clusters/carbon-monoxide-concentration-measurement';
import { CarbonDioxideConcentrationMeasurement } from '@matter/main/clusters/carbon-dioxide-concentration-measurement';
import { Pm1ConcentrationMeasurement } from '@matter/main/clusters/pm1-concentration-measurement';
import { Pm10ConcentrationMeasurement } from '@matter/main/clusters/pm10-concentration-measurement';
import { Pm25ConcentrationMeasurement } from '@matter/main/clusters/pm25-concentration-measurement';
import { IlluminanceMeasurement } from '@matter/main/clusters/illuminance-measurement';
import { BooleanState } from '@matter/main/clusters/boolean-state';
import { OccupancySensing } from '@matter/main/clusters/occupancy-sensing';
import { SmokeCoAlarm } from '@matter/main/clusters/smoke-co-alarm';
import { MatterBridgeServer } from '../../lib/MatterBridgeServer.mjs';

import { eventually } from './eventually.mjs';
import { SimulatedDevice } from './SimulatedDevice.mjs';

Logger.level = 'fatal';

export class BridgeHarness {
  static #clusters = {
    FanControl,
    RvcRunMode,
    RvcOperationalState,
    PowerSource,
    PowerTopology,
    ElectricalEnergyMeasurement,
    Identify,
    Groups,
    BasicInformation,
    GroupKeyManagement,
    AccessControl,
    Descriptor,
    BridgedDeviceBasicInformation,
    ScenesManagement,
    AirQuality,
    OnOff,
    LevelControl,
    ColorControl,
    Thermostat,
    DoorLock,
    WindowCovering,
    ElectricalPowerMeasurement,
    TemperatureMeasurement,
    RelativeHumidityMeasurement,
    CarbonMonoxideConcentrationMeasurement,
    CarbonDioxideConcentrationMeasurement,
    Pm1ConcentrationMeasurement,
    Pm10ConcentrationMeasurement,
    Pm25ConcentrationMeasurement,
    IlluminanceMeasurement,
    BooleanState,
    OccupancySensing,
    SmokeCoAlarm,
  };

  static async create(fixtures, { serverClass = MatterBridgeServer, storageFixture, bridgeOptions = {} } = {}) {
    const harness = new BridgeHarness();
    harness.directory = await mkdtemp(join(tmpdir(), 'bridge-mappings-'));
    harness.devices = Object.fromEntries(
      fixtures.map((fixture) => {
        return [fixture.id, new SimulatedDevice(fixture)];
      }),
    );
    harness.manager = new EventEmitter();
    harness.manager.connect = async () => {};
    harness.manager.getDevices = async () => {
      return harness.devices;
    };
    harness.manager.getDevice = async ({ id }) => {
      return harness.devices[id];
    };
    harness.errors = [];
    harness.reports = new Map();
    const discriminator = randomInt(1, 4096);
    harness.options = {
      api: {
        devices: harness.manager,
        drivers: {
          connect: async () => {},
          getDrivers: async () => {
            return {};
          },
        },
      },
      debug: (...messages) => {
        if (String(messages[0]).startsWith('Error')) {
          harness.errors.push(messages.join(' '));
        }
      },
      deviceName: 'Mapping bridge',
      vendorName: 'Test',
      vendorId: 65521,
      productName: 'Mapping bridge',
      productId: 32768,
      uniqueId: 'mapping-bridge',
      serialNumber: 'mapping-test',
      passcode: 20202022,
      discriminator,
      port: 0,
      storageServiceLocation: harness.directory,
      enabledDeviceIds: new Set(Object.keys(harness.devices)),
      ...bridgeOptions,
    };

    try {
      for (const [path, contents] of Object.entries(storageFixture?.files ?? {})) {
        const target = join(harness.directory, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, contents);
      }

      harness.bridge = new serverClass(harness.options);
      await harness.bridge.start();
      assert.deepEqual(harness.errors, [], 'Every shared device must initialize');

      const environment = new Environment('mapping-controller', Environment.default);
      environment.vars.set('storage.path', harness.directory);
      harness.controller = await ServerNode.create(
        ServerNode.RootEndpoint.with(ControllerBehavior),
        {
          id: 'mapping-controller',
          environment,
          network: { port: 0 },
          controller: { adminFabricLabel: 'Mapping tests' },
        },
      );

      if (storageFixture) {
        await harness.controller.start();
        harness.peer = await harness.controller.peers.forAddress(
          fromJson(storageFixture.peerAddress),
        );
      } else {
        harness.peer = await harness.controller.peers.commission({
          passcode: harness.options.passcode,
          longDiscriminator: discriminator,
          timeout: 10000,
          onAttestationFailure: true,
        });
      }
      await harness.peer.start();
      await harness.subscribe();
      return harness;
    } catch (error) {
      try {
        await harness.close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Mapping setup and cleanup failed');
      }
      throw error;
    }
  }

  async subscribe() {
    // The SDK's automatic reconnect subscription replaces other subscriptions on the same fabric.
    // Keep one explicit subscription so every report reaches the test observer after restart too.
    await this.peer.set({ network: { autoSubscribe: false } });
    await this.readInteraction?.close();
    const peer = this.controller.env.get(PeerSet).for(this.peer.state.commissioning.peerAddress);
    this.readInteraction = new ClientInteraction({
      environment: this.peer.env,
      exchangeProvider: peer.exchangeProvider,
    });
    this.reports.clear();
    // Share the direct protocol interaction with reads. Installing endpoint cache
    // updates during rapid re-sharing can race the controller's peer teardown.
    this.subscription = await this.readInteraction.subscribe({
      ...Subscribe({ attributes: [{}], minIntervalFloor: 0, maxIntervalCeiling: 60, keepSubscriptions: false }),
      updated: async (chunks) => {
        for await (const chunk of chunks) {
          for await (const report of chunk) {
            if (report.kind !== 'attr-value') {
              continue;
            }

            this.reports.set(BridgeHarness.key(report.path), report.value);
            await this.onReport?.(report);
          }
        }
      },
    });
    const initialReports = await this.readRaw();

    for (const report of initialReports) {
      if (report.kind !== 'attr-value') {
        continue;
      }

      const key = BridgeHarness.key(report.path);
      if (!this.reports.has(key)) {
        this.reports.set(key, report.value);
      }
    }
  }

  async restart(whileStopped) {
    const port = this.bridge.serverNode.state.network.operationalPort;
    await this.subscription.close();
    this.subscription = undefined;
    await this.controller.env
      .get(PeerSet)
      .for(this.peer.state.commissioning.peerAddress)
      .disconnect(new Error('Mapping restart'));
    await this.peer.cancel();
    await this.bridge.stop();
    await whileStopped?.();
    this.bridge = new MatterBridgeServer({ ...this.options, port });
    await this.bridge.start();
    await this.peer.start();
    await this.subscribe();
  }

  static key(path) {
    return `${path.endpointId}.${path.clusterId}.${path.attributeId}`;
  }

  endpoint(deviceId, id = 'main') {
    const endpoint = [...(this.bridge.deviceEndpointInstances[deviceId] ?? [])].find((item) => {
      return item.id === id;
    });
    assert.ok(endpoint, `${deviceId}/${id} exists: ${this.errors.join('; ')}`);
    return endpoint.number;
  }

  static cluster(name) {
    const cluster = BridgeHarness.#clusters[name];
    assert.ok(cluster, `Unknown Matter cluster: ${name}`);
    return cluster;
  }

  async readRaw(paths = [{}]) {
    const result = [];

    // Both numeric reads and subscriptions run independently of the endpoint cache.
    for await (const chunk of this.readInteraction.read(Read({ attributes: paths }))) {
      for await (const report of chunk) {
        result.push(report);
      }
    }

    return result;
  }

  async read(endpointId, clusterName, attributeName) {
    const path = BridgeHarness.#attributePath(endpointId, clusterName, attributeName);
    const reports = await this.readRaw([path]);
    const report = reports.find((item) => {
      return item.kind === 'attr-value';
    });
    assert.ok(
      report,
      `Missing ${endpointId}/${clusterName}/${attributeName}: ${inspect(reports)}`,
    );
    return report.value;
  }

  async expectReport(endpointId, clusterName, attributeName, expected) {
    const path = BridgeHarness.#attributePath(endpointId, clusterName, attributeName);
    const key = BridgeHarness.key(path);

    await eventually(
      () => {
        const value = this.reports.get(key);
        assert.ok(
          this.reports.has(key),
          `No subscription report for ${clusterName}.${attributeName}`,
        );
        assert.deepEqual(value, expected);
      },
      `Subscription ${endpointId}/${clusterName}/${attributeName} did not become ${inspect(expected)}`,
      clusterName === 'PowerSource' ? 15000 : 5000,
    );
  }

  static #attributePath(endpointId, clusterName, attributeName) {
    const cluster = BridgeHarness.cluster(clusterName);
    const globalAttributes = {
      featureMap: 65532,
      attributeList: 65531,
      acceptedCommandList: 65529,
    };
    const attributeId = cluster.attributes[attributeName]?.id ?? globalAttributes[attributeName];

    assert.notEqual(
      attributeId,
      undefined,
      `Unknown Matter attribute: ${clusterName}.${attributeName}`,
    );

    return { endpointId, clusterId: cluster.id, attributeId };
  }

  async invoke(endpoint, cluster, command, fields) {
    if (fields && Object.keys(fields).length === 0) {
      fields = undefined;
    }
    const responses = [];
    for await (const chunk of this.peer.interaction.invoke(
      Invoke({
        commands: [{ endpoint, cluster: BridgeHarness.cluster(cluster).Cluster, command, fields }],
      }),
    )) {
      responses.push(...chunk);
      for (const response of chunk) {
        if (response.kind === 'cmd-status' && response.status !== 0) {
          throw new Error(`Command failed: ${response.status}`);
        }
      }
    }
    return responses;
  }

  async write(endpoint, cluster, attribute, value) {
    const result = await this.peer.interaction.write(
      Write(
        Write.Attribute({
          endpoint,
          cluster: BridgeHarness.cluster(cluster).Cluster,
          attributes: attribute,
          value,
        }),
      ),
    );
    for (const response of result) {
      if (response.status !== 0) {
        throw new Error(`Write failed: ${response.status}`);
      }
    }
  }

  async close() {
    const errors = [];
    const cleanupSteps = [
      () => {
        return this.subscription?.close();
      },
      () => {
        return this.readInteraction?.close();
      },
      () => {
        return this.peer?.stop();
      },
      // The server can still be sending the final report after a re-share. Keep
      // the controller socket open until the server has finished its exchanges.
      () => {
        return this.bridge?.stop();
      },
      () => {
        return this.controller?.peers.close();
      },
      () => {
        return this.controller?.close();
      },
      () => {
        return Environment.default.runtime.close();
      },
    ];

    if (this.directory) {
      cleanupSteps.push(() => {
        return rm(this.directory, { recursive: true, force: true });
      });
    }

    // A failed cleanup step must not strand the remaining controller, bridge, or temporary state.
    for (const cleanup of cleanupSteps) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.length) {
      throw new AggregateError(errors, 'Mapping harness cleanup failed');
    }
  }
}
