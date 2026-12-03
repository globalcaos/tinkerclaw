"""WebAuthn for the Door (turn 10): registration and assertion checks, nothing else.

FOR: the Door's approve/deny/revoke/add-passkey acts. Each act needs a fresh assertion from an enrolled passkey (a
     phone passkey or a hardware key such as a YubiKey: the same standard).
DERIVED: W3C WebAuthn Level 2, sections 7.1 (registration) and 7.2 (assertion). Signatures are checked by the system
     `cryptography` module (43.0.0 on the Pi, imports under python3 -I); no ECDSA/Ed25519 code of our own. The CBOR
     reader below only PARSES (maps, arrays, byte/text strings, integers, simple values) the authenticator data and
     COSE keys; it computes nothing.
CHECKS: type, the exact origin, the challenge (the caller passes the one it issued), rpIdHash, user present AND user
     verified, the signature, and the counter (a value that does not go up is refused, unless the authenticator
     reports 0 every time, which passkeys synced across devices do). Attestation is not verified (fmt "none" is what
     phones send by default); the trust anchor is the root-started enrolment, not the vendor's certificate.
Algorithms: ES256 (-7), EdDSA/Ed25519 (-8), RS256 (-257).
"""
import base64
import hashlib
import json
import struct

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, padding, rsa

FLAG_UP, FLAG_UV, FLAG_AT = 0x01, 0x04, 0x40
ALGS = {-7: "ES256", -8: "EdDSA", -257: "RS256"}


class WebAuthnError(Exception):
    """A check failed. The message is fixed text naming the check, never input data."""


