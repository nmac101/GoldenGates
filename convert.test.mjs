// Run with: node --test
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// The plugin imports its files the way Equicord's bundler wants them: without an extension
registerHooks({
    resolve(specifier, context, next) {
        try {
            return next(specifier, context);
        } catch {
            return next(specifier + ".ts", context);
        }
    }
});
const { FLUXER_FOLDER_BASE: B, channelMoves, linkChannelBody, discordError, guildSettings, findEmojis, replaceEmojis, favoriteGifs, mirrorGifs, filterFavorites, splitStatus, withoutTwins, withCopies, fluxerSide, tenorFavorite, favoriteFile, favoriteLink, extension, mediaName, parseTags, orderGifs, setFavoriteGifs, withoutFavoriteGif, fix, getField, getFields, getVarint, guild, mergeFromFluxer, sameFolders, toFluxerFolders, memberListId, presence, fluxerPresence, setField, shape, searchQuery, searchResult, subscription } = await import("./convert.ts");
const { ids, leaks, leaksJson } = await import("./scan.ts");

const SELF = "100000000000000001";
const FRIEND = "200000000000000002";
const DISCORD_CHANNEL = "300000000000000003";
const ctx = { self: SELF, mine: { id: "900000000000000009", username: "me" }, isDiscord: id => id === DISCORD_CHANNEL };

const varint = n => {
    const out = [];
    for (n = BigInt(n); n >= 128n; n >>= 7n) out.push(Number(n & 127n) | 128);
    return String.fromCharCode(...out, Number(n));
};
const fixed64 = n => String.fromCharCode(...Array.from({ length: 8 }, (_, i) => Number(BigInt(n) >> BigInt(8 * i) & 255n)));

test("a YouTube player takes its thumbnail's size, other videos keep theirs", () => {
    const thumbnail = { width: 1280, height: 720 }, size = { width: 480, height: 360 };
    const [m] = shape([{ id: "5", author: { id: "2" }, attachments: [], embeds: [
        { thumbnail, video: { url: "https://www.youtube.com/embed/a", ...size } },
        { thumbnail, video: { url: "https://example.com/a.mp4", ...size } },
        { video: { url: "https://www.youtube.com/embed/a", ...size } }
    ] }]);
    assert.deepEqual(m.embeds.map(e => e.video.width + "x" + e.video.height), ["1280x720", "480x360", "480x360"]);
});

test("a favorite sent as a link loses Fluxer's #favourite mark, which would end up in the image's signature", () => {
    const url = "https://fluxerusercontent.com/attachments/1/2/a.gif?ex=1&is=1&hm=ab", marked = { url: url + "#favourite", proxy_url: url + "#favourite" };
    const [m] = shape([{ id: "5", author: { id: "2" }, attachments: [], embeds: [{ image: { ...marked, flags: 32 }, thumbnail: marked, video: marked }] }]);
    const [e] = m.embeds;
    assert.deepEqual(e.image, { url, proxy_url: url + "&animated=true", flags: 32 });
    assert.deepEqual([e.thumbnail, e.video], [{ url, proxy_url: url }, { url, proxy_url: url }]);
});

test("fix swaps the Fluxer account for the Discord one and records every Fluxer ID", () => {
    const out = fix({
        id: "400000000000000004", channel_id: "500000000000000005", nonce: "600000000000000006",
        content: `hi <@${SELF}> <:wave:700000000000000007> <#${DISCORD_CHANNEL}> 800000000000000008`,
        author: { id: FRIEND, username: "friend", flags: 64, system: true },
        mentions: [{ id: SELF, username: "fluxer-me" }],
        owner_id: SELF
    }, ctx);

    assert.equal(out.mentions[0], ctx.mine);
    assert.equal(out.owner_id, ctx.mine.id);
    assert.equal(fix({ id: "1", channel_id: SELF }, ctx).channel_id, SELF, "a message in Personal Notes stays there");
    assert.ok(out.content.startsWith(`hi <@${ctx.mine.id}> `));
    assert.equal(out.author.flags, 0);
    assert.equal(out.author.system, false);
    for (const id of [FRIEND, "400000000000000004", "500000000000000005", "700000000000000007"]) assert.ok(ids.has(id), id);
    // not the Discord account, not what Discord already knows, not Discord's own nonce, not a number someone typed
    for (const id of [ctx.mine.id, DISCORD_CHANNEL, "600000000000000006", "800000000000000008"]) assert.ok(!ids.has(id), id);
});

