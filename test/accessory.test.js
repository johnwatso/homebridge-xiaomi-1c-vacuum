import assert from 'node:assert/strict';
import test from 'node:test';

import { OneCVacuumAccessory } from '../dist/accessory.js';

const logger = () => ({ debug() {}, error() {}, info() {}, warn() {} });

function createFixture(t, config = {}, propertyValues = {}) {
  const scheduledTimeouts = [];
  const clearedTimeouts = [];
  let timerSeq = 0;

  t.mock.method(global, 'setTimeout', (callback, delay) => {
    const handle = { id: ++timerSeq, delay, callback };
    scheduledTimeouts.push(handle);
    return handle;
  });
  t.mock.method(global, 'clearTimeout', handle => {
    if (handle) clearedTimeouts.push(handle);
  });

  const updates = [];
  const actions = [];
  const clientCalls = [];
  const propRequests = [];
  const matter = {
    clusterNames: {
      RvcOperationalState: 'rvcOperationalState',
      RvcRunMode: 'rvcRunMode',
      RvcCleanMode: 'rvcCleanMode',
      PowerSource: 'powerSource',
    },
    updateAccessoryState: async (uuid, cluster, payload) => {
      updates.push({ uuid, cluster, payload });
    },
  };
  const client = {
    doAction: async (...args) => {
      actions.push(args);
      clientCalls.push({ method: 'doAction', args });
    },
    getProperties: async (props) => {
      propRequests.push(props);
      return [
        { siid: 3, piid: 1, value: propertyValues.fault ?? 0 },
        { siid: 3, piid: 2, value: propertyValues.status ?? 1 },
        { siid: 2, piid: 1, value: propertyValues.battery ?? 80 },
        { siid: 18, piid: 6, value: propertyValues.cleaningMode ?? 3 },
        { siid: 18, piid: 9, value: propertyValues.waterBox ?? 0 },
        { siid: 18, piid: 20, value: propertyValues.waterLevel ?? 2 },
        { siid: 26, piid: 1, value: propertyValues.mainBrushTime ?? 270 },
        { siid: 26, piid: 2, value: propertyValues.mainBrushLife ?? 90 },
        { siid: 27, piid: 2, value: propertyValues.filterTime ?? 120 },
        { siid: 27, piid: 1, value: propertyValues.filterLife ?? 80 },
        { siid: 28, piid: 1, value: propertyValues.sideBrushTime ?? 170 },
        { siid: 28, piid: 2, value: propertyValues.sideBrushLife ?? 85 },
      ];
    },
    setProperty: async (...args) => {
      clientCalls.push({ method: 'setProperty', args });
    },
  };
  const accessory = { UUID: 'test-vacuum', handlers: {} };
  const platform = { api: { matter }, config, log: logger() };

  const controller = new OneCVacuumAccessory(platform, accessory, client);
  return {
    accessory,
    actions,
    clearedTimeouts,
    client,
    clientCalls,
    controller,
    log: platform.log,
    matter,
    propRequests,
    propertyValues,
    scheduledTimeouts,
    updates,
  };
}

test('maps a cleaning status response to Matter clusters and omits unused charging property', async t => {
  const { controller, propRequests, updates } = createFixture(t);

  await controller.updateStatus();

  assert.equal(propRequests[0].some(p => p.siid === 2 && p.piid === 2), false);
  assert.deepEqual(updates, [
    {
      uuid: 'test-vacuum',
      cluster: 'rvcOperationalState',
      payload: { operationalState: 1, operationalError: { errorStateId: 0 } },
    },
    { uuid: 'test-vacuum', cluster: 'rvcRunMode', payload: { currentMode: 1 } },
    { uuid: 'test-vacuum', cluster: 'rvcCleanMode', payload: { currentMode: 3 } },
    {
      uuid: 'test-vacuum',
      cluster: 'powerSource',
      payload: { batPercentRemaining: 160, batChargeLevel: 0, batChargeState: 3 },
    },
  ]);
});

test('go-home handler sends the expected action and optimistic Matter state', async t => {
  const { accessory, actions, scheduledTimeouts, updates } = createFixture(t);

  await accessory.handlers.rvcOperationalState.goHome();

  assert.deepEqual(actions, [[2, 1]]);
  assert.deepEqual(updates, [
    { uuid: 'test-vacuum', cluster: 'rvcOperationalState', payload: { operationalState: 64 } },
    { uuid: 'test-vacuum', cluster: 'rvcRunMode', payload: { currentMode: 0 } },
  ]);
  assert.equal(scheduledTimeouts.at(-1).delay, 1500);
});

