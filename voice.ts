/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// The media of a Fluxer call. Fluxer's voice servers run LiveKit: a websocket carries protobuf messages that set up
// two WebRTC connections, one that sends the microphone and one that receives everyone else's audio.
// shortcut: audio only, and a lost connection ends the call instead of reconnecting; add video and LiveKit's
// resume (reconnect=1) if they are missed
// No Discord imports, so `node --test` can run the parts that need no browser.

import { getField, getFields, getVarint, varint } from "./convert";

type Value = string | number | boolean | Uint8Array | Field[] | undefined;
type Field = [no: number, value: Value];

/** A protobuf message. Numbers and booleans are varints; strings, bytes and nested messages are length-delimited. */
export function encode(fields: Field[]): Uint8Array {
    const out: number[] = [];
    for (const [no, v] of fields) {
        // proto3 leaves default values out
        if (v == null || v === false || v === 0 || v === "") continue;
        if (typeof v === "number" || v === true) {
            out.push(...varint(no * 8), ...varint(Number(v)));
            continue;
        }
        const bytes = typeof v === "string" ? new TextEncoder().encode(v) : Array.isArray(v) ? encode(v) : v;
        out.push(...varint(no * 8 + 2), ...varint(bytes.length), ...bytes);
    }
    return Uint8Array.from(out);
}

const text = (bytes: Uint8Array | null) => bytes ? new TextDecoder().decode(bytes) : "";

/** Where LiveKit's signalling websocket is */
export function voiceUrl(endpoint: string, token: string) {
    const url = new URL(endpoint.replace(/\/*$/, "/rtc"));
    // protocol 15: two peer connections, the receiving one set up by the server, speakers as changes
    const query = { access_token: token, auto_subscribe: "0", sdk: "js", version: "2.22.3", protocol: "15" };
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url;
}

// ---- Encrypted media ----
// A channel with encrypted media gives everyone in it the same room key. Each audio frame is then encrypted the way
// LiveKit's apps do it: the first byte (Opus's own header) stays readable and is authenticated, and the frame ends
// with the IV, the IV's length and the number of the key.

const IV_LENGTH = 12, TAG_LENGTH = 16;

/** The key for the frames, from the room key Fluxer hands out */
export const frameKey = async (roomKey: string) => crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: new TextEncoder().encode("LKFrameEncryptionKey"), hash: "SHA-256", iterations: 100000 },
    await crypto.subtle.importKey("raw", new TextEncoder().encode(roomKey), "PBKDF2", false, ["deriveKey"]),
    { name: "AES-GCM", length: 128 }, false, ["encrypt", "decrypt"]
);

/** `count` is the number of frames sent before this one, which keeps the IVs of one sender apart */
export async function encryptFrame(key: CryptoKey, data: ArrayBuffer, ssrc: number, timestamp: number, count: number) {
    if (!data.byteLength) return data;
    const iv = new DataView(new ArrayBuffer(IV_LENGTH));
    iv.setUint32(0, ssrc);
    iv.setUint32(4, timestamp);
    iv.setUint32(8, timestamp - count % 0xffff);
    const header = new Uint8Array(data, 0, 1);
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, new Uint8Array(data, 1)));
    const out = new Uint8Array(1 + cipher.length + IV_LENGTH + 2);
    out.set(header);
    out.set(cipher, 1);
    out.set(new Uint8Array(iv.buffer), 1 + cipher.length);
    out.set([IV_LENGTH, 0], out.length - 2);
    return out.buffer;
}

/** The frame as it was before encryption, or null when it can't be decrypted. `silence` marks frames the server made. */
export async function decryptFrame(key: CryptoKey, data: ArrayBuffer, silence: Uint8Array) {
    const bytes = new Uint8Array(data);
    if (!bytes.length) return data;
    // While a sender is muted the server sends silence of its own, unencrypted and ending in a marker
    const marker = bytes.length - silence.length;
    if (silence.length && marker >= 0 && silence.every((b, i) => bytes[marker + i] === b)) return data.slice(0, marker);
    const ivStart = bytes.length - 2 - IV_LENGTH;
    if (bytes[bytes.length - 2] !== IV_LENGTH || ivStart < 1 + TAG_LENGTH) return null;
    try {
        const plain = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: bytes.subarray(ivStart, ivStart + IV_LENGTH), additionalData: bytes.subarray(0, 1) },
            key, bytes.subarray(1, ivStart)
        );
        const out = new Uint8Array(1 + plain.byteLength);
        out[0] = bytes[0];
        out.set(new Uint8Array(plain), 1);
        return out.buffer;
    } catch {
        return null; // another key, or damaged
    }
}

// ---- Connection ----

