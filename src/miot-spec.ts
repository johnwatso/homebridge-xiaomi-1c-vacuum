export interface SuctionModeDefinition {
  label: string;
  mode: number;
  modeTags: Array<{ value: number }>;
}

export interface CleanModeDefinition extends SuctionModeDefinition {
  suction: number;
  waterLevel?: number;
}

export const SUCTION_MODES: CleanModeDefinition[] = [
  { label: 'Quiet', mode: 0, suction: 0, modeTags: [{ value: 2 }, { value: 16385 }] },
  { label: 'Default', mode: 1, suction: 1, modeTags: [{ value: 0 }, { value: 16385 }] },
  { label: 'Medium', mode: 2, suction: 2, modeTags: [{ value: 16384 }, { value: 16385 }] },
  { label: 'Strong', mode: 3, suction: 3, modeTags: [{ value: 7 }, { value: 16385 }] },
];

export const MOP_MODES: CleanModeDefinition[] = [
  { label: 'Vacuum & Mop (Low)', mode: 4, suction: 1, waterLevel: 1, modeTags: [{ value: 6 }, { value: 16385 }, { value: 16386 }] },
  { label: 'Vacuum & Mop (Medium)', mode: 5, suction: 2, waterLevel: 2, modeTags: [{ value: 0 }, { value: 16385 }, { value: 16386 }] },
  { label: 'Vacuum & Mop (High)', mode: 6, suction: 3, waterLevel: 3, modeTags: [{ value: 7 }, { value: 16385 }, { value: 16386 }] },
];

export function getSupportedCleanModes(enableMopModes: boolean): CleanModeDefinition[] {
  return enableMopModes ? [...SUCTION_MODES, ...MOP_MODES] : [...SUCTION_MODES];
}

export function toMatterCleanModes(modes: CleanModeDefinition[]): SuctionModeDefinition[] {
  return modes.map(({ label, mode, modeTags }) => ({ label, mode, modeTags }));
}

export const SUCTION_SIID = 18;
export const SUCTION_PIID = 6;
export const WATER_BOX_SIID = 18;
export const WATER_BOX_PIID = 9;
export const WATER_LEVEL_SIID = 18;
export const WATER_LEVEL_PIID = 20;

export const WATER_LEVEL_LABELS: Record<number, string> = {
  1: 'Low',
  2: 'Medium',
  3: 'High',
};

export const DEVICE_STATUS_LABELS: Record<number, string> = {
  1: 'Cleaning',
  2: 'Idle',
  3: 'Paused',
  4: 'Error',
  5: 'Returning to dock',
  6: 'Charging',
  7: 'Mopping',
  12: 'Sweeping and mopping',
  13: 'Charging complete',
  14: 'Upgrading',
};

export const FAULT_LABELS: Record<number, string> = {
  0: 'No fault',
  1: 'Left wheel error',
  2: 'Right wheel error',
  3: 'Cliff sensor error',
  4: 'Low battery',
  5: 'Main brush blocked',
  6: 'Side brush error',
  7: 'Fan error',
  8: 'Dust compartment or water tank issue',
  9: 'Charging error',
  10: 'Water shortage',
  11: 'Vacuum is lifted or off the ground',
  12: 'Stuck or trapped',
  13: 'Restricted area or virtual wall detected',
  14: 'Dust compartment missing',
  15: 'Water tank missing',
};

export const CHARGING_LABELS: Record<number, string> = {
  1: 'Charging',
  2: 'Discharging',
  4: 'Charging / docked',
  5: 'Returning to charger',
};

export const CONSUMABLES = [
  { key: 'mainBrush', label: 'Main brush', siid: 26, timePiid: 1, lifePiid: 2 },
  { key: 'filter', label: 'Filter', siid: 27, timePiid: 2, lifePiid: 1 },
  { key: 'sideBrush', label: 'Side brush', siid: 28, timePiid: 1, lifePiid: 2 },
] as const;

export const RESET_ACTIONS: Record<string, { label: string; siid: number; aiid: number }> = {
  'main-brush': { label: 'Main brush', siid: 26, aiid: 1 },
  filter: { label: 'Filter', siid: 27, aiid: 1 },
  'side-brush': { label: 'Side brush', siid: 28, aiid: 1 },
};

// Segment ("room") cleaning, exposed via the Matter ServiceArea cluster.
// dreame.vacuum.mc1808: action siid 18 / aiid 1 (start-clean), with work-mode
// piid 1 = 18 (room mode) and clean-info piid 21 = {"selects":[[id,repeats,suction,3,1]]}.
export const CLEAN_SIID = 18;
export const CLEAN_START_AIID = 1;
export const WORK_MODE_PIID = 1;
export const CLEAN_INFO_PIID = 21;
export const WORK_MODE_ROOM = 18;

