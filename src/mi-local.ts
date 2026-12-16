import crypto from 'node:crypto';
import dgram from 'node:dgram';

const MIIO_PORT = 54321;
const MIIO_MAGIC = 0x2131;
const HEADER_SIZE = 32;
const HANDSHAKE_TTL_MS = 120_000;
const ATTEMPT_TIMEOUT_MS = 2000;
const MAX_REQUEST_ID = 10_000;

export interface MiioSocket {
  on(event: 'message', listener: (msg: Buffer, rinfo: { address: string; port: number }) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: string, listener: (...args: any[]) => void): this;
  send(
    msg: Buffer,
    offset: number,
    length: number,
    port: number,
    address: string,
    callback?: (error: Error | null) => void,
  ): void;
  bind?(port?: number, callback?: () => void): void;
  close(callback?: () => void): void;
}

export interface CallOptions {
  timeoutMs?: number;
  retries?: number;
}

export interface MiotPropertySpec {
  siid: number;
  piid: number;
}

export interface MiotPropertyValue {
  siid: number;
  piid: number;
  value: any;
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

interface HandshakeWaiter {
  deadline: number;
  maxAttempts: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

export interface MiioTokenKeys {
  token: Buffer;
  key: Buffer;
  iv: Buffer;
}

export function deriveMiioKeys(hexToken: string): MiioTokenKeys {
  if (typeof hexToken !== 'string' || !/^[a-fA-F0-9]{32}$/.test(hexToken)) {
    throw new Error('Invalid local token: expected 32 hexadecimal characters');
  }
  const token = Buffer.from(hexToken, 'hex');
  const key = crypto.createHash('md5').update(token).digest();
  const iv = crypto.createHash('md5').update(key).update(token).digest();
  return { token, key, iv };
}

export function buildHelloPacket(): Buffer {
  const header = Buffer.alloc(HEADER_SIZE, 0xff);
  header.writeUInt16BE(MIIO_MAGIC, 0);
  header.writeUInt16BE(HEADER_SIZE, 2);
  return header;
}

export function encodeMiioPacket(
  keys: MiioTokenKeys,
  deviceId: number,
  stamp: number,
  payloadJson: string,
): Buffer {
  const cipher = crypto.createCipheriv('aes-128-cbc', keys.key, keys.iv);
  const encrypted = Buffer.concat([cipher.update(payloadJson, 'utf8'), cipher.final()]);

  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt16BE(MIIO_MAGIC, 0);
  header.writeUInt16BE(HEADER_SIZE + encrypted.length, 2);
  header.writeUInt32BE(0, 4);
  header.writeUInt32BE(deviceId >>> 0, 8);
  header.writeUInt32BE(stamp >>> 0, 12);

  const digest = crypto
    .createHash('md5')
    .update(header.subarray(0, 16))
    .update(keys.token)
    .update(encrypted)
    .digest();
  digest.copy(header, 16);

  return Buffer.concat([header, encrypted]);
}

export type DecodedMiioPacket =
  | { type: 'hello'; deviceId: number; stamp: number }
  | { type: 'data'; deviceId: number; stamp: number; payload: any };

export function decodeMiioPacket(msg: Buffer, keys?: MiioTokenKeys): DecodedMiioPacket | null {
  if (msg.length < HEADER_SIZE || msg.readUInt16BE(0) !== MIIO_MAGIC) {
    return null;
  }

  const declaredLength = msg.readUInt16BE(2);
  if (declaredLength < HEADER_SIZE || declaredLength > msg.length) {
    return null;
  }

  const deviceId = msg.readUInt32BE(8);
  const stamp = msg.readUInt32BE(12);

  if (declaredLength === HEADER_SIZE) {
    return { type: 'hello', deviceId, stamp };
  }

  if (!keys) {
    return null;
  }

  const encrypted = msg.subarray(HEADER_SIZE, declaredLength);
  const expectedDigest = crypto
    .createHash('md5')
    .update(msg.subarray(0, 16))
    .update(keys.token)
    .update(encrypted)
    .digest();

  const actualDigest = msg.subarray(16, HEADER_SIZE);
  if (!crypto.timingSafeEqual(actualDigest, expectedDigest)) {
    return null;
  }

  const decipher = crypto.createDecipheriv('aes-128-cbc', keys.key, keys.iv);
  let plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);

  while (plaintext.length > 0 && plaintext[plaintext.length - 1] === 0) {
    plaintext = plaintext.subarray(0, plaintext.length - 1);
  }