export interface VoiceOptions {
    /** The room key of a channel with encrypted media: what arrives encrypted is decrypted with it */
    roomKey?: string;
    /** Whether the microphone is encrypted too, which is when everyone in the channel can decrypt it */
    encrypt: boolean;
    mute: boolean;
    deaf: boolean;
    microphone(): Promise<MediaStream>;
    onConnected(): void;
    /** `identity` is LiveKit's name for a connection, which Fluxer makes `user_{user ID}_{connection ID}` */
    onSpeaking(identity: string, speaking: boolean): void;
    /** The connection ended by itself, with the reason */
    onClosed(reason: string): void;
}

// LiveKit's SignalTarget
const PUBLISHER = 0, SUBSCRIBER = 1;

/** Joins the room of a websocket opened on `voiceUrl`. */
export function connectVoice(ws: WebSocket, o: VoiceOptions) {
    ws.binaryType = "arraybuffer";
    const key = o.roomKey ? frameKey(o.roomKey) : null;
    // a rejected key is reported where it is used
    key?.catch(() => { });
    const participants = new Map<string, string>(); // LiveKit's participant ID -> identity
    const encrypted = new Set<string>(); // the tracks that are sent encrypted
    const wanted = new Set<string>();
    const audios = new Set<HTMLAudioElement>();
    let peers: Record<number, ReturnType<typeof peer>> = {};
    let mic: MediaStreamTrack | undefined;
    let micId = "";
    let { mute, deaf } = o;
    let silence: Uint8Array = new Uint8Array();
    let ownId = "";
    let ping: ReturnType<typeof setInterval>;
    let closed = false, connected = false;

    const send = (fields: Field[]) => ws.readyState === WebSocket.OPEN && ws.send(encode(fields) as Uint8Array<ArrayBuffer>);

    function close() {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        send([[8, [[2, 1]]]]); // Leave, because the client wants to
        ws.close();
        for (const p of Object.values(peers)) p.pc.close();
        mic?.stop();
        for (const audio of audios) audio.srcObject = null;
    }

    function fail(reason: string) {
        if (closed) return;
        close();
        o.onClosed(reason);
    }

    /** Runs every frame of a sender or receiver through `change`; a frame it gives null for is dropped. */
    function transform(end: RTCRtpSender | RTCRtpReceiver, change: (frame: any, key: CryptoKey) => Promise<ArrayBuffer | null> | ArrayBuffer) {
        const { readable, writable } = (end as any).createEncodedStreams();
        readable.pipeThrough(new TransformStream({
            async transform(frame: any, controller) {
                let data: ArrayBuffer | null = null;
                try {
                    data = await change(frame, await key!);
                } catch { } // dropped
                if (!data) return;
                frame.data = data;
                controller.enqueue(frame);
            }
        })).pipeTo(writable).catch(() => { }); // ends with the connection
    }

    function peer(target: number, iceServers: RTCIceServer[]) {
        // With encodedInsertableStreams, media only flows through transform()
        const pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle", ...(key && { encodedInsertableStreams: true }) } as RTCConfiguration);
        const early: RTCIceCandidateInit[] = [];
        const add = (c: RTCIceCandidateInit) => pc.addIceCandidate(c).catch(() => { });
        pc.onicecandidate = e => e.candidate && send([[3, [[1, JSON.stringify(e.candidate.toJSON())], [2, target]]]]);
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === "failed") return fail("the connection to the voice server was lost");
            if (pc.connectionState !== "connected" || connected) return;
            connected = true;
            o.onConnected();
        };
        return {
            pc,
            // Candidates can arrive before the description they belong to
            candidate: (c: RTCIceCandidateInit) => pc.remoteDescription ? add(c) : early.push(c),
            async describe(type: RTCSdpType, sdp: string) {
                await pc.setRemoteDescription({ type, sdp });
                early.splice(0).forEach(add);
            }
        };
    }

    /** A participant as the server describes it: who it is, and which audio it sends */
    function participant(p: Uint8Array) {
        const id = text(getField(p, 1)), identity = text(getField(p, 2));
        if (getVarint(p, 3) === 3) { // disconnected
            participants.delete(id);
            return o.onSpeaking(identity, false);
        }
        participants.set(id, identity);
        if (id === ownId) return;
        const fresh: string[] = [];
        for (const track of getFields(p, 4)) {
            const trackId = text(getField(track, 1));
            if (getVarint(track, 16)) encrypted.add(trackId);
            else encrypted.delete(trackId);
            if (getVarint(track, 2) !== 0 || wanted.has(trackId)) continue; // not audio, or asked for already
            wanted.add(trackId);
            fresh.push(trackId);
        }
        // Subscribe
        if (fresh.length) send([[6, [...fresh.map((t): Field => [1, t]), [2, true], [3, [[1, id], ...fresh.map((t): Field => [2, t])]]]]]);
    }

    function join(m: Uint8Array) {
        const own = getField(m, 2);
        ownId = text(own && getField(own, 1));
        if (own) participant(own);
        getFields(m, 3).forEach(participant);
        silence = getField(m, 13) ?? silence;
        const iceServers = getFields(m, 5).map(s => ({
            urls: getFields(s, 1).map(text), username: text(getField(s, 2)) || undefined, credential: text(getField(s, 3)) || undefined
        }));
        peers = { [PUBLISHER]: peer(PUBLISHER, iceServers), [SUBSCRIBER]: peer(SUBSCRIBER, iceServers) };

        peers[SUBSCRIBER].pc.ontrack = e => {
            // LiveKit names the stream "participant|track"
            const trackId = e.streams[0]?.id.split("|")[1] || e.track.id;
            if (key) transform(e.receiver, (frame, k) => encrypted.has(trackId) ? decryptFrame(k, frame.data, silence) : frame.data);
            if (e.track.kind !== "audio") return;
            const audio = new Audio();
            audio.srcObject = new MediaStream([e.track]);
            audio.muted = deaf;
            audio.play().catch(() => { });
            audios.add(audio);
            e.track.onended = () => audios.delete(audio);
        };

        clearInterval(ping);
        ping = setInterval(() => send([[14, Date.now()]]), (getVarint(m, 11) || 10) * 1000);

        // Announce the microphone; the server answers with TrackPublished
        o.microphone().then(stream => {
            [mic] = stream.getAudioTracks();
            if (closed) return mic.stop();
            mic.enabled = !mute;
            // AddTrack: client ID, name, muted, source 2 (microphone), encryption 1 (GCM)
            send([[4, [[1, mic.id], [2, "microphone"], [6, mute], [8, 2], [14, key && o.encrypt ? 1 : 0]]]]);
        }, e => fail(`the microphone can't be used (${e?.message ?? e})`));
    }

    async function published(m: Uint8Array) {
        if (!mic || text(getField(m, 1)) !== mic.id) return;
        const track = getField(m, 2);
        micId = text(track && getField(track, 1));
        const { pc } = peers[PUBLISHER];
        const { sender } = pc.addTransceiver(mic, { direction: "sendonly" });
        if (key) {
            let count = Math.floor(Math.random() * 0xffff);
            transform(sender, (frame, k) => o.encrypt ? encryptFrame(k, frame.data, frame.getMetadata().synchronizationSource ?? 0, frame.timestamp, count++) : frame.data);
        }
        await pc.setLocalDescription(await pc.createOffer());
        send([[1, [[1, "offer"], [2, pc.localDescription!.sdp]]]]);
    }

    async function receive(data: Uint8Array) {
        let m: Uint8Array | null;
        if ((m = getField(data, 1))) join(m);
        else if ((m = getField(data, 2))) await peers[PUBLISHER]?.describe("answer", text(getField(m, 2)));
        else if ((m = getField(data, 3))) { // the server's offer for what we receive
            const { pc, describe } = peers[SUBSCRIBER];
            await describe("offer", text(getField(m, 2)));
            await pc.setLocalDescription(await pc.createAnswer());
            send([[2, [[1, "answer"], [2, pc.localDescription!.sdp], [3, getVarint(m, 3)]]]]);
        } else if ((m = getField(data, 4))) peers[getVarint(m, 2)]?.candidate(JSON.parse(text(getField(m, 1))));
        else if ((m = getField(data, 5))) getFields(m, 1).forEach(participant);
        else if ((m = getField(data, 6))) await published(m);
        else if (getField(data, 8)) fail("the voice server ended it");
        else if ((m = getField(data, 10))) {
            for (const s of getFields(m, 1)) {
                const identity = participants.get(text(getField(s, 1)));
                if (identity) o.onSpeaking(identity, !!getVarint(s, 3));
            }
        }
    }

    // One message at a time: an offer has to be answered before the next one is looked at
    let queue = Promise.resolve();
    ws.onmessage = e => {
        queue = queue.then(() => closed ? undefined : receive(new Uint8Array(e.data))).catch(err => fail(String(err?.message ?? err)));
    };
    ws.onclose = () => fail(connected ? "the voice server closed the connection" : "the voice server can't be reached");

    return {
        close,
        setMute(muted: boolean) {
            if (muted === mute) return;
            mute = muted;
            if (mic) mic.enabled = !muted;
            if (micId) send([[5, [[1, micId], [2, muted]]]]);
        },
        setDeaf(deafened: boolean) {
            deaf = deafened;
            for (const audio of audios) audio.muted = deafened;
        }
    };
}
