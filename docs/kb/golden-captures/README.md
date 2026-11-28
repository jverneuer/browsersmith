# Golden Captures

How to create, verify, and maintain golden packet captures that serve as ground truth for wire-level fingerprint comparison.

## What Is a Golden Capture?

Ideally a golden capture is a **record of the actual bytes** that a real browser sends on the wire. In practice the references in this repo are more modest, and it matters which is which: the chrome-131 / firefox-133 / safari-17 captures were produced with curl_cffi (itself an approximation of a browser), and the chrome-140 / firefox-128 files currently in `testing/captures/` are hand-authored synthetic stubs — no capture in this repository was recorded from a real browser. A golden capture serves as the reference that browsercore's output is compared against, always outside the randomised fields (`client_random`, ephemeral keys, GREASE codepoints). Note that curl-impersonate/curl_cffi output is not byte-identical to a real browser connection even outside those fields: Chrome permutes its extension order on every handshake and randomizes GREASE codepoints per connection, while the curl tools emit a fixed canonical order and static GREASE.

## Current Capture Status

| Profile | TLS Capture | HTTP/2 Capture | Quality |
|---------|-------------|----------------|---------|
| chrome-140 | 96 bytes | Small stub | **SYNTHETIC** — not real wire data |
| firefox-128 | 96 bytes | None | **SYNTHETIC** — not real wire data |
| chrome-131 | 1753 bytes | 33 bytes | **REAL** — from curl_cffi |
| firefox-133 | 1797 bytes | 33 bytes | **REAL** — from curl_cffi |
| safari-17 | 517 bytes | 27 bytes | **REAL** — from curl_cffi |

**Critical gap:** None of the real captures exists in this repository — the table's REAL rows refer to captures from the archived `@browsercore/testing` repository (curl_cffi captures, not browser recordings), and only the three synthetic stubs are checked in under `testing/captures/` here.

## Index

| File | Purpose |
|------|---------|
| [capture-methodology.md](capture-methodology.md) | Tools, process, and verification steps |
| [reference-captures.md](reference-captures.md) | What we have, what's missing, hex dumps |

## Capture Rules

1. **Capture from a trusted source** — a real browser via Wireshark, or curl-impersonate/curl_cffi (an approximation: fixed extension order and static GREASE where Chrome randomizes both)
2. **Capture the full TLS record** — including the 5-byte record header
3. **Normalize random fields** — client_random, ephemeral keys, GREASE, nonces must be masked before comparison
4. **Store binary + metadata** — `.bin` for the bytes, `.meta.json` for capture context (browser, version, date, tool)
5. **Verify against an oracle** — tls.peet.ws or similar to confirm the capture matches the expected JA3/JA4
6. **Register in manifest** — add to `testing/src/captures/manifest.ts` for discoverability
