/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ConnectSrc, CspPolicies, ImageAndMediaSrc, ImageSrc } from "@main/csp";
import { RendererSettings } from "@main/settings";
import { DATA_DIR } from "@main/utils/constants";
import { app, desktopCapturer, IpcMainInvokeEvent, session } from "electron";
import { execFile } from "child_process";
import { appendFileSync, readFileSync } from "fs";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { ids, latin1, leaks } from "./scan";

// A websocket needs its wss:// source spelled out: a bare host in the CSP only allows https.
// shortcut: assumes the gateway is on the instance's host or a subdomain of it, as on fluxer.com; read it from the
// discovery document at startup if an instance ever puts it elsewhere
// One-time move of the settings (token, enabled state) saved under the plugin's old name
// Chromium only lists PipeWire cameras (such as OBS's virtual camera) with this feature; Discord's own voice engine
// finds them without it. Discord later sets enable-features itself, which would replace ours, so ours is kept in it.
if (process.platform === "linux") {
    const { commandLine } = app;
    const append = commandLine.appendSwitch.bind(commandLine);
    commandLine.appendSwitch = (name: string, value?: string) => name === "enable-features"
        ? append(name, [value, "WebRtcPipeWireCamera"].filter(Boolean).join(","))
        : value === undefined ? append(name) : append(name, value);
    commandLine.appendSwitch("enable-features", commandLine.getSwitchValue("enable-features"));
}

const plugins = RendererSettings.store.plugins;
if (plugins?.FluxerBridge && !plugins.GoldenGates) plugins.GoldenGates = plugins.FluxerBridge;
const instance = URL.parse(RendererSettings.store.plugins?.GoldenGates?.instance ?? "")?.host ?? "fluxer.com";
CspPolicies[`wss://${instance}`] = ConnectSrc;
CspPolicies[`wss://*.${instance}`] = ConnectSrc;
// The official media hosts work without a prompt. Other instances ask through VencordNative.csp.
CspPolicies["fluxerusercontent.com"] = ImageAndMediaSrc;
CspPolicies["fluxerstatic.com"] = ImageSrc;
// Fluxer's voice servers, which a call's signalling websocket goes to
// shortcut: an instance with its voice servers on another domain than its own can't connect calls; let it name the
// domain in a setting if one needs that
CspPolicies["wss://*.fluxer.media"] = ConnectSrc;
CspPolicies["wss://*.fluxer.app"] = ConnectSrc;

let api = "";

// ---- Guard: no Fluxer ID may reach anything but Fluxer ----

// Discord caches channels and users on disk, so the IDs have to be known before its first request of a later session.
// shortcut: grows by ~20 bytes per message seen and is never pruned, prune if the file gets large
const idFile = join(DATA_DIR, "fluxerBridgeIds.txt"); // old project name, kept so the remembered IDs carry over
try {
    for (const id of readFileSync(idFile, "utf8").split("\n")) if (id) ids.add(id);
} catch { } // first run

// Filled in from the discovery document; the official media hosts are known from the start
const fluxerHosts = new Set(["fluxerusercontent.com", "fluxerstatic.com"]);

export function knownIds(_: IpcMainInvokeEvent) {
    return [...ids];
}

/** The renderer awaits this before it lets an ID into Discord, so the guard below always knows it first. */
export function addIds(_: IpcMainInvokeEvent, fresh: string[]) {
    fresh = fresh.filter(id => /^\d{15,}$/.test(id) && !ids.has(id));
    if (!fresh.length) return;
    appendFileSync(idFile, fresh.join("\n") + "\n");
    for (const id of fresh) ids.add(id);
}

const decode = (url: string) => {
    try {
        return decodeURIComponent(url);
    } catch {
        return url;
    }
};

// Sees every request of the renderer: API calls, images, beacons, websocket handshakes and page loads.
// On when the plugin is disabled too, since Discord may still hold what an earlier session put there.
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest(async (details, callback) => {
    try {
        const url = new URL(details.url);
        if (!/^(https?|wss?):$/.test(url.protocol) || fluxerHosts.has(url.host)) return callback({});

        // The referrer is the page address, which names the open DM. Its response gets an origin-only policy (tapHeaders); this is the backstop.
        let leak = leaks(decode(details.url)) || leaks(decode(details.referrer));
        for (const part of details.uploadData ?? []) {
            if (leak) break;
            const bytes = part.bytes ?? (part.blobUUID ? await session.defaultSession.getBlobData(part.blobUUID) : null);
            if (bytes) leak = leaks(latin1(bytes));
        }

        if (!leak) return callback({});
        // Reloading while a Fluxer DM is open would ask Discord for /channels/@me/<Fluxer ID>
        callback(details.resourceType === "mainFrame" ? { redirectURL: new URL("/app", url).href } : { cancel: true });
    } catch {
        callback({ cancel: true });
    }
}));

