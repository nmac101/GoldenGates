# GoldenGates

An [Equicord](https://github.com/Equicord/Equicord) plugin that shows your [Fluxer](https://fluxer.com) DMs, group chats, friends and communities inside Discord. Everything from Fluxer carries a small Fluxer logo: in the DM list, in the friends list and next to message authors.

Desktop only (Discord desktop, Vesktop, Equibop), because Fluxer's API refuses browser requests from discord.com.


> [!WARNING]
> this project was originally supposed to be private, but due to popular demand, it's been made public. expect bugs. they'll be fixed soon enough.
> 
> also while were at it, this was mostly made by claude, but everything has been heavily tested by me since i literally use this every day to communicate with my friends across different platforms.

## Install

User plugins need Equicord [built from source](https://docs.equicord.org/installing/custom-plugin/).

```sh
cd Equicord/src/userplugins
git clone <this repo> goldenGates   # a real folder: a symlink breaks the build's import aliases
pnpm build
```

Enable **GoldenGates**, paste your Fluxer user token into its settings and restart Discord. To find the token, open the Fluxer web app, press F12 and copy the `Authorization` header of any request to `/api/v1`.

For a self-hosted instance, set **instance** to its URL. Equicord asks once to allow connections to it, and then Discord needs a full restart.

## What it covers

This list is what the code handles. It has not been run against a live Discord and Fluxer account yet.

- DMs and group chats in the DM list, with your pinned DMs on top: reading, sending, file uploads, editing, deleting, replies, reactions, pins, typing, read state, closing a DM
- Voice calls in DMs and group chats, and voice channels in communities, with Discord's own call screens: ringing and being rung, accepting and declining, muting and deafening, who is speaking. Calls with encrypted media work (Fluxer's server hands out the key). The microphone and its echo cancellation, noise suppression and gain control follow Discord's voice settings. Cameras both ways. Screen sharing both ways, with Discord's Go Live button and stream tiles. Where Discord's Go Live uses the system's picker (Linux, macOS), the system asks a second time which screen or window to share
- Discord's soundboard in Fluxer calls and voice channels: every sound of your Discord servers and Discord's default ones, without Nitro. The sound is mixed into what your microphone sends, so everyone hears it whatever app they use, also while you are muted. Whoever may speak in a channel may use it
- Communities as servers in the server list, in the folders and order you have on Fluxer: channels, threads and forums, roles and permissions, messages, the member list, emoji, unread state
- Link channels: they're in the channel list with a link icon, and clicking one opens its address, with Discord's question before a site you don't trust; "Copy Link" in its right-click menu copies the address. Links to Fluxer invites, channels and bots open in Discord. Whoever may manage channels can create them and edit their address
- Message search in Fluxer communities, channels and DMs, with Discord's search bar and its filters (from, mentions, has, in, pinned, before/after, sorting)
- Personal Notes, as a link below Friends
- Group DMs: the "add people" dialog only lists people of the group's platform (for a new group, the platform of the first person picked), with that platform's size limit (50 on Fluxer by default)
- Message length: in a Fluxer chat, the chat bar, character counter and "message too long" check use the instance's limit (2000, or 4000 with Plutonium, on Fluxer by default)
- Fluxer invites: fluxer.gg links get Discord's invite card and open its invite dialog, and invites made for a Fluxer community link to fluxer.gg
- Message and channel links: copying one in a Fluxer chat gives a link to Fluxer's web app, and Fluxer links (fluxer.com and web.fluxer.app) show and open like Discord's own: a channel/message pill that jumps to the message
- Favorites sent as a link: only the image or video shows when the link is the whole message; next to other text, the link is a pill with a star and the file name
- Fluxer bot install links (fluxer.com/oauth2/authorize?...) open Discord's "add app" dialog, listing the Fluxer communities you can add bots to
- File size: in a Fluxer chat, files can be as large as the instance allows (25 MB, or 500 MB with Plutonium, on Fluxer), whatever Discord allows you; they are uploaded in parts, with Discord's progress bar
- Forwarding between platforms: neither can point at the other's messages, so a forward to the other platform is sent as a new message, the text quoted under a "Forwarded from" line and the files uploaded again
- Emoji and stickers across platforms, the way FakeNitro does it: in a Fluxer chat, Discord ones (and other Fluxer communities' ones without Plutonium) go as links to their image; in a Discord chat, Fluxer ones are uploaded as images, since a link would name their Fluxer ID. With FakeNitro on, its settings decide whether, at what size and with which link style
- Favorite GIFs mirrored between both platforms: adding or removing one on either side does the same on the other, and both list them in the same order (on the first mirroring, Fluxer's come first). Fluxer attachments can't go to Discord; the picker shows them anyway, and starring one in Discord makes it a favorite on Fluxer. A Discord favorite hosted on Discord's CDN gets a copy in Fluxer's saved media, so the Fluxer app sends a Fluxer link instead of an expiring Discord one. That copy is the favorite on Fluxer, one item there: deleting it on Fluxer removes the favorite on Discord, and removing the favorite on Discord deletes the copy. Clicking a favorite sends the link of the platform whose chat is open: Discord's in a Discord chat, that of the copy in a Fluxer chat. A favorite sent in a chat of the platform that lacks it is uploaded there as a GIF file, with Discord's upload progress; video favorites are turned into GIFs with the system's `ffmpeg`
- Fluxer's Favorites: a star button next to the message box opens them as a tab of the emoji, GIF and sticker picker. The tab is laid out like Fluxer's: a rail of views on the left (all, recently used and each type you have), a masonry grid of every image, GIF, video, audio file, sticker and link, and a bar under it with the name, type and tags of the one under the mouse. The search goes by name, tag, alt text or file name. Clicking one sends it: the copy of a Discord favorite GIF goes as the link of the chat's platform, any other file is attached (in a Discord chat, uploaded under its own name and type with its alt text), a GIF provider's GIF or a link goes as its address. Right-click one to edit its name, alt text and tags or to remove it; F2 edits and Delete removes the one under the mouse, with Shift without asking. "Add to Fluxer Favorites" in the menu of a message adds its images, videos and audio, from Discord messages too. The button can be hidden under "Vencord Buttons" in the message box's own menu
- [Bifröst](https://bifrost-bot.com) bridges: the messages it relays between a Discord and a Fluxer channel show as messages of the person who wrote them, with their profile from the other platform (found by username; when it can't be found, or several Fluxer users share the name, the relayed name and avatar stay), and with that platform's logo after the name. Its quoted replies become Discord replies when the quoted message is loaded. Only the hosted Bifröst instance is recognised; search results and pins show its messages as they are
- Friends, friend requests and blocks in the friends list, with their status and custom status
- Your status and custom status on Fluxer, and what you're playing, listening to or watching: Fluxer has no activities, so it goes into the custom status ("brb · Playing osu! — details · state", cut at 128 characters), where everyone on Fluxer sees it. Other GoldenGates users see it as a real activity on your profile. Discord's activity privacy settings apply
- Friend requests to Fluxer users: from their profile, or by typing their Fluxer tag (`name#1234`) into Discord's Add Friend box. Accepting, declining and cancelling requests
- Opening a DM with a Fluxer friend, removing a friend
- Avatars, group icons, custom emoji, stickers and attachments, loaded from Fluxer's media proxy
- Your Fluxer account appears as your Discord account, so your own messages are yours

## What doesn't

- Voice messages
- Fluxer's own soundboard (fluxer.com has it switched off): on an instance that has it on, its sounds aren't listed, and those others play with it aren't heard
- In calls: the sound of your own screen share, stream previews, Discord's volume sliders, output device and push-to-talk, and joining a call that was started as peer-to-peer
- Calls on a self-hosted instance whose voice servers are on another domain than the instance
- Using a community's stickers outside that community (Discord's client asks for Nitro there)
- In communities: anything Discord has but Fluxer doesn't (events, onboarding, boosts, ...)

## Mixed server list

You can drag Fluxer and Discord servers into the same folders and into any order. That layout can't live in either service's own settings, so the plugin keeps it in a field of its own inside Fluxer's synced preferences (the settings Fluxer's apps share between your devices), with a copy on this machine. Fluxer's API and its official apps keep fields they don't know, and the plugin sends every other field back unchanged. It contains the IDs of your Discord servers and the names of your folders. Discord itself is only ever sent the layout with the Fluxer servers taken out.

The same field records which Discord account your Fluxer account is linked to; the first Discord account that connects claims it. When a different Discord account logs in, the plugin asks whether to move the link before anything from Fluxer appears. Moving it unlinks the previous account (it loses the Fluxer DMs, friends and servers on its next connection or right away if it is running) and resets the layout. Saying no keeps Fluxer out of this Discord account until the next restart.

Fluxer servers are kept in step with Fluxer's own folder list both ways. Rearranging in Discord also updates Fluxer's list (with the Fluxer servers only, so a mixed folder shows its Fluxer servers in the Fluxer app); rearranging in a Fluxer app moves the Fluxer servers here, while Discord servers stay where they are.

## Fluxer IDs never go to Discord

Every ID that arrives from Fluxer (channels, users, messages, attachments, emoji) is recorded before it enters Discord, and remembered across restarts in `fluxerBridgeIds.txt` in Equicord's data folder. Nothing that carries one of them leaves for any host but your Fluxer instance and, during a call, the voice server it names:

| Where | What happens |
| --- | --- |
| Every HTTP request of the window (API, images, beacons, page loads) | The main process scans the address, the referrer and the body, and cancels the request. A page reload inside a Fluxer DM is redirected to `/app`. |
| WebSocket frames (Discord's gateway, voice) | Dropped |
| Request headers set by Discord | The header is left out |
| The `Referer` header | The page gets an origin-only referrer policy, so it never names the open DM |
| Analytics events | Dropped before they are queued |

IDs are found as decimal text, as binary numbers (protobuf varint and fixed 64-bit, which Discord's synced settings use) and as either of those inside base64. The guard runs from the moment Discord starts, also while the plugin is disabled, and it fails closed: if it can't load its ID list, nothing is sent at all.

What it can't see: request bodies that are compressed or encrypted, binary bodies over 256 KB (only scanned as text), code running in web workers, and anything Discord's native modules send themselves. Keep Equicord's NoTrack plugin on, which stops crash reports.

## How it works

`native.ts` talks to Fluxer's HTTP API from the main process and holds the request guard. `bridge.ts` keeps a Fluxer Gateway connection and brings its events into Discord: DMs and friends as actions on Discord's stores, communities as gateway events in Discord's wire format, which Discord's own handlers process. It forwards what Discord's client tells its gateway about a community (the channel on screen, the member list it wants) to Fluxer, and sends any Discord request whose path names a Fluxer ID to Fluxer. `voice.ts` carries the media of a call to Fluxer's voice servers, which run LiveKit, while Discord's client is only told that its call is connected. `bifrost.ts` turns Bifröst's relayed messages back into messages of their authors, `convert.ts` holds the object conversion, `scan.ts` finds IDs in outgoing data, and `guard.ts` covers what only the window can see.

```sh
node --test   # conversion and voice protocol tests, needs Node 24+
```

The Fluxer logo is © Fluxer Platform AB, CC-BY-SA-4.0.
