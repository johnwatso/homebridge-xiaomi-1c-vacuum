import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import test from 'node:test';

import { XiaomiLocalClient } from '../dist/mi-local.js';

const TOKEN_HEX = 'a'.repeat(32);
const TOKEN_BUF = Buffer.from(TOKEN_HEX, 'hex');
const KEY = crypto.createHash('md5').update(TOKEN_BUF).digest();
const IV = crypto.createHash('md5').update(KEY).update(TOKEN_BUF).digest();

const logger = () => ({ debug() {}, error() {}, info() {}, warn() {} });

function makeHelloReply(deviceId = 0x16d2_39c9, stamp = 1000) {
  const buf = Buffer.alloc(32, 0xff);
  buf.writeUInt16BE(0x2131, 0);
  buf.writeUInt16BE(32, 2);
  buf.writeUInt32BE(0, 4);
  buf.writeUInt32BE(deviceId >>> 0, 8);
  buf.writeUInt32BE(stamp >>> 0, 12);
  return buf;
}

function decryptRequest(packet) {
  assert.equal(packet.readUInt16BE(0), 0x2131);
  const len = packet.readUInt16BE(2);
  assert.equal(len, packet.length);
  const encrypted = packet.subarray(32);
  const expected = crypto
    .createHash('md5')
    .update(packet.subarray(0, 16))
    .update(TOKEN_BUF)
    .update(encrypted)
    .digest();
  assert.ok(packet.subarray(16, 32).equals(expected), 'packet checksum mismatch');
  const decipher = crypto.createDecipheriv('aes-128-cbc', KEY, IV);
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return {
    deviceId: packet.readUInt32BE(8),
    stamp: packet.readUInt32BE(12),
    body: JSON.parse(plain.toString('utf8')),
  };
}

function makeDataReply(obj, deviceId = 0x16d2_39c9, stamp = 1001) {
  const cipher = crypto.createCipheriv('aes-128-cbc', KEY, IV);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const header = Buffer.alloc(32);
  header.writeUInt16BE(0x2131, 0);
  header.writeUInt16BE(32 + encrypted.length, 2);
  header.writeUInt32BE(0, 4);
  header.writeUInt32BE(deviceId >>> 0, 8);
  header.writeUInt32BE(stamp >>> 0, 12);
  const digest = crypto.createHash('md5').update(header.subarray(0, 16)).update(TOKEN_BUF).update(encrypted).digest();
  digest.copy(header, 16);
  return Buffer.concat([header, encrypted]);
}

function createMockSocketEnv(onPacket) {
  const sockets = [];
  const socketFactory = () => {
    const sock = new EventEmitter();
    sock.closed = false;
    sock.bound = false;
    sock.sent = [];
    sock.bind = () => { sock.bound = true; };
    sock.close = () => {
      if (sock.closed) return;
      sock.closed = true;
      sock.emit('close');
    };
    sock.send = (buf, offset, length, port, address, cb) => {
      const slice = Buffer.from(buf.subarray(offset, offset + length));
      sock.sent.push({ buf: slice, port, address });
      cb?.(null);
      onPacket(slice, sock);
    };
    sockets.push(sock);
    return sock;
  };
  return { sockets, socketFactory };
}

test('performs handshake and encrypted getProperties round-trip', async () => {
  const seen = [];
  const { sockets, socketFactory } = createMockSocketEnv((pkt, sock) => {
    if (pkt.length === 32) {
      seen.push('hello');
      queueMicrotask(() => sock.emit('message', makeHelloReply(0x11223344, 500)));
      return;
    }
    const req = decryptRequest(pkt);
    seen.push(req);
    assert.equal(req.deviceId, 0x11223344);
    assert.equal(req.stamp, 500);
    queueMicrotask(() => sock.emit('message', makeDataReply({
      id: req.body.id,
      result: [{ siid: 3, piid: 2, code: 0, value: 1 }],
    }, 0x11223344, 501)));
  });

  const client = new XiaomiLocalClient(
    logger(),
    { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1' },
    socketFactory,
  );

  const props = await client.getProperties([{ siid: 3, piid: 2 }]);
  assert.deepEqual(props, [{ siid: 3, piid: 2, value: 1 }]);
  assert.equal(seen[0], 'hello');
  assert.equal(seen[1].body.method, 'get_properties');
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].bound, true);
  client.close();
});

