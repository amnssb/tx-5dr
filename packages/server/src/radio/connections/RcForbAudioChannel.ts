/**
 * RcForbAudioChannel - RCForb V7 音频通道（TCP，默认 4524）
 *
 * 只负责帧的收发与切分，不解释业务：
 * - SessionID 帧：固定 64 字节，长度字段写 54，偏移 4 为字符串长度
 * - 控制帧：1..18 字节载荷，type=2 表示 PTT 授权、type=1 表示释放
 * - 音频帧：20..2047 字节载荷（Speex 编码，解码器尚未接入）
 *
 * 凭据只在这里以 SessionID 形式出现一次；本模块不写日志，也不保存原始字符串。
 *
 * 多帧包：真实服务端的一个 188B 音频包约含 5 个 Speex 帧（800 样本）。本模块
 * 只做切分，把整包 payload 交给解码层。注意（已探针验证）：`@caitun/speex`
 * 的 decode() 无法自定界多帧包——不返回消耗字节数，且 Speex NB 帧无长度头；
 * 整包传入只能正确解出第一帧。逐帧切分需要知道帧边界，等真实站点抓包确认
 * 服务端的分帧策略后再处理（可能需要 wasm 补丁或换绑定）。
 */

import { EventEmitter } from 'eventemitter3';
import { connect as createSocket, type Socket } from 'node:net';
import { createLogger } from '../../utils/logger.js';

const logger = createLogger('RcForbAudioChannel');

const CONNECT_TIMEOUT_MS = 4_000;
const SESSION_FRAME_SIZE = 64;
const MAX_BUFFER_SIZE = 256 * 1024;

export interface RcForbAudioChannelEvents {
  /** Control frame payload; type 2 = key granted, type 1 = key released. */
  control: (type: number, payload: Buffer) => void;
  /** Audio frame payload (still encoded). */
  audio: (payload: Buffer) => void;
  /** The server echoed a session id. */
  sessionEcho: (session: string) => void;
  error: (error: Error) => void;
  close: () => void;
}

/** Build the fixed 64-byte SessionID frame (`<user>,<md5>` or `guest,`). */
export function buildSessionIdFrame(session: string): Buffer {
  const text = Buffer.from(session.slice(0, 54), 'utf8');
  const frame = Buffer.alloc(SESSION_FRAME_SIZE);
  frame.writeInt32LE(54, 0);
  frame.writeInt32LE(text.length, 4);
  text.copy(frame, 8);
  return frame;
}

export class RcForbAudioChannel extends EventEmitter<RcForbAudioChannelEvents> {
  private socket: Socket | null = null;
  private buffer = Buffer.alloc(0);
  private session = '';
  private sessionResent = false;
  private connected = false;

  async connect(host: string, port: number, session: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
    this.session = session;
    this.sessionResent = false;
    this.buffer = Buffer.alloc(0);

    await new Promise<void>((resolve, reject) => {
      const socket = createSocket({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`RCForb audio connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        this.socket = socket;
        this.connected = true;
        resolve();
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      });
    });

    const socket = this.socket!;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => {
      this.connected = false;
      this.socket = null;
      this.emit('close');
    });
    socket.on('error', (error: Error) => {
      if (this.connected) this.emit('error', error);
    });

    this.sendFrame(buildSessionIdFrame(session));
  }

  isConnected(): boolean {
    return this.connected && Boolean(this.socket) && !this.socket!.destroyed;
  }

  /** Send a raw frame; best effort, used for session resends and future TX audio. */
  sendFrame(frame: Buffer): void {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return;
    this.socket.write(frame);
  }

  /**
   * Send one transmit audio packet: a 10-byte header (type=2) plus the
   * contiguous Speex frame payload, mirroring TcpClientV7.SendAudioPacket.
   * The payload must be >= 20 bytes (20..2047) to be classified as audio.
   */
  sendAudioPacket(payload: Buffer): boolean {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return false;
    if (payload.length < 20 || payload.length > 2047) return false;
    const frame = Buffer.alloc(10 + payload.length);
    frame.writeInt32LE(payload.length, 0);
    frame[4] = 2;
    payload.copy(frame, 10);
    try {
      this.socket.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    const socket = this.socket;
    this.connected = false;
    this.socket = null;
    if (!socket) return;
    socket.removeAllListeners();
    socket.destroy();
  }

  private onData(chunk: Buffer): void {
    if (this.buffer.length + chunk.length > MAX_BUFFER_SIZE) {
      logger.warn('RCForb audio buffer overflow, dropping connection');
      this.close();
      this.emit('error', new Error('RCForb audio buffer overflow'));
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.parse();
  }

  private parse(): void {
    while (this.buffer.length >= 4) {
      const length = this.buffer.readInt32LE(0);

      if (length === 0 && this.buffer[1] === 0 && this.buffer[2] === 0 && this.buffer[3] === 0) {
        this.buffer = this.buffer.subarray(4);
        continue;
      }

      if (length === 54) {
        if (this.buffer.length < SESSION_FRAME_SIZE) return;
        const textLength = this.buffer.readInt32LE(4);
        if (textLength < 0 || textLength > 54) {
          this.buffer = this.buffer.subarray(1);
          continue;
        }
        const text = this.buffer.subarray(8, 8 + textLength).toString('utf8');
        this.buffer = this.buffer.subarray(SESSION_FRAME_SIZE);
        if (text !== this.session && !this.sessionResent) {
          this.sessionResent = true;
          this.sendFrame(buildSessionIdFrame(this.session));
        }
        this.emit('sessionEcho', text);
        continue;
      }

      if (length >= 1 && length <= 18) {
        if (this.buffer.length < 10 + length) return;
        const type = this.buffer[4];
        const payload = Buffer.from(this.buffer.subarray(10, 10 + length));
        this.buffer = this.buffer.subarray(10 + length);
        this.emit('control', type, payload);
        continue;
      }

      if (length >= 20 && length <= 2047) {
        if (this.buffer.length < 10 + length) return;
        const payload = Buffer.from(this.buffer.subarray(10, 10 + length));
        this.buffer = this.buffer.subarray(10 + length);
        this.emit('audio', payload);
        continue;
      }

      // Length 19 and out-of-range headers are treated as desync.
      this.buffer = this.buffer.subarray(1);
    }
  }
}
