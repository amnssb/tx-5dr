/**
 * RcForbAudioAdapter - RCForb V7 音频适配器（Host 侧音频管线桥接）
 *
 * 与 IcomWlanAudioAdapter / TciAudioAdapter 保持同一个应用侧契约：
 * - RX：订阅连接的 `audioFrame`（已是 8 kHz 规范化 Float32），转发为 `audioData`，
 *   由 AudioStreamManager 统一写入 RX 环形缓冲区、频谱与解码链路。
 * - TX：AudioStreamManager 先把发射音频重采样到 `getSampleRate()`（8 kHz），
 *   本适配器把任意长度的块累积成 5 帧（800 样本，约 100 ms）的包，再交给
 *   RcForbConnection.sendTxAudio() 编码成 type=2 音频包。
 *
 * 为什么按 800 样本分包：真实服务端的一个 188B 音频包约含 5 个 Speex 帧，
 * RcForbConnection.sendTxAudio() 一次调用只发一个包，且协议要求载荷 20..2047 字节。
 * 语音链路会以 80 样本（10 ms）为单位写音频，若逐次发送会全部被丢弃，
 * 因此这里必须做累积与定长切分。
 */

import { EventEmitter } from 'eventemitter3';
import type { RcForbConnection } from '../radio/connections/RcForbConnection.js';
import type { AudioFrameMeta } from '../radio/connections/IRadioConnection.js';
import { RC_FORB_AUDIO_SAMPLE_RATE } from '../radio/connections/RcForbSpeexCodec.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('RcForbAudioAdapter');

/** One Speex narrowband frame: 160 samples at 8 kHz. */
const TX_FRAME_SAMPLES = 160;
/** One type=2 packet per 5 frames (~100 ms), matching real 188B captures. */
const TX_FRAMES_PER_PACKET = 5;
const TX_PACKET_SAMPLES = TX_FRAME_SAMPLES * TX_FRAMES_PER_PACKET;

export interface RcForbAudioAdapterEvents {
  audioData: (samples: Float32Array, meta?: AudioFrameMeta) => void;
  error: (error: Error) => void;
}

export class RcForbAudioAdapter extends EventEmitter<RcForbAudioAdapterEvents> {
  private readonly handleAudioFrameBound = (samples: Float32Array, meta?: AudioFrameMeta) =>
    this.handleAudioFrame(samples, meta);
  private isReceiving = false;
  private pending = new Float32Array(0);
  private dropWarned = false;

  constructor(private readonly connection: RcForbConnection) {
    super();
    logger.info(`Initialized with RCForb audio sample rate ${this.getSampleRate()}Hz`);
  }

  startReceiving(): void {
    if (this.isReceiving) {
      logger.warn('Already receiving RCForb audio');
      return;
    }
    this.connection.on('audioFrame', this.handleAudioFrameBound);
    this.isReceiving = true;
    logger.info('RCForb audio reception started');
  }

  stopReceiving(): void {
    if (!this.isReceiving) {
      return;
    }
    this.connection.off('audioFrame', this.handleAudioFrameBound);
    this.isReceiving = false;
    this.pending = new Float32Array(0);
    logger.info('RCForb audio reception stopped');
  }

  isReceivingAudio(): boolean {
    return this.isReceiving;
  }

  /**
   * TX readiness reported to RcForbConnection.setTxAudioAdapter(). The encoder
   * existence is checked separately by RcForbConnection.isTxAudioReady(), so
   * this only reports the audio channel that carries the PTT lease.
   */
  isReady(): boolean {
    return this.connection.isAudioChannelConnected();
  }

  getSampleRate(): number {
    return RC_FORB_AUDIO_SAMPLE_RATE;
  }

  /**
   * Queue transmit audio. Callers must deliver samples at `getSampleRate()`
   * (8 kHz); AudioStreamManager resamples before calling. Audio is only sent
   * under a granted lease — sendTxAudio() returns 0 otherwise.
   */
  async sendAudio(samples: Float32Array): Promise<void> {
    if (samples.length === 0) return;
    this.appendPending(samples);
    while (this.pending.length >= TX_PACKET_SAMPLES) {
      const packet = this.pending.slice(0, TX_PACKET_SAMPLES);
      this.pending = this.pending.slice(TX_PACKET_SAMPLES);
      const sent = this.connection.sendTxAudio(packet);
      if (sent === 0) {
        this.pending = new Float32Array(0);
        if (!this.dropWarned) {
          this.dropWarned = true;
          logger.warn('RCForb transmit audio dropped: lease not granted or audio channel unavailable');
        }
        return;
      }
      this.dropWarned = false;
    }
  }

  private handleAudioFrame(samples: Float32Array, meta?: AudioFrameMeta): void {
    try {
      this.emit('audioData', samples, meta);
    } catch (error) {
      logger.error('Failed to process RCForb audio frame', error);
      this.emit('error', error instanceof Error ? error : new Error(String(error)));
    }
  }

  private appendPending(samples: Float32Array): void {
    if (this.pending.length === 0) {
      this.pending = samples.slice();
      return;
    }
    const merged = new Float32Array(this.pending.length + samples.length);
    merged.set(this.pending, 0);
    merged.set(samples, this.pending.length);
    this.pending = merged;
  }
}
