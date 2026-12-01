/**
 * RcForbConnection - RCForb（RemoteHams）V7 连接（P0）
 *
 * 远端 RCForb Server 提供 TCP 行文本控制（默认 4525）与 TCP 帧音频（默认 4524）。
 * P0 只负责连通性与控制：状态缓存、登录、频率/模式读写、能力声明、S 表；
 * 发射（PTT 租约 + TX 音频）留到 P1/P2，本节一律失败关闭。
 *
 * 协议要点（来自真实服务端实测）：
 * - 发送行以 `\n` 结尾；状态行以 `post::` / `radio::` / `server::` 前缀下发。
 * - `get id` → 服务端标识；`set protocol rcs` → 状态行，最后 `post::state-posted`。
 * - 登录 `login <user> <md5>`；密码错误回 `post::auth::...`，连接保持 guest。
 * - 频率/模式写入以状态回显确认，没有独立 ACK。
 * - 无频谱、无 0x03/0x06；PTT 的租约在音频通道控制帧上（P1 实现）。
 */

import { EventEmitter } from 'eventemitter3';
import { connect as createSocket, type Socket } from 'node:net';
import { createSocket as createUdpSocket, type Socket as UdpSocket } from 'node:dgram';
import { createHash } from 'node:crypto';
import type { MeterCapabilities, RcForbConfig } from '@tx5dr/contracts';
import {
  type ApplyOperatingStateRequest,
  type ApplyOperatingStateResult,
  type IRadioConnection,
  type IRadioConnectionEvents,
  type MeterData,
  type RadioConnectOptions,
  type RadioConnectionConfig,
  RadioConnectionState,
  RadioConnectionType,
  type RadioModeBandwidth,
  type RadioModeInfo,
  type RadioModeReadBandwidth,
  type SetRadioModeOptions,
} from './IRadioConnection.js';
import { RadioError, RadioErrorCode } from '../../utils/errors/RadioError.js';
import { createLogger } from '../../utils/logger.js';
import { buildLevelMeterReading } from './meterUtils.js';
import { createRcForbCapabilityBindings } from '../capabilities/rcforb-bindings.js';
import type { RadioCapabilityBindings } from '../capabilities/types.js';
import { RcForbAudioChannel } from './RcForbAudioChannel.js';
import { createSpeexPacketDecoder, createSpeexTxEncoder, RC_FORB_AUDIO_SAMPLE_RATE, type SpeexPacketDecoderSession, type SpeexTxEncoderSession } from './RcForbSpeexCodec.js';

const logger = createLogger('RcForbConnection');

const CONNECT_TIMEOUT_MS = 6_000;
const READY_TIMEOUT_MS = 6_000;
const LOGIN_TIMEOUT_MS = 3_000;
const ECHO_TIMEOUT_MS = 2_500;
const IDLE_TIMEOUT_MS = 15_000;
const MAX_LINE_BUFFER = 256 * 1024;
const LEASE_TIMEOUT_MS = 2_500;
const RELEASE_TIMEOUT_MS = 1_000;

const DEFAULT_V7_MODES = ['AM', 'FM', 'USB', 'LSB', 'CW', 'PKT', 'RTTY'];

/**
 * P3 probe-and-fallback skeleton (architecture doc Transports section).
 *
 * The V10 transport (UDP + Opus) is not implemented and no known V10 server
 * exists yet, so `protocol: 'auto'` only needs to answer one question: does a
 * UDP V10 endpoint answer at `host:port`? V7 users are not affected: only
 * `auto` pays the probe, and `v7` connects with zero added latency.
 *
 * RCForb V10 answers `0xFD` USERIN with at least one `0x00` heartbeat datagram,
 * so any datagram inside this window counts as a V10 response. The window
 * stays short (750 ms) to keep the fallback to V7 quick on silent servers.
 */
export const V10_PROBE_TIMEOUT_MS = 750;
const V10_PROBE_SEND_COUNT = 3;
const V10_PROBE_SEND_INTERVAL_MS = 10;
const V10_USERIN = 0xfd;

interface V10ProbeResult {
  responded: boolean;
  elapsedMs: number;
}

/**
 * Probe `host:port` for a V10 (UDP/Opus) endpoint. Sends `0xFD` USERIN three
 * times 10 ms apart and treats any datagram within `timeoutMs` as a response.
 *
 * The probe is best effort and never throws: connection errors (including
 * ECONNREFUSED from ICMP port-unreachable), send failures and silence all
 * resolve `{ responded: false, elapsedMs }` so V7 fallback is never interrupted.
 * The socket is always closed before resolving.
 */
