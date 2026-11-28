# captures/ — in-repo golden packet storage

Storage for golden packet captures used by `@browsercore/testing` for serialization
and packet-capture comparison (docs/TEST-SUITE.md, Categories 2, 3, 6, 14).

**Provenance of the files currently checked in:** all three `.bin` files here
(chrome-140 and firefox-128 TLS ClientHello, chrome-140 HTTP/2 SETTINGS) are
hand-authored synthetic fixtures — 96-byte ClientHello stubs with sequential
filler `client_random`, 2 cipher suites, 4 extensions, no GREASE, no
`key_share`, and a 21-byte SETTINGS stub (9-byte frame header + 12-byte payload) whose
ids/values do not match real Chrome 140. They were not recorded from a browser and are not curl-impersonate
output; they exist as structural fixtures for the local golden-fingerprint
test. The real captures (chrome-131, firefox-133, safari-17 — curl_cffi
captures) belonged to the archived `@browsercore/testing` repository and are
not present here. See docs/kb/golden-captures/reference-captures.md.

## Layout

```
captures/
  <profile>/                  # e.g. chrome-140, firefox-128
    <protocol>/               # tls | http2 | http1
      <record>.bin            # the wire bytes of a capture (synthetic for the current files)
      <record>.meta.json      # typed metadata (CaptureMeta)
```

- `<profile>` is a branded `ProfileId` (see `@browsercore/profiles`).
- `<protocol>` is one of `tls`, `http2`, `http1`.
- `<record>` names the message: `client_hello`, `settings`, `headers`,
  `server_hello`, …

The typed manifest does NOT live in this repo — it ships in the published
`@browsercore/testing` package (`dist/captures/manifest.js`, whose
`capturesDir` points at the package's own `captures/` directory, not this
one). These in-repo files are consumed directly by
`tests/golden-fingerprint.test.ts`.

## How to regenerate

The checked-in files are synthetic stubs, so the commands below did NOT
produce them — they document how a real capture of the same shape would be
produced, with [curl-impersonate](https://github.com/lwthiker/curl-impersonate),
which mirrors a browser's TLS + HTTP fingerprints (it is an approximation:
fixed extension order and GREASE codepoints where Chrome randomizes both):

```bash
# TLS ClientHello for Chrome 140 against example.com
curl-impersonate --chrome-140 -o captures/chrome-140/tls/client_hello.bin \
  --trace-ascii /dev/null https://example.com

# First HTTP/2 SETTINGS frame (capture the TLS-decrypted frames)
curl-impersonate --chrome-140 ...
```

After regenerating a `.bin`, update its sibling `.meta.json` (especially
`randomizedFields` and `createdAt`), then re-run the golden-comparison tests.

## Randomized fields

Some fields are intentionally randomized by protocol specs and CANNOT be
byte-matched. Each `.meta.json` lists them under `randomizedFields`:

| reason          | what it covers                                           |
| --------------- | -------------------------------------------------------- |
| `random`        | TLS `client_random` (32 bytes)                           |
| `ephemeral_key` | ECDHE key-share public key                               |
| `grease`        | RFC 8701 GREASE values (when randomized)                 |
| `nonce`         | Protocol nonces                                          |

The comparison helper `compareBytesWithIgnore` (in `src/utils.ts`) accepts
these ranges and masks them before comparing — this is the core mechanism
behind Category 14 (packet capture comparison). Fields NOT in this list MUST
match byte-for-byte, or the comparison fails the build. Note that a real
ClientHello capture's `ephemeral_key` range applies to the `key_share`
extension; the current 96-byte stubs contain no key share at all, so only
their `client_random` entry describes a field that is actually present.
