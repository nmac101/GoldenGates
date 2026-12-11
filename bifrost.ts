/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Bifröst (bifrost-bot.com) bridges a Discord channel and a Fluxer channel with webhooks: a message on one side is
// posted on the other under its author's name and avatar. Those posts are shown here as messages of that person,
// whose account on the other platform is looked up by username, and its reply embeds as Discord replies.

import { ChannelStore, FluxDispatcher, GuildStore, MessageStore, RestAPI, UserStore } from "@webpack/common";

import { fluxerProfileId } from "./bridge";
import { plain } from "./convert";
import { ids } from "./scan";

// shortcut: the hosted Bifröst only; a self-hosted one has its own app and bot, make these a setting if that's asked for
const DISCORD_APP = "1475436995697180845"; // its Discord app, whose webhooks post the Fluxer side's messages on Discord
const FLUXER_BOT = "1475208219145040215"; // its Fluxer bot, a member of every community it bridges

export type Platform = "discord" | "fluxer";

/** Bifröst's messages that were seen, and the platform each was first written on */
const origins = new Map<string, Platform>();
export const relayedFrom = (messageId?: string) => messageId ? origins.get(messageId) : undefined;

// Lookups in flight hold the messages waiting for them, which are drawn again once the answer is in
const bridged = new Map<string, boolean | any[]>(); // Fluxer community -> whether Bifröst is in it
const users = new Map<string, string | null | any[]>(); // "platform:username" -> user ID, null when nobody or several

const JOIN = /^\*\*.+\*\* has joined the (Discord|Fluxer) server!$/; // Bifröst's own notices, not anyone's message
const REPLY = / ↩️$/; // Bifröst quotes the message replied to in an embed whose author is "name ↩️"

function origin(m: any): Platform | undefined {
    if (!m?.webhook_id || !m.author || JOIN.test(m.content ?? "")) return;
    if (!ids.has(m.channel_id)) return m.application_id === DISCORD_APP ? "fluxer" : undefined;

    // Fluxer's webhook messages don't name the app behind them, so the community is asked whether Bifröst is in it
    const guildId = ChannelStore.getChannel(m.channel_id)?.guild_id;
    if (!guildId) return;
    const known = bridged.get(guildId);
    if (known === true) return "discord";
    if (Array.isArray(known)) known.push(m);
    else if (known == null) {
        bridged.set(guildId, [m]);
        RestAPI.get({ url: `/guilds/${guildId}/members/${FLUXER_BOT}` }).then(() => true, () => false).then(is => {
            const waiting = bridged.get(guildId) as any[];
            bridged.set(guildId, is);
            if (is) redraw(waiting);
        });
    }
}

/** A user of that platform with that username, if exactly one is known */
function findUser(platform: Platform, name: string) {
    const fluxerSelf = fluxerProfileId();
    // Your Fluxer account is shown as your Discord one elsewhere, so it is only found under its own ID
    if (platform === "fluxer" && fluxerSelf && UserStore.getUser(fluxerSelf)?.username === name) return fluxerSelf;
    const found = Object.values(UserStore.getUsers()).filter((u: any) => u.username === name && !u.bot && ids.has(u.id) === (platform === "fluxer"));
    return found.length === 1 ? found[0].id : null;
}

/** The ID of the person behind a relayed message, or nothing while that is looked up */
function author(platform: Platform, m: any): string | null | undefined {
    const name = m.author.username, key = `${platform}:${name}`;
    const known = users.get(key);
    if (typeof known === "string" || known === null) return known;
    if (known) return void known.push(m);

    const id = findUser(platform, name);
    if (id) return users.set(key, id), id;
    // Not met yet: the servers of that platform are searched for the name, as Discord's mention autocomplete does
    users.set(key, [m]);
    const guildIds = Object.keys(GuildStore.getGuilds()).filter(g => ids.has(g) === (platform === "fluxer"));
    FluxDispatcher.dispatch({ type: "GUILD_MEMBERS_REQUEST", guildIds, query: name, limit: 10, presences: false });
    // shortcut: waits a fixed time for the answer instead of following the member chunks
    setTimeout(() => {
        const waiting = users.get(key) as any[];
        const found = findUser(platform, name);
        users.set(key, found);
        if (found) redraw(waiting);
    }, 3000);
}

/** Has Discord build the messages again, now that more is known about them */
const redraw = (messages: any[]) => messages.forEach(message =>
    // vcRecreate: see the patch in index.tsx, an update otherwise only touches some fields
    FluxDispatcher.dispatch({ type: "MESSAGE_UPDATE", message: { ...message, vcRecreate: true } }));

/** The message a reply embed quotes: the latest one before it by that name with that text */
function quoted(m: any, embed: any, batch: any[]) {
    const name = embed.author.name.replace(REPLY, ""), text = plain(embed.description);
    const loaded = MessageStore.getMessages(m.channel_id)?.toArray?.() ?? [];
    let best: any;
    for (const c of [...batch, ...loaded]) {
        if (c.id === m.id || BigInt(c.id) > BigInt(m.id) || (best && BigInt(c.id) < BigInt(best.id))) continue;
        if (c.author?.username === name && plain(c.content) === text) best = c;
    }
    return best;
}

// Discord's actions can't be given new fields, so the messages in them are changed in place
function relay(m: any) {
    const platform = origin(m);
    if (!platform) return;
    origins.set(m.id, platform);
    const id = author(platform, m);
    const u: any = id && UserStore.getUser(id);
    if (!u) return;
    // Without its webhook ID Discord takes the author from its user store, as for anyone's message
    delete m.webhook_id;
    m.author = { id: u.id, username: u.username, global_name: u.globalName, avatar: u.avatar, discriminator: u.discriminator, bot: false };
}

function asReply(m: any, batch: any[]) {
    const [embed, ...embeds] = m.embeds ?? [];
    if (embed?.type !== "rich" || !REPLY.test(embed.author?.name ?? "")) return;
    const ref = quoted(m, embed, batch);
    if (!ref) return;
    Object.assign(m, {
        type: 19, embeds,
        message_reference: { type: 0, channel_id: m.channel_id, message_id: ref.id, guild_id: ChannelStore.getChannel(m.channel_id)?.guild_id },
        // a message of this load isn't in Discord's store yet, so its reply header gets it along
        ...(batch.includes(ref) && { referenced_message: ref })
    });
}

function relayAll(messages: any[]) {
    // Replies are matched for any webhook's message: on Fluxer, whether it is Bifröst's may only be known later, and
    // by then Discord has stopped looking for the message a reply points to
    const hooks = messages.filter(m => m?.webhook_id);
    messages.forEach(relay);
    hooks.forEach(m => asReply(m, messages));
}

/** Rewrites Bifröst's messages in what enters Discord's message stores. Search results and pins are left as they are. */
export function interceptor(action: any) {
    switch (action.type) {
        case "MESSAGE_CREATE":
        case "MESSAGE_UPDATE":
            if (action.message?.webhook_id) relayAll([action.message]);
            break;
        case "LOAD_MESSAGES_SUCCESS":
        case "LOAD_MESSAGES_AROUND_SUCCESS":
        case "LOCAL_MESSAGES_LOADED":
            if (action.messages?.some((m: any) => m?.webhook_id)) relayAll(action.messages);
    }
}