test('reapplies selected suction mode after 5s window, and skips duplicate write within 5s', async t => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const { accessory, clientCalls } = createFixture(t);

  // Within 5s window (e.g. 9 AM automation setting suction then starting 1s later)
  await accessory.handlers.rvcCleanMode.changeToMode({ newMode: 2 });
  clientCalls.length = 0;
  now += 1000;
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(clientCalls, [
    { method: 'doAction', args: [3, 1] },
  ]);

  // Outside 5s window (e.g. set while idle, started later)
  await accessory.handlers.rvcCleanMode.changeToMode({ newMode: 3 });
  clientCalls.length = 0;
  now += 6000;
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(clientCalls, [
    { method: 'setProperty', args: [18, 6, 3] },
    { method: 'doAction', args: [3, 1] },
  ]);
});

test('does not let an idle status poll overwrite a pending suction selection', async t => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const { accessory, clientCalls, controller } = createFixture(t, {}, { cleaningMode: 0 });

  await accessory.handlers.rvcCleanMode.changeToMode({ newMode: 3 });
  now += 6000;
  await controller.updateStatus();
  clientCalls.length = 0;
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });

  assert.deepEqual(clientCalls, [
    { method: 'setProperty', args: [18, 6, 3] },
    { method: 'doAction', args: [3, 1] },
  ]);
});

test('uses standard suction before first poll and skips redundant write once confirmed', async t => {
  const { accessory, clientCalls, controller } = createFixture(t, {}, { cleaningMode: 1 });

  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(clientCalls, [
    { method: 'setProperty', args: [18, 6, 1] },
    { method: 'doAction', args: [3, 1] },
  ]);

  await controller.updateStatus();
  clientCalls.length = 0;
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(clientCalls, [
    { method: 'doAction', args: [3, 1] },
  ]);
});

test('coalesces duplicate Matter Identify commands', async t => {
  const { accessory, actions } = createFixture(t);

  await accessory.handlers.identify.identify();
  await accessory.handlers.identify.identify();

  assert.deepEqual(actions, [[17, 1]]);
});

test('allows another Matter Identify command after the deduplication window', async t => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const { accessory, actions } = createFixture(t);

  await accessory.handlers.identify.identify();
  now += 2000;
  await accessory.handlers.identify.identify();

  assert.deepEqual(actions, [[17, 1], [17, 1]]);
});

test('allows an immediate Matter Identify retry after a failed locate action', async t => {
  const { accessory, actions, client } = createFixture(t);
  let shouldFail = true;
  client.doAction = async (...args) => {
    actions.push(args);
    if (shouldFail) {
      shouldFail = false;
      throw new Error('locate failed');
    }
  };

  await assert.rejects(accessory.handlers.identify.identify(), /locate failed/);
  await accessory.handlers.identify.identify();

  assert.deepEqual(actions, [[17, 1], [17, 1]]);
});

test('uses single setTimeout polling loop and clears timer on stop', async t => {
  const { clearedTimeouts, controller, scheduledTimeouts } = createFixture(t, { pollInterval: 60 });

  assert.deepEqual(scheduledTimeouts.map(item => item.delay), [1000]);
  await controller.updateStatus();
  assert.equal(scheduledTimeouts.at(-1).delay, 5000);

  const clearedBeforeStop = clearedTimeouts.length;
  controller.stop();
  assert.equal(clearedTimeouts.length, clearedBeforeStop + 1);
});

test('polls consumables on startup, after cleaning ends, and every 30 minutes', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const { controller, propRequests, propertyValues } = createFixture(t, {}, { status: 1 });

  // 1. Initial poll includes consumables
  await controller.updateStatus();
  assert.equal(propRequests[0].length, 10);

  // 2. Subsequent 5s poll skips consumables
  now += 5000;
  await controller.updateStatus();
  assert.equal(propRequests[1].length, 4);

  // 3. Transition Cleaning -> Docked triggers consumables on next poll
  propertyValues.status = 13;
  now += 5000;
  await controller.updateStatus();
  assert.equal(propRequests[2].length, 4);

  now += 5000;
  await controller.updateStatus();
  assert.equal(propRequests[3].length, 10);

  // 4. 30 minutes later triggers consumables again
  now += 29 * 60 * 1000;
  await controller.updateStatus();
  assert.equal(propRequests[4].length, 4);

  now += 60 * 1000;
  await controller.updateStatus();
  assert.equal(propRequests[5].length, 10);
});

