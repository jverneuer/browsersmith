#!/usr/bin/env bash
#
# Throwaway TLS chain fixtures for tests/trust-anchors-e2e.test.ts — the
# opt-in certificate-verification end-to-end tests.
#
# Produces (all keys EC P-256, 100-year validity unless noted):
#
#   root.pem               trusted root CA (basicConstraints critical CA:TRUE,
#                          keyUsage critical keyCertSign+cRLSign)
#   intermediate.pem       intermediate CA issued by root
#                          (CA:TRUE, pathlen:0 — may issue only leaves)
#   leaf.pem               server leaf issued by intermediate,
#                          SAN DNS:localhost,IP:127.0.0.1, EKU serverAuth,
#                          keyUsage critical digitalSignature
#   leaf-key.pem           the leaf's private key (the loopback server needs
#                          it to speak TLS)
#   other-root.pem         an UNRELATED self-signed CA — the wrong-anchor
#                          fixture for the cannot-anchor rejection case
#   expired-leaf.pem       leaf under the same root, validity 2020..2021
#                          (deliberately expired; fixed dates so reruns and
#                          the committed copy agree)
#   expired-leaf-key.pem   its private key
#   wrong-host-leaf.pem    leaf under the same root, SAN DNS:example.test only
#                          (the hostname-mismatch fixture)
#   wrong-host-leaf-key.pem its private key
#   self-signed.pem        SELF-SIGNED server certificate for localhost
#                          (SAN DNS:localhost,IP:127.0.0.1) — the default-mode
#                          fixture: hostname-only verification must accept it
#   self-signed-key.pem    its private key
#   rsa-leaf.pem           SELF-SIGNED RSA-2048 server certificate for localhost
#                          (same shape as self-signed.pem) — the ECDHE_RSA
#                          TLS 1.2 suites need an RSA leaf (browsersmith#96)
#   rsa-leaf-key.pem       its private key
#
# The root and intermediate private keys are transient signing material and
# are deleted after signing — the tests never need them (a server presents
# leaf + intermediate only; the root is omitted, the real-world shape).
#
# Self-checking: every chain the script produces must pass `openssl verify`
# (the expired leaf must FAIL — that failure IS the fixture's contract). A
# generator bug would otherwise silently poison the committed PEMs.
#
# Usage: OPENSSL=/path/to/openssl tests/fixtures/tls-chains/generate.sh
# (run from anywhere; outputs land next to this script)
#
# The keys are throwaway test material — never use them anywhere real.
# Re-running regenerates fresh keys with the same structure; the committed
# PEMs are one produced run that passed the checks below.

set -euo pipefail

OPENSSL="${OPENSSL:-/opt/homebrew/opt/openssl@3/bin/openssl}"
if [ ! -x "$OPENSSL" ]; then
    echo "error: openssl not found at $OPENSSL (override with OPENSSL=...)" >&2
    exit 1
fi

DIR="$(cd "$(dirname "$0")" && pwd)"
DAYS=36500 # 100 years — live fixtures must never expire mid-test-run

ROOT_SUBJ="/CN=trust-anchor-fixture-root"
INTERMEDIATE_SUBJ="/CN=trust-anchor-fixture-intermediate"
OTHER_ROOT_SUBJ="/CN=trust-anchor-fixture-unrelated-root"
LEAF_SUBJ="/CN=localhost"

# Root CA: the trust anchor. Critical CA + keyCertSign per RFC 5280 §4.2.1.3/9.
ROOT_EXT="[ v3_root ]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
"

# Intermediate: allowed to issue exactly leaves (pathlen:0).
INTERMEDIATE_EXT="[ v3_intermediate ]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
"

# Server leaf for localhost: the SAN carries the URL host the tests fetch
# (DNS:localhost) and the loopback address (IP:127.0.0.1).
LEAF_EXT="[ v3_leaf ]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, IP:127.0.0.1
"

# The hostname-mismatch leaf: valid chain, wrong names.
# The RSA leaf needs keyEncipherment beside digitalSignature: it also serves
# the static-RSA key exchange, where the client encrypts with this key.
RSA_LEAF_EXT="[ v3_leaf ]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, IP:127.0.0.1
"

