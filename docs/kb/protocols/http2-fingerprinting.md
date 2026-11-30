# HTTP/2 Akamai Fingerprint

The HTTP/2 Akamai fingerprint combines four components of the initial HTTP/2 exchange into a string that uniquely identifies the client implementation. It is used by Akamai Bot Manager and is increasingly adopted by other WAFs.

**Detection risk: Critical.** A wrong SETTINGS order or missing WINDOW_UPDATE is detectable by Akamai's inspection.

---

## Akamai Fingerprint Format

```
Akamai = {SETTINGS}|{WINDOW_UPDATE}|{PRIORITY}|{PSEUDO_HEADER_ORDER}
```

### Component Breakdown

| Component | Format | Source |
|---|---|---|
| `SETTINGS` | `id:value;id:value;...` | HTTP/2 SETTINGS frame payload |
| `WINDOW_UPDATE` | Integer | WINDOW_UPDATE frame increment value |
| `PRIORITY` | `0` or `1` | Whether PRIORITY frame is sent (0 = no, 1 = yes) |
| `PSEUDO_HEADER_ORDER` | Comma-joined letters | `m`=:method, `a`=:authority, `s`=:scheme, `p`=:path |

---

## SETTINGS Frame Format

An HTTP/2 SETTINGS frame (type `0x04`) contains 0 or more 6-byte settings:

```
SETTINGS frame:
┌─────────────────────────────────────────────────────────┐
│ Length (3 bytes)    │ Number of settings × 6           │
│ Type (1 byte)       │ 0x04                              │
│ Flags (1 byte)      │ 0x00 (or 0x01 = ACK)             │
│ Stream ID (4 bytes) │ 0x00000000 (connection-level)     │
├─────────────────────────────────────────────────────────┤
│ Setting ID (2 bytes) │ One of:                          │
│                      │   0x0001 = HEADER_TABLE_SIZE      │
│                      │   0x0002 = ENABLE_PUSH            │
│                      │   0x0003 = MAX_CONCURRENT_STREAMS │
│                      │   0x0004 = INITIAL_WINDOW_SIZE    │
│                      │   0x0005 = MAX_FRAME_SIZE         │
│                      │   0x0006 = MAX_HEADER_LIST_SIZE   │
│ Value (4 bytes)      │ 32-bit unsigned integer           │
├─────────────────────────────────────────────────────────┤
│ Setting ID (2 bytes) │ ...                               │
│ Value (4 bytes)      │ ...                               │
└─────────────────────────────────────────────────────────┘
```

---

## Per-Browser SETTINGS Reference

### Chrome 131 / 133 / 140

**Order:** `1,2,4,6` (HEADER_TABLE_SIZE, ENABLE_PUSH, INITIAL_WINDOW_SIZE, MAX_HEADER_LIST_SIZE).

| Setting ID | Name | Value | Meaning |
|---|---|---|---|
| 1 | HEADER_TABLE_SIZE | 65536 (0x10000) | HPACK header table size |
| 2 | ENABLE_PUSH | 0 | Server push disabled |
| 4 | INITIAL_WINDOW_SIZE | 6291456 (0x600000) | 6 MB initial flow control window |
| 6 | MAX_HEADER_LIST_SIZE | 262144 (0x40000) | 256 KB max header list |