// Screen sharing in a Fluxer call, when Discord's Go Live used the system's picker (Linux, macOS), whose pick it keeps to
// itself: the window's getDisplayMedia asks the system again. Discord has no handler of its own, so without this it fails.
app.whenReady().then(() => session.defaultSession.setDisplayMediaRequestHandler((_, callback) => {
    // Under PipeWire (Wayland) this opens the system's picker, and the one source is the pick
    desktopCapturer.getSources({ types: ["screen", "window"] }).then(([video]) => callback(video ? { video } : {}), () => callback({}));
}, { useSystemPicker: true }));

/** Reads the instance discovery document. Requests go to the API it names and nowhere else. */
export async function discover(_: IpcMainInvokeEvent, instance: string) {
    const res = await fetch(new URL("/.well-known/fluxer", instance));
    if (!res.ok) throw new Error(`Fluxer discovery failed: HTTP ${res.status}`);
    const { endpoints, limits, features } = await res.json();
    const rule = (id: string) => limits?.rules?.find((r: any) => r.id === id)?.overrides ?? {};
    // The document leaves out limits that are Fluxer's defaults: 500 MB a file, or 25 MB without Plutonium where that exists
    const defaultFileSize = Number(rule("default").max_attachment_file_size) || (features?.premium_enabled ? 25 : 500) * 1024 * 1024;
    // `api` is the web app's endpoint and refuses writes that don't come from the web app's origin
    api = String(endpoints.api_public ?? endpoints.api).replace(/\/+$/, "");
    const found = {
        gateway: String(endpoints.gateway), media: String(endpoints.media), staticCdn: String(endpoints.static_cdn ?? endpoints.media),
        // where invite links and the web app (bot install links) live
        invite: String(endpoints.invite ?? ""), webapp: String(endpoints.webapp ?? endpoints.marketing ?? instance),
        // the web app itself is served with its API (web.fluxer.app), and Fluxer's own "copy link" points there
        webClient: String(endpoints.api ?? instance),
        // people in a group DM, you included: the instance's default limit, else Fluxer's documented default
        groupDmLimit: Number(rule("default").max_group_dm_recipients) || 50,
        // message length without and with Plutonium, else Fluxer's own defaults
        messageLength: Number(rule("default").max_message_length) || 2000,
        premiumMessageLength: Number(rule("premium").max_message_length || rule("default").max_message_length) || 4000,
        fileSize: defaultFileSize,
        premiumFileSize: Number(rule("premium").max_attachment_file_size || rule("default").max_attachment_file_size) || 500 * 1024 * 1024
    };
    for (const url of [found.gateway, found.media, found.staticCdn]) fluxerHosts.add(new URL(url).host);
    mediaHosts.add(new URL(found.media).host).add(new URL(found.staticCdn).host);
    return found;
}

/** A voice server Fluxer's gateway named for a call. Its address carries a token that names Fluxer IDs. */
export function voiceServer(_: IpcMainInvokeEvent, endpoint: string) {
    const url = new URL(endpoint);
    if (!/^wss?:$/.test(url.protocol)) throw new Error("Not a voice server address");
    fluxerHosts.add(url.host);
}

// ---- Media ----

// Fluxer's media proxy protects against hotlinking: it answers 401 "blocked" to attachments and embed media requested
// with a foreign Referer, and 403 to a foreign Origin, which Discord sends for what it loads in CORS mode
// (<img crossorigin>, videos). Both headers are taken off the request. The proxy never sends
// Access-Control-Allow-Origin either, so that is put on the response.
const mediaHosts = new Set(["fluxerusercontent.com", "fluxerstatic.com"]);
const isMedia = (url: string) => mediaHosts.has(URL.parse(url)?.host ?? "");
const setHeader = (headers: Record<string, any>, name: string, value?: string[]) => {
    for (const key in headers) if (key.toLowerCase() === name) delete headers[key];
    if (value) headers[name] = value;
};

// Electron keeps one listener per webRequest event and Equicord (CSP, FixYoutubeEmbeds) uses both of these, so its
// listener is kept and run after ours. This runs on "ready" itself, before anything registered through whenReady().
function tap(event: "onBeforeSendHeaders" | "onHeadersReceived", key: "requestHeaders" | "responseHeaders", edit: (headers: Record<string, any>, details: any) => void) {
    const webRequest = session.defaultSession.webRequest as any;
    const register = webRequest[event].bind(webRequest);
    let other: { patterns?: RegExp[]; listener: Function; } | null = null;

    webRequest[event] = (filter: any, listener?: Function) => {
        if (typeof filter === "function") other = { listener: filter };
        else if (!listener) other = null;
        // a match pattern such as https://www.youtube.com/embed/*
        else other = { listener, patterns: filter?.urls?.map((p: string) => p === "<all_urls>" ? /^/ : new RegExp("^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$")) };
    };
    register((details: any, callback: Function) => {
        if (details[key]) edit(details[key], details);
        if (!other || other.patterns?.every(p => !p.test(details.url))) return callback({ [key]: details[key] });
        other.listener(details, (result: object) => callback({ [key]: details[key], ...result }));
    });
}