test('maps faults to Matter operationalError without errorStateLabel and clears on recovery', async t => {
  const { controller, propertyValues, updates } = createFixture(t, {}, { status: 4, fault: 12 });

  await controller.updateStatus();
  assert.deepEqual(updates[0], {
    uuid: 'test-vacuum',
    cluster: 'rvcOperationalState',
    payload: {
      operationalState: 3,
      operationalError: {
        errorStateId: 65,
        errorStateDetails: 'Stuck or trapped',
      },
    },
  });
  assert.equal('errorStateLabel' in updates[0].payload.operationalError, false);

  updates.length = 0;
  propertyValues.status = 13;
  propertyValues.fault = 0;
  await controller.updateStatus();
  assert.deepEqual(updates[0], {
    uuid: 'test-vacuum',
    cluster: 'rvcOperationalState',
    payload: {
      operationalState: 66,
      operationalError: { errorStateId: 0 },
    },
  });
});

test('clamps battery percentage and reports batChargeLevel thresholds', async t => {
  const { controller, propertyValues, updates } = createFixture(t, {}, { battery: 120, status: 13 });
  await controller.updateStatus();
  assert.deepEqual(updates.at(-1).payload, {
    batPercentRemaining: 200,
    batChargeLevel: 0,
    batChargeState: 2,
  });

  updates.length = 0;
  propertyValues.battery = 15;
  propertyValues.status = 1;
  await controller.updateStatus();
  assert.deepEqual(updates.at(-1).payload, {
    batPercentRemaining: 30,
    batChargeLevel: 1,
    batChargeState: 3,
  });

  updates.length = 0;
  propertyValues.battery = -5;
  await controller.updateStatus();
  assert.deepEqual(updates.at(-1).payload, {
    batPercentRemaining: 0,
    batChargeLevel: 2,
    batChargeState: 3,
  });
});

test('in-flight poll cannot clobber optimistic state after a command runs', async t => {
  const poll = Promise.withResolvers();
  const { accessory, client, controller, updates } = createFixture(t);
  client.getProperties = () => poll.promise;

  const runningPoll = controller.updateStatus();
  await accessory.handlers.rvcOperationalState.goHome();
  assert.deepEqual(updates.map(u => u.payload), [
    { operationalState: 64 },
    { currentMode: 0 },
  ]);

  updates.length = 0;
  poll.resolve([
    { siid: 3, piid: 1, value: 0 },
    { siid: 3, piid: 2, value: 1 },
    { siid: 2, piid: 1, value: 80 },
    { siid: 18, piid: 6, value: 1 },
  ]);
  await runningPoll;
  assert.equal(updates.length, 0);
});

test('rvcRunMode.changeToMode validates mode and avoids redundant rvcRunMode IPC write', async t => {
  const { accessory, updates } = createFixture(t);

  await assert.rejects(accessory.handlers.rvcRunMode.changeToMode({ newMode: 2 }), /Unsupported run mode/);
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(updates, [
    { uuid: 'test-vacuum', cluster: 'rvcOperationalState', payload: { operationalState: 1 } },
  ]);
});

test('Start uses Matter room selection, honors explicit Matter suction, and clearing restores whole-home', async t => {
  const { accessory, actions, clientCalls, matter } = createFixture(t, {
    roomCleanRepeats: 2, roomCleanSuction: 3,
  });
  accessory.clusters = { serviceArea: {} };
  let selectedAreas = [7, 9];
  matter.getAccessoryState = async (uuid, cluster) => {
    assert.equal(uuid, accessory.UUID);
    assert.equal(cluster, 'serviceArea');
    return { selectedAreas };
  };

  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(actions, [[18, 1, [
    { piid: 1, value: 18 },
    { piid: 21, value: JSON.stringify({ selects: [[7, 2, 3, 3, 1], [9, 2, 3, 3, 1]] }) },
  ]]]);

  // Explicit Matter suction selection overrides roomCleanSuction
  await accessory.handlers.rvcCleanMode.changeToMode({ newMode: 0 });
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(actions[1], [18, 1, [
    { piid: 1, value: 18 },
    { piid: 21, value: JSON.stringify({ selects: [[7, 2, 0, 3, 1], [9, 2, 0, 3, 1]] }) },
  ]]);

  selectedAreas = [];
  clientCalls.length = 0;
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(clientCalls.map(call => call.args), [[3, 1]]);

  matter.getAccessoryState = async () => undefined;
  await assert.rejects(accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 }), /selected rooms/);
});

