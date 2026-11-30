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

P0 implements **V7 control only**. V10 and V7 audio/PTT are follow-up phases.
The `protocol` config field accepts `auto` / `v7` / `v10`; `auto` reserves the
probe-and-fallback shape but currently connects V7.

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
- Transmit is fail-closed in P0: `setPTT` rejects with `PTT_ACTIVATION_FAILED`.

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
observed V7 state, login, echo and S-meter lines. Wire-format changes must keep
that fixture and the protocol notes in the reverse-engineering workspace in
sync.
