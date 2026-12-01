import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'eventemitter3';
import { RcForbAudioAdapter } from '../RcForbAudioAdapter.js';

class MockRcForbConnection extends EventEmitter {
  isAudioChannelConnected = vi.fn(() => true);
  sendTxAudio = vi.fn((samples: Float32Array) => samples.length);
}

describe('RcForbAudioAdapter', () => {
  it('forwards decoded RX frames as audioData and stops on stopReceiving', () => {
    const connection = new MockRcForbConnection();
    const adapter = new RcForbAudioAdapter(connection as never);
    const frames: Array<{ samples: Float32Array; sampleRate?: number }> = [];
    adapter.on('audioData', (samples, meta) => frames.push({ samples, sampleRate: meta?.sampleRate }));

    adapter.startReceiving();
    connection.emit('audioFrame', new Float32Array([0, 0.5]), { sampleRate: 8000, channels: 1 });

    expect(frames).toHaveLength(1);
    expect(frames[0]?.sampleRate).toBe(8000);
    expect(Array.from(frames[0]!.samples)).toEqual([0, 0.5]);
    expect(adapter.isReceivingAudio()).toBe(true);

    adapter.stopReceiving();
    connection.emit('audioFrame', new Float32Array([0.25]), { sampleRate: 8000, channels: 1 });

    expect(frames).toHaveLength(1);
    expect(adapter.isReceivingAudio()).toBe(false);
  });

  it('reports readiness from the audio channel instead of the TX gate', () => {
    const connection = new MockRcForbConnection();
    const adapter = new RcForbAudioAdapter(connection as never);

    connection.isAudioChannelConnected.mockReturnValue(false);
    expect(adapter.isReady()).toBe(false);

    connection.isAudioChannelConnected.mockReturnValue(true);
    expect(adapter.isReady()).toBe(true);
    expect(adapter.getSampleRate()).toBe(8000);
  });

  it('accumulates 10 ms chunks into one ~100 ms type=2 packet', async () => {
    const connection = new MockRcForbConnection();
    const adapter = new RcForbAudioAdapter(connection as never);
    const chunk = new Float32Array(80);

    for (let i = 0; i < 9; i += 1) await adapter.sendAudio(chunk);
    expect(connection.sendTxAudio).not.toHaveBeenCalled();

    await adapter.sendAudio(chunk);
    expect(connection.sendTxAudio).toHaveBeenCalledTimes(1);
    expect(connection.sendTxAudio.mock.calls[0]![0]).toHaveLength(800);
  });

  it('drops queued audio when the lease is not granted and keeps no stale backlog', async () => {
    const connection = new MockRcForbConnection();
    connection.sendTxAudio.mockReturnValue(0);
    const adapter = new RcForbAudioAdapter(connection as never);

    await adapter.sendAudio(new Float32Array(800));
    await adapter.sendAudio(new Float32Array(800));

    expect(connection.sendTxAudio).toHaveBeenCalledTimes(2);
    expect(connection.sendTxAudio.mock.calls[0]![0]).toHaveLength(800);
    expect(connection.sendTxAudio.mock.calls[1]![0]).toHaveLength(800);
  });
});
