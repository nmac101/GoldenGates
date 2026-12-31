/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Fluxer object -> Discord object. No Discord imports, so `node --test` can run it.

import { ids } from "./scan";

export interface Context {
    /** The Fluxer account's ID */
    self: string;
    /** The Discord account, as a raw user object */
    mine: { id: string; };
    /** Whether Discord itself already knows this ID. Keeps a Fluxer contact from getting a real Discord ID treated as Fluxer's. */
    isDiscord(id: string): boolean;
}

// IDs written in message text: <@id>, <@&id>, <#id>, <:name:id>
const MARKUP = /<(?:@[!&]?|#|a?:\w+:)(\d{15,})>/g;

/**
 * Fluxer payload -> Discord payload: swaps the Fluxer account for the Discord one, and records every ID
 * (`id`, `ids`, `*_id`, `*_ids` and message markup) so that none of them is ever sent to Discord.
 */
export function fix(v: any, ctx: Context, key = ""): any {
    const record = (id: string) => {
        if (!ids.has(id) && id !== ctx.mine.id && !ctx.isDiscord(id)) ids.add(id);
    };

    if (typeof v === "string") {
        // Not as a channel: the Personal Notes channel has the account's own ID
        if (v === ctx.self && key !== "channel_id") return ctx.mine.id;
        if (/^(id|ids|.+_ids?)$/.test(key) && /^\d{15,}$/.test(v)) record(v);
        if (key !== "content") return v;
        for (const [, id] of v.matchAll(MARKUP)) record(id);
        return v.replaceAll(`<@${ctx.self}>`, `<@${ctx.mine.id}>`);
    }
    if (Array.isArray(v)) return v.map(x => fix(x, ctx, key));
    if (!v || typeof v !== "object") return v;
    if (v.id === ctx.self && "username" in v) return ctx.mine;

    const out: any = {};
    for (const k in v) out[k] = fix(v[k], ctx, k);
    if (typeof out.username === "string") {
        // Fluxer's flag bits mean other things than Discord's (its SPAMMER bit is Discord's HypeSquad Bravery)
        out.flags = out.public_flags = 0;
        // Discord draws a system account with its own avatar and calls its DM an "Official Discord Message"
        out.system = false;
    }
    return out;
}

const reaction = (r: any) => ({
    me_burst: false, burst_colors: [], burst_count: 0, count_details: { burst: 0, normal: r.count ?? 0 }, ...r, me: !!r.me
});

// Fluxer's media proxy turns an animated image into its first frame when resizing it, unless asked for `animated=true`,
// which Discord's client only adds for WebP. Flag 32 is IS_ANIMATED.
const animated = (media: any) => {
    if (!(media?.flags & 32) || typeof media.proxy_url !== "string") return media;
    const url = URL.parse(media.proxy_url);
    url?.searchParams.set("animated", "true");
    return url ? { ...media, proxy_url: url.href } : media;
};
// Fluxer gates explicit media itself (its 18+ checks), and Discord never scanned it: without this Discord blurs every
// Fluxer image as explicit or "not scanned yet". 16, 64, 128: explicit, gore, self-harm; scan version -1: skipped.
const unscanned = (media: any) => media && { ...media, flags: (media.flags ?? 0) & ~(16 | 64 | 128), content_scan_version: -1 };
// Fluxer's title is the whole file name; Discord's leaves out the extension and the client adds it back, showing it twice
// and Fluxer's spoiler flag (8) becomes Discord's SPOILER_ file name prefix
const attachment = (a: any) => {
    if (a?.flags & 8 && typeof a.filename === "string" && !a.filename.startsWith("SPOILER_")) a = { ...a, filename: "SPOILER_" + a.filename };
    const ext = String(a?.filename ?? "").match(/\.[^.]+$/)?.[0];
    return ext && typeof a.title === "string" && a.title.toLowerCase().endsWith(ext.toLowerCase()) ? { ...a, title: a.title.slice(0, -ext.length) } : a;
};
// Fluxer sizes some YouTube players 4:3 over a 16:9 thumbnail, which leaves an empty strip below it; Discord gives both one size
const player = ({ video, thumbnail: t }: any) =>
    t?.width && t.height && /^https:\/\/www\.youtube(-nocookie)?\.com\/embed\//.test(video.url) ? { ...video, width: t.width, height: t.height } : video;
// Fluxer marks a favorite sent as a link with #favourite. Discord adds its resizing after that, which makes the mark part
// of the signature, and Fluxer refuses the image
const unmarked = (media: any) => {
    const strip = (url: any) => typeof url === "string" ? url.replace(/#.*/, "") : url;
    return { ...media, ...("url" in media && { url: strip(media.url) }), ...("proxy_url" in media && { proxy_url: strip(media.proxy_url) }) };
};
const embed = (e: any) => ({
    ...unscanned(e), ...(e?.image && { image: animated(unmarked(e.image)) }), ...(e?.thumbnail && { thumbnail: animated(unmarked(e.thumbnail)) }), ...(e?.video && { video: unmarked(player(e)) })
});

export const message = (m: any): any => m && {
    components: [], mentions: [], mention_roles: [], attachments: [], embeds: [], ...m,
    ...(m.attachments && { attachments: m.attachments.map((a: any) => animated(unscanned(attachment(a)))) }),
    ...(m.embeds && { embeds: m.embeds.map(embed) }),
    // Fluxer's entries have no guild_id, which makes Discord render them as #unknown-channel; it falls back to ChannelStore
    mention_channels: [],
    ...(m.reactions && { reactions: m.reactions.map(reaction) }),
    // Discord's sticker formats: 1 PNG, 4 GIF
    ...(m.stickers && { sticker_items: m.stickers.map((s: any) => ({ id: s.id, name: s.name, format_type: s.animated ? 4 : 1 })) }),
    ...(m.referenced_message && { referenced_message: message(m.referenced_message) }),
    // Fluxer lists everyone rung as a new call's participants, Discord only who joined; its notification text for a
    // call that you joined throws, and takes the rest of the message's dispatch with it
    ...(m.type === 3 && m.call && m.call.ended_timestamp == null && m.author && { call: { ...m.call, participants: [m.author.id] } }),
    // Fluxer names nobody when an account that was deleted leaves a group; Discord's notification text needs who left
    ...(m.type === 2 && !m.mentions?.length && m.author && { mentions: [m.author] }),
    // A forwarded message. Fluxer puts its fields on the snapshot itself, Discord under `message`, and Discord's
    // client throws on a snapshot without one.
    ...(m.message_snapshots && { message_snapshots: m.message_snapshots.map((s: any) => ({ message: message({ type: 0, ...(s.message ?? s) }) })) })
};

/** A message's text the way Bifröst quotes it in a reply, to find the message again: without mentions, which it rewrites */
export const plain = (text = "") => text
    .replace(/[\u200B-\u200D\uFEFF]/g, "") // it breaks mentions with zero-width spaces
    .replace(/<(?:@[!&]?|#)\d+>|[@#]\S+/g, "") // ... and writes them as "@name" and "#channel"
    .replace(/\s+/g, " ")
    .trim();

// Discord's search filters that Fluxer takes as lists. A value starting with "-" excludes (exclude_<name>).
const SEARCH_LISTS: Record<string, string> = {
    author_id: "author_id", author_type: "author_type", mentions: "mentions", has: "has", channel_id: "channel_ids", embed_type: "embed_type",
    embed_provider: "embed_provider", link_hostname: "link_hostname", attachment_filename: "attachment_filename", attachment_extension: "attachment_extension"
};

/** Discord's message search query (GET .../messages/search) as the body of Fluxer's POST /search/messages. */
export function searchQuery(scope: "guilds" | "channels", id: string, query: URLSearchParams) {
    const body: any = { [scope === "guilds" ? "context_guild_id" : "context_channel_id"]: id, hits_per_page: 25 };
    for (const [key, value] of query) {
        const list = SEARCH_LISTS[key];
        if (list) {
            const [name, v] = value.startsWith("-") ? [`exclude_${key}`, value.slice(1)] : [list, value];
            (body[name] ??= []).push(v);
        } else if (["content", "min_id", "max_id", "sort_by", "sort_order"].includes(key)) body[key] = value;
        else if (["include_nsfw", "pinned", "mention_everyone"].includes(key)) body[key] = value === "true";
    }
    const limit = Math.min(Math.max(Number(query.get("limit")) || 25, 1), 25);
    body.hits_per_page = limit;
    body.page = Math.min(Math.floor((Number(query.get("offset")) || 0) / limit) + 1, 400);
    return body;
}

/** Fluxer's search result (already fixed) in Discord's shape, or Discord's 202 "not indexed yet" for Fluxer's indexing object. */
export const searchResult = (b: any) => b?.indexing
    ? { status: 202, body: { message: "Index not yet available. Try again later", code: 110000, documents_indexed: 0, retry_after: 2 } }
    : {
        status: 200, body: {
            total_results: b.total ?? 0, messages: (b.messages ?? []).map((m: any) => [{ ...message(m), hit: true }]),
            threads: b.threads ?? [], members: b.members ?? [], doing_deep_historical_index: false, analytics_id: ""
        }
    };

/** Gives an already fixed REST response body the fields Discord expects. */
export const shape = (b: any): any =>
    Array.isArray(b) ? b.map(shape)
        : Array.isArray(b?.items) ? { ...b, items: b.items.map((i: any) => ({ ...i, message: message(i.message) })) }
            : b?.author ? message(b)
                // shortcut: profiles show the bio only; map badges and the banner if they are missed
                : b?.user_profile ? { ...b, badges: [], mutual_guilds: b.mutual_guilds ?? [], connected_accounts: b.connected_accounts ?? [], user: { ...b.user, bio: b.user_profile.bio } }
                    : b;

// Fluxer has no activities, only a custom status of up to 128 characters. GoldenGates writes yours after your own text:
// "brb · Playing osu! — details · state". An invisible word joiner before each part tells other GoldenGates users that it
// is an activity, and where its parts are.
const MARK = "\u2060";
const VERBS: Record<number, string> = { 0: "Playing", 1: "Streaming", 2: "Listening to", 3: "Watching", 5: "Competing in" };
// Discord hides an activity that isn't marked as classified
const classified = { loaded: true, data: null };

/** Discord's application of a game, for its artwork. Set by bridge.ts, as this file knows nothing of Discord. */
export const games: { idOf: (name: string) => string | undefined; } = { idOf: () => undefined };

function activityText(a: any) {
    const part = (prefix: string, v?: string | null) => v?.trim() ? MARK + prefix + v.replace(/[\s\u2060]+/g, " ").trim() : "";
    return part(`${VERBS[a.type]} `, a.name) + part(" — ", a.details) + part(" · ", a.state);
}

/** A custom status text apart: what the person wrote, and the activity their GoldenGates put after it */
export function splitStatus(text = "") {
    const [own, head = "", ...parts] = text.split(MARK);
    const verb = Object.entries(VERBS).find(([, v]) => head.startsWith(`${v} `));
    if (!verb) return { text };
    const after = (prefix: string) => parts.find(p => p.startsWith(prefix))?.slice(prefix.length);
    const name = head.slice(verb[1].length + 1);
    return {
        text: own.replace(/ · $/, ""),
        activity: {
            type: Number(verb[0]), name, application_id: games.idOf(name), id: "goldengates", // no created_at, which Discord would count playing time from
            details: after(" — "), state: after(" · "), content_classification: classified
        }
    };
}

/** A presence the way Discord's gateway sends it. Fluxer's custom status object becomes a type 4 activity. */
export function rawPresence(p: any) {
    const status = p.status ?? "offline";
    const cs = p.custom_status;
    const { text, activity } = splitStatus(cs?.text ?? undefined);
    const { custom_status, mobile, ...rest } = p;
    return {
        ...rest,
        status,
        client_status: status === "offline" ? {} : { [mobile ? "mobile" : "desktop"]: status },
        activities: [...text || cs?.emoji_id || cs?.emoji_name ? [{
            type: 4, name: "Custom Status", id: "custom", created_at: Date.now(), state: text || undefined, content_classification: classified,
            ...((cs.emoji_id || cs.emoji_name) && { emoji: { id: cs.emoji_id ?? null, name: cs.emoji_name ?? null, animated: !!cs.emoji_animated } })
        }] : [], ...activity ? [activity] : []],
        // Discord picks a user's newest presence by this
        processed_at_timestamp: Date.now()
    };
}

/**
 * Your Discord presence as a Fluxer Presence Update, with what you're doing in the text of the custom status.
 */
export function fluxerPresence(status: string, activities: any[]) {
    const custom = activities.find(a => a.type === 4);
    const activity = activities.find(a => a.type === 0) ?? activities.find(a => a.type in VERBS); // a game first
    const text = [custom?.state, activity && activityText(activity)].filter(Boolean).join(" · ").slice(0, 128)
        .replace(/[\ud800-\udbff]$/, ""); // not half an emoji
    // a Discord emoji ID means nothing on Fluxer, so only a Unicode emoji goes
    const emoji = custom?.emoji && !custom.emoji.id ? custom.emoji.name : null;
    return {
        status: ["online", "idle", "dnd", "invisible"].includes(status) ? status : "online",
        afk: false,
        custom_status: text || emoji ? { ...(text && { text }), ...(emoji && { emoji_name: emoji }) } : null
    };
}

/** The same presence in the shape of Discord's PRESENCE_UPDATES action. */
export function presence(p: any) {
    const raw = rawPresence(p);
    return {
        user: raw.user, status: raw.status, clientStatus: raw.client_status, activities: raw.activities,
        hiddenActivities: [], processedAtTimestamp: raw.processed_at_timestamp
    };
}

// ---- Communities (Discord: guilds) ----

const GUILD_DEFAULTS = {
    description: null, discovery_splash: null, application_id: null, region: "deprecated", preferred_locale: "en-US",
    features: [], premium_tier: 0, premium_subscription_count: 0, premium_progress_bar_enabled: false,
    public_updates_channel_id: null, safety_alerts_channel_id: null, max_members: 500000,
    max_video_channel_users: 25, max_stage_video_channel_users: 50, hub_type: null, home_header: null,
    incidents_data: null, latest_onboarding_question_id: null
};

// 999 is the personal notes channel, which Discord has no type for
const isShown = (c: any) => c.type !== 999;

// Fluxer's link channel (998) goes in as Discord's store channel, a type Discord no longer has servers use: it has a row
// and settings but no messages. Its address is kept as the topic, a field that Discord's channel records hold on to.
export const STORE_CHANNEL = 6;
const linkChannel = (c: any) => c.type === 998 ? { ...c, type: STORE_CHANNEL, topic: c.url } : c;
/** What Discord sends to create a link channel (the address is in the SKU's place) or to edit one, as Fluxer wants it */
export const linkChannelBody = ({ topic, sku_id, branch_id, ...body }: any) => ({ ...body, type: 998, url: sku_id ?? topic });

export const role = (r: any) => ({
    managed: false, flags: 0, tags: {}, colors: { primary_color: r.color ?? 0, secondary_color: null, tertiary_color: null }, ...r
});
export const emoji = (e: any) => ({ roles: [], require_colons: true, managed: false, available: true, ...e });
// Without a guild_id Discord grays a sticker out as unsendable. format_type: 1 PNG, 4 GIF
export const sticker = (s: any, guildId: string) => ({
    type: 2, available: true, format_type: s.animated ? 4 : 1, guild_id: guildId, ...s,
    // Fluxer lists a sticker's tags, Discord wants them in one comma-separated string
    tags: Array.isArray(s.tags) ? s.tags.join(",") : s.tags ?? ""
});
export const member = (m: any) => m && { flags: 0, pending: false, ...m };
export const guildChannel = (c: any) => isShown(c) ? { flags: 0, ...linkChannel(c) } : null;

/**
 * Discord's channel reorder (absolute positions) as Fluxer's, which applies entries one by one and reads `position` as
 * an index among siblings. Each moved channel is placed after its neighbour in the order Discord wants instead.
 */
export function channelMoves(channels: { id: string; type: number; position: number; parent_id?: string | null; }[], moves: any[]) {
    const moved = new Map(moves.map(m => [m.id, m]));
    // the order Discord shows among siblings: text, then voice and stage, then (at the root) categories
    const rank = (c: any) => c.type === 4 ? 2 : c.type === 2 || c.type === 13 ? 1 : 0;
    const groups = new Map<string | null, any[]>();
    for (const c of channels.map(c => ({ ...c, ...moved.get(c.id) }))) {
        const parent = c.type === 4 ? null : c.parent_id ?? null;
        groups.set(parent, [...groups.get(parent) ?? [], c]);
    }
    return [...groups.values()].flatMap(group => group
        .sort((a, b) => rank(a) - rank(b) || a.position - b.position || (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
        .flatMap((c, i) => {
            if (!moved.has(c.id)) return [];
            const { position, ...rest } = moved.get(c.id);
            return [{ ...rest, preceding_sibling_id: group[i - 1]?.id ?? null }];
        }));
}

/** The properties of a guild, without its lists. Also what Discord's GUILD_UPDATE carries. */
export function guildProperties(g: any) {
    const { roles, channels, emojis, stickers, members, threads, presences, voice_states, properties, ...rest } = g;
    const p = { ...GUILD_DEFAULTS, ...(properties ?? rest), id: g.id };
    // Every Fluxer community has role icons; Discord only draws them in servers with this feature
    return { ...p, features: [...new Set([...p.features ?? [], "ROLE_ICONS"])] };
}

/** A Fluxer guild (from READY, GUILD_CREATE or GUILD_SYNC) as the GUILD_CREATE that Discord's client expects. */
export function guild(g: any) {
    const memberCount = g.member_count ?? g.properties?.member_count ?? 0;
    return {
        id: g.id,
        properties: guildProperties(g),
        roles: (g.roles ?? []).map(role),
        emojis: (g.emojis ?? []).map(emoji),
        stickers: (g.stickers ?? []).map((s: any) => sticker(s, g.id)),
        channels: (g.channels ?? []).filter(isShown).map(guildChannel),
        // Only the threads the account joined; the others come with THREAD_LIST_SYNC once the server is on screen
        threads: (g.threads ?? []).map((t: any) => ({ flags: 0, ...t })),
        voice_states: g.voice_states ?? [],
        members: (g.members ?? []).map(member),
        presences: (g.presences ?? []).map(rawPresence),
        member_count: memberCount,
        // Fluxer sends null when it can't find your member. Discord takes a server without it for one you only preview,
        // and leaves it when you look away, which on Fluxer is a real leave.
        joined_at: g.joined_at ?? new Date().toISOString(),
        large: memberCount > 250,
        lazy: true,
        unavailable: false,
        guild_scheduled_events: [], stage_instances: [], embedded_activities: [], activity_instances: [],
        application_command_counts: {}, data_mode: "full", version: "1", guild_hashes: {}
    };
}

// MurmurHash3 (x86, 32 bit) over the low byte of each character, as murmurhash-js does it
export function murmur3(key: string) {
    let h = 0;
    const tail = key.length & ~3;
    const mix = (k: number) => {
        k = Math.imul(k, 0xcc9e2d51);
        k = (k << 15) | (k >>> 17);
        return Math.imul(k, 0x1b873593);
    };
    for (let i = 0; i < tail; i += 4) {
        h ^= mix((key.charCodeAt(i) & 255) | ((key.charCodeAt(i + 1) & 255) << 8) | ((key.charCodeAt(i + 2) & 255) << 16) | ((key.charCodeAt(i + 3) & 255) << 24));
        h = (h << 13) | (h >>> 19);
        h = (Math.imul(h, 5) + 0xe6546b64) | 0;
    }
    let k = 0;
    for (let i = key.length - 1; i >= tail; i--) k = (k << 8) | (key.charCodeAt(i) & 255);
    if (key.length & 3) h ^= mix(k);
    h ^= key.length;
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
}

const VIEW_CHANNEL = 1n << 10n;

/**
 * Discord's client matches a member list update by an ID it derives from the channel's VIEW_CHANNEL overwrites
 * ("everyone" when there are none). Fluxer sends the channel ID instead.
 */
export function memberListId(overwrites: { id: string; allow?: string; deny?: string; }[] = []) {
    const perms: string[] = [];
    for (const { id, allow, deny } of overwrites) {
        if (BigInt(allow ?? 0) & VIEW_CHANNEL) perms.push(`allow:${id}`);
        else if (BigInt(deny ?? 0) & VIEW_CHANNEL) perms.push(`deny:${id}`);
    }
    return perms.length ? String(murmur3(perms.sort().join(","))) : "everyone";
}

/** Discord's guild subscription -> Fluxer's Lazy Request entry. `active` is what makes Fluxer send the guild's messages. */
export const subscription = (s: any) => ({
    active: true,
    typing: s?.typing !== false,
    ...(s?.channels && { member_list_channels: s.channels }),
    ...(Array.isArray(s?.members) && { members: s.members.slice(0, 1000) }),
    ...(s?.threads != null && { threads: !!s.threads }),
    ...(Array.isArray(s?.thread_member_lists) && { thread_member_lists: s.thread_member_lists.slice(0, 10) })
});

// ---- Protobuf wire format ----
// Just enough to keep one field of our own in Fluxer's synced preferences, without touching the others.

export const varint = (n: number) => {
    const out: number[] = [];
    for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 | 128);
    return [...out, n];
};

/** The top-level fields of a message: their number, where they start and end, and where their payload starts. */
function fieldsOf(bytes: Uint8Array) {
    const out: { no: number; start: number; payload: number; end: number; }[] = [];
    let i = 0;
    const read = () => {
        let n = 0, scale = 1, b: number;
        do {
            if (i >= bytes.length) throw new Error("Truncated protobuf message");
            b = bytes[i++];
            n += (b & 127) * scale;
            scale *= 128;
        } while (b & 128);
        return n;
    };
    while (i < bytes.length) {
        const start = i;
        const key = read();
        const type = key % 8;
        let payload = i;
        if (type === 0) read();
        else if (type === 1) i += 8;
        else if (type === 5) i += 4;
        else if (type === 2) {
            const length = read();
            payload = i;
            i += length;
        } else throw new Error(`Unsupported protobuf wire type ${type}`);
        if (i > bytes.length) throw new Error("Truncated protobuf message");
        out.push({ no: Math.floor(key / 8), start, payload, end: i });
    }
    return out;
}

/** Every length-delimited field of a message with that number, in order. */
export const getFields = (bytes: Uint8Array, no: number) =>
    fieldsOf(bytes).filter(x => x.no === no).map(x => bytes.subarray(x.payload, x.end));

/** A varint field's value, or 0. */
export function getVarint(bytes: Uint8Array, no: number) {
    const f = fieldsOf(bytes).findLast(x => x.no === no);
    if (!f) return 0;
    let n = 0, scale = 1;
    for (let i = f.payload; i < f.end; i++, scale *= 128) n += (bytes[i] & 127) * scale;
    return n;
}

/** The bytes of a length-delimited field, or null when the message has none with that number. */
export function getField(bytes: Uint8Array, no: number) {
    const f = fieldsOf(bytes).findLast(x => x.no === no);
    return f ? bytes.subarray(f.payload, f.end) : null;
}

/** The message with that field set to `value`, and every other field byte for byte as it was. */
export function setField(bytes: Uint8Array, no: number, value: Uint8Array) {
    const kept = fieldsOf(bytes).filter(f => f.no !== no).flatMap(f => [...bytes.subarray(f.start, f.end)]);
    return Uint8Array.from([...kept, ...varint(no * 8 + 2), ...varint(value.length), ...value]);
}

// ---- Server list ----
// The mixed layout is a list of Discord folder entries. Fluxer keeps its own list of folders for its servers. Fluxer
// servers follow Fluxer's list (their order, and which folder they are in); Discord servers stay where they are.

export interface LayoutEntry {
    guildIds: string[];
    folderId?: number;
    folderName?: string;
    folderColor?: number;
    /** The folder's ID on Fluxer, once it holds Fluxer servers */
    fluxerFolderId?: number;
}
export interface FluxerFolder { id: number; name?: string | null; color?: number | null; flags?: number; icon?: string; guild_ids: string[]; }

/** A Fluxer folder's ID in Discord's list: far above Fluxer's IDs, which have to stay below 2^31 - 1 */
export const FLUXER_FOLDER_BASE = 9e12;
const fluxerIdOf = (e: LayoutEntry) => e.fluxerFolderId ?? (e.folderId != null && e.folderId >= FLUXER_FOLDER_BASE ? e.folderId - FLUXER_FOLDER_BASE : undefined);

/** Fluxer's folders as Discord entries. The folder with the ID -1 holds the servers in no folder. */
export const entriesOf = (list: FluxerFolder[]): LayoutEntry[] => list.flatMap(f => f.id === -1
    ? f.guild_ids.map(id => ({ guildIds: [id] }))
    // 0 is the color Fluxer stores for none
    : [{ guildIds: f.guild_ids, folderId: FLUXER_FOLDER_BASE + f.id, fluxerFolderId: f.id, folderName: f.name ?? undefined, folderColor: f.color || undefined }]);

/** Puts `items` into the places of `seq` that `isSlot` picks, in order. Leftover items go after the last place. */
function fillSlots<T>(seq: T[], isSlot: (x: T) => boolean, items: T[]) {
    const out: T[] = [];
    let next = 0, after = -1;
    for (const x of seq) {
        if (!isSlot(x)) out.push(x);
        else {
            if (next < items.length) out.push(items[next++]);
            after = out.length;
        }
    }
    out.splice(after < 0 ? out.length : after, 0, ...items.slice(next));
    return out;
}

/** The layout after Fluxer's list changed (in another Fluxer app). */
export function mergeFromFluxer(layout: LayoutEntry[], fluxer: FluxerFolder[], isFluxer: (id: string) => boolean): LayoutEntry[] {
    const incoming = entriesOf(fluxer);
    const fluxerFolders = new Set(incoming.map(fluxerIdOf).filter(id => id != null));
    const isSlot = (e: LayoutEntry) => e.folderId == null ? isFluxer(e.guildIds[0]) : fluxerFolders.has(fluxerIdOf(e)!);

    const items = incoming.map(item => {
        if (item.folderId == null) return item;
        const old = layout.find(e => e.folderId != null && fluxerIdOf(e) === item.fluxerFolderId);
        // A folder that also holds Discord servers keeps them in their places
        return old ? { ...old, folderName: item.folderName, folderColor: item.folderColor, fluxerFolderId: item.fluxerFolderId, guildIds: fillSlots(old.guildIds, isFluxer, item.guildIds) } : item;
    });
    return fillSlots(layout, isSlot, items)
        // A Fluxer server is only where Fluxer's list puts it
        .map(e => isSlot(e) || items.includes(e) ? e : { ...e, guildIds: e.guildIds.filter(id => !isFluxer(id)) })
        .filter(e => e.guildIds.length);
}

/**
 * Fluxer's list for a layout, and the layout with the Fluxer IDs it gave new folders. `current` is Fluxer's list as
 * it is: servers Discord doesn't show (unavailable ones) are kept, since Fluxer forgets what it is not sent.
 */
export function toFluxerFolders(layout: LayoutEntry[], isFluxer: (id: string) => boolean, current: FluxerFolder[]) {
    let next = Math.max(0, ...current.map(f => f.id), ...layout.map(e => fluxerIdOf(e) ?? 0)) + 1;
    const out: FluxerFolder[] = [];
    const placed = new Set<string>();
    const updated = layout.map(e => {
        const servers = e.guildIds.filter(isFluxer);
        servers.forEach(id => placed.add(id));
        if (!servers.length) return e;
        if (e.folderId == null) {
            const last = out.at(-1);
            if (last?.id === -1) last.guild_ids.push(...servers);
            else out.push({ id: -1, guild_ids: servers });
            return e;
        }
        const id = fluxerIdOf(e) ?? next++;
        const known = current.find(f => f.id === id);
        out.push({ id, name: e.folderName ?? null, color: e.folderColor ?? null, flags: known?.flags ?? 0, icon: known?.icon ?? "folder", guild_ids: servers });
        return { ...e, fluxerFolderId: id };
    });
    const unseen = current.flatMap(f => f.guild_ids).filter(id => !placed.has(id));
    if (unseen.length) out.push({ id: -1, guild_ids: unseen });
    return { folders: out, layout: updated };
}

/** Whether two Fluxer lists are the same layout */
export const sameFolders = (a: FluxerFolder[], b: FluxerFolder[]) => {
    const key = (l: FluxerFolder[]) => JSON.stringify(l.filter(f => f.guild_ids.length).map(f => [f.id, f.name ?? null, f.color || 0, f.guild_ids]));
    return key(a) === key(b);
};

/** A community's notification settings in Discord's form: Fluxer keys the channel overrides by channel, Discord lists them */
export const guildSettings = (s: any) => ({
    ...s,
    channel_overrides: Array.isArray(s.channel_overrides) ? s.channel_overrides
        : Object.entries<any>(s.channel_overrides ?? {}).map(([channel_id, o]) => ({ channel_id, ...o }))
});

// ---- Favorite GIFs ----
// Fluxer: SyncedPreferences.favorite_gifs (25) = { repeated entry (1) { url 1, proxy_url 2, width 3, height 4,
// map<string, { src 1, proxy_src 2, width 3, height 4 }> media 5, content_type 6 }, ... }, newest first.

export const FAVORITE_GIFS_FIELD = 25;
const text = (b: Uint8Array | undefined) => b ? new TextDecoder().decode(b) : "";
const VIDEO = /\.(mp4|webm)(\?|$)/i;
const FORMATS = ["webm", "mp4", "tinywebm", "tinymp4", "webp", "gif", "mediumgif", "tinywebp", "tinygif"];

/** A favorite GIF the way Discord's favorite GIF map holds it */
export interface FavoriteGif { format: number; src: string; width: number; height: number; order: number; gifSrc?: string; rawSrc?: string; }

/**
 * Fluxer's favorite GIFs as entries of Discord's favorite GIF map, keyed by URL, top first, ordered below `below`.
 * Fluxer adds a favorite at the end of its list and shows the list from the end, so its last entry is the top.
 */
export function favoriteGifs(prefs: Uint8Array, below = 0) {
    const settings = getField(prefs, FAVORITE_GIFS_FIELD);
    const entries = settings ? getFields(settings, 1).reverse() : [];
    const out: Record<string, FavoriteGif> = {};
    entries.forEach((e, i) => {
        const url = text(getField(e, 1) ?? undefined);
        if (!url) return;
        const media = new Map(getFields(e, 5).map(kv => [text(getField(kv, 1) ?? undefined), getField(kv, 2)]));
        const best = FORMATS.map(f => media.get(f)).find(Boolean) ?? null;
        // Fluxer's media proxy first, so that Discord never fetches from the GIF provider itself
        const src = best ? text(getField(best, 2) ?? undefined) || text(getField(best, 1) ?? undefined) : "";
        const finalSrc = src || text(getField(e, 2) ?? undefined) || url;
        // The address at the GIF provider itself, which Discord can show without Fluxer
        const rawSrc = best ? text(getField(best, 1) ?? undefined) : "";
        const video = text(getField(e, 6) ?? undefined).startsWith("video/") || VIDEO.test(finalSrc);
        // The GIF provider's own GIF of a video favorite, which saves converting it
        const gif = media.get("gif") ?? media.get("mediumgif");
        const gifSrc = video && gif ? text(getField(gif, 2) ?? undefined) || text(getField(gif, 1) ?? undefined) : "";
        out[url] = {
            ...(gifSrc && { gifSrc }),
            ...(rawSrc && rawSrc !== finalSrc && { rawSrc }),
            format: video ? 2 : 1, src: finalSrc,
            width: (best && getVarint(best, 3)) || getVarint(e, 3), height: (best && getVarint(best, 4)) || getVarint(e, 4),
            order: below - 1 - i
        };
    });
    return out;
}

/** Fluxer's synced preferences without the favorite GIF with that URL, every other byte unchanged. */
export function withoutFavoriteGif(prefs: Uint8Array, url: string) {
    const settings = getField(prefs, FAVORITE_GIFS_FIELD);
    if (!settings) return null;
    const kept = fieldsOf(settings).filter(f => f.no !== 1 || text(getField(settings.subarray(f.payload, f.end), 1) ?? undefined) !== url);
    if (kept.length === fieldsOf(settings).length) return null;
    return setField(prefs, FAVORITE_GIFS_FIELD, Uint8Array.from(kept.flatMap(f => [...settings.subarray(f.start, f.end)])));
}

/**
 * Fluxer's preferences with the favorite GIFs set to `urls`, top first (stored top last, as Fluxer keeps them). A URL
 * Fluxer has keeps its entry byte for byte; one it lacks is made from Discord's favorite (`discord`). The other
 * favorite GIF settings stay as they were.
 */
export function setFavoriteGifs(prefs: Uint8Array, urls: string[], discord: Record<string, FavoriteGif | undefined>) {
    const settings = getField(prefs, FAVORITE_GIFS_FIELD) ?? new Uint8Array();
    const known = new Map(fieldsOf(settings).filter(f => f.no === 1).map(f => {
        const entry = settings.subarray(f.payload, f.end);
        return [text(getField(entry, 1) ?? undefined), [...settings.subarray(f.start, f.end)]] as const;
    }));
    const enc = new TextEncoder();
    const bytesField = (no: number, value: Uint8Array | number[]) => [...varint(no * 8 + 2), ...varint(value.length), ...value];
    const entries = [...urls].reverse().flatMap(url => {
        if (known.has(url)) return known.get(url)!;
        const g = discord[url];
        if (!g) return [];
        const type = g.format === 2 ? (/\.mp4(\?|$)/i.test(g.src) ? "video/mp4" : "video/webm") : "image/gif";
        return bytesField(1, [
            ...bytesField(1, enc.encode(url)), ...bytesField(2, enc.encode(g.src)),
            ...varint(3 * 8), ...varint(g.width || 0), ...varint(4 * 8), ...varint(g.height || 0),
            ...bytesField(6, enc.encode(type))
        ]);
    });
    const others = fieldsOf(settings).filter(f => f.no !== 1).flatMap(f => [...settings.subarray(f.start, f.end)]);
    return setField(prefs, FAVORITE_GIFS_FIELD, Uint8Array.from([...entries, ...others]));
}

/**
 * The favorite GIFs both platforms should have, top first. `discord` and `fluxer` are each platform's list, top first;
 * `last` is Fluxer's list as of the previous mirroring, which tells a GIF removed on Fluxer from one added on Discord.
 * Without one (the first mirroring) every GIF of both is kept, Fluxer's first.
 *
 * A GIF missing on Discord is never taken as removed there: Discord saves its list on its own schedule and may not
 * have saved it yet. Removing a favorite in Discord's picker removes it on Fluxer directly.
 */
export function mirrorGifs(discord: string[], fluxer: string[], last: string[] | undefined) {
    const inFluxer = new Set(fluxer), before = new Set(last ?? []);
    // On Discord only: added there, unless Fluxer had it at the previous mirroring and so it was removed on Fluxer
    const keep = (url: string) => inFluxer.has(url) || !before.has(url);
    const added = [...fluxer, ...discord].filter(url => !before.has(url));
    const kept = (last ?? []).filter(url => inFluxer.has(url) || discord.includes(url));
    return [...new Set([...added, ...kept])].filter(keep);
}

/** A favorite hosted on Discord (by its Discord address) has a copy in Fluxer's saved media. `live`: the copies still there. */
type Copies = Record<string, { url: string; meme: string; }>;

/** Fluxer's side of the mirroring by Discord addresses: its list of favorite GIFs (`listed`) and the copies it has. */
export const withCopies = (listed: string[], copies: Copies, live: Set<string>) =>
    [...new Set([...listed, ...Object.keys(copies).filter(url => live.has(copies[url].meme))])];

/** What Fluxer's list of favorite GIFs is to hold of the mirrored list: everything but the favorites it has a copy of. */
export const fluxerSide = (all: string[], copies: Copies, live: Set<string>) =>
    all.filter(url => !(copies[url] && live.has(copies[url].meme))).map(url => copies[url]?.url ?? url);

/**
 * A Tenor favorite as Fluxer's own client adds one, a provider item. Fluxer can't read the favorite it makes of a list
 * entry that is a Tenor page, and shows that one as a missing file.
 */
export function tenorFavorite(url: string, g: Pick<FavoriteGif, "format" | "src" | "width" | "height">) {
    let slug: string | undefined;
    try {
        slug = /^https:\/\/(?:www\.)?tenor\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?view\/([^/?#]+)/i.exec(url)?.[1];
        slug &&= decodeURIComponent(slug);
    } catch { return; }
    if (!slug) return;
    const content_type = g.format === 2 ? (/\.mp4(\?|$)/i.test(g.src) ? "video/mp4" : "video/webm") : "image/gif";
    return { source: { type: "provider", provider: "tenor", slug: `view/${slug}`, url }, preview: { width: g.width, height: g.height, content_type, proxy_url: g.src } };
}

/**
 * The picker's favorites, Discord's and the Fluxer-only ones, numbered together by the mirrored list (`mirrored`, top
 * first): each platform's own numbers count a different list. What isn't mirrored yet was just added, and goes on top.
 */
export function orderGifs<T extends { order: number; }>(gifs: Record<string, T>, mirrored: string[]): Record<string, T> {
    const place = new Map(mirrored.map((url, i) => [url, mirrored.length - i]));
    const added = Object.keys(gifs).filter(url => !place.has(url)).sort((a, b) => gifs[a].order - gifs[b].order);
    added.forEach((url, i) => place.set(url, mirrored.length + 1 + i));
    return Object.fromEntries(Object.entries(gifs).map(([url, g]) => [url, { ...g, order: place.get(url)! }]));
}

// ---- Emoji in message text ----

export interface EmojiRef { id: string; name: string; animated: boolean; start: number; end: number; }

// <:name:id>, and a link to an emoji image as FakeNitro writes one, plain or masked ([name](url))
const EMOJI_TEXT = /<(a?):(\w+):(\d{15,})>|(?:\[([^\]\n]*)\]\()?(https?:\/\/[^\s()<>]+?\/emojis\/(\d{15,})\.(webp|gif|png)(?:\?[^\s()<>]*)?)(\))?/g;

/** The custom emoji in a message's text, in order */
export function findEmojis(content: string): EmojiRef[] {
    const out: EmojiRef[] = [];
    for (const m of content.matchAll(EMOJI_TEXT)) {
        let start = m.index!, text = m[0];
        if (m[3]) {
            out.push({ id: m[3], name: m[2], animated: m[1] === "a", start, end: start + text.length });
            continue;
        }
        // "[x](url" without its ")" is a bracket followed by a plain link
        if (m[4] != null && !m[8]) {
            const skip = text.indexOf(m[5]);
            start += skip;
            text = text.slice(skip);
        }
        const url = URL.parse(m[5]);
        const name = url?.searchParams.get("name") || (m[8] ? m[4] : "") || "emoji";
        out.push({ id: m[6], name: name.replace(/\W+/g, "_") || "emoji", animated: m[7] === "gif" || url?.searchParams.get("animated") === "true", start, end: start + text.length });
    }
    return out;
}

/** The text with each emoji replaced by what `replace` gives for it */
export function replaceEmojis(content: string, replace: (e: EmojiRef) => string) {
    let out = "", at = 0;
    for (const e of findEmojis(content)) {
        out += content.slice(at, e.start) + replace(e);
        at = e.end;
    }
    return out + content.slice(at);
}

// ---- Errors ----

// Fluxer error codes Discord's client reacts to, as Discord's numbers. Others become 0 (a generic error).
const ERROR_CODES: Record<string, number> = {
    UNKNOWN_CHANNEL: 10003, UNKNOWN_GUILD: 10004, UNKNOWN_INVITE: 10006, UNKNOWN_MEMBER: 10007, UNKNOWN_MESSAGE: 10008,
    UNKNOWN_ROLE: 10011, UNKNOWN_USER: 10013, UNKNOWN_EMOJI: 10014, UNKNOWN_STICKER: 10060, MAX_GUILDS: 30001,
    MAX_FRIENDS: 30002, MAX_INVITES: 30016, FILE_SIZE_TOO_LARGE: 40005, MISSING_ACCESS: 50001, ACCESS_DENIED: 50001,
    CANNOT_SEND_EMPTY_MESSAGE: 50006, CANNOT_SEND_MESSAGES_TO_USER: 50007, MISSING_PERMISSIONS: 50013,
    INVALID_FORM_BODY: 50035, VALIDATION_ERROR: 50035, NOT_FRIENDS_WITH_USER: 80004
};

/**
 * A Fluxer error body in Discord's form. Fluxer lists field errors ([{path: "a.b", code, message}]); Discord nests
 * them ({a: {b: {_errors: [{code, message}]}}}), and its client hangs on a list where it expects the nesting.
 */
export function discordError(body: any) {
    if (!body || typeof body !== "object" || typeof body.code !== "string") return body;
    const out: any = { message: body.message, code: ERROR_CODES[body.code] ?? 0, fluxer_code: body.code };
    if (body.retry_after != null) Object.assign(out, { retry_after: body.retry_after, global: !!body.global });
    if (Array.isArray(body.errors)) {
        out.message = "Invalid Form Body";
        out.errors = {};
        for (const e of body.errors) {
            let node = out.errors;
            for (const key of String(e?.path || "_root").split(".")) node = node[key] ??= {};
            (node._errors ??= []).push({ code: e?.code ?? "BASE_TYPE_INVALID", message: e?.message ?? "" });
        }
    }
    return out;
}

// ---- Favorites ----

/** An item of Fluxer's Favorites. Its media is a stored copy, a file of a message, a GIF provider's GIF or a link. */
export interface Favorite {
    id: string; kind: string; name: string; alt_text: string | null; tags: string[]; url: string; proxy_url: string | null;
    content_type: string | null; duration: number | null; media: Record<string, { proxy_src: string; }> | null;
    source: { provider: string | null; slug: string | null; url: string | null; }; status: string; stored: boolean;
    width?: number | null; height?: number | null; last_used_at?: string | null;
}

/** The name of the file behind a favorite, or "" for an address without one */
export function favoriteFile(f: Pick<Favorite, "url">) {
    const name = URL.parse(f.url)?.pathname.split("/").pop() ?? "";
    try {
        return decodeURIComponent(name);
    } catch {
        return name;
    }
}

/** The file type to show: the file's own extension, else its MIME subtype. A GIF provider's address names no file. */
export const extension = (f: Pick<Favorite, "kind" | "url" | "content_type" | "source">) =>
    (f.kind === "link" ? "link" : f.source.provider ? "gif"
        : favoriteFile(f).match(/\.(\w{1,5})$/)?.[1] ?? f.content_type?.split("/")[1] ?? f.kind).toUpperCase();

/** Favorites of one kind ("all" for every one) with each word of the query in the name, alt text, file name or tags. */
export function filterFavorites(list: Favorite[], kind: string, query: string) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return list.filter(f => {
        if (kind !== "all" && f.kind !== kind) return false;
        const text = [f.name, f.alt_text ?? "", favoriteFile(f), f.source.slug ?? "", ...f.tags].join("\n").toLowerCase();
        return words.every(w => text.includes(w.replace(/^#(?=.)/, "")));
    });
}

/**
 * Favorites without the second entry of a file Fluxer lists twice: a favorite GIF hosted on Discord gets a stored copy
 * on Fluxer, and Fluxer makes another favorite of the copy's address when it joins the favorite GIFs.
 */
export function withoutTwins<T extends Pick<Favorite, "url" | "stored">>(list: T[]) {
    const plain = (f: T) => f.url.split("?")[0];
    const stored = new Set(list.filter(f => f.stored).map(plain));
    return list.filter(f => f.stored || !stored.has(plain(f)));
}

export const parseTags = (s: string) => [...new Set(s.split(",").map(t => t.trim()).filter(Boolean))];

/** The name Fluxer suggests for a file: its title, or its file name without the extension and separators */
/** Matches a favorite's link at the start of a text, as Fluxer marks them, with its file name as the first group */
export function favoriteLink(text: string) {
    const m = /^https?:\/\/[^\s<>?#]+\/([^\s<>?#/]+)(?:\?[^\s<>#]*)?#favourite(?![\w-])/.exec(text);
    try {
        if (m) m[1] = decodeURIComponent(m[1]);
    } catch { } // not encoded properly, shown as it is
    return m;
}

export const mediaName = (a: { title?: string; filename?: string; }) =>
    (a.title?.trim() || (a.filename ?? "").replace(/\.[^.]+$/, "").replace(/[-_]/g, " ").trim() || "Media").slice(0, 100);