  // Strip stray non-printable control chars emitted by some Xiaomi firmwares.
  // eslint-disable-next-line no-control-regex
  const cleanJson = plaintext.toString('utf8').replace(/[\x00-\x09\x0B-\x0C\x0E-\x1F\x7F-\x9F]/g, '');
  const payload = JSON.parse(cleanJson);
  return { type: 'data', deviceId, stamp, payload };
}

export class XiaomiLocalClient {
  private readonly connectAttempts: number;
  private readonly requestTimeoutMs: number;
  private readonly port: number;
  private socket?: MiioSocket;
  private keys?: MiioTokenKeys;
  private miioDeviceId = 0xffffffff;
  private serverStamp = 0;
  private serverStampTime = 0;
  private hasHandshake = false;
  private lastId = 0;
  private closed = false;

  private readonly pendingCalls = new Map<number, PendingCall>();
  private readonly handshakeWaiters = new Set<HandshakeWaiter>();
  private handshakeAttempt = 0;
  private handshakeTimer?: NodeJS.Timeout;

  constructor(
    private readonly log: any,
    private readonly config: any,
    private readonly socketFactory: () => MiioSocket = () => dgram.createSocket('udp4'),
  ) {
    const attempts = Number(this.config.connectAttempts);
    this.connectAttempts = Number.isFinite(attempts) && attempts >= 1 ? Math.floor(attempts) : 5;
    const requestTimeout = Number(this.config.requestTimeout);
    this.requestTimeoutMs = Number.isFinite(requestTimeout) && requestTimeout > 0 ? requestTimeout : 15000;
    const port = Number(this.config.port);
    this.port = Number.isFinite(port) && port > 0 ? port : MIIO_PORT;
  }

  close() {
    this.closed = true;
    this.clearHandshakeLoop(new Error('Xiaomi local client closed'));
    for (const [id, pending] of this.pendingCalls) {
      this.pendingCalls.delete(id);
      pending.reject(new Error('Xiaomi local client closed'));
    }
    const socket = this.socket;
    this.socket = undefined;
    this.hasHandshake = false;
    this.serverStampTime = 0;
    if (socket) {
      try {
        socket.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    }
  }

  private getKeys(): MiioTokenKeys {
    if (!this.keys) {
      this.keys = deriveMiioKeys(this.config.token);
    }
    return this.keys;
  }

  private ensureSocket(): MiioSocket {
    if (this.closed) {
      throw new Error('Xiaomi local client closed');
    }
    if (this.socket) {
      return this.socket;
    }

    const socket = this.socketFactory();
    this.socket = socket;

    socket.on('message', (msg: Buffer) => {
      this.handleMessage(msg);
    });

    socket.on('error', (err: Error) => {
      if (this.socket === socket) {
        this.socket = undefined;
      }
      this.hasHandshake = false;
      this.serverStampTime = 0;
      this.clearHandshakeLoop(err);
      for (const [id, pending] of this.pendingCalls) {
        this.pendingCalls.delete(id);
        pending.reject(err);
      }
      try {
        socket.close();
      } catch {
        // Ignore close errors after socket error.
      }
    });

    socket.on('close', () => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.hasHandshake = false;
        this.serverStampTime = 0;
      }
    });

    socket.bind?.();
    return socket;
  }

  private handleMessage(msg: Buffer) {
    let decoded: DecodedMiioPacket | null;
    try {
      decoded = decodeMiioPacket(msg, this.keys);
    } catch (err: any) {
      this.log?.debug?.('Failed to decode miIO packet:', err.message);
      return;
    }

    if (!decoded) {
      return;
    }

    if (decoded.type === 'hello') {
      this.miioDeviceId = decoded.deviceId;
      this.serverStamp = decoded.stamp;
      this.serverStampTime = Date.now();
      this.hasHandshake = true;
      this.resolveHandshakeWaiters();
      return;
    }

    if (decoded.stamp > 0) {
      this.serverStamp = decoded.stamp;
      this.serverStampTime = Date.now();
    }

    const payload = decoded.payload;
    if (!payload || typeof payload.id !== 'number') {
      return;
    }

    const pending = this.pendingCalls.get(payload.id);
    if (!pending) {
      return;
    }

    this.pendingCalls.delete(payload.id);
    if (payload.result !== undefined) {
      pending.resolve(payload.result);
    } else if (payload.error) {
      const err: any = new Error(payload.error.message || `miIO error ${payload.error.code}`);
      if (payload.error.code !== undefined) {
        err.code = payload.error.code;
      }
      err.isProtocolResponse = true;
      pending.reject(err);
    } else {
      pending.reject(new Error('Invalid miIO response payload'));
    }
  }

