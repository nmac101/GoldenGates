/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { showNotification } from "@api/Notifications";
import { Settings } from "@api/Settings";
import { fetchUserProfile, openInviteModal, sendMessage } from "@utils/discord";
import { openModal } from "@utils/modal";
import { Logger } from "@utils/Logger";
import { PluginNative } from "@utils/types";
import { findByCodeLazy, findByPropsLazy, findStoreLazy } from "@webpack";
import { applyPalette, GIFEncoder, quantize } from "gifenc";
import { Alerts, ChannelActions, ChannelStore, ComponentDispatch, DraftType, FluxDispatcher, GuildMemberCountStore, GuildStore, GuildMemberStore, IconUtils, MediaEngineStore, NavigationRouter, PrivateChannelSortStore, MessageActions, OAuth2AuthorizeModal, openUserProfileModal, PermissionsBits, PermissionStore, PresenceStore, React, MessageStore, PendingReplyStore, RestAPI, RTCConnectionStore, SelectedChannelStore, SelfPresenceStore, SoundboardStore, StickersStore, UploadAttachmentStore, UploadHandler, UploadManager, UserGuildSettingsStore, UserSettingsActionCreators, UserSettingsProtoStore, UserStore } from "@webpack/common";

import { withoutTwins, withCopies, fluxerSide, tenorFavorite, channelMoves, discordError, emoji, entriesOf, FavoriteGif, guildSettings, replaceEmojis, favoriteGifs, favoriteLink, mirrorGifs, orderGifs, setFavoriteGifs, withoutFavoriteGif, fix as convert, FluxerFolder, getField, guild, LayoutEntry, mergeFromFluxer, sameFolders, toFluxerFolders, games, guildChannel, guildProperties, linkChannelBody, member, searchQuery, searchResult, memberListId, message, Favorite, favoriteFile, presence, fluxerPresence, rawPresence, role, setField, shape, sticker, STORE_CHANNEL, subscription } from "./convert";
import { fluxerSockets, flush, ready } from "./guard";
import { ids, latin1, leaks, leaksJson } from "./scan";
import { connectVoice, voiceUrl } from "./voice";

const Native = VencordNative.pluginHelpers.GoldenGates as PluginNative<typeof import("./native")>;
const logger = new Logger("GoldenGates");
const createChannelRecord = findByCodeLazy(".GUILD_TEXT]", "fromServer)");
const GatewayConnectionStore = findStoreLazy("GatewayConnectionStore");
const GuildNSFWAgreeStore = findStoreLazy("GuildNSFWAgreeStore");
// Discord's link click: asks before opening a site you don't trust, and opens Fluxer links here (see openFluxerLink)
const clickLink: (link: { href: string; }, event?: MouseEvent) => void = findByCodeLazy("trackAnnouncementMessageLinkClicked({");
const ApplicationStreamingStore = findStoreLazy("ApplicationStreamingStore");

const GameStore = findStoreLazy("GameStore");
games.idOf = name => GameStore.searchGamesByName(name)[0];

const channels = new Map<string, any>();
const relationships = new Map<string, any>();
const presences = new Map<string, any>();

let token = "";
let media = "";
let staticCdn = "";
let selfId = "";

const notify = (body: string) => showNotification({ title: "GoldenGates", body });

// Everything enters Discord through here, in order, and only after the main process knows every ID it brings along
let entering = Promise.resolve();
function dispatch(type: string, payload: object) {
    entering = entering
        .then(flush)
        .then(() => FluxDispatcher.dispatch({ type, ...payload } as any))
        .catch(e => logger.error(type, e));
}

/**
 * Hands Discord a gateway event in its own wire format, and Discord's handler for that event does the rest.
 * Communities come in this way: their events are too many and too entangled to rebuild action by action.
 */
function receive(type: string, data: any) {
    entering = entering
        .then(flush)
        .then(() => {
            const handler = GatewayConnectionStore.getSocket().dispatcher.getDispatchHandler(type);
            if (handler) handler.dispatch(data, type);
            else logger.warn(`Discord has no handler for ${type}`);
        })
        .catch(e => logger.error(type, e));
}

// The Fluxer account is shown as the Discord account, so its messages are "mine" (editable, right-aligned mentions, ...).
function me() {
    const u = UserStore.getCurrentUser() as any;
    return { id: u.id, username: u.username, discriminator: u.discriminator, avatar: u.avatar, global_name: u.globalName };
}

const fix = (v: any) => convert(v, {
    self: selfId,
    mine: me(),
    isDiscord: id => !!(ChannelStore.getChannel(id) ?? UserStore.getUser(id) ?? GuildStore.getGuild(id))
});

const isPrivate = (c: any) => c.type === 1 || c.type === 3;
const relationship = (r: any) => ({ id: r.id, type: r.type, user: r.user, since: r.since, nickname: r.nickname ?? null, isSpamRequest: false, isStrangerRequest: false, userIgnored: false });

