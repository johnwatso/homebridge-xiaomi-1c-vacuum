import { XiaomiLocalClient } from './dist/mi-local.js';
import {
  CHARGING_LABELS,
  CONSUMABLES,
  DEVICE_STATUS_LABELS,
  FAULT_LABELS,
  RESET_ACTIONS,
  SUCTION_MODES,
  SUCTION_PIID,
  SUCTION_SIID,
  WATER_BOX_PIID,
  WATER_BOX_SIID,
  WATER_LEVEL_LABELS,
  WATER_LEVEL_PIID,
  WATER_LEVEL_SIID,
} from './dist/miot-spec.js';

const PROPERTY_SPECS = [
  { key: 'fault', siid: 3, piid: 1 },
  { key: 'status', siid: 3, piid: 2 },
  { key: 'battery', siid: 2, piid: 1 },
  { key: 'charging', siid: 2, piid: 2 },
  { key: 'suction', siid: SUCTION_SIID, piid: SUCTION_PIID },
  { key: 'waterBox', siid: WATER_BOX_SIID, piid: WATER_BOX_PIID },
  { key: 'waterLevel', siid: WATER_LEVEL_SIID, piid: WATER_LEVEL_PIID },
  ...CONSUMABLES.flatMap(item => [
    { key: `${item.key}Time`, siid: item.siid, piid: item.timePiid },
    { key: `${item.key}Life`, siid: item.siid, piid: item.lifePiid },
  ]),
];

const SUCTION_LABELS = Object.fromEntries(SUCTION_MODES.map(item => [item.mode, item.label]));

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function usage() {
  console.error('Usage: npm run check:local -- <ip> <token> <deviceId> [--find|--raw|--reset <main-brush|filter|side-brush>]');
  console.error('   or: XIAOMI_TOKEN=<token> npm run check:local -- <ip> <deviceId> [--find|--raw|--reset <main-brush|filter|side-brush>]');
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const envToken = process.env.XIAOMI_TOKEN?.trim();

  if (envToken && args.length >= 2 && (!args[2] || args[2].startsWith('--') || !/^[a-fA-F0-9]{32}$/.test(args[1]))) {
    const [address, did, command, commandArg] = args;
    return { address, token: envToken, did, command, commandArg };
  }

  const [address, token, did, command, commandArg] = args;
  return { address, token, did, command, commandArg };
}

function getValue(results, key) {
  const prop = PROPERTY_SPECS.find(item => item.key === key);
  return results.find(item => item.siid === prop.siid && item.piid === prop.piid)?.value;
}

function label(labels, value, fallback) {
  if (value === undefined) return 'Unknown';
  return labels[value] || `${fallback} ${value}`;
}

function printHumanSummary(results) {
  const fault = getValue(results, 'fault');
  const status = getValue(results, 'status');
  const battery = getValue(results, 'battery');
  const charging = getValue(results, 'charging');
  const suction = getValue(results, 'suction');
  const waterBox = getValue(results, 'waterBox');
  const waterLevel = getValue(results, 'waterLevel');

  console.log('');
  console.log('Vacuum summary');
  console.log('--------------');
  console.log(`Status: ${label(DEVICE_STATUS_LABELS, status, 'Unknown status')}`);
  console.log(`Fault: ${label(FAULT_LABELS, fault, 'Unknown fault')}`);
  console.log(`Battery: ${battery ?? 'Unknown'}%`);
  console.log(`Charging: ${label(CHARGING_LABELS, charging, 'Unknown charging state')}`);
  console.log(`Suction: ${label(SUCTION_LABELS, suction, 'Unknown suction mode')}`);
  console.log(`Water tank: ${waterBox === 1 ? 'Attached' : waterBox === 0 ? 'Not attached' : 'Unknown'}`);
  console.log(`Water flow: ${label(WATER_LEVEL_LABELS, waterLevel, 'Unknown water flow')}`);
  console.log('');
  console.log('Consumables');
  console.log('-----------');
  console.log(`Main brush: ${getValue(results, 'mainBrushLife') ?? '?'}% (${getValue(results, 'mainBrushTime') ?? '?'}h left)`);
  console.log(`Filter: ${getValue(results, 'filterLife') ?? '?'}% (${getValue(results, 'filterTime') ?? '?'}h left)`);
  console.log(`Side brush: ${getValue(results, 'sideBrushLife') ?? '?'}% (${getValue(results, 'sideBrushTime') ?? '?'}h left)`);
}

async function testAction() {
  const { address, token, did, command, commandArg } = parseArgs(process.argv);

  if (!address || !token || !did) {
    usage();
    process.exit(2);
  }

  const client = new XiaomiLocalClient(silentLogger, {
    ip: address,
    token,
    deviceId: did,
    connectAttempts: 5,
    requestTimeout: 15000,
  });

  try {
    console.log(`Connecting to vacuum at ${address}:54321...`);

    if (command === '--find') {
      console.log('Sending locate command...');
      const locateResult = await client.doAction(17, 1);
      console.log('Locate result:', JSON.stringify(locateResult, null, 2));
      return;
    }

    if (command === '--reset') {
      const action = RESET_ACTIONS[commandArg];
      if (!action) {
        usage();
        process.exitCode = 2;
        return;
      }

      console.log(`Resetting ${action.label.toLowerCase()} consumable counter...`);
      const resetResult = await client.doAction(action.siid, action.aiid);
      console.log('Reset result:', JSON.stringify(resetResult, null, 2));
      return;
    }

    console.log('Reading status, battery, charging state, suction mode, and consumables...');
    const result = await client.getProperties(
      PROPERTY_SPECS.map(({ siid, piid }) => ({ siid, piid })),
    );

    if (command === '--raw') {
      console.log('Property result:', JSON.stringify(result, null, 2));
    } else {
      printHumanSummary(result);
    }
  } catch (e) {
    console.error('Local check failed:', e.message);
    process.exitCode = 1;
  } finally {
    client.close();
  }
}

testAction();
