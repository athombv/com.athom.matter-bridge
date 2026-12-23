// A suffix identifies an instance of an official homey-lib capability.
// Driver-specific aliases must be matched separately.
export class CapabilityGroups {
  static #bases = new Set([
    'onoff', 'dim', 'light_hue', 'light_saturation', 'light_temperature', 'light_mode',
    'fan_speed', 'target_temperature', 'thermostat_mode', 'locked',
    'windowcoverings_set', 'windowcoverings_state', 'measure_temperature', 'measure_humidity',
    'measure_co', 'measure_co2', 'measure_pm1', 'measure_pm10', 'measure_pm25',
    'measure_luminance', 'alarm_motion', 'alarm_occupancy', 'alarm_contact', 'alarm_smoke',
    'alarm_water', 'measure_power', 'measure_voltage', 'measure_current',
    'meter_power', 'measure_battery', 'alarm_battery',
  ]);

  // Homey clears capabilitiesObj while a driver is starting. Retain only the
  // mapping inputs needed to recreate the endpoint types, never live readings.
  static definition(source) {
    const capabilitiesObj = {};
    for (const [id, capability] of Object.entries(source.capabilitiesObj ?? {})) {
      if (!CapabilityGroups.#bases.has(id.split('.')[0]) && id !== 'ac_mode') {
        continue;
      }

      const metadata = { value: null };
      for (const key of ['type', 'units', 'min', 'max', 'getable', 'setable']) {
        if (capability[key] != null) {
          metadata[key] = capability[key];
        }
      }
      if (capability.values) {
        metadata.values = capability.values.map(({ id }) => {
          return { id };
        });
      }
      capabilitiesObj[id] = metadata;
    }

    return {
      class: source.virtualClass || source.class,
      driverId: source.driverId ?? null,
      capabilitiesObj,
    };
  }

  static forDevice(source) {
    const groups = new Map([['', {}]]);
    const writeOnlyPower = new Set();

    for (const id of Object.keys(source.capabilitiesObj ?? {})) {
      const separator = id.indexOf('.');
      const base = separator < 0 ? id : id.slice(0, separator);
      let suffix = separator < 0 ? '' : id.slice(separator + 1);
      let key = base;

      if (!CapabilityGroups.#bases.has(base) || (separator >= 0 && !suffix)) {
        continue;
      }

      // Preserve established mappings and their endpoint identities. Other energy suffixes
      // do not define import/export direction, reset periods, or non-overlapping totals.
      if (base === 'meter_power' && suffix) {
        if (suffix !== 'imported' && suffix !== 'exported') {
          continue;
        }
        key = id;
        suffix = '';
      }
      if (id === 'target_temperature.cool' && source.capabilitiesObj.thermostat_mode) {
        key = id;
        suffix = '';
      }

      const capability = source.capabilitiesObj[id];
      // A toggle with no state feedback cannot supply Matter's OnOff attribute.
      // A readable switch with no report yet is still a valid switch.
      if (base === 'onoff' && capability.getable === false) {
        writeOnlyPower.add(suffix);
        continue;
      }

      const expectedUnits = {
        measure_pm1: 'µg/m³', measure_voltage: 'V', measure_current: 'A',
      }[base];

      if (expectedUnits) {
        const units = capability.units?.replaceAll('μ', 'µ');
        const wrongUnits = units !== undefined && units !== expectedUnits;
        const wrongType = capability.type !== undefined && capability.type !== 'number';

        if (wrongUnits || wrongType || capability.getable === false) {
          continue;
        }
      }

      const capabilities = groups.get(suffix) ?? {};
      capabilities[key] = id;
      groups.set(suffix, capabilities);
    }

    // Tuya Local remembers the last AC mode when powered off. It has no "off" enum value.
    const primaryIds = groups.get('');
    const isTuyaAc = source.driverId === 'homey:app:com.tuyalocal:air_conditioner' &&
      (source.virtualClass || source.class) === 'airconditioning';

    if (isTuyaAc && primaryIds.onoff && !primaryIds.thermostat_mode && source.capabilitiesObj?.ac_mode) {
      const { ac_mode: mode, onoff } = source.capabilitiesObj;
      const writableMode = mode.type === 'enum' && mode.setable === true && mode.getable !== false;
      const supportsCooling = mode.values?.some((entry) => {
        return entry.id === 'cool';
      });

      if (writableMode && supportsCooling && onoff?.setable === true) {
        primaryIds.thermostat_mode = 'ac_mode';
      }
    }

    const result = [];

    for (const suffix of [...groups.keys()].sort()) {
      const ids = groups.get(suffix);
      if (Object.keys(ids).length === 0 && groups.size > 1) {
        continue;
      }

      const capabilitiesObj = {};

      for (const [base, id] of Object.entries(ids)) {
        // Homey API can replace capabilitiesObj while these subscriptions stay active.
        Object.defineProperty(capabilitiesObj, base, {
          enumerable: true,
          get() {
            return source.capabilitiesObj[id];
          },
        });
      }

      const originalClass = source.virtualClass || source.class;
      let deviceClass = originalClass;

      // Lights can derive power from dim. Retain a socket's existing main
      // endpoint for its power meter even if the switch cannot be shared.
      const powerExcluded = writeOnlyPower.has(suffix);
      const primary = {
        light: powerExcluded ? ['dim'] : ['onoff', 'dim', 'light_hue', 'light_saturation', 'light_temperature'],
        socket: powerExcluded ? ['measure_power'] : ['onoff'],
        fan: ['onoff', 'fan_speed'],
        thermostat: ['target_temperature', 'thermostat_mode'],
        heatpump: ['target_temperature', 'thermostat_mode'],
        heater: ['target_temperature', 'thermostat_mode'],
        airconditioning: ['target_temperature', 'thermostat_mode'],
        lock: ['locked'],
        windowcoverings: ['windowcoverings_set', 'windowcoverings_state'],
        blinds: ['windowcoverings_set', 'windowcoverings_state'],
        shutterblinds: ['windowcoverings_set', 'windowcoverings_state'],
        curtain: ['windowcoverings_set', 'windowcoverings_state'],
      }[originalClass];
      const hasControl = primary?.some((id) => {
        return capabilitiesObj[id] !== undefined;
      });

      // A measurement-only channel must not advertise the source device's controls.
      if (primary && !hasControl) {
        deviceClass = 'sensor';
      } else if (powerExcluded && originalClass === 'airconditioning') {
        // Room Air Conditioner includes a mandatory OnOff cluster.
        deviceClass = 'thermostat';
      }

      result.push({
        suffix,
        ids,
        device: {
          id: source.id,
          class: deviceClass,
          separateModePower: ids.thermostat_mode === 'ac_mode',
          capabilitiesObj,
          async setCapabilityValue(write) {
            const capabilityId = ids[write.capabilityId];

            if (source.ready === false || !capabilityId || !source.capabilitiesObj[capabilityId] ||
              source.capabilitiesObj[capabilityId].setable === false) {
              throw new Error(`Capability ${write.capabilityId} cannot be controlled`);
            }

            return await source.setCapabilityValue({ ...write, capabilityId });
          },
        },
      });
    }

    return result;
  }
}