test('caches handshake stamp across calls and refreshes after 120s TTL', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  let hellos = 0;
  const { socketFactory } = createMockSocketEnv((pkt, sock) => {
    if (pkt.length === 32) {
      hellos++;
      queueMicrotask(() => sock.emit('message', makeHelloReply(123, 700)));
      return;
    }
    const req = decryptRequest(pkt);
    queueMicrotask(() => sock.emit('message', makeDataReply({ id: req.body.id, result: { fw_ver: '4.3.3_1122' } })));
  });

  const client = new XiaomiLocalClient(logger(), { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1' }, socketFactory);
  await client.getDeviceInfo();
  t.mock.timers.tick(30_000);
  await client.getDeviceInfo();
  assert.equal(hellos, 1);

  t.mock.timers.tick(121_000);
  await client.getDeviceInfo();
  assert.equal(hellos, 2);
  client.close();
});

test('retries handshake up to connectAttempts when initial hello packet is lost', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let hellos = 0;
  const { socketFactory } = createMockSocketEnv((pkt, sock) => {
    if (pkt.length === 32) {
      hellos++;
      if (hellos === 2) {
        queueMicrotask(() => sock.emit('message', makeHelloReply(123, 800)));
      }
      return;
    }
    const req = decryptRequest(pkt);
    queueMicrotask(() => sock.emit('message', makeDataReply({ id: req.body.id, result: { code: 0 } })));
  });

  const client = new XiaomiLocalClient(
    logger(),
    { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1', connectAttempts: 3, requestTimeout: 10000 },
    socketFactory,
  );

  const pending = client.doAction(2, 1);
  await Promise.resolve();
  assert.equal(hellos, 1);
  t.mock.timers.tick(2000);
  await pending;
  assert.equal(hellos, 2);
  client.close();
});

test('retries RPC with +100 request ID increment on dropped reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const rpcIds = [];
  const { socketFactory } = createMockSocketEnv((pkt, sock) => {
    if (pkt.length === 32) {
      queueMicrotask(() => sock.emit('message', makeHelloReply(123, 900)));
      return;
    }
    const req = decryptRequest(pkt);
    rpcIds.push(req.body.id);
    if (rpcIds.length === 2) {
      queueMicrotask(() => sock.emit('message', makeDataReply({ id: req.body.id, result: { code: 0 } })));
    }
  });

  const client = new XiaomiLocalClient(
    logger(),
    { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1', connectAttempts: 3, requestTimeout: 10000 },
    socketFactory,
  );

  const pending = client.doAction(2, 1);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(rpcIds, [1]);
  t.mock.timers.tick(2000);
  await pending;
  assert.deepEqual(rpcIds, [1, 101]);
  client.close();
});

test('overall deadline stops all background UDP retries immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let packetsSent = 0;
  const { socketFactory } = createMockSocketEnv(() => {
    packetsSent++;
  });

  const client = new XiaomiLocalClient(
    logger(),
    { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1', connectAttempts: 5, requestTimeout: 1500 },
    socketFactory,
  );

  const pending = assert.rejects(client.doAction(2, 1), /timed out after 1500ms/);
  t.mock.timers.tick(1500);
  await pending;
  const sentAtTimeout = packetsSent;
  t.mock.timers.tick(20_000);
  assert.equal(packetsSent, sentAtTimeout);
  client.close();
});

test('per-call timeoutMs overrides default requestTimeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { socketFactory } = createMockSocketEnv(() => {});
  const client = new XiaomiLocalClient(
    logger(),
    { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1', requestTimeout: 15000 },
    socketFactory,
  );

  const pending = assert.rejects(client.getDeviceInfo({ timeoutMs: 3000, retries: 2 }), /timed out after 3000ms/);
  t.mock.timers.tick(3000);
  await pending;
  client.close();
});

test('a timed-out poll leaves the socket open for a concurrent in-flight command', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { sockets, socketFactory } = createMockSocketEnv((pkt, sock) => {
    if (pkt.length === 32) {
      queueMicrotask(() => sock.emit('message', makeHelloReply(123, 1000)));
      return;
    }
    const req = decryptRequest(pkt);
    if (req.body.method === 'action') {
      setTimeout(() => {
        sock.emit('message', makeDataReply({ id: req.body.id, result: { code: 0 } }));
      }, 1500);
    }
  });

  const client = new XiaomiLocalClient(
    logger(),
    { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1', requestTimeout: 15000, connectAttempts: 5 },
    socketFactory,
  );

  const poll = assert.rejects(client.getProperties([{ siid: 3, piid: 2 }], { timeoutMs: 1000, retries: 1 }), /timed out/);
  const command = client.doAction(2, 1, [], { timeoutMs: 5000, retries: 2 });

  // Let handshake microtask settle so both RPCs are in-flight at t = 0
  await Promise.resolve();
  await Promise.resolve();

  t.mock.timers.tick(1000);
  await poll;
  assert.equal(sockets[0].closed, false);

  t.mock.timers.tick(500);
  await command;
  assert.equal(sockets[0].closed, false);
  client.close();
  assert.equal(sockets[0].closed, true);
});

test('rejects MIoT property errors without repeated calls or re-handshakes', async () => {
  let hellos = 0;
  let rpcs = 0;
  const { socketFactory } = createMockSocketEnv((pkt, sock) => {
    if (pkt.length === 32) {
      hellos++;
      queueMicrotask(() => sock.emit('message', makeHelloReply(123, 1100)));
      return;
    }
    rpcs++;
    const req = decryptRequest(pkt);
    queueMicrotask(() => sock.emit('message', makeDataReply({
      id: req.body.id,
      result: [{ siid: 3, piid: 2, code: -1 }],
    })));
  });

  const client = new XiaomiLocalClient(logger(), { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1' }, socketFactory);
  await assert.rejects(client.getProperties([{ siid: 3, piid: 2 }]), /MIoT code -1/);
  assert.equal(hellos, 1);
  assert.equal(rpcs, 1);

  await assert.rejects(client.getProperties([{ siid: 3, piid: 2 }]), /MIoT code -1/);
  assert.equal(hellos, 1);
  assert.equal(rpcs, 2);
  client.close();
});

test('close aborts in-flight calls and closes the UDP socket', async () => {
  const { sockets, socketFactory } = createMockSocketEnv(() => {});
  const client = new XiaomiLocalClient(logger(), { ip: '192.0.2.1', token: TOKEN_HEX, deviceId: '1' }, socketFactory);

  const pending = assert.rejects(client.getDeviceInfo(), /closed/);
  client.close();
  await pending;
  assert.equal(sockets[0].closed, true);
});
