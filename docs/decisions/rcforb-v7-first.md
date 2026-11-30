# RCForb: V7 first, V10 as the quality path

Status: accepted (2026-11-29)

## Context

RCForb (RemoteHams) servers expose two protocol generations. V7 is a TCP line
protocol with a separate TCP audio channel; V10 is UDP with Opus. The only real
server available for end-to-end validation speaks V7 only, and field servers of
that generation remain in use. V10 has been validated against a mock so far.

## Decision

1. V7 is the first implementation target: connectivity and control.
2. V10 remains a compatibility path and the better-audio path; it is not
   dropped.
3. Direct connections choose the protocol by probing V10 briefly and falling
   back to V7; users do not pick a protocol manually.
4. Transmit uses one lease abstraction across protocols. V7 grant/release are
   audio-channel control frames (type 2 / type 1); the TX state echo and
   `transition` lines are hints only. Without an audio channel there is no
   lease, so transmit fails closed.
5. Transmit permission is not derivable from the capability key set. It is
   proven at transmit time and reported separately from credential failures.
6. V7 transmit audio (Speex 8 kHz) is experimental until validated in a loopback
   test on real hardware.

## Consequences

- The first phase is testable against a real server, including PTT and RX audio.
- Two protocols must be maintained and tested; the V10 path keeps its own
  fixtures.
- V7 carries credentials in the clear and has no transport encryption; profiles
  store a password equivalent and the UI/docs must say so.
- Speex audio quality is sufficient for control and receive; digital-mode
  transmit quality is unproven.
- V7 receive audio decoding uses the vendored Speex wasm (libspeex 1.2.1 +
  packet export, see `rcforb-speex-wasm/BUILD_INFO.json`). A 60-packet real
  capture decodes to 48000 samples with zero truncation; correlation against
  the server's own NSpeex decoder is 0.9239 (packets 19-32 diverge — a known
  NSpeex vs libspeex implementation difference).
- V7 transmit audio (P2) encodes with the same wasm in RCForb's own encoder
  configuration (quality 8, no VBR) and ships as type=2 audio packets under
  the granted lease. It stays experimental until a real-radio loopback
  confirms the remote station decodes our audio.

## Scope of the first phase (P0)

Contracts (`connectionType`, `RcForbConfig`), the V7 line protocol, state cache,
login, frequency/mode reads and writes, capability bindings, S-meter, error
mapping, i18n, docs and fixture-driven tests. No PTT, no audio, no spectrum, no
V10.
