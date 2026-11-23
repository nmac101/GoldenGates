/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Keeps Fluxer IDs out of what the main process can't see or change: websocket frames and request headers.
// Installed when the file loads, before any of Discord's code runs and whether or not the plugin is enabled.

import { PluginNative } from "@utils/types";

import { ids, latin1, leaks } from "./scan";

const Native = VencordNative.pluginHelpers.GoldenGates as PluginNative<typeof import("./native")> | undefined;

/** Sockets that talk to Fluxer */
export const fluxerSockets = new WeakSet<WebSocket>();

let loaded = false;
let sent = 0;

/** Resolves once the IDs remembered from earlier sessions are here. Until then no frame or request leaves. */
export const ready = Promise.resolve(Native?.knownIds() ?? []).then(known => {
    for (const id of known) ids.add(id);
    sent = ids.size;
    loaded = true;
});

/** Tells the main process about new IDs. Await it before those IDs enter Discord. */
export async function flush() {
    if (ids.size === sent) return;
    const fresh = [...ids].slice(sent);
    sent = ids.size;
    await Native!.addIds(fresh);
}

const wsSend = WebSocket.prototype.send;
WebSocket.prototype.send = function (data) {
    if (fluxerSockets.has(this)) return wsSend.call(this, data);
    if (!loaded) return void ready.then(() => this.send(data));
    if (data instanceof Blob) return; // can't be read synchronously, so it can't be cleared
    const text = typeof data === "string" ? data
        : latin1(ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
    if (!leaks(text)) wsSend.call(this, data);
};

// A header that carries an ID (X-Context-Properties is base64 JSON with the channel) is left out; the request itself goes
const xhr = XMLHttpRequest.prototype;
const { setRequestHeader, send } = xhr;
const early = new WeakMap<XMLHttpRequest, [string, string][]>();
xhr.setRequestHeader = function (name, value) {
    if (loaded) return leaks(String(value)) ? undefined : setRequestHeader.call(this, name, value);
    early.set(this, [...early.get(this) ?? [], [name, value]]);
};
xhr.send = function (body) {
    if (loaded) return send.call(this, body);
    ready.then(() => {
        for (const [name, value] of early.get(this) ?? []) this.setRequestHeader(name, value);
        send.call(this, body);
    });
};

const { fetch } = window;
window.fetch = async function (input, init) {
    await ready;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const bad = [...headers].filter(([, value]) => leaks(value));
    for (const [name] of bad) headers.delete(name);
    return fetch.call(window, input, bad.length ? { ...init, headers } : init);
};