test("leaks finds a Fluxer ID in every encoding Discord uses", () => {
    ids.add(FRIEND);
    assert.ok(leaks(`/channels/@me/${FRIEND}`));
    assert.ok(leaksJson({ location: { channel_id: FRIEND } }));
    assert.ok(leaks(btoa(JSON.stringify({ location_channel_id: FRIEND }))), "base64 JSON header");
    assert.ok(leaks("\x08" + varint(FRIEND)), "protobuf varint");
    assert.ok(leaks("\x09" + fixed64(FRIEND)), "protobuf fixed64");
    assert.ok(leaksJson({ settings: btoa("\x0a\x0b\x08" + varint(FRIEND) + "\x10\x01") }), "base64 protobuf in JSON");
    assert.ok(leaks(btoa("\x08" + varint(FRIEND)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")), "base64url");

    assert.ok(leaks("/api/v9/track/" + btoa("\x08" + varint(FRIEND)).replace(/=+$/, "")), "base64 glued to a path");

    assert.ok(!leaks(`/channels/@me/${DISCORD_CHANNEL}`));
    assert.ok(!leaksJson({ settings: btoa("\x08" + varint(DISCORD_CHANNEL)), token: "abcdefghijklmnopqrstuvwxyz012345" }));
    assert.ok(!leaks(undefined));
});

test("shape fills in what Discord expects on messages", () => {
    const [m] = shape([{ id: "1", author: { id: "2" }, reactions: [{ count: 2, emoji: { name: "👍" } }], referenced_message: { id: "0", author: { id: "2" } } }]);
    assert.deepEqual(m.mentions, []);
    assert.deepEqual(m.reactions[0].count_details, { burst: 0, normal: 2 });
    assert.equal(m.reactions[0].me, false);
    assert.deepEqual(m.referenced_message.components, []);
    assert.deepEqual(shape({ id: "1", author: { id: "2" }, mention_channels: [{ id: "3", name: "general", type: 0 }] }).mention_channels, [], "Fluxer's guild-less channel mentions are dropped");

    const [withSticker] = shape([{ id: "4", author: { id: "2" }, stickers: [{ id: "6", name: "hi", animated: true }] }]);
    assert.deepEqual(withSticker.sticker_items, [{ id: "6", name: "hi", format_type: 4 }]);

    const [forward] = shape([{ id: "3", author: { id: "2" }, message_snapshots: [{ content: "hi", timestamp: "2026-01-01T00:00:00Z" }] }]);
    assert.equal(forward.message_snapshots[0].message.content, "hi");
    assert.deepEqual(forward.message_snapshots[0].message.attachments, []);

    const gif = "https://media.example/attachments/1/2/a.gif?ex=1";
    const [media] = shape([{ id: "5", author: { id: "2" }, attachments: [{ proxy_url: gif, flags: 32 }, { proxy_url: gif, flags: 0 }], embeds: [{ type: "image", image: { proxy_url: gif, flags: 32 } }, { type: "rich" }] }]);
    assert.equal(media.attachments[0].proxy_url, gif + "&animated=true", "animated media stays animated when resized");
    assert.equal(media.attachments[1].proxy_url, gif);
    assert.equal(media.embeds[0].image.proxy_url, gif + "&animated=true");
    assert.deepEqual(media.embeds[1], { type: "rich", flags: 0, content_scan_version: -1 });

    const [named] = shape([{ id: "7", author: { id: "2" }, attachments: [{ filename: "cat.png", title: "cat.png" }, { filename: "a.txt", title: "notes" }] }]);
    assert.equal(named.attachments[0].title, "cat", "the extension isn't shown twice");
    assert.equal(named.attachments[1].title, "notes");
    const [spoiled] = shape([{ id: "8", author: { id: "2" }, attachments: [{ filename: "cat.png", flags: 8 }, { filename: "SPOILER_dog.png", flags: 8 }] }]);
    assert.deepEqual(spoiled.attachments.map(a => a.filename), ["SPOILER_cat.png", "SPOILER_dog.png"], "Fluxer's spoiler flag becomes Discord's file name prefix");

    const [nsfw] = shape([{ id: "6", author: { id: "2" }, attachments: [{ flags: 16 | 32 | 8 }], embeds: [{ type: "image", flags: 16 }] }]);
    assert.equal(nsfw.attachments[0].flags, 32 | 8, "Fluxer's explicit flag doesn't make Discord blur it; spoiler stays");
    assert.equal(nsfw.attachments[0].content_scan_version, -1, "nor does Discord's missing scan");
    assert.equal(nsfw.embeds[0].flags, 0);

    const [ringing, ended] = shape([
        { id: "8", type: 3, author: { id: "2" }, call: { participants: ["2", "9"], ended_timestamp: null } },
        { id: "9", type: 3, author: { id: "2" }, call: { participants: ["2", "9"], ended_timestamp: "2026-01-01T00:00:00Z" } }
    ]);
    assert.deepEqual(ringing.call.participants, ["2"], "a new call has only its caller in it, as on Discord");
    assert.deepEqual(ended.call.participants, ["2", "9"]);
    assert.deepEqual(shape({ id: "10", type: 2, author: { id: "2" }, mentions: [] }).mentions, [{ id: "2" }], "who left a group");

    const pins = shape({ items: [{ message: { id: "1", author: { id: "2" } } }], has_more: false });
    assert.deepEqual(pins.items[0].message.embeds, []);
    assert.deepEqual(shape({ token: null }), { token: null });
    assert.deepEqual(shape({ user: { id: "2" }, user_profile: {}, mutual_guilds: [{ id: "1", nick: null }] }).mutual_guilds, [{ id: "1", nick: null }]);
});

test("message search goes to Fluxer's form and comes back in Discord's", () => {
    const q = new URLSearchParams("content=hi&author_id=5&author_id=6&has=image&has=-link&channel_id=7&pinned=true&sort_by=timestamp&offset=50");
    assert.deepEqual(searchQuery("guilds", "1", q), {
        context_guild_id: "1", hits_per_page: 25, page: 3, content: "hi", author_id: ["5", "6"], has: ["image"], exclude_has: ["link"],
        channel_ids: ["7"], pinned: true, sort_by: "timestamp"
    });
    assert.equal(searchQuery("channels", "2", new URLSearchParams()).context_channel_id, "2");
    const { status, body } = searchResult({ total: 1, messages: [{ id: "3", author: { id: "2" } }] });
    assert.equal(status, 200);
    assert.equal(body.total_results, 1);
    assert.deepEqual(body.messages[0][0].embeds, []);
    assert.equal(searchResult({ indexing: true }).status, 202);
});

test("channelMoves turns Discord's positions into the neighbour each moved channel goes after", () => {
    const cat = { id: "10", type: 4, position: 0 };
    const a = { id: "1", type: 0, position: 0, parent_id: "10" }, b = { id: "2", type: 0, position: 1, parent_id: "10" };
    const c = { id: "3", type: 0, position: 2, parent_id: "10" }, v = { id: "4", type: 2, position: 0, parent_id: "10" };
    const root = { id: "5", type: 0, position: 0 }, cat2 = { id: "11", type: 4, position: 1 };
    const all = [cat, a, b, c, v, root, cat2];
    // c dragged to the top: Discord renumbers the whole category
    assert.deepEqual(channelMoves(all, [{ id: "3", position: 0 }, { id: "1", position: 1 }, { id: "2", position: 2 }]), [
        { id: "3", preceding_sibling_id: null }, { id: "1", preceding_sibling_id: "3" }, { id: "2", preceding_sibling_id: "1" }
    ]);
    // a moved into the other category, keeping lock_permissions
    assert.deepEqual(channelMoves(all, [{ id: "1", position: 0, parent_id: "11", lock_permissions: true }]),
        [{ id: "1", parent_id: "11", lock_permissions: true, preceding_sibling_id: null }]);
    // categories swapped: the first goes after the root channels
    assert.deepEqual(channelMoves(all, [{ id: "11", position: 0 }, { id: "10", position: 1 }]),
        [{ id: "11", preceding_sibling_id: "5" }, { id: "10", preceding_sibling_id: "11" }]);
});

test("fluxerPresence puts the game into the custom status and drops Discord emoji IDs", () => {
    const custom = { type: 4, state: "brb", emoji: { name: "🍕", id: null } };
    assert.deepEqual(fluxerPresence("dnd", [custom, { type: 0, name: "Minecraft" }]),
        { status: "dnd", afk: false, custom_status: { text: "brb · \u2060Playing Minecraft", emoji_name: "🍕" } });
    assert.deepEqual(fluxerPresence("idle", [{ type: 0, name: "Minecraft" }]).custom_status, { text: "\u2060Playing Minecraft" });
    assert.deepEqual(fluxerPresence("online", [{ type: 4, emoji: { name: "pepe", id: "123" } }]).custom_status, null);
    assert.equal(fluxerPresence("unknown", []).status, "online");
    assert.equal(fluxerPresence("online", [{ type: 0, name: "x".repeat(200) }]).custom_status.text.length, 128);
});

test("an activity survives the way through a Fluxer custom status", () => {
    const send = (...activities) => presence({ user: { id: FRIEND }, status: "online", custom_status: fluxerPresence("online", activities).custom_status }).activities
        .map(({ type, name, details, state }) => ({ type, name, details, state }));
    const custom = { type: 4, name: "Custom Status", details: undefined, state: "a · b — c" };
    const song = { type: 2, name: "Spotify", details: "One — Two · Three", state: "Artist" };
    const game = { type: 0, name: "osu!", details: undefined, state: "Idle" };
    assert.deepEqual(send(custom, song), [custom, song]);
    assert.deepEqual(send(song, game), [game]);
    // cut at 128 characters, never inside an emoji
    const long = send({ ...game, state: "x" + "🍕".repeat(100) })[0];
    assert.ok(long.state.isWellFormed() && long.name === "osu!");
    // what somebody typed stays their text
    assert.deepEqual(splitStatus("Playing with my cat"), { text: "Playing with my cat" });
});

test("presence turns a custom status into a type 4 activity", () => {
    const p = presence({ user: { id: FRIEND }, status: "idle", mobile: true, custom_status: { text: "brb" } });
    assert.deepEqual(p.clientStatus, { mobile: "idle" });
    assert.equal(p.activities[0].type, 4);
    assert.equal(p.activities[0].state, "brb");
    assert.deepEqual(presence({ user: { id: FRIEND } }).clientStatus, {});
});

test("guild builds the GUILD_CREATE Discord's client expects", () => {
    const g = guild({
        id: "1", member_count: 3, joined_at: "2026-01-01T00:00:00Z",
        properties: { name: "Fluxer HQ", owner_id: "2", icon: null },
        roles: [{ id: "1", name: "@everyone", color: 0, permissions: "0" }],
        emojis: [{ id: "5", name: "wave" }],
        stickers: [{ id: "6", name: "hi", animated: true, tags: ["wave", "hello"] }],
        channels: [{ id: "7", type: 0, name: "general" }, { id: "8", type: 998, name: "link", url: "https://example.com/" }, { id: "10", type: 999 }],
        members: [{ user: { id: "2" }, roles: [] }],
        threads: [{ id: "9", type: 11, parent_id: "7", name: "a thread" }]
    });
    assert.deepEqual(g.threads.map(c => [c.id, c.flags]), [["9", 0]]);
    assert.equal(g.properties.name, "Fluxer HQ");
    assert.deepEqual(g.properties.features, ["ROLE_ICONS"]);
    assert.equal(g.data_mode, "full");
    assert.deepEqual(g.channels.map(c => c.id), ["7", "8"]);
    assert.deepEqual([g.channels[1].type, g.channels[1].topic], [6, "https://example.com/"]);
    assert.deepEqual(g.roles[0].colors, { primary_color: 0, secondary_color: null, tertiary_color: null });
    assert.deepEqual([g.stickers[0].guild_id, g.stickers[0].format_type, g.stickers[0].tags], ["1", 4, "wave,hello"]);
    assert.equal(g.members[0].pending, false);
});

test("linkChannelBody puts a link channel's address where Fluxer has it", () => {
    assert.deepEqual(linkChannelBody({ type: 6, name: "docs", parent_id: "1", sku_id: "https://a.b/", branch_id: null }),
        { type: 998, name: "docs", parent_id: "1", url: "https://a.b/" });
    assert.deepEqual(linkChannelBody({ name: "docs", topic: "https://c.d/" }), { type: 998, name: "docs", url: "https://c.d/" });
    // an edit that leaves the address alone doesn't name one
    assert.equal(JSON.stringify(linkChannelBody({ name: "docs", topic: undefined })), '{"name":"docs","type":998}');
});

test("member list IDs and subscriptions follow Discord's rules", () => {
    assert.equal(memberListId([]), "everyone");
    assert.equal(memberListId([{ id: "1", allow: "0", deny: "2048" }]), "everyone");
    // the same overwrites in any order give the same list
    const a = memberListId([{ id: "5", allow: "1024" }, { id: "3", deny: "1024" }]);
    assert.equal(a, memberListId([{ id: "3", deny: "1024" }, { id: "5", allow: "1024" }]));
    assert.match(a, /^\d+$/);
    assert.deepEqual(subscription({ typing: true, channels: { 7: [[0, 99]] } }), { active: true, typing: true, member_list_channels: { 7: [[0, 99]] } });
    assert.deepEqual(subscription({ threads: true, thread_member_lists: ["9"] }), { active: true, typing: true, threads: true, thread_member_lists: ["9"] });
});

test("setField keeps every other field of a protobuf message as it was", () => {
    // field 20 (bytes), field 3 (varint 300), field 9 (fixed32), field 10 (fixed64), as the head of a real snapshot would have them
    const original = Uint8Array.from([0xa2, 0x01, 0x03, 1, 2, 3, 0x18, 0xac, 0x02, 0x4d, 1, 2, 3, 4, 0x51, 1, 2, 3, 4, 5, 6, 7, 8]);
    const value = new TextEncoder().encode(JSON.stringify({ layout: "x".repeat(300) }));

    assert.equal(getField(original, 707070), null);
    const once = setField(original, 707070, value);
    assert.deepEqual([...once.subarray(0, original.length)], [...original]);
    assert.deepEqual([...getField(once, 707070)], [...value]);
    assert.deepEqual([...getField(once, 20)], [1, 2, 3]);

    // setting it again replaces it instead of adding a second one
    const twice = setField(once, 707070, Uint8Array.from([7]));
    assert.equal(twice.length, original.length + 4 + 1 + 1);
    assert.deepEqual([...getField(twice, 707070)], [7]);
    assert.deepEqual([...setField(new Uint8Array(), 707070, value).subarray(-value.length)], [...value]);
    // a damaged message is refused, not half-copied
    assert.throws(() => getField(Uint8Array.from([0xa2, 0x01, 0x09, 1]), 20));
    assert.throws(() => setField(Uint8Array.from([0x0b]), 1, value));
});

test("server list: Fluxer servers follow Fluxer's list, Discord servers stay put", () => {
    const isFluxer = id => id.startsWith("f");
    // d = Discord server, f = Fluxer server. A mixed folder (Fluxer's folder 3) and a Discord folder.
    const layout = [
        { guildIds: ["d1"] },
        { guildIds: ["f1"] },
        { guildIds: ["d2", "f2", "d3", "f3"], folderId: B + 3, folderName: "mix", fluxerFolderId: 3 },
        { guildIds: ["d4"], folderId: 55, folderName: "discord" },
        { guildIds: ["f4"] }
    ];
    const { folders, layout: withIds } = toFluxerFolders(layout, isFluxer, []);
    assert.deepEqual(folders.map(f => [f.id, f.guild_ids]), [[-1, ["f1"]], [3, ["f2", "f3"]], [-1, ["f4"]]]);
    // nothing changes when Fluxer's list says what we just wrote
    assert.equal(JSON.stringify(mergeFromFluxer(withIds, folders, isFluxer)), JSON.stringify(withIds));

    // In the Fluxer app: f3 moves out of the folder to the top, f4 into the folder, and the folder is renamed
    const moved = [{ id: -1, guild_ids: ["f3", "f1"] }, { id: 3, name: "renamed", color: 0, guild_ids: ["f4", "f2"] }];
    const merged = mergeFromFluxer(withIds, moved, isFluxer);
    // The places Fluxer servers held are filled in Fluxer's new order: f3, f1, then the folder
    assert.deepEqual(merged.map(e => e.guildIds), [["d1"], ["f3"], ["f1"], ["d4"], ["d2", "f4", "d3", "f2"]]);
    assert.equal(merged[4].folderName, "renamed");

    // The folder is deleted in the Fluxer app: its Discord servers keep a folder of their own
    const gone = mergeFromFluxer(withIds, [{ id: -1, guild_ids: ["f1", "f2", "f3", "f4"] }], isFluxer);
    assert.deepEqual(gone.map(e => e.guildIds), [["d1"], ["f1"], ["d2", "d3"], ["d4"], ["f2"], ["f3"], ["f4"]]);

    // A new community joined in the Fluxer app shows up where Fluxer put it
    const joined = mergeFromFluxer(withIds, [...folders, { id: -1, guild_ids: ["f5"] }], isFluxer);
    assert.deepEqual(joined.at(-1).guildIds, ["f5"]);
});

test("server list: a Discord folder that gets Fluxer servers gets a Fluxer folder ID", () => {
    const isFluxer = id => id.startsWith("f");
    const current = [{ id: 4, name: "old", guild_ids: ["f9"] }, { id: -1, guild_ids: ["f1"] }];
    const { folders, layout } = toFluxerFolders([{ guildIds: ["d1", "f1"], folderId: 3000000000, folderName: "new" }], isFluxer, current);
    assert.equal(layout[0].fluxerFolderId, 5);
    assert.ok(folders.every(f => f.id < 2 ** 31 - 1));
    assert.deepEqual(folders.map(f => [f.id, f.guild_ids]), [[5, ["f1"]], [-1, ["f9"]]], "f9 isn't shown, but isn't dropped either");
    assert.ok(sameFolders([{ id: -1, color: null, guild_ids: ["a"] }], [{ id: -1, color: 0, guild_ids: ["a"] }, { id: 2, guild_ids: [] }]));
});

test("favorite GIFs come out of Fluxer's preferences in Discord's shape, and one can be taken out", () => {
    const enc = new TextEncoder();
    const v = n => n < 128 ? [n] : [n % 128 | 128, ...v(Math.floor(n / 128))];
    const msg = (no, bytes) => [...v(no * 8 + 2), ...v(bytes.length), ...bytes];
    const str = (no, s) => msg(no, [...enc.encode(s)]);
    const media = (key, src, proxy) => msg(5, [...str(1, key), ...msg(2, [...str(1, src), ...str(2, proxy), 3 * 8, 100, 4 * 8, 50])]);
    const a = [...str(1, "https://klipy.com/a"), ...media("webm", "https://x/a.webm", "https://proxy/a.webm"), ...media("gif", "https://x/a.gif", "https://proxy/a.gif"), ...str(6, "video/webm")];
    const b = [...str(1, "https://klipy.com/b"), ...str(2, "https://proxy/b.gif"), 3 * 8, 10, 4 * 8, 20];
    const settings = [...msg(1, a), ...msg(1, b), 3 * 8, 1];
    const prefs = Uint8Array.from([0x0a, 2, 9, 9, ...msg(25, settings)]);

    // Fluxer's last entry is its top favorite
    const gifs = favoriteGifs(prefs, 5);
    assert.deepEqual(Object.keys(gifs), ["https://klipy.com/b", "https://klipy.com/a"]);
    assert.deepEqual(gifs["https://klipy.com/a"], { gifSrc: "https://proxy/a.gif", rawSrc: "https://x/a.webm", format: 2, src: "https://proxy/a.webm", width: 100, height: 50, order: 3 });
    assert.deepEqual(gifs["https://klipy.com/b"], { format: 1, src: "https://proxy/b.gif", width: 10, height: 20, order: 4 });

    const fewer = withoutFavoriteGif(prefs, "https://klipy.com/a");
    assert.deepEqual(Object.keys(favoriteGifs(fewer)), ["https://klipy.com/b"]);
    assert.deepEqual([...fewer.subarray(0, 4)], [0x0a, 2, 9, 9], "other preferences untouched");
    assert.equal(withoutFavoriteGif(prefs, "https://nope"), null);
    assert.deepEqual(favoriteGifs(new Uint8Array()), {});

    // Rewritten in another order with one GIF from Discord: Fluxer's entry stays as it was, the new one is made
    const mirrored = setFavoriteGifs(prefs, ["https://d/new", "https://klipy.com/b", "https://klipy.com/a"],
        { "https://d/new": { format: 2, src: "https://d/new.mp4", width: 7, height: 8, order: 1 } });
    const back = favoriteGifs(mirrored);
    assert.deepEqual(Object.keys(back), ["https://d/new", "https://klipy.com/b", "https://klipy.com/a"]);
    assert.deepEqual(back["https://d/new"], { format: 2, src: "https://d/new.mp4", width: 7, height: 8, order: -1 });
    assert.deepEqual(back["https://klipy.com/a"], gifs["https://klipy.com/a"] && { ...gifs["https://klipy.com/a"], order: -3 });
    // ... stored the way Fluxer keeps it: the top GIF last
    const stored = new TextDecoder("latin1").decode(mirrored);
    assert.ok(stored.indexOf("https://klipy.com/a") < stored.indexOf("https://klipy.com/b") && stored.indexOf("https://klipy.com/b") < stored.indexOf("https://d/new"));
    assert.deepEqual([...mirrored.subarray(0, 4)], [0x0a, 2, 9, 9]);
});

test("mirroring favorite GIFs keeps both platforms the same", () => {
    // first time: everything, Fluxer's first
    assert.deepEqual(mirrorGifs(["d1", "both"], ["f1", "both"], undefined), ["f1", "both", "d1"]);
    const last = ["f1", "both", "d1"];
    // nothing changed
    assert.deepEqual(mirrorGifs(["both", "d1", "f1"], ["f1", "both", "d1"], last), last);
    // removed on Fluxer: gone from both. Added on Fluxer: on top
    assert.deepEqual(mirrorGifs(["f1", "both", "d1"], ["new", "f1", "both"], last), ["new", "f1", "both"]);
    // missing on Discord (it didn't save, or another Discord client removed it): put back, never removed from Fluxer
    assert.deepEqual(mirrorGifs(["both"], ["f1", "both", "d1"], last), ["f1", "both", "d1"]);
    // a GIF that can't go to Discord stays as long as Fluxer has it
    assert.deepEqual(mirrorGifs(["both"], ["att", "both"], ["att", "both"]), ["att", "both"]);
    assert.deepEqual(mirrorGifs(["both"], ["both"], ["att", "both"]), ["both"]);
    // a Fluxer attachment starred in Discord goes to Fluxer
    assert.deepEqual(mirrorGifs(["att", "both"], ["both"], ["both"]), ["att", "both"]);
});

test("the picker lists both platforms' favorites in the mirrored order", () => {
    // Discord counts its two (2, 1); the Fluxer-only one comes numbered by Fluxer's list; "new" was just starred
    const gifs = { d1: { order: 2 }, d2: { order: 1 }, att: { order: -2 }, new: { order: 3 } };
    const ordered = orderGifs(gifs, ["d1", "att", "d2"]);
    assert.deepEqual(Object.keys(ordered).sort((a, b) => ordered[b].order - ordered[a].order), ["new", "d1", "att", "d2"]);
});

test("emoji are found in text as tokens and as FakeNitro links", () => {
    const id = "123456789012345678", id2 = "223456789012345678", id3 = "323456789012345678";
    const text = `hi <a:wave:${id}> [smile](https://cdn.discordapp.com/emojis/${id2}.webp?size=48&name=smile) and https://fluxerusercontent.com/emojis/${id3}.gif?size=48 (x)`;
    const found = findEmojis(text);
    assert.deepEqual(found.map(e => [e.id, e.name, e.animated]), [[id, "wave", true], [id2, "smile", false], [id3, "emoji", true]]);
    assert.equal(replaceEmojis(text, e => `{${e.name}}`), "hi {wave} {smile} and {emoji} (x)");
    assert.deepEqual(findEmojis("<:no:123>"), []);
});

test("Fluxer errors are given Discord's shape", () => {
    const e = discordError({ code: "INVALID_FORM_BODY", message: "Invalid form body.", errors: [{ path: "max_age", message: "Bad", code: "INVALID_FORMAT" }, { path: "embeds.0.title", message: "Long", code: "TOO_LONG" }] });
    assert.equal(e.code, 50035);
    assert.deepEqual(e.errors.max_age._errors, [{ code: "INVALID_FORMAT", message: "Bad" }]);
    assert.deepEqual(e.errors.embeds["0"].title._errors[0].code, "TOO_LONG");
    assert.deepEqual(discordError({ code: "MISSING_PERMISSIONS", message: "x" }), { message: "x", code: 50013, fluxer_code: "MISSING_PERMISSIONS" });
    assert.equal(discordError(null), null);
});

const { clearBytes, codecMessage, decryptFrame, encode, encryptFrame, frameKey, voiceUrl } = await import("./voice.ts");

test("encode writes protobuf that the reader reads back", () => {
    // LiveKit's SignalRequest with a trickle: { candidateInit: "c", target: SUBSCRIBER }
    assert.deepEqual([...encode([[3, [[1, "c"], [2, 1]]]])], [0x1a, 5, 0x0a, 1, 0x63, 0x10, 1]);
    // defaults are left out, but an empty message that says which request it is stays
    assert.deepEqual([...encode([[8, []], [2, 0], [3, false], [4, ""], [5, undefined]])], [0x42, 0]);
    const message = encode([[1, "a"], [1, "b"], [14, 1763840000000], [6, true]]);
    assert.deepEqual(getFields(message, 1).map(b => new TextDecoder().decode(b)), ["a", "b"]);
    assert.equal(getVarint(message, 14), 1763840000000);
    assert.equal(getVarint(message, 6), 1);
    assert.equal(voiceUrl("wss://voice.example/", "t").href, "wss://voice.example/rtc?access_token=t&auto_subscribe=0&sdk=js&version=2.22.3&protocol=15");
});

test("an audio frame is encrypted the way LiveKit's apps expect and decrypted again", async () => {
    const key = await frameKey("room key");
    const frame = Uint8Array.from([0x78, 1, 2, 3, 4, 5]);
    const sealed = new Uint8Array(await encryptFrame(key, frame.buffer, 0xdeadbeef, 960, 7));
    // header byte, ciphertext with its 16-byte tag, IV (ssrc, timestamp, timestamp - count), IV length, key index
    assert.equal(sealed.length, 1 + 5 + 16 + 12 + 2);
    assert.equal(sealed[0], 0x78);
    assert.deepEqual([...sealed.subarray(-14)], [0xde, 0xad, 0xbe, 0xef, 0, 0, 3, 0xc0, 0, 0, 3, 0xb9, 12, 0]);
    assert.deepEqual(new Uint8Array(await decryptFrame(key, sealed.buffer, new Uint8Array())), frame);

    assert.equal(await decryptFrame(await frameKey("another key"), sealed.buffer, new Uint8Array()), null);
    sealed[0] ^= 1; // the header is authenticated
    assert.equal(await decryptFrame(key, sealed.buffer, new Uint8Array()), null);
    assert.equal(await decryptFrame(key, frame.buffer, new Uint8Array()), null, "not encrypted");
    // the server's own silence: passed on without its marker
    assert.deepEqual(new Uint8Array(await decryptFrame(key, Uint8Array.from([0xf8, 0xff, 0xfe, 9, 9]).buffer, Uint8Array.from([9, 9]))), Uint8Array.from([0xf8, 0xff, 0xfe]));
});

test("video frames keep the bytes LiveKit leaves readable for their codec", async () => {
    const key = await frameKey("room key");
    assert.deepEqual(clearBytes(new Uint8Array(4), undefined), [1, false]);
    assert.deepEqual(clearBytes(new Uint8Array(20), "key", "video/VP8"), [10, false]);
    assert.deepEqual(clearBytes(new Uint8Array(20), "delta", "video/VP8"), [3, false]);
    assert.deepEqual(clearBytes(new Uint8Array(20), "delta", "video/VP9"), [0, false]);
    assert.equal(clearBytes(new Uint8Array(20), "key", "video/AV1"), null);

    // VP8 key frame: the first 10 bytes stay as they are
    const vp8 = Uint8Array.from({ length: 30 }, (_, i) => i);
    const sealed = new Uint8Array(await encryptFrame(key, vp8.buffer, 1, 90000, 0, "key", "video/VP8"));
    assert.deepEqual([...sealed.subarray(0, 10)], [...vp8.subarray(0, 10)]);
    assert.deepEqual(new Uint8Array(await decryptFrame(key, sealed.buffer, new Uint8Array(), "key", "video/VP8")), vp8);

    // H.264 as LiveKit sends it: SPS, then an IDR slice whose first 2 bytes stay readable, the rest escaped after encryption
    const sps = [0, 0, 0, 1, 0x67, 1, 2], slice = [0, 0, 1, 0x65, 0x88];
    const body = Uint8Array.from([0, 0, 0, 0, 1, 2, 3, 0, 0, 2]);
    const header = Uint8Array.from([...sps, ...slice]);
    const plain = Uint8Array.from([...header, ...body]);
    assert.deepEqual(clearBytes(plain, "key", "video/H264"), [header.length, true]);
    assert.equal(await encryptFrame(key, plain.buffer, 1, 90000, 0, "key", "video/H264"), null, "H.264 would need escaping");
    const iv = Uint8Array.from({ length: 12 }, (_, i) => i < 4 ? 0 : i); // zeros, so that there is something to escape
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, body));
    const rest = [...cipher, ...iv, 12, 0], escaped = [];
    for (let i = 0, zeros = 0; i < rest.length; i++) {
        if (rest[i] <= 3 && zeros >= 2) escaped.push(3), zeros = 0;
        escaped.push(rest[i]);
        zeros = rest[i] === 0 ? zeros + 1 : 0;
    }
    assert.ok(escaped.length > rest.length);
    const frame = Uint8Array.from([...header, ...escaped]);
    assert.deepEqual(new Uint8Array(await decryptFrame(key, frame.buffer, new Uint8Array(), "key", "video/H264")), plain);
});

test("the codecs told to the others are in a data packet Fluxer's apps read", () => {
    const user = getField(codecMessage(["VP8", "VP9"]), 2);
    const text = no => new TextDecoder().decode(getField(user, no));
    assert.equal(text(4), "fluxer.rtc.codec-negotiation.v1");
    const { op, d } = JSON.parse(text(2));
    assert.equal(op, 1);
    assert.deepEqual(d.codecs.filter(c => c.decode).map(c => c.name), ["VP9", "VP8"]);
    assert.equal(d.codecs.find(c => c.name === "H264").decode, false);
});

test("guildSettings lists the channel overrides Fluxer keys by channel", () => {
    const s = { guild_id: "1", muted: true, message_notifications: 1, channel_overrides: { "2": { muted: true, message_notifications: 3 } } };
    assert.deepEqual(guildSettings(s), { ...s, channel_overrides: [{ channel_id: "2", muted: true, message_notifications: 3 }] });
    const listed = { guild_id: "1", channel_overrides: [{ channel_id: "2" }] };
    assert.deepEqual(guildSettings(listed), listed);
    assert.deepEqual(guildSettings({ guild_id: "1", channel_overrides: null }).channel_overrides, []);
});

test("plain: a message and Bifröst's quote of it compare equal", async () => {
    const { plain } = await import("./convert.ts");
    assert.equal(plain("<@1108050936787644508> why do we  have <#123456789012345678> lol"), plain("@\u200Baggu_tairitsu why do we have #general lol"));
    assert.notEqual(plain("hi there"), plain("hi"));
});

test("a community always has a join date, or Discord takes it for a preview and leaves it", () => {
    assert.ok(guild({ id: "1", joined_at: null }).joined_at);
    assert.equal(guild({ id: "1", joined_at: "2026-01-01T00:00:00.000Z" }).joined_at, "2026-01-01T00:00:00.000Z");
});

test("favorites are found by kind, name, alt text, file name and tags", () => {
    const f = (name, kind, content_type, url, extra = {}) => ({ name, kind, content_type, url, alt_text: null, tags: [], source: { provider: null, slug: null, url }, ...extra });
    const list = [
        f("Red panda", "image", "image/png", "https://m/attachments/1/2/a1.png?ex=1", { tags: ["animal", "cute"] }),
        f("goo", "gif", "video/mp4", "https://klipy.com/gifs/black-goo", { source: { provider: "klipy", slug: "black-goo" } }),
        f("trip", "video", "video/quicktime", "https://m/attachments/1/2/IMG%201.mov", { alt_text: "A red car" }),
        f("song", "audio", "audio/ogg", "https://m/attachments/1/2/song"), f("page", "link", null, "https://example.com/")
    ];
    const found = (kind, query) => filterFavorites(list, kind, query).map(x => x.name);
    assert.equal(found("all", " ").length, 5);
    assert.deepEqual(found("gif", ""), ["goo"]);
    assert.deepEqual(found("all", "RED"), ["Red panda", "trip"]);
    assert.deepEqual(found("all", "red #cute"), ["Red panda"]);
    assert.deepEqual(found("all", "img 1.mov"), ["trip"]);
    assert.deepEqual(list.map(extension), ["PNG", "GIF", "MOV", "OGG", "LINK"]);
    assert.equal(favoriteFile({ url: "https://m/a/100%.png" }), "100%.png");

    assert.deepEqual(parseTags("a, b c ,,a"), ["a", "b c"]);
    assert.equal(mediaName({ filename: "my_cool-cat.v2.png" }), "my cool cat.v2");
    assert.equal(mediaName({ filename: ".png", title: "" }), "Media");
});

test("a file Fluxer lists twice, as a stored copy and as a favorite GIF of the copy, is listed once", () => {
    const list = [
        { id: "1", url: "https://m/attachments/1/2/a.gif?ex=1", stored: false },
        { id: "2", url: "https://m/attachments/1/2/a.gif", stored: true },
        { id: "3", url: "https://klipy.com/gifs/b", stored: false },
        { id: "4", url: "https://m/attachments/1/3/c.gif", stored: true }
    ];
    assert.deepEqual(withoutTwins(list).map(f => f.id), ["2", "3", "4"]);
});

test("a favorite with a copy on Fluxer counts as Fluxer's while the copy lives, and stays off Fluxer's list", () => {
    const copies = { "https://d/a.gif": { url: "https://f/a.gif", meme: "1" }, "https://d/b.gif": { url: "https://f/b.gif", meme: "2" } };
    const live = new Set(["1"]);
    // b's copy was deleted on Fluxer: with nothing listed for it, the mirroring takes it for removed there
    assert.deepEqual(withCopies(["https://klipy.com/x"], copies, live), ["https://klipy.com/x", "https://d/a.gif"]);
    assert.deepEqual(mirrorGifs(["https://d/a.gif", "https://d/b.gif", "https://klipy.com/x"], withCopies(["https://klipy.com/x"], copies, live),
        ["https://d/a.gif", "https://d/b.gif", "https://klipy.com/x"]), ["https://d/a.gif", "https://klipy.com/x"]);
    // a list entry from before copies were kept off the list still counts, and is counted once
    assert.deepEqual(withCopies(["https://d/a.gif", "https://d/b.gif"], copies, live), ["https://d/a.gif", "https://d/b.gif"]);
    assert.deepEqual(fluxerSide(["https://d/a.gif", "https://d/b.gif", "https://klipy.com/x"], copies, live), ["https://f/b.gif", "https://klipy.com/x"]);
});

test("a Tenor favorite goes to Fluxer as a provider item, other links don't", () => {
    const g = { format: 2, src: "https://media.tenor.com/abc/cat.mp4", width: 220, height: 124 };
    assert.deepEqual(tenorFavorite("https://tenor.com/pt-PT/view/cat-caf%C3%A9-gif-123", g), {
        source: { type: "provider", provider: "tenor", slug: "view/cat-café-gif-123", url: "https://tenor.com/pt-PT/view/cat-caf%C3%A9-gif-123" },
        preview: { width: 220, height: 124, content_type: "video/mp4", proxy_url: g.src }
    });
    assert.equal(tenorFavorite("https://klipy.com/gifs/cat", g), undefined);
    assert.equal(tenorFavorite("https://tenor.com/view/%E0%A4%A", g), undefined);
});

test("a favorite's link is found at the start of a text, with its file name", () => {
    const link = "https://fluxerusercontent.com/attachments/1/2/wave%20cat.gif?ex=1&hm=ab#favourite";
    const found = text => { const m = favoriteLink(text); return m && [m[0], m[1]]; };
    assert.deepEqual(found(link + " look, at this"), [link, "wave cat.gif"]);
    assert.deepEqual(found(link + ")"), [link, "wave cat.gif"]);
    assert.deepEqual(found("https://a.b/attachments/1/2/100%.gif#favourite"), ["https://a.b/attachments/1/2/100%.gif#favourite", "100%.gif"]);
    for (const other of ["look " + link, link + "s", link.replace("#favourite", ""), "https://a.b/#favourite"]) assert.equal(found(other), null);
});
