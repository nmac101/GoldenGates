/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// The media of a Fluxer call. Fluxer's voice servers run LiveKit: a websocket carries protobuf messages that set up
// two WebRTC connections, one that sends the microphone, camera and screen share, and one that receives everyone else's.
// shortcut: a lost connection ends the call instead of reconnecting; add LiveKit's resume (reconnect=1) if it is missed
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
// A channel with encrypted media gives everyone in it the same room key. Each frame is then encrypted the way LiveKit's
// apps do it: the first bytes (the codec's own header) stay readable and are authenticated, and the frame ends with
// the IV, the IV's length and the number of the key.

const IV_LENGTH = 12, TAG_LENGTH = 16;

/** The key for the frames, from the room key Fluxer hands out */
export const frameKey = async (roomKey: string) => crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: new TextEncoder().encode("LKFrameEncryptionKey"), hash: "SHA-256", iterations: 100000 },
    await crypto.subtle.importKey("raw", new TextEncoder().encode(roomKey), "PBKDF2", false, ["deriveKey"]),
    { name: "AES-GCM", length: 128 }, false, ["encrypt", "decrypt"]
);

/** Where each H.264 or H.265 unit of a frame starts, after its start code; throws for a frame that isn't made of them */
function units(data: Uint8Array) {
    const found: number[] = [];
    let start = 0, pos = 0;
    const end = data.length - 3;
    while (pos < end) {
        while (pos < end && !(data[pos] === 0 && data[pos + 1] === 0 && (data[pos + 2] === 1 || pos < end - 1 && data[pos + 2] === 0 && data[pos + 3] === 1))) pos++;
        if (pos >= end) pos = data.length;
        let last = pos;
        while (last > start && data[last - 1] === 0) last--;
        if (start === 0) {
            if (last !== 0) throw new TypeError("not a stream of units");
        } else found.push(start);
        start = pos = pos + (data[pos + 2] === 0 ? 4 : 3);
    }
    return found;
}

const isSlice = (codec: string, b: number) => codec === "h265" ? (b >> 1 & 63) <= 9 || (b >> 1 & 63) >= 16 && (b >> 1 & 63) <= 21 : (b & 31) === 1 || (b & 31) === 5;

/**
 * How many bytes at the start of a frame LiveKit leaves readable, and whether the rest is escaped the way H.264 escapes
 * its units. `type` is a video frame's ("key", "delta"), none for audio. null: LiveKit can't encrypt that codec (AV1).
 */
export function clearBytes(data: Uint8Array, type?: string, mime = ""): [bytes: number, escaped: boolean] | null {
    if (!type) return [1, false]; // Opus's header byte
    const codec = mime.split("/")[1]?.toLowerCase() ?? "";
    if (codec === "av1") return null;
    if (codec === "vp9") return [0, false];
    if (codec !== "vp8") {
        try {
            const found = units(data);
            const known = codec === "h264" || codec === "h265" ? codec : found.some(i => isSlice("h264", data[i])) ? "h264" : found.some(i => isSlice("h265", data[i])) ? "h265" : "";
            const slice = known && found.find(i => isSlice(known, data[i]));
            if (slice != null && slice !== "") return [slice + 2, true];
        } catch { } // as VP8, as LiveKit does
    }
    return [type === "key" ? 10 : 3, false];
}

/** Takes out the bytes H.264 puts in so that a unit's data never looks like a start code */
function unescape(data: Uint8Array) {
    const out: number[] = [];
    for (let i = 0; i < data.length;) {
        if (data.length - i >= 3 && !data[i] && !data[i + 1] && data[i + 2] === 3) {
            out.push(0, 0);
            i += 3;
        } else out.push(data[i++]);
    }
    return Uint8Array.from(out);
}