/** Adds the DM with a Fluxer user to the DM list (Fluxer answers with the existing one if there is one) */
async function openDm(userId: string) {
    const has = [...channels.values()].some(c => c.type === 1 && c.recipients?.some((u: any) => u.id === userId));
    if (has) return;
    const res = await Native.request(token, "POST", "/users/@me/channels", JSON.stringify({ recipient_id: userId }));
    if (res.status >= 300) return logger.error(`Could not open the DM with ${userId}: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    dispatch("CHANNEL_CREATE", { channel: setChannel(JSON.parse(res.text)) });
}

function setChannel(raw: any) {
    const c = { flags: 0, ...channels.get(raw.id), ...fix(raw) };
    channels.set(c.id, c);
    ids.add(c.id);
    return createChannelRecord(c);
}

// Fluxer's pinned DMs are Discord's favorite DMs: a flag in the notification settings of the DM, which Discord's DM
// list sorts to the top. Only this machine's copy of those settings is changed; nothing about it is saved to Discord.
// shortcut: Discord orders favorites by their last message, not by Fluxer's pin order
const FAVORITED = 1 << 11;
const pinned = new Set<string>();
const showPinned = (channelId: string) =>
    dispatch("USER_GUILD_SETTINGS_CHANNEL_UPDATE", { guildId: null, channelId, settings: { flags: pinned.has(channelId) ? FAVORITED : 0 } });

function setPinned(list: string[]) {
    const changed = [...pinned].filter(id => !list.includes(id)).concat(list.filter(id => !pinned.has(id)));
    pinned.clear();
    for (const id of list) pinned.add(id);
    changed.forEach(showPinned);
}

/** Puts everything known into Discord's stores. Discord forgets it whenever its own gateway sends a new READY. */
export function inject() {
    for (const c of channels.values()) dispatch("CHANNEL_CREATE", { channel: createChannelRecord(c) });
    for (const id of channels.keys()) if (readStates.has(id)) applyReadState(id);
    pinned.forEach(showPinned);
    for (const r of relationships.values()) dispatch("RELATIONSHIP_ADD", { relationship: relationship(r), shouldNotify: false });
    if (presences.size) dispatch("PRESENCE_UPDATES", { updates: [...presences.values()] });
    // Communities are asked for again in full; each one answers with a GUILD_SYNC
    if (guilds.size) sendFluxer(14, { subscriptions: Object.fromEntries([...guilds.keys()].map(id => [id, { sync: true }])) });
}

function eject(channelIds: Iterable<string>, userIds: Iterable<string>) {
    for (const id of channelIds) {
        if (call?.channelId === id) leaveVoice();
        dispatch("CHANNEL_DELETE", { channel: createChannelRecord(channels.get(id)) });
        channels.delete(id);
    }
    for (const id of userIds) {
        dispatch("RELATIONSHIP_REMOVE", { relationship: { id, type: relationships.get(id).type, userIgnored: false } });
        relationships.delete(id);
    }
}

// ---- Communities ----

// What Discord's GUILD_UPDATE has to carry but Fluxer's doesn't
const guilds = new Map<string, { roles: Map<string, any>; emojis: any[]; stickers: any[]; }>();
const guildChannels = new Map<string, { guildId: string; overwrites: any[]; }>();

// Fluxer's server folders, as entries of Discord's own folder list: a folder, or a server outside of one.
// They are only ever added to what Discord reads, never to what it saves, so they stay on this machine.
let folders: LayoutEntry[] = [];
let fluxerFolders: FluxerFolder[] = []; // Fluxer's own list, as Fluxer last gave it

/** Fluxer's list arrived (READY, or a change made in a Fluxer app). With a mixed layout, its Fluxer servers move. */
function setFolders(list: any[] = []) {
    fluxerFolders = fix(list).map((f: any) => ({ ...f, id: f.id ?? -1, guild_ids: f.guild_ids ?? [] }));
    folders = entriesOf(fluxerFolders);
    // A rearrangement of ours that hasn't reached Fluxer yet wins over Fluxer's older list
    if (!stored.layout || !gateOpen || saving) return;
    const merged = mergeFromFluxer(stored.layout, fluxerFolders, isFluxerId);
    if (JSON.stringify(merged) === JSON.stringify(stored.layout)) return;
    stored.layout = merged;
    saveStored();
    relayout();
}

const isFluxerId = (id: string) => ids.has(id);

/** Writes the Fluxer servers' part of the layout to Fluxer's own list, so Fluxer's apps show them the same way. */
async function writeFolders() {
    if (!stored.layout) return;
    const { folders: list, layout } = toFluxerFolders(stored.layout, isFluxerId, fluxerFolders);
    // New folders got their Fluxer IDs
    stored.layout = layout;
    saveLocal();
    if (sameFolders(list, fluxerFolders)) return;
    const res = await Native.request(token, "PATCH", "/users/@me/settings", JSON.stringify({ guild_folders: list }));
    if (res.status >= 300) throw new Error(`HTTP ${res.status} ${res.text.slice(0, 200)}`);
    fluxerFolders = JSON.parse(res.text).guild_folders ?? list;
}

// ---- Settings kept on Fluxer ----

// What neither service can hold on its own, first of all a server list that mixes both. It is JSON in a field of our
// own inside Fluxer's synced preferences, the snapshot Fluxer's apps share between an account's devices. The API and
// the official apps keep fields they don't know, and every other field is sent back byte for byte.
// A copy on this machine makes the settings available before Fluxer has answered.
const PREFS_FIELD = 707070; // far above the field numbers Fluxer uses, and outside protobuf's reserved 19000-19999
const LOCAL_KEY = "FluxerBridge_settings"; // old project name, kept so the saved copy carries over
/** What is kept on Fluxer. `discordId` is the Discord account the Fluxer account is linked to. */
let stored: {
    discordId?: string; layout?: LayoutEntry[];
    /** the favorite GIFs as last mirrored, by their Discord address */ gifs?: string[];
    /** Discord-hosted favorites copied to Fluxer's saved media: Discord address -> the copy, and how Discord shows it */
    hosted?: Record<string, { url: string; meme: string; format?: number; width?: number; height?: number; }>;
} = {};
let prefs: Uint8Array = new Uint8Array(); // the snapshot as Fluxer last gave it
let fluxerGifs: ReturnType<typeof favoriteGifs> = {}; // the favorite GIFs in it, in Discord's shape

function setPrefs(bytes: Uint8Array) {
    prefs = bytes;
    try {
        fluxerGifs = signGifs(favoriteGifs(bytes));
        gifsChanged();
        refreshGifs().catch(e => logger.error("Could not refresh the favorite GIF addresses", e));
    } catch (e) {
        logger.error("Could not read the favorite GIFs kept on Fluxer", e);
    }
}

// Favorites that are Fluxer attachments are stored with an address whose signature has expired, and Fluxer's media
// host refuses it. Fluxer signs them again on request.
// shortcut: signed once per session (valid 12-24 h); re-sign on a timer if Discord stays open for days
const signed = new Map<string, string>();
const isAttachment = (url: string) => { try { return new URL(url).pathname.startsWith("/attachments/"); } catch { return false; } };
const signGifs = (gifs: typeof fluxerGifs) =>
    Object.fromEntries(Object.entries(gifs).map(([url, g]) => [url, signed.has(g.src) ? { ...g, src: signed.get(g.src)! } : g]));

async function refreshGifs() {
    if (!token) return;
    const unsigned = [...new Set(Object.values(fluxerGifs).map(g => g.src).filter(src => isAttachment(src) && !signed.has(src)))];
    for (let i = 0; i < unsigned.length; i += 50) {
        const res = await Native.request(token, "POST", "/attachments/refresh-urls", JSON.stringify({ attachment_urls: unsigned.slice(i, i + 50) }));
        if (res.status >= 300) throw new Error(`HTTP ${res.status}`);
        for (const { original, refreshed } of JSON.parse(res.text).refreshed_urls ?? []) if (refreshed) signed.set(original, refreshed);
    }
    if (unsigned.length) {
        fluxerGifs = signGifs(fluxerGifs);
        gifsChanged();
    }
}
let saveTimer: ReturnType<typeof setTimeout>;

const fromBase64 = (s: string) => Uint8Array.from(atob(s), ch => ch.charCodeAt(0));

/**
 * Every save of Discord's server list comes through here: a drag, a folder rename or recolor, a new folder. The whole
 * list becomes the layout kept on Fluxer, and Discord is sent what is left without the Fluxer servers.
 */
export function saveFolders(list: any[]) {
    // Not before the link is settled, nor while Fluxer's servers are missing: that would save a layout without them
    if (gateOpen && guilds.size) {
        const layout = list.map(({ guildIds, folderId, folderName, folderColor }) => ({ guildIds, folderId, folderName, folderColor }));
        // Keep the Fluxer IDs the layout's folders already have
        const withIds = layout.map(e => ({ ...e, fluxerFolderId: stored.layout?.find(o => o.folderId != null && o.folderId === e.folderId)?.fluxerFolderId }));
        if (JSON.stringify(withIds) !== JSON.stringify(stored.layout)) {
            stored.layout = withIds;
            saveStored(true);
        }
    }
    return list
        .map(f => ({ ...f, guildIds: f.guildIds.filter((id: string) => !ids.has(id)) }))
        .filter(f => f.guildIds.length);
}

/** Discord lays its server list out again when a server arrives, so one is asked for again. */
function relayout() {
    const [first] = guilds.keys();
    if (first) sendFluxer(14, { subscriptions: { [first]: { sync: true } } });
}

/** The snapshot and what our own field in it holds, or null when it has none. */
function parsePrefs(base64: string) {
    const bytes = fromBase64(base64);
    const mine = getField(bytes, PREFS_FIELD);
    return { bytes, remote: mine ? JSON.parse(new TextDecoder().decode(mine)) as typeof stored : null };
}

/** The copy on this machine, which also remembers which Fluxer account it belongs to. */
const saveLocal = () => DataStore.set(LOCAL_KEY, { ...stored, fluxerId: selfId });

/** A settings update: another device may have rearranged the servers, or linked the Fluxer account elsewhere. */
function readPrefs(base64: unknown) {
    if (typeof base64 !== "string") return;
    try {
        const { bytes, remote } = parsePrefs(base64);
        // Fluxer sends the whole settings object with every change, also ones that didn't touch this snapshot (such as
        // our own folder list). An unchanged snapshot is older than what is here, and must not replace it.
        if (bytes.length === prefs.length && bytes.every((x, i) => x === prefs[i])) return;
        setPrefs(bytes);
        // While a save of ours is waiting, what is here is newer; it is written on top when the save goes out
        if (saving) return;
        if (!remote || JSON.stringify(remote) === JSON.stringify(stored)) return;
        if (remote.discordId && remote.discordId !== stored.discordId) return unlinkHere();
        stored = remote;
        saveLocal();
        relayout();
    } catch (e) {
        logger.error("Could not read the settings kept on Fluxer", e);
    }
}

const writePrefs = () => editPrefs(bytes => setField(bytes, PREFS_FIELD, new TextEncoder().encode(JSON.stringify(stored))));

/** Changes Fluxer's synced preferences. `edit` gets the current snapshot; null leaves it as it is. */
async function editPrefs(edit: (bytes: Uint8Array) => Uint8Array | null, retry = true): Promise<void> {
    const next = edit(prefs);
    if (!next) return;
    // Fluxer refuses the write when the snapshot changed since we read it, so that nobody's change is lost
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", prefs as Uint8Array<ArrayBuffer>))].map(x => x.toString(16).padStart(2, "0")).join("");
    const res = await Native.request(token, "PATCH", "/users/@me/settings", JSON.stringify({ synced_preferences: btoa(latin1(next)), synced_preferences_base_hash: hash }));
    if (res.status === 409 && retry) {
        const current = await Native.request(token, "GET", "/users/@me/settings");
        setPrefs(fromBase64(JSON.parse(current.text).synced_preferences ?? ""));
        return editPrefs(edit, false);
    }
    if (res.status >= 300) throw new Error(`HTTP ${res.status} ${res.text.slice(0, 200)}`);
    setPrefs(fromBase64(JSON.parse(res.text).synced_preferences ?? ""));
}

let foldersChanged = false;
let saving = false;

/** `fromDiscord`: the layout was rearranged in Discord, so Fluxer's own list follows it too. */
function saveStored(fromDiscord = false) {
    saveLocal();
    foldersChanged ||= fromDiscord;
    saving = true;
    clearTimeout(saveTimer);
    // A drag saves several times in a row
    saveTimer = setTimeout(async () => {
        try {
            if (foldersChanged) await writeFolders();
            foldersChanged = false;
            await writePrefs();
        } catch (e) {
            logger.error("Could not save the settings to Fluxer; they are kept on this machine only", e);
        } finally {
            saving = false;
        }
    }, 3000);
}

// Where each channel was read up to. Without it Discord shows every channel as unread, or none.
const readStates = new Map<string, { message_id: string; mention_count: number; }>();
const applyReadState = (channel_id: string) => receive("MESSAGE_ACK", { channel_id, ...readStates.get(channel_id), manual: true, version: 0 });

// Your notification settings of each community (level, mute, overrides per channel), in Discord's form. Discord forgets
// them with every READY of its own, so they go in again with each community.
const notificationSettings = new Map<string, any>();
// The DMs' channel overrides as Fluxer has them, kept apart: given to Discord, they would replace its own DMs' settings
let dmOverrides: Record<string, any> = {};
const applyNotificationSettings = (guildId: string) =>
    notificationSettings.has(guildId) && dispatch("USER_GUILD_SETTINGS_FULL_UPDATE", { userGuildSettings: [notificationSettings.get(guildId)] });
function setNotificationSettings(s: any) {
    if (s && !s.guild_id) dmOverrides = s.channel_overrides ?? {};
    if (!s?.guild_id) return;
    notificationSettings.set(s.guild_id, guildSettings(fix(s)));
    if (guilds.has(s.guild_id)) applyNotificationSettings(s.guild_id);
}

function addGuild(raw: any) {
    if (raw.unavailable) return;
    const g = guild(fix(raw));
    guilds.set(g.id, { roles: new Map(g.roles.map((r: any) => [r.id, r])), emojis: g.emojis, stickers: g.stickers });
    for (const c of [...g.channels, ...g.threads]) guildChannels.set(c.id, { guildId: g.id, overwrites: c.permission_overwrites ?? [] });
    forgetVoiceStates(g.id);
    g.voice_states = (raw.voice_states ?? []).map((v: any) => voiceState({ ...v, guild_id: raw.id })).filter(Boolean);
    receive("GUILD_CREATE", g);
    for (const c of [...g.channels, ...g.threads]) if (readStates.has(c.id)) applyReadState(c.id);
    applyNotificationSettings(g.id);
}

function removeGuild(id: string) {
    if (call?.guildId === id) leaveVoice();
    forgetVoiceStates(id);
    guilds.delete(id);
    for (const [channelId, c] of guildChannels) if (c.guildId === id) guildChannels.delete(channelId);
    receive("GUILD_DELETE", { id });
}

/** Handles an event of a community. Returns false for everything else. */
function onGuildEvent(t: string, raw: any): boolean {
    if (t === "GUILD_CREATE" || t === "GUILD_SYNC") return addGuild(raw), true;
    if (t === "GUILD_DELETE") return raw.unavailable || removeGuild(raw.id), true;

    const guildId: string = t === "GUILD_UPDATE" ? raw.id : raw.guild_id ?? guildChannels.get(raw.channel_id)?.guildId;
    const cache = guilds.get(guildId);
    if (!cache) return raw.guild_id != null;
    if (raw.user?.id === selfId && t === "PRESENCE_UPDATE" || raw.user_id === selfId && t === "TYPING_START") return true;

    if (t === "PASSIVE_UPDATES") {
        // who joined or left a voice channel, for a large community not on screen
        for (const v of raw.voice_states ?? []) onVoiceState({ ...v, guild_id: guildId });
        raw = { guild_id: guildId, channels: Object.entries(raw.channels ?? {}).map(([id, last_message_id]) => ({ id, last_message_id })) };
    }
    const d = fix(raw);
    const setChannelOf = (c: any) => guildChannels.set(c.id, { guildId, overwrites: c.permission_overwrites ?? [] });

    switch (t) {
        case "GUILD_UPDATE":
            receive(t, { ...guildProperties(d), roles: [...cache.roles.values()], emojis: cache.emojis, stickers: cache.stickers });
            break;
        case "GUILD_ROLE_CREATE":
        case "GUILD_ROLE_UPDATE":
            cache.roles.set(d.role.id, role(d.role));
            receive(t, { ...d, role: role(d.role) });
            break;
        case "GUILD_ROLE_UPDATE_BULK":
            for (const r of d.roles ?? []) {
                cache.roles.set(r.id, role(r));
                receive("GUILD_ROLE_UPDATE", { guild_id: guildId, role: role(r) });
            }
            break;
        case "GUILD_ROLE_DELETE":
            cache.roles.delete(d.role_id);
            receive(t, d);
            break;
        case "GUILD_EMOJIS_UPDATE":
            cache.emojis = d.emojis.map(emoji);
            receive(t, { ...d, emojis: cache.emojis });
            break;
        case "GUILD_STICKERS_UPDATE":
            cache.stickers = d.stickers.map((s: any) => sticker(s, guildId));
            receive(t, { ...d, stickers: cache.stickers });
            break;
        case "CHANNEL_CREATE":
        case "CHANNEL_UPDATE":
            if (guildChannel(d)) setChannelOf(d), receive(t, guildChannel(d));
            break;
        case "CHANNEL_UPDATE_BULK":
            for (const c of d.channels ?? []) if (guildChannel(c)) setChannelOf(c), receive("CHANNEL_UPDATE", guildChannel(c));
            break;
        case "CHANNEL_DELETE":
            guildChannels.delete(d.id);
            receive(t, d);
            break;
        case "GUILD_MEMBER_ADD":
        case "GUILD_MEMBER_UPDATE":
            receive(t, member(d));
            break;
        case "GUILD_MEMBERS_CHUNK":
            receive(t, { ...d, members: (d.members ?? []).map(member), presences: d.presences?.map(rawPresence) });
            break;
        case "GUILD_MEMBER_LIST_UPDATE":
            receive(t, {
                ...d,
                id: memberListId(guildChannels.get(d.channel_id ?? d.id)?.overwrites),
                ops: (d.ops ?? []).map((op: any) => {
                    const item = (it: any) => it?.member ? { member: { ...member(it.member), presence: rawPresence({ ...it.member.presence, user: { id: it.member.user?.id } }) } } : it;
                    return { ...op, ...(op.items && { items: op.items.map(item) }), ...(op.item && { item: item(op.item) }) };
                })
            });
            break;
        // Dispatched, not received: Discord's handler only collects presences, for its gateway loop to hand on before
        // its next event, and that loop never sees Fluxer's events
        case "PRESENCE_UPDATE":
            dispatch("PRESENCE_UPDATES", { updates: [{ ...presence(d), guildId }] });
            break;
        case "PRESENCE_UPDATE_BULK":
            dispatch("PRESENCE_UPDATES", { updates: (d.presences ?? []).map((p: any) => ({ ...presence(p), guildId })) });
            break;
        case "PASSIVE_UPDATES":
            receive("PASSIVE_UPDATE_V2", { guild_id: guildId, updated_channels: d.channels, updated_members: [], updated_voice_states: [], removed_voice_states: [] });
            break;
        case "MESSAGE_CREATE":
        case "MESSAGE_UPDATE":
            receive(t, { ...message(d), guild_id: guildId, ...(d.member && { member: member(d.member) }) });
            break;
        case "MESSAGE_REACTION_ADD":
        case "MESSAGE_REACTION_REMOVE":
            receive(t, { burst: false, type: 0, ...d, guild_id: guildId, ...(d.member && { member: member(d.member) }) });
            break;
        case "MESSAGE_ACK":
            readStates.set(d.channel_id, { message_id: d.message_id, mention_count: d.mention_count ?? 0 });
            receive(t, { ...d, version: Number(d.version ?? 0) });
            break;
        case "TYPING_START":
            receive(t, { ...d, guild_id: guildId, ...(d.member && { member: member(d.member) }) });
            break;
        case "THREAD_CREATE":
        case "THREAD_UPDATE":
            setChannelOf(d);
            receive(t, { flags: 0, ...d });
            break;
        case "THREAD_DELETE":
            guildChannels.delete(d.id);
            receive(t, d);
            break;
        case "THREAD_LIST_SYNC":
            for (const thread of d.threads ?? []) setChannelOf(thread);
            receive(t, { ...d, threads: (d.threads ?? []).map((thread: any) => ({ flags: 0, ...thread })), members: d.members ?? [] });
            break;
        case "THREAD_MEMBERS_UPDATE":
            receive(t, { ...d, added_members: d.added_members?.map((m: any) => ({ ...m, member: member(m.member), presence: m.presence && rawPresence(m.presence) })) });
            break;
        case "THREAD_MEMBER_LIST_UPDATE":
            // Fluxer puts each presence on its member, Discord in a list of its own
            receive(t, {
                ...d,
                members: (d.members ?? []).map(({ presence, ...m }: any) => ({ ...m, member: member(m.member) })),
                presences: (d.members ?? []).filter((m: any) => m.presence).map((m: any) => rawPresence({ ...m.presence, user: { id: m.user_id } }))
            });
            break;
        case "THREAD_MEMBER_UPDATE":
        case "FORUM_UNREADS":
        case "GUILD_MEMBER_REMOVE":
        case "MESSAGE_DELETE":
        case "MESSAGE_DELETE_BULK":
        case "MESSAGE_REACTION_REMOVE_ALL":
        case "MESSAGE_REACTION_REMOVE_EMOJI":
        case "CHANNEL_PINS_UPDATE":
            receive(t, { ...d, guild_id: guildId });
            break;
        // everything else (invites, audit log, ...) is not bridged
    }
    return true;
}

// ---- Calls and voice channels ----
// Discord's client keeps its own account of voice: who is in which channel, which calls ring, whether you are muted.
// Fluxer's events are handed to it in Discord's format, and what it tells Discord's gateway about a Fluxer channel
// goes to Fluxer, so its call screens work as they are. Only the media is ours (voice.ts): Discord's client is never
// given a voice server, and its connection is shown as standing when ours does. Screen shares are the same: Discord's
// client is told its stream is up, or the one it watches, and is handed our video to show. The camera too.

interface Call {
    guildId: string | null;
    channelId: string;
    /** Fluxer's name for this session's place in the channel, known once Fluxer has answered the join */
    connectionId?: string;
    mute: boolean;
    deaf: boolean;
    /** Fluxer was asked to join */
    asked?: boolean;
    /** The mute state changed before the connection's ID was known */
    stale?: boolean;
    voice?: ReturnType<typeof connectVoice>;
    connected?: boolean;
    timer?: ReturnType<typeof setTimeout>;
    /** The camera is on */
    camera?: boolean;
    /** The stream key of this session's screen share */
    sharing?: string;
    /** The screen shares watched: LiveKit's identity of the connection sharing, by stream key */
    watching: Map<string, string>;
}

/** The call or voice channel this session is in, or joining */
let call: Call | undefined;
// Fluxer has a voice state per connection and Discord one per user. By connection, in Discord's format.
const voiceStates = new Map<string, any>();
// The private channels with a call. true: Fluxer has none there yet, and Discord was told of one so that it rings.
const calls = new Map<string, boolean>();

const forgetVoiceStates = (guildId: string) => {
    for (const [key, v] of voiceStates) if (v.guild_id === guildId) voiceStates.delete(key);
};

/** A Fluxer voice state as Discord's gateway would send it, or null when it changes nothing for Discord. */
function voiceState(raw: any) {
    const d = fix(raw);
    const state = {
        ...d,
        // This session's connection is given Discord's session, by which Discord's client knows its own voice state
        session_id: raw.session_id === sessionId ? GatewayConnectionStore.getSocket().sessionId : d.session_id,
        self_video: !!d.self_video,
        self_stream: !!d.self_stream,
        ...(d.member && { member: member(d.member) })
    };
    if (d.channel_id) {
        voiceStates.set(d.connection_id, state);
        return state;
    }
    voiceStates.delete(d.connection_id);
    // Left with one connection, but still there with another one
    return [...voiceStates.values()].some(v => v.user_id === d.user_id && v.guild_id === d.guild_id) ? null : state;
}

function tellFluxer() {
    if (!call) return;
    // Without the connection's ID a change would open a second connection, so it waits for the ID
    if (call.asked && !call.connectionId) return void (call.stale = true);
    call.asked = true;
    call.stale = false;
    sendFluxer(4, {
        guild_id: call.guildId, channel_id: call.channelId, connection_id: call.connectionId,
        self_mute: call.mute, self_deaf: call.deaf, self_video: !!call.camera, self_stream: !!call.sharing,
        // The one sharing picks a video codec for those who say they watch. Fluxer's stream keys end in the connection's ID.
        viewer_stream_keys: [...call.watching.values()].map(identity => `${call!.guildId ?? "dm"}:${call!.channelId}:${identity.replace(/^user_\d+_/, "")}`)
    });
}

function leaveVoice() {
    if (!call) return;
    const { guildId, connectionId, voice, timer } = call;
    call = undefined;
    clearTimeout(timer);
    voice?.close();
    forgetCamera();
    // A community wants the connection's ID. Without one yet, the join is taken back when Fluxer answers it.
    if (connectionId || !guildId) sendFluxer(4, { guild_id: guildId, channel_id: null, connection_id: connectionId });
}

/** Ends the call from this side, the way hanging up in Discord does */
function hangUp(reason: string) {
    notify(reason);
    leaveVoice();
    ChannelActions.disconnect();
}

/**
 * What Discord's client tells its gateway about your voice channel: joining, leaving, muting. For a Fluxer channel
 * Fluxer is told, and Discord that you are in no voice channel of its own. Returns what Discord's gateway gets.
 */
function voiceToFluxer(d: any) {
    const channelId: string | null = d.channel_id;
    if (!channelId || !ids.has(channelId)) {
        leaveVoice();
        return d;
    }
    if (call?.channelId !== channelId) {
        leaveVoice();
        call = { guildId: guildChannels.get(channelId)?.guildId ?? null, channelId, mute: false, deaf: false, watching: new Map() };
        // Fluxer doesn't say when it refuses a join (no permission, a timeout, ...)
        call.timer = setTimeout(() => hangUp("Fluxer didn't let you join."), 15000);
    }
    call.mute = !!d.self_mute;
    call.deaf = !!d.self_deaf;
    if (!!d.self_video !== !!call.camera) {
        call.camera = !!d.self_video;
        sendCamera(call);
    }
    call.voice?.setMute(call.mute);
    call.voice?.setDeaf(call.deaf);
    tellFluxer();
    return { ...d, guild_id: null, channel_id: null };
}

/** Discord's client waits for a voice server of Discord's. It is shown our connection's state instead. */
function showConnection() {
    const rtc: any = (RTCConnectionStore as any).getRTCConnection();
    const state = call?.connected ? "RTC_CONNECTED" : "RTC_CONNECTING";
    if (call && rtc?.channelId === call.channelId && rtc.state !== state) rtc.setState(state);
}

/** The microphone chosen in Discord's voice settings, with the processing switched on there */
async function microphone() {
    const engine = MediaEngineStore as any;
    const name = engine.getInputDevices()?.[engine.getInputDeviceId()]?.name;
    const device = (await navigator.mediaDevices.enumerateDevices()).find(x => x.kind === "audioinput" && x.label === name);
    return navigator.mediaDevices.getUserMedia({
        audio: {
            deviceId: device?.deviceId, echoCancellation: !!engine.getEchoCancellation(),
            noiseSuppression: !!engine.getNoiseSuppression(), autoGainControl: !!engine.getAutomaticGainControl()
        }
    });
}

/** The camera chosen in Discord's video settings */
async function webcam() {
    const engine = MediaEngineStore as any;
    const name = engine.getVideoDevices()?.[engine.getVideoDeviceId()]?.name;
    const device = (await navigator.mediaDevices.enumerateDevices()).find(x => x.kind === "videoinput" && x.label === name);
    return navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: device?.deviceId, width: 1280, height: 720, frameRate: 30 } });
}

/** The call ended: the video of your own camera is let go of (Discord's client takes the tile down itself) */
function forgetCamera() {
    const id = videoIds.get("camera:self");
    if (id) videos.delete(id);
    videoIds.delete("camera:self");
}

/** Sends the camera, or stops it, as `mine.camera` says; shown on your own tile too */
async function sendCamera(mine: Call) {
    const key = "camera:self";
    const target = { guildId: mine.guildId, channelId: mine.channelId, userId: me().id, context: "default" };
    if (!mine.camera) {
        mine.voice?.camera(null);
        if (videoIds.has(key)) showVideo(key, null, target);
        return;
    }
    // Sent once the voice connection is there (onVoiceServer)
    if (!mine.voice) return;
    let stream: MediaStream | undefined;
    try {
        stream = await webcam();
        if (call !== mine || !mine.camera) return stream.getTracks().forEach(t => t.stop());
        await mine.voice.camera(stream);
        if (call !== mine || !mine.camera) return;
        showVideo(key, stream, target);
    } catch (e: any) {
        stream?.getTracks().forEach(t => t.stop());
        if (call !== mine) return;
        notify(`Could not turn on your camera: ${e?.message ?? e}`);
        // Discord's client tells the gateway, which comes back to voiceToFluxer
        FluxDispatcher.dispatch({ type: "MEDIA_ENGINE_SET_VIDEO_ENABLED", enabled: false } as any);
    }
}

// Fluxer's own soundboard is off on fluxer.com and wouldn't know Discord's sounds, so a sound goes out with the microphone
// shortcut: sounds played with Fluxer's own soundboard aren't heard or listed; add its API if an instance turns it on

/** Whether this session is in a Fluxer call, where Discord's voice engine plays nothing and Nitro has no say in sounds */
export const inFluxerCall = () => !!call;

/** Plays one of Discord's soundboard sounds to the others in the Fluxer call. Discord's client plays it here. */
async function sendSound(channelId: string, soundId: string) {
    const voice = call?.channelId === channelId && call.voice;
    if (!voice) throw new Error("the call isn't connected");
    const res = await fetch(`https://${window.GLOBAL_ENV.CDN_HOST}/soundboard-sounds/${soundId}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await voice.play(await res.arrayBuffer(), SoundboardStore.getSoundById(soundId)?.volume ?? 1);
}

function connectionKnown(id: string) {
    if (!call || call.connectionId) return;
    call.connectionId = id;
    if (call.stale) tellFluxer();
}

/** Fluxer let this session in, and says where the media goes */
async function onVoiceServer(d: any) {
    const mine = call;
    // A join that was given up on in the meantime
    if (!mine || mine.channelId !== d.channel_id && mine.connectionId !== d.connection_id) {
        return void sendFluxer(4, { guild_id: d.guild_id ?? null, channel_id: null, connection_id: d.connection_id });
    }
    clearTimeout(mine.timer);
    mine.channelId = d.channel_id;
    connectionKnown(d.connection_id);
    // A second grant replaces the first: the channel went to another voice server
    mine.voice?.close();
    mine.connected = false;
    showConnection();
    try {
        // Lets the request guard pass the server's address, which carries a token naming Fluxer IDs
        await Native.voiceServer(d.endpoint);
        if (call !== mine) return;
        const socket = new WebSocket(voiceUrl(d.endpoint, d.token));
        fluxerSockets.add(socket);
        mine.voice = connectVoice(socket, {
            roomKey: d.e2ee_key ?? undefined,
            // Fluxer's apps encrypt when everyone in the channel can decrypt, and expect the same of the others
            encrypt: [...voiceStates.values()].every(v => v.channel_id !== d.channel_id || v.e2ee_capable),
            mute: mine.mute,
            deaf: mine.deaf,
            microphone,
            onConnected() {
                mine.connected = true;
                showConnection();
            },
            onSpeaking(identity, speaking) {
                const id = identity.match(/^user_(\d{15,})_/)?.[1];
                if (!id) return;
                if (id !== selfId) ids.add(id);
                dispatch("SPEAKING", { context: "default", userId: id === selfId ? me().id : id, speakingFlags: speaking ? 1 : 0 });
            },
            onVideo(identity, video, camera) {
                const id = identity.match(/^user_(\d{15,})_/)?.[1];
                if (camera && id) {
                    const userId = id === selfId ? me().id : id;
                    return showVideo(`camera:${identity}`, video, { guildId: mine.guildId, channelId: mine.channelId, userId, context: "default" });
                }
                for (const [key, who] of mine.watching) if (who === identity) showVideo(key, video);
            },
            onClosed: reason => call === mine && hangUp(`The Fluxer call ended: ${reason}.`)
        });
        // Watched before the voice connection was there
        for (const identity of mine.watching.values()) mine.voice.watch(identity, true);
        if (mine.camera) sendCamera(mine);
    } catch (e) {
        if (call === mine) hangUp(`Could not connect the Fluxer call: ${(e as any)?.message ?? e}`);
    }
}

function onVoiceState(raw: any) {
    if (raw.guild_id && !guilds.has(raw.guild_id)) return;
    const before = voiceStates.get(raw.connection_id);
    const d = voiceState(raw);
    if (d) receive("VOICE_STATE_UPDATE", d);
    // A screen share watched here ended
    for (const [key, identity] of call?.watching ?? []) {
        if (identity.endsWith(`_${raw.connection_id}`) && !(raw.channel_id && raw.self_stream)) endStream(key);
    }

    if (raw.session_id !== sessionId) {
        // Answered on another device: as on Discord, the call is there now
        if (raw.user_id === selfId && raw.channel_id && raw.channel_id === call?.channelId) leaveVoice();
        return;
    }
    if (raw.channel_id) {
        if (raw.channel_id === call?.channelId) connectionKnown(raw.connection_id);
        // The others now know what is watched here, and pick the codec again when told what can be decoded
        if (raw.viewer_stream_keys?.length) call?.voice?.tellCodecs();
        // Discord's client rings once the call is there, and Fluxer starts the call when it is rung
        if (channels.has(raw.channel_id) && !calls.has(raw.channel_id)) onCall("CALL_CREATE", { channel_id: raw.channel_id, message_id: null }, true);
        // after Discord's client has taken the voice state in
        entering = entering.then(showConnection).catch(e => logger.error("Could not show the call as connected", e));
        return;
    }
    // Out: hung up, moved out, or the call ended
    if (call && call.connectionId === raw.connection_id) {
        clearTimeout(call.timer);
        call.voice?.close();
        call = undefined;
        forgetCamera();
    }
    if (before && calls.get(before.channel_id)) onCall("CALL_DELETE", { channel_id: before.channel_id });
}

/** `madeUp`: the call isn't Fluxer's (yet) */
function onCall(t: string, raw: any, madeUp = false) {
    if (!channels.has(raw.channel_id)) return;
    const d = fix(raw);
    if (t === "CALL_DELETE") {
        if (!d.unavailable) calls.delete(d.channel_id);
        return receive(t, d);
    }
    calls.set(d.channel_id, madeUp);
    const states = t === "CALL_CREATE" ? (raw.voice_states ?? []).map(voiceState).filter(Boolean) : undefined;
    // Discord maps each person rung to who rings them, and its incoming call popup shows that person. Fluxer only
    // lists who is rung: the one ringing is someone in the call, or else another person in the chat.
    const inCall = [...voiceStates.values()].filter(v => v.channel_id === d.channel_id).map(v => v.user_id);
    const others = (channels.get(d.channel_id)?.recipients ?? []).map((u: any) => u.id);
    const ringer = (rung: string) => inCall.find(id => id !== rung) ?? others.find((id: string) => id !== rung) ?? null;
    receive(t, {
        channel_id: d.channel_id,
        message_id: d.message_id,
        // Discord takes a call without a region for one that hasn't started
        region: d.region ?? "fluxer",
        ongoing_rings: Object.fromEntries((d.ringing ?? []).map((id: string) => [id, ringer(id)])),
        ...(states && { voice_states: states })
    });
}

/** Fluxer's session ended, and with it every call and voice state it told of. `tellDiscord`: they are taken out of Discord. */
function clearVoice(tellDiscord = true) {
    clearTimeout(call?.timer);
    call?.voice?.close();
    call = undefined;
    forgetCamera();
    if (tellDiscord) {
        for (const v of voiceStates.values()) receive("VOICE_STATE_UPDATE", { ...v, channel_id: null });
        for (const id of calls.keys()) receive("CALL_DELETE", { channel_id: id });
    }
    voiceStates.clear();
    calls.clear();
}

// ---- Screen shares ----

// Discord names a stream `call:{channel}:{user}` or `guild:{guild}:{channel}:{user}`
const streamKey = (guildId: string | null, channelId: string, userId: string) => guildId ? `guild:${guildId}:${channelId}:${userId}` : `call:${channelId}:${userId}`;
const streamParts = (key: string) => {
    const parts = key.split(":");
    return { guildId: parts[0] === "guild" ? parts[1] : null, channelId: parts.at(-2)!, userId: parts.at(-1)! };
};

// The video of the screen shares and cameras shown, by the stream ID Discord's client is given for it (made up, so that it names no Fluxer ID)
const videos = new Map<string, MediaStream>();
const videoIds = new Map<string, string>(); // stream key (`camera:{identity}` for a camera) -> stream ID

/** Discord's video element takes its video from here when the stream ID is ours (patched in, see index.tsx) */
export const fluxerVideo = (streamId: string) => {
    const stream = videos.get(streamId);
    return stream && { stream, release() { } };
};

function showVideo(key: string, video: MediaStream | null, target: object = { ...streamParts(key), context: "stream" }) {
    const old = videoIds.get(key);
    if (old) videos.delete(old);
    videoIds.delete(key);
    let streamId: string | null = null;
    if (video) {
        streamId = `fluxer-${crypto.randomUUID()}`;
        videos.set(streamId, video);
        videoIds.set(key, streamId);
    }
    dispatch("RTC_CONNECTION_VIDEO", { ...target, streamId });
}

/** Ends a stream the way Discord's stop button does, which tells the gateway, which comes to endStream */
function stopStream(key: string) {
    FluxDispatcher.dispatch({ type: "STREAM_CLOSE", streamKey: key, canShowFeedback: false } as any);
    FluxDispatcher.dispatch({ type: "STREAM_STOP", streamKey: key, appContext: "APP" } as any);
}

/** The screen or window picked in Discord's Go Live dialog. Discord's own picker gives Electron's source IDs. */
function capture(sourceId?: string) {
    if (sourceId && /^(screen|window):/.test(sourceId)) {
        return navigator.mediaDevices.getUserMedia({
            audio: false, video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: sourceId, maxFrameRate: 30 } }
        } as any);
    }
    // The system's own picker (Linux, macOS), whose pick Discord keeps to itself: it asks again (native.ts)
    return navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
}

