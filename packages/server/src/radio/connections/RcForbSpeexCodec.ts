/**
 * RcForbSpeexCodec - RCForb V7 的 Speex 编解码（窄带 8 kHz）。
 *
 * 解码器基于 `@caitun/speex`（MIT，wasm）。Emscripten 生成的 Node 构建在这个
 * 环境下不能用 fetch 读取 file:// URL，也无法直接注入 `wasmBinary`（构建里
 * `wasmBinaryFile ??= findWasmBinary()` 在注入前就被消费），因此通过
 * `instantiateWasm` 手动实例化。
 *
 * 编码端目前只用于测试往返与未来的 P2 TX 音频。
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { SpeexDecoder, SpeexEncoder } from '@caitun/speex';
import { createLogger } from '../../utils/logger.js';

const logger = createLogger('RcForbSpeexCodec');

const RC_FORB_SAMPLE_RATE = 8_000;

export const RC_FORB_AUDIO_SAMPLE_RATE = RC_FORB_SAMPLE_RATE;

/** Minimal shape of the Emscripten module factory used by @caitun/speex. */
type SpeexModuleFactory = (options?: {
  instantiateWasm?: (
    imports: Record<string, unknown>,
    onSuccess: (instance: { exports: Record<string, unknown> }) => void,
  ) => { exports?: Record<string, unknown> } | undefined;
}) => Promise<unknown>;

let cachedFactory: ((options?: Record<string, unknown>) => Promise<unknown>) | null = null;
let cachedDecoder: SpeexDecoder | null = null;

async function loadWasmBinary(): Promise<Buffer> {
  // The package's `exports` map has no "." main and hides package.json, so
  // resolve the wasm glue subpath (the one exported entry) and walk from it.
  const require = createRequire(import.meta.url);
  const gluePath = require.resolve('@caitun/speex/wasm/speex-wasm.js');
  const wasmPath = join(dirname(gluePath), 'speex-wasm.wasm');
  return readFile(wasmPath);
}

async function getFactory(): Promise<(options?: Record<string, unknown>) => Promise<unknown>> {
  if (cachedFactory) return cachedFactory;
  const binary = await loadWasmBinary();
  cachedFactory = async (options = {}) => {
    // The wasm glue ships no types; import it dynamically and treat the
    // resolved value as the Emscripten module factory.
    const module = (await import('@caitun/speex/wasm/speex-wasm.js')) as unknown as {
      default: SpeexModuleFactory;
    };
    const factory = module.default;
    return factory({
      ...options,
      instantiateWasm: (imports, onSuccess) => {
        void WebAssembly.instantiate(binary as unknown as BufferSource, imports as WebAssembly.Imports)
          .then((output) => onSuccess(output.instance as { exports: Record<string, unknown> }))
          .catch((error: unknown) => logger.error('Speex wasm instantiation failed', error));
        return {};
      },
    } as Parameters<SpeexModuleFactory>[0]);
  };
  return cachedFactory;
}

/** Lazily create the shared 8 kHz decoder; frames may arrive at any time. */
async function getDecoder(): Promise<SpeexDecoder> {
  if (cachedDecoder) return cachedDecoder;
  const factory = await getFactory();
  cachedDecoder = await SpeexDecoder.create({ sampleRate: RC_FORB_SAMPLE_RATE, moduleFactory: factory });
  logger.info(`Speex decoder ready (${RC_FORB_SAMPLE_RATE} Hz, frameSize=${cachedDecoder.frameSize})`);
  return cachedDecoder;
}

/**
 * Decode one audio packet into Float32 samples at 8 kHz.
 *
 * A real RCForb packet carries ~5 Speex frames (a 188B packet yields 800
 * samples). `@caitun/speex`'s `decode()` handles exactly one frame per call
 * and cannot self-delimit multi-frame packets (the wasm export does not report
 * consumed bytes and Speex NB frames carry no length header), so packets are
 * decoded with the vendored wasm's packet export when it is available.
 *
 * Two modes:
 * - Vendored wasm (preferred): `speex_js_decode_packet` loops over the whole
 *   packet and returns 160 × frames samples, plus a truncation flag.
 * - Fallback (`@caitun/speex` only, until the vendored wasm lands): decodes
 *   the first frame of each packet — audio is degraded but the link stays up.
 *
 * Invalid packets are logged and reported as null rather than tearing down the
 * connection.
 */
export interface PacketDecodeResult {
  samples: Float32Array;
  /** True when the packet carried more frames than the output buffer held. */
  truncated: boolean;
  /** Which decoder produced this result ('packet' = vendored wasm). */
  mode: 'packet' | 'single-frame-fallback';
}

const PACKET_MAX_SAMPLES = 800; // 5 × 160; real packets are ~5 frames.

export async function decodeSpeexPacket(payload: Buffer): Promise<PacketDecodeResult | null> {
  try {
    const packetDecoder = await getPacketDecoder();
    if (packetDecoder) {
      const dataPtr = copyIntoWasmHeap(packetDecoder, payload);
      try {
        const count = packetDecoder.speex_js_decode_packet(
          packetDecoder.decoderHandle,
          dataPtr,
          payload.length,
          packetDecoder.outPacketPtr,
          PACKET_MAX_SAMPLES,
          packetDecoder.truncatedPtr,
        );
        const truncated = packetDecoder.HEAP32[packetDecoder.truncatedPtr >> 2] !== 0;
        const samples = new Float32Array(count);
        for (let i = 0; i < count; i++) {
          samples[i] = packetDecoder.HEAP16[(packetDecoder.outPacketPtr >> 1) + i] / 32768;
        }
        return { samples, truncated, mode: 'packet' };
      } finally {
        packetDecoder._free(dataPtr);
      }
    }
  } catch (error) {
    logger.debug('Packet-level Speex decode failed', error);
  }
  // Fallback: single-frame decode until the vendored wasm lands.
  try {
    const decoder = await getDecoder();
    return { samples: decoder.decode(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)), truncated: false, mode: 'single-frame-fallback' };
  } catch (error) {
    logger.debug(`Speex decode failed for a ${payload.length}B packet`, error);
    return null;
  }
}