/** `count` is the number of frames sent before this one, which keeps the IVs of one sender apart. null: dropped. */
export async function encryptFrame(key: CryptoKey, data: ArrayBuffer, ssrc: number, timestamp: number, count: number, type?: string, mime?: string) {
    if (!data.byteLength) return data;
    const clear = clearBytes(new Uint8Array(data), type, mime);
    // shortcut: no escaping of the ciphertext, so only VP8 video, which is all this sends
    if (!clear || clear[1]) return null;
    const iv = new DataView(new ArrayBuffer(IV_LENGTH));
    iv.setUint32(0, ssrc);
    iv.setUint32(4, timestamp);
    iv.setUint32(8, timestamp - count % 0xffff);
    const header = new Uint8Array(data, 0, Math.min(clear[0], data.byteLength));
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, new Uint8Array(data, header.length)));
    const out = new Uint8Array(header.length + cipher.length + IV_LENGTH + 2);
    out.set(header);
    out.set(cipher, header.length);
    out.set(new Uint8Array(iv.buffer), header.length + cipher.length);
    out.set([IV_LENGTH, 0], out.length - 2);
    return out.buffer;
}

/** The frame as it was before encryption, or null when it can't be decrypted. `silence` marks frames the server made. */
export async function decryptFrame(key: CryptoKey, data: ArrayBuffer, silence: Uint8Array, type?: string, mime?: string) {
    let bytes = new Uint8Array(data);
    if (!bytes.length) return data;
    // While a sender is muted the server sends silence of its own, unencrypted and ending in a marker
    const marker = bytes.length - silence.length;
    if (silence.length && marker >= 0 && silence.every((b, i) => bytes[marker + i] === b)) return data.slice(0, marker);
    const clear = clearBytes(bytes, type, mime);
    if (!clear) return null;
    const [length, escaped] = clear;
    const header = bytes.subarray(0, length);
    if (escaped) {
        const rest = unescape(bytes.subarray(length));
        bytes = new Uint8Array(length + rest.length);
        bytes.set(header);
        bytes.set(rest, length);
    }
    const ivStart = bytes.length - 2 - IV_LENGTH;
    if (bytes[bytes.length - 2] !== IV_LENGTH || ivStart < length + TAG_LENGTH) return null;
    try {
        const plain = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: bytes.subarray(ivStart, ivStart + IV_LENGTH), additionalData: bytes.subarray(0, length) },
            key, bytes.subarray(length, ivStart)
        );
        const out = new Uint8Array(length + plain.byteLength);
        out.set(bytes.subarray(0, length));
        out.set(new Uint8Array(plain), length);
        return out.buffer;
    } catch {
        return null; // another key, or damaged
    }
}

// ---- Codecs ----

/**
 * What Fluxer's apps tell each other in a call: the video codecs they can decode. The one sharing a screen picks a codec
 * all its viewers decode, and takes a viewer that says nothing to decode H.264, which Discord's client can't on Linux.
 * A LiveKit DataPacket { user: UserPacket { payload, topic } }.
 */
export function codecMessage(decodes: string[]) {
    // payload types and priorities as in Fluxer's apps, which drop a message without them
    const video = [["AV1", 101, 5000], ["H265", 105, 4000], ["H264", 103, 3000], ["VP9", 109, 2000], ["VP8", 107, 1000]] as const;
    const message = {
        op: 1,
        d: {
            protocol: "livekit",
            data: { mode: "livekit-sfu" },
            codecs: video.map(([name, payload_type, priority]) => ({
                name, type: "video", payload_type, rtx_payload_type: payload_type + 1, priority, encode: name === "VP8", decode: decodes.includes(name)
            })),
            rtc_connection_id: null,
            experiments: []
        }
    };
    return encode([[2, [[2, JSON.stringify(message)], [4, "fluxer.rtc.codec-negotiation.v1"]]]]);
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
    /** A camera, or the screen share of a connection that is watched, arrived (its video) or went (null) */
    onVideo(identity: string, video: MediaStream | null, camera: boolean): void;
    /** The connection ended by itself, with the reason */
    onClosed(reason: string): void;
}

// LiveKit's SignalTarget, TrackType and TrackSource
const PUBLISHER = 0, SUBSCRIBER = 1;
const AUDIO = 0, VIDEO = 1;
const CAMERA = 1, MICROPHONE = 2, SCREEN_SHARE = 3, SCREEN_SHARE_AUDIO = 4;