/** Discord's client asked to go live in the Fluxer call */
async function startShare() {
    const mine = call;
    if (!mine) return;
    const key = streamKey(mine.guildId, mine.channelId, me().id);
    let stream: MediaStream | undefined;
    try {
        // Discord's stores take in the Go Live dialog's pick in the same dispatch that sends this
        await Promise.resolve();
        stream = await capture(ApplicationStreamingStore.getStreamerActiveStreamMetadataForStream(key)?.sourceId);
        if (call !== mine || !mine.voice) throw new Error("the call isn't connected");
        await mine.voice.share(stream);
        if (call !== mine) throw new Error("the call ended");
        mine.sharing = key;
        tellFluxer();
        // Ended from outside Discord: the system's "stop sharing", or the window closed
        stream.getVideoTracks()[0].onended = () => mine.sharing === key && stopStream(key);
        dispatch("STREAM_CREATE", { streamKey: key, region: "fluxer", viewerIds: [], rtcServerId: null, paused: false });
        showVideo(key, stream);
    } catch (e: any) {
        stream?.getTracks().forEach(t => t.stop());
        // Cancelled in the system's picker
        if (e?.name !== "NotAllowedError") notify(`Could not share your screen: ${e?.message ?? e}`);
        stopStream(key);
    }
}

/** Discord's client asked to watch a stream of the Fluxer call */
function watchStream(key: string) {
    const { channelId, userId } = streamParts(key);
    const state = [...voiceStates.values()].find(v => v.channel_id === channelId && v.user_id === userId && v.self_stream);
    if (!call || call.channelId !== channelId || !state) return endStream(key);
    if (key !== call.sharing) {
        const identity = `user_${userId === me().id ? selfId : userId}_${state.connection_id}`;
        call.watching.set(key, identity);
        call.voice?.watch(identity, true);
        tellFluxer();
    }
    dispatch("STREAM_CREATE", { streamKey: key, region: "fluxer", viewerIds: [], rtcServerId: null, paused: false });
}

/** A stream ended: Discord's client stopped sharing or watching it, or the one sharing it stopped */
function endStream(key: string) {
    if (call?.sharing === key) {
        call.sharing = undefined;
        call.voice?.unshare();
        tellFluxer();
    }
    const identity = call?.watching.get(key);
    if (identity) {
        call!.watching.delete(key);
        call!.voice?.watch(identity, false);
        tellFluxer();
    }
    if (videoIds.has(key)) showVideo(key, null);
    dispatch("STREAM_DELETE", { streamKey: key, unavailable: false, reason: "user_requested" });
}

// ---- Linking ----

// The Fluxer account is linked to one Discord account at a time. Until it is known to be linked to the one logged in,
// nothing from Fluxer enters Discord: its events wait here, and are dropped if the link is refused.
let gateOpen = false;
let held: [string, any][] = [];
let declinedFor: string | undefined; // the Discord account that said no this session
let linkRun = 0; // a prompt answered after Fluxer was reconnected is out of date

const ask = (fluxerName: string, previous: string) => new Promise<boolean>(resolve => Alerts.show({
    title: "Link your Fluxer account?",
    body: `The Fluxer account ${fluxerName} is linked to ${previous}. Link it to this Discord account instead? `
        + "It will be unlinked from the other one, and the server layout saved for that account is reset.",
    confirmText: "Link to this account",
    cancelText: "Not now",
    onConfirm: () => resolve(true),
    onCancel: () => resolve(false),
    // closed with Escape or a click outside
    onCloseCallback: () => resolve(false)
}));

async function openGate(d: any) {
    const run = ++linkRun;
    const mine = me().id;
    selfId = d.user.id;
    fluxerSelf = d.user;
    addFluxerSelfUser(d.user);
    ids.add(selfId);
    const { bytes, remote } = parsePrefs(d.user_settings?.synced_preferences ?? "");
    setPrefs(bytes);

    if (remote?.discordId && remote.discordId !== mine) {
        const other = UserStore.getUser(remote.discordId);
        const linked = await ask(d.user.global_name ?? d.user.username, other ? `the Discord account ${other.username}` : "another Discord account");
        if (run !== linkRun) return;
        if (!linked) return decline();
        stored = { discordId: mine };
        saveStored();
    } else if (remote) {
        stored = { ...remote, discordId: mine };
        if (!remote.discordId) saveStored(); // settings from before linking existed: claim them
    } else {
        // Nothing on Fluxer yet. This machine's copy counts only if it is of this Fluxer account and this Discord account.
        const local = await DataStore.get(LOCAL_KEY);
        if (run !== linkRun) return;
        stored = local?.fluxerId === selfId && local?.discordId === mine ? { discordId: mine, layout: local.layout } : { discordId: mine };
        saveStored();
    }

    gateOpen = true;
    mirrorPresence();
    // Discord's favorite GIFs, which it loads only when asked, for mirroring
    Frecency().loadIfNecessary?.();
    loadStarred().catch(e => logger.error("Could not read the favorite GIFs waiting for Fluxer", e));
    scheduleGifSync();
    onReady(d);
    for (const [t, data] of held.splice(0)) onDispatch(t, data);
}

function decline() {
    declinedFor = me().id;
    held = [];
    closeFluxer();
    notify("Fluxer stays linked to the other Discord account. Restart Discord to be asked again.");
}

/** The Fluxer account was linked to another Discord account on another device: take everything from Fluxer away. */
function unlinkHere() {
    leaveVoice();
    clearVoice();
    eject([...channels.keys()], [...relationships.keys()]);
    for (const id of [...guilds.keys()]) removeGuild(id);
    setPinned([]);
    declinedFor = me().id;
    gateOpen = false;
    closeFluxer();
    notify("Your Fluxer account was linked to another Discord account, so it was unlinked from this one.");
}

/** Forgets everything from Fluxer without telling Discord, which has just forgotten it itself (another account logged in). */
function forget() {
    channels.clear();
    relationships.clear();
    presences.clear();
    guilds.clear();
    guildChannels.clear();
    readStates.clear();
    notificationSettings.clear();
    dmOverrides = {};
    pinned.clear();
    clearVoice(false);
    folders = [];
    stored = {};
    fluxerGifs = {};
    starred = {};
    favoriteIds = undefined;
}

/** Called whenever Discord's own gateway is (re)connected. */
export function onDiscordReady(instance: string, userToken: string) {
    if (!started) return start(instance, userToken);
    // Discord's client has just forgotten the call it was in
    leaveVoice();
    const mine = UserStore.getCurrentUser()?.id;
    if (declinedFor) {
        if (declinedFor === mine) return;
        declinedFor = undefined;
    } else if (!gateOpen || stored.discordId === mine) return inject();
    // Another Discord account is logged in: start over with Fluxer, which asks about the link again
    forget();
    closeFluxer();
    if (gatewayUrl) connect(gatewayUrl);
}

function onReady(d: any) {
    // Plutonium is Fluxer's subscription, which lets you use a community's emoji and stickers anywhere on Fluxer
    plutonium = (d.user?.premium_type ?? 0) > 0;
    // Relationships in READY carry no user; the accounts are in `users`
    const users = new Map<string, any>((d.users ?? []).map((u: any) => [u.id, u]));
    const dms = (d.private_channels ?? []).filter(isPrivate);
    // never one with yourself: it would show as one between your Discord account and itself
    const rels = (d.relationships ?? []).filter((r: any) => r.id !== selfId).map((r: any) => ({ ...r, user: r.user ?? users.get(r.id) })).filter((r: any) => r.user);

    // Drop what went away while disconnected, without touching what is still there (an open DM stays open)
    eject(
        [...channels.keys()].filter(id => id !== selfId && !dms.some((c: any) => c.id === id)),
        [...relationships.keys()].filter(id => !rels.some((r: any) => r.id === id))
    );
    dms.forEach(setChannel);
    // Personal Notes: a channel with the account's own ID, which Fluxer doesn't list. Discord has no such thing, so
    // it is a group chat with nobody else in it, kept out of the DM list and linked below Friends instead.
    const notes = (d.private_channels ?? []).find((c: any) => c.id === selfId);
    channels.set(selfId, {
        id: selfId, type: 3, name: "Personal Notes", icon: null, owner_id: me().id, recipients: [], flags: 0,
        last_message_id: notes?.last_message_id ?? channels.get(selfId)?.last_message_id ?? null
    });
    for (const r of rels) relationships.set(r.id, fix(r));
    presences.clear();
    for (const p of d.presences ?? []) if (p.user?.id !== selfId) presences.set(p.user.id, presence(fix(p)));
    setPinned(d.pinned_dms ?? []);
    readStates.clear();
    // by the ID as Fluxer has it: the one of Personal Notes is the account's own
    fix(d.read_states ?? []); // records their IDs
    for (const r of d.read_states ?? []) if (r.last_message_id) readStates.set(r.id, { message_id: r.last_message_id, mention_count: r.mention_count ?? 0 });
    notificationSettings.clear();
    dmOverrides = {};
    (d.user_guild_settings ?? []).forEach(setNotificationSettings); // applied as each community comes in
    inject();

    setFolders(d.user_settings?.guild_folders);
    // Members in READY carry only the ID of their user as well
    const joined = (d.guilds ?? []).filter((g: any) => !g.unavailable);
    logger.info(`Connected to Fluxer: ${dms.length} DMs, ${rels.length} relationships, ${joined.length} communities`);
    // Only the ones you left go. An unavailable one (a Fluxer outage) stays until its Guild Create, as a mid-session
    // Guild Delete with `unavailable` does; taking it out made it vanish from the server list and look left.
    for (const id of [...guilds.keys()]) if (!d.guilds?.some((g: any) => g.id === id)) removeGuild(id);
    const unavailable = (d.guilds ?? []).length - joined.length;
    if (unavailable) logger.info(`${unavailable} communities are unavailable on Fluxer for now`);
    for (const g of joined) addGuild({ ...g, members: g.members?.map((m: any) => ({ ...m, user: users.get(m.user?.id) ?? m.user })) });
}

function onDispatch(t: string, raw: any) {
    if (t === "READY") return onReady(raw);
    if (!raw) return;
    if (t === "USER_PINNED_DMS_UPDATE") return setPinned(Array.isArray(raw) ? raw : []);
    if (t === "USER_GUILD_SETTINGS_UPDATE") return setNotificationSettings(raw);
    // Your Fluxer profile or subscription changed in a Fluxer app
    if (t === "USER_UPDATE") {
        if (raw.id !== selfId) return;
        fluxerSelf = raw;
        plutonium = (raw.premium_type ?? 0) > 0;
        return addFluxerSelfUser(raw);
    }
    if (t === "USER_NOTE_UPDATE") return ids.has(raw.id) && dispatch(t, fix({ id: raw.id, note: raw.note ?? "" }));
    if (t === "USER_SETTINGS_UPDATE") {
        readPrefs(raw.synced_preferences);
        if (!raw.guild_folders) return;
        setFolders(raw.guild_folders);
        return relayout();
    }
    if (t.startsWith("FAVORITE")) {
        // a copy of a favorite GIF may have been deleted on Fluxer
        favoriteIds = undefined;
        if (Object.keys(stored.hosted ?? {}).length) scheduleGifSync();
        return favoritesChanged();
    }
    if (t === "VOICE_SERVER_UPDATE") return void onVoiceServer(raw);
    if (t === "VOICE_STATE_UPDATE") return onVoiceState(raw);
    if (t === "CALL_CREATE" || t === "CALL_UPDATE" || t === "CALL_DELETE") return onCall(t, raw);
    if (onGuildEvent(t, raw)) return;

    switch (t) {
        case "CHANNEL_CREATE":
            if (isPrivate(raw)) dispatch(t, { channel: setChannel(raw) });
            return;
        case "CHANNEL_UPDATE":
            if (channels.has(raw.id)) dispatch("CHANNEL_UPDATES", { channels: [setChannel(raw)] });
            return;
        case "CHANNEL_DELETE":
            if (channels.has(raw.id)) eject([raw.id], []);
            return;
        case "RELATIONSHIP_ADD":
        case "RELATIONSHIP_UPDATE": {
            if (raw.id === selfId) return;
            const r = fix({ ...raw, user: raw.user ?? relationships.get(raw.id)?.user });
            if (!r.user) return;
            // An accepted request: Discord's server adds the DM to the list, Fluxer's doesn't
            if (r.type === 1 && relationships.get(r.id)?.type === 3) openDm(r.id).catch(e => logger.error("Could not open the DM", e));
            relationships.set(r.id, r);
            return dispatch(t, { relationship: relationship(r), shouldNotify: true });
        }
        case "RELATIONSHIP_REMOVE":
            if (relationships.has(raw.id)) eject([], [raw.id]);
            return;
        case "PRESENCE_UPDATE": {
            const id = raw.user?.id;
            if (!ids.has(id) || id === selfId) return;
            const p = presence(fix(raw));
            presences.set(id, p);
            return dispatch("PRESENCE_UPDATES", { updates: [p] });
        }
    }

    // Everything below happens inside a bridged DM
    const channelId = raw.channel_id;
    if (!channels.has(channelId)) return;
    const d = fix(raw);

    switch (t) {
        case "MESSAGE_CREATE":
            channels.get(channelId).last_message_id = d.id;
            return dispatch(t, { channelId, message: message(d), optimistic: false, isPushNotification: false });
        case "MESSAGE_UPDATE":
            return dispatch(t, { message: message(d) });
        case "MESSAGE_DELETE":
            return dispatch(t, { id: d.id, channelId });
        case "MESSAGE_DELETE_BULK":
            return dispatch(t, { ids: d.ids, channelId });
        case "MESSAGE_REACTION_ADD":
        case "MESSAGE_REACTION_REMOVE":
            return dispatch(t, { channelId, messageId: d.message_id, userId: d.user_id, emoji: d.emoji, reactionType: 0 });
        case "MESSAGE_ACK":
            readStates.set(channelId, { message_id: d.message_id, mention_count: d.mention_count ?? 0 });
            return dispatch(t, { channelId, messageId: d.message_id, manual: d.manual, newMentionCount: d.mention_count, version: Number(d.version ?? 0) });
        case "TYPING_START":
            if (d.user_id !== me().id) dispatch(t, { channelId, userId: d.user_id });
            return;
        case "CHANNEL_PINS_UPDATE":
            return dispatch(t, { channelId, lastPinTimestamp: d.last_pin_timestamp });
        case "CHANNEL_RECIPIENT_ADD":
        case "CHANNEL_RECIPIENT_REMOVE":
            return dispatch(t, { channelId, user: d.user, nick: d.nick, isMember: true });
    }
}

// ---- Gateway ----

let ws: WebSocket | undefined;
let gatewayUrl = "";
const sendFluxer = (op: number, d: unknown) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ op, d }));
let heartbeat: ReturnType<typeof setInterval>;
let retry: ReturnType<typeof setTimeout>;
let seq: number | null = null;
let sessionId: string | null = null;
let sentPresence = "";
let presencePause: ReturnType<typeof setTimeout> | undefined;

