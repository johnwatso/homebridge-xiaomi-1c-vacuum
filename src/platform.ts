import { API, DynamicPlatformPlugin, Logger, MatterAccessory, PlatformAccessory, PlatformConfig } from 'homebridge';
import { isIP } from 'node:net';
import { OneCVacuumAccessory } from './accessory.js';
import { XiaomiLocalClient } from './mi-local.js';
import { getSupportedCleanModes, resolveAreaType, toMatterCleanModes } from './miot-spec.js';

const STARTUP_INFO_TIMEOUT_MS = 3000;
const STARTUP_INFO_RETRIES = 2;
const DEFAULT_MATTER_UPDATE_TIMEOUT_MS = 10000;

interface ValidatedRoom {
  areaId: number;
  name: string;
  areaType: number | null;
  floorNumber: number | null;
}

export class OneCMatterPlatform implements DynamicPlatformPlugin {
  public readonly accessories: PlatformAccessory[] = [];
  private cachedDockSwitch?: MatterAccessory;
  private vacuum?: OneCVacuumAccessory;
  private dockResetTimer?: NodeJS.Timeout;
  public client?: XiaomiLocalClient;

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.api.on('didFinishLaunching', async () => {
      this.log.debug('Executed didFinishLaunching callback');
      await this.discoverDevices();
    });

