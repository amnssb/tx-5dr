import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RcForbConnection } from '../connections/RcForbConnection.js';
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

class FakeV7Server {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private buffers = new Map<Socket, string>();
  readonly received: string[] = [];
  authMode: 'ok' | 'reject' = 'ok';
  port = 0;

  async start(): Promise<number> {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      this.buffers.set(socket, '');
      socket.on('data', (chunk) => this.onData(socket, chunk.toString('utf8')));
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server!.address() as { port: number }).port;
    return this.port;
  }

  broadcast(line: string): void {
    for (const socket of this.sockets) socket.write(`${line}\n`);
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    this.server = null;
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

async function connect(options: { user?: string; password?: string; authMode?: 'ok' | 'reject' } = {}) {
  server = new FakeV7Server();
  server.authMode = options.authMode ?? 'ok';
  const port = await server.start();
  connection = new RcForbConnection();
  await connection.connect({
    type: 'rcforb',
    rcforb: {
      host: '127.0.0.1',
      port,
      audioPort: 4524,
      protocol: 'v7',
      user: options.user,
      password: options.password,
    },
  });
  return { connection, server };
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

  it('fails closed for transmit in P0', async () => {
    const { connection } = await connect();
    await expect(connection.setPTT(true)).rejects.toMatchObject({
      code: RadioErrorCode.PTT_ACTIVATION_FAILED,
    });
    expect(connection.isCriticalOperationActive()).toBe(false);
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
