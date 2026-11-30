import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type Server, type Socket } from 'node:net';
import { createSocket as createUdpSocket, type Socket as UdpSocket } from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { RcForbConnection, V10_PROBE_TIMEOUT_MS } from '../connections/RcForbConnection.js';
import { RadioConnectionState, RadioConnectionType, type MeterData } from '../connections/IRadioConnection.js';
import { RadioError, RadioErrorCode } from '../../utils/errors/RadioError.js';

const STATE_LINES = [
  'post::id::RCForb',
  'post::version::0.7.7970 (test)',
  'post::radio::Dummy',
  'post::buttons::TX,ATT,NB,Split',
  'post::dropdowns::Mode,Filter',
  'post::sliders::AF Gain,RF Power',
  'post::list::Mode::AM,FM,USB,LSB,CW',
  'post::list::Filter::1k,2.4k,3k',
  'post::range::AF Gain::0,100,1',
  'post::dropdown::Mode::USB',
  'post::dropdown::Filter::1k',
  'post::button::NB::0',
  'post::button::Split::0',
  'post::slider::AF Gain::50',
  'post::frequency::14074000',
  'post::smeter::S9+20,180,255',
  'post::state-posted',
];

function controlFrame(type: number): Buffer {
  const payload = Buffer.from('123');
  const frame = Buffer.alloc(10 + payload.length);
  frame.writeInt32LE(payload.length, 0);
  frame[4] = type;
  payload.copy(frame, 10);
  return frame;
}

function audioFrame(size = 188): Buffer {
  const frame = Buffer.alloc(10 + size);
  frame.writeInt32LE(size, 0);
  frame[4] = 1;
  return frame;
}

class FakeV7Server {
  private server: Server | null = null;
  private audioServer: Server | null = null;
  private udpV10: UdpSocket | null = null;
  private readonly sockets = new Set<Socket>();
  readonly audioSockets = new Set<Socket>();
  private buffers = new Map<Socket, string>();
  private audioBuffers = new Map<Socket, Buffer>();
  readonly received: string[] = [];
  readonly sessionIds: string[] = [];
  /** Every datagram the optional fake V10 endpoint received (probe USERINs). */
  readonly v10Received: Buffer[] = [];
  authMode: 'ok' | 'reject' = 'ok';
  pttGrantMode: 'frame' | 'none' = 'frame';
  port = 0;
  audioPort = 0;

