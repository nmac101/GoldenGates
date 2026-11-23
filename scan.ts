/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Finds Fluxer IDs in data that is about to leave for Discord. Pure, and shared by the renderer and the main process.

/**
 * Every Fluxer ID seen so far: channels, users, messages, attachments, emoji.
 * Fluxer and Discord snowflakes share an epoch but never an ID.
 */
export const ids = new Set<string>();

const MIN = 10n ** 14n; // the smallest 15-digit number
const MAX = 2n ** 63n;

export function latin1(bytes: Uint8Array) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return s;
}

const decimal = (s: string) => (s.match(/\d{15,}/g) ?? []).some(id => ids.has(id));
const known = (n: bigint) => n >= MIN && n < MAX && ids.has(String(n));

// Protobuf (Discord's synced settings) stores an ID as a varint or as a fixed 64-bit number.
// shortcut: bodies over 256 KB (file uploads) only get the decimal scan, lift the cap if Discord ever syncs that much
function binary(s: string) {
    if (s.length > 262144) return false;
    for (let i = 0; i < s.length; i++) {
        if (i + 8 <= s.length) {
            let le = 0n, be = 0n;
            for (let j = 0; j < 8; j++) {
                const b = BigInt(s.charCodeAt(i + j) & 255);
                le |= b << BigInt(8 * j);
                be = be << 8n | b;
            }
            if (known(le) || known(be)) return true;
        }
        let n = 0n;
        for (let j = 0; j < 10 && i + j < s.length; j++) {
            const b = s.charCodeAt(i + j);
            n |= BigInt(b & 127) << BigInt(7 * j);
            if (b < 128) break;
        }
        if (known(n)) return true;
    }
    return false;
}

/** Whether data carries a Fluxer ID: as decimal text, as a binary number, or as either of those inside base64. */
export function leaks(data: string | null | undefined): boolean {
    if (!data || !ids.size) return false;
    if (decimal(data) || binary(data)) return true;
    // An ID alone is 11 base64 characters. Each alignment is tried, since the base64 may be glued to other text (a URL path).
    for (const run of data.match(/[\w+/-]{11,}/g) ?? []) {
        const b64 = run.replace(/-/g, "+").replace(/_/g, "/");
        for (let skip = 0; skip < 4; skip++) {
            const part = b64.slice(skip);
            try {
                const raw = atob(part.length % 4 === 1 ? part.slice(0, -1) : part);
                if (decimal(raw) || binary(raw)) return true;
            } catch { } // not base64
        }
    }
    return false;
}

export const leaksJson = (value: unknown) => leaks(JSON.stringify(value ?? null));
