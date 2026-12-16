export interface SuctionModeDefinition {
  label: string;
  mode: number;
  modeTags: Array<{ value: number }>;
}

export const SUCTION_MODES: SuctionModeDefinition[] = [
  { label: 'Quiet', mode: 0, modeTags: [{ value: 2 }, { value: 16385 }] },
  { label: 'Default', mode: 1, modeTags: [{ value: 0 }, { value: 16385 }] },
  { label: 'Medium', mode: 2, modeTags: [{ value: 16384 }, { value: 16385 }] },
  { label: 'Strong', mode: 3, modeTags: [{ value: 7 }, { value: 16385 }] },
];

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
