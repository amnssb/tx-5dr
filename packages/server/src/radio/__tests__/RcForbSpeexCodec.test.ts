import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createSpeexPacketDecoder } from '../connections/RcForbSpeexCodec.js';

/**
 * Acceptance data: 60 x 188B packets captured from a real RCForb Server
 * 0.7.7970 (VB-CABLE speech), with a reference decode produced by the server's
 * own NSpeex wrapper (`decoded_server_codec.raw`, held outside the repo).
 * Full-packet correlation against that reference is 0.9239 @ lag -39; packets
 * 19-32 diverge (known NSpeex vs libspeex implementation difference). The
 * assertions below pin packet-level behavior without needing the reference:
 * 48000 samples, zero truncation, non-silent output.
 *
 * The capture lives outside the repo, so the path comes from the
 * `RCFORB_ACCEPTANCE_FRAMES_BIN` environment variable; tests skip when it is
 * unset or the file is missing (CI always skips).
 */

const CABLE_FRAMES_BIN = process.env.RCFORB_ACCEPTANCE_FRAMES_BIN ?? '';

function readFrames(file: string): Buffer[] {
  const buf = readFileSync(file);
  const out: Buffer[] = [];
  let pos = 0;
  while (pos + 2 <= buf.length) {
    const len = buf.readUInt16LE(pos);
    pos += 2;
    out.push(buf.subarray(pos, pos + len));
    pos += len;
  }
  return out;
}

function captureAvailable(): boolean {
  if (!CABLE_FRAMES_BIN) return false;
  try {
    readFileSync(CABLE_FRAMES_BIN);
    return true;
  } catch {
    return false;
  }
}

describe('RcForbSpeexCodec (vendored wasm)', () => {
  it('creates a packet-mode session when the vendored wasm is present', async () => {
    const session = await createSpeexPacketDecoder();
    try {
      expect(session.mode).toBe('packet');
    } finally {
      session.destroy();
    }
  });

  it('decodes the 60-packet real capture to 48000 samples without truncation', async () => {
    if (!captureAvailable()) return;
    const session = await createSpeexPacketDecoder();
    try {
      const frames = readFrames(CABLE_FRAMES_BIN);
      expect(frames.length).toBe(60);
      let total = 0;
      let truncated = 0;
      let peak = 0;
      for (const frame of frames) {
        const result = session.decode(frame);
        expect(result).not.toBeNull();
        expect(result!.mode).toBe('packet');
        total += result!.samples.length;
        if (result!.truncated) truncated += 1;
        for (const v of result!.samples) peak = Math.max(peak, Math.abs(v));
      }
      expect(total).toBe(48000);
      expect(truncated).toBe(0);
      expect(peak).toBeGreaterThan(0.05);
    } finally {
      session.destroy();
    }
  });
});