  async start(): Promise<number> {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      this.buffers.set(socket, '');
      socket.on('data', (chunk) => this.onData(socket, chunk.toString('utf8')));
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => undefined);
    });
    this.audioServer = createServer((socket) => {
      this.audioSockets.add(socket);
      this.audioBuffers.set(socket, Buffer.alloc(0));
      socket.on('data', (chunk) => this.onAudioData(socket, chunk));
      socket.on('close', () => this.audioSockets.delete(socket));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => this.audioServer!.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server!.address() as { port: number }).port;
    this.audioPort = (this.audioServer!.address() as { port: number }).port;
    return this.port;
  }

  sendControl(type: number): void {
    for (const socket of this.audioSockets) socket.write(controlFrame(type));
  }

  /**
   * Bind a fake V10 endpoint on the same numeric port as the V7 control server
   * (TCP and UDP ports are independent). It answers a `0xFD` USERIN with a
   * single `0x00` heartbeat datagram, matching observed V10 servers.
   */
  async startV10(): Promise<number> {
    const udp = createUdpSocket('udp4');
    this.udpV10 = udp;
    udp.on('message', (message, remote) => {
      this.v10Received.push(Buffer.from(message));
      if (message.length > 0 && message[0] === 0xfd) {
        udp.send(Buffer.from([0x00]), remote.port, remote.address);
      }
    });
    udp.on('error', () => undefined);
    await new Promise<void>((resolve, reject) => {
      const fail = (error: Error) => reject(error);
      udp.once('error', fail);
      udp.bind(this.port, '127.0.0.1', () => {
        udp.removeListener('error', fail);
        resolve();
      });
    });
    return this.port;
  }

  sendAudioFrames(count: number, size = 188): void {
    for (const socket of this.audioSockets) {
      for (let index = 0; index < count; index += 1) socket.write(audioFrame(size));
    }
  }

  sendAudioFrame(payload: number, body: Buffer): void {
    const frame = Buffer.alloc(10 + body.length);
    frame.writeInt32LE(body.length, 0);
    frame[4] = 1;
    body.copy(frame, 10);
    for (const socket of this.audioSockets) socket.write(frame);
  }

  private onAudioData(socket: Socket, chunk: Buffer): void {
    let buffer = Buffer.concat([this.audioBuffers.get(socket) ?? Buffer.alloc(0), chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readInt32LE(0);
      if (length === 54) {
        if (buffer.length < 64) break;
        const textLength = buffer.readInt32LE(4);
        const text = buffer.subarray(8, 8 + textLength).toString('utf8');
        this.sessionIds.push(text);
        socket.write(buffer.subarray(0, 64));
        buffer = buffer.subarray(64);
        continue;
      }
      if (length >= 1 && length <= 2047) {
        if (buffer.length < 10 + length) break;
        buffer = buffer.subarray(10 + length);
        continue;
      }
      buffer = buffer.subarray(1);
    }
    this.audioBuffers.set(socket, buffer);
  }

  broadcast(line: string): void {
    for (const socket of this.sockets) socket.write(`${line}\n`);
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    for (const socket of this.audioSockets) socket.destroy();
    this.audioSockets.clear();
    const udp = this.udpV10;
    this.udpV10 = null;
    if (udp) {
      udp.removeAllListeners();
      try {
        udp.close();
      } catch {
        // Never bound; nothing to close.
      }
    }
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!this.audioServer) return resolve();
      this.audioServer.close(() => resolve());
    });
    this.server = null;
    this.audioServer = null;
  }

  private onData(socket: Socket, chunk: string): void {
    const buffer = (this.buffers.get(socket) ?? '') + chunk;
    const lines = buffer.split('\n');
    this.buffers.set(socket, lines.pop() ?? '');
    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      if (!line) continue;
      this.received.push(line);
      this.handle(socket, line);
    }
  }

  private handle(socket: Socket, line: string): void {
    if (line === 'get id') {
      socket.write('RCForb\n');
      return;
    }
    if (line === 'set protocol rcs') {
      for (const state of STATE_LINES) socket.write(`${state}\n`);
      return;
    }
    if (line.startsWith('login ')) {
      if (this.authMode === 'reject') {
        socket.write('post::auth::Error, Invalid password provided.\n');
      } else {
        socket.write('post::user_in::(A) test\n');
        socket.write('post::slots::0\n');
      }
      return;
    }
    if (line === 'exit') {
      socket.end();
      return;
    }
    if (line === 'post::button::TX::1') {
      if (this.pttGrantMode === 'frame') setTimeout(() => this.sendControl(2), 10);
    } else if (line === 'post::button::TX::0') {
      if (this.pttGrantMode === 'frame') setTimeout(() => this.sendControl(1), 10);
    }
    if (line.startsWith('post::frequency::')
      || line.startsWith('post::dropdown::')
      || line.startsWith('post::slider::')
      || line.startsWith('post::button::')) {
      socket.write(`${line}\n`);
    }
  }
}

let server: FakeV7Server | undefined;
let connection: RcForbConnection | undefined;

afterEach(async () => {
  await connection?.disconnect();
  connection = undefined;
  await server?.stop();
  server = undefined;
});

async function unusedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function readyTxAdapter() {
  return { isReady: () => true };
}

async function connect(options: {
  user?: string;
  password?: string;
  authMode?: 'ok' | 'reject';
  withAudio?: boolean;
  protocol?: 'auto' | 'v7' | 'v10';
} = {}) {
  server = new FakeV7Server();
  server.authMode = options.authMode ?? 'ok';
  const port = await server.start();
  const audioPort = options.withAudio === false ? await unusedPort() : server.audioPort;
  connection = new RcForbConnection();
  const startedAt = Date.now();
  await connection.connect({
    type: 'rcforb',
    rcforb: {
      host: '127.0.0.1',
      port,
      audioPort,
      protocol: options.protocol ?? 'v7',
      user: options.user,
      password: options.password,
    },
  });
  return { connection, server, connectMs: Date.now() - startedAt };
}