    this.api.on('shutdown', () => {
      this.log.debug('Shutting down OneCMatter platform');
      if (this.dockResetTimer) {
        clearTimeout(this.dockResetTimer);
        this.dockResetTimer = undefined;
      }
      this.vacuum?.stop();
      this.client?.close();
    });
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.push(accessory);
  }

  configureMatterAccessory(accessory: MatterAccessory) {
    if (accessory.context?.returnToDockSwitch === true) {
      this.cachedDockSwitch = accessory;
    }
  }

  private validateRooms(rawRooms: unknown): ValidatedRoom[] {
    if (!Array.isArray(rawRooms)) {
      return [];
    }

    const seenIds = new Set<number>();
    const valid: ValidatedRoom[] = [];

    for (const room of rawRooms) {
      if (!room || typeof room !== 'object') {
        this.log.warn('Ignoring invalid room entry in configuration.');
        continue;
      }

      const rawId = Number((room as { id?: unknown }).id);
      const rawName = typeof (room as { name?: unknown }).name === 'string'
        ? (room as { name: string }).name.trim()
        : '';

      if (!Number.isInteger(rawId) || rawId < 0) {
        this.log.warn(`Ignoring room "${rawName || 'unnamed'}" with invalid ID: ${(room as { id?: unknown }).id}`);
        continue;
      }

      if (!rawName) {
        this.log.warn(`Ignoring room ID ${rawId} with blank name.`);
        continue;
      }

      if (seenIds.has(rawId)) {
        this.log.warn(`Ignoring duplicate room ID ${rawId} ("${rawName}").`);
        continue;
      }

      seenIds.add(rawId);
      const rawFloor = (room as { floorNumber?: unknown }).floorNumber;
      const floorNumber =
        (typeof rawFloor === 'number' || (typeof rawFloor === 'string' && rawFloor.trim() !== '')) &&
        Number.isInteger(Number(rawFloor))
          ? Number(rawFloor)
          : null;
      const areaType = resolveAreaType(rawName, (room as { areaType?: unknown }).areaType);
      valid.push({ areaId: rawId, name: rawName, areaType, floorNumber });
    }

    return valid;
  }

  private async updateStateWithTimeout(
    uuid: string,
    cluster: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ) {
    const matter = this.api.matter!;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        matter.updateAccessoryState(uuid, cluster, payload),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error(`Matter state update for ${cluster} timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async discoverDevices() {
    if (!this.config.ip || !this.config.token || !this.config.deviceId) {
      this.log.error('Missing Local LAN configuration (IP, Token, or Device ID). Please check your config.json');
      return;
    }

    const tokenRegex = /^[a-fA-F0-9]{32}$/;
    const deviceIdRegex = /^\d+$/;

    if (isIP(this.config.ip) !== 4) {
      this.log.error(`Invalid IP address format: "${this.config.ip}". Please check your config.json`);
      return;
    }

    if (!tokenRegex.test(this.config.token)) {
      this.log.error('Invalid Token format. The local token must be exactly 32 hexadecimal characters.');
      return;
    }

    if (!deviceIdRegex.test(String(this.config.deviceId))) {
      this.log.error(`Invalid Device ID (DID) format: "${this.config.deviceId}". The device ID must be a numeric value.`);
      return;
    }

    this.client = new XiaomiLocalClient(this.log, this.config);

    const uuid = this.api.hap.uuid.generate(String(this.config.deviceId));
    const matterUpdateTimeout = Number(this.config.matterUpdateTimeout);
    const matterUpdateTimeoutMs = Number.isFinite(matterUpdateTimeout) && matterUpdateTimeout > 0
      ? matterUpdateTimeout
      : DEFAULT_MATTER_UPDATE_TIMEOUT_MS;

    // Check if we should use Matter
    if (this.api.isMatterEnabled()) {
      this.log.info('Matter is enabled. Registering as Matter accessory.');

      // Unregister any cached legacy HAP accessories to avoid duplicates/stale accessories in Homebridge
      if (this.accessories.length > 0) {
        this.log.info(`Removing ${this.accessories.length} cached legacy HAP accessories.`);
        this.api.unregisterPlatformAccessories('homebridge-1c-matter', 'OneCMatter', this.accessories);
        this.accessories.length = 0;
      }

      let firmwareRevision = '1.0.0';
      try {
        const info = await this.client.getDeviceInfo({
          timeoutMs: STARTUP_INFO_TIMEOUT_MS,
          retries: STARTUP_INFO_RETRIES,
        });
        if (info && info.fw_ver) {
          firmwareRevision = info.fw_ver;
          this.log.info(`Discovered vacuum firmware version: ${firmwareRevision}`);
        }
      } catch (e: any) {
        this.log.warn(`Could not fetch vacuum firmware version dynamically at startup (${e.message}). Using default "1.0.0".`);
      }

      const matter = this.api.matter!;
      const displayName = this.config.name || 'Xiaomi 1C Vacuum';

      const accessory: MatterAccessory = {
        UUID: uuid,
        displayName,
        deviceType: matter.deviceTypes.RoboticVacuumCleaner,
        manufacturer: 'Xiaomi',
        model: '1C Vacuum (MC1808)',
        serialNumber: String(this.config.deviceId),
        firmwareRevision,
        context: { device: { ip: this.config.ip, did: this.config.deviceId } },
        clusters: {
          rvcOperationalState: {
            operationalState: 0, // Stopped
            operationalError: { errorStateId: 0 },
            operationalStateList: [
              { operationalStateId: 0 }, // Stopped
              { operationalStateId: 1 }, // Running
              { operationalStateId: 2 }, // Paused
              { operationalStateId: 3 }, // Error
              { operationalStateId: 64 }, // SeekingCharger
              { operationalStateId: 65 }, // Charging
              { operationalStateId: 66 }, // Docked
            ],
          },
          rvcRunMode: {
            currentMode: 0,
            supportedModes: [
              { label: 'Idle', mode: 0, modeTags: [{ value: 16384 }] }, // RvcRunMode.ModeTag.Idle
              { label: 'Cleaning', mode: 1, modeTags: [{ value: 16385 }] }, // RvcRunMode.ModeTag.Cleaning
            ],
          },
          rvcCleanMode: {
            currentMode: 1,
            supportedModes: toMatterCleanModes(
              getSupportedCleanModes(this.config.enableMopModes === true),
            ),
          },
          powerSource: {
            batPercentRemaining: null,
            batChargeLevel: 0,
            batChargeState: 0,
          },
        },
      };

      // Experimental, opt-in: expose configured rooms as Matter service areas.
      if (this.config.enableRoomCleaning === true) {
        const rooms = this.validateRooms(this.config.rooms);
        if (rooms.length > 0) {
          const mapName = typeof this.config.mapName === 'string' && this.config.mapName.trim()
            ? this.config.mapName.trim()
            : 'Main Floor';
          accessory.clusters!.serviceArea = {
            supportedMaps: [{ mapId: 1, name: mapName }],
            supportedAreas: rooms.map(room => ({
              areaId: room.areaId,
              mapId: 1,
              areaInfo: {
                locationInfo: {
                  locationName: room.name,
                  floorNumber: room.floorNumber,
                  areaType: room.areaType,
                },
                landmarkInfo: null,
              },
            })),
            selectedAreas: [],
          };
          this.log.info(`Experimental room cleaning enabled with ${rooms.length} room(s) on map "${mapName}".`);
        }
      }

      const vacuum = new OneCVacuumAccessory(this, accessory, this.client);
      this.vacuum = vacuum;
      await matter.registerPlatformAccessories('homebridge-1c-matter', 'OneCMatter', [accessory]);

      if (this.config.enableReturnToDockSwitch === true) {
        const dockUuid = this.api.hap.uuid.generate(`${uuid}:return-to-dock`);
        const reset = () => this.updateStateWithTimeout(dockUuid, 'onOff', { onOff: false }, matterUpdateTimeoutMs);
        const on = async () => {
          await vacuum.returnToDock();
          if (this.dockResetTimer) {
            clearTimeout(this.dockResetTimer);
          }
          // Homebridge commits On after the command handler returns.
          this.dockResetTimer = setTimeout(() => {
            this.dockResetTimer = undefined;
            reset().catch(error => this.log.error('Could not reset dock switch:', error));
          }, 500);
        };
        const dockSwitch: MatterAccessory = {
          UUID: dockUuid,
          displayName: 'Return to Dock',
          deviceType: matter.deviceTypes.OnOffOutlet,
          serialNumber: `${this.config.deviceId}-dock`,
          manufacturer: 'Xiaomi',
          model: '1C Dock Control',
          context: { returnToDockSwitch: true },
          clusters: { onOff: { onOff: false } },
          handlers: {
            onOff: {
              on,
              off: async () => {},
              toggle: async () => {
                const state = await matter.getAccessoryState(dockUuid, 'onOff');
                if (!state?.onOff) await on();
              },
            },
          },
        };
        await matter.registerPlatformAccessories('homebridge-1c-matter', 'OneCMatter', [dockSwitch]);
        await reset();
      } else if (this.cachedDockSwitch) {
        await matter.unregisterPlatformAccessories('homebridge-1c-matter', 'OneCMatter', [this.cachedDockSwitch]);
      }
    } else {
      this.log.warn('Matter is NOT enabled. This plugin is optimized for Matter but will fallback to legacy mode if implemented.');
      // Legacy fallback could be implemented here if desired, but user wants Matter.
    }
  }
}