/** Your Discord status, custom status and game, on Fluxer too */
function mirrorPresence() {
    if (!gateOpen || presencePause || ws?.readyState !== WebSocket.OPEN) return;
    const p = fluxerPresence(SelfPresenceStore.getStatus(), SelfPresenceStore.getActivities());
    const text = JSON.stringify(p);
    if (text === sentPresence) return;
    sendFluxer(3, p);
    sentPresence = text;
    // Fluxer drops what goes over 5 in 20 seconds; what changes meanwhile goes out after the pause
    presencePause = setTimeout(() => {
        presencePause = undefined;
        mirrorPresence();
    }, 5000);
}

function closeFluxer() {
    linkRun++;
    clearTimeout(retry);
    clearInterval(heartbeat);
    const sock = ws;
    ws = undefined;
    sock?.close(1000);
    seq = sessionId = null;
    gateOpen = false;
}

function connect(gateway: string) {
    gatewayUrl = gateway;
    const url = new URL(gateway);
    url.searchParams.set("v", "1");
    url.searchParams.set("encoding", "json");
    const sock = ws = new WebSocket(url);
    fluxerSockets.add(sock);
    const send = (op: number, d: unknown) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ op, d }));
    // A connection that died without closing (sleep, a network change) shows as an unanswered heartbeat
    let acked = true;
    const identify = () => {
        seq = sessionId = null;
        gateOpen = false;
        sentPresence = ""; // a new session starts with the account's saved presence
        held = [];
        clearVoice();
        send(2, {
            token,
            // flags: CHANNEL_THREADS, without which a user session gets no threads or forums
            flags: 1 << 2,
            // e2ee_capable: without it, a call whose other apps all encrypt their media refuses this session
            properties: { os: navigator.platform, browser: "Equicord GoldenGates", device: "desktop", e2ee_capable: "createEncodedStreams" in RTCRtpSender.prototype }
        });
    };

    sock.onmessage = e => {
        const { op, d, s, t } = JSON.parse(e.data);
        if (s != null) seq = s;
        switch (op) {
            case 10: // Hello
                clearInterval(heartbeat);
                acked = true;
                heartbeat = setInterval(() => {
                    if (!acked) {
                        // a dead connection may take long to report its close, so it is treated as closed now
                        const { onclose } = sock;
                        sock.onclose = null;
                        sock.close(4000); // resumable, see op 7
                        return onclose?.call(sock, new CloseEvent("close", { code: 4000 }));
                    }
                    acked = false;
                    send(1, seq);
                }, d.heartbeat_interval);
                return sessionId ? send(6, { token, session_id: sessionId, seq }) : identify();
            case 1: return send(1, seq);
            case 11: return void (acked = true);
            case 7: return sock.close(4000); // Reconnect: any code but 1000/1001 keeps the session resumable
            case 9: return identify(); // Invalid Session
            case 12: // a voice join was refused
                return hangUp(d?.code === "VOICE_P2P_CONSENT_REQUIRED" ? "This Fluxer call is peer-to-peer, which GoldenGates can't join." : `Fluxer refused the call: ${d?.message ?? d?.code}`);
            case 0:
                if (t === "READY") sessionId = d.session_id;
                try {
                    if (t === "READY") openGate(d).catch(err => logger.error("Failed to link", err));
                    else if (!gateOpen) held.push([t, d]);
                    else onDispatch(t, d);
                } catch (err) {
                    logger.error(`Failed to handle ${t}`, err);
                }
        }
    };
    sock.onclose = e => {
        if (sock !== ws) return;
        clearInterval(heartbeat);
        if (e.code === 4004) return notify("Fluxer rejected the token. Set a valid one in the plugin settings.");
        retry = setTimeout(() => connect(gateway), 5000);
    };
}

// ---- REST ----

const isFluxer = (req: any) => typeof req?.url === "string" && (
    req.url.split(/[/?]/).some((part: string) => ids.has(part))
    || (req.url === "/users/@me/channels" && !!req.body?.recipients?.length && req.body.recipients.every((id: string) => ids.has(id)))
    // A friend request to name#1234: only Fluxer's accounts have such a number
    || gateOpen && req.url === "/users/@me/relationships" && req.body?.discriminator > 0
    || fluxerInvites.has(req.url.match(/^\/invites\/([\w-]+)$/)?.[1])
    || req.url === "/oauth2/authorize" && fluxerApps.has(req.query?.client_id)
);

// ---- Group DMs ----
// A group DM lives on one platform, so its "add people" dialog only lists people of that platform, and its size limit
// is that platform's. A new group DM takes the platform of the first person picked.

let groupDmLimit = 50;
let messageLength = 2000, premiumMessageLength = 4000;
let fileSize = 25 * 1024 * 1024, premiumFileSize = 500 * 1024 * 1024;

/** The message length limit of a chat: Fluxer's in a Fluxer chat (the selected one when no channel is given), else Discord's */
export const maxMessageLength = (discordLimit: number, channelId = SelectedChannelStore.getChannelId()) =>
    isFluxerChat(channelId) ? plutonium ? premiumMessageLength : messageLength : discordLimit;

/** Fluxer's file size limit in a Fluxer chat or community (the selected chat when none is given), else undefined */
export const fluxerFileSize = (id = SelectedChannelStore.getChannelId()) =>
    isFluxerChat(id) ? plutonium ? premiumFileSize : fileSize : undefined;

export const isFluxerChat = (channelId: string) => gateOpen && ids.has(channelId);

/** The platform of the group DM the dialog is for: true for Fluxer, false for Discord, null while not yet decided */
function dialogPlatform(dialog: any): boolean | null {
    const { channel, selectedUsers } = dialog?.props ?? {};
    if (channel) return ids.has(channel.id);
    const [first] = selectedUsers ?? [];
    return first == null ? null : ids.has(first);
}

export const groupDmLimitFor = (dialog: any, discordLimit: number) => gateOpen && dialogPlatform(dialog) ? groupDmLimit : discordLimit;

export function recipientsFor<T extends { user: { id: string; }; }>(dialog: any, results: T[]) {
    const fluxer = gateOpen ? dialogPlatform(dialog) : null;
    return fluxer == null || !Array.isArray(results) ? results : results.filter(r => ids.has(r.user.id) === fluxer);
}

// ---- Your Fluxer profile ----
// Fluxer's account is shown as the Discord one, so that your messages are yours (editable, deletable). In Fluxer
// chats your messages carry your Fluxer name and avatar all the same.

let fluxerSelf: { username: string; global_name?: string | null; avatar?: string | null; } | undefined;

/** Whether the place being drawn is Fluxer's: a Fluxer community, or (in DMs) the Fluxer chat that is open */
export const inFluxer = (guildId?: string | null) => gateOpen && (guildId != null ? ids.has(guildId) : ids.has(SelectedChannelStore.getChannelId()));

/** Whether a message is yours and in a Fluxer chat */
const mineInFluxer = (userId?: string, channelId?: string) =>
    !!fluxerSelf && gateOpen && !!channelId && ids.has(channelId) && userId === UserStore.getCurrentUser()?.id;

/** The author details of a message, before they are worked out: your Fluxer name on your Fluxer messages */
export function fluxerAuthor(props: any) {
    return mineInFluxer(props?.user?.id, props?.channel?.id) ? { ...props, userName: fluxerSelf!.global_name || fluxerSelf!.username, displayNameStyles: null } : props;
}

/** ... and after: none of your Discord profile's extras (name style, server tag) */
export function fluxerAuthorResult(props: any, result: any) {
    return result && mineInFluxer(props?.user?.id, props?.channel?.id) ? { ...result, displayNameStyles: null, primaryGuild: null } : result;
}

/** Whose profile opens from a message: your Fluxer profile from your Fluxer messages */
export function displayAuthor(message: any) {
    return mineInFluxer(message?.author?.id, message?.channel_id) && UserStore.getUser(selfId) || message?.author;
}

/** Who views a profile card: your Fluxer account when the card is of it, so that it shows as your own */
export const popoutViewer = (currentUser: any, user: any) => fluxerSelf && user?.id === selfId ? user : currentUser;

/** Whether a user is your own Fluxer account */
export const isFluxerSelf = (id?: string) => !!fluxerSelf && id === selfId;

/** Discord's avatar hook: your Fluxer avatar, without your Discord avatar decoration, in Fluxer places */
export function fluxerAvatarHook(props: any) {
    if (!props || props.userId !== UserStore.getCurrentUser()?.id || !fluxerSelf || !inFluxer(props.guildId)) return props;
    const ownMemberAvatar = props.guildId != null && GuildMemberStore.getMember(props.guildId, props.userId)?.avatar;
    return { ...props, avatarDecorationOverride: null, ...(!ownMemberAvatar && { avatarOverride: fluxerSelfAvatar(256, true) }) };
}

/** Your Fluxer account as a user of its own, for its profile card */
function addFluxerSelfUser(user: any) {
    const { id, username, global_name, avatar, discriminator, banner, accent_color } = user;
    dispatch("USER_UPDATE", { user: { id, username, global_name, avatar, discriminator, banner, accent_color, bot: false, flags: 0, public_flags: 0 } });
}

// ---- Editing your Fluxer profile ----
// Discord's profile editor edits your main profile, or the one you have in a server. Your Fluxer profile is offered
// there as the profile of a server that doesn't exist, which has your Fluxer ID. What the editor loads and saves for
// that server is your Fluxer account.

/** The "server" whose profile is your Fluxer profile, once Fluxer is connected */
export const fluxerProfileId = () => fluxerSelf && gateOpen ? selfId : undefined;

/** Opens Discord's profile editor on your Fluxer profile */
export const editFluxerProfile = () => openUserProfileModal({ userId: me().id, guildId: selfId } as any);

/** The profile that Discord's profile editor has open, as it tells: a server's ID, or nothing for the main profile */
let editedProfile: string | null | undefined;
export const setEditedProfile = (guildId?: string | null) => editedProfile = guildId;
/** Whether that is your Fluxer profile. Discord's Nitro has no say in what you can change on Fluxer. */
export const editingFluxerProfile = () => !!fluxerSelf && editedProfile === selfId;

/**
 * The URL of a Fluxer user's banner, or of your Fluxer profile's banner (which the editor asks for as a server
 * banner). Discord builds these for its own CDN, which doesn't have them, and the URL would carry the Fluxer ID.
 */
export function fluxerBanner({ id, guildId, banner, canAnimate, size = 512 }: any) {
    if (!banner) return;
    const file = `${mediaFile(banner, canAnimate)}?size=${size}`;
    if (fluxerSelf && guildId === selfId) return `${media}/banners/${selfId}/${file}`;
    if (!gateOpen) return;
    // a member's banner in a Fluxer community; yours there is your Fluxer account's
    if (guildId != null) return ids.has(guildId) ? `${media}/guilds/${guildId}/users/${id === me().id ? selfId : id}/banners/${file}` : undefined;
    return ids.has(id) ? `${media}/banners/${id}/${file}` : undefined;
}

/** Your Fluxer account as a member of that server, and as its server profile */
const selfMember = (u: any) => ({
    user: { id: me().id }, roles: [], joined_at: null, flags: 0,
    nick: u.global_name ?? null, avatar: u.avatar ?? null, banner: u.banner ?? null, bio: u.bio ?? "", pronouns: u.pronouns ?? ""
});
const selfMemberProfile = (u: any) => ({
    guild_id: selfId, bio: u.bio ?? "", pronouns: u.pronouns ?? "", banner: u.banner ?? null, accent_color: u.accent_color ?? null,
    // Fluxer has one color where Discord's theme has two
    theme_colors: u.accent_color != null ? [u.accent_color, u.accent_color] : null
});

/**
 * The tabs of a full profile. A Fluxer profile has none of Discord's board, activity and wishlist, except for the activity
 * of another GoldenGates user.
 */
const DISCORD_ONLY_TABS = ["WIDGETS", "ACTIVITY", "WISHLIST"];
export function fluxerProfileTabs(tabs: any[], userId?: string, guildId?: string | null) {
    if (!gateOpen || !ids.has(userId!) && !(fluxerSelf && guildId === selfId)) return tabs;
    // your own Fluxer account has nothing in common with you either
    const own = userId === selfId;
    const active = !!userId && PresenceStore.getActivities(userId).some((a: any) => a.type !== 4);
    return tabs.filter(t => (!DISCORD_ONLY_TABS.includes(t.section) || active && t.section === "ACTIVITY") && !(own && /^MUTUAL/.test(t.section)));
}

async function selfRequest(method: string, body?: string) {
    const res = await Native.request(token, method, "/users/@me", body);
    let data: any = null;
    try {
        data = JSON.parse(res.text);
    } catch { }
    return { ok: res.status === 200 && !!data, status: res.status, headers: {}, body: data, text: res.text };
}

/** Your Discord profile "in that server": Discord's own answer, with your Fluxer account as the server's part */
async function selfProfile(original: any, req: any, callback: any) {
    const { guild_id, ...query } = req.query;
    try {
        const [res, self] = await Promise.all([original({ ...req, query }), selfRequest("GET")]);
        if (!self.ok) return settle(req, callback, { ...self, ok: false, body: discordError(self.body) });
        return settle(req, callback, { ...res, body: { ...res.body, guild_member: selfMember(self.body), guild_member_profile: selfMemberProfile(self.body) } });
    } catch (err) {
        // settle has told the callback already when it is a response
        if (err instanceof Error) callback?.({ ok: false, hasErr: true, err });
        throw err;
    }
}

/** Saves what the editor changed, which it sends in two parts: the member (name, avatar) and the server profile */
async function saveSelf(part: string, body: any) {
    const changes: Record<string, any> = {};
    for (const [from, to] of [["nick", "global_name"], ["avatar", "avatar"], ["banner", "banner"], ["bio", "bio"], ["pronouns", "pronouns"]]) {
        // an emptied field is cleared
        if (body && from in body) changes[to] = body[from] || null;
    }
    // the editor shows one theme color for it, and [null, null] when the color is reset
    if (Array.isArray(body?.theme_colors)) changes.accent_color = body.theme_colors[0] ?? null;
    const res = await selfRequest("PATCH", JSON.stringify(changes));
    if (!res.ok) return { ...res, ok: false, body: discordError(res.body) };
    fluxerSelf = res.body;
    addFluxerSelfUser(res.body);
    GuildMemberStore.emitChange();
    // the profile card of your Fluxer account has its own copy of the bio and pronouns
    fetchUserProfile(selfId, {}, false).catch(() => { });
    return { ...res, body: part === "members" ? selfMember(res.body) : selfMemberProfile(res.body) };
}

/** An image's file on Fluxer's media proxy, which animates an `a_` image unless it is asked for without the prefix */
const mediaFile = (hash: string, animate?: boolean) => animate && hash.startsWith("a_") ? `${hash}.gif` : `${hash.replace(/^a_/, "")}.webp`;

function fluxerSelfAvatar(size = 128, animate = false) {
    const hash = fluxerSelf?.avatar;
    return hash ? `${media}/avatars/${selfId}/${mediaFile(hash, animate)}?size=${size}`
        : `${staticCdn}/avatars/${BigInt(selfId) % 6n}.png`;
}

// ---- Invites and bot installs ----
// Fluxer invite links (fluxer.gg/code) are taken for invites like Discord's own: they get an invite card in messages
// and open Discord's invite dialog, which then asks Fluxer. Invites made for a Fluxer community link to fluxer.gg.
// A Fluxer bot install link (fluxer.com/oauth2/authorize?client_id=...) opens Discord's "add app" dialog, which then
// lists your Fluxer communities and installs the bot through Fluxer.

let inviteHost = "", webHost = "";
// every host a Fluxer message or channel link can have: the web app's and the one links are copied with
let webHosts: string[] = [];
const fluxerInvites = new Set<string>();
const fluxerApps = new Set<string>();

/** The code of a Fluxer invite link, or null */
export function fluxerInviteCode(link: string) {
    const url = URL.parse(link);
    if (!url || !/^https?:$/.test(url.protocol)) return null;
    const host = url.host.replace(/^www\./, "");
    const code = host === inviteHost ? url.pathname.match(/^\/([\w-]+)\/?$/)?.[1]
        : webHosts.includes(host) ? url.pathname.match(/^\/invite\/([\w-]+)\/?$/)?.[1] : undefined;
    if (!code) return null;
    fluxerInvites.add(code);
    return code;
}

/** Where an invite's link points: Fluxer's invite host for a Fluxer invite */
export const inviteHostFor = (code: string) => fluxerInvites.has(code) && inviteHost ? inviteHost : window.GLOBAL_ENV.INVITE_HOST;

const inviteToDiscord = (i: any) => {
    if (typeof i?.code === "string") fluxerInvites.add(i.code);
    return { ...i, approximate_member_count: i.member_count, approximate_presence_count: i.presence_count };
};

/**
 * The link Discord copies for a channel or message: a Fluxer one points at Fluxer's web app, which uses the same paths.
 * A discord.com link would be no use to anyone on Fluxer, and Discord's chats refuse it for naming a Fluxer ID.
 */
export function channelLink(link: string, channelId: string) {
    return isFluxerChat(channelId) && webHost ? link.replace(/^https?:\/\/[^/]+/, `https://${webHost}`) : link;
}

/**
 * Discord's message link rule (`regex` only knows discord.com): a Fluxer message or channel link is matched as if it
 * were a discord.com one, so it renders as the same channel/message pill and jumps to the message when clicked.
 */
export function matchMessageLink(regex: RegExp, text: string) {
    const host = gateOpen && webHosts.find(h => text.startsWith(`https://${h}/channels/`));
    if (!host) return regex.exec(text);
    const prefix = `https://${host}`, discord = "https://discord.com";
    const m = regex.exec(discord + text.slice(prefix.length));
    // the match has to span the original text, as the parser consumes that many characters
    if (m) m[0] = prefix + m[0].slice(discord.length);
    return m;
}

/** A link click: true when it was a Fluxer invite, message, channel or bot install link, opened in Discord */
export function openFluxerLink(href: string, event?: MouseEvent) {
    if (!gateOpen || typeof href !== "string") return false;
    const code = fluxerInviteCode(href);
    if (code) {
        event?.preventDefault();
        openInviteModal(code).catch(e => notify(`Could not open the Fluxer invite: ${e?.message ?? e}`));
        return true;
    }
    const url = URL.parse(href);
    if (!url || !webHosts.includes(url.host)) return false;
    // a message or channel link, as copied above
    const channelId = url.pathname.match(/^\/channels\/(?:@me|\d+)\/(\d+)(?:\/\d+)?\/?$/)?.[1];
    if (channelId && isFluxerChat(channelId)) {
        event?.preventDefault();
        NavigationRouter.transitionTo(url.pathname);
        return true;
    }
    if (!url.pathname.startsWith("/oauth2/authorize")) return false;
    const q = url.searchParams, clientId = q.get("client_id");
    if (!clientId || !/^\d{15,}$/.test(clientId)) return false;
    event?.preventDefault();
    fluxerApps.add(clientId);
    ids.add(clientId);
    flush().then(() => openModal(props => React.createElement(OAuth2AuthorizeModal, {
        ...props,
        clientId,
        scopes: (q.get("scope") ?? "bot").split(/[ +]/).filter(Boolean),
        permissions: BigInt(q.get("permissions") || 0),
        responseType: q.get("response_type") ?? undefined,
        redirectUri: q.get("redirect_uri") ?? undefined,
        guildId: q.get("guild_id") ?? undefined,
        disableGuildSelect: q.get("disable_guild_select") === "true",
        cancelCompletesFlow: false,
        callback: ({ location }: { location?: string; }) => location && VencordNative.native.openExternal(location)
    } as any)));
    return true;
}

