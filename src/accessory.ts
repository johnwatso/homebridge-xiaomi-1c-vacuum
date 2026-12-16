import type { MatterAccessory } from 'homebridge';
import { OneCMatterPlatform } from './platform.js';
import { XiaomiLocalClient } from './mi-local.js';
import {
  CLEAN_INFO_PIID,
  CLEAN_SIID,
  CLEAN_START_AIID,
  CONSUMABLES,
  CleanModeDefinition,
  MOP_MODES,
  SUCTION_PIID,
  SUCTION_SIID,
  WATER_BOX_PIID,
  WATER_BOX_SIID,
  WATER_LEVEL_PIID,
  WATER_LEVEL_SIID,
  WORK_MODE_PIID,
  WORK_MODE_ROOM,
  buildOfflineMatterError,
  clampBatteryPercent,
  describeFault,
  describeStatus,
  getSupportedCleanModes,
  mapBatteryToChargeLevel,
  mapFaultToMatterError,
} from './miot-spec.js';

const DEFAULT_MATTER_UPDATE_TIMEOUT_MS = 10000;
const DEFAULT_STATUS_UPDATE_WATCHDOG_MS = 90000;
const DEFAULT_POLL_INTERVAL_SECONDS = 30;
const IDENTIFY_DEDUP_WINDOW_MS = 2000;
// Mi Home changes are not pushed over the local miIO transport. Keep the
// Matter view fresh enough that Siri does not act on an old docked state.
const EXTERNAL_STATE_POLL_INTERVAL_MS = 5000;
const CONSUMABLES_POLL_INTERVAL_MS = 30 * 60 * 1000;
const SUCTION_REAPPLY_SKIP_WINDOW_MS = 5000;
const POST_COMMAND_REFRESH_DELAY_MS = 1500;
const OFF_DOCK_OFFLINE_ERROR_MS = 60 * 1000;
const DOCKED_OFFLINE_ERROR_MS = 5 * 60 * 1000;

export interface UpdateStatusOptions {
  bypassBackoff?: boolean;
  forcePublish?: boolean;
  includeConsumables?: boolean;
}

export class OneCVacuumAccessory {
  private isUpdating = false;
  private updateStartedAt = 0;
  private pollToken = 0;
  private commandEpoch = 0;
  private consecutiveFailures = 0;
  private outageStartedAt = 0;
  private outageWarned = false;
  private nextAllowedUpdate = 0;
  private readonly lastClusterState = new Map<string, string>();
  private lastConsumableSummary = '';
  private lastConsumablesPollAt = 0;
  private pendingConsumablesRefresh = false;
  private wasCleaning = false;
  private lastKnownStatus?: number;
  private lastNonZeroFault?: number;
  private reportedOfflineError = false;
  private lastIdentifyAt = Number.NEGATIVE_INFINITY;
  private selectedSuctionMode = 1;
  // Keep an explicit Matter selection authoritative until a clean starts.
  // The vacuum can report its previous mode while it is still idle.
  private selectedSuctionModeNeedsApply = false;
  private lastSuctionAppliedMode?: number;
  private lastSuctionAppliedAt = Number.NEGATIVE_INFINITY;
  private lastReportedSuctionMode?: number;
  private pollTimer?: NodeJS.Timeout;
  private pendingTimerKind?: 'poll' | 'command';
  private stopped = false;
  private readonly matterUpdateTimeoutMs: number;
  private readonly statusUpdateWatchdogMs: number;
  private readonly pollIntervalMs: number;
  private readonly enableMopModes: boolean;
  private readonly cleanModes: CleanModeDefinition[];

