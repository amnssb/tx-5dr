export interface VoiceTxOutputSinkState {
  available: boolean;
  kind: 'rtaudio' | 'icom-wlan' | 'tci' | 'rcforb' | 'android';
  outputSampleRate: number;
  outputBufferSize: number;
}