  private needsHandshake(): boolean {
    return !this.hasHandshake || Date.now() - this.serverStampTime > HANDSHAKE_TTL_MS;
  }

  private resolveHandshakeWaiters() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    this.handshakeAttempt = 0;
    const waiters = Array.from(this.handshakeWaiters);
    this.handshakeWaiters.clear();
    for (const waiter of waiters) {
      waiter.resolve();
    }
  }

  private clearHandshakeLoop(error: Error) {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    this.handshakeAttempt = 0;
    const waiters = Array.from(this.handshakeWaiters);
    this.handshakeWaiters.clear();
    for (const waiter of waiters) {
      waiter.reject(error);
    }
  }

  private ensureHandshake(deadline: number, maxAttempts: number, label: string, timeoutMs: number): Promise<void> {
    if (!this.needsHandshake()) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: HandshakeWaiter = {
        deadline,
        maxAttempts,
        resolve,
        reject,
      };
      this.handshakeWaiters.add(waiter);

      if (!this.handshakeTimer) {
        this.handshakeAttempt = 0;
        this.sendNextHandshake(label, timeoutMs);
      }
    });
  }

  private sendNextHandshake(label: string, fallbackTimeoutMs: number) {
    if (this.handshakeWaiters.size === 0 || this.closed) {
      this.handshakeTimer = undefined;
      this.handshakeAttempt = 0;
      return;
    }

    const now = Date.now();
    for (const waiter of Array.from(this.handshakeWaiters)) {
      if (now >= waiter.deadline) {
        this.handshakeWaiters.delete(waiter);
        waiter.reject(new Error(`${label} timed out after ${fallbackTimeoutMs}ms`));
      } else if (this.handshakeAttempt >= waiter.maxAttempts) {
        this.handshakeWaiters.delete(waiter);
        waiter.reject(new Error(`Could not connect to device, handshake timed out after ${waiter.maxAttempts} attempt(s)`));
      }
    }

    if (this.handshakeWaiters.size === 0) {
      this.handshakeTimer = undefined;
      this.handshakeAttempt = 0;
      return;
    }

    let maxRemaining = 0;
    for (const waiter of this.handshakeWaiters) {
      maxRemaining = Math.max(maxRemaining, waiter.deadline - now);
    }

    const attemptWaitMs = Math.max(1, Math.min(ATTEMPT_TIMEOUT_MS, maxRemaining));
    this.handshakeAttempt++;

    let socket: MiioSocket;
    try {
      socket = this.ensureSocket();
    } catch (err: any) {
      this.clearHandshakeLoop(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const hello = buildHelloPacket();
    socket.send(hello, 0, hello.length, this.port, this.config.ip, (err) => {
      if (err) {
        this.clearHandshakeLoop(err);
      }
    });

    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = undefined;
      this.sendNextHandshake(label, fallbackTimeoutMs);
    }, attemptWaitMs);
  }

  private nextRequestId(increment: number): number {
    let id = this.lastId + increment;
    if (id >= MAX_REQUEST_ID) {
      id = 1;
    }
    this.lastId = id;
    return id;
  }

  private currentStamp(): number {
    if (!this.serverStampTime) {
      return this.serverStamp >>> 0;
    }
    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - this.serverStampTime) / 1000));
    return (this.serverStamp + elapsedSeconds) >>> 0;
  }

  private assertMiotSuccess(result: any, label: string) {
    const responses = Array.isArray(result) ? result : [result];
    const failed = responses.find((res: any) => res && res.code !== undefined && res.code !== 0);

    if (failed) {
      const err: any = new Error(`${label} failed with MIoT code ${failed.code}`);
      err.isMiotFailure = true;
      throw err;
    }
  }

  private async sendSingleAttempt(
    method: string,
    params: any,
    requestId: number,
    waitMs: number,
    keys: MiioTokenKeys,
  ): Promise<any> {
    const socket = this.ensureSocket();
    const payload = JSON.stringify({ id: requestId, method, params });
    const packet = encodeMiioPacket(keys, this.miioDeviceId, this.currentStamp(), payload);

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pendingCalls.delete(requestId);
        const timeoutErr: any = new Error('Call attempt timed out');
        timeoutErr.isAttemptTimeout = true;
        reject(timeoutErr);
      }, waitMs);

      this.pendingCalls.set(requestId, {
        resolve: (value: any) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      });

      socket.send(packet, 0, packet.length, this.port, this.config.ip, (err) => {
        if (err && !settled) {
          settled = true;
          clearTimeout(timer);
          this.pendingCalls.delete(requestId);
          reject(err);
        }
      });
    });
  }

  private async callDevice(method: string, params: any, label: string, options?: CallOptions) {
    const keys = this.getKeys();
    const timeoutMs = Number.isFinite(options?.timeoutMs) && options!.timeoutMs! > 0
      ? options!.timeoutMs!
      : this.requestTimeoutMs;
    const maxAttempts = Number.isFinite(options?.retries) && options!.retries! >= 1
      ? Math.floor(options!.retries!)
      : this.connectAttempts;

    const deadline = Date.now() + timeoutMs;

    await this.ensureHandshake(deadline, maxAttempts, label, timeoutMs);

    let requestId: number | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.serverStampTime = 0;
        throw new Error(`${label} timed out after ${timeoutMs}ms`);
      }

      if (this.needsHandshake()) {
        await this.ensureHandshake(deadline, maxAttempts - attempt + 1, label, timeoutMs);
      }

      const postHandshakeRemaining = deadline - Date.now();
      if (postHandshakeRemaining <= 0) {
        this.serverStampTime = 0;
        throw new Error(`${label} timed out after ${timeoutMs}ms`);
      }

      requestId = this.nextRequestId(requestId === undefined ? 1 : 100);
      const attemptWaitMs = Math.max(1, Math.min(ATTEMPT_TIMEOUT_MS, postHandshakeRemaining));

      try {
        return await this.sendSingleAttempt(method, params, requestId, attemptWaitMs, keys);
      } catch (err: any) {
        if (err?.isProtocolResponse) {
          throw err;
        }
        if (err?.isAttemptTimeout) {
          if (Date.now() >= deadline) {
            this.serverStampTime = 0;
            throw new Error(`${label} timed out after ${timeoutMs}ms`);
          }
          if (attempt >= maxAttempts) {
            this.serverStampTime = 0;
            throw new Error(`${label} timed out after ${maxAttempts} attempt(s)`);
          }
          continue;
        }
        this.serverStampTime = 0;
        throw err;
      }
    }

    this.serverStampTime = 0;
    throw new Error(`${label} timed out after ${timeoutMs}ms`);
  }

  async getProperties(props: MiotPropertySpec[], options?: CallOptions): Promise<MiotPropertyValue[]> {
    const miotProps = props.map(prop => ({ did: String(this.config.deviceId), ...prop }));
    const results = await this.callDevice('get_properties', miotProps, 'get_properties', options);
    this.log?.debug?.('Received local property result:', JSON.stringify(results));
    if (!Array.isArray(results)) {
      throw new Error('Unexpected response format from get_properties');
    }
    this.assertMiotSuccess(results, 'get_properties');

    return results
      .map((res: any, i: number) => ({
        siid: res?.siid ?? props[i]?.siid,
        piid: res?.piid ?? props[i]?.piid,
        value: res?.value !== undefined ? res.value : res,
      }))
      .filter(item => item.siid !== undefined && item.piid !== undefined);
  }

  async doAction(siid: number, aiid: number, params: any[] = [], options?: CallOptions) {
    try {
      const result = await this.callDevice('action', {
        siid,
        aiid,
        did: String(this.config.deviceId),
        in: params,
      }, `Action siid ${siid} aiid ${aiid}`, options);
      this.assertMiotSuccess(result, `Action siid ${siid} aiid ${aiid}`);

      this.log?.info?.(`Local Action siid ${siid} aiid ${aiid} successful`);
      return result;
    } catch (e: any) {
      this.log?.error?.('Failed to execute local action:', e.message);
      throw e;
    }
  }

  async setProperty(siid: number, piid: number, value: any, options?: CallOptions) {
    try {
      const result = await this.callDevice('set_properties', [{
        did: String(this.config.deviceId),
        siid,
        piid,
        value,
      }], `Property siid ${siid} piid ${piid}`, options);
      this.assertMiotSuccess(result, `Property siid ${siid} piid ${piid}`);

      this.log?.info?.(`Local Property siid ${siid} piid ${piid} set to ${value}`);
      return result;
    } catch (e: any) {
      this.log?.error?.('Failed to set local property:', e.message);
      throw e;
    }
  }

  async getDeviceInfo(options?: CallOptions) {
    try {
      return await this.callDevice('miIO.info', [], 'miIO.info', options);
    } catch (e: any) {
      this.log?.error?.('Failed to fetch local device info:', e.message);
      throw e;
    }
  }
}
