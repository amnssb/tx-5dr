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
import { fileURLToPath, pathToFileURL } from 'node:url';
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
 *   The first fallback is logged at warn level so silent degradation cannot
 *   hide behind the diagnostics.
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

let fallbackWarned = false;

interface PacketModule {
  HEAP16: Int16Array;
  HEAP32: Int32Array;
  _malloc(size: number): number;
  _free(ptr: number): void;
  _speex_js_decoder_create(sampleRate: number): number;
  _speex_js_decoder_destroy(handle: number): void;
  _speex_js_decode_packet(
    state: number,
    data: number,
    len: number,
    out: number,
    maxSamples: number,
    truncated: number,
  ): number;
}

/** One decoder session per audio channel; owns wasm state and heap buffers. */
export interface SpeexPacketDecoderSession {
  decode(payload: Buffer): PacketDecodeResult | null;
  destroy(): void;
  /** Which decoder this session uses ('packet' = vendored wasm). */
  mode: 'packet' | 'single-frame-fallback';
}

let cachedModule: PacketModule | null = null;
let cachedModuleReady: Promise<PacketModule | null> | null = null;

/**
 * Resolve the vendored wasm module (module-level, stateless exports).
 * Returns null when the vendored wasm is not vendored yet — the fallback
 * single-frame path keeps the audio link alive in that case.
 */
async function getPacketModule(): Promise<PacketModule | null> {
  if (cachedModule) return cachedModule;
  cachedModuleReady ??= (async () => {
    try {
      // The vendored glue lives next to the vendored wasm; build provenance is
      // in BUILD_INFO.json next to it (speex 1.2.1, emcc 3.1.61).
      const require = createRequire(import.meta.url);
      const gluePath = require.resolve('./rcforb-speex-wasm/speex-rcforb.js');
      const binary = await readFile(join(dirname(gluePath), 'speex-rcforb.wasm'));
      // ESM `import()` needs a file:// URL; a raw Windows path ("D:\...")
      // throws ERR_UNSUPPORTED_ESM_URL_SCHEME under tsx and in production.
      const module = (await import(pathToFileURL(gluePath).href)) as unknown as {
        default: SpeexModuleFactory;
      };
      const mod = (await module.default({
        instantiateWasm: (imports, onSuccess) => {
          // The glue's createWasm returns whatever this callback returns and
          // uses that as wasmExports — returning {} loses the exports. Return
          // receiveInstance's result (the exports object) instead.
          return WebAssembly.instantiate(binary as unknown as BufferSource, imports as WebAssembly.Imports)
            .then((output) => onSuccess(output.instance as { exports: Record<string, unknown> }) as unknown as PacketModule)
            .catch((error: unknown) => {
              logger.error('Vendored Speex wasm instantiation failed', error);
              return undefined;
            });
        },
      } as Parameters<SpeexModuleFactory>[0])) as unknown as PacketModule;
      // The vendored glue exposes exports with the Emscripten "_"-prefixed
      // names (Module["_speex_js_decode_packet"]) via LEGACY_EXPORT_ALIASES.
      const packetExport = (mod as unknown as Record<string, unknown>)['_speex_js_decode_packet']
        ?? (mod as unknown as Record<string, unknown>)['speex_js_decode_packet'];
      if (typeof packetExport !== 'function') throw new Error('vendored wasm lacks the packet export');
      logger.info(`Vendored Speex wasm ready (${RC_FORB_SAMPLE_RATE} Hz)`);
      cachedModule = mod;
      return mod;
    } catch (error) {
      logger.warn('Vendored Speex wasm not available; using single-frame fallback', error);
      return null;
    }
  })();
  return cachedModuleReady;
}

/**
 * Create a per-channel decoder session. The wasm decoder handle is stateful
 * (SpeexBits persistence), so each audio channel owns one session and must
 * call `destroy()` when the channel closes. Falls back to the single-frame
 * path when the vendored wasm is unavailable.
 */