const FAULT_TO_MATTER_ERROR_ID: Record<number, number> = {
  1: 76, // WheelsJammed
  2: 76, // WheelsJammed
  3: 78, // NavigationSensorObscured
  4: 72, // LowBattery
  5: 77, // BrushJammed
  6: 77, // BrushJammed
  10: 68, // WaterTankEmpty
  12: 65, // Stuck
  13: 73, // CannotReachTargetArea
  14: 66, // DustBinMissing
  15: 69, // WaterTankMissing
};

export function describeStatus(status: number | undefined): string {
  return status === undefined ? 'Unknown' : DEVICE_STATUS_LABELS[status] || `Unknown status ${status}`;
}

export function describeFault(fault: number | undefined): string {
  return fault === undefined ? 'Unknown fault' : FAULT_LABELS[fault] || `Unknown fault ${fault}`;
}

export function mapFaultToMatterError(
  fault: number | undefined,
  status?: number,
): {
  errorStateId: number;
  errorStateDetails?: string;
} {
  if (fault !== undefined && fault !== 0) {
    return {
      errorStateId: FAULT_TO_MATTER_ERROR_ID[fault] ?? 2, // UnableToCompleteOperation
      errorStateDetails: describeFault(fault).slice(0, 64),
    };
  }

  if (status === 4) {
    return {
      errorStateId: 2, // UnableToCompleteOperation
      errorStateDetails: 'Vacuum reported an error',
    };
  }

  return { errorStateId: 0 };
}

export function buildOfflineMatterError(
  lastKnownStatus: number | undefined,
  lastNonZeroFault: number | undefined,
): {
  errorStateId: number;
  errorStateDetails: string;
} {
  if (lastNonZeroFault !== undefined && lastNonZeroFault !== 0) {
    const base = mapFaultToMatterError(lastNonZeroFault);
    return {
      errorStateId: base.errorStateId,
      errorStateDetails: `${describeFault(lastNonZeroFault)} (vacuum offline)`.slice(0, 64),
    };
  }

  if (lastKnownStatus === 5) {
    return {
      errorStateId: 64, // FailedToFindChargingDock
      errorStateDetails: 'Vacuum offline while returning to dock',
    };
  }

  if (lastKnownStatus !== undefined && lastKnownStatus !== 6 && lastKnownStatus !== 13) {
    return {
      errorStateId: 2, // UnableToCompleteOperation
      errorStateDetails: 'Vacuum offline away from dock (stuck or powered off)',
    };
  }

  return {
    errorStateId: 2, // UnableToCompleteOperation
    errorStateDetails: 'Vacuum offline or powered off',
  };
}

export function clampBatteryPercent(battery: number): number {
  return Math.max(0, Math.min(100, Math.round(battery)));
}

export function mapBatteryToChargeLevel(percent: number): number {
  if (percent <= 10) return 2; // Critical
  if (percent <= 20) return 1; // Warning
  return 0; // Ok
}

// Official Matter CommonAreaNamespace semantic tags (0..95, excluding reserved 40, 48, 73).
export const AREA_TYPES: Record<string, number> = {
  Bathroom: 6,
  Bedroom: 7,
  Closet: 14,
  Corridor: 16,
  Den: 20,
  Dining: 21,
  Ensuite: 26,
  Entrance: 27,
  Entryway: 28,
  FamilyRoom: 29,
  Foyer: 30,
  Garage: 34,
  GuestBathroom: 38,
  GuestBedroom: 39,
  GuestRoom: 41,
  Gym: 42,
  Hallway: 43,
  KidsRoom: 45,
  KidsBedroom: 46,
  Kitchen: 47,
  LaundryRoom: 49,
  Library: 51,
  LivingRoom: 52,
  Lounge: 53,
  MediaTvRoom: 54,
  MudRoom: 55,
  Nursery: 57,
  Office: 58,
  Pantry: 61,
  PlayRoom: 65,
  PrimaryBathroom: 68,
  PrimaryBedroom: 69,
  SittingRoom: 81,
  StorageRoom: 86,
  Studio: 87,
  Study: 88,
  SunRoom: 89,
  UtilityRoom: 92,
  Workshop: 94,
  Toilet: 95,
};

const RESERVED_AREA_TYPE_IDS = new Set([40, 48, 73]);
const AREA_TYPE_BY_LOWER_KEY = new Map<string, number>(
  Object.entries(AREA_TYPES).map(([key, value]) => [key.toLowerCase(), value]),
);