test('delays warning until second consecutive failure and does not force-publish unchanged clusters on scheduled refresh', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { accessory, controller, client, matter, log, scheduledTimeouts, updates } = createFixture(t);
  const debug = t.mock.method(log, 'debug');
  const warn = t.mock.method(log, 'warn');
  const info = t.mock.method(log, 'info');
  const read = t.mock.method(client, 'getProperties');
  read.mock.mockImplementationOnce(async () => []);
  const publish = t.mock.method(matter, 'updateAccessoryState');
  publish.mock.mockImplementationOnce(async () => { throw new Error('Matter unavailable'); });

  // 1st failure: debug log, 5s retry, no warning
  await controller.updateStatus(false, false);
  assert.equal(warn.mock.callCount(), 0);
  assert.match(debug.mock.calls.at(-1).arguments[0], /5s/);

  // Within 5s backoff: skipped
  now += 4999;
  await controller.updateStatus(false, false);
  assert.equal(read.mock.callCount(), 1);

  // 2nd failure: warns, backs off 10s
  now += 1;
  await controller.updateStatus(false, false);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /Matter unavailable.*10s/);

  now += 10000;
  await controller.updateStatus(false, false);
  assert.match(info.mock.calls[0].arguments[0], /recovered after 15s.*2 failed polls/);

  // Scheduled refresh after Identify uses bypassBackoff=true, forcePublish=false
  updates.length = 0;
  await accessory.handlers.identify.identify();
  await scheduledTimeouts.at(-1).callback();
  assert.equal(updates.length, 0);
});

test('reports off-dock vacuum offline >= 60s as Error and clears on recovery', async t => {
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  const { controller, client, propertyValues, updates } = createFixture(t, {}, { status: 1 });

  await controller.updateStatus();
  updates.length = 0;

  let offline = true;
  const origGetProperties = client.getProperties;
  client.getProperties = async (...args) => {
    if (offline) throw new Error('Call to device timed out');
    return origGetProperties(...args);
  };

  // Under 60s: stays non-Error
  await controller.updateStatus(false, false);
  now += 5000;
  await controller.updateStatus(false, false);
  assert.equal(updates.length, 0);

  // At >= 60s offline: publishes Error + Idle run mode once
  now += 55_000;
  await controller.updateStatus(false, false);
  assert.deepEqual(updates, [
    {
      uuid: 'test-vacuum',
      cluster: 'rvcOperationalState',
      payload: {
        operationalState: 3,
        operationalError: {
          errorStateId: 2,
          errorStateDetails: 'Vacuum offline away from dock (stuck or powered off)',
        },
      },
    },
    {
      uuid: 'test-vacuum',
      cluster: 'rvcRunMode',
      payload: { currentMode: 0 },
    },
  ]);

  // Subsequent failed polls do not re-publish
  updates.length = 0;
  now += 300_000;
  await controller.updateStatus(false, false);
  assert.equal(updates.length, 0);

  // Recovery restores real state and clears operationalError
  offline = false;
  propertyValues.status = 13;
  await controller.updateStatus(true, false);
  assert.deepEqual(updates[0], {
    uuid: 'test-vacuum',
    cluster: 'rvcOperationalState',
    payload: {
      operationalState: 66,
      operationalError: { errorStateId: 0 },
    },
  });
});

test('preserves recent fault code when vacuum goes idle then powers off away from dock', async t => {
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  const { controller, client, propertyValues, updates } = createFixture(t, {}, { status: 4, fault: 12 });

  await controller.updateStatus();
  propertyValues.status = 2;
  propertyValues.fault = 0;
  now += 5000;
  await controller.updateStatus(false, false);
  updates.length = 0;

  client.getProperties = async () => { throw new Error('offline'); };
  await controller.updateStatus(false, false);
  now += 60_000;
  await controller.updateStatus(false, false);

  assert.deepEqual(updates[0], {
    uuid: 'test-vacuum',
    cluster: 'rvcOperationalState',
    payload: {
      operationalState: 3,
      operationalError: {
        errorStateId: 65,
        errorStateDetails: 'Stuck or trapped (vacuum offline)',
      },
    },
  });
});

test('reports FailedToFindChargingDock when vacuum goes offline while returning to dock', async t => {
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  const { controller, client, updates } = createFixture(t, {}, { status: 5 });

  await controller.updateStatus();
  updates.length = 0;

  client.getProperties = async () => { throw new Error('offline'); };
  await controller.updateStatus(false, false);
  now += 60_000;
  await controller.updateStatus(false, false);

  assert.deepEqual(updates[0].payload, {
    operationalState: 3,
    operationalError: {
      errorStateId: 64,
      errorStateDetails: 'Vacuum offline while returning to dock',
    },
  });
});