def b64u(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64u(text):
    if not isinstance(text, str) or len(text) > 100_000:
        raise WebAuthnError("bad base64url")
    try:
        return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (ValueError, TypeError):
        raise WebAuthnError("bad base64url")


# ---------------------------------------------------------------- CBOR (parse only)
def cbor_decode(data, off=0, depth=0):
    """-> (value, next offset). Enough of RFC 8949 for authenticator data and COSE keys."""
    if depth > 16 or off >= len(data):
        raise WebAuthnError("bad cbor")
    ib = data[off]
    major, info = ib >> 5, ib & 0x1F
    off += 1
    if info < 24:
        val = info
    elif info in (24, 25, 26, 27):
        n = 1 << (info - 24)
        if off + n > len(data):
            raise WebAuthnError("bad cbor")
        val = int.from_bytes(data[off:off + n], "big")
        off += n
    else:
        raise WebAuthnError("bad cbor")  # indefinite lengths and reserved values are not used by authenticators
    if major == 0:
        return val, off
    if major == 1:
        return -1 - val, off
    if major in (2, 3):
        if off + val > len(data):
            raise WebAuthnError("bad cbor")
        raw = data[off:off + val]
        return (raw if major == 2 else raw.decode("utf-8")), off + val
    if major == 4:
        out = []
        for _ in range(val):
            item, off = cbor_decode(data, off, depth + 1)
            out.append(item)
        return out, off
    if major == 5:
        out = {}
        for _ in range(val):
            k, off = cbor_decode(data, off, depth + 1)
            v, off = cbor_decode(data, off, depth + 1)
            out[k] = v
        return out, off
    if major == 7:
        return {20: False, 21: True, 22: None}.get(val), off
    raise WebAuthnError("bad cbor")


def cose_to_key(cose):
    """COSE_Key map -> (alg name, cryptography public key)."""
    if not isinstance(cose, dict):
        raise WebAuthnError("bad public key")
    alg, kty = cose.get(3), cose.get(1)
    if alg == -7 and kty == 2 and cose.get(-1) == 1:
        x, y = cose.get(-2), cose.get(-3)
        if not (isinstance(x, bytes) and isinstance(y, bytes) and len(x) == len(y) == 32):
            raise WebAuthnError("bad public key")
        return "ES256", ec.EllipticCurvePublicNumbers(int.from_bytes(x, "big"), int.from_bytes(y, "big"), ec.SECP256R1()).public_key()
    if alg == -8 and kty == 1 and cose.get(-1) == 6:
        x = cose.get(-2)
        if not (isinstance(x, bytes) and len(x) == 32):
            raise WebAuthnError("bad public key")
        return "EdDSA", ed25519.Ed25519PublicKey.from_public_bytes(x)
    if alg == -257 and kty == 3:
        n, e = cose.get(-1), cose.get(-2)
        if not (isinstance(n, bytes) and isinstance(e, bytes) and len(n) >= 256):
            raise WebAuthnError("bad public key")
        return "RS256", rsa.RSAPublicNumbers(int.from_bytes(e, "big"), int.from_bytes(n, "big")).public_key()
    raise WebAuthnError("unsupported algorithm")


def verify_sig(alg, key, sig, data):
    try:
        if alg == "ES256":
            key.verify(sig, data, ec.ECDSA(hashes.SHA256()))
        elif alg == "EdDSA":
            key.verify(sig, data)
        elif alg == "RS256":
            key.verify(sig, data, padding.PKCS1v15(), hashes.SHA256())
        else:
            raise WebAuthnError("unsupported algorithm")
    except InvalidSignature:
        raise WebAuthnError("signature")


def parse_auth_data(ad):
    if len(ad) < 37:
        raise WebAuthnError("authenticator data too short")
    rp_hash, flags = ad[:32], ad[32]
    (counter,) = struct.unpack(">I", ad[33:37])
    out = {"rp_hash": rp_hash, "flags": flags, "counter": counter}
    if flags & FLAG_AT:
        if len(ad) < 55:
            raise WebAuthnError("authenticator data too short")
        (n,) = struct.unpack(">H", ad[53:55])
        out["cred_id"] = ad[55:55 + n]
        out["cose"], _ = cbor_decode(ad, 55 + n)
    return out


def check_client_data(cdj_bytes, kind, challenge, origin):
    try:
        cd = json.loads(cdj_bytes)
    except ValueError:
        raise WebAuthnError("bad client data")
    if not isinstance(cd, dict) or cd.get("type") != kind:
        raise WebAuthnError("type")
    if cd.get("origin") != origin:
        raise WebAuthnError("origin")
    if cd.get("crossOrigin") is True:
        raise WebAuthnError("origin")
    if cd.get("challenge") != b64u(challenge):
        raise WebAuthnError("challenge")


def check_flags(ad, rp_id):
    if ad["rp_hash"] != hashlib.sha256(rp_id.encode()).digest():
        raise WebAuthnError("rp id")
    if not ad["flags"] & FLAG_UP:
        raise WebAuthnError("user present")
    if not ad["flags"] & FLAG_UV:
        raise WebAuthnError("user verified")


def verify_registration(cred, challenge, rp_id, origin):
    """cred: {"id", "clientDataJSON", "attestationObject"} (base64url). -> passkey record (no secret in it)."""
    cdj = unb64u(cred.get("clientDataJSON", ""))
    check_client_data(cdj, "webauthn.create", challenge, origin)
    att, _ = cbor_decode(unb64u(cred.get("attestationObject", "")))
    if not isinstance(att, dict) or not isinstance(att.get("authData"), bytes):
        raise WebAuthnError("bad attestation object")
    ad = parse_auth_data(att["authData"])
    check_flags(ad, rp_id)
    if "cred_id" not in ad:
        raise WebAuthnError("no credential in the registration")
    if unb64u(cred.get("id", "")) != ad["cred_id"]:
        raise WebAuthnError("credential id")
    alg, _key = cose_to_key(ad["cose"])
    from cryptography.hazmat.primitives import serialization
    spki = _key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return {"id": b64u(ad["cred_id"]), "alg": alg, "public_key": b64u(spki), "counter": ad["counter"],
            "fmt": att.get("fmt", "?")}


def verify_assertion(cred, passkey, challenge, rp_id, origin):
    """cred: {"id", "clientDataJSON", "authenticatorData", "signature"} (base64url); passkey: the stored record.
    -> the new counter. Raises WebAuthnError naming the failed check."""
    from cryptography.hazmat.primitives import serialization
    if cred.get("id") != passkey["id"]:
        raise WebAuthnError("credential id")
    cdj = unb64u(cred.get("clientDataJSON", ""))
    check_client_data(cdj, "webauthn.get", challenge, origin)
    raw_ad = unb64u(cred.get("authenticatorData", ""))
    ad = parse_auth_data(raw_ad)
    check_flags(ad, rp_id)
    key = serialization.load_der_public_key(unb64u(passkey["public_key"]))
    verify_sig(passkey["alg"], key, unb64u(cred.get("signature", "")), raw_ad + hashlib.sha256(cdj).digest())
    old, new = passkey.get("counter", 0), ad["counter"]
    if (old or new) and new <= old:
        raise WebAuthnError("counter")
    return new