export async function createSpeexPacketDecoder(): Promise<SpeexPacketDecoderSession> {
  const mod = await getPacketModule();
  if (mod) {
    const handle = mod._speex_js_decoder_create(RC_FORB_SAMPLE_RATE);
    if (!handle) throw new Error('vendored Speex decoder init failed');
    const outPtr = mod._malloc(PACKET_MAX_SAMPLES * 2);
    const truncatedPtr = mod._malloc(4);
    logger.info(`Vendored Speex packet decoder session ready (${RC_FORB_SAMPLE_RATE} Hz)`);
    return {
      mode: 'packet',
      decode(payload: Buffer): PacketDecodeResult | null {
        const dataPtr = mod._malloc(payload.length);
        try {
          new Uint8Array(mod.HEAP16.buffer).set(payload, dataPtr);
          const count = mod._speex_js_decode_packet(handle, dataPtr, payload.length, outPtr, PACKET_MAX_SAMPLES, truncatedPtr);
          const truncated = mod.HEAP32[truncatedPtr >> 2] !== 0;
          const samples = new Float32Array(count);
          for (let i = 0; i < count; i++) samples[i] = mod.HEAP16[(outPtr >> 1) + i] / 32768;
          return { samples, truncated, mode: 'packet' };
        } catch (error) {
          logger.debug(`Speex packet decode failed for a ${payload.length}B packet`, error);
          return null;
        } finally {
          mod._free(dataPtr);
        }
      },
      destroy(): void {
        mod._speex_js_decoder_destroy(handle);
        mod._free(outPtr);
        mod._free(truncatedPtr);
      },
    };
  }
  // Fallback session: one @caitun decoder per session. SpeexBits state is
  // per-channel, so a shared module-level instance would corrupt across
  // overlapping sessions; each session owns its instance and closes it on
  // destroy.
  if (!fallbackWarned) {
    fallbackWarned = true;
    logger.warn('Vendored Speex wasm unavailable; decoding only the first frame of each packet (audio degraded)');
  }
  const factory = await getFactory();
  let decoder = await SpeexDecoder.create({ sampleRate: RC_FORB_SAMPLE_RATE, moduleFactory: factory });
  return {
    mode: 'single-frame-fallback',
    decode(payload: Buffer): PacketDecodeResult | null {
      try {
        return { samples: decoder.decode(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)), truncated: false, mode: 'single-frame-fallback' };
      } catch (error) {
        logger.debug(`Speex decode failed for a ${payload.length}B packet`, error);
        return null;
      }
    },
    destroy(): void {
      decoder.close();
      decoder = null as unknown as typeof decoder;
    },
  };
}

/** Encode one 8 kHz Float32 frame (test round trip). */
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

/**
 * A TX encoder session matching RCForb's own encoder configuration
 * (NB 8 kHz, quality 8, complexity 3, no VBR — SpeexCodec.cs:48). Each
 * transmit channel owns one session; `encode` takes exactly one frame of
 * samples (160 at 8 kHz) and returns the encoded bytes.
 */
export interface SpeexTxEncoderSession {
  /** Samples per encode call (160 at 8 kHz narrowband). */
  readonly frameSize: number;
  encode(samples: Float32Array): Uint8Array | null;
  destroy(): void;
}

interface PacketModuleWithEncoder extends PacketModule {
  _speex_js_encoder_create(sampleRate: number, quality: number, complexity: number, vbr: number): number;
  _speex_js_encoder_frame_size(handle: number): number;
  _speex_js_encoder_destroy(handle: number): void;
  _speex_js_encode(handle: number, inPtr: number, samples: number, outPtr: number, outLen: number): number;
}

const TX_ENCODER_QUALITY = 8;
const TX_ENCODER_COMPLEXITY = 3;
const TX_ENCODER_MAX_FRAME_BYTES = 512;

/**
 * Create a per-channel TX encoder session on the vendored wasm, configured
 * exactly like RCForb's own encoder. Returns null when the vendored wasm is
 * unavailable (the P2 transmit path requires it).
 */
export async function createSpeexTxEncoder(): Promise<SpeexTxEncoderSession | null> {
  const mod = (await getPacketModule()) as PacketModuleWithEncoder | null;
  if (!mod || typeof mod._speex_js_encoder_create !== 'function') return null;
  const handle = mod._speex_js_encoder_create(RC_FORB_SAMPLE_RATE, TX_ENCODER_QUALITY, TX_ENCODER_COMPLEXITY, 0);
  if (!handle) throw new Error('vendored Speex encoder init failed');
  const frameSize = mod._speex_js_encoder_frame_size(handle);
  if (frameSize <= 0) {
    mod._speex_js_encoder_destroy(handle);
    throw new Error('vendored Speex encoder frame size invalid');
  }
  const inPtr = mod._malloc(frameSize * 2);
  const outPtr = mod._malloc(TX_ENCODER_MAX_FRAME_BYTES);
  logger.info(`Vendored Speex TX encoder ready (${RC_FORB_SAMPLE_RATE} Hz, frameSize=${frameSize}, quality=${TX_ENCODER_QUALITY})`);
  return {
    frameSize,
    encode(samples: Float32Array): Uint8Array | null {
      if (samples.length !== frameSize) return null;
      const pcm = new Int16Array(frameSize);
      for (let i = 0; i < frameSize; i++) {
        const clamped = Math.max(-1, Math.min(1, samples[i]));
        pcm[i] = Math.round(clamped * 32767);
      }
      mod.HEAP16.set(pcm, inPtr >> 1);
      const length = mod._speex_js_encode(handle, inPtr, frameSize, outPtr, TX_ENCODER_MAX_FRAME_BYTES);
      if (length <= 0) return null;
      return new Uint8Array(mod.HEAP16.buffer, outPtr, length).slice();
    },
    destroy(): void {
      mod._speex_js_encoder_destroy(handle);
      mod._free(inPtr);
      mod._free(outPtr);
    },
  };
}

/** Test-only reset. */
export function resetSpeexCodecForTests(): void {
  cachedDecoder?.close();
  cachedDecoder = null;
  cachedFactory = null;
  cachedModule = null;
  cachedModuleReady = null;
}