  constructor(
    private readonly platform: OneCMatterPlatform,
    private readonly accessory: MatterAccessory,
    private readonly client: XiaomiLocalClient,
  ) {
    this.enableMopModes = this.platform.config.enableMopModes === true;
    this.cleanModes = getSupportedCleanModes(this.enableMopModes);
    const matterUpdateTimeout = Number(this.platform.config.matterUpdateTimeout);
    const statusUpdateWatchdog = Number(this.platform.config.statusUpdateWatchdog);
    this.matterUpdateTimeoutMs = Number.isFinite(matterUpdateTimeout) && matterUpdateTimeout > 0
      ? matterUpdateTimeout
      : DEFAULT_MATTER_UPDATE_TIMEOUT_MS;
    this.statusUpdateWatchdogMs = Number.isFinite(statusUpdateWatchdog) && statusUpdateWatchdog > 0
      ? statusUpdateWatchdog
      : DEFAULT_STATUS_UPDATE_WATCHDOG_MS;
    const pollInterval = Number(this.platform.config.pollInterval);
    this.pollIntervalMs = (Number.isFinite(pollInterval) && pollInterval > 0
      ? pollInterval
      : DEFAULT_POLL_INTERVAL_SECONDS) * 1000;

    // Register handlers
    this.accessory.handlers = {
      identify: {
        identify: async () => {
          const now = Date.now();
          if (now - this.lastIdentifyAt < IDENTIFY_DEDUP_WINDOW_MS) {
            this.platform.log.debug('Ignoring duplicate Matter Identify command');
            return;
          }
          this.lastIdentifyAt = now;

          this.platform.log.info('Matter: Identify command');
          try {
            await this.client.doAction(17, 1); // Locate vacuum / play prompt
          } catch (error) {
            // Do not suppress a controller retry when the locate action itself failed.
            if (this.lastIdentifyAt === now) {
              this.lastIdentifyAt = Number.NEGATIVE_INFINITY;
            }
            throw error;
          }
          this.scheduleStatusUpdate();
        },
      },
      rvcOperationalState: {
        pause: async () => {
          this.platform.log.info('Matter: Pause command');
          this.commandEpoch++;
          await this.client.doAction(3, 2); // Stop Sweep
          this.reportedOfflineError = false;
          await this.setOptimisticRunState(2, 1);
          this.scheduleStatusUpdate();
        },
        resume: async () => {
          this.platform.log.info('Matter: Resume command');
          this.commandEpoch++;
          await this.applySelectedSuctionMode();
          await this.client.doAction(3, 1); // Start Sweep
          this.reportedOfflineError = false;
          this.selectedSuctionModeNeedsApply = false;
          await this.setOptimisticRunState(1, 1);
          this.scheduleStatusUpdate();
        },
        goHome: () => this.returnToDock(),
      },
      rvcRunMode: {
        changeToMode: async (args: any) => {
          const nextMode = Number(args?.newMode);
          if (nextMode !== 0 && nextMode !== 1) {
            throw new Error(`Unsupported run mode: ${args?.newMode}`);
          }

          this.platform.log.info('Matter: Change to mode', nextMode);
          this.commandEpoch++;
          const matter = this.platform.api.matter!;
          if (nextMode === 1) {
            const areaIds = await this.getSelectedRooms();
            if (areaIds.length) {
              await this.startRoomClean(areaIds);
            } else {
              await this.applySelectedSuctionMode();
              await this.client.doAction(3, 1);
            }
            this.selectedSuctionModeNeedsApply = false;
            this.reportedOfflineError = false;
            await this.updateClusterState(matter.clusterNames.RvcOperationalState, { operationalState: 1 }, true);
            // Homebridge's RvcRunMode behavior commits and caches currentMode when this handler returns.
            this.recordClusterState(matter.clusterNames.RvcRunMode, { currentMode: 1 });
          } else {
            await this.client.doAction(3, 2); // Stop Sweep
            this.reportedOfflineError = false;
            await this.updateClusterState(matter.clusterNames.RvcOperationalState, { operationalState: 0 }, true);
            this.recordClusterState(matter.clusterNames.RvcRunMode, { currentMode: 0 });
          }
          this.scheduleStatusUpdate();
        },
      },
      rvcCleanMode: {
        changeToMode: async (args: any) => {
          const nextMode = Number(args?.newMode);
          const mode = this.cleanModes.find(item => item.mode === nextMode);
          if (!mode) {
            throw new Error(`Unsupported clean mode: ${args?.newMode}`);
          }

          this.platform.log.info(`Matter: Change clean mode to ${mode.label}`);
          this.commandEpoch++;
          await this.client.setProperty(SUCTION_SIID, SUCTION_PIID, mode.suction); // Cleaning Mode / suction level
          if (mode.waterLevel !== undefined) {
            await this.client.setProperty(WATER_LEVEL_SIID, WATER_LEVEL_PIID, mode.waterLevel);
          }
          this.selectedSuctionMode = mode.mode;
          this.selectedSuctionModeNeedsApply = true;
          this.lastSuctionAppliedMode = mode.mode;
          this.lastSuctionAppliedAt = Date.now();
          const matter = this.platform.api.matter!;
          // Homebridge's RvcCleanMode behavior commits and caches currentMode when this handler returns.
          this.recordClusterState(matter.clusterNames.RvcCleanMode, { currentMode: mode.mode });
          this.scheduleStatusUpdate();
        },
      },
    };

    // Single coordinated polling loop: initial update after Matter registration settles.
    this.scheduleNextPoll(1000);
  }