/** Whether it is a Fluxer link channel (convert.ts brings them in as store channels) */
export const isLinkChannel = (c?: any) => c?.type === STORE_CHANNEL && ids.has(c.id);

const openingLinks = new Set<string>();

/** Going to a channel's page: true when it was a link channel, whose address is opened instead */
export function openLinkChannel(path: unknown) {
    const id = typeof path === "string" && path.match(/^\/channels\/\d+\/(\d+)/)?.[1];
    const channel = id ? ChannelStore.getChannel(id) as any : null;
    if (!isLinkChannel(channel)) return false;
    // link channels can lead to each other, in a circle too
    if (!channel.topic || openingLinks.has(channel.id)) return true;
    const open = () => {
        openingLinks.add(channel.id);
        try {
            clickLink({ href: channel.topic });
        } finally {
            openingLinks.delete(channel.id);
        }
    };
    if (channel.nsfw && !GuildNSFWAgreeStore.didAgree(channel.guild_id)) {
        Alerts.show({ title: "Age-restricted link", body: "This link may lead to content for adults only.", confirmText: "Continue", cancelText: "Cancel", onConfirm: open });
    } else open();
    return true;
}

// a bot's application icon is its avatar, which Fluxer keeps with the bot user
const appIcons = new Map<string, { userId: string; avatar: string | null; }>();

/** Discord's "add app" dialog asks what it is installing and where: answered from Fluxer and your communities */
async function oauthAuthorize(method: string, query: any, body: any) {
    if (method === "post") {
        const res = await Native.request(token, "POST", "/oauth2/authorize/consent", JSON.stringify({
            client_id: query.client_id, scope: query.scope, response_type: query.response_type, redirect_uri: query.redirect_uri,
            state: query.state, code_challenge: query.code_challenge, code_challenge_method: query.code_challenge_method,
            permissions: body?.permissions != null ? String(body.permissions) : undefined,
            guild_id: body?.guild_id ?? undefined, channel_id: body?.channel_id ?? undefined
        }));
        const data = res.text ? JSON.parse(res.text) : null;
        return { status: res.status, body: res.status < 300 ? { location: data?.redirect_to ?? null } : data };
    }
    const res = await Native.request(token, "GET", `/oauth2/applications/${query.client_id}/public`);
    if (res.status >= 300) return { status: res.status, body: res.text ? JSON.parse(res.text) : null };
    const app = fix(JSON.parse(res.text));
    if (app.bot) appIcons.set(app.id, { userId: app.bot.id, avatar: app.bot.avatar });
    const manageable = [...guilds.keys()].flatMap(id => {
        const g = GuildStore.getGuild(id);
        const permissions: bigint = g ? (PermissionStore as any).getGuildPermissions(g) : 0n;
        return g && (permissions & (PermissionsBits.MANAGE_GUILD | PermissionsBits.ADMINISTRATOR))
            ? [{ id, name: g.name, icon: g.icon, permissions: String(permissions), mfa_level: 0 }] : [];
    });
    await flush();
    return {
        status: 200,
        body: {
            application: {
                id: app.id, name: app.name, icon: app.icon, description: app.description ?? "", summary: "", type: null, hook: true,
                bot_public: app.bot_public, bot_require_code_grant: false, verify_key: "", flags: 0, tags: [],
                integration_types_config: { 0: {} }
            },
            bot: app.bot && { ...app.bot, bot: true },
            user: me(),
            guilds: manageable,
            authorized: false,
            redirect_uri: query.redirect_uri ?? null
        }
    };
}

// Discord uploads a file to cloud storage first and then names it in the message. Fluxer does the same, in parts for a
// large file, but its upload URLs only work from the main process. So Discord is given an address of ours for each file.
// An instance with upload URLs turned off gives no plan: there the file is set aside and the message request carries it.
const UPLOAD = "https://golden-gates.invalid/";
interface Upload {
    channelId: string;
    file?: File;
    plan?: { upload_filename: string; file_size: number; content_type: string; upload_url?: string; upload_id?: string; part_size?: number; parts?: { upload_url: string; }[]; };
    completed?: boolean;
}
const uploads = new Map<string, Upload>();

/** A request about uploads, sent again when Fluxer's rate limit (10 per 10 seconds in a channel) refuses it */
async function uploadRequest(channelId: string, action: "" | "/complete" | "/abort", body: object) {
    for (let attempt = 1; ; attempt++) {
        const { status, text } = await Native.request(token, "POST", `/channels/${channelId}/attachments${action}`, JSON.stringify(body));
        let data: any = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch { }
        if (status !== 429 || attempt === 5) return { ok: status >= 200 && status < 300, status, headers: {}, body: data, text };
        await new Promise(resolve => setTimeout(resolve, (Number(data?.retry_after) || 1) * 1000));
    }
}

async function uploadFile(key: string, { body: file, signal, onRequestProgress }: any) {
    const upload = uploads.get(key);
    if (!upload || !file) throw new Error("Unknown upload");
    const { plan } = upload;
    if (!plan) return void (upload.file = file);

    const parts = plan.parts ?? [{ upload_url: plan.upload_url! }];
    const partSize = plan.part_size ?? file.size;
    let next = 0, loaded = 0;
    const work = async () => {
        while (next < parts.length) {
            if (signal?.aborted) throw new Error("Upload cancelled");
            const i = next++;
            const part: Blob = file.slice(i * partSize, (i + 1) * partSize);
            await Native.uploadPart(parts[i].upload_url, plan.content_type, new Uint8Array(await part.arrayBuffer()));
            onRequestProgress?.({ loaded: loaded += part.size, total: file.size });
        }
    };
    try {
        await Promise.all([work(), work(), work(), work()]);
    } catch (cause) {
        next = parts.length;
        dropUpload(key);
        // Discord starts over by itself when an error's text mentions the network, but the upload is gone by then
        throw new Error("Could not upload the file to Fluxer", { cause });
    }
}

function dropUpload(key: string) {
    const upload = uploads.get(key);
    uploads.delete(key);
    if (upload?.plan?.upload_id && !upload.completed) {
        const { upload_filename, upload_id } = upload.plan;
        uploadRequest(upload.channelId, "/abort", { uploads: [{ upload_filename, upload_id }] }).catch(() => { });
    }
}

// Community objects that need Discord's extra fields, by the path they come from
const RESPONSES: [RegExp, (body: any, path: string) => any][] = [
    [/^\/guilds\/\d+\/roles(\/\d+)?$/, role],
    [/^\/guilds\/\d+\/emojis(\/\d+)?$/, emoji],
    [/^\/guilds\/\d+\/stickers(\/\d+)?$/, (s, path) => sticker(s, path.split("/")[2])],
    [/^\/guilds\/\d+\/members(\/|$)/, member],
    [/^\/stickers\/\d+$/, s => sticker(s, s.guild_id)],
    [/^\/(invites\/[\w-]+|channels\/\d+\/invites|guilds\/\d+\/invites)$/, inviteToDiscord],
    [/^\/users\/@me\/guilds\/\d+\/settings$/, guildSettings],
    // Discord drops a note whose answer doesn't name the user it is about
    [/^\/users\/@me\/notes\/\d+$/, (b, path) => ({ note_user_id: path.split("/").pop(), ...b })],
    [/^\/users\/\d+\/relationships$/, b => b.mutual_friends ?? []],
    // Thread lists, forum search and the first messages of forum posts
    [/^\/(channels\/\d+(\/users\/@me)?\/threads\/.+|guilds\/\d+\/threads\/active)$/, b => ({ first_messages: [], ...b, threads: b.threads ?? [], members: b.members ?? [] })],
    [/^\/channels\/\d+\/post-data$/, b => ({
        ...b,
        threads: Object.fromEntries(Object.entries<any>(b.threads ?? {}).map(([id, post]) => [id, { ...post, first_message: message(post.first_message), owner: member(post.owner) }]))
    })]
];

const DM_SETTINGS = "/users/@me/guilds/@me/settings";

// Discord saves only the channels, and the fields of them, that changed. Fluxer replaces every override with the map it
// is sent, each one whole, so the rest comes from `current`: the overrides as they are now.
function allOverrides(current: Record<string, any>, changed: Record<string, any>) {
    const whole = ({ collapsed, message_notifications, muted, mute_config }: any = {}, more: any = {}) =>
        ({ collapsed: collapsed ?? false, message_notifications: message_notifications ?? 3, muted: muted ?? false, mute_config: mute_config ?? null, ...more });
    return Object.fromEntries([...new Set([...Object.keys(current), ...Object.keys(changed)])].map(id => [id, whole(current[id], changed[id])]));
}

/**
 * Discord saves the notification settings of every DM in one request. The Fluxer DMs in it go to Fluxer: the
 * favorite flag as a pin or unpin, anything else (muting, ...) as the same settings on Fluxer's side.
 * Returns what is left for Discord.
 */
function saveDmSettings(body: any) {
    const all = Object.entries<any>(body.channel_overrides ?? {});
    const failed = (e: unknown) => logger.error("Failed to save DM settings to Fluxer", e);
    const changed: Record<string, any> = {};
    for (const [id, { flags, ...rest }] of all.filter(([id]) => ids.has(id))) {
        const pin = typeof flags === "number" ? (flags & FAVORITED) !== 0 : pinned.has(id);
        if (pin !== pinned.has(id)) {
            pin ? pinned.add(id) : pinned.delete(id);
            Native.request(token, pin ? "PUT" : "DELETE", `/users/@me/channels/${id}/pin`).catch(failed);
        }
        if (Object.keys(rest).length) changed[id] = rest;
    }
    if (Object.keys(changed).length) {
        dmOverrides = allOverrides(dmOverrides, changed);
        Native.request(token, "PATCH", DM_SETTINGS, JSON.stringify({ channel_overrides: dmOverrides })).catch(failed);
    }
    return { ...body, channel_overrides: Object.fromEntries(all.filter(([id]) => !ids.has(id))) };
}

/**
 * Discord's synced settings record what you use, Fluxer channels and emoji included (frecency). The whole save
 * would be refused for the Fluxer IDs in it, so they are taken out: map entries keyed by one, and list items that are
 * one. Returns null when that isn't enough, and the guard refuses the save as before.
 */
function scrubSettings(type: number, base64: string) {
    const creators = (UserSettingsActionCreators as any)[type === 1 ? "PreloadedUserSettingsActionCreators" : "FrecencyUserSettingsActionCreators"];
    const Proto = creators?.ProtoClass;
    if (!Proto) return null;
    const scrub = (v: any): any => {
        if (Array.isArray(v)) return v.filter(x => !(typeof x === "string" && ids.has(x))).map(scrub);
        if (!v || typeof v !== "object" || ArrayBuffer.isView(v)) return v;
        for (const key of Object.keys(v)) {
            if (ids.has(key)) delete v[key];
            else v[key] = scrub(v[key]);
        }
        return v;
    };
    const settings = scrub(Proto.fromBinary(Uint8Array.from(atob(base64), c => c.charCodeAt(0))));
    const out = btoa(latin1(Proto.toBinary(settings)));
    return leaks(out) ? null : out;
}

