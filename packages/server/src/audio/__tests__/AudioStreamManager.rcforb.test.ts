import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'eventemitter3';

const { mockConfigManager, mockResampleAudioProfessional, MockRtAudio } = vi.hoisted(() => {
  class HoistedMockRtAudio {
    constructor(_api: number) {}
    getDevices() { return []; }
    getDefaultInputDevice() { return 0; }
    getDefaultOutputDevice() { return 0; }
    openStream() {}
    start() {}
    stop() {}
    closeStream() {}
  }

  return {
    mockConfigManager: {
      getAudioConfig: vi.fn(),
      getOpenWebRXStations: vi.fn((): Array<{ id: string; name: string; url: string }> => []),
      getRadioConfig: vi.fn(() => ({ type: 'rcforb' })),
    },
    mockResampleAudioProfessional: vi.fn(),
    MockRtAudio: HoistedMockRtAudio,
  };
});

vi.mock('audify', () => ({
  default: {
    RtAudio: MockRtAudio,
  },
}));

vi.mock('../../config/config-manager.js', () => ({
  ConfigManager: {
    getInstance: () => mockConfigManager,
  },
}));

vi.mock('../../utils/audioUtils.js', () => ({
  clearResamplerCache: vi.fn(),
  resampleAudioProfessional: mockResampleAudioProfessional,
}));

import { AudioStreamManager } from '../AudioStreamManager.js';

function createAdapter(overrides: Record<string, unknown> = {}) {
  return Object.assign(new EventEmitter(), {
    sendAudio: vi.fn().mockResolvedValue(undefined),
    getSampleRate: vi.fn().mockReturnValue(8000),
    startReceiving: vi.fn(),
    stopReceiving: vi.fn(),
    ...overrides,
  });
}

describe('AudioStreamManager RCForb audio routing', () => {
  beforeEach(() => {
    mockResampleAudioProfessional.mockImplementation(async (samples: Float32Array) => samples);
    mockConfigManager.getAudioConfig.mockReturnValue({
      inputDeviceName: 'RCForb',
      outputDeviceName: 'RCForb',
      sampleRate: 48000,
      bufferSize: 1024,
    });
    mockConfigManager.getOpenWebRXStations.mockReturnValue([]);
    mockConfigManager.getRadioConfig.mockReturnValue({ type: 'rcforb' });
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('routes RCForb RX frames into the ring buffer at 8 kHz', async () => {
    const adapter = createAdapter();
    const manager = new AudioStreamManager();
    manager.setRcForbAudioAdapter(adapter as never);
    const nativeFrames: Array<{ samples: Float32Array; sampleRate: number; sourceKind: string }> = [];
    manager.on('nativeAudioInputData', frame => nativeFrames.push(frame));

    await manager.startStream();
    adapter.emit('audioData', new Float32Array([0.1, 0.2, 0.3, 0.4]), { sampleRate: 8000, channels: 1 });
    // 8 kHz -> 12 kHz goes through the async resampler, so let ingest settle.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(adapter.startReceiving).toHaveBeenCalledOnce();
    expect(nativeFrames).toHaveLength(1);
    expect(nativeFrames[0]?.sampleRate).toBe(8000);
    expect(nativeFrames[0]?.sourceKind).toBe('rcforb');
    expect(manager.getAudioProvider().getAvailableMs()).toBeGreaterThan(0);

    await manager.stopStream();
    expect(adapter.stopReceiving).toHaveBeenCalled();
  });

  it('opens the RCForb virtual output without a sound-card stream', async () => {
    const adapter = createAdapter();
    const manager = new AudioStreamManager();
    manager.setRcForbAudioAdapter(adapter as never);

    await manager.startOutput();
    expect(manager.getStatus().outputDeviceId).toBe('rcforb-output');

    await manager.stopOutput();
  });

  it('resamples TX playback to 8 kHz and sends 800-sample packets', async () => {
    mockResampleAudioProfessional.mockImplementation(
      async (samples: Float32Array, from: number, to: number) => new Float32Array(Math.round(samples.length * to / from)),
    );
    const adapter = createAdapter();
    const manager = new AudioStreamManager();
    manager.setRcForbAudioAdapter(adapter as never);
    (manager as unknown as { usingRcForbOutput: boolean; isOutputting: boolean }).usingRcForbOutput = true;
    (manager as unknown as { usingRcForbOutput: boolean; isOutputting: boolean }).isOutputting = true;

    const audio = new Float32Array(1200);
    await manager.playAudio(audio, 12000, { playbackKind: 'digital' });

    expect(mockResampleAudioProfessional).toHaveBeenCalledWith(audio, 12000, 8000, 1);
    expect(adapter.sendAudio).toHaveBeenCalled();
    expect(adapter.sendAudio.mock.calls[0]![0]).toHaveLength(800);
  });
});
