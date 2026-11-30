# browsercore testing assets

Golden packet captures and reference data absorbed from the standalone
`@browsercore/testing` repository. Provenance matters here: **every
`.bin` currently checked in under `captures/` is a hand-authored synthetic
fixture, not a recording.** Hex-dump them and it is obvious: each
`client_hello.bin` is 96 bytes with a sequential filler `client_random`
(`00 01 02 …`, `80 81 82 …`), 2 cipher suites, 4 extensions, no GREASE, no
`key_share`, no `supported_versions`, and SNI `a`; the chrome-140
`settings.bin` is a 21-byte frame (9-byte frame header + 12-byte payload)
carrying SETTINGS ids `[3, 4]` with values `100` and `65536`, whereas the real
Chrome 140 frame sends ids `[1, 2, 4, 6]` (`65536;0;6291456;262144`). None of
these files was recorded from a real browser, and none is `curl-impersonate`
output. `curl-impersonate` (and `curl_cffi`) captures are the *methodology* the
real captures in the separate `@browsercore/testing` repository (chrome-131, firefox-133, safari-17)
were produced with. The local `tests/golden-fingerprint.test.ts` uses the stubs
as structural fixtures and cross-checks the profile definitions against the
fingerprint properties a detector keys on (suite names, key-share groups,
SETTINGS values). The fingerprint-parity pins for the actually emitted wire
bytes (JA4 hash equality against goldens recorded from real Chrome, plus the
tls.peet.ws live-oracle gate) live in the `@browsercore/crawlee` integration's
verification gate. See [docs/crawlee.md](../docs/crawlee.md), not in byte
comparisons against these stubs.

## What's here

```
testing/
  captures/
    README.md                      ← this file
    chrome-140/
      tls/client_hello.{bin,json}  ← Chrome 140 TLS 1.3 ClientHello
      http2/settings.{bin,json}    ← Chrome 140 first HTTP/2 SETTINGS frame
    firefox-128/
      tls/client_hello.{bin,json}  ← Firefox 128 TLS 1.3 ClientHello
```

Each capture is a raw `.bin` (the exact wire bytes) plus a `.meta.json`
sidecar describing it and listing the byte ranges that are intentionally
randomized per the protocol spec (client_random, ephemeral keys). Those ranges
must be masked before any golden comparison: two legitimate ClientHellos from
the same browser never match byte-for-byte because of those fields.

## How it's consumed

There are two distinct capture sets, and which feeds what matters:

- **This repo's `testing/captures/`**: the synthetic stubs described above.
  Consumed directly by `tests/golden-fingerprint.test.ts` as structural
  fixtures (record framing, meta sidecars) and for profile cross-checks.
- **The published `@browsercore/testing` package's own `captures/` directory**
  (`node_modules/@browsercore/testing/captures/`; its `dist/golden/golden.js`
  resolves `capturesDir` to the package, not to this repo). It ships the real
  curl_cffi captures (chrome-131 TLS 1753 B + SETTINGS 33 B, firefox-133
  1797 B + 33 B, safari-17 517 B + 27 B) plus a real 33-byte chrome-140
  SETTINGS frame (ids `1:65536;2:0;4:6291456;6:262144`, no randomized fields,
  so byte comparison is exact) and the same 96-byte client_hello stubs. Its
  `loadGolden` / `compareAgainstGolden` / `computeJa3` / `computeJa4` read
  that directory; `tests/fingerprint-computation.test.ts` imports the package
  to compute JA3/JA4 over our built ClientHello and pin them against the
  Chrome 146 gold (see that test's header).

## Origin / repository note

These assets were moved here from `github.com/jverneuer/browsercore-testing`.
That standalone repo is a separate, active repository; its useful contents
(captures, golden loader, fingerprint math) now live as the
`@browsercore/testing` npm package (runtime) and this directory (data). Do not
split them again.