interface PacketModule {
  HEAP16: Int16Array;
  HEAP32: Int32Array;
  _malloc(size: number): number;
  _free(ptr: number): void;
  speex_js_decode_packet(
    state: number,
    data: number,
    len: number,
    out: number,
    maxSamples: number,
    truncated: number,
  ): number;
  decoderHandle: number;
  outPacketPtr: number;
  truncatedPtr: number;
}

let cachedPacketModule: PacketModule | null = null;
let cachedPacketModuleReady: Promise<PacketModule | null> | null = null;

/**
 * Resolve the vendored wasm module and allocate the packet-decoder state.
 * Returns null when the vendored wasm is not vendored yet — the fallback
 * single-frame path keeps the audio link alive in that case.
 */
async function getPacketDecoder(): Promise<PacketModule | null> {
  if (cachedPacketModule) return cachedPacketModule;
  cachedPacketModuleReady ??= (async () => {
    try {
      // The vendored glue exports createSpeexModule with the same layout as
      // @caitun's; it lives next to the vendored wasm once the build lands.
      const require = createRequire(import.meta.url);
      const gluePath = require.resolve('@tx5dr/rcforb-speex-wasm/speex-wasm.js');
      const binary = await readFile(join(dirname(gluePath), 'speex-wasm.wasm'));
      const module = (await import(gluePath)) as unknown as {
        default: SpeexModuleFactory;
      };
      const mod = (await module.default({
        instantiateWasm: (imports, onSuccess) => {
          void WebAssembly.instantiate(binary as unknown as BufferSource, imports as WebAssembly.Imports)
            .then((output) => onSuccess(output.instance as { exports: Record<string, unknown> }))
            .catch((error: unknown) => logger.error('Vendored Speex wasm instantiation failed', error));
          return {};
        },
      } as Parameters<SpeexModuleFactory>[0])) as unknown as Record<string, unknown> & {
        HEAP16: Int16Array;
        HEAP32: Int32Array;
        _malloc(size: number): number;
        _free(ptr: number): void;
        _speex_js_decoder_create(sampleRate: number): number;
        _speex_js_decoder_frame_size(handle: number): number;
        _speex_js_decoder_destroy(handle: number): void;
        _speex_js_decode_packet(
          state: number,
          data: number,
          len: number,
          out: number,
          maxSamples: number,
          truncated: number,
        ): number;
      };
      const decoderHandle = mod._speex_js_decoder_create(RC_FORB_SAMPLE_RATE);
      if (!decoderHandle) throw new Error('vendored Speex decoder init failed');
      const outPacketPtr = mod._malloc(PACKET_MAX_SAMPLES * 2);
      const truncatedPtr = mod._malloc(4);
      const wrapped: PacketModule = {
        HEAP16: mod.HEAP16,
        HEAP32: mod.HEAP32,
        _malloc: mod._malloc,
        _free: mod._free,
        speex_js_decode_packet: mod._speex_js_decode_packet,
        decoderHandle,
        outPacketPtr,
        truncatedPtr,
      };
      logger.info(`Vendored Speex packet decoder ready (${RC_FORB_SAMPLE_RATE} Hz)`);
      cachedPacketModule = wrapped;
      return wrapped;
    } catch (error) {
      logger.info('Vendored Speex wasm not available; using single-frame fallback');
      return null;
    }
  })();
  return cachedPacketModuleReady;
}

function copyIntoWasmHeap(module: PacketModule, payload: Buffer): number {
  const ptr = module._malloc(payload.length);
  module.HEAP16.set(new Int16Array(payload.buffer, payload.byteOffset, payload.length >> 1), ptr >> 1);
  // Odd-length payloads lose their final byte in the Int16 view; Speex packets
  // are byte streams, so copy bytes explicitly instead.
  const heapU8 = new Uint8Array(module.HEAP16.buffer);
  heapU8.set(payload, ptr);
  return ptr;
}

/** Encode one 8 kHz Float32 frame (P2 transmit audio; also used by tests). */
export async function encodeSpeexFrame(samples: Float32Array): Promise<Uint8Array | null> {
  try {
    const factory = await getFactory();
    const encoder = await SpeexEncoder.create({ sampleRate: RC_FORB_SAMPLE_RATE, moduleFactory: factory });
    const encoded = encoder.encode(samples);
    encoder.close();
    return encoded;
  } catch (error) {
    logger.debug('Speex encode failed', error);
    return null;
  }
}

/** Test-only reset. */
export function resetSpeexCodecForTests(): void {
  cachedDecoder?.close();
  cachedDecoder = null;
  cachedFactory = null;
  if (cachedPacketModule) {
    cachedPacketModule._free(cachedPacketModule.outPacketPtr);
    cachedPacketModule._free(cachedPacketModule.truncatedPtr);
  }
  cachedPacketModule = null;
  cachedPacketModuleReady = null;
}