// Mirrors Discord's own request function: resolves with the response, rejects with it when the status is an error
async function request(method: string, req: any, callback?: (res: any) => void) {
    const mine = me().id;
    const toFluxer = (s: string) => s.replaceAll(mine, selfId);
    const path = toFluxer(req.url)
        // Discord escapes "@me" in the addresses it builds, and Fluxer only knows it unescaped
        .replaceAll("%40me", "@me")
        // Fluxer pins and unpins at /channels/:id/pins/:message
        .replace(/^(\/channels\/\d+)\/messages(\/pins\/\d+)$/, "$1$2")
        // Discord puts the reaction's type between the emoji and the user when removing one (.../reactions/:emoji/0/@me),
        // which Fluxer doesn't have
        .replace(/^(\/channels\/\d+\/messages\/\d+\/reactions\/[^/]+)\/\d\/([^/]+)$/, "$1/$2");
    // Discord previews a server it thinks you're not in (PUT .../members/@me?lurker=true) and stops previewing with a
    // leave marked `lurking`. On Fluxer that leave is a real one, so neither goes out.
    if (method === "put" && /^\/guilds\/\d+\/members\/@me$/.test(path)) {
        return settle(req, callback, { ok: false, status: 404, headers: {}, text: "", body: { code: 10004, message: "Unknown Guild" } });
    }
    if (method === "del" && /^\/users\/@me\/guilds\/\d+$/.test(path) && req.body?.lurking) {
        return settle(req, callback, { ok: true, status: 204, headers: {}, body: null, text: "" });
    }
    const query = typeof req.query === "string" ? req.query
        : new URLSearchParams(Object.entries(req.query ?? {}).filter(([, v]) => v != null) as [string, string][]).toString();
    let { body } = req;
    // Discord searches with GET .../messages/search, Fluxer with one POST for guilds and channels alike
    const search = method === "get" && path.match(/^\/(guilds|channels)\/(\d+)\/messages\/search(?:\?(.*))?$/);
    if (search) {
        // a list filter (author_id, has, ...) counts once per item
        const filters = new URLSearchParams(search[3]);
        for (const [k, v] of typeof req.query === "string" ? new URLSearchParams(req.query) : Object.entries(req.query ?? {})) {
            for (const x of [v].flat()) if (x != null) filters.append(k, String(x));
        }
        body = searchQuery(search[1] as "guilds" | "channels", search[2], filters);
    }
    if (path === "/users/@me/channels" && body?.recipients?.length === 1) body = { recipient_id: body.recipients[0] };
    // A forward from a DM names guild_id null, which Fluxer refuses: it only takes an ID or nothing
    if (body?.message_reference?.guild_id === null) body = { ...body, message_reference: { ...body.message_reference, guild_id: undefined } };
    const reorder = method === "patch" && Array.isArray(body) && path.match(/^\/guilds\/(\d+)\/channels$/)?.[1];
    if (reorder) body = channelMoves(Object.values(ChannelStore.getMutableGuildChannelsForGuild(reorder)) as any[], body);
    const createsChannel = method === "post" && /^\/guilds\/\d+\/channels$/.test(path);
    if (createsChannel ? body?.type === STORE_CHANNEL : method === "patch" && isLinkChannel(ChannelStore.getChannel(path.match(/^\/channels\/(\d+)$/)?.[1]!))) {
        body = linkChannelBody(body);
    }
    if (path === "/users/@me/relationships") body = { username: body.username, discriminator: body.discriminator };
    // Discord sends and accepts a friend request with PUT, which on Fluxer only accepts one (and blocks). POST does both.
    const befriend = method === "put" && /^\/users\/@me\/relationships\/\d+$/.test(path) && body?.type !== 2;
    if (befriend) body = {};
    // Fluxer invites last at most 7 days (or forever, 0). Discord offers 30 days, which Fluxer refuses.
    if (method === "post" && /^\/channels\/\d+\/invites$/.test(path) && body?.max_age > 604800) body = { ...body, max_age: 604800 };
    // Accepting an invite: Discord sends its own session details, which mean nothing to Fluxer
    if (method === "post" && /^\/invites\/[\w-]+$/.test(path)) body = {};
    // Ringing: "everyone" (or, to stop ringing, "me") is no list at all on Fluxer, and null on Discord
    if (method === "post" && /^\/channels\/\d+\/call\/(ring|stop-ringing)$/.test(path)) body = body?.recipients ? { recipients: body.recipients } : {};
    // Your Fluxer profile card is open as another user's, but befriending or blocking yourself makes no sense
    if (path === `/users/@me/relationships/${selfId}`) {
        return settle(req, callback, { ok: false, status: 400, headers: {}, body: { code: 0, message: "That's your own Fluxer account." }, text: "" });
    }
    const selfPart = method === "patch" && path.match(/^\/guilds\/(\d+)\/(members|profile)\/(?:@|%40)me$/);
    if (selfPart && selfPart[1] === selfId) return settle(req, callback, await saveSelf(selfPart[2], body));
    // Fluxer has no server profile, which Server Settings opens on. It is made from the community; edits to it are
    // saved to the community itself (PATCH /guilds/:id).
    const profileOf = method === "get" && path.match(/^\/guilds\/(\d+)\/profile$/)?.[1];
    const g = profileOf && GuildStore.getGuild(profileOf);
    if (g) {
        return settle(req, callback, {
            ok: true, status: 200, headers: {}, text: "", body: {
                id: g.id, name: g.name, description: g.description ?? "", icon_hash: g.icon, custom_banner_hash: null,
                member_count: GuildMemberCountStore.getMemberCount(g.id) ?? 0, online_count: 0, visibility: 0, traits: [],
                features: [...g.features], premium_tier: g.premiumTier, premium_subscription_count: g.premiumSubscriberCount ?? 0
            }
        });
    }
    if (path === "/oauth2/authorize") {
        const res = await oauthAuthorize(method, req.query ?? {}, body).catch(e => ({ status: 500, body: { message: String(e) } }));
        return settle(req, callback, { ok: res.status < 300, status: res.status, headers: {}, body: res.body, text: "" });
    }

    // The notification settings of a community's channels
    const settingsOf = path.match(/^\/users\/@me\/guilds\/(\d+)\/settings$/)?.[1];
    if (method === "patch" && settingsOf && body?.channel_overrides) {
        body = { ...body, channel_overrides: allOverrides((UserGuildSettingsStore as any).getChannelOverrides(settingsOf) ?? {}, body.channel_overrides) };
    }

    // Discord asks where to upload each file. It is told a place that the `put` wrapper below answers.
    const uploadsTo = method === "post" && path.match(/^\/channels\/(\d+)\/attachments$/)?.[1];
    if (uploadsTo) {
        const planned = await uploadRequest(uploadsTo, "", {
            attachments: (body?.files ?? []).map((f: any, id: number) => ({ id, filename: f.filename, file_size: f.file_size, content_type: f.original_content_type || "application/octet-stream" }))
        });
        if (!planned.ok && planned.body?.code !== "FEATURE_TEMPORARILY_DISABLED") return settle(req, callback, { ...planned, body: discordError(planned.body) });
        const attachments = (body?.files ?? []).map((f: any, i: number) => {
            const key = crypto.randomUUID();
            uploads.set(key, { channelId: uploadsTo, plan: planned.ok ? planned.body.attachments[i] : undefined });
            return { id: f.id, upload_url: UPLOAD + key, upload_filename: key };
        });
        return settle(req, callback, { ok: true, status: 200, headers: {}, body: { attachments }, text: "" });
    }

    // A message that names uploads gets Fluxer's names for them; files that were set aside go along as multipart parts
    const files: { field: string; name: string; type: string; bytes: Uint8Array; }[] = [];
    const sent: string[] = [];
    const takeFiles = async (holder: any) => {
        if (!Array.isArray(holder?.attachments)) return holder;
        const attachments = [...holder.attachments];
        for (const [i, a] of attachments.entries()) {
            const upload = uploads.get(a.uploaded_filename);
            if (!upload) continue;
            sent.push(a.uploaded_filename);
            // Discord marks a spoiler with is_spoiler (or a SPOILER_ file name), Fluxer with flag 8 (IS_SPOILER)
            const flags = a.is_spoiler || a.filename?.startsWith("SPOILER_") ? 8 : undefined;
            const { file, plan } = upload;
            if (plan) {
                attachments[i] = { id: a.id, filename: a.filename, description: a.description, flags, upload_filename: plan.upload_filename, file_size: plan.file_size, content_type: plan.content_type };
                continue;
            }
            if (!file) continue;
            files.push({ field: `files[${a.id}]`, name: a.filename, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
            attachments[i] = { id: a.id, filename: a.filename, description: a.description, content_type: file.type || undefined, flags };
        }
        return { ...holder, attachments };
    };
    body = await takeFiles(body);
    // A new forum post carries its first message, and that message its files
    if (body?.message) body = { ...body, message: await takeFiles(body.message) };

    // Files uploaded in parts are put together, in one request for the whole message because of the rate limit
    const inParts = sent.map(key => uploads.get(key)!).filter(u => u.plan?.upload_id && !u.completed);
    if (inParts.length) {
        const done = await uploadRequest(inParts[0].channelId, "/complete", {
            uploads: inParts.map(({ plan }) => ({ upload_filename: plan!.upload_filename, upload_id: plan!.upload_id }))
        });
        if (!done.ok) return settle(req, callback, { ...done, body: discordError(done.body) });
        // not again when the message itself fails and is retried
        for (const u of inParts) u.completed = true;
    }

    // Discord lists mutual friends on their own, Fluxer in the profile
    const mutualOf = method === "get" && path.match(/^\/users\/(\d+)\/relationships$/)?.[1];

    let res: any;
    try {
        const { status, text } = await Native.request(
            token,
            befriend || search ? "POST" : method === "del" ? "DELETE" : method.toUpperCase(),
            search ? "/search/messages" : mutualOf ? `/users/${mutualOf}/profile?with_mutual_friends=true` : query ? `${path}?${query}` : path,
            body == null ? undefined : toFluxer(JSON.stringify(body)),
            files
        );
        let data: any = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch { }
        // Your own Fluxer profile is shown as itself, not as your Discord account
        const ownProfile = path.startsWith(`/users/${selfId}/profile`);
        const converted = ownProfile ? convert(data, { self: "", mine: me(), isDiscord: () => false }) : fix(data);
        const ok = status >= 200 && status < 300;
        res = { ok, status, headers: {}, body: ok ? shape(converted) : discordError(converted), text };
        if (ok && search) Object.assign(res, searchResult(converted));
        const finish = res.ok && RESPONSES.find(([route]) => route.test(path))?.[1];
        if (finish) res.body = Array.isArray(res.body) ? res.body.map(x => finish(x, path)) : res.body && finish(res.body, path);
    } catch (err) {
        callback?.({ ok: false, hasErr: true, err });
        throw err;
    }

    // Discord reads body.token from a message ACK and throws on Fluxer's empty 204
    if (res.status === 204 && path.endsWith("/ack")) Object.assign(res, { status: 200, body: { token: null } });
    // Kept until the send worked, so that a retry still has its files
    if (res.ok) for (const key of sent) uploads.delete(key);
    // Discord's create channel dialog only closes on 201, and Fluxer answers 200
    if (res.ok && createsChannel) res.status = 201;
    // A DM that was just opened: later requests for it must come here too
    if (res.ok && path === "/users/@me/channels" && res.body?.id) setChannel(res.body);

    await flush();
    return settle(req, callback, res);
}

function settle(req: any, callback: ((res: any) => void) | undefined, res: any) {
    callback?.({ hasErr: false, ...res });
    if (res.ok) return res;
    throw req.rejectWithError ? Object.assign(new Error(res.body?.message ?? `HTTP ${res.status}`), res) : res;
}

// What Discord's client asks Discord about a Fluxer community or user that only Discord has (power-ups, app identities,
// the activity feed, ...). Fluxer answers 404 and the guard refuses the rest, errors nothing catches (and the activity
// feed asks again and again), so they get the answer Discord gives for a server or user without any.
const DISCORD_ONLY: [string, RegExp, unknown][] = [
    ["get", /^\/guilds\/\d+\/(powerups|entitlements|integrations)$/, []],
    ["post", /^\/guilds\/\d+\/migrate-command-scope$/, {}],
    ["get", /^\/store\/published-listings\/skus$/, []],
    ["get", /^\/content-inventory\/users\/\d+\/outbox$/, { entries: [] }],
    ["get", /^\/users\/\d+\/application-identities$/, { identities: [] }],
    ["get", /^\/streams\/[^/]+\/preview$/, { url: null }]
];

// A request for Discord that names a Fluxer ID outside its path (muting a Fluxer DM, synced settings, ...) is answered
// here. The main process would cancel it anyway, but Discord retries what looks like a network error.
const refuse = async (req: any, callback: any) => settle(req, callback, {
    ok: false, status: 400, headers: {}, text: "", body: { code: 0, message: "GoldenGates: this would send a Fluxer ID to Discord" }
});

const originals: Record<string, any> = {};

function patch(target: any, name: string, wrap: (original: any) => any) {
    originals[name] = [target, target[name]];
    target[name] = wrap(target[name]);
}

function patchDiscord() {
    for (const method of ["get", "post", "put", "patch", "del"]) {
        patch(RestAPI, method, original => (req: any, callback: any) => {
            let r = typeof req === "string" ? { url: req } : req;
            // The upload itself, and its cancellation when the file is removed before sending
            const upload = typeof r.url === "string" && r.url.split("/").pop();
            if (method === "put" && r.url.startsWith?.(UPLOAD)) {
                return uploadFile(upload, r).then(() => settle(r, callback, { ok: true, status: 200, headers: {}, body: null, text: "" }));
            }
            if (method === "del" && uploads.has(upload)) {
                dropUpload(upload);
                return Promise.resolve().then(() => settle(r, callback, { ok: true, status: 204, headers: {}, body: null, text: "" }));
            }
            // Discord escapes the "@me" in this address
            if (method === "patch" && typeof r.url === "string" && r.url.replace("%40", "@") === DM_SETTINGS && r.body?.channel_overrides) {
                const { channel_overrides, ...other } = saveDmSettings(r.body);
                // Nothing left that concerns Discord
                if (!Object.keys(channel_overrides).length && !Object.keys(other).length) {
                    return Promise.resolve().then(() => settle(r, callback, { ok: true, status: 200, headers: {}, body: {}, text: "" }));
                }
                req = r = { ...r, body: { ...other, channel_overrides } };
            }
            const settingsType = method === "patch" && typeof r.url === "string" ? r.url.match(/^\/users\/@me\/settings-proto\/(\d+)$/)?.[1] : undefined;
            if (settingsType && typeof r.body?.settings === "string" && leaks(r.body.settings)) {
                try {
                    const settings = scrubSettings(Number(settingsType), r.body.settings);
                    if (settings) req = r = { ...r, body: { ...r.body, settings } };
                } catch (e) {
                    logger.error("Could not take the Fluxer IDs out of Discord's settings", e);
                }
            }
            // Discord has its servers scan the media of new messages for explicit content, and nothing catches the
            // error when that fails. Fluxer has no such scan, so for Fluxer messages nothing is asked.
            if (method === "patch" && typeof r.url === "string" && r.url.endsWith("/explicit-media")) {
                const messages = r.body?.messages?.filter((m: any) => !ids.has(m.channel_id));
                if (ids.has(r.url.split("/")[2]) || messages?.length === 0) {
                    return Promise.resolve().then(() => settle(r, callback, { ok: true, status: 204, headers: {}, body: null, text: "" }));
                }
                if (messages) req = r = { ...r, body: { ...r.body, messages } };
            }
            // Discord asks which quest to show, naming the servers on screen in the address. Refusing that leaves an
            // error nobody catches every few seconds, so it goes out without the Fluxer servers.
            if (method === "get" && typeof r.url === "string" && r.url.startsWith("/quests/decision?")) {
                const [path, query] = r.url.split("?");
                req = r = { ...r, url: `${path}?${new URLSearchParams([...new URLSearchParams(query)].filter(([, value]) => !ids.has(value)))}` };
            }
            if (method === "get" && fluxerSelf && r.url === `/users/${me().id}/profile` && r.query?.guild_id === selfId) return selfProfile(original, r, callback);
            // A Discord profile (yours, or of someone Bifröst relayed) opened in a Fluxer community: Discord's answer without the community
            const profileOf = method === "get" && typeof r.url === "string" && r.url.match(/^\/users\/(\d+)\/profile$/)?.[1];
            if (profileOf && !ids.has(profileOf) && ids.has(r.query?.guild_id)) {
                const { guild_id, ...query } = r.query;
                req = r = { ...r, query };
            }
            const soundIn = method === "post" && typeof r.url === "string" && r.url.match(/^\/channels\/(\d+)\/send-soundboard-sound$/)?.[1];
            if (soundIn && ids.has(soundIn)) {
                return sendSound(soundIn, r.body.sound_id)
                    .catch(e => notify(`Could not play the sound: ${e?.message ?? e}`))
                    .then(() => settle(r, callback, { ok: true, status: 204, headers: {}, body: null, text: "" }));
            }
            const discordOnly = typeof r.url === "string" && leaksJson([r.url, r.query])
                && DISCORD_ONLY.find(([m, route]) => m === method && route.test(r.url.split("?")[0]));
            if (discordOnly) return Promise.resolve().then(() => settle(r, callback, { ok: true, status: 200, headers: {}, body: structuredClone(discordOnly[2]), text: "" }));
            if (isFluxer(r)) return request(method, r, callback);
            return leaksJson([r.url, r.query, r.body, r.headers]) ? refuse(r, callback) : original(req, callback);
        });
    }

    // Discord's forward dialog sends with _sendMessage directly, past the chat bar's send listeners
    patch(MessageActions, "_sendMessage", original => function (this: any, channelId: string, _message: any, options: any) {
        const reference = options?.messageReference;
        if (reference?.type !== FORWARD || ids.has(reference.channel_id) === ids.has(channelId)) return original.apply(this, arguments);
        return forwardAcross(channelId, reference).catch(e => {
            logger.error("Could not forward the message to the other platform", e);
            notify(`Could not forward the message: ${e?.message ?? e}`);
        });
    });

    // What Discord's client tells its gateway about a community (which channels are on screen, whose member list it
    // wants) goes to Fluxer's gateway. Anything else that names a Fluxer ID is dropped.
    patch(GatewayConnectionStore.getSocket(), "send", original => function (this: any, op: number, d: any) {
        if (op === 4) d = voiceToFluxer(d); // Voice State Update
        // Stream Create, Delete and Watch for a Fluxer call
        else if (op === 18 && ids.has(d.channel_id)) return void startShare();
        else if ((op === 19 || op === 20) && ids.has(streamParts(String(d.stream_key)).channelId)) return op === 19 ? endStream(d.stream_key) : watchStream(d.stream_key);
        if (!leaksJson(d)) return original.call(this, op, d);
        const toFluxer = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(me().id, selfId));

        if (op === 37) { // Guild Subscriptions Bulk
            const all = Object.entries<any>(d.subscriptions ?? {});
            const mine = all.filter(([id]) => guilds.has(id));
            const theirs = Object.fromEntries(all.filter(([id]) => !guilds.has(id)));
            if (mine.length) sendFluxer(14, toFluxer({ subscriptions: Object.fromEntries(mine.map(([id, s]) => [id, subscription(s)])) }));
            if (Object.keys(theirs).length && !leaksJson(theirs)) original.call(this, op, { subscriptions: theirs });
        } else if (op === 14 && guilds.has(d.guild_id)) { // Lazy Request, the older form of the above
            sendFluxer(14, toFluxer({ subscriptions: { [d.guild_id]: subscription(d) } }));
        } else if (op === 31) { // Request Soundboard Sounds
            // Discord's client waits for the sounds of every server it asks for: the Fluxer ones have none
            const [mine, theirs] = [true, false].map(fluxer => d.guild_ids.filter((id: string) => ids.has(id) === fluxer));
            dispatch("SOUNDBOARD_SOUNDS_RECEIVED", { updates: mine.map((guildId: string) => ({ guildId, sounds: [] })) });
            if (theirs.length) original.call(this, op, { guild_ids: theirs });
        } else if (op === 28 && guilds.has(d.guild_id)) { // Request Forum Unreads, the same on both sides
            sendFluxer(28, toFluxer(d));
        } else if (op === 8 && [d.guild_id].flat().every((id: string) => guilds.has(id))) { // Request Guild Members
            sendFluxer(8, toFluxer({
                query: d.query ?? "", limit: d.limit ?? 0, presences: !!d.presences,
                ...(Array.isArray(d.guild_id) ? { guild_ids: d.guild_id } : { guild_id: d.guild_id }),
                ...(d.user_ids != null && { user_ids: [d.user_ids].flat() }),
                ...(d.nonce != null && { nonce: String(d.nonce).slice(0, 32) })
            }));
        }
    });

    // Discord builds its server list from the folders in its synced settings. What it reads there is the layout kept
    // on Fluxer, which may mix servers of both, or else its own folders followed by Fluxer's.
    patch(UserSettingsProtoStore, "getGuildFolders", original => function (this: any) {
        const layout = stored.discordId === UserStore.getCurrentUser()?.id ? stored.layout : undefined;
        return (layout ?? [...original.call(this) ?? [], ...folders]).map(({ fluxerFolderId, ...e }) => e);
    });

    // Personal Notes has its own link, so it is left out of the DM list
    let listed: string[] = [], shown: string[] = [];
    patch(PrivateChannelSortStore, "getPrivateChannelIds", original => function (this: any) {
        const all: string[] = original.call(this);
        // the same array for the same list, so that nothing redraws without a change
        if (all !== listed) [listed, shown] = [all, all.includes(selfId) ? all.filter(id => id !== selfId) : all];
        return shown;
    });

    // Your avatar in Fluxer places is your Fluxer one, unless the community has one of its own for you
    patch(Object.getPrototypeOf(UserStore.getCurrentUser()), "getAvatarURL", original => function (this: any, guildId?: string | null, size?: number, animate?: boolean) {
        return this.id === UserStore.getCurrentUser()?.id && fluxerSelf && inFluxer(guildId) && !this.guildMemberAvatars?.[guildId!]
            ? fluxerSelfAvatar(size, animate)
            : original.apply(this, arguments);
    });

    // A sound goes out with your microphone, so in a Fluxer channel who may speak may use the soundboard. Fluxer has its
    // soundboard off, and nobody was given Discord's permissions for it.
    patch(PermissionStore, "can", original => function (this: any, permission: bigint, context: any, ...rest: any[]) {
        const sound = permission === PermissionsBits.USE_SOUNDBOARD || permission === PermissionsBits.USE_EXTERNAL_SOUNDS;
        return original.call(this, sound && ids.has(context?.id) ? PermissionsBits.SPEAK : permission, context, ...rest);
    });

    // Your Fluxer account has no presence of its own here, so its profile card shows your status
    patch(PresenceStore, "getStatus", original => function (this: any, userId: string, ...rest: any[]) {
        return original.call(this, fluxerSelf && userId === selfId ? UserStore.getCurrentUser()?.id : userId, ...rest);
    });

    // You as a member of the server that stands for your Fluxer profile in the profile editor
    patch(GuildMemberStore, "getTrueMember", original => function (this: any, guildId: string, userId: string) {
        return fluxerSelf && guildId === selfId && userId === UserStore.getCurrentUser()?.id
            ? { userId, guildId, nick: fluxerSelf.global_name ?? null, avatar: fluxerSelf.avatar ?? null, banner: (fluxerSelf as any).banner ?? null, roles: [], joinedAt: null, flags: 0 }
            : original.call(this, guildId, userId);
    });

    // Fluxer's media proxy serves Discord's CDN paths, except that group DM icons live with guild icons
    patch(IconUtils, "getUserAvatarURL", original => (user: any, animated?: boolean, size = 128, ...rest: any[]) =>
        !ids.has(user?.id) ? original(user, animated, size, ...rest)
            : user.avatar ? `${media}/avatars/${user.id}/${mediaFile(user.avatar, animated)}?size=${size}`
                // Fluxer's six default avatars, not Discord's
                : `${staticCdn}/avatars/${BigInt(user.id) % 6n}.png`);
    patch(IconUtils, "getChannelIconURL", original => (c: any) =>
        c?.icon && ids.has(c.id) ? `${media}/icons/${c.id}/${mediaFile(c.icon)}?size=${c.size ?? 128}` : original(c));
    patch(IconUtils, "getGuildIconURL", original => (g: any) =>
        g?.icon && ids.has(g.id) ? `${media}/icons/${g.id}/${mediaFile(g.icon, g.canAnimate)}?size=${g.size ?? 128}` : original(g));
    patch(IconUtils, "getGuildBannerURL", original => (g: any, animated?: boolean) =>
        g?.banner && ids.has(g.id) ? `${media}/banners/${g.id}/${mediaFile(g.banner, animated)}?size=512` : original(g, animated));
    patch(IconUtils, "getGuildMemberAvatarURLSimple", original => (m: any) =>
        m?.avatar && ids.has(m.guildId)
            // your Fluxer profile, edited as a server profile, has your account's avatar
            ? `${media}/${m.guildId === selfId ? `avatars/${selfId}` : `guilds/${m.guildId}/users/${m.userId === me().id ? selfId : m.userId}/avatars`}/${mediaFile(m.avatar, m.canAnimate)}?size=${m.size ?? 128}`
            : original(m));
    patch(IconUtils, "getApplicationIconURL", original => (a: any) => {
        const icon = appIcons.get(a?.id);
        return icon?.avatar ? `${media}/avatars/${icon.userId}/${icon.avatar}.webp?size=${a.size ?? 64}` : original(a);
    });
    patch(IconUtils, "getEmojiURL", original => (e: any) =>
        // Fluxer's media proxy only animates an emoji when asked to
        ids.has(e?.id) ? `${media}/emojis/${e.id}.${e.animated ? "gif?animated=true&" : "webp?"}size=${e.size ?? 48}` : original(e));
}

/** Where a Fluxer role's icon image is, or null for a Discord role. `size` is in CSS pixels. */
export const roleIconUrl = (r: any, size?: number) => !ids.has(r?.id) || !r.icon || r.icon.startsWith("data:") ? null
    : `${media}/role-icons/${r.id}/${r.icon}.webp?size=${Math.round((size ?? 64) * devicePixelRatio)}`;

/** Where a Fluxer sticker's image is, or null for one of Discord's. An animated one stays a GIF only when asked to. */
export const stickerUrl = (s: any, { isPreview = false, size = 160 } = {}) => !ids.has(s?.id) ? null
    : `${media}/stickers/${s.id}.${s.format_type === 4 && !isPreview ? "gif?animated=true&" : "webp?"}size=${size}`;

// ---- Favorite GIFs ----

// Favorite GIFs are mirrored: what is added or removed on one platform is added or removed on the other, so both
// pickers list the same GIFs in the same order. The list of the last mirroring is kept in our settings on Fluxer.
// GIFs whose address names Fluxer (Fluxer attachments) can't go to Discord; the picker shows them all the same.
// A favorite hosted on Discord is on Fluxer as a copy in its saved media, and not in Fluxer's list of favorite GIFs:
// Fluxer makes a favorite of every entry of that list, so the copy would be there twice.
const gifListeners = new Set<() => void>();
let gifVersion = 0;
function redrawGifs() {
    gifVersion++;
    gifListeners.forEach(f => f());
}
function gifsChanged() {
    redrawGifs();
    scheduleGifSync();
}
/** For React: redraws whatever calls it when Fluxer's favorites change */
export const subscribeGifs = (f: () => void) => (gifListeners.add(f), () => void gifListeners.delete(f));
export const gifSnapshot = () => gifVersion;

const Frecency = () => (UserSettingsActionCreators as any).FrecencyUserSettingsActionCreators;
const discordGifs = (): Record<string, FavoriteGif> => (UserSettingsProtoStore as any).frecencyWithoutFetchingLatest?.favoriteGifs?.gifs ?? {};

const fluxerHosts = () => [media, staticCdn].flatMap(u => URL.parse(u)?.host ?? []);
/** Whether a Fluxer favorite has to stay off Discord */
function fluxerOnly(url: string) {
    const g = fluxerGifs[url];
    return [url, g?.rawSrc || g?.src].some(address => {
        const parsed = address ? URL.parse(address) : null;
        return parsed != null && (fluxerHosts().includes(parsed.host) && !parsed.pathname.startsWith("/external/") || leaks(address));
    });
}

let gifTimer: ReturnType<typeof setTimeout> | undefined;
let gifSync: Promise<void> = Promise.resolve(); // one mirroring at a time
function scheduleGifSync(delay = 1500) {
    clearTimeout(gifTimer);
    gifTimer = setTimeout(() => {
        gifSync = gifSync.then(syncGifs).catch(e => {
            logger.error("Could not mirror the favorite GIFs, trying again in a minute", e);
            scheduleGifSync(60_000);
        });
    }, delay);
}

// Fluxer attachments starred in Discord that Fluxer doesn't have yet. Kept on this machine, so that neither Fluxer being
// out of reach nor a restart loses one.
const STARRED_KEY = "GoldenGates_starred";
let starred: Record<string, FavoriteGif> = {};
function setStarred(gifs: typeof starred) {
    starred = gifs;
    DataStore.set(STARRED_KEY, { fluxerId: selfId, gifs }).catch(e => logger.error("Could not keep a favorite GIF on this machine", e));
}
async function loadStarred() {
    const saved = await DataStore.get(STARRED_KEY);
    starred = saved?.fluxerId === selfId ? saved.gifs : {};
    if (Object.keys(starred).length) gifsChanged();
}

/** Discord is about to add a favorite. Returns true for one that has to stay off Discord, which goes to Fluxer instead. */
export function favoriteGif({ url, src, format, width, height }: FavoriteGif & { url: string; }) {
    const key = gifKey(url);
    if (!started || !fluxerOnly(key)) return false;
    setStarred({ ...starred, [key]: { format, src, width, height, order: Date.now() } });
    gifsChanged();
    return true;
}

// A Discord favorite hosted on Discord's CDN would go out from the Fluxer app as a link to Discord, which expires. Fluxer
// gets its own copy instead, in its saved media, and its favorite is that copy. The mirroring itself goes by Discord's
// addresses; these turn one platform's address into the other's.
const DISCORD_CDN = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const onDiscordCdn = (url: string) => DISCORD_CDN.has(URL.parse(url)?.host ?? "");
const toFluxerUrl = (url: string) => stored.hosted?.[url]?.url ?? url;
/** A Fluxer attachment address without its signature, which Fluxer takes off the favorites it stores */
const withoutSignature = (url: string) => {
    const u = URL.parse(url);
    if (!u) return url;
    for (const p of ["ex", "is", "hm"]) u.searchParams.delete(p);
    return u.href;
};
const toDiscordUrl = (url: string) => Object.entries(stored.hosted ?? {}).find(([, h]) => h.url === withoutSignature(url))?.[0] ?? url;
/**
 * The address a favorite is kept under, for the one Discord is about to add, look up or remove. A Fluxer attachment's
 * signature changes, so it is left out, as Discord does with its own attachments; a copy counts as its Discord original.
 */
export const gifKey = (url: string) => started && isAttachment(url) && fluxerHosts().includes(URL.parse(url)!.host) ? toDiscordUrl(withoutSignature(url)) : url;
/** Copies that failed this session (saved media full, already saved by hand, ...), not tried again until a restart */
const hostingFailed = new Set<string>();

/** Copies the Discord-hosted favorites among `urls` to Fluxer. Returns false when Fluxer asked to wait. */
async function hostOnFluxer(urls: string[], discord: Record<string, FavoriteGif>) {
    const todo = urls.filter(url => onDiscordCdn(url) && discord[url] && !stored.hosted?.[url] && !hostingFailed.has(url));
    if (!todo.length) return true;
    // Discord's attachment addresses expire; old favorites keep the address they had when saved. The favorite's own
    // address is the one refreshed: its image may be a proxy's copy (Discord's or Fluxer's), which Fluxer can't fetch.
    const res = await RestAPI.post({ url: "/attachments/refresh-urls", body: { attachment_urls: todo } }).catch(() => null);
    const fresh = new Map<string, string>((res?.body?.refreshed_urls ?? []).map((r: any) => [r.original, r.refreshed]));
    for (const url of todo) {
        const src = discord[url].src;
        // Fluxer keeps a broken link in Favorites for a file that is gone, a new one each time it is asked
        const gone = await Native.downloadFile(fresh.get(url) || src).then(() => null, e => e);
        if (gone) {
            hostingFailed.add(url);
            logger.warn("A favorite GIF hosted on Discord can't be downloaded, so Fluxer gets no copy of it:", gone);
            continue;
        }
        const made = await Native.request(token, "POST", "/users/@me/memes", JSON.stringify({ url: fresh.get(url) || src }));
        if (made.status === 429) {
            scheduleGifSync((Number(JSON.parse(made.text).retry_after) || 60) * 1000);
            return false;
        }
        if (made.status >= 300) {
            hostingFailed.add(url);
            logger.warn(`Could not copy a favorite GIF to Fluxer (HTTP ${made.status}), it stays a link to Discord: ${made.text.slice(0, 200)}`);
            continue;
        }
        const meme = JSON.parse(made.text);
        const { format, width, height } = discord[url];
        stored.hosted = { ...stored.hosted, [url]: { url: withoutSignature(meme.url), meme: meme.id, format, width, height } };
        copiedNow.add(meme.id);
        saveLocal(); // so a failed save to Fluxer doesn't make another copy next time
    }
    return true;
}

/** The IDs of the Fluxer favorites, which say whether a copy is still there. Asked for again after any change to them. */
let favoriteIds: Set<string> | undefined;
/** Copies made since Discord started, which Fluxer's list may not show yet */
const copiedNow = new Set<string>();

/**
 * The copies Fluxer still has. One that its list lacks counts as deleted only when Fluxer says so for that one too:
 * taking a copy for deleted removes the favorite on Discord.
 */
async function liveCopies() {
    const copies = Object.values(stored.hosted ?? {});
    if (!copies.length) return new Set<string>();
    favoriteIds ??= new Set((await favoriteItems()).map(i => String(i.id)));
    const live = new Set<string>();
    for (const { meme } of copies) {
        if (favoriteIds.has(meme) || copiedNow.has(meme)) live.add(meme);
        else if ((await Native.request(token, "GET", `/users/@me/memes/${meme}`)).status !== 404) live.add(meme);
    }
    return live;
}

async function syncGifs() {
    // Discord loads its favorites only when asked; mirroring against a list that isn't there would delete them all
    if (!gateOpen || !(UserSettingsProtoStore as any).hasLoaded(2)) return;
    const live = await liveCopies();
    if (!gateOpen) return;
    const hostedBefore = JSON.stringify(stored.hosted ?? {});
    const onlyDiscords = discordGifs();
    const sending = starred;
    const discord = { ...onlyDiscords, ...sending };
    const discordList = Object.entries(discord).sort((a, b) => b[1].order - a[1].order).map(([url]) => url);
    const listed = Object.keys(fluxerGifs).map(toDiscordUrl);
    for (const [url, h] of Object.entries(stored.hosted ?? {})) {
        // A copy deleted on Fluxer is forgotten, which makes its favorite one that was removed there
        if (!live.has(h.meme) && !listed.includes(url)) delete stored.hosted![url];
        // What Discord needs to show the favorite, should it have to be added there again: the copy has no entry to say
        else if (h.format == null) {
            const g = discord[url] ?? Object.entries(fluxerGifs).find(([key]) => toDiscordUrl(key) === url)?.[1];
            if (g) Object.assign(h, { format: g.format, width: g.width, height: g.height });
        }
    }
    const fluxerList = withCopies(listed, stored.hosted ?? {}, live);
    // One starred again right after it was removed counts as new
    const all = mirrorGifs(discordList, fluxerList, stored.gifs?.filter(url => !(url in sending)));

    const onDiscord = all.filter(url => !fluxerOnly(url));
    const next = Object.fromEntries(onDiscord.flatMap((url, i) => {
        const copy = stored.hosted?.[url];
        const g: Partial<FavoriteGif> | undefined = discord[url] ?? fluxerGifs[toFluxerUrl(url)] ?? copy;
        if (g?.format == null) return []; // a copy from before its shape was kept, which Discord no longer has
        // from Fluxer, the GIF provider's own address, which Discord can show without Fluxer; for a copy, Discord's original
        const { format, width, height } = g;
        const src = discord[url] ? g.src : copy ? url : (g.rawSrc || g.src);
        // Discord's proto can't save a favorite without its categories, and those of its own favorites are kept
        return [[url, { categoryIds: [], ...discord[url], format, src, width, height, order: onDiscord.length - i }]];
    }));
    const key = (gifs: Record<string, { order: number; }>) => JSON.stringify(Object.entries(gifs).map(([url, g]) => [url, g.order]).sort());
    if (key(next) !== key(onlyDiscords) || JSON.stringify([...all].sort()) !== JSON.stringify([...fluxerList].sort())) {
        logger.info(`Mirroring favorite GIFs: ${Object.keys(onlyDiscords).length} on Discord and ${fluxerList.length} on Fluxer become ${onDiscord.length} and ${all.length}`);
    }
    if (key(next) !== key(onlyDiscords)) {
        Frecency().updateAsync("favoriteGifs", (draft: any) => {
            draft.gifs = next;
        }, 0);
    }

    // An attachment goes without its signature, or its resizing for the chat; refreshGifs signs it
    const forFluxer = Object.fromEntries(Object.entries(discord).map(([url, g]) => [url, isAttachment(url) && fluxerOnly(url) ? { ...g, src: url } : g]));
    const done = await hostOnFluxer(all, forFluxer);
    for (const h of Object.values(stored.hosted ?? {})) if (copiedNow.has(h.meme)) live.add(h.meme); // the ones just made
    // copies of favorites that are gone
    // (never one Fluxer still lists as a favorite: deleting it would break that favorite)
    const dropped = Object.entries(stored.hosted ?? {}).filter(([url, h]) => !all.includes(url) && !all.includes(h.url));
    const hosted = Object.fromEntries(Object.entries(stored.hosted ?? {}).filter(([url]) => all.includes(url)));
    // without the copies: taking one off the list also removes the favorite Fluxer made of its entry
    const onFluxer = fluxerSide(all, stored.hosted ?? {}, live);
    if (JSON.stringify(onFluxer) !== JSON.stringify(Object.keys(fluxerGifs)) || JSON.stringify(all) !== JSON.stringify(stored.gifs) || dropped.length || JSON.stringify(hosted) !== hostedBefore) {
        // The list of this mirroring is only kept once Fluxer has it: it says what Fluxer had
        const next = { ...stored, gifs: all, hosted };
        const byFluxerUrl = Object.fromEntries(all.map(url => [toFluxerUrl(url), forFluxer[url]]));
        // A new Tenor favorite goes as Fluxer's client adds one; Fluxer then lists it itself. Of the list entry alone it makes a missing file
        for (const url of onFluxer) {
            const body = !(url in fluxerGifs) && byFluxerUrl[url] && tenorFavorite(url, byFluxerUrl[url]!);
            if (!body) continue;
            const made = await Native.request(token, "POST", "/users/@me/favorites", JSON.stringify(body));
            if (made.status >= 300) logger.warn(`Could not add a Tenor favorite to Fluxer as one (HTTP ${made.status}), it goes as a link: ${made.text.slice(0, 200)}`);
        }
        await editPrefs(bytes => setField(setFavoriteGifs(bytes, onFluxer, byFluxerUrl), PREFS_FIELD, new TextEncoder().encode(JSON.stringify(next))));
        stored.gifs = all;
        stored.hosted = hosted;
        saveLocal();
        redrawGifs(); // the picker's order follows the mirrored list
        for (const [, h] of dropped) {
            Native.request(token, "DELETE", `/users/@me/memes/${h.meme}`).catch(e => logger.error("Could not delete the copy of a favorite GIF on Fluxer", e));
        }
    }
    // Fluxer has these now; one starred again meanwhile is a new object, and stays for the next mirroring
    if (Object.keys(sending).length) {
        setStarred(Object.fromEntries(Object.entries(starred).filter(([url, g]) => sending[url] !== g)));
        redrawGifs();
    }
    if (!done) logger.info("Fluxer asked to wait; the remaining favorite GIFs are copied later");
}

/** Discord re-saved its favorites: mirror the change to Fluxer */
export function onDiscordSettings(e: any) {
    if (e?.settings?.type === 2) scheduleGifSync();
}

let gifCache: [object, object, object, unknown, object] | undefined;

/** What the GIF picker lists: Discord's favorites, and the Fluxer ones that can't go to Discord in their places. */
export function withFluxerGifs(discord: Record<string, { order: number; }>) {
    if (!gateOpen) return discord;
    // a copy of a Discord favorite is listed as that favorite
    const fluxer = { ...starred, ...fluxerGifs };
    const only = Object.keys(fluxer).filter(url => toDiscordUrl(url) === url && !(url in discord) && fluxerOnly(url));
    if (!only.length) return discord;
    if (gifCache?.[0] === discord && gifCache[1] === fluxerGifs && gifCache[2] === starred && gifCache[3] === stored.gifs) return gifCache[4];
    const merged = orderGifs({ ...discord, ...Object.fromEntries(only.map(url => [url, { ...fluxer[url], categoryIds: [] }])) }, stored.gifs ?? []);
    gifCache = [discord, fluxerGifs, starred, stored.gifs, merged];
    return merged;
}

// A favorite of one platform sent in a chat of the other is uploaded there as a GIF file, instead of being sent as a
// link the other platform may not show (and, for a Fluxer attachment, would name Fluxer IDs).
const EXTENSIONS: Record<string, string> = { "image/gif": "gif", "image/webp": "webp", "image/png": "png", "video/mp4": "mp4", "video/webm": "webm" };

/**
 * Sends files the way Discord sends ones you attach, so it shows the upload, and in a Fluxer chat they go the same
 * path as any file sent there. `reply`: as a reply to the message being replied to, if any.
 */
async function sendFiles(channelId: string, files: File[], reply: boolean, content = "", extra: object = {}, alt?: string) {
    if (!files.length) return void await sendMessage(channelId, { content }, false, extra);
    await UploadHandler.promptToUpload(files, ChannelStore.getChannel(channelId), DraftType.ChannelMessage);
    const uploads = [...UploadAttachmentStore.getUploads(channelId, DraftType.ChannelMessage)];
    const mine = uploads.filter(({ item }: any) => files.includes(item.file));
    if (mine.length < files.length) throw new Error("Discord did not accept the file");
    if (alt) for (const u of mine as any[]) u.description = alt;
    // whatever else was in the message box stays there
    UploadManager.setUploads({ uploads: uploads.filter(u => !mine.includes(u)), channelId, draftType: DraftType.ChannelMessage });
    const pending = reply ? PendingReplyStore.getPendingReply(channelId) : undefined;
    if (pending) FluxDispatcher.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
    await sendMessage(channelId, { content }, false, { ...extra, ...(pending && MessageActions.getSendMessageOptionsForReply(pending)), attachmentsToUpload: mine });
}

/** Sends text the way Discord sends a GIF's link: as a reply to the message being replied to, if any. */
async function sendLink(channelId: string, content: string) {
    const pending = PendingReplyStore.getPendingReply(channelId);
    await sendMessage(channelId, { content }, false, pending ? MessageActions.getSendMessageOptionsForReply(pending) as any : {});
    if (pending) FluxDispatcher.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
}

/** The link to a copy as Fluxer's own client sends it: signed again, and marked as a favorite */
async function copyLink(url: string) {
    const { refreshed_urls } = await favoritesRequest("POST", "/attachments/refresh-urls", { attachment_urls: [url] });
    if (!refreshed_urls?.[0]?.refreshed) throw new Error("Fluxer no longer has the file");
    return `${refreshed_urls[0].refreshed}#favourite`;
}

/** Discord's rule for attachment links, which it shows as a pill with the file name: a favorite's link on Fluxer counts too */
export function matchAttachmentLink(regex: RegExp, text: string) {
    const m = favoriteLink(text);
    return m && isAttachment(m[0]) && isFluxerMedia(m[0]) ? m : regex.exec(text);
}

/** The address a click on such a pill opens, signed again as the one in the message may have expired */
export const openableLink = (url: string) => copyLink(url.replace(/#.*/, "")).catch(() => url);

/** Returns true when it takes care of sending the GIF the picker gave it. */
export function sendGifAcross(item: { url?: string; }) {
    const channelId = SelectedChannelStore.getChannelId();
    if (!gateOpen || !item?.url || !channelId) return false;
    const toFluxer = ids.has(channelId);
    const fluxerFavorite = fluxerGifs[item.url] ?? starred[item.url];
    const discordFavorite = (UserSettingsProtoStore as any).frecencyWithoutFetchingLatest?.favoriteGifs?.gifs?.[item.url];
    // A GIF that is a favorite on both sides is at home on both, and goes as a link as usual
    const src = !toFluxer && fluxerFavorite && !discordFavorite ? fluxerFavorite.src
        : toFluxer && discordFavorite && !fluxerFavorite ? discordFavorite.src
            : null;
    if (!src) return false;

    (async () => {
        const copy = toFluxer && stored.hosted?.[item.url!];
        if (copy) return await sendLink(channelId, await copyLink(copy.url));
        // A video favorite goes as the GIF provider's own GIF when Fluxer has one, else it is converted
        const { bytes, type } = await Native.downloadGif((!toFluxer && fluxerFavorite?.gifSrc) || src);
        const base = (new URL(src).pathname.split("/").pop() ?? "").replace(/\.[^.]*$/, "").replace(/[^\w.-]+/g, "_") || "gif";
        await sendFiles(channelId, [new File([bytes as Uint8Array<ArrayBuffer>], `${base}.${EXTENSIONS[type] ?? "gif"}`, { type })], true);
    })().catch(e => {
        logger.error("Could not send the GIF to the other platform", e);
        notify(`Could not send the GIF: ${e?.message ?? e}`);
    });
    ComponentDispatch.dispatch("CLOSE_GIF_PICKER");
    return true;
}

/** Unfavoriting in the picker: a GIF that is a Fluxer favorite stops being one on Fluxer too. */
export function unfavoriteGif(discordUrl: string) {
    const key = gifKey(discordUrl);
    const url = toFluxerUrl(key);
    const copy = gateOpen ? stored.hosted?.[key] : undefined;
    if (copy) {
        // The copy is the favorite on Fluxer. Forgotten right away, or the next mirroring would bring the favorite back
        delete stored.hosted![key];
        saveLocal();
        scheduleGifSync();
        Native.request(token, "DELETE", `/users/@me/memes/${copy.meme}`).catch(e => logger.error("Could not delete the copy of the favorite GIF on Fluxer", e));
    }
    if (url in starred) {
        const { [url]: _, ...rest } = starred;
        setStarred(rest);
        redrawGifs();
        // it may be on its way to Fluxer right now
        gifSync.then(() => editPrefs(bytes => withoutFavoriteGif(bytes, url)))
            .catch(e => logger.error("Could not remove the favorite GIF on Fluxer", e));
        return;
    }
    if (!gateOpen || !(url in fluxerGifs)) return;
    const { [url]: _, ...rest } = fluxerGifs;
    fluxerGifs = rest; // right away, so the picker updates without waiting for Fluxer
    gifsChanged();
    editPrefs(bytes => withoutFavoriteGif(bytes, url))
        .catch(e => logger.error("Could not remove the favorite GIF on Fluxer", e));
}

// ---- Favorites (images, GIFs, videos, audio, stickers and links kept on Fluxer) ----

export const isConnected = () => gateOpen;
const favoriteListeners = new Set<() => void>();
const favoritesChanged = () => favoriteListeners.forEach(f => f());
export const onFavoritesChange = (f: () => void) => (favoriteListeners.add(f), () => void favoriteListeners.delete(f));

/** A request about favorites. A refusal throws with Fluxer's own reason. */
async function favoritesRequest(method: string, path: string, body?: object) {
    const { status, text } = await Native.request(token, method, path, body && JSON.stringify(body));
    let data: any;
    try {
        data = text ? JSON.parse(text) : null;
    } catch { }
    if (status >= 300) throw new Error(data?.errors?.[0]?.message ?? data?.message ?? `HTTP ${status}`);
    return data;
}

/** Every favorite as Fluxer gives it, newest first */
async function favoriteItems() {
    const items: any[] = [];
    let cursor: string | null = null;
    do {
        const page: any = await favoritesRequest("GET", `/users/@me/favorites?limit=500${cursor ? `&cursor=${cursor}` : ""}`);
        items.push(...page.items);
        cursor = page.next_cursor;
    } while (cursor);
    return items;
}

/** Every favorite, newest first */
export async function favorites(): Promise<Favorite[]> {
    const list = withoutTwins(fix(await favoriteItems()) as Favorite[]);
    await flush();
    return list;
}

export const isFluxerMedia = (url: string) => fluxerHosts().includes(URL.parse(url)?.host ?? "");

/**
 * Adds a file of a message, or media embedded in it. Through the routes of the older saved media, since those keep a copy
 * of the file: a favorite is otherwise only a link, and one to Discord expires.
 */
export async function addFavorite(message: { id: string; channel_id: string; }, file: { id?: string; url: string; }, d: { name: string; alt: string; tags: string[]; }) {
    const own = file.id && ids.has(message.channel_id);
    await favoritesRequest("POST", own ? `/channels/${message.channel_id}/messages/${message.id}/memes` : "/users/@me/memes", {
        ...(own ? { attachment_id: file.id } : { url: file.url }), name: d.name, alt_text: d.alt || undefined, tags: d.tags
    });
    favoritesChanged();
}

export async function editFavorite(id: string, d: { name: string; alt: string; tags: string[]; }) {
    await favoritesRequest("PATCH", `/users/@me/favorites/${id}`, { name: d.name, alt_text: d.alt || null, tags: d.tags });
    favoritesChanged();
}

export async function deleteFavorite(id: string) {
    await favoritesRequest("DELETE", `/users/@me/favorites/${id}`);
    favoritesChanged();
}

/** The Discord address of the favorite GIF this Fluxer favorite is the copy of, if it is one */
const gifOfCopy = (id: string) => Object.entries(stored.hosted ?? {}).find(([, h]) => h.meme === id)?.[0];
export const isGifCopy = (id: string) => gifOfCopy(id) != null;

/**
 * Sends a favorite. A GIF provider's GIF or a link goes as its address. A file on Fluxer is attached by Fluxer in a
 * Fluxer chat, and uploaded under its own name in a Discord chat, which must not get Fluxer's address. The copy of a
 * favorite GIF hosted on Discord goes as a link to the one of the chat's platform.
 */
export async function sendFavorite(channelId: string, f: Favorite) {
    try {
        const toFluxer = ids.has(channelId);
        const original = gifOfCopy(f.id);
        if (original) return await sendLink(channelId, toFluxer ? await copyLink(f.url) : original);
        const isLink = !!f.source.provider || !isFluxerMedia(f.url) || toFluxer && f.kind === "link";
        if (!toFluxer && !isLink) {
            const { bytes, type } = await Native.downloadFile(f.url);
            return await sendFiles(channelId, [new File([bytes as Uint8Array<ArrayBuffer>], favoriteFile(f), { type: f.content_type ?? type })], true, "", {}, f.alt_text ?? undefined);
        }
        if (isLink) return await sendLink(channelId, f.source.provider && f.source.url || f.url);
        const pending = PendingReplyStore.getPendingReply(channelId);
        const reply: any = pending && MessageActions.getSendMessageOptionsForReply(pending);
        await RestAPI.post({
            url: `/channels/${channelId}/messages`,
            body: {
                favorite_item_id: f.id, message_reference: reply?.messageReference,
                allowed_mentions: reply?.allowedMentions && { parse: reply.allowedMentions.parse, replied_user: reply.allowedMentions.repliedUser }
            }
        });
        if (pending) FluxDispatcher.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
    } catch (e: any) {
        logger.error("Could not send the favorite", e);
        notify(`Could not send ${f.name}: ${e?.body?.message ?? e?.message ?? e}`);
    }
}

/** The ID of the Personal Notes channel, once it is in Discord. */
export const notesChannelId = () => gateOpen && channels.has(selfId) ? selfId : undefined;

// ---- Emoji and stickers across platforms ----
// The way FakeNitro does it: what the place you send to can't show natively goes as a link to its image. In a Fluxer
// chat that's a Discord emoji or sticker, or one of another Fluxer community without Plutonium. In a Discord chat a
// Fluxer one can't go as a link either (its address names its Fluxer ID), so its image is uploaded instead.
// With FakeNitro on, its settings decide: whether to do it at all, image sizes, and whether links are masked.

let plutonium = false;

function linkSettings() {
    const fake = Settings.plugins.FakeNitro;
    const on = fake?.enabled === true;
    return {
        emojis: on ? fake.enableEmojiBypass !== false : true,
        stickers: on ? fake.enableStickerBypass !== false : true,
        emojiSize: (on && fake.emojiSize) || 48,
        stickerSize: (on && fake.stickerSize) || 160,
        maskEmojis: on ? fake.useEmojiHyperLinks !== false : true,
        maskStickers: on ? fake.useStickerHyperLinks !== false : true,
        text: (on && fake.hyperLinkText) || "{{NAME}}"
    };
}

/**
 * Wraps one of Discord's Nitro checks (emoji and stickers anywhere, animated emoji): in a Fluxer chat, Plutonium is
 * what counts, so the pickers let you use what Fluxer lets you send.
 */
export const withPlutonium = (check: (...args: any[]) => boolean) => (...args: any[]) =>
    gateOpen && plutonium && ids.has(SelectedChannelStore.getChannelId()) || check(...args);

/** The same for Discord's soundboard: in a Fluxer call every sound can be played */
export const withFluxerCall = (check: (...args: any[]) => boolean) => (...args: any[]) => inFluxerCall() || check(...args);

const communityOf = (id: string, kind: "emojis" | "stickers") => {
    for (const [guildId, cache] of guilds) if (cache[kind].some((x: any) => x.id === id)) return guildId;
};
/** Whether a Fluxer emoji or sticker can be sent as it is in a Fluxer channel */
const usableOnFluxer = (id: string, kind: "emojis" | "stickers", channelId: string) =>
    plutonium || communityOf(id, kind) === ChannelStore.getChannel(channelId)?.guild_id;

const link = (url: string, name: string, masked: boolean, text: string) => masked ? `[${text.replaceAll("{{NAME}}", name)}](${url})` : url;
const emojiUrl = (fluxer: boolean, e: { id: string; name: string; animated: boolean; }, size: number) =>
    `${fluxer ? media : "https://cdn.discordapp.com"}/emojis/${e.id}.${e.animated ? "gif" : "webp"}?size=${size}&name=${encodeURIComponent(e.name)}&lossless=true${fluxer && e.animated ? "&animated=true" : ""}`;
const stickerUrl_ = (fluxer: boolean, id: string, animated: boolean, size: number) =>
    fluxer ? `${media}/stickers/${id}.${animated ? "gif?animated=true&" : "webp?"}size=${size}` : `https://media.discordapp.net/stickers/${id}.webp?size=${size}`;

/** A message's text for a Fluxer channel. Returns null when nothing changes. */
function textForFluxer(channelId: string, content: string) {
    const s = linkSettings();
    let changed = false;
    const out = replaceEmojis(content, e => {
        const fluxer = ids.has(e.id);
        const native = `<${e.animated ? "a" : ""}:${e.name}:${e.id}>`;
        // a Fluxer emoji that can go as it is: also when FakeNitro made it a link for want of Discord Nitro
        const next = fluxer && (usableOnFluxer(e.id, "emojis", channelId) || !s.emojis) ? native
            : link(emojiUrl(fluxer, e, s.emojiSize), e.name, s.maskEmojis, s.text);
        const original = content.slice(e.start, e.end);
        // a link that is already there stays as it was written
        if (next !== native && !original.startsWith("<")) return original;
        changed ||= next !== original;
        return next;
    });
    return changed ? out : null;
}

/** A message's text for a Discord channel, without its Fluxer emoji, and the images of those emoji. */
function textForDiscord(content: string) {
    const images: { url: string; name: string; }[] = [];
    const out = replaceEmojis(content, e => {
        if (!ids.has(e.id)) return content.slice(e.start, e.end);
        images.push({ url: emojiUrl(true, e, linkSettings().emojiSize), name: e.name });
        return "";
    });
    // a sticker FakeNitro made a link of
    const text = out.replace(/(?:\[[^\]\n]*\]\()?https?:\/\/[^\s()<>]+?\/stickers\/(\d{15,})\.\w+[^\s()<>]*\)?/g, (m, id) => {
        if (!ids.has(id)) return m;
        images.push({ url: stickerUrl_(true, id, false, linkSettings().stickerSize), name: "sticker" });
        return "";
    });
    return { text, images };
}

const lottie = findByPropsLazy("loadAnimation");

/** A Lottie sticker (most of Discord's own ones) drawn into a GIF: Fluxer can't show Lottie, and it has no image link. */
async function lottieGif(id: string, name: string, size: number) {
    const res = await fetch(`https://cdn.discordapp.com/stickers/${id}.json`);
    if (!res.ok) throw new Error(`Sticker ${id}: HTTP ${res.status}`);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const anim = lottie.loadAnimation({ renderer: "canvas", rendererSettings: { context: ctx, clearCanvas: true }, animationData: await res.json(), autoplay: false, loop: false });
    const gif = GIFEncoder();
    try {
        // about 30 fps: GIF delays go in 10 ms steps and players slow down shorter ones
        const step = Math.max(1, Math.round(anim.frameRate / 30));
        const delay = 1000 * step / anim.frameRate;
        for (let f = 0; f < anim.totalFrames; f += step) {
            anim.goToAndStop(f, true);
            const { data } = ctx.getImageData(0, 0, size, size);
            const palette = quantize(data, 256, { format: "rgba4444", oneBitAlpha: true });
            const transparentIndex = palette.findIndex(c => c[3] === 0);
            gif.writeFrame(applyPalette(data, palette, "rgba4444"), size, size, { palette, delay, dispose: 2, transparent: transparentIndex >= 0, transparentIndex: Math.max(0, transparentIndex) });
        }
    } finally {
        anim.destroy();
    }
    gif.finish();
    return new File([gif.bytesView() as Uint8Array<ArrayBuffer>], `${name}.gif`, { type: "image/gif" });
}

async function download(images: { url: string; name: string; }[]) {
    const seen = new Set<string>();
    const files: File[] = [];
    for (const { url, name } of images) {
        if (seen.has(url)) continue;
        seen.add(url);
        const { bytes, type } = await Native.downloadGif(url);
        files.push(new File([bytes as Uint8Array<ArrayBuffer>], `${name}.${EXTENSIONS[type] ?? "webp"}`, { type }));
    }
    return files;
}

// ---- Forwarding across platforms ----
// Neither platform can point at a message of the other, so a forward to the other platform is sent there as a new
// message: the text quoted under a "Forwarded" line, with the files uploaded again and the stickers attached. Mentions
// become plain names (the other side can't resolve them); emoji and stickers then go the way they do in any message.

const FORWARD = 1;

function plainMentions(content: string, toDiscord: boolean) {
    // the IDs the target can't know: Fluxer ones going to Discord, Discord ones going to Fluxer
    const foreign = (id: string) => ids.has(id) === toDiscord;
    return content
        .replace(/<@!?(\d{15,})>/g, (m, id) => foreign(id) ? `@${UserStore.getUser(id)?.username ?? "unknown-user"}` : m)
        .replace(/<#(\d{15,})>/g, (m, id) => foreign(id) ? `#${ChannelStore.getChannel(id)?.name ?? "unknown-channel"}` : m)
        .replace(/<@&(\d{15,})>/g, (m, id) => foreign(id) ? "@role" : m);
}

async function forwardAcross(target: string, reference: { channel_id: string; message_id: string; forward_only?: { attachment_ids?: string[]; }; }) {
    const toDiscord = !ids.has(target);
    const record: any = MessageStore.getMessage(reference.channel_id, reference.message_id);
    if (!record) throw new Error("The message isn't loaded");
    // forwarding a forward: what was forwarded
    const msg = !record.content && !record.attachments?.length && record.messageSnapshots?.[0]?.message || record;

    const quoted = plainMentions(msg.content ?? "", toDiscord).split("\n").map(line => `> ${line}`).join("\n");
    const only = reference.forward_only?.attachment_ids;
    const content = `-# ↪ Forwarded from ${toDiscord ? "Fluxer" : "Discord"}${msg.content ? `\n${quoted}` : ""}`;
    const files: File[] = [];
    for (const a of msg.attachments ?? []) {
        if (only && !only.includes(a.id)) continue;
        const { bytes, type } = await Native.downloadFile(a.url);
        files.push(new File([bytes as Uint8Array<ArrayBuffer>], a.filename ?? "file", { type: type || a.content_type || "" }));
    }
    const stickerIds = only ? [] : (msg.stickerItems ?? []).map((s: any) => s.id);
    // emoji, stickers and the ID check happen as for any message sent there
    await sendFiles(target, files, false, content, { stickerIds });
}

/** Before a message is sent */
export async function onPreSend(channelId: string, message: { content: string; }, options: { stickerIds?: string[]; [k: string]: any; }) {
    if (!gateOpen) return;
    const s = linkSettings();
    const stickerIds = options.stickerIds ?? [];
    let files: Promise<File[]>;

    if (ids.has(channelId)) {
        message.content = textForFluxer(channelId, message.content) ?? message.content;
        const lotties: any[] = [];
        for (const id of [...stickerIds]) {
            const fluxer = ids.has(id);
            const discord: any = !fluxer && StickersStore.getStickerById(id);
            // Lottie: no image to link to, so it goes as a GIF file
            if (discord?.format_type === 3) {
                lotties.push(discord);
                stickerIds.splice(stickerIds.indexOf(id), 1);
                continue;
            }
            if (fluxer && usableOnFluxer(id, "stickers", channelId)) continue;
            if (fluxer && !s.stickers) continue;
            const sticker: any = fluxer ? guilds.get(communityOf(id, "stickers")!)?.stickers.find((x: any) => x.id === id) : null;
            const url = stickerUrl_(fluxer, id, sticker?.format_type === 4, s.stickerSize);
            message.content += `${message.content && !/\s$/.test(message.content) ? " " : ""}${link(url, sticker?.name ?? "sticker", s.maskStickers, s.text)}`;
            stickerIds.splice(stickerIds.indexOf(id), 1);
        }
        if (!lotties.length) return;
        files = Promise.all(lotties.map(x => lottieGif(x.id, x.name.replace(/\W+/g, "_") || "sticker", s.stickerSize)));
    } else {
        // To Discord: Fluxer emoji and stickers are uploaded as images after the text
        const { text, images } = textForDiscord(message.content);
        for (const id of [...stickerIds]) {
            if (!ids.has(id)) continue;
            const sticker: any = guilds.get(communityOf(id, "stickers")!)?.stickers.find((x: any) => x.id === id);
            images.push({ url: stickerUrl_(true, id, sticker?.format_type === 4, s.stickerSize), name: sticker?.name?.replace(/\W+/g, "_") || "sticker" });
            stickerIds.splice(stickerIds.indexOf(id), 1);
        }
        if (!images.length) return;
        message.content = text.replace(/[ \t]{2,}/g, " ").trim();
        files = download(images);
    }

    files = files.catch(e => {
        logger.error("Could not fetch the emoji or stickers", e);
        notify(`Could not send the emoji or stickers: ${e?.message ?? e}`);
        return [];
    });
    // Nothing left to send on its own: the images are the message, as a reply if it was one
    const nothingLeft = !message.content && !stickerIds.length && !options.attachmentsToUpload?.length;
    files.then(list => list.length ? sendFiles(channelId, list, nothingLeft) : undefined).catch(e => logger.error("Could not upload the emoji or stickers", e));
    if (nothingLeft) return { cancel: true };
}

/** Before an edit is saved. Images can't be added in an edit, so in a Discord chat a Fluxer emoji becomes its name. */
export function onPreEdit(channelId: string, _messageId: string, message: { content: string; }) {
    if (!gateOpen) return;
    message.content = ids.has(channelId)
        ? textForFluxer(channelId, message.content) ?? message.content
        : replaceEmojis(message.content, e => ids.has(e.id) ? `:${e.name}:` : message.content.slice(e.start, e.end));
}

// ---- Lifecycle ----

let started = false;

export async function start(instance: string, userToken: string) {
    if (started || !userToken) return;
    started = true;
    token = userToken;
    SelfPresenceStore.addChangeListener(mirrorPresence);

    try {
        await ready;
        const endpoints = await Native.discover(instance);
        ({ media, staticCdn } = endpoints);
        inviteHost = URL.parse(endpoints.invite)?.host ?? "";
        ({ groupDmLimit, messageLength, premiumMessageLength, fileSize, premiumFileSize } = endpoints);
        webHost = URL.parse(endpoints.webapp)?.host ?? "";
        webHosts = [webHost, URL.parse(endpoints.webClient)?.host ?? ""].filter(Boolean);

        // The page's CSP has to allow the media host (native.ts allows the gateway). A new rule only applies after a restart.
        const { csp } = VencordNative;
        const needed: [string, string[]][] = [[media, ["connect-src", "img-src"]], [staticCdn, ["connect-src", "img-src"]]];
        let blocked = false;
        for (const [url, directives] of needed) {
            if (await csp.isDomainAllowed(url, directives)) continue;
            blocked = true;
            await csp.requestAddOverride(url, directives, "GoldenGates");
        }
        if (blocked) {
            started = false;
            return notify("Fully restart Discord to finish connecting to this Fluxer instance.");
        }
        if (!started) return; // stopped while discovering

        // Until Fluxer answers, the copy on this machine stands in if it was made for the Discord account logged in
        const local = await DataStore.get(LOCAL_KEY);
        stored = local?.discordId === UserStore.getCurrentUser()?.id ? { discordId: local.discordId, layout: local.layout } : {};
        patchDiscord();
        connect(endpoints.gateway);
    } catch (err) {
        started = false;
        logger.error("Failed to start", err);
        notify(`Could not reach ${instance}: ${err}`);
    }
}

export function stop() {
    started = false;
    SelfPresenceStore.removeChangeListener(mirrorPresence);
    leaveVoice();
    clearVoice();
    closeFluxer();
    declinedFor = undefined;

    eject([...channels.keys()], [...relationships.keys()]);
    for (const id of [...guilds.keys()]) removeGuild(id);
    presences.clear();
    for (const name in originals) {
        const [target, original] = originals[name];
        target[name] = original;
        delete originals[name];
    }
}