const AREA_NAME_MATCHERS: Array<[RegExp, number]> = [
  [/\b(?:primary|master|main)\s+bedroom\b/, AREA_TYPES.PrimaryBedroom],
  [/\bguest\s+bedroom\b/, AREA_TYPES.GuestBedroom],
  [/\b(?:kids|children)\s+bedroom\b/, AREA_TYPES.KidsBedroom],
  [/\b(?:primary|master|main)\s+bath(?:room)?\b/, AREA_TYPES.PrimaryBathroom],
  [/\bguest\s+bath(?:room)?\b/, AREA_TYPES.GuestBathroom],
  [/\bliving\s+room\b/, AREA_TYPES.LivingRoom],
  [/\bdining\s+room\b/, AREA_TYPES.Dining],
  [/\blaundry\s+room\b/, AREA_TYPES.LaundryRoom],
  [/\bfamily\s+room\b/, AREA_TYPES.FamilyRoom],
  [/\b(?:media|tv)\s+room\b/, AREA_TYPES.MediaTvRoom],
  [/\bplay\s*room\b/, AREA_TYPES.PlayRoom],
  [/\butility\s+room\b/, AREA_TYPES.UtilityRoom],
  [/\bstorage\s+room\b/, AREA_TYPES.StorageRoom],
  [/\bmud\s*room\b/, AREA_TYPES.MudRoom],
  [/\bsun\s*room\b/, AREA_TYPES.SunRoom],
  [/\bsitting\s+room\b/, AREA_TYPES.SittingRoom],
  [/\b(?:kids|children)\s+room\b/, AREA_TYPES.KidsRoom],
  [/\bguest\s+room\b/, AREA_TYPES.GuestRoom],
  [/\bkitchen\b/, AREA_TYPES.Kitchen],
  [/\bbedroom\b/, AREA_TYPES.Bedroom],
  [/\bbath(?:room)?\b/, AREA_TYPES.Bathroom],
  [/\bensuite\b/, AREA_TYPES.Ensuite],
  [/\bhall(?:way)?\b/, AREA_TYPES.Hallway],
  [/\bcorridor\b/, AREA_TYPES.Corridor],
  [/\blounge\b/, AREA_TYPES.Lounge],
  [/\boffice\b/, AREA_TYPES.Office],
  [/\bstudy\b/, AREA_TYPES.Study],
  [/\bdining\b/, AREA_TYPES.Dining],
  [/\blaundry\b/, AREA_TYPES.LaundryRoom],
  [/\bgarage\b/, AREA_TYPES.Garage],
  [/\bentry(?:way)?\b/, AREA_TYPES.Entryway],
  [/\bentrance\b/, AREA_TYPES.Entrance],
  [/\bfoyer\b/, AREA_TYPES.Foyer],
  [/\bpantry\b/, AREA_TYPES.Pantry],
  [/\b(?:closet|wardrobe)\b/, AREA_TYPES.Closet],
  [/\bnursery\b/, AREA_TYPES.Nursery],
  [/\bgym\b/, AREA_TYPES.Gym],
  [/\bstudio\b/, AREA_TYPES.Studio],
  [/\bden\b/, AREA_TYPES.Den],
  [/\blibrary\b/, AREA_TYPES.Library],
  [/\b(?:toilet|wc)\b/, AREA_TYPES.Toilet],
  [/\bworkshop\b/, AREA_TYPES.Workshop],
];

function isValidAreaTypeId(id: number): boolean {
  return Number.isInteger(id) && id >= 0 && id <= 95 && !RESERVED_AREA_TYPE_IDS.has(id);
}

export function resolveAreaType(roomName: string, configuredAreaType?: unknown): number | null {
  if (typeof configuredAreaType === 'number' && isValidAreaTypeId(configuredAreaType)) {
    return configuredAreaType;
  }

  if (typeof configuredAreaType === 'string') {
    const trimmed = configuredAreaType.trim();
    if (trimmed) {
      if (/^\d+$/.test(trimmed)) {
        const numeric = Number(trimmed);
        if (isValidAreaTypeId(numeric)) {
          return numeric;
        }
      }
      const normalizedKey = trimmed.replace(/[\s_-]+/g, '').toLowerCase();
      const matched = AREA_TYPE_BY_LOWER_KEY.get(normalizedKey);
      if (matched !== undefined) {
        return matched;
      }
    }
  }

  const normalizedName = roomName
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  for (const [pattern, areaType] of AREA_NAME_MATCHERS) {
    if (pattern.test(normalizedName)) {
      return areaType;
    }
  }

  return null;
}
