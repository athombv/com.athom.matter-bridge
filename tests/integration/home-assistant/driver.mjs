import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { HomeyClient } from '../support/HomeyClient.mjs';
import { eventually } from '../support/eventually.mjs';
import { APP_ID } from '../../../scripts/integration/config.mjs';
import { mappings } from '../../mappings/manifest.mjs';
import * as clusters from '@matter/main/clusters';

const homey = new HomeyClient();
await homey.connect();
const devices = await homey.fixtureDevices();
const sources = new Map();
const cases = [];

// Pick a non-null transition for each attribute. Keep sibling channels distinct
// and use the fully closed position for HA's cover state assertion.
function selectUpdate(fixture, attribute, source) {
  const options = attribute.updates.filter(([value]) => {
    return value !== null && value !== source;
  });
  const id = attribute.capabilityId;
  const separateChannel = fixture.id === 'electrical-channels' && id.endsWith('.secondary');
  const exported = fixture.id === 'energy-totals' && id === 'meter_power.exported';
  const heating = id.startsWith('target_temperature') && !id.includes('.cool');

  if (separateChannel || exported || heating || id.startsWith('windowcoverings_')) {
    return options[0];
  }
  if (id.startsWith('meter_power')) {
    return options[1];
  }
  return options.at(-1);
}

for (const [index, fixture] of mappings.entries()) {
  const device = devices['mapping-' + index];
  sources.set(fixture.id, device);
  const endpoints = {};
  for (const endpoint of fixture.endpoints) {
    endpoints[endpoint.id] = endpoint.id;
  }
  const attributes = fixture.attributes.map((attribute) => {
    const cluster = clusters[attribute.cluster];
    const path = [endpoints[attribute.endpoint], cluster.id, cluster.attributes[attribute.name].id].join('/');
    const source = fixture.capabilities[attribute.capabilityId].value;
    const [input, expected] = selectUpdate(fixture, attribute, source);
    return { path, name: attribute.name, capability: attribute.capabilityId, initial: attribute.initial, input, expected, source };
  });
  const commands = structuredClone(fixture.commands);
  const writes = (fixture.writes ?? []).map((write) => {
    const cluster = clusters[write.cluster];
    const path = [endpoints[write.endpoint ?? 'main'], cluster.id, cluster.attributes[write.attribute].id].join('/');

    return { ...write, path };
  });

  // Start each operation away from its target so a no-op cannot mask a lost write.
  for (const operation of [...commands, ...writes]) {
    const prep = { ...operation.prepare };

    for (const [id, capability] of Object.entries(fixture.capabilities)) {
      const current = prep[id] ?? capability.value;

      if (operation.writes[id] !== current) {
        prep[id] = current;
        continue;
      }

      const contract = fixture.attributes.find((entry) => { return entry.capabilityId === id; });
      const alternative = contract.updates.find(([value]) => { return value !== null && value !== current; });
      prep[id] = alternative[0];
    }
    for (const id of Object.keys(prep)) {
      if (!device.capabilities.includes(id)) {
        throw new Error(fixture.id + id);
      }
    }
    operation.prep = prep;
  }

  cases.push({
    id: fixture.id, serial: device.id.replaceAll('-', ''),
    endpoints,
    attributes, commands, writes,
  });
}

async function addVirtualSocket() {
  const zone = sources.get('socket').zone;
  const session = await homey.request('/manager/drivers/pairsession', {
    method: 'POST', body: { type: 'pair', driverId: 'homey:virtualdrivervirtualsocket:driver', zoneId: zone },
  });
  const path = `/manager/drivers/pairsession/${session.id}`;
  try {
    const socket = await homey.request(`${path}/device`, {
      method: 'POST', body: { name: 'Virtual socket', zone, data: { id: randomUUID() }, store: {}, settings: {} },
    });
    await homey.share(socket.id, true);
    return { id: 'virtual-socket', serial: socket.id.replaceAll('-', '') };
  } finally {
    await homey.request(path, { method: 'DELETE' });
  }
}

async function handle(request) {
  if (request.share) {
    const device = sources.get(request.share.id);
    await homey.share(device.id, request.share.enabled);
    return {};
  }
  if (request.restart) {
    await homey.stopBridge();
    await homey.startBridge();
    return {};
  }
  if (request.createVirtualSocket) {
    return await addVirtualSocket();
  }
  if (request.createLightGroup) {
    const members = request.createLightGroup.map((key) => { return sources.get(key); });
    const name = 'Chandelier';
    await homey.request('/manager/devices/group', {
      method: 'POST',
      body: {
        name, class: 'light', zoneId: members[0].zone,
        deviceIds: members.map((member) => { return member.id; }),
      },
    });
    let group;
    await eventually('The built-in light group must be selectable', async () => {
      const list = await homey.request(`/app/${APP_ID}/devices`);
      group = list.find((entry) => { return entry.name === name; });
      return group?.support.canShare;
    }, true);
    await homey.share(group.id, true);
    return { id: 'group', serial: group.id.replaceAll('-', '') };
  }
  if (request.start) {
    const state = await homey.state();
    if (state.commissioned) {
      throw new Error('Already paired');
    }
    return { version: homey.version, cases, code: state.qrPairingCode ?? state.pairing.qrPairingCode };
  }
  if (request.snapshot) {
    const current = await homey.fixtureDevices();
    const snapshot = {};
    for (const [index, fixture] of mappings.entries()) {
      const item = current['mapping-' + index];
      const values = {};
      for (const [key, capability] of Object.entries(item.capabilitiesObj)) {
        values[key] = capability.value;
      }
      snapshot[fixture.id] = values;
    }
    return snapshot;
  }

  const result = {};
  const ids = request.observe ?? Object.keys(request.updates ?? {});
  // Bound concurrent requests to the fixture app on small CI runners.
  const batchSize = 5;
  for (let i = 0; i < ids.length; i += batchSize) {
    const updatePromises = ids.slice(i, i + batchSize).map(async (key) => {
      const device = sources.get(key);
      if (request.updates?.[key]) {
        await homey.report(device, request.updates[key]);
      }
      const { commands } = await homey.fixture(device);
      if (commands.length) {
        result[key] = commands.map(({ capability, value, accepted }) => {
          if (!accepted) {
            throw new Error('Driver rejected ' + key);
          }
          return [capability, value];
        });
        await homey.control(device, { operation: 'clear-commands' });
      }
    });
    await Promise.all(updatePromises);
  }
  return result;
}

const server = createServer((socket) => {
  async function serve() {
    for await (const line of createInterface({ input: socket })) {
      const response = await handle(JSON.parse(line));
      socket.write(JSON.stringify(response, (key, value) => { return typeof value === 'bigint' ? Number(value) : value; }) + '\n');
    }
  }
  serve().catch((error) => {
    console.error(error);
    socket.destroy();
  });
});
server.listen(15932, '127.0.0.1', () => { console.log('Prepared', cases.length, 'SHS', homey.version); });
