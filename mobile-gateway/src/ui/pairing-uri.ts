/**
 * The `dsh-pair://v1` URI the desktop puts in the QR code.
 *
 * Single source for both halves of the wire contract: the key names below are
 * pinned by `docs/mobile-contract.md` §2.1 and parsed verbatim by the phone
 * (`apps/mobile/lib/devices/pair_qr.dart`), so they are spelled out in full —
 * `pairing_id` / `challenge` / `expires_at` / `endpoint` / `relay` / `tls_fp`.
 * Short aliases (`pid`, `c`, `exp`) are rejected by the phone as missing fields.
 *
 * The URI carries no bearer credential: only the short-lived pairing window
 * identity, its challenge, and the optional device-reachable endpoints — the
 * LAN one and (when a relay is configured) the public one, because the phone
 * decides which path to take.
 *
 * Pure data — no React, no Host import.
 *
 * @module dsh-remote/ui/pairing-uri
 */

import type { PairingQr } from './contract.ts';

/** Scheme + version prefix of a pairing URI. */
export const PAIRING_URI_PREFIX = 'dsh-pair://v1?';

/**
 * Encode one pairing QR descriptor as the scannable URI.
 * @param qr - cached pairing window the Host returned to the owner.
 * @returns `dsh-pair://v1?…` with contract key names.
 */
export function pairingUri(qr: PairingQr): string {
    const query = new URLSearchParams();
    // Optional fields come first so a URI carrying them stays readable; the parser
    // treats the order as irrelevant.
    if (qr.endpoint !== undefined && qr.endpoint !== '') query.set('endpoint', qr.endpoint);
    // 公网候选：与 endpoint 并列，手机自己探测选路。老手机读这里的键名不变。
    if (qr.relay !== undefined && qr.relay !== '') query.set('relay', qr.relay);
    query.set('pairing_id', qr.pairing_id);
    query.set('challenge', qr.challenge);
    query.set('expires_at', String(qr.expires_at));
    if (qr.tls_fp !== undefined && qr.tls_fp !== '') query.set('tls_fp', qr.tls_fp);
    return PAIRING_URI_PREFIX + query.toString();
}