function tapHeaders() {
    tap("onBeforeSendHeaders", "requestHeaders", (headers, { url }) => {
        if (!isMedia(url)) return;
        setHeader(headers, "origin");
        setHeader(headers, "referer");
    });
    tap("onHeadersReceived", "responseHeaders", (headers, { url, resourceType }) => {
        if (isMedia(url)) setHeader(headers, "access-control-allow-origin", ["*"]);
        // The page address names the open DM (/channels/@me/<id>) and would be sent as the Referer of every same-origin request
        else if (resourceType === "mainFrame") setHeader(headers, "referrer-policy", ["origin"]);
    });
}
// Tapping later would throw away the listener Equicord has registered by then, so it is skipped
if (!app.isReady()) app.once("ready", tapHeaders);
else console.warn("[GoldenGates] loaded after app ready, Fluxer images and videos will not load and the Referer is only guarded by cancelling requests");

/**
 * Downloads a favorite GIF that is sent to the other platform, without the CORS and referrer rules of the window.
 * A video is turned into a GIF with the system's ffmpeg; without ffmpeg it stays a video.
 */
export async function downloadGif(_: IpcMainInvokeEvent, url: string) {
    const { bytes, type } = await downloadFile(_, url);
    if (!type.startsWith("video/")) return { bytes, type };
    try {
        return { bytes: await videoToGif(bytes), type: "image/gif" };
    } catch (e) {
        console.warn("[GoldenGates] could not convert the video to a GIF, sending it as a video:", e);
        return { bytes, type };
    }
}

/** Downloads a file sent to the other platform (a forwarded attachment, an emoji), as it is. */
export async function downloadFile(_: IpcMainInvokeEvent, url: string) {
    const target = new URL(url);
    if (target.protocol !== "https:") throw new Error("Only https addresses are downloaded");
    const res = await fetch(target);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Discord's and Fluxer's own limit for a file without a subscription
    if (Number(res.headers.get("content-length") ?? 0) > 25 * 1024 * 1024) throw new Error("The GIF is larger than 25 MB");
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > 25 * 1024 * 1024) throw new Error("The file is larger than 25 MB");
    return { bytes, type: res.headers.get("content-type")?.split(";")[0] ?? "" };
}

async function videoToGif(video: Uint8Array) {
    const dir = await mkdtemp(join(tmpdir(), "goldengates-"));
    try {
        const input = join(dir, "in"), output = join(dir, "out.gif");
        await writeFile(input, video);
        // One palette for the whole clip, at most 480 px wide and 15 frames a second, which keeps the file small
        await new Promise<void>((resolve, reject) => execFile("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-y", "-i", input,
            "-vf", "fps=15,scale='min(480,iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4",
            "-loop", "0", output
        ], { timeout: 60_000 }, err => err ? reject(err) : resolve()));
        return new Uint8Array(await readFile(output));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

// Fluxer's API only allows its own web app as a CORS origin, so requests are made from the main process.
export async function request(
    _: IpcMainInvokeEvent, token: string, method: string, path: string, body?: string,
    files: { field: string; name: string; type: string; bytes: Uint8Array; }[] = []
) {
    if (!api || !path.startsWith("/")) throw new Error("Fluxer API is not set up");

    // Files go along as multipart parts, with the JSON body in payload_json
    const form = new FormData();
    form.append("payload_json", body ?? "{}");
    for (const f of files) form.append(f.field, new Blob([f.bytes as BlobPart], { type: f.type }), f.name);

    const res = await fetch(`${api}/v1${path}`, {
        method,
        // x-fluxer-features: without the capability a user token gets 404 for every thread and forum route
        headers: { authorization: token, "x-fluxer-features": "channel_threads", ...(body != null && !files.length && { "content-type": "application/json" }) },
        body: files.length ? form : body
    });
    return { status: res.status, text: await res.text() };
}

/** Sends a file, or a part of one, to an upload URL Fluxer gave for it. Such a URL takes no token. */
export async function uploadPart(_: IpcMainInvokeEvent, url: string, type: string, bytes: Uint8Array) {
    for (let attempt = 1; ; attempt++) {
        const res = await fetch(url, { method: "PUT", headers: { "content-type": type }, body: bytes as BodyInit }).catch(e => e as Error);
        if (!(res instanceof Error)) {
            await res.arrayBuffer().catch(() => { });
            if (res.ok) return;
        }
        // A refusal stays one; a lost connection, a rate limit or a server error may pass
        const passing = res instanceof Error || res.status === 408 || res.status === 429 || res.status >= 500;
        // without the URL, which anyone could upload with
        if (!passing || attempt === 6) throw new Error(res instanceof Error ? `Upload failed: ${res.message}` : `Upload failed: HTTP ${res.status}`);
        await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    }
}