// Why LiveKit refuses a request (RequestResponse.Reason)
const REFUSALS: Record<number, string> = {
    2: "Fluxer doesn't allow it in this call (no permission, or you're deafened)",
    3: "the voice server has too many tracks waiting",
    5: "the voice server doesn't take this kind of track",
    11: "the voice server says the request is invalid"
};

// The microphone counts as speaking above -40 dB (LiveKit's servers use -35), and until it was quiet for HOLD ms
const LOUD = 0.01, HOLD = 300;

/** Calls `onChange` when `track` starts or stops being loud; returns what stops listening */
function listen(track: MediaStreamTrack, onChange: (speaking: boolean) => void) {
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let speaking = false, loudAt = -HOLD;
    const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const x of samples) sum += x * x;
        const now = performance.now();
        if (Math.sqrt(sum / samples.length) > LOUD) loudAt = now;
        if (now - loudAt < HOLD !== speaking) onChange(speaking = !speaking);
    }, 20);
    return () => {
        clearInterval(timer);
        ctx.close();
        if (speaking) onChange(false);
    };
}

/** Joins the room of a websocket opened on `voiceUrl`. */
export function connectVoice(ws: WebSocket, o: VoiceOptions) {
    ws.binaryType = "arraybuffer";
    const key = o.roomKey ? frameKey(o.roomKey) : null;
    // a rejected key is reported where it is used
    key?.catch(() => { });
    const participants = new Map<string, string>(); // LiveKit's participant ID -> identity
    const active = new Set<string>(); // the participants that can be sent data
    const tracks = new Map<string, { participant: string; identity: string; type: number; source: number; }>();
    const encrypted = new Set<string>(); // the tracks that are sent encrypted
    const wanted = new Set<string>(); // the tracks subscribed to
    const watched = new Set<string>(); // the identities whose screen share is wanted
    const published = new Map<string, (trackId: string, refused?: string) => void>(); // by the client's ID of a track announced
    const audios = new Set<HTMLAudioElement>();
    const received = new Map<RTCRtpReceiver, string>(); // the track each receiver carries now
    let peers: Record<number, ReturnType<typeof peer>> = {};
    let channel: RTCDataChannel | undefined;
    let mic: MediaStreamTrack | undefined;
    // What is sent as the microphone: the microphone itself, with the soundboard's sounds mixed in
    let audio: AudioContext | undefined;
    let mix: MediaStreamAudioDestinationNode | undefined;
    let playing = 0; // the sounds being sent now
    let unlisten = () => { };
    let micId = "";
    // The video sent: the camera and the screen share
    const sent: Partial<Record<"camera" | "screen", { track: MediaStreamTrack; sender?: RTCRtpSender; }>> = {};
    let { mute, deaf } = o;
    const speakers = new Set<string>(); // the others the server says speak, shown only while not deafened
    let silence: Uint8Array = new Uint8Array();
    let ownId = "";
    let ping: ReturnType<typeof setInterval>;
    let closed = false, connected = false;
    let offering = false, offerAgain = false;

    const send = (fields: Field[]) => ws.readyState === WebSocket.OPEN && ws.send(encode(fields) as Uint8Array<ArrayBuffer>);

    function close() {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        send([[8, [[2, 1]]]]); // Leave, because the client wants to
        ws.close();
        for (const p of Object.values(peers)) p.pc.close();
        for (const trackId of wanted) {
            const t = tracks.get(trackId);
            if (t?.type === VIDEO) o.onVideo(t.identity, null, t.source === CAMERA);
        }
        unlisten();
        mic?.stop();
        audio?.close();
        sent.camera?.track.stop();
        sent.screen?.track.stop();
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

    /** Encrypts what a sender sends, when the channel's media is encrypted */
    function encryptSent(sender: RTCRtpSender) {
        if (!key) return;
        let count = Math.floor(Math.random() * 0xffff);
        transform(sender, (frame, k) => o.encrypt
            ? encryptFrame(k, frame.data, frame.getMetadata().synchronizationSource ?? 0, frame.timestamp, count++, frame.type, frame.getMetadata().mimeType)
            : frame.data);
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

    /** Offers what is sent now. One offer at a time: a change while one is out is offered once it is answered. */
    async function negotiate() {
        if (offering) return void (offerAgain = true);
        offering = true;
        const { pc } = peers[PUBLISHER];
        await pc.setLocalDescription(await pc.createOffer());
        send([[1, [[1, "offer"], [2, pc.localDescription!.sdp]]]]);
    }

    /** Announces a track (AddTrack) and gives the server's ID for it, once the server took it (TrackPublished) */
    function announce(cid: string, fields: Field[]) {
        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                published.delete(cid);
                reject(new Error("the voice server didn't take it"));
            }, 10000);
            published.set(cid, (id, refused) => {
                clearTimeout(timer);
                if (refused) reject(new Error(refused));
                else resolve(id);
            });
            send([[4, [[1, cid], ...fields, [14, key && o.encrypt ? 1 : 0]]]]); // encryption 1: GCM
        });
    }

    /** Tells the server whether to pass on our audio: while muted only a sound is, as the microphone is off by itself */
    const tellMute = () => micId && send([[5, [[1, micId], [2, mute && !playing]]]]);

    /** Tells the others which video codecs can be decoded here */
    function tellCodecs() {
        if (channel?.readyState !== "open") return; // told once it opens
        const names = RTCRtpReceiver.getCapabilities("video")?.codecs.map(c => c.mimeType.split("/")[1].toUpperCase()) ?? [];
        // LiveKit can't encrypt AV1
        channel.send(codecMessage(names.filter(n => !key || n !== "AV1")) as Uint8Array<ArrayBuffer>);
    }

    /** Subscribes to what is wanted of a participant's tracks: its audio and camera, and its screen share while it is watched */
    function subscribe(id: string) {
        const on: string[] = [], off: string[] = [];
        for (const [trackId, t] of tracks) {
            if (t.participant !== id) continue;
            const want = t.source === SCREEN_SHARE || t.source === SCREEN_SHARE_AUDIO ? watched.has(t.identity) : t.type === AUDIO || t.source === CAMERA;
            if (want === wanted.has(trackId)) continue;
            if (want) {
                wanted.add(trackId);
                on.push(trackId);
            } else {
                wanted.delete(trackId);
                off.push(trackId);
                if (t.type === VIDEO) o.onVideo(t.identity, null, t.source === CAMERA);
            }
        }
        for (const [list, yes] of [[on, true], [off, false]] as const) {
            if (list.length) send([[6, [...list.map((t): Field => [1, t]), [2, yes], [3, [[1, id], ...list.map((t): Field => [2, t])]]]]]);
        }
    }

    /** A participant as the server describes it: who it is, and which tracks it sends */
    function participant(p: Uint8Array) {
        const id = text(getField(p, 1)), identity = text(getField(p, 2));
        const gone = getVarint(p, 3) === 3; // disconnected
        const listed = new Set<string>();
        for (const track of gone || id === ownId ? [] : getFields(p, 4)) {
            const trackId = text(getField(track, 1));
            listed.add(trackId);
            tracks.set(trackId, { participant: id, identity, type: getVarint(track, 2), source: getVarint(track, 9) });
            if (getVarint(track, 16)) encrypted.add(trackId);
            else encrypted.delete(trackId);
        }
        // the tracks it stopped sending
        for (const [trackId, t] of tracks) {
            if (t.participant !== id || listed.has(trackId)) continue;
            tracks.delete(trackId);
            if (wanted.delete(trackId) && t.type === VIDEO) o.onVideo(identity, null, t.source === CAMERA);
        }
        if (gone) {
            participants.delete(id);
            active.delete(id);
            speakers.delete(identity);
            return o.onSpeaking(identity, false);
        }
        // Someone new gets nothing sent before they were in (state 2: active)
        if (id !== ownId && getVarint(p, 3) === 2 && !active.has(id)) {
            active.add(id);
            tellCodecs();
        }
        participants.set(id, identity);
        if (id !== ownId) subscribe(id);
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

        channel = peers[PUBLISHER].pc.createDataChannel("_reliable", { ordered: true });
        channel.onopen = tellCodecs;

        peers[SUBSCRIBER].pc.ontrack = e => {
            // LiveKit names the stream "participant|track"
            const trackId = e.streams[0]?.id.split("|")[1] || e.track.id;
            // A receiver is used again for a later track, and can only be given a transform once
            const known = received.has(e.receiver);
            received.set(e.receiver, trackId);
            if (key && !known) transform(e.receiver, (frame, k) => encrypted.has(received.get(e.receiver)!) ? decryptFrame(k, frame.data, silence, frame.type, frame.getMetadata().mimeType) : frame.data);
            if (e.track.kind === "video") {
                const t = tracks.get(trackId);
                if (t && wanted.has(trackId)) o.onVideo(t.identity, new MediaStream([e.track]), t.source === CAMERA);
                return;
            }
            const audio = new Audio();
            audio.srcObject = new MediaStream([e.track]);
            audio.muted = deaf;
            audio.play().catch(() => { });
            audios.add(audio);
            e.track.onended = () => audios.delete(audio);
        };

        clearInterval(ping);
        ping = setInterval(() => send([[14, Date.now()]]), (getVarint(m, 11) || 10) * 1000);

        o.microphone().then(async stream => {
            [mic] = stream.getAudioTracks();
            if (closed) return mic.stop();
            mic.enabled = !mute;
            // Our own speaking is told from here: the server's reports of it come late
            const self = participants.get(ownId);
            if (self) unlisten = listen(mic, speaking => o.onSpeaking(self, speaking));
            audio = new AudioContext();
            mix = audio.createMediaStreamDestination();
            audio.createMediaStreamSource(stream).connect(mix);
            const [track] = mix.stream.getAudioTracks();
            micId = await announce(track.id, [[2, "microphone"], [6, mute], [8, MICROPHONE]]);
            if (closed) return;
            tellMute(); // it may have changed since it was announced
            const { sender } = peers[PUBLISHER].pc.addTransceiver(track, { direction: "sendonly" });
            encryptSent(sender);
            await negotiate();
        }).catch(e => fail(`the microphone can't be used (${e?.message ?? e})`));
    }

    async function receive(data: Uint8Array) {
        let m: Uint8Array | null;
        if ((m = getField(data, 1))) join(m);
        else if ((m = getField(data, 2))) {
            await peers[PUBLISHER]?.describe("answer", text(getField(m, 2)));
            offering = false;
            if (offerAgain) {
                offerAgain = false;
                await negotiate();
            }
        } else if ((m = getField(data, 3))) { // the server's offer for what we receive
            const { pc, describe } = peers[SUBSCRIBER];
            await describe("offer", text(getField(m, 2)));
            await pc.setLocalDescription(await pc.createAnswer());
            send([[2, [[1, "answer"], [2, pc.localDescription!.sdp], [3, getVarint(m, 3)]]]]);
        } else if ((m = getField(data, 4))) peers[getVarint(m, 2)]?.candidate(JSON.parse(text(getField(m, 1))));
        else if ((m = getField(data, 5))) getFields(m, 1).forEach(participant);
        else if ((m = getField(data, 6))) {
            const cid = text(getField(m, 1)), track = getField(m, 2);
            published.get(cid)?.(text(track && getField(track, 1)));
            published.delete(cid);
        } else if ((m = getField(data, 22))) { // RequestResponse: a request the server refused
            const track = getField(m, 5), cid = text(track && getField(track, 1));
            const reason = REFUSALS[getVarint(m, 2)] ?? `the voice server refused it (${getVarint(m, 2)})`;
            published.get(cid)?.("", text(getField(m, 3)) ? `${reason}: ${text(getField(m, 3))}` : reason);
            published.delete(cid);
        } else if (getField(data, 8)) fail("the voice server ended it");
        else if ((m = getField(data, 10))) {
            for (const s of getFields(m, 1)) {
                const id = text(getField(s, 1)), identity = participants.get(id);
                if (!identity || id === ownId) continue;
                const speaking = !!getVarint(s, 3);
                if (speaking) speakers.add(identity);
                else speakers.delete(identity);
                if (!deaf) o.onSpeaking(identity, speaking);
            }
        }
    }

    // One message at a time: an offer has to be answered before the next one is looked at
    let queue = Promise.resolve();
    ws.onmessage = e => {
        queue = queue.then(() => closed ? undefined : receive(new Uint8Array(e.data))).catch(err => fail(String(err?.message ?? err)));
    };
    ws.onclose = () => fail(connected ? "the voice server closed the connection" : "the voice server can't be reached");

    function unpublish(kind: "camera" | "screen") {
        const v = sent[kind];
        if (!v) return;
        sent[kind] = undefined;
        v.track.stop();
        if (!v.sender || closed) return;
        // A track taken out of the offer is unpublished
        peers[PUBLISHER].pc.removeTrack(v.sender);
        negotiate().catch(err => fail(String(err?.message ?? err)));
    }

    /** Sends the video of `stream` as this connection's camera or screen share, in place of one sent before */
    async function publish(kind: "camera" | "screen", stream: MediaStream) {
        unpublish(kind);
        const [track] = stream.getVideoTracks();
        const mine = sent[kind] = { track } as { track: MediaStreamTrack; sender?: RTCRtpSender; };
        const { width = 0, height = 0 } = track.getSettings();
        const [name, source] = kind === "camera" ? ["camera", CAMERA] : ["screen_share", SCREEN_SHARE];
        try {
            // VideoLayer: quality 2 (high), width, height. SimulcastCodec: the codec and the track's client ID.
            await announce(track.id, [
                [2, name], [3, VIDEO], [4, width], [5, height], [8, source],
                [9, [[1, 2], [2, width], [3, height]]], [10, [[1, "vp8"], [2, track.id]]]
            ]);
        } catch (e) {
            if (sent[kind] === mine) sent[kind] = undefined;
            throw e;
        }
        if (sent[kind] !== mine || closed) return;
        track.contentHint = kind === "camera" ? "motion" : "detail";
        const transceiver = peers[PUBLISHER].pc.addTransceiver(track, {
            direction: "sendonly", sendEncodings: [{ maxBitrate: kind === "camera" ? 1_500_000 : 4_000_000, maxFramerate: 30 }]
        });
        // VP8, which every Fluxer app decodes and whose frames encrypt without escaping
        const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs.filter(c => /^video\/(vp8|rtx|red|ulpfec)$/i.test(c.mimeType));
        if (codecs?.length) transceiver.setCodecPreferences(codecs);
        encryptSent(transceiver.sender);
        mine.sender = transceiver.sender;
        await negotiate();
    }

    return {
        close,
        setMute(muted: boolean) {
            if (muted === mute) return;
            mute = muted;
            if (mic) mic.enabled = !muted;
            tellMute();
        },
        /** Plays a sound file to the others, also while muted */
        async play(file: ArrayBuffer, volume: number) {
            if (!audio || !mix || !micId) throw new Error("the call isn't connected");
            const source = new AudioBufferSourceNode(audio, { buffer: await audio.decodeAudioData(file) });
            if (closed) return;
            source.connect(new GainNode(audio, { gain: volume })).connect(mix);
            playing++;
            tellMute();
            // what is still on its way is let out before the server mutes again
            source.onended = () => setTimeout(() => {
                playing--;
                tellMute();
            }, HOLD);
            // the server takes a moment to unmute, which would cut the start off
            source.start(mute ? audio.currentTime + HOLD / 1000 : 0);
        },
        setDeaf(deafened: boolean) {
            if (deafened === deaf) return;
            deaf = deafened;
            for (const identity of speakers) o.onSpeaking(identity, !deafened);
            for (const audio of audios) audio.muted = deafened;
        },
        share: (stream: MediaStream) => publish("screen", stream),
        unshare: () => unpublish("screen"),
        /** Sends the camera's video, or stops sending it (null) */
        camera: (stream: MediaStream | null) => stream ? publish("camera", stream) : unpublish("camera"),
        tellCodecs,
        /** Whether the screen share of the connection `identity` is wanted */
        watch(identity: string, on: boolean) {
            if (on) watched.add(identity);
            else watched.delete(identity);
            for (const [id, name] of participants) if (name === identity) subscribe(id);
        }
    };
}
