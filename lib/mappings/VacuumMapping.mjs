import { Endpoint } from '@matter/main';
import { RoboticVacuumCleanerDevice, RoboticVacuumCleanerRequirements } from '@matter/main/devices/robotic-vacuum-cleaner';
import { ModeBase } from '@matter/main/clusters/mode-base';
import { RvcRunMode } from '@matter/main/clusters/rvc-run-mode';
import { RvcOperationalState } from '@matter/main/clusters/rvc-operational-state';

const { OperationalState, ErrorState } = RvcOperationalState;
const { ModeChangeStatus } = ModeBase;
const states = new Map([
  ['cleaning', OperationalState.Running],
  ['spot_cleaning', OperationalState.Running],
  ['stopped', OperationalState.Stopped],
  ['charging', OperationalState.Charging],
  ['docked', OperationalState.Docked],
]);

export class VacuumMapping {
  static supports(device) {
    const state = device.capabilitiesObj?.vacuumcleaner_state;
    if ((device.virtualClass || device.class) !== 'vacuumcleaner' ||
        state?.type !== 'enum' || state.setable !== true || state.getable === false || !Array.isArray(state.values)) {
      return false;
    }
    const ids = new Set(state.values.map(({ id }) => { return id; }));
    return ids.has('cleaning') && ids.has('stopped') && ids.has('docked');
  }

  static canChooseMode(device) {
    return !!device.capabilitiesObj?.onoff && VacuumMapping.supports(device);
  }

  static isKnown(value) {
    return states.has(value);
  }

  static async add({ device, registerEndpoint, makeCapabilityInstance, endpointId }) {
    const currentState = () => {
      return states.get(device.capabilitiesObj.vacuumcleaner_state.value);
    };
    const request = async (value) => {
      if (currentState() === undefined) {
        return false;
      }
      try {
        await device.setCapabilityValue({ capabilityId: 'vacuumcleaner_state', value });
        return true;
      } catch {
        return false;
      }
    };

    class HomeyRunMode extends RoboticVacuumCleanerRequirements.RvcRunModeServer {
      async changeToMode({ newMode }) {
        if (newMode !== 0 && newMode !== 1) {
          return { status: ModeChangeStatus.UnsupportedMode, statusText: 'Only idle and cleaning are supported' };
        }
        if (currentState() === undefined) {
          return { status: ModeChangeStatus.InvalidInMode, statusText: 'Vacuum state is unknown' };
        }
        if (newMode !== this.state.currentMode && !await request(newMode === 1 ? 'cleaning' : 'stopped')) {
          return { status: ModeChangeStatus.GenericFailure, statusText: 'Homey rejected the command' };
        }
        return { status: ModeChangeStatus.Success, statusText: 'Success' };
      }
    }

    class HomeyOperationalState extends RoboticVacuumCleanerRequirements.RvcOperationalStateServer {
      async initialize() {
        await super.initialize();
        this.reactTo(this.events.operationalState$Changed, this.#reportCompletion);
      }

      #reportCompletion(state, previous) {
        if (previous === OperationalState.Running && state !== OperationalState.Running) {
          this.events.operationCompletion.emit({ completionErrorCode: ErrorState.NoError }, this.context);
        }
      }

      async goHome() {
        const state = currentState();
        let errorStateId = ErrorState.NoError;
        if (state !== OperationalState.Docked && state !== OperationalState.Charging && !await request('docked')) {
          errorStateId = ErrorState.UnableToCompleteOperation;
        }
        return { commandResponseState: { errorStateId } };
      }
    }

    const initial = currentState() ?? OperationalState.Stopped;
    const endpoint = new Endpoint(RoboticVacuumCleanerDevice.with(HomeyRunMode, HomeyOperationalState), {
      id: endpointId('vacuum'),
      rvcRunMode: {
        supportedModes: [
          { mode: 0, label: 'Idle', modeTags: [{ value: RvcRunMode.ModeTag.Idle }] },
          { mode: 1, label: 'Cleaning', modeTags: [{ value: RvcRunMode.ModeTag.Cleaning }] },
        ],
        currentMode: initial === OperationalState.Running ? 1 : 0,
      },
      rvcOperationalState: {
        operationalStateList: [...new Set([...states.values(), OperationalState.Error])].map((operationalStateId) => {
          return { operationalStateId };
        }),
        operationalState: initial,
        operationalError: { errorStateId: ErrorState.NoError },
        phaseList: null,
        currentPhase: null,
      },
    });
    await registerEndpoint(endpoint);

    // Only Homey reports confirm progress. A dock request can take several minutes.
    makeCapabilityInstance('vacuumcleaner_state', async (value) => {
      const operationalState = states.get(value);
      if (operationalState === undefined) {
        return;
      }
      await endpoint.set({
        rvcRunMode: { currentMode: operationalState === OperationalState.Running ? 1 : 0 },
        rvcOperationalState: { operationalState },
      });
    });
  }
}