WRONG_HOST_LEAF_EXT="[ v3_leaf_wrong_host ]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:example.test
"

write_ext_files() {
    printf '%s' "$ROOT_EXT" > "$DIR/.root-ext.cnf"
    printf '%s' "$INTERMEDIATE_EXT" > "$DIR/.intermediate-ext.cnf"
    printf '%s' "$LEAF_EXT" > "$DIR/.leaf-ext.cnf"
    printf '%s' "$WRONG_HOST_LEAF_EXT" > "$DIR/.leaf-wrong-host-ext.cnf"
    printf '%s' "$RSA_LEAF_EXT" > "$DIR/.rsa-leaf-ext.cnf"
}

cleanup() {
    rm -f "$DIR/.root-ext.cnf" "$DIR/.intermediate-ext.cnf" "$DIR/.leaf-ext.cnf" \
        "$DIR/.leaf-wrong-host-ext.cnf" "$DIR/.rsa-leaf-ext.cnf" "$DIR/.root-key.pem" \
        "$DIR/.intermediate-key.pem" "$DIR/.other-root-key.pem" \
        "$DIR"/*.csr
}
trap cleanup EXIT

# gen_leaf_with_ext <cert-out> <key-out> <issuer-cert> <issuer-key> <serial>
#                   <ext-file> <ext-name> [openssl x509 args...]
#   Issue a leaf from a CSR with the given extension section. Extra args pass
#   through to `openssl x509 -req` — the expired fixture overrides validity
#   with -not_before/-not_after there.
gen_leaf_with_ext() {
    local cert_out="$1" key_out="$2" issuer_cert="$3" issuer_key="$4" serial="$5" ext_file="$6" ext_name="$7"
    shift 7
    "$OPENSSL" req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
        -keyout "$key_out" -out "$DIR/.leaf.csr" \
        -subj "$LEAF_SUBJ" >/dev/null 2>&1
    "$OPENSSL" x509 -req -in "$DIR/.leaf.csr" \
        -CA "$issuer_cert" -CAkey "$issuer_key" -set_serial "$serial" \
        -extfile "$ext_file" -extensions "$ext_name" "$@" \
        -out "$cert_out" >/dev/null 2>&1
}

main() {
    write_ext_files

    # 1. Root CA (self-signed).
    "$OPENSSL" req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
        -keyout "$DIR/.root-key.pem" -out "$DIR/root.pem" \
        -subj "$ROOT_SUBJ" -days "$DAYS" -set_serial 1000 \
        -config "$DIR/.root-ext.cnf" -extensions v3_root -sha256 >/dev/null 2>&1

    # 2. Intermediate CA issued by the root.
    "$OPENSSL" req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
        -keyout "$DIR/.intermediate-key.pem" -out "$DIR/.intermediate.csr" \
        -subj "$INTERMEDIATE_SUBJ" >/dev/null 2>&1
    "$OPENSSL" x509 -req -in "$DIR/.intermediate.csr" \
        -CA "$DIR/root.pem" -CAkey "$DIR/.root-key.pem" -set_serial 1001 \
        -days "$DAYS" -extfile "$DIR/.intermediate-ext.cnf" -extensions v3_intermediate \
        -out "$DIR/intermediate.pem" -sha256 >/dev/null 2>&1

    # 3. The good leaf, issued by the intermediate.
    gen_leaf_with_ext "$DIR/leaf.pem" "$DIR/leaf-key.pem" \
        "$DIR/intermediate.pem" "$DIR/.intermediate-key.pem" 1002 \
        "$DIR/.leaf-ext.cnf" v3_leaf -days "$DAYS" -sha256

    # 4. The expired leaf: same issuer, fixed 2020..2021 window (a live -days
    #    window can never be expired at test time).
    gen_leaf_with_ext "$DIR/expired-leaf.pem" "$DIR/expired-leaf-key.pem" \
        "$DIR/intermediate.pem" "$DIR/.intermediate-key.pem" 1003 \
        "$DIR/.leaf-ext.cnf" v3_leaf \
        -not_before 20200101000000Z -not_after 20210101000000Z -sha256

    # 5. The wrong-host leaf: chain-valid, names example.test only.
    gen_leaf_with_ext "$DIR/wrong-host-leaf.pem" "$DIR/wrong-host-leaf-key.pem" \
        "$DIR/intermediate.pem" "$DIR/.intermediate-key.pem" 1004 \
        "$DIR/.leaf-wrong-host-ext.cnf" v3_leaf_wrong_host -days "$DAYS" -sha256

    # 6. The self-signed server certificate (leaf shape, own issuer).
    "$OPENSSL" req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
        -keyout "$DIR/self-signed-key.pem" -out "$DIR/self-signed.pem" \
        -subj "$LEAF_SUBJ" -days "$DAYS" -set_serial 1005 \
        -config "$DIR/.leaf-ext.cnf" -extensions v3_leaf -sha256 >/dev/null 2>&1

    # 6b. The self-signed RSA server certificate: the ECDHE_RSA suites of TLS 1.2
    #     require an RSA leaf (RFC 4492 section 2.4, ECDHE_RSA), which the
    #     P-256 fixtures cannot serve. keyEncipherment is set because the same
    #     leaf serves the static-RSA suites later.
    "$OPENSSL" req -x509 -newkey rsa:2048 -nodes \
        -keyout "$DIR/rsa-leaf-key.pem" -out "$DIR/rsa-leaf.pem" \
        -subj "$LEAF_SUBJ" -days "$DAYS" -set_serial 1007 \
        -config "$DIR/.rsa-leaf-ext.cnf" -extensions v3_leaf -sha256 >/dev/null 2>&1

    # 7. The unrelated root (wrong-anchor fixture).
    "$OPENSSL" req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
        -keyout "$DIR/.other-root-key.pem" -out "$DIR/other-root.pem" \
        -subj "$OTHER_ROOT_SUBJ" -days "$DAYS" -set_serial 1006 \
        -config "$DIR/.root-ext.cnf" -extensions v3_root -sha256 >/dev/null 2>&1

    rm -f "$DIR/.leaf.csr" "$DIR/.intermediate.csr"

    # Self-checks — openssl itself must judge every chain. Without these the
    # script could commit structurally broken PEMs and the tests would fail
    # far from the cause.
    "$OPENSSL" verify -CAfile "$DIR/root.pem" -untrusted "$DIR/intermediate.pem" \
        "$DIR/leaf.pem" >/dev/null
    echo "verified leaf chain (root omitted from server-sent set is normal: -untrusted carries it)"
    "$OPENSSL" verify -CAfile "$DIR/root.pem" -untrusted "$DIR/intermediate.pem" \
        "$DIR/wrong-host-leaf.pem" >/dev/null
    echo "verified wrong-host-leaf chain (verify checks the chain, not the hostname)"
    "$OPENSSL" verify -CAfile "$DIR/self-signed.pem" "$DIR/self-signed.pem" >/dev/null
    echo "verified self-signed certificate as its own anchor"
    "$OPENSSL" verify -CAfile "$DIR/other-root.pem" "$DIR/other-root.pem" >/dev/null
    echo "verified other-root as its own anchor"
    "$OPENSSL" verify -CAfile "$DIR/rsa-leaf.pem" "$DIR/rsa-leaf.pem" >/dev/null
    echo "verified rsa-leaf as its own anchor"
    if "$OPENSSL" verify -CAfile "$DIR/root.pem" -untrusted "$DIR/intermediate.pem" \
        "$DIR/expired-leaf.pem" >/dev/null 2>&1; then
        echo "error: expired-leaf fixture verifies but must NOT (validity 2020..2021)" >&2
        exit 1
    fi
    echo "confirmed expired-leaf is rejected by openssl (that rejection is the fixture)"

    echo "all tls-chain fixtures generated and self-checked in $DIR"
}

main "$@"
