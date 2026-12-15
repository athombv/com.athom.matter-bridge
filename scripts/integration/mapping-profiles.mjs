import { mappings } from '../../tests/mappings/manifest.mjs';

// Keep driver IDs and advertised labels short even for long manifest IDs.
export const mappingProfiles = {};
for (const [index, fixture] of mappings.entries()) {
  const values = {};
  const commands = {};
  const options = {};
  for (const [id, capability] of Object.entries(fixture.capabilities)) {
    values[id] = capability.value;
    if (capability.setable) {
      commands[id] = true;
    }

    const base = id.split('.')[0];
    if (base === 'target_temperature') {
      const { min, max, step } = capability;
      options[id] = { min, max, step };
    }
    if (base === 'thermostat_mode') {
      const modes = capability.values.map(({ id }) => {
        return { id, title: { en: id } };
      });
      options[id] = { values: modes };
    }
  }

  mappingProfiles[`mapping-${index}`] = {
    id: fixture.id, class: fixture.class, virtualClass: fixture.virtualClass, values, commands, options,
  };
}