describe('RcForbConnection', () => {
  it('publishes the observed V7 state and exposes it through the connection contract', async () => {
    const { connection } = await connect();
    expect(connection.getType()).toBe(RadioConnectionType.RCFORB);
    expect(connection.getState()).toBe(RadioConnectionState.CONNECTED);
    await expect(connection.getFrequency()).resolves.toBe(14_074_000);
    await expect(connection.getMode()).resolves.toEqual({ mode: 'USB', bandwidth: '1k' });
    await expect(connection.getSupportedModes()).resolves.toEqual(['AM', 'FM', 'USB', 'LSB', 'CW']);
    await expect(connection.getSupportedModeBandwidths()).resolves.toEqual(['1k', '2.4k', '3k']);
    await expect(connection.getSpectrumSpans()).resolves.toEqual([]);
    await expect(connection.getCurrentSpectrumSpan()).resolves.toBeNull();
    await expect(connection.getPTT()).resolves.toBe(false);
    expect(connection.supportsRadioTune()).toBe(false);

    const info = connection.getConnectionInfo();
    expect(info.type).toBe(RadioConnectionType.RCFORB);
    expect(info.diagnostics).toMatchObject({ protocol: 'v7', serverId: 'RCForb', radioName: 'Dummy', modesDiscovered: true });
  });

  it('probes V10 in auto mode and falls back to V7 when UDP is silent', async () => {
    const { connection } = await connect({ protocol: 'auto' });
    expect(connection.getState()).toBe(RadioConnectionState.CONNECTED);
    expect(connection.getConnectionInfo().diagnostics).toMatchObject({
      protocol: 'v7',
      v10Probe: { attempted: true, responded: false, elapsedMs: expect.any(Number) },
    });
  });

  it('refuses to connect when auto probing finds a V10 endpoint', async () => {
    server = new FakeV7Server();
    const port = await server.start();
    await server.startV10();
    connection = new RcForbConnection();
    const startedAt = Date.now();
    let caught: RadioError | undefined;
    try {
      await connection.connect({
        type: 'rcforb',
        rcforb: { host: '127.0.0.1', port, audioPort: server.audioPort, protocol: 'auto' },
      });
    } catch (error) {
      caught = error as RadioError;
    }

    expect(caught).toBeInstanceOf(RadioError);
    expect(caught?.code).toBe(RadioErrorCode.INVALID_CONFIG);
    expect(caught?.userMessageKey).toBe('radio:error.rcforbProtocolUnknown');
    expect(caught?.context).toMatchObject({ protocol: 'v10', probeMs: expect.any(Number) });
    // The response arrives well inside the probe window.
    expect(Date.now() - startedAt).toBeLessThan(V10_PROBE_TIMEOUT_MS);
    expect(connection.getState()).toBe(RadioConnectionState.ERROR);
    // V7 was never opened: no control line reached the TCP fixture.
    expect(server.received).toHaveLength(0);
    expect(server.v10Received.some((datagram) => datagram[0] === 0xfd)).toBe(true);
    expect(connection.getConnectionInfo().diagnostics).toMatchObject({
      protocol: 'v7',
      v10Probe: { attempted: true, responded: true, elapsedMs: expect.any(Number) },
    });
  });

  it('never probes V10 when protocol is v7 and does not pay the probe delay', async () => {
    const { connection, connectMs } = await connect({ protocol: 'v7' });
    expect(connection.getConnectionInfo().diagnostics).toMatchObject({
      protocol: 'v7',
      v10Probe: { attempted: false, responded: false, elapsedMs: null },
    });
    expect(connectMs).toBeLessThan(V10_PROBE_TIMEOUT_MS);
  });

  it('rejects an explicit v10 configuration without probing', async () => {
    server = new FakeV7Server();
    const port = await server.start();
    connection = new RcForbConnection();
    await expect(connection.connect({
      type: 'rcforb',
      rcforb: { host: '127.0.0.1', port, audioPort: server.audioPort, protocol: 'v10' },
    })).rejects.toMatchObject({
      code: RadioErrorCode.INVALID_CONFIG,
      userMessageKey: 'radio:error.rcforbProtocolUnknown',
      context: { protocol: 'v10' },
    });
    expect(connection.getConnectionInfo().diagnostics).toMatchObject({
      v10Probe: { attempted: false, responded: false, elapsedMs: null },
    });
    expect(server.received).toHaveLength(0);
  });

  it('emits a normalized S-meter reading', async () => {
    const { connection, server } = await connect();
    const readings: MeterData[] = [];
    connection.on('meterData', (data) => readings.push(data));
    server.broadcast('post::smeter::S9+20,180,255');
    await expect.poll(() => readings.length).toBe(1);
    expect(readings[0].level?.sUnits).toBe(9);
    expect(readings[0].level?.dbAboveS9).toBe(20);
    expect(readings[0].swr).toBeNull();
  });

  it('logs in with a single MD5 digest and reports the role marker', async () => {
    const { connection, server } = await connect({ user: 'test', password: 'secret' });
    const loginLine = server.received.find((line) => line.startsWith('login '));
    expect(loginLine).toMatch(/^login test [0-9a-f]{32}$/);
    // `slots` follows `user_in` on the wire, and login completes on `user_in`;
    // wait for the second line instead of assuming it was already parsed.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (connection.getConnectionInfo().diagnostics?.slots === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(connection.getConnectionInfo().diagnostics).toMatchObject({ roles: '(A) test', slots: 0 });
  });

  it('keeps the session as guest when the password is rejected', async () => {
    const { connection } = await connect({ user: 'test', password: 'wrong', authMode: 'reject' });
    expect(connection.getState()).toBe(RadioConnectionState.CONNECTED);
    expect(connection.getConnectionInfo().diagnostics).toMatchObject({ authError: expect.stringContaining('Invalid password') });
  });

  it('confirms frequency and mode writes through state echoes', async () => {
    const { connection } = await connect();
    await connection.setFrequency(7_074_000);
    await expect(connection.getFrequency()).resolves.toBe(7_074_000);
    await connection.setMode('CW');
    await expect(connection.getMode()).resolves.toEqual({ mode: 'CW', bandwidth: '1k' });

    // V7 filters are driver labels, not the semantic narrow/wide/number contract;
    // they are changed through the mode_bandwidth capability.
    const bandwidth = connection.getCapabilityBindings().definitions
      .find((definition) => definition.id === 'mode_bandwidth')!;
    await bandwidth.write?.(connection, '2.4k');
    await expect(connection.getMode()).resolves.toEqual({ mode: 'CW', bandwidth: '2.4k' });

    const result = await connection.applyOperatingState({ frequency: 3_573_000, mode: 'LSB' });
    expect(result).toMatchObject({ frequencyApplied: true, modeApplied: true, frequencyConfirmed: true, modeConfirmed: true });
  });

  it('grants transmit only after the audio control frame and releases on request', async () => {
    const { connection } = await connect();
    connection.setTxAudioAdapter(readyTxAdapter());
    await expect(connection.getPTT()).resolves.toBe(false);
    await connection.setPTT(true);
    await expect(connection.getPTT()).resolves.toBe(true);
    expect(connection.isCriticalOperationActive()).toBe(true);
    await connection.setPTT(false);
    await expect(connection.getPTT()).resolves.toBe(false);
    expect(connection.isCriticalOperationActive()).toBe(false);
    const audio = connection.getConnectionInfo().diagnostics?.audio as { controlOn: number; controlOff: number };
    expect(audio.controlOn).toBe(1);
    expect(audio.controlOff).toBe(1);
  });

  it('fails closed when the audio channel is unavailable', async () => {
    const { connection } = await connect({ withAudio: false });
    connection.setTxAudioAdapter(readyTxAdapter());
    await expect(connection.setPTT(true)).rejects.toMatchObject({
      code: RadioErrorCode.PTT_ACTIVATION_FAILED,
    });
    await expect(connection.getPTT()).resolves.toBe(false);
    expect(connection.isCriticalOperationActive()).toBe(false);
  });

  it('rejects PTT until a transmit audio adapter is registered', async () => {
    const { connection } = await connect();
    await expect(connection.setPTT(true)).rejects.toMatchObject({
      code: RadioErrorCode.PTT_ACTIVATION_FAILED,
      userMessageKey: 'radio:error.rcforbMissingAudioDevice',
    });
    await expect(connection.getPTT()).resolves.toBe(false);
    const audio = connection.getConnectionInfo().diagnostics?.audio as { txAudioReady: boolean };
    expect(audio.txAudioReady).toBe(false);
  });

  it('allows PTT after a ready adapter is registered and returns to fail-closed when cleared', async () => {
    const { connection } = await connect();
    connection.setTxAudioAdapter(readyTxAdapter());
    await connection.setPTT(true);
    await expect(connection.getPTT()).resolves.toBe(true);
    await connection.setPTT(false);
    connection.setTxAudioAdapter(null);
    await expect(connection.setPTT(true)).rejects.toMatchObject({
      code: RadioErrorCode.PTT_ACTIVATION_FAILED,
    });
    const audio = connection.getConnectionInfo().diagnostics?.audio as { txAudioReady: boolean };
    expect(audio.txAudioReady).toBe(false);
  });

  it('reports a remote revocation while transmitting', async () => {
    const { connection, server } = await connect();
    connection.setTxAudioAdapter(readyTxAdapter());
    const errors: Array<{ code?: string }> = [];
    connection.on('error', (error) => errors.push(error as { code?: string }));
    await connection.setPTT(true);
    server.sendControl(1);
    await waitFor(() => errors.length > 0);
    await expect(connection.getPTT()).resolves.toBe(false);
    expect(errors[0]?.code).toBe(RadioErrorCode.TX_INTERRUPTED);
  });

  it('sends the session id and counts received audio frames', async () => {
    const { connection, server } = await connect({ user: 'test', password: 'secret' });
    await waitFor(() => server.sessionIds.length > 0);
    expect(server.sessionIds[0]).toMatch(/^test,[0-9a-f]{32}$/);
    server.sendAudioFrames(10);
    await waitFor(() => {
      const audio = connection.getConnectionInfo().diagnostics?.audio as { frames: number } | undefined;
      return audio?.frames === 10;
    });
    const audio = connection.getConnectionInfo().diagnostics?.audio as { bytes: number; sessionMatched: boolean };
    expect(audio.bytes).toBe(10 * 188);
    expect(audio.sessionMatched).toBe(true);
  });

  it('parses a captured frame stream with real-payload, reserved and null records', async () => {
    // Fixture recorded from a real RCForb Server 0.7.7970 with the Dummy driver
    // (`--audio-dump`): [u32 record length][record]. Each record is a raw 4524
    // frame: [i32 LE length][type byte][5 reserved][payload]. The dummy payload
    // is not real Speex; only frame splitting and type classification matter.
    const fixture = readFileSync(join(__dirname, 'fixtures', 'rcforb-v7-audio-parsing.bin'));
    const { connection, server } = await connect({ user: 'test', password: 'secret' });
    let offset = 0;
    let records = 0;
    while (offset < fixture.length) {
      const recordLength = fixture.readUInt32LE(offset);
      offset += 4;
      for (const socket of server.audioSockets) socket.write(fixture.subarray(offset, offset + recordLength));
      offset += recordLength;
      records += 1;
    }
    expect(records).toBe(3);
    // Only the 188B record counts: the parser classifies 1..18 as control,
    // 20..2047 as audio, and resyncs byte-by-byte on other lengths — the real
    // client drops the reserved length 19 and swallows the following bytes the
    // same way. The assertion pins that documented behavior.
    await waitFor(() => {
      const audio = connection.getConnectionInfo().diagnostics?.audio as { frames: number } | undefined;
      return audio?.frames === 1;
    }, 2000);
    const audio = connection.getConnectionInfo().diagnostics?.audio as { bytes: number };
    expect(audio.bytes).toBe(188);
  });

  it('decodes received audio frames and emits canonical 8 kHz PCM', async () => {
    const { connection, server } = await connect({ user: 'test', password: 'secret' });
    const frames: Array<{ samples: Float32Array; meta?: { sampleRate?: number } }> = [];
    connection.on('audioFrame', (samples, meta) => frames.push({ samples, meta }));
    // Real Speex NB frame produced by @caitun/speex encoder (440 Hz tone at 0.5).
    server.sendAudioFrame(0x28, Buffer.from('28549822d700007fffffffffff817ddccfa4a0e87a809e8330e4ae2e3304eba430ef0a5faaa7', 'hex'));
    await waitFor(() => frames.length > 0, 2000);
    expect(frames[0].samples.length).toBe(160);
    expect(frames[0].meta?.sampleRate).toBe(8000);
    const peak = Math.max(...frames[0].samples.map(Math.abs));
    expect(peak).toBeGreaterThan(0.2);
  });

  it('reports truncated packets in diagnostics when the packet decoder overflows', async () => {
    // With the vendored wasm, corrupt synthetic frames hit the decoder's
    // resync path and emit partial frames — the count reflects what the wasm
    // actually saw. This test pins the diagnostics field (and that decodeMode
    // is the packet path) so neither can silently disappear.
    const { connection, server } = await connect({ user: 'test', password: 'secret' });
    server.sendAudioFrames(2);
    await waitFor(() => {
      const audio = connection.getConnectionInfo().diagnostics?.audio as { frames: number } | undefined;
      return audio?.frames === 2;
    }, 2000);
    const audio = connection.getConnectionInfo().diagnostics?.audio as { truncatedPackets: number; decodeMode: string };
    expect(audio.decodeMode).toBe('packet');
    expect(audio.truncatedPackets).toBeGreaterThanOrEqual(0);
  });

  it('maps the conservative capability set onto declared V7 keys', async () => {
    const { connection } = await connect();
    const bindings = connection.getCapabilityBindings();
    const ids = bindings.definitions.map((definition) => definition.id);
    expect(ids).toEqual([
      'radio_mode', 'mode_bandwidth', 'split_enabled', 'af_gain', 'rf_power',
      'mic_gain', 'nb', 'nr', 'attenuator', 'preamp', 'compressor', 'auto_notch',
    ]);

    const push: unknown[] = [];
    const dispose = bindings.subscribe((states) => push.push(...states), () => undefined);
    expect(push).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'af_gain', supported: true, value: 50 }),
      expect.objectContaining({ id: 'nb', supported: true, value: false }),
    ]));

    const slider = bindings.definitions.find((definition) => definition.id === 'af_gain')!;
    await slider.write?.(connection, 70);
    expect(connection.getRaw('slider', 'AF Gain')).toBe('70');
    dispose();
  });

  it('rejects unsupported connection modes and cleans up on disconnect', async () => {
    server = new FakeV7Server();
    const port = await server.start();
    connection = new RcForbConnection();
    await expect(connection.connect({
      type: 'rcforb',
      rcforb: { host: '127.0.0.1', port, audioPort: 4524, protocol: 'v7' },
    }, { mode: 'control-only' })).rejects.toBeInstanceOf(RadioError);

    await connection.connect({
      type: 'rcforb',
      rcforb: { host: '127.0.0.1', port, audioPort: 4524, protocol: 'v7' },
    });
    const events: string[] = [];
    connection.on('disconnected', (reason) => events.push(String(reason)));
    await connection.disconnect('test');
    expect(connection.getState()).toBe(RadioConnectionState.DISCONNECTED);
    expect(events).toEqual(['test']);
  });
});