test('ignores brief docked Wi-Fi blips under 5 minutes and reports Error after 5 minutes', async t => {
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  const { controller, client, updates } = createFixture(t, {}, { status: 13 });

  await controller.updateStatus();
  updates.length = 0;

  client.getProperties = async () => { throw new Error('offline'); };
  await controller.updateStatus(false, false);
  now += 120_000;
  await controller.updateStatus(false, false);
  assert.equal(updates.length, 0);

  now += 180_000;
  await controller.updateStatus(true, false);
  assert.deepEqual(updates[0].payload, {
    operationalState: 3,
    operationalError: {
      errorStateId: 2,
      errorStateDetails: 'Vacuum offline or powered off',
    },
  });
});

test('reports UnableToCompleteOperation when status is Error with fault 0', async t => {
  const { controller, updates } = createFixture(t, {}, { status: 4, fault: 0 });

  await controller.updateStatus();

  assert.deepEqual(updates[0].payload, {
    operationalState: 3,
    operationalError: {
      errorStateId: 2,
      errorStateDetails: 'Vacuum reported an error',
    },
  });
});

test('does not mark vacuum offline when Matter update fails after a successful vacuum read', async t => {
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  const { controller, matter, updates } = createFixture(t, {}, { status: 1 });

  let failMatter = true;
  const origUpdate = matter.updateAccessoryState;
  matter.updateAccessoryState = async (...args) => {
    if (failMatter) throw new Error('Matter unavailable');
    return origUpdate(...args);
  };

  await controller.updateStatus(false, false);
  now += 120_000;
  await controller.updateStatus(false, false);
  assert.equal(updates.length, 0);

  failMatter = false;
  now += 10_000;
  await controller.updateStatus(false, false);
  assert.equal(updates[0].payload.operationalState, 1);
  assert.deepEqual(updates[0].payload.operationalError, { errorStateId: 0 });
});

test('does not poll water properties or allow mop modes when enableMopModes is disabled', async t => {
  const { accessory, controller, propRequests } = createFixture(t);

  await controller.updateStatus();
  assert.equal(propRequests[0].some(p => p.siid === 18 && (p.piid === 9 || p.piid === 20)), false);
  await assert.rejects(accessory.handlers.rvcCleanMode.changeToMode({ newMode: 4 }), /Unsupported clean mode/);
});

test('supports Vacuum & Mop modes, reapplies suction + water flow, and maps mop polling state', async t => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const { accessory, actions, clientCalls, controller, matter, propRequests, propertyValues, updates } = createFixture(
    t,
    { enableMopModes: true, roomCleanRepeats: 1, roomCleanSuction: 2 },
    { status: 13, cleaningMode: 2, waterBox: 1, waterLevel: 3 },
  );

  // Poll with waterBox=1 and waterLevel=3 maps to mode 6 (Vacuum & Mop High)
  await controller.updateStatus();
  assert.equal(propRequests[0].some(p => p.siid === 18 && p.piid === 9), true);
  assert.equal(propRequests[0].some(p => p.siid === 18 && p.piid === 20), true);
  assert.deepEqual(updates.find(u => u.cluster === 'rvcCleanMode')?.payload, { currentMode: 6 });

  // Detaching water tank maps back to vacuum suction mode
  propertyValues.waterBox = 0;
  updates.length = 0;
  await controller.updateStatus();
  assert.deepEqual(updates.find(u => u.cluster === 'rvcCleanMode')?.payload, { currentMode: 2 });

  // Selecting Vacuum & Mop (Medium) sets both suction=2 and waterLevel=2
  clientCalls.length = 0;
  await accessory.handlers.rvcCleanMode.changeToMode({ newMode: 5 });
  assert.deepEqual(clientCalls, [
    { method: 'setProperty', args: [18, 6, 2] },
    { method: 'setProperty', args: [18, 20, 2] },
  ]);

  // After 5s window, starting a clean reapplies both suction and waterLevel
  now += 6000;
  clientCalls.length = 0;
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(clientCalls, [
    { method: 'setProperty', args: [18, 6, 2] },
    { method: 'setProperty', args: [18, 20, 2] },
    { method: 'doAction', args: [3, 1] },
  ]);

  // Room cleaning with Vacuum & Mop (Low) sets [id, repeats, suction=1, waterLevel=1, 1]
  accessory.clusters = { serviceArea: {} };
  const matterState = { selectedAreas: [4] };
  matter.getAccessoryState = async () => matterState;
  actions.length = 0;
  await accessory.handlers.rvcCleanMode.changeToMode({ newMode: 4 });
  await accessory.handlers.rvcRunMode.changeToMode({ newMode: 1 });
  assert.deepEqual(actions, [[18, 1, [
    { piid: 1, value: 18 },
    { piid: 21, value: JSON.stringify({ selects: [[4, 1, 1, 1, 1]] }) },
  ]]]);
});
