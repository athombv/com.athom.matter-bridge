'use strict';

module.exports = {
  async getState({ homey }) {
    return homey.app.getState();
  },
  async getDevice({ homey, params }) {
    // Pairing can return before the SDK has registered the device. Let the
    // existing readiness poll wait for registration as well as onInit.
    const driver = homey.drivers.getDriver(params.profile);
    const device = driver.getDevices().find((candidate) => {
      return candidate.getData().id === params.id;
    });

    return device?.snapshot() ?? { initialized: false };
  },
  async controlDevice({ homey, params, body }) {
    return await homey.app.getFixture(params.profile, params.id).control(body);
  },
};
