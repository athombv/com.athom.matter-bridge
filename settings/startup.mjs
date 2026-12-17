// Homey can serve the settings page before the SDK has registered the app's API.
export async function loadInitialState(readState) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const state = await readState();
      if (typeof state.commissioned === 'boolean') {
        return state;
      }
    } catch (error) {
      const message = String(error?.message ?? error).toLowerCase();
      const starting = [
        'app not running',
        'app not ready',
        'missing implementation for api endpoint "getstate"',
        'server not ready',
      ].includes(message);

      if (!starting) {
        throw error;
      }
    }

    await new Promise((resolve) => { setTimeout(resolve, 1000); });
  }

  throw new Error('Matter Bridge is still starting. Please reopen settings in a moment.');
}
