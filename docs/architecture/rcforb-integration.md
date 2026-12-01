# RCForb integration (remote station backend)

TX-5DR can operate a remote station served by RCForb (RemoteHams) by acting as an
RCForb client. `RcForbConnection` adapts the remote protocol to
`IRadioConnection`; the Host owns sessions, capabilities and failure handling as
it does for any other backend.

## Transports

| Purpose | Transport | Default port |
|---|---|---|
| V7 control (line text) | TCP | 4525 |
| V7 audio (length-prefixed frames) | TCP | 4524 |
| V10 control + Opus audio | UDP | 4525 |

P0 implements the V7 control channel. P1 adds the V7 audio channel (session id,
control frames, frame statistics) and the transmit lease. V10 and V7 transmit
audio remain follow-up phases. The `protocol` config field accepts `auto` / `v7`
/ `v10`. P3 adds the probe-and-fallback skeleton: `auto` probes UDP on
`host:port` for up to 750 ms (three `0xFD` USERIN datagrams, any reply counts),
then falls back to V7 when the port stays silent; a detected V10 endpoint is
reported as `radio:error.rcforbProtocolUnknown` because the V10 transport is not
implemented yet, and an explicit `v10` is rejected without probing. `v7` never
probes and pays no added latency.

## Connection and state ownership

`PhysicalRadioManager` owns the session, bootstrap and background activation.
`RcForbConnection` owns the TCP socket, the line buffer and the remote state
cache; it never writes to the radio directly beyond the documented `post::`
commands. A late line from a replaced session cannot update a new connection
because the connection instance is per session.

State lines arrive as `post::<kind>::<name>::<value>` (also `radio::` /
`server::`). Declarations (`post::buttons::…`, `post::dropdowns::…`,
`post::sliders::…`) precede values; `post::list::<name>::…` supplies options and
`post::range::<name>::<min>,<max>,<step>` supplies numeric bounds. The
connection keeps them verbatim — driver-defined labels are never interpreted as
Hz.

## Writes and confirmation

There is no per-write ACK. `setFrequency`, `setMode`, `setModeBandwidth` and
capability writes wait for the state echo and fail with `OPERATION_TIMEOUT` when
it does not arrive. `applyOperatingState` writes sequentially and reports
`frequencyApplied` / `modeApplied` from the observed echo, never from the send
alone.

`RadioModeBandwidth` stays semantic (`narrow` / `wide` / `normal` / number). V7
filters are driver labels such as `1k` / `2.4k`, so they are selected through the
`mode_bandwidth` capability, whose options come from the server's `Filter` list.
`setModeBandwidth` ignores values that are not declared labels instead of
inventing a mapping.

## Failure handling

- Connect timeout, ready timeout, authentication failure and idle timeout map to
  `RadioErrorCode` values with `radio:error.rcforb*` i18n keys.
- An authentication rejection keeps the session as guest; it does not tear down
  the connection.
- 15 seconds without any line is treated as a lost connection.

## Transmit lease

V7 has no explicit key-up acknowledgement on the control channel. The lease is
carried by the audio channel's control frames: `type=2` grants transmit and
`type=1` releases it. The `TX` state echo and `transition` lines are hints only
and never start a transmission.

- `setPTT(true)` sends `TX::1`, then waits up to 2.5 s for the grant frame. A
  timeout sends `TX::0` and fails with `PTT_ACTIVATION_FAILED`.
- `setPTT(false)` sends `TX::0` and waits up to 1 s for the release frame; the
  release is best effort and never throws.
- A release frame that arrives while transmitting, without a local release
  request, is a remote revocation: the lease ends and `TX_INTERRUPTED` is
  emitted.
- Without a connected audio channel there is no lease source, so transmit fails
  closed with `radio:error.rcforbMissingAudioDevice`.
- Transmit also requires a ready TX audio output. `setTxAudioAdapter()` is called
  by the engine's `rcforbAudioAdapter` resource once the connection is healthy;
  when the adapter is missing (profile not rcforb, adapter failed to start, or
  the connection is gone) `setPTT(true)` fails closed for the same reason, so a
  key-up can never produce a bare carrier.
  `getConnectionInfo().diagnostics.audio.txAudioReady` exposes the state.
- Transmit-level failures (`PTT_ACTIVATION_FAILED`, `TX_NOT_PERMITTED`,
  `TX_INTERRUPTED`) are kept off the connection-health path in
  `PhysicalRadioManager`, so a refused key-up does not trigger a reconnect.
- `isCriticalOperationActive()` is true while a request or grant is active.

The audio channel also carries the session id (64-byte frame, `guest,` or
`<user>,<md5>`). It is sent once on connect, resent once if the server echoes a
different value, and never logged.

