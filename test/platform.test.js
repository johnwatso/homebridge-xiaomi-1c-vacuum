import assert from 'node:assert/strict';
import test from 'node:test';
import { OneCMatterPlatform } from '../dist/platform.js';
import { XiaomiLocalClient } from '../dist/mi-local.js';

function createPlatformApi(t) {
  const listeners = new Map();
  const registered = [];
  const removed = [];
  const updates = [];
  const matter = {
    registerPlatformAccessories: async (_plugin, _platform, items) => registered.push(...items),
    unregisterPlatformAccessories: async (_plugin, _platform, items) => removed.push(...items),
    updateAccessoryState: async (...args) => updates.push(args),
    deviceTypes: { RoboticVacuumCleaner: 'vacuum', OnOffOutlet: 'outlet' },
    clusterNames: {
      RvcOperationalState: 'rvcOperationalState',
      RvcRunMode: 'rvcRunMode',
      RvcCleanMode: 'rvcCleanMode',
      PowerSource: 'powerSource',
    },
  };
  const api = {
    matter,
    on: (event, cb) => listeners.set(event, cb),
    hap: { uuid: { generate: id => id } },
    isMatterEnabled: () => true,
  };
  const log = {
    debug: t.mock.fn(),
    error: t.mock.fn(),
    info: t.mock.fn(),
    warn: t.mock.fn(),
  };
  return { api, listeners, log, matter, registered, removed, updates };
}

test('dock tile registration, command, reset coalescing, and removal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const infoMock = t.mock.method(XiaomiLocalClient.prototype, 'getDeviceInfo', async () => ({ fw_ver: '4.3.3_1122' }));
  const action = t.mock.method(XiaomiLocalClient.prototype, 'doAction', async () => {});
  t.mock.method(XiaomiLocalClient.prototype, 'getProperties', async () => []);
  const { api, log, registered, removed, updates } = createPlatformApi(t);
  const config = { ip: '192.0.2.1', token: '0'.repeat(32), deviceId: '123', enableReturnToDockSwitch: true };

  const platform = new OneCMatterPlatform(log, config, api);
  await platform.discoverDevices();

  assert.deepEqual(infoMock.mock.calls[0].arguments, [{ timeoutMs: 3000, retries: 2 }]);
  const [vacuum, dock] = registered;
  assert.equal(vacuum.firmwareRevision, '4.3.3_1122');
  assert.deepEqual(vacuum.clusters.rvcOperationalState.operationalError, { errorStateId: 0 });
  assert.deepEqual(vacuum.clusters.powerSource, {
    batPercentRemaining: null,
    batChargeLevel: 0,
    batChargeState: 0,
  });

  assert.equal(dock.deviceType, 'outlet');
  assert.notEqual(vacuum.UUID, dock.UUID);
  assert.equal(dock.clusters.onOff.onOff, false);
  await dock.handlers.onOff.off();
  assert.equal(action.mock.callCount(), 0);

  updates.length = 0;
  await dock.handlers.onOff.on();
  t.mock.timers.tick(200);
  await dock.handlers.onOff.on();
  t.mock.timers.tick(300);
  // First 500ms timer was coalesced; reset fires 500ms after second trigger
  assert.deepEqual(updates.filter(u => u[0] === dock.UUID), []);
  t.mock.timers.tick(200);
  assert.deepEqual(updates.filter(u => u[0] === dock.UUID).at(-1), [dock.UUID, 'onOff', { onOff: false }]);
  assert.deepEqual(action.mock.calls.map(call => call.arguments), [[2, 1], [2, 1]]);

  action.mock.mockImplementation(async () => { throw new Error('vacuum offline'); });
  await assert.rejects(dock.handlers.onOff.on(), /vacuum offline/);

  const disabled = new OneCMatterPlatform(log, { ...config, enableReturnToDockSwitch: false }, api);
  disabled.configureMatterAccessory(vacuum);
  disabled.configureMatterAccessory(dock);
  registered.length = 0;
  await disabled.discoverDevices();
  assert.deepEqual(registered.map(item => item.UUID), [vacuum.UUID]);
  assert.deepEqual(removed, [dock]);
});

test('validates rooms config and cleans up timers and client on shutdown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(XiaomiLocalClient.prototype, 'getDeviceInfo', async () => ({}));
  t.mock.method(XiaomiLocalClient.prototype, 'doAction', async () => {});
  const closeMock = t.mock.method(XiaomiLocalClient.prototype, 'close');
  const { api, listeners, log, registered } = createPlatformApi(t);
  const config = {
    ip: '192.0.2.1',
    token: '0'.repeat(32),
    deviceId: '123',
    enableRoomCleaning: true,
    enableReturnToDockSwitch: true,
    rooms: [
      { id: 1, name: ' Kitchen ' },
      { id: 1, name: 'Duplicate Kitchen' },
      { id: -2, name: 'Negative' },
      { id: 2.5, name: 'Float' },
      { id: 3, name: '   ' },
      { id: 4, name: 'Hallway' },
    ],
  };

  const platform = new OneCMatterPlatform(log, config, api);
  await platform.discoverDevices();

  const [vacuum, dock] = registered;
  assert.deepEqual(
    vacuum.clusters.serviceArea.supportedAreas.map(a => ({ id: a.areaId, name: a.areaInfo.locationInfo.locationName })),
    [{ id: 1, name: 'Kitchen' }, { id: 4, name: 'Hallway' }],
  );
  assert.equal(log.warn.mock.callCount(), 4);

  await dock.handlers.onOff.on();
  listeners.get('shutdown')();
  assert.equal(closeMock.mock.callCount(), 1);
  // Shutdown cleared dockResetTimer and vacuum polling timer; advancing timers shouldn't trigger calls
  t.mock.timers.tick(5000);
});