function probeV10Endpoint(
  host: string,
  port: number,
  timeoutMs: number = V10_PROBE_TIMEOUT_MS,
): Promise<V10ProbeResult> {
  const startedAt = Date.now();
  return new Promise<V10ProbeResult>((resolve) => {
    let settled = false;
    let socket: UdpSocket | null = null;
    let sendTimer: NodeJS.Timeout | null = null;
    let deadline: NodeJS.Timeout | null = null;

    const finish = (responded: boolean) => {
      if (settled) return;
      settled = true;
      if (sendTimer) clearInterval(sendTimer);
      if (deadline) clearTimeout(deadline);
      const sock = socket;
      socket = null;
      if (sock) {
        sock.removeAllListeners();
        try {
          sock.close();
        } catch {
          // Not bound yet or already closed; the probe outcome is unchanged.
        }
      }
      resolve({ responded, elapsedMs: Date.now() - startedAt });
    };

    try {
      socket = createUdpSocket('udp4');
    } catch {
      finish(false);
      return;
    }

    const udp = socket;
    udp.on('message', () => finish(true));
    udp.on('error', () => finish(false));
    udp.on('connect', () => {
      let sent = 0;
      const sendUserIn = () => {
        if (settled) return;
        if (sent >= V10_PROBE_SEND_COUNT) {
          if (sendTimer) clearInterval(sendTimer);
          sendTimer = null;
          return;
        }
        sent += 1;
        try {
          udp.send(Buffer.from([V10_USERIN]), (error) => {
            if (error) finish(false);
          });
        } catch {
          finish(false);
        }
      };
      sendUserIn();
      sendTimer = setInterval(sendUserIn, V10_PROBE_SEND_INTERVAL_MS);
    });

    deadline = setTimeout(() => finish(false), timeoutMs);
    try {
      udp.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

type KeyKind = 'button' | 'dropdown' | 'slider' | 'list' | 'range' | 'status' | 'message' | 'meter';

interface Waiter {
  test: () => boolean;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface NumericRange {
  min: number;
  max: number;
  step?: number;
}

/**
 * Host-owned transmit audio output. PTT is only allowed once an adapter
 * reports ready, so a missing encoder can never key a bare carrier.
 */
export interface RcForbTxAudioAdapter {
  isReady(): boolean;
}

export class RcForbConnection extends EventEmitter<IRadioConnectionEvents> implements IRadioConnection {
  private config: RcForbConfig | null = null;
  private socket: Socket | null = null;
  private state = RadioConnectionState.DISCONNECTED;
  private lineBuffer = '';
  private lastRxAt = 0;
  private closing = false;
  private watchdog: NodeJS.Timeout | null = null;

  private frequency = 0;
  private frequencyB = 0;
  private modeValue = '';
  private filterValue = '';
  private serverId = '';
  private serverVersion = '';
  private radioName = '';
  private roles = '';
  private slots: number | null = null;
  private modesDiscovered = false;
  private authError: string | null = null;

  private readonly values = new Map<string, string>();
  private readonly declarations = new Map<string, string[]>();
  private readonly options = new Map<string, string[]>();
  private readonly ranges = new Map<string, string[]>();

  private readonly waiters = new Set<Waiter>();
  private readonly stateListeners = new Set<() => void>();

  private readyResolve: (() => void) | null = null;
  private sawAnyState = false;
  private sawStatePosted = false;

  private audio: RcForbAudioChannel | null = null;
  private speexSession: SpeexPacketDecoderSession | null = null;
  private txEncoder: SpeexTxEncoderSession | null = null;
  private audioSessionMatched = false;
  private audioFrames = 0;
  private truncatedPackets = 0;
  private txPacketsSent = 0;
  private audioBytes = 0;
  private controlOn = 0;
  private controlOff = 0;
  private lease: 'idle' | 'requesting' | 'granted' = 'idle';
  private releasing = false;
  private txAudioAdapter: RcForbTxAudioAdapter | null = null;
  private grantWaiter: ((granted: boolean) => void) | null = null;
  private releaseWaiter: (() => void) | null = null;
  private loginWaiter: { resolve: (result: 'ok' | 'auth-failed') => void; timer: NodeJS.Timeout } | null = null;
  private capabilities: RadioCapabilityBindings | null = null;
  private v10Probe: { attempted: boolean; responded: boolean; elapsedMs: number | null } = {
    attempted: false,
    responded: false,
    elapsedMs: null,
  };

  getType(): RadioConnectionType {
    return RadioConnectionType.RCFORB;
  }

  getState(): RadioConnectionState {
    return this.state;
  }

  isHealthy(): boolean {
    return this.state === RadioConnectionState.CONNECTED;
  }

  async connect(config: RadioConnectionConfig, options?: RadioConnectOptions): Promise<void> {
    if (options?.mode === 'control-only') {
      throw new RadioError({
        code: RadioErrorCode.INVALID_OPERATION,
        message: 'RCForb does not support control-only sessions',
        userMessage: 'RCForb does not support control-only sessions',
      });
    }
    const cfg = config.rcforb;
    if (!cfg) {
      throw new RadioError({
        code: RadioErrorCode.MISSING_CONFIG,
        message: 'Missing rcforb configuration',
        userMessage: 'Missing RCForb configuration',
      });
    }

    this.config = cfg;
    this.closing = false;
    this.v10Probe = { attempted: false, responded: false, elapsedMs: null };
    this.setState(RadioConnectionState.CONNECTING);

    try {
      const protocol = cfg.protocol ?? 'auto';
      if (protocol === 'v10') {
        // Explicit V10 is not probed: the transport itself is missing.
        throw new RadioError({
          code: RadioErrorCode.INVALID_CONFIG,
          message: 'RCForb V10 (UDP/Opus) transport is not implemented; use protocol v7 or auto',
          userMessageKey: 'radio:error.rcforbProtocolUnknown',
          context: { protocol: 'v10' },
        });
      }
      if (protocol === 'auto') {
        // P3 skeleton: probe V10 first, fall back to V7 on silence.
        const probe = await probeV10Endpoint(cfg.host, cfg.port);
        this.v10Probe = { attempted: true, responded: probe.responded, elapsedMs: probe.elapsedMs };
        if (probe.responded) {
          throw new RadioError({
            code: RadioErrorCode.INVALID_CONFIG,
            message: 'RCForb V10 endpoint detected on UDP, but the V10 transport is not implemented',
            userMessageKey: 'radio:error.rcforbProtocolUnknown',
            context: { protocol: 'v10', probeMs: probe.elapsedMs },
          });
        }
      }

      await this.openSocket(cfg.host, cfg.port);
      this.lastRxAt = Date.now();
      this.socket!.on('data', (chunk: Buffer) => this.onData(chunk));
      this.socket!.on('close', () => this.onSocketClosed());
      this.socket!.on('error', (error: Error) => this.onSocketError(error));

      this.sendLine('get id');
      this.sendLine('set protocol rcs');

      await this.awaitReady();
      this.assertSocketAlive();
      if (cfg.user && cfg.password) {
        await this.login(cfg.user, cfg.password);
      }
      this.assertSocketAlive();

      await this.connectAudio(cfg);

      this.startWatchdog();
      this.setState(RadioConnectionState.CONNECTED);
      this.emit('connected');
      logger.info(
        `Connected to RCForb ${cfg.host}:${cfg.port} ` +
        `(id=${this.serverId || 'unknown'}, versions=${this.serverVersion || 'unknown'}, guest=${!cfg.user})`,
      );
    } catch (error) {
      this.closing = true;
      this.teardown();
      this.setState(RadioConnectionState.ERROR);
      const radioError = error instanceof RadioError ? error : new RadioError({
        code: RadioErrorCode.CONNECTION_FAILED,
        message: error instanceof Error ? error.message : String(error),
        cause: error,
      });
      this.emit('error', radioError);
      throw radioError;
    }
  }

  async disconnect(reason?: string): Promise<void> {
    this.closing = true;
    this.stopWatchdog();
    this.txAudioAdapter = null;
    this.closeAudio();
    await this.closeSocket();
    this.setState(RadioConnectionState.DISCONNECTED);
    this.emit('disconnected', reason);
  }

  isCriticalOperationActive(): boolean {
    return this.lease !== 'idle';
  }

  async setFrequency(frequency: number): Promise<void> {
    this.assertConnected();
    this.sendLine(`post::frequency::${Math.round(frequency)}`);
    await this.waitUntil(() => this.frequency === Math.round(frequency), ECHO_TIMEOUT_MS, 'frequency');
  }

  async getFrequency(): Promise<number> {
    return this.frequency;
  }

  async setPTT(enabled: boolean): Promise<void> {
    if (enabled) {
      await this.keyUp();
      return;
    }
    await this.keyDown();
  }

  async getPTT(): Promise<boolean> {
    return this.lease === 'granted';
  }

  supportsRadioTune(): boolean {
    return false;
  }

  async setMode(mode: string, bandwidth?: RadioModeBandwidth, _options?: SetRadioModeOptions): Promise<void> {
    this.assertConnected();
    this.sendLine(`post::dropdown::Mode::${mode}`);
    await this.waitUntil(() => this.modeValue === mode, ECHO_TIMEOUT_MS, 'mode');
    await this.applyBandwidth(bandwidth);
  }

  private async applyBandwidth(bandwidth: RadioModeBandwidth | undefined): Promise<void> {
    if (bandwidth === undefined || bandwidth === 'nochange') return;
    if (typeof bandwidth !== 'string') {
      // V7 的滤波器是驱动标签，不能用 Hz 数值或 narrow/wide 表达。
      logger.debug(`Ignoring non-label bandwidth ${String(bandwidth)} for RCForb`);
      return;
    }
    const options = this.getOptions('Filter');
    if (options && options.length > 0 && !options.includes(bandwidth)) {
      logger.debug(`Ignoring bandwidth '${bandwidth}' not declared by the server`);
      return;
    }
    this.assertConnected();
    this.sendLine(`post::dropdown::Filter::${bandwidth}`);
    await this.waitUntil(() => this.filterValue === bandwidth, ECHO_TIMEOUT_MS, 'filter');
  }

  async applyOperatingState(request: ApplyOperatingStateRequest): Promise<ApplyOperatingStateResult> {
    const result: ApplyOperatingStateResult = { frequencyApplied: false, modeApplied: false };
    if (request.frequency !== undefined) {
      await this.setFrequency(request.frequency);
      result.frequencyApplied = true;
      result.frequencyConfirmed = true;
      result.observedFrequency = this.frequency;
    }
    if (request.mode) {
      try {
        await this.setMode(request.mode, request.bandwidth, request.options);
        result.modeApplied = true;
        result.modeConfirmed = true;
        result.observedMode = this.modeValue;
      } catch (error) {
        result.modeError = error instanceof Error ? error : new Error(String(error));
        if (!request.tolerateModeFailure) throw error;
      }
    }
    return result;
  }

  async getMode(): Promise<RadioModeInfo> {
    return { mode: this.modeValue, bandwidth: this.filterValue };
  }

  async getModeBandwidth(): Promise<RadioModeReadBandwidth> {
    return this.filterValue;
  }

  async setModeBandwidth(bandwidth: RadioModeBandwidth): Promise<void> {
    await this.applyBandwidth(bandwidth);
  }

  async getSupportedModeBandwidths(): Promise<RadioModeReadBandwidth[]> {
    return this.getOptions('Filter') ?? [];
  }

  async getSupportedModes(): Promise<string[]> {
    const discovered = this.getOptions('Mode');
    if (discovered && discovered.length > 0) return discovered;
    return DEFAULT_V7_MODES;
  }

  async getSpectrumSpans(): Promise<number[]> {
    return [];
  }

  async getCurrentSpectrumSpan(): Promise<number | null> {
    return null;
  }

  getMeterCapabilities(): MeterCapabilities {
    return { strength: true, swr: false, alc: false, power: false, powerWatts: false };
  }

  setKnownFrequency(frequencyHz: number): void {
    this.frequency = frequencyHz;
  }

  async getDCD(): Promise<boolean> {
    return false;
  }

  getConnectionInfo(): {
    type: RadioConnectionType;
    state: RadioConnectionState;
    config: Partial<RadioConnectionConfig>;
    diagnostics?: Record<string, unknown>;
  } {
    const cfg = this.config;
    return {
      type: RadioConnectionType.RCFORB,
      state: this.state,
      config: cfg
        ? { type: 'rcforb', rcforb: { ...cfg, password: cfg.password ? '***' : undefined } }
        : { type: 'rcforb' },
      diagnostics: {
        protocol: 'v7',
        v10Probe: { ...this.v10Probe },
        serverId: this.serverId,
        serverVersion: this.serverVersion,
        radioName: this.radioName,
        roles: this.roles,
        slots: this.slots,
        frequencyB: this.frequencyB,
        authError: this.authError,
        modesDiscovered: this.modesDiscovered,
        capabilities: [...this.declarations.keys()],
        audio: {
          connected: this.audio?.isConnected() ?? false,
          sessionMatched: this.audioSessionMatched,
          frames: this.audioFrames,
          bytes: this.audioBytes,
          controlOn: this.controlOn,
          controlOff: this.controlOff,
          lease: this.lease,
          txAudioReady: this.isTxAudioReady(),
          truncatedPackets: this.truncatedPackets,
          txPacketsSent: this.txPacketsSent,
          decodeMode: this.speexSession?.mode ?? 'unavailable',
        },
      },
    };
  }

  getCapabilityBindings(): RadioCapabilityBindings {
    this.capabilities ??= createRcForbCapabilityBindings(this);
    return this.capabilities;
  }

  /**
   * Register the Host-owned transmit audio output. Until an adapter reports
   * ready, `setPTT(true)` fails closed with `rcforbMissingAudioDevice`.
   */
  setTxAudioAdapter(adapter: RcForbTxAudioAdapter | null): void {
    this.txAudioAdapter = adapter;
  }

  isTxAudioReady(): boolean {
    return this.txAudioAdapter?.isReady() === true && this.txEncoder !== null;
  }

  /**
   * Whether the audio channel (session + lease source) is up. The Host's audio
   * adapter reports readiness through this instead of `isTxAudioReady()`, which
   * would recurse back into the adapter.
   */
  isAudioChannelConnected(): boolean {
    return this.audio?.isConnected() === true;
  }

  /**
   * Send one block of 8 kHz mono Float32 transmit audio: encodes contiguous
   * 160-sample frames on the vendored wasm and flushes them as a single
   * type=2 audio packet (mirroring TcpClientV7.SendAudioPacket). Call only
   * while the transmit lease is granted.
   */
  sendTxAudio(samples: Float32Array): number {
    if (!this.txEncoder || !this.audio?.isConnected() || this.lease !== 'granted') return 0;
    const frames = Math.floor(samples.length / this.txEncoder.frameSize);
    if (frames === 0) return 0;
    const payload: number[] = [];
    for (let f = 0; f < frames; f++) {
      const encoded = this.txEncoder.encode(samples.subarray(f * this.txEncoder.frameSize, (f + 1) * this.txEncoder.frameSize));
      if (!encoded) continue;
      for (const byte of encoded) payload.push(byte);
    }
    if (payload.length < 20) return 0;
    const sent = this.audio.sendAudioPacket(Buffer.from(payload)) ? frames * this.txEncoder.frameSize : 0;
    if (sent > 0) this.txPacketsSent += 1;
    return sent;
  }

  // ---------------------------------------------------------------------
  // Capability bridge (used by rcforb-bindings)
  // ---------------------------------------------------------------------

  isKeyAvailable(name: string): boolean {
    if (this.values.has(`button/${name}`) || this.values.has(`dropdown/${name}`) || this.values.has(`slider/${name}`)) {
      return true;
    }
    for (const declared of this.declarations.values()) {
      if (declared.includes(name)) return true;
    }
    return false;
  }

  getOptions(name: string): string[] | undefined {
    return this.options.get(name);
  }

  getNumericRange(name: string): NumericRange | undefined {
    const raw = this.ranges.get(name);
    if (!raw || raw.length < 2) return undefined;
    const min = Number(raw[0]);
    const max = Number(raw[1]);
    if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return undefined;
    const step = Number(raw[2]);
    return {
      min,
      max,
      step: Number.isFinite(step) && step > 0 ? step : undefined,
    };
  }

  getRaw(kind: 'button' | 'dropdown' | 'slider', name: string): string | undefined {
    return this.values.get(`${kind}/${name}`);
  }

  async setRawKey(kind: 'button' | 'dropdown' | 'slider', name: string, value: string): Promise<void> {
    this.assertConnected();
    this.sendLine(`post::${kind}::${name}::${value}`);
    await this.waitUntil(() => this.values.get(`${kind}/${name}`) === value, ECHO_TIMEOUT_MS, name);
  }

  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  // ---------------------------------------------------------------------
  // Transmit lease and audio channel (P1)
  // ---------------------------------------------------------------------

  private async connectAudio(cfg: RcForbConfig): Promise<void> {
    this.closeAudio();
    const session = cfg.user && cfg.password
      ? `${cfg.user.toLowerCase()},${createHash('md5').update(cfg.password, 'utf8').digest('hex')}`
      : 'guest,';
    // One decoder session per audio channel: the wasm handle carries SpeexBits
    // state and must not be shared across channels or reused after close.
    try {
      this.speexSession = await createSpeexPacketDecoder();
    } catch (error) {
      this.speexSession = null;
      logger.warn('RCForb Speex decoder session failed to start', error);
    }
    // TX encoder session, configured like RCForb's own encoder (quality 8).
    try {
      this.txEncoder = await createSpeexTxEncoder();
    } catch (error) {
      this.txEncoder = null;
      logger.warn('RCForb Speex TX encoder failed to start', error);
    }
    const channel = new RcForbAudioChannel();
    channel.on('control', (type) => this.handleControlFrame(type));
    channel.on('audio', (payload) => this.handleAudioFrame(payload));
    channel.on('sessionEcho', (sessionId) => {
      this.audioSessionMatched = sessionId === session;
    });
    channel.on('error', (error) => logger.warn('RCForb audio channel error', error));
    channel.on('close', () => {
      if (this.audio !== channel) return;
      this.audio = null;
      this.abortLease();
      logger.warn('RCForb audio channel closed; transmit is disabled');
    });
    try {
      await channel.connect(cfg.host, cfg.audioPort, session, 2_000);
      this.audio = channel;
      logger.info(`RCForb audio channel connected on ${cfg.audioPort}`);
    } catch (error) {
      channel.close();
      this.audio = null;
      logger.warn('RCForb audio channel unavailable; transmit stays disabled', error);
    }
  }

  private closeAudio(): void {
    const audio = this.audio;
    this.audio = null;
    audio?.removeAllListeners();
    audio?.close();
    this.speexSession?.destroy();
    this.speexSession = null;
    this.txEncoder?.destroy();
    this.txEncoder = null;
    this.abortLease();
  }

  private handleControlFrame(type: number): void {
    if (type === 2) {
      this.controlOn += 1;
      this.grantWaiter?.(true);
      return;
    }
    if (type === 1) {
      this.controlOff += 1;
      if (this.releasing) {
        this.releaseWaiter?.();
        return;
      }
      if (this.lease === 'granted') {
        this.lease = 'idle';
        this.emit('error', new RadioError({
          code: RadioErrorCode.TX_INTERRUPTED,
          message: 'RCForb remote station ended the transmission',
          userMessageKey: 'radio:error.rcforbTxInterrupted',
        }));
      }
    }
  }

  private handleAudioFrame(payload: Buffer): void {
    this.audioFrames += 1;
    this.audioBytes += payload.length;
    if (!this.speexSession) return;
    const result = this.speexSession.decode(payload);
    if (!result) return;
    if (result.truncated) this.truncatedPackets += 1;
    this.emit('audioFrame', result.samples, { sampleRate: RC_FORB_AUDIO_SAMPLE_RATE, channels: 1 });
  }

  private async keyUp(): Promise<void> {
    if (!this.isTxAudioReady()) {
      throw new RadioError({
        code: RadioErrorCode.PTT_ACTIVATION_FAILED,
        message: 'RCForb transmit audio output is not available',
        userMessageKey: 'radio:error.rcforbMissingAudioDevice',
        context: { txAudioNotReady: true },
      });
    }
    if (!this.audio?.isConnected()) {
      throw new RadioError({
        code: RadioErrorCode.PTT_ACTIVATION_FAILED,
        message: 'RCForb audio channel is not connected',
        userMessageKey: 'radio:error.rcforbMissingAudioDevice',
      });
    }
    if (this.lease === 'granted') return;
    if (this.lease === 'requesting') {
      throw new RadioError({
        code: RadioErrorCode.INVALID_OPERATION,
        message: 'RCForb transmit request is already pending',
      });
    }
    this.assertConnected();
    this.lease = 'requesting';
    const granted = this.waitForGrant(LEASE_TIMEOUT_MS);
    this.sendLine('post::button::TX::1');
    if (!(await granted)) {
      this.sendLineSafe('post::button::TX::0');
      this.lease = 'idle';
      throw new RadioError({
        code: RadioErrorCode.PTT_ACTIVATION_FAILED,
        message: 'RCForb did not grant transmit in time',
        userMessageKey: 'radio:error.rcforbTxInterrupted',
      });
    }
    this.lease = 'granted';
  }

  private async keyDown(): Promise<void> {
    if (this.lease === 'idle') return;
    this.releasing = true;
    const released = this.waitForRelease(RELEASE_TIMEOUT_MS);
    this.sendLineSafe('post::button::TX::0');
    await released;
    this.releasing = false;
    this.lease = 'idle';
  }

  private waitForGrant(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.grantWaiter = null;
        resolve(false);
      }, timeoutMs);
      this.grantWaiter = (granted) => {
        clearTimeout(timer);
        this.grantWaiter = null;
        resolve(granted);
      };
    });
  }

  private waitForRelease(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.releaseWaiter = null;
        resolve(false);
      }, timeoutMs);
      this.releaseWaiter = () => {
        clearTimeout(timer);
        this.releaseWaiter = null;
        resolve(true);
      };
    });
  }

  private abortLease(): void {
    this.lease = 'idle';
    this.releasing = false;
    this.grantWaiter?.(false);
    this.releaseWaiter?.();
  }

  // ---------------------------------------------------------------------
  // Socket lifecycle
  // ---------------------------------------------------------------------

  private openSocket(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = createSocket({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new RadioError({
          code: RadioErrorCode.CONNECTION_TIMEOUT,
          message: `RCForb connect timed out after ${CONNECT_TIMEOUT_MS}ms`,
          userMessage: 'Timed out connecting to RCForb',
          context: { host, port },
        }));
      }, CONNECT_TIMEOUT_MS);

      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        this.socket = socket;
        resolve();
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(new RadioError({
          code: RadioErrorCode.CONNECTION_FAILED,
          message: error.message,
          userMessage: 'Failed to connect to RCForb',
          cause: error,
          context: { host, port },
        }));
      });
    });
  }

  private async closeSocket(): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    this.sendLineSafe('exit');
    this.socket = null;
    await new Promise<void>((resolve) => {
      socket.end(() => resolve());
      setTimeout(() => {
        socket.destroy();
        resolve();
      }, 500).unref?.();
    });
  }

  private teardown(): void {
    this.stopWatchdog();
    this.txAudioAdapter = null;
    this.closeAudio();
    const socket = this.socket;
    this.socket = null;
    socket?.removeAllListeners();
    socket?.destroy();
    this.failWaiters(new RadioError({
      code: RadioErrorCode.CONNECTION_LOST,
      message: 'RCForb connection closed',
    }));
    this.resolveReady();
    this.resolveLogin('auth-failed');
  }

  private onSocketClosed(): void {
    this.stopWatchdog();
    this.socket = null;
    this.failWaiters(new RadioError({
      code: RadioErrorCode.CONNECTION_LOST,
      message: 'RCForb connection closed by the server',
      userMessageKey: 'radio:error.rcforbKicked',
    }));
    if (this.closing) {
      if (this.state !== RadioConnectionState.ERROR) {
        this.setState(RadioConnectionState.DISCONNECTED);
      }
      return;
    }
    this.setState(RadioConnectionState.ERROR);
    this.emit('error', new RadioError({
      code: RadioErrorCode.CONNECTION_LOST,
      message: 'RCForb connection closed by the server',
      userMessageKey: 'radio:error.rcforbKicked',
    }));
    this.emit('disconnected', 'remote-closed');
  }

  private onSocketError(error: Error): void {
    if (this.closing) return;
    logger.warn('RCForb socket error', error);
    this.emit('error', new RadioError({
      code: RadioErrorCode.NETWORK_ERROR,
      message: error.message,
      userMessageKey: 'radio:error.rcforbOffline',
      cause: error,
    }));
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchdog = setInterval(() => {
      if (this.state !== RadioConnectionState.CONNECTED) return;
      if (Date.now() - this.lastRxAt <= IDLE_TIMEOUT_MS) return;
      this.emit('error', new RadioError({
        code: RadioErrorCode.CONNECTION_LOST,
        message: `No RCForb data for ${IDLE_TIMEOUT_MS}ms`,
        userMessageKey: 'radio:error.rcforbOffline',
      }));
      this.teardown();
      this.setState(RadioConnectionState.ERROR);
      this.emit('disconnected', 'idle-timeout');
    }, 5_000);
    this.watchdog.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
  }

  // ---------------------------------------------------------------------
  // Protocol
  // ---------------------------------------------------------------------

  private onData(chunk: Buffer): void {
    this.lastRxAt = Date.now();
    this.lineBuffer += chunk.toString('utf8');
    if (this.lineBuffer.length > MAX_LINE_BUFFER) {
      logger.warn('RCForb line buffer overflow, dropping connection');
      this.teardown();
      this.setState(RadioConnectionState.ERROR);
      this.emit('error', new RadioError({
        code: RadioErrorCode.NETWORK_ERROR,
        message: 'RCForb line buffer overflow',
      }));
      return;
    }
    let index: number;
    while ((index = this.lineBuffer.indexOf('\n')) >= 0) {
      const line = this.lineBuffer.slice(0, index).replace(/\r$/, '');
      this.lineBuffer = this.lineBuffer.slice(index + 1);
      if (line.length > 0) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    if (line.startsWith('chat::')) return;

    let rest: string;
    if (line.startsWith('post::')) rest = line.slice(6);
    else if (line.startsWith('radio::')) rest = line.slice(7);
    else if (line.startsWith('server::')) rest = line.slice(8);
    else return;

    const parts = rest.split('::');
    const kind = parts[0];
    switch (kind) {
      case 'state-posted':
        this.sawAnyState = true;
        this.sawStatePosted = true;
        this.resolveReady();
        return;
      case 'auth':
        this.handleAuth(parts.slice(1).join('::'));
        return;
      case 'frequency': {
        const value = Number(parts[1]);
        if (Number.isFinite(value)) {
          this.frequency = value;
          this.sawAnyState = true;
          this.emit('frequencyChanged', value);
          this.checkWaiters();
        }
        return;
      }
      case 'frequencyB': {
        const value = Number(parts[1]);
        if (Number.isFinite(value)) this.frequencyB = value;
        return;
      }
      case 'id':
        this.serverId = parts[1] ?? '';
        this.sawAnyState = true;
        return;
      case 'version':
        this.serverVersion = parts[1] ?? '';
        return;
      case 'radio':
        this.radioName = parts.slice(1).join('::');
        return;
      case 'driver':
        return;
      case 'user_in': {
        const entry = parts.slice(1).join('::');
        this.roles = entry;
        const user = entry.replace(/^\([A-Z]+\)\s*/, '');
        if (this.config?.user && user.toLowerCase() === this.config.user.toLowerCase()) {
          this.resolveLogin('ok');
        }
        return;
      }
      case 'user_out':
        return;
      case 'slots': {
        const value = Number(parts[1]);
        this.slots = Number.isFinite(value) ? value : null;
        return;
      }
      case 'smeter':
      case 'smeterB':
        this.handleSMeter(parts.slice(1).join('::'));
        return;
      case 'buttons':
      case 'dropdowns':
      case 'sliders':
      case 'messages':
      case 'statuses': {
        const declared = (parts[1] ?? '').split(',').map((item) => item.trim()).filter(Boolean);
        const single = kind === 'statuses' ? 'status' : kind.slice(0, -1);
        this.declarations.set(single, declared);
        this.notifyStateListeners();
        return;
      }
      case 'list':
        if (parts[1]) {
          this.options.set(parts[1], (parts.slice(2).join('::')).split(',').map((item) => item.trim()).filter(Boolean));
          if (parts[1] === 'Mode') this.modesDiscovered = true;
          this.notifyStateListeners();
        }
        return;
      case 'range':
        if (parts[1]) this.ranges.set(parts[1], parts.slice(2).join('::').split(','));
        return;
      case 'button':
      case 'dropdown':
      case 'slider':
      case 'status':
      case 'message':
      case 'meter':
        if (parts[1] !== undefined) {
          this.applyValue(kind as KeyKind, parts[1], parts.slice(2).join('::'));
        }
        return;
      case 'transition':
        // 仅提示：V7 的发射租约由音频通道控制帧确认，P1 处理。
        return;
      case 'radio-in-use':
        this.emit('error', new RadioError({
          code: RadioErrorCode.DEVICE_BUSY,
          message: 'RCForb radio is in use',
          userMessageKey: 'radio:error.rcforbRadioInUse',
        }));
        return;
      default:
        return;
    }
  }

  private applyValue(kind: KeyKind, name: string, value: string): void {
    this.values.set(`${kind}/${name}`, value);
    if (kind === 'dropdown' && name === 'Mode') this.modeValue = value;
    if (kind === 'dropdown' && name === 'Filter') this.filterValue = value;
    this.sawAnyState = true;
    this.checkWaiters();
    this.notifyStateListeners();
  }

  private handleAuth(message: string): void {
    this.authError = message;
    this.resolveLogin('auth-failed');
    this.emit('error', new RadioError({
      code: RadioErrorCode.AUTH_FAILED,
      message: `RCForb authentication failed: ${message}`,
      userMessageKey: 'radio:error.rcforbCredentialError',
      context: { serverMessage: message },
    }));
  }

  private handleSMeter(payload: string): void {
    const [label = '', rawText = '0'] = payload.split(',');
    const raw = Number(rawText);
    if (!Number.isFinite(raw)) return;
    const match = /^S(\d+)(?:\+(\d+))?/i.exec(label.trim());
    const sUnits = match ? Number(match[1]) : 0;
    const dbAboveS9 = match && match[2] ? Number(match[2]) : 0;
    const dbOffset = (sUnits - 9) * 6 + dbAboveS9;
    const level = buildLevelMeterReading(raw, dbOffset, this.frequency || 14_074_000, 's-meter', label.trim());
    const data: MeterData = { swr: null, alc: null, level, power: null };
    this.emit('meterData', data);
  }

  // ---------------------------------------------------------------------
  // Connect handshake
  // ---------------------------------------------------------------------

  private awaitReady(): Promise<void> {
    if (this.sawStatePosted) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(quiet);
        this.readyResolve = null;
        resolve();
      };
      // Some V7 servers omit `state-posted`; fall back to a quiet period after
      // the first state line so login is still sent after the initial push.
      const quiet = setInterval(() => {
        if (this.sawAnyState && Date.now() - this.lastRxAt > 400) finish();
      }, 100);
      quiet.unref?.();
      const timer = setTimeout(() => {
        if (settled) return;
        if (this.sawAnyState) {
          finish();
          return;
        }
        settled = true;
        clearInterval(quiet);
        this.readyResolve = null;
        reject(new RadioError({
          code: RadioErrorCode.CONNECTION_TIMEOUT,
          message: 'RCForb did not publish any state',
          userMessageKey: 'radio:error.rcforbReadyTimeout',
        }));
      }, READY_TIMEOUT_MS);
      timer.unref?.();
      this.readyResolve = finish;
    });
  }

  private resolveReady(): void {
    this.readyResolve?.();
  }

  private async login(user: string, password: string): Promise<void> {
    const digest = createHash('md5').update(password, 'utf8').digest('hex');
    this.sendLine(`login ${user} ${digest}`);
    const outcome = await new Promise<'ok' | 'auth-failed' | 'timeout'>((resolve) => {
      const timer = setTimeout(() => {
        this.loginWaiter = null;
        resolve('timeout');
      }, LOGIN_TIMEOUT_MS);
      this.loginWaiter = {
        resolve: (result) => {
          clearTimeout(timer);
          this.loginWaiter = null;
          resolve(result);
        },
        timer,
      };
    });
    if (outcome === 'auth-failed') {
      logger.warn('RCForb login rejected; continuing as guest');
    } else if (outcome === 'timeout') {
      logger.warn('RCForb login not acknowledged; continuing as guest');
    }
  }

  private resolveLogin(result: 'ok' | 'auth-failed'): void {
    this.loginWaiter?.resolve(result);
  }

  // ---------------------------------------------------------------------
  // IO helpers
  // ---------------------------------------------------------------------

  private sendLineSafe(line: string): void {
    try {
      if (this.socket && !this.socket.destroyed && this.socket.writable) {
        this.socket.write(`${line}\n`);
      }
    } catch {
      // Best effort during shutdown.
    }
  }

  private sendLine(line: string): void {
    this.assertConnected();
    this.socket!.write(`${line}\n`);
  }

  private assertSocketAlive(): void {
    if (!this.socket || this.socket.destroyed) {
      throw new RadioError({
        code: RadioErrorCode.CONNECTION_LOST,
        message: 'RCForb connection closed during connect',
        userMessageKey: 'radio:error.rcforbOffline',
      });
    }
  }

  private assertConnected(): void {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      throw new RadioError({
        code: RadioErrorCode.INVALID_STATE,
        message: 'RCForb connection is not open',
        userMessageKey: 'radio:error.rcforbOffline',
      });
    }
  }

  private waitUntil(test: () => boolean, timeoutMs: number, label: string): Promise<void> {
    if (test()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        test,
        resolve: () => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          resolve();
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new RadioError({
            code: RadioErrorCode.OPERATION_TIMEOUT,
            message: `RCForb did not confirm ${label} within ${timeoutMs}ms`,
            userMessageKey: 'radio:error.rcforbReadyTimeout',
          }));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      this.waiters.add(waiter);
    });
  }

  private checkWaiters(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.test()) waiter.resolve();
    }
  }

  private failWaiters(error: RadioError): void {
    for (const waiter of [...this.waiters]) {
      waiter.reject(error);
    }
  }

  private setState(state: RadioConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit('stateChanged', state);
  }

  private notifyStateListeners(): void {
    for (const listener of [...this.stateListeners]) {
      try {
        listener();
      } catch (error) {
        logger.debug('RCForb capability listener failed', error);
      }
    }
  }
}
