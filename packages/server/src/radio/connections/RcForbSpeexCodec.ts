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
 * Known limitation (verified by probe): `@caitun/speex`'s `decode()` has no
 * self-delimiting frame reader — a multi-frame packet (a real 188B packet
 * carries ~5 frames) decodes its first frame on the first call and stale bits
 * on later calls, because the wasm export does not report consumed bytes and
 * Speex NB frames carry no length header. Decoding therefore requires packets
 * that contain exactly one frame, or a binding that returns the consumed byte
 * count.
 *
 * Current behavior: decode the packet as a single frame (works for the
 * 38B-per-frame reference stream, corr 1.0000 at lag 0) and emit it as one
 * 160-sample `audioFrame`. For real multi-frame packets the audio will sound
 * degraded until a better binding or a wasm patch lands. Invalid packets are
 * logged and reported as null rather than tearing down the connection.
 */
export async function decodeSpeexFrame(payload: Buffer): Promise<Float32Array | null> {
  try {
    const decoder = await getDecoder();
    return decoder.decode(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
  } catch (error) {
    logger.debug(`Speex decode failed for a ${payload.length}B packet`, error);
    return null;
  }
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
}