RX audio frames are decoded with the vendored Speex wasm
(`rcforb-speex-wasm/`, libspeex 1.2.1 built with emcc 3.1.61; provenance in
`BUILD_INFO.json`) into canonical 8 kHz mono Float32 samples and emitted as
`audioFrame`. Each 188B packet carries ~5 NB frames and yields 800 samples
through `speex_js_decode_packet`; a truncation flag and the active decode mode
are exposed in diagnostics (`truncatedPackets`, `decodeMode`). Invalid packets
are logged and dropped, not connection failures.

Acceptance: a 60-packet real capture decodes to 48000 samples with zero
truncation; correlation against the server's own NSpeex wrapper
(`decoded_server_codec.raw`, the only acceptance reference) is 0.9239 @ lag
-39. Packets 19-32 of that capture diverge from the NSpeex reference (a known
libspeex vs NSpeex implementation difference, not an encoding difference);
synced packets correlate 0.93-0.97. The earlier `decoded_nspeex.raw` reference
is obsolete.

## Host audio wiring (RX and TX)

`RcForbAudioAdapter` (`packages/server/src/audio/RcForbAudioAdapter.ts`) is the
Host-side bridge, modelled on `IcomWlanAudioAdapter` / `TciAudioAdapter`:

- RX: it subscribes to the connection's `audioFrame` and re-emits `audioData`.
  `AudioStreamManager` ingests those frames with source kind `rcforb` and
  resamples 8 kHz to the internal processing rate (12 kHz) into the RX ring
  buffer, spectrum and decode chain — the same path every virtual radio audio
  source uses.
- The adapter is created by the `rcforbAudioAdapter` engine resource
  (`EngineLifecycle`) when the active profile's radio type is `rcforb` and the
  connection is healthy. The resource registers it with
  `AudioStreamManager.setRcForbAudioAdapter()` and with
  `RcForbConnection.setTxAudioAdapter()`, which is what opens the PTT gate; the
  resource's stop path clears both.
- The profile uses the virtual audio devices named `RCForb` (ids
  `rcforb-input` / `rcforb-output`, 8 kHz mono), exposed by
  `AudioDeviceManager` exactly like `ICOM WLAN` and `TCI Audio`. Profiles
  without explicit device names default to the virtual device on creation and
  activation; an explicit user choice is never overwritten.
- TX: the audio pipeline resamples playback once to 8 kHz and chunks it at 800
  samples (5 Speex frames, ~100 ms, one type=2 packet). The adapter accumulates
  short writes (voice writes 10 ms chunks) and emits only whole 800-sample
  packets, because `sendTxAudio()` sends exactly one packet per call and the
  protocol requires payloads of 20..2047 bytes.

## Transmit audio (experimental)

Transmit reuses the same wasm: `createSpeexTxEncoder()` builds a per-channel
encoder matching RCForb's own configuration (NB 8 kHz, quality 8, complexity
3, no VBR — `SpeexCodec.cs:48`). `sendTxAudio(samples)` encodes contiguous
160-sample frames and flushes them as one type=2 audio packet
(`TcpClientV7.SendAudioPacket` framing), in 40 ms (2-frame) or 100 ms
(5-frame) host-driven cadence.

Preconditions are enforced by the existing gates: a granted transmit lease
(P1) and a ready TX audio adapter registered by the Host (P1.7). `sendTxAudio`
without both returns 0; `txPacketsSent` in diagnostics counts sent packets.

The encoder round trip (vendored encode → vendored decode) is covered by
tests. Real-radio loopback (remote decode → RF → our RX) has not been
performed yet: transmit stays experimental until a live test confirms the
remote station decodes our audio.

## Permissions

Remote roles (`(A)`, `(X)`, `(C)`) are session diagnostics, not capabilities.
Guest and logged-in sessions expose the same capability keys on RCForb servers,
so transmit permission cannot be inferred from the key set. It must be proven at
transmit time in P1 (audio-channel control frames) and reported as
`TX_NOT_PERMITTED` / `TX_INTERRUPTED`.

## Security

RCForb authenticates with `MD5(password)` and has no transport encryption; V7
also carries the session ID on the audio channel. The credential is a long-term
password equivalent. It is stored in the profile like other remote credentials,
is redacted from `getConnectionInfo()`, and must never appear in logs, snapshots
or error context.

## Capabilities

`getCapabilityBindings()` exposes a conservative, declared-key set: mode,
filter, split, AF gain, RF power, mic gain and the NB/NR/ATT/Pre/Proc/Notch
switches. Mode and filter also remain first-class methods
(`getSupportedModes`, `getModeBandwidth`, `setModeBandwidth`); the capability
entries are display-only for the mode.

## Testing

Unit tests drive the real `RcForbConnection` against an in-process TCP fixture
server (`FakeV7Server` in `__tests__/RcForbConnection.test.ts`) that replays the
observed V7 state, login, echo and S-meter lines. The same fixture can bind a
fake UDP V10 endpoint on the same port (`startV10()`) that answers `0xFD` with
`0x00`, which covers the probe-detects-V10 path. Wire-format changes must keep
that fixture and the protocol notes in the reverse-engineering workspace in
sync.