**Golden hex dump (chrome-131 SETTINGS.bin):**
```
00000000: 0000 1804 0000 0000 0000 0100 0100 0000  ................
00000010: 0200 0000 0000 0400 6000 0000 0600 0400  ........`.......
00000020: 00                                       .
```

**Parse:**
- `00 00 18` = length 24 bytes (4 settings × 6 bytes)
- `04` = frame type SETTINGS
- `00` = flags (no ACK)
- `00 00 00 00` = stream 0
- `00 01 00 01 00 00` = HEADER_TABLE_SIZE (1) = 0x00010000 = 65536
- `00 02 00 00 00 00` = ENABLE_PUSH (2) = 0
- `00 04 00 60 00 00` = INITIAL_WINDOW_SIZE (4) = 0x00600000 = 6291456
- `00 06 00 04 00 00` = MAX_HEADER_LIST_SIZE (6) = 0x00040000 = 262144

The wire order is `1,2,4,6`, and the Akamai fingerprint preserves it: `1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p`. Akamai does not sort IDs, so a reordered SETTINGS frame changes the fingerprint.

### Chrome 140 SETTINGS

The chrome-140 frame matches chrome-131 byte for byte: `1:65536;2:0;4:6291456;6:262144`. The 2-setting `{3:100,4:65536}` frame checked in under this repository's `testing/captures/chrome-140/http2/` is the synthetic stub, not a real Chrome reading.

**Akamai fingerprint:** `1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p`

### Firefox 133

**Order:** `1,2,4,5` (HEADER_TABLE_SIZE, ENABLE_PUSH, INITIAL_WINDOW_SIZE, MAX_FRAME_SIZE)

| Setting ID | Name | Value |
|---|---|---|
| 1 | HEADER_TABLE_SIZE | 65536 (0x10000) |
| 2 | ENABLE_PUSH | 0 |
| 4 | INITIAL_WINDOW_SIZE | 131072 (0x20000) |
| 5 | MAX_FRAME_SIZE | 16384 (0x4000) |

**Golden hex dump (firefox-133 SETTINGS.bin):**
```
00 00 18 04 00 00 00 00 00 00 01 00 01 00 00 00 02 00 00 00 00 00 04 00 02 00 00 00 05 00 00 40 00
```

**Parse:**
- Length `0x18` = 24 bytes / 4 settings
- `00 01 00 01 00 00` = HEADER_TABLE_SIZE (1) = 65536
- `00 02 00 00 00 00` = ENABLE_PUSH (2) = 0
- `00 04 00 02 00 00` = INITIAL_WINDOW_SIZE (4) = 131072
- `00 05 00 00 40 00` = MAX_FRAME_SIZE (5) = 16384

**Akamai fingerprint:** `1:65536;2:0;4:131072;5:16384|12517377|0|m,p,a,s`

### Safari 17

**Order:** `2,4,3` (ENABLE_PUSH, INITIAL_WINDOW_SIZE, MAX_CONCURRENT_STREAMS)

| Setting ID | Name | Value |
|---|---|---|
| 2 | ENABLE_PUSH | 0 |
| 3 | MAX_CONCURRENT_STREAMS | 100 (0x64) |
| 4 | INITIAL_WINDOW_SIZE | 4194304 (0x400000) |

**Golden hex dump (safari-17 SETTINGS.bin):**
```
00000000: 0000 1204 0000 0000 0000 0200 0000 0000  ................
00000010: 0400 4000 0000 0300 0000 64              ..@.......d
```

**Parse:**
- Length: `0x000012` = 18 bytes (3 settings)
- Setting 2: ENABLE_PUSH = 0
- Setting 4: INITIAL_WINDOW_SIZE = 0x00400000 = 4194304
- Setting 3: MAX_CONCURRENT_STREAMS = 100

**Akamai fingerprint:** `2:0;4:4194304;3:100|10485760|0|m,s,p,a`

### Safari 18.0

**Order:** `2,3,4,8,9`

| Setting ID | Name | Value |
|---|---|---|
| 2 | ENABLE_PUSH | 0 |
| 3 | MAX_CONCURRENT_STREAMS | 100 |
| 4 | INITIAL_WINDOW_SIZE | 2097152 (0x200000) |
| 8 | ENABLE_CONNECT_PROTOCOL | 1 |
| 9 | NO_RFC7540_PRIORITIES | 1 |

**Akamai fingerprint:** `2:0;3:100;4:2097152;:1;9:1|10420225|0|m,s,a,p`

### Safari 18.4

**Order:** `2,3,4,9`

| Setting ID | Name | Value |
|---|---|---|
| 2 | ENABLE_PUSH | 0 |
| 3 | MAX_CONCURRENT_STREAMS | 100 |
| 4 | INITIAL_WINDOW_SIZE | 2097152 (0x200000) |
| 9 | NO_RFC7540_PRIORITIES | 1 |

**Akamai fingerprint:** `2:0;3:100;4:2097152;9:1|10420225|0|m,s,a,p`

---

## WINDOW_UPDATE Frame

After sending SETTINGS, Chrome sends a WINDOW_UPDATE frame to increase the connection-level flow control window.

```
WINDOW_UPDATE frame:
┌─────────────────────────────────────────────────────────┐
│ Length (3 bytes)    │ 0x000004 (always 4)               │
│ Type (1 byte)       │ 0x08                              │
│ Flags (1 byte)      │ 0x00                              │
│ Stream ID (4 bytes) │ 0x00000000 (connection-level)     │
│ Increment (4 bytes) │ 32-bit unsigned integer            │
└─────────────────────────────────────────────────────────┘
```

### Per-Browser WINDOW_UPDATE

| Browser | Increment value | Hex |
|---|---|---|
| Chrome 131 | 15663105 | `0x00EF0001` → `00 ef 00 01` |
| Chrome 133 | 15663105 | `0x00EF0001` |
| Chrome 140 | 15663105 | `0x00EF0001` |
| Firefox 133 | 12517377 | `0x00BF0001` → `00 bf 00 01` |
| Safari 17 | 10485760 | `0x00A00000` → `00 a0 00 00` |
| Safari 18 | 10420225 | `0x009F0001` → `00 9f 00 01` |

**Pattern:** Chrome, Firefox and Safari 18 send `0x00XF0001`, where `XF` is a per-browser constant (Chrome `0xEF`, Firefox `0xBF`, Safari 18 `0x9F`): the increment is `XF * 65536 + 1`. Safari 17 sends `0x00A00000` (10485760).

`15663105 = 0x00EF0001 = 14*1048576 + 15*65536 + 1`. Each browser uses its own constant here.

**Critical:** Chrome ALWAYS sends WINDOW_UPDATE immediately after SETTINGS. Not sending it, or sending the wrong increment, is detectable.

---

## PRIORITY Frame

Chrome carries stream priority on the request HEADERS frame (PRIORITY flag `0x20` plus a 5-byte block); the captured preface sends no separate PRIORITY frame.

```
PRIORITY frame:
┌─────────────────────────────────────────────────────────┐
│ Length (3 bytes)    │ 0x000005                          │
│ Type (1 byte)       │ 0x02                              │
│ Flags (1 byte)      │ 0x00                              │
│ Stream ID (4 bytes) │ 0x00000001                        │
│ Exclusive (1 bit)   │ 1                                 │
│ Dep Stream (31 bits)│ 0x00000000 (depends on root)      │
│ Weight (1 byte)     │ 0xFF (256)                        │
└─────────────────────────────────────────────────────────┘
```

The PRIORITY frame payload (5 bytes) encodes:
- Byte 0: Exclusive flag (bit 7) + Dep Stream ID (bits 0-6 of first byte, plus next 3 bytes)
- Byte 4: Weight (0-255, where 256 is expressed as 0xFF)

Chrome's HEADERS priority block:
- Exclusive = 1 (stream depends exclusively on root)
- Dep Stream = 0
- Weight = 256 (0xFF)

The Akamai fingerprint uses `0` for PRIORITY because the priority tree structure is what matters, not whether a PRIORITY frame is explicitly sent (the HEADERS frame can carry priority info).

---

## Pseudo-Header Order

The order of HTTP/2 pseudo-headers in the first HEADERS frame is a fingerprint signal.

### Pseudo-Header Letters

| Letter | Pseudo-header | Required by |
|---|---|---|
| `m` | `:method` | RFC 7540 §8.1.2.3 (all requests) |
| `a` | `:authority` | RFC 7540 §8.1.2.3 (replaces Host) |
| `s` | `:scheme` | RFC 7540 §8.1.2.3 (all requests) |
| `p` | `:path` | RFC 7540 §8.1.2.3 (all requests) |

### Per-Browser Pseudo-Header Order

| Browser | Order | Akamai string |
|---|---|---|
| Chrome | `:method, :authority, :scheme, :path` | `m,a,s,p` (MASP) |
| Firefox | `:method, :path, :authority, :scheme` | `m,p,a,s` (MPAS) |
| Safari 17 | `:method, :scheme, :path, :authority` | `m,s,p,a` (MSPA) |
| Safari 18+ | `:method, :scheme, :authority, :path` | `m,s,a,p` (MSAP) |

**Golden example: Chrome 131 HEADERS:**
```
:method: GET
:authority: tls.peet.ws
:scheme: https
:path: /api/all
```
→ MASP

**Golden example: Firefox 133 HEADERS:**
```
:method: GET
:path: /api/all
:authority: tls.peet.ws
:scheme: https
```
→ MPAS

**Golden example: Safari 18.4 HEADERS:**
```
:method: GET
:scheme: https
:authority: tls.peet.ws
:path: /api/all
```
→ MSAP

---

## Complete Golden Akamai Fingerprints

| Profile | Akamai string | Hash |
|---|---|---|
| chrome-131 | `1:65536;2:0;4:6291456;6:262144\|15663105\|0\|m,a,s,p` | `52d84b11737d980aef856699f885ca86` |
| chrome-133 | `1:65536;2:0;4:6291456;6:262144\|15663105\|0\|m,a,s,p` | `52d84b11737d980aef856699f885ca86` |
| chrome-140 | `1:65536;2:0;4:6291456;6:262144\|15663105\|0\|m,a,s,p` | `52d84b11737d980aef856699f885ca86` |
| firefox-128 | `1:65536;2:0;4:131072;5:16384\|12517377\|0\|m,p,a,s` | `6ea73faa8fc5aac76bded7bd238f6433` |
| firefox-133 | `1:65536;2:0;4:131072;5:16384\|12517377\|0\|m,p,a,s` | `6ea73faa8fc5aac76bded7bd238f6433` |
| safari-17 | `2:0;4:4194304;3:100\|10485760\|0\|m,s,p,a` | `959a7e813b79b909a1a0b00a38e8bba3` |
| safari-180 | `2:0;3:100;4:2097152;:1;9:1\|10420225\|0\|m,s,a,p` | `62317f06028f316631c157c720223e43` |
| safari-184 | `2:0;3:100;4:2097152;9:1\|10420225\|0\|m,s,a,p` | `c52879e43202aeb92740be6e8c86ea96` |

---

## HTTP/2 GREASE Settings (Chrome 133+)

Starting with Chrome 133, Chrome sends a GREASE SETTINGS frame before the real SETTINGS frame. This is analogous to TLS GREASE: it prevents middleboxes from rejecting unknown SETTINGS IDs.

The GREASE SETTINGS frame has a random setting ID from the GREASE ID set (`0x?a?a` × `0x?a?a` as a 16-bit ID, e.g., `0x0a0a`, `0x1a1a`, etc.) with a random value.

**Detection:** If the target server or WAF expects Chrome but the client doesn't send GREASE SETTINGS, it may be flagged. However, this is a newer signal and not all WAFs check it yet.

---

## HEADERS Frame Padding

HTTP/2 allows HEADERS frames to include padding. Chrome and Safari use padding; Firefox does not.

```
HEADERS frame with padding:
┌─────────────────────────────────────────────────────────┐
│ Length (3 bytes)    │ Total frame length                │
│ Type (1 byte)       │ 0x01 (HEADERS)                    │
│ Flags (1 byte)      │ 0x08 (PADDED) + 0x04 (END_HEADERS)│
│ Stream ID (4 bytes) │ Stream identifier                 │
│ Pad Length (1 byte) │ Length of padding (if PADDED)     │
│ Header Block        │ HPACK-encoded headers             │
│ Padding             │ Pad Length bytes of zeros          │
└─────────────────────────────────────────────────────────┘
```

| Browser | Uses padding | Typical pad length |
|---|---|---|
| Chrome 131 | Yes | Variable (often 0 in first HEADERS) |
| Firefox | No | — |
| Safari | Yes | Variable |

---

## HPACK Dynamic Table Size Update

After the first HEADERS frame, Chrome sends a dynamic table size update in the HPACK-encoded header block to set the maximum table size the encoder will use.

```
HPACK Dynamic Table Size Update:
┌─────────────────────────────────────────────────────────┐
│ 0b1xxx_xxxx │ 5-bit prefix + 31-byte max size encoded  │
│             │ with HPACK integer encoding              │
└─────────────────────────────────────────────────────────┘
```

Chrome typically sends a table size update of `0` (reset) or `4096` (default). Firefox and Safari handle this differently.

This signal is used by advanced WAFs for secondary fingerprinting.

---

## HTTP/2 Frame Timing

Beyond the frame contents, the timing and ordering of frames can be a fingerprint signal:

- Chrome: SETTINGS → WINDOW_UPDATE → HEADERS (priority on the HEADERS frame; all sent immediately, back-to-back)
- Firefox: SETTINGS → WINDOW_UPDATE → HEADERS
- Safari: SETTINGS → WINDOW_UPDATE → HEADERS

No captured profile sends an explicit PRIORITY frame, so the Akamai fingerprint's third component is `0` for Chrome, Firefox and Safari; the priority block rides on the HEADERS frame.

---

## Implementation Notes for browsercore

1. **Chrome sends SETTINGS ids 1, 2, 4, 6.** Chrome 131 through 140 carry the same four settings (HEADER_TABLE_SIZE, ENABLE_PUSH, INITIAL_WINDOW_SIZE, MAX_HEADER_LIST_SIZE); MAX_CONCURRENT_STREAMS is omitted. Match the profile exactly.

2. **WINDOW_UPDATE must be sent** for Chrome and Safari. The increment value must match the target browser exactly.

3. **Pseudo-header order is MASP for Chrome, MPAS for Firefox, MSPA for Safari 17 and MSAP for Safari 18+.** This is checked by the Akamai fingerprint's fourth component.

4. **HPACK encoding must not reorder headers.** The pseudo-headers must appear in the specified order in the header block.

5. **GREASE SETTINGS (Chrome 133+)**: send a SETTINGS frame with a random GREASE ID before the real SETTINGS frame.

6. **Frame ordering matters.** Send SETTINGS, then WINDOW_UPDATE, then HEADERS. Don't interleave other frames.

---

## References

- [RFC 7540 §6.5](https://datatracker.ietf.org/doc/html/rfc7540#section-6.5): SETTINGS frame
- [RFC 7540 §6.9](https://datatracker.ietf.org/doc/html/rfc7540#section-6.9): WINDOW_UPDATE frame
- [RFC 7540 §6.3](https://datatracker.ietf.org/doc/html/rfc7540#section-6.3): PRIORITY frame
- [RFC 7540 §8.1.2.3](https://datatracker.ietf.org/doc/html/rfc7540#section-8.1.2.3): Pseudo-headers
- [RFC 7541](https://datatracker.ietf.org/doc/html/rfc7541): HPACK
- [Akamai Bot Manager](https://www.akamai.com/products/bot-manager): Commercial WAF
- [curl-impersonate](https://github.com/lwthiker/curl-impersonate): Reference implementation
