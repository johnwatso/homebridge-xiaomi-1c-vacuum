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

test('registers clean modes for mop option and populates ServiceArea maps and areaTypes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(XiaomiLocalClient.prototype, 'getDeviceInfo', async () => ({}));
  const { api, log, registered } = createPlatformApi(t);

  // Default: vacuum-only 4 modes
  const vacuumOnly = new OneCMatterPlatform(log, {
    ip: '192.0.2.1',
    token: '0'.repeat(32),
    deviceId: '123',
  }, api);
  await vacuumOnly.discoverDevices();
  assert.equal(registered[0].clusters.rvcCleanMode.supportedModes.length, 4);
  assert.equal('suction' in registered[0].clusters.rvcCleanMode.supportedModes[0], false);

  // With enableMopModes and room cleaning + areaTypes + mapName
  registered.length = 0;
  const withMopAndRooms = new OneCMatterPlatform(log, {
    ip: '192.0.2.1',
    token: '0'.repeat(32),
    deviceId: '123',
    enableMopModes: true,
    enableRoomCleaning: true,
    mapName: 'Upstairs',
    rooms: [
      { id: 1, name: 'Kitchen' },
      { id: 2, name: 'Master Bedroom', floorNumber: 2 },
      { id: 3, name: 'Nook', areaType: 'Study' },
      { id: 4, name: 'Sun Spot' },
    ],
  }, api);
  await withMopAndRooms.discoverDevices();

  const modes = registered[0].clusters.rvcCleanMode.supportedModes;
  assert.equal(modes.length, 7);
  assert.deepEqual(modes.slice(4).map(m => ({ label: m.label, mode: m.mode, tags: m.modeTags.map(tag => tag.value) })), [
    { label: 'Vacuum & Mop (Low)', mode: 4, tags: [6, 16385, 16386] },
    { label: 'Vacuum & Mop (Medium)', mode: 5, tags: [0, 16385, 16386] },
    { label: 'Vacuum & Mop (High)', mode: 6, tags: [7, 16385, 16386] },
  ]);
  assert.equal('waterLevel' in modes[4], false);

  const sa = registered[0].clusters.serviceArea;
  assert.deepEqual(sa.supportedMaps, [{ mapId: 1, name: 'Upstairs' }]);
  assert.deepEqual(
    sa.supportedAreas.map(a => ({
      areaId: a.areaId,
      mapId: a.mapId,
      name: a.areaInfo.locationInfo.locationName,
      floor: a.areaInfo.locationInfo.floorNumber,
      areaType: a.areaInfo.locationInfo.areaType,
    })),
    [
      { areaId: 1, mapId: 1, name: 'Kitchen', floor: null, areaType: 47 },
      { areaId: 2, mapId: 1, name: 'Master Bedroom', floor: 2, areaType: 69 },
      { areaId: 3, mapId: 1, name: 'Nook', floor: null, areaType: 88 },
      { areaId: 4, mapId: 1, name: 'Sun Spot', floor: null, areaType: null },
    ],
  );
});