  stop() {
    this.stopped = true;
    this.commandEpoch++;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
      this.pendingTimerKind = undefined;
    }
  }

  private scheduleNextPoll(delay: number, options?: UpdateStatusOptions, kind: 'poll' | 'command' = 'poll') {
    if (this.stopped) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.pendingTimerKind = kind;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      this.pendingTimerKind = undefined;
      void this.updateStatus(options);
    }, Math.max(0, delay));
  }

  private scheduleStatusUpdate(delay = POST_COMMAND_REFRESH_DELAY_MS) {
    this.scheduleNextPoll(delay, { bypassBackoff: true, forcePublish: false }, 'command');
  }

  async returnToDock() {
    this.platform.log.info('Matter: Go Home command');
    this.commandEpoch++;
    await this.client.doAction(2, 1);
    this.reportedOfflineError = false;
    await this.setOptimisticRunState(64, 0);
    this.scheduleStatusUpdate();
  }

  private async getSelectedRooms(): Promise<number[]> {
    if (!this.accessory.clusters?.serviceArea) return [];
    // Read the selection accepted by the Matter ServiceArea server, including
    // edits and clears made by other controllers before Start.
    const state = await this.platform.api.matter!.getAccessoryState(this.accessory.UUID, 'serviceArea');
    if (!Array.isArray(state?.selectedAreas)) {
      throw new Error('Cannot read the selected rooms for this clean');
    }
    return state.selectedAreas;
  }

  private async startRoomClean(areaIds: number[]) {
    const repeats = Number(this.platform.config.roomCleanRepeats ?? 1);
    const selectedMode = this.cleanModes.find(item => item.mode === this.selectedSuctionMode);
    const suction = this.selectedSuctionModeNeedsApply && selectedMode
      ? selectedMode.suction
      : Number(this.platform.config.roomCleanSuction ?? selectedMode?.suction ?? 1);
    const waterLevel = selectedMode?.waterLevel ?? 3;
    // mc1808 selects tuple: [roomId, repeats, suction, waterLevel, 1]
    const selects = areaIds.map(id => [Number(id), repeats, suction, waterLevel, 1]);
    const cleanInfo = JSON.stringify({ selects });

    this.platform.log.info(`Matter: Start room clean for area(s) ${areaIds.join(', ')} -> ${cleanInfo}`);
    await this.client.doAction(CLEAN_SIID, CLEAN_START_AIID, [
      { piid: WORK_MODE_PIID, value: WORK_MODE_ROOM },
      { piid: CLEAN_INFO_PIID, value: cleanInfo },
    ]);
  }

  private async setOptimisticRunState(operationalState: number, currentMode: number) {
    const matter = this.platform.api.matter!;
    await this.updateClusterState(matter.clusterNames.RvcOperationalState, { operationalState }, true);
    await this.updateClusterState(matter.clusterNames.RvcRunMode, { currentMode }, true);
  }

  private async applySelectedSuctionMode() {
    const mode = this.cleanModes.find(item => item.mode === this.selectedSuctionMode)!;
    const recentlyApplied =
      this.lastSuctionAppliedMode === mode.mode &&
      Date.now() - this.lastSuctionAppliedAt < SUCTION_REAPPLY_SKIP_WINDOW_MS;
    const alreadyConfirmed =
      !this.selectedSuctionModeNeedsApply &&
      this.lastReportedSuctionMode === mode.mode;

    if (recentlyApplied || alreadyConfirmed) {
      return;
    }

    this.platform.log.info(`Matter: Apply ${mode.label} clean mode before cleaning`);
    await this.client.setProperty(SUCTION_SIID, SUCTION_PIID, mode.suction);
    if (mode.waterLevel !== undefined) {
      await this.client.setProperty(WATER_LEVEL_SIID, WATER_LEVEL_PIID, mode.waterLevel);
    }
    this.lastSuctionAppliedMode = mode.mode;
    this.lastSuctionAppliedAt = Date.now();
  }

  private recordClusterState(clusterName: string, payload: Record<string, any>) {
    const cacheKey = `${this.accessory.UUID}:${clusterName}`;
    this.lastClusterState.set(cacheKey, JSON.stringify(payload));
  }

  private async updateClusterState(clusterName: string, payload: Record<string, any>, force = false) {
    const cacheKey = `${this.accessory.UUID}:${clusterName}`;
    const serialized = JSON.stringify(payload);

    if (!force && this.lastClusterState.get(cacheKey) === serialized) {
      return;
    }

    const matter = this.platform.api.matter!;
    await this.withTimeout(
      matter.updateAccessoryState(this.accessory.UUID, clusterName, payload),
      this.matterUpdateTimeoutMs,
      `Matter state update for ${clusterName}`,
    );
    this.lastClusterState.set(cacheKey, serialized);
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;

    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async updateStatus(
    forceOrOptions: boolean | UpdateStatusOptions = false,
    includeConsumablesArg?: boolean,
  ) {
    if (this.stopped) return;

    const bypassBackoff = typeof forceOrOptions === 'boolean'
      ? forceOrOptions
      : (forceOrOptions.bypassBackoff ?? false);
    const forcePublish = typeof forceOrOptions === 'boolean'
      ? forceOrOptions
      : (forceOrOptions.forcePublish ?? false);
    const explicitConsumables = typeof forceOrOptions === 'boolean'
      ? includeConsumablesArg
      : (forceOrOptions.includeConsumables ?? includeConsumablesArg);

    const now = Date.now();
    if (this.isUpdating) {
      const updateAge = now - this.updateStartedAt;
      if (updateAge > this.statusUpdateWatchdogMs) {
        this.platform.log.warn(`Previous status update has been running for ${Math.round(updateAge / 1000)} seconds; allowing a fresh poll.`);
        this.isUpdating = false;
      } else {
        this.platform.log.debug('Skipping status update because a previous update is still running');
        return;
      }
    }
    if (!bypassBackoff && now < this.nextAllowedUpdate) {
      this.platform.log.debug('Skipping status update during temporary backoff');
      return;
    }

    const shouldIncludeConsumables = explicitConsumables !== undefined
      ? explicitConsumables
      : (
          this.lastConsumablesPollAt === 0 ||
          this.pendingConsumablesRefresh ||
          now - this.lastConsumablesPollAt >= Math.max(this.pollIntervalMs, CONSUMABLES_POLL_INTERVAL_MS)
        );

    this.isUpdating = true;
    this.updateStartedAt = now;
    const pollToken = ++this.pollToken;
    const epochAtStart = this.commandEpoch;
    let vacuumReadSucceeded = false;
    try {
      const props = await this.client.getProperties([
        { siid: 3, piid: 1 }, // Fault
        { siid: 3, piid: 2 }, // Status
        { siid: 2, piid: 1 }, // Battery Level
        { siid: SUCTION_SIID, piid: SUCTION_PIID }, // Cleaning Mode / suction level
        ...(this.enableMopModes ? [
          { siid: WATER_BOX_SIID, piid: WATER_BOX_PIID }, // Water tank attached
          { siid: WATER_LEVEL_SIID, piid: WATER_LEVEL_PIID }, // Water flow level
        ] : []),
        ...(shouldIncludeConsumables ? CONSUMABLES.flatMap(item => [
          { siid: item.siid, piid: item.timePiid },
          { siid: item.siid, piid: item.lifePiid },
        ]) : []),
      ]);

      if (this.stopped || pollToken !== this.pollToken || epochAtStart !== this.commandEpoch) return;

      const fault = props.find((p: any) => p.siid === 3 && p.piid === 1)?.value;
      const status = props.find((p: any) => p.siid === 3 && p.piid === 2)?.value;
      if (typeof status !== 'number' || !Number.isFinite(status)) {
        throw new Error('Vacuum poll returned no valid operating status');
      }
      vacuumReadSucceeded = true;
      this.lastKnownStatus = status;
      if (fault !== undefined && fault !== 0) {
        this.lastNonZeroFault = fault;
      } else if (status === 6 || status === 13 || [1, 7, 12].includes(status)) {
        this.lastNonZeroFault = undefined;
      }
      const battery = props.find((p: any) => p.siid === 2 && p.piid === 1)?.value;
      const cleaningMode = props.find((p: any) => p.siid === SUCTION_SIID && p.piid === SUCTION_PIID)?.value;
      const waterBoxAttached = this.enableMopModes
        ? props.find((p: any) => p.siid === WATER_BOX_SIID && p.piid === WATER_BOX_PIID)?.value
        : undefined;
      const waterLevel = this.enableMopModes
        ? props.find((p: any) => p.siid === WATER_LEVEL_SIID && p.piid === WATER_LEVEL_PIID)?.value
        : undefined;
      const consumables = CONSUMABLES.map(item => ({
        ...item,
        time: props.find((p: any) => p.siid === item.siid && p.piid === item.timePiid)?.value,
        life: props.find((p: any) => p.siid === item.siid && p.piid === item.lifePiid)?.value,
      }));

      this.platform.log.debug(`Vacuum status: ${describeStatus(status)}, fault: ${describeFault(fault)}`);
      if (fault !== undefined && fault !== 0) {
        this.platform.log.warn(`Vacuum fault ${fault}: ${describeFault(fault)}`);
      }
      if (shouldIncludeConsumables) {
        this.logConsumables(consumables);
        this.lastConsumablesPollAt = Date.now();
        this.pendingConsumablesRefresh = false;
      }

      // Map Dreame 1C status to Matter RVC Operational State.
      // DeviceStatus: 1 Sweeping, 2 Idle, 3 Paused, 4 Error, 5 GoCharging, 6 Charging, 12 SweepingAndMopping, 13 ChargingComplete
      // Matter OperationalState: 0: Stopped, 1: Running, 2: Paused, 3: Error,
      // 64: SeekingCharger, 65: Charging, 66: Docked.
      let opState = 0;
      if ([1, 7, 12].includes(status)) opState = 1;
      else if (status === 3) opState = 2;
      else if (status === 4 || (fault !== undefined && fault !== 0)) opState = 3;
      else if (status === 5) opState = 64;
      // Do not infer a docked state from the charging property. When the 1C
      // is moved with Mi Home's remote control, it can remain Idle while
      // retaining a stale "charging / docked" value. Reporting Docked makes
      // Siri reject Go Home before it reaches this plugin. Status 6 and 13
      // are the device's explicit charging and fully-docked states.
      else if (status === 13) opState = 66;
      else if (status === 6) opState = 65;

      const isActiveCleaning = [1, 7, 12].includes(status);
      if (this.wasCleaning && !isActiveCleaning && status !== 3) {
        this.pendingConsumablesRefresh = true;
      }
      this.wasCleaning = isActiveCleaning || status === 3;

      const matter = this.platform.api.matter!;
      await this.updateClusterState(matter.clusterNames.RvcOperationalState, {
        operationalState: opState,
        operationalError: mapFaultToMatterError(fault, status),
      }, forcePublish);

      if (this.stopped || pollToken !== this.pollToken || epochAtStart !== this.commandEpoch) return;

      // Map to RvcRunMode
      await this.updateClusterState(matter.clusterNames.RvcRunMode, {
        currentMode: (isActiveCleaning || status === 3) ? 1 : 0,
      }, forcePublish);

      if (this.stopped || pollToken !== this.pollToken || epochAtStart !== this.commandEpoch) return;

      let reportedMode: number | undefined;
      if (this.enableMopModes && (waterBoxAttached === 1 || status === 7 || status === 12) && waterLevel !== undefined) {
        const mopMatch = MOP_MODES.find(mode => mode.waterLevel === Number(waterLevel));
        if (mopMatch) {
          reportedMode = mopMatch.mode;
        }
      }
      if (reportedMode === undefined && cleaningMode !== undefined) {
        reportedMode = Number(cleaningMode);
      }

      if (reportedMode !== undefined) {
        const isSupportedMode = this.cleanModes.some(mode => mode.mode === reportedMode);
        if (isSupportedMode) {
          this.lastReportedSuctionMode = reportedMode;
          if (!this.selectedSuctionModeNeedsApply) {
            this.selectedSuctionMode = reportedMode;
            await this.updateClusterState(matter.clusterNames.RvcCleanMode, {
              currentMode: reportedMode,
            }, forcePublish);
          }
        } else {
          this.platform.log.warn(`Vacuum reported unsupported clean mode: ${reportedMode}`);
        }
      }

      if (this.stopped || pollToken !== this.pollToken || epochAtStart !== this.commandEpoch) return;

      // Battery (PowerSource cluster)
      if (typeof battery === 'number' && Number.isFinite(battery)) {
        const clampedBattery = clampBatteryPercent(battery);
        // As above, trust the operational status rather than the charging
        // property: Mi Home remote control can leave the latter stale after
        // the vacuum is physically moved away from its dock.
        let chargeState = 3; // IsNotCharging
        if (status === 13) {
          chargeState = 2; // IsAtFullCharge
        } else if (status === 6) {
          chargeState = 1; // IsCharging
        }

        // Matter batPercentRemaining is 0-200 (0.5% steps)
        await this.updateClusterState(matter.clusterNames.PowerSource, {
          batPercentRemaining: clampedBattery * 2,
          batChargeLevel: mapBatteryToChargeLevel(clampedBattery),
          batChargeState: chargeState,
        }, forcePublish);
      }

      if (this.stopped || pollToken !== this.pollToken || epochAtStart !== this.commandEpoch) return;
      if (this.outageWarned || this.consecutiveFailures >= 2) {
        const seconds = Math.round((Date.now() - this.outageStartedAt) / 1000);
        this.platform.log.info(`Vacuum status refresh recovered after ${seconds}s (${this.consecutiveFailures} failed polls)`);
      }
      this.consecutiveFailures = 0;
      this.outageWarned = false;
      this.reportedOfflineError = false;
      this.nextAllowedUpdate = 0;
    } catch (e: any) {
      if (this.stopped || pollToken !== this.pollToken || epochAtStart !== this.commandEpoch) return;
      if (this.consecutiveFailures === 0) this.outageStartedAt = now;
      this.consecutiveFailures++;
      const baseInterval = Math.min(this.pollIntervalMs, EXTERNAL_STATE_POLL_INTERVAL_MS);
      const backoff = Math.min(baseInterval * 2 ** (this.consecutiveFailures - 1), 5 * 60 * 1000);
      this.nextAllowedUpdate = Date.now() + backoff;
      const message = `Vacuum status refresh failed: ${e.message}. Next poll in ${backoff / 1000}s`;
      if (this.consecutiveFailures === 2) {
        this.outageWarned = true;
        this.platform.log.warn(message);
      } else {
        this.platform.log.debug(message);
      }

      if (!vacuumReadSucceeded && !this.reportedOfflineError) {
        const outageDurationMs = Date.now() - this.outageStartedAt;
        const isOffDock = this.lastKnownStatus !== undefined && this.lastKnownStatus !== 6 && this.lastKnownStatus !== 13;
        const offlineThresholdMs = isOffDock ? OFF_DOCK_OFFLINE_ERROR_MS : DOCKED_OFFLINE_ERROR_MS;
        if (outageDurationMs >= offlineThresholdMs) {
          const offlineError = buildOfflineMatterError(this.lastKnownStatus, this.lastNonZeroFault);
          this.platform.log.warn(
            `Vacuum has been offline for ${Math.round(outageDurationMs / 1000)}s; reporting Error state to Matter (${offlineError.errorStateDetails})`,
          );
          try {
            const matter = this.platform.api.matter!;
            await this.updateClusterState(matter.clusterNames.RvcOperationalState, {
              operationalState: 3,
              operationalError: offlineError,
            });
            await this.updateClusterState(matter.clusterNames.RvcRunMode, { currentMode: 0 });
            this.reportedOfflineError = true;
          } catch (matterErr: any) {
            this.platform.log.debug('Could not publish offline error state to Matter:', matterErr.message);
          }
        }
      }
    } finally {
      if (pollToken === this.pollToken) {
        this.isUpdating = false;
        this.updateStartedAt = 0;
      }
      if (!this.stopped && this.pendingTimerKind !== 'command') {
        const baseInterval = Math.min(this.pollIntervalMs, EXTERNAL_STATE_POLL_INTERVAL_MS);
        const delay = this.nextAllowedUpdate > Date.now()
          ? this.nextAllowedUpdate - Date.now()
          : baseInterval;
        this.scheduleNextPoll(delay);
      }
    }
  }

  private logConsumables(consumables: Array<{ label: string; time: any; life: any }>) {
    if (this.platform.config.enableConsumableLogs === false) {
      return;
    }

    const summary = consumables
      .filter(item => item.life !== undefined || item.time !== undefined)
      .map(item => `${item.label}: ${item.life ?? '?'}% (${item.time ?? '?'}h left)`)
      .join(', ');

    if (!summary || summary === this.lastConsumableSummary) {
      return;
    }

    this.lastConsumableSummary = summary;
    this.platform.log.info(`Vacuum consumables: ${summary}`);

    const lowThreshold = Number(this.platform.config.lowConsumableThreshold ?? 20);
    for (const item of consumables) {
      if (typeof item.life === 'number' && item.life <= lowThreshold) {
        this.platform.log.warn(`${item.label} life is low: ${item.life}% remaining`);
      }
    }
  }
}
