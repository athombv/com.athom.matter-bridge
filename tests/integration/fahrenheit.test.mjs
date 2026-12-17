import assert from 'node:assert/strict';
import test from 'node:test';
import { Write } from '@matter/main/protocol';
import { Thermostat } from '@matter/main/clusters/thermostat';
import { TemperatureMeasurement } from '@matter/main/clusters/temperature-measurement';
import { createBridge } from './support/bridge.mjs';
import { eventually } from './support/eventually.mjs';

test('US Homey converts driver temperatures through its Fahrenheit API in both directions', { timeout: 120000 }, async (t) => {
  const { homey, matter, byType } = await createBridge(t, { types: ['thermostat', 'measure-temperature'] });
  const { thermostat } = byType;
  const target = thermostat.capabilitiesObj.target_temperature;
  assert.equal(target.units, '°F');
  assert.deepEqual([target.min, target.value, target.max], [50, 70, 86]);

  const cluster = Thermostat.Cluster;
  const setpoint = await matter.path(thermostat, cluster, 'occupiedHeatingSetpoint');
  assert.equal(await matter.value(setpoint), 2111);
  assert.equal(await matter.value(await matter.path(thermostat, cluster, 'minHeatSetpointLimit')), 1000);
  assert.equal(await matter.value(await matter.path(thermostat, cluster, 'maxHeatSetpointLimit')), 3000);

  // The driver uses Celsius. SHS reports 20.5 °C as 69 °F through the API.
  await matter.expectUpdate(homey, thermostat, 'target_temperature', 20.5, cluster, 'occupiedHeatingSetpoint', 2056, { report: true });
  await matter.expectUpdate(homey, byType['measure-temperature'], 'measure_temperature', 25,
    TemperatureMeasurement.Cluster, 'measuredValue', 2500, { report: true });
  assert.deepEqual((await homey.fixture(thermostat)).commands, []);

  const result = await matter.interaction.write(Write(Write.Attribute({
    endpoint: setpoint.endpointId, cluster, attributes: 'occupiedHeatingSetpoint', value: 2250,
  })));
  for (const response of result) {
    assert.equal(response.status, 0);
  }
  await eventually('The driver must receive the half-degree setpoint', async () => {
    return (await homey.fixture(thermostat)).commands.at(-1)?.value;
  }, 22.5);
  assert.deepEqual((await homey.fixture(thermostat)).commands, [
    { capability: 'target_temperature', value: 22.5, accepted: true },
  ]);
});
