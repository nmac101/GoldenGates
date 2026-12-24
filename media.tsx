/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Fluxer's Favorites: a tab in the expression picker with a star button next to the message box that opens it, and "Add to
// Fluxer Favorites" on the media of messages.

import "./media.css";

import { ChatBarButton, ChatBarButtonFactory } from "@api/ChatButtons";
import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import ErrorBoundary from "@components/ErrorBoundary";
import { DeleteIcon, PencilIcon } from "@components/Icons";
import { confirmAction } from "@utils/discord";
import { ExpressionPickerStore, Menu, Modal, openModal, React, ScrollerThin, showToast, TextArea, TextInput, useEffect, useMemo, useRef, useState } from "@webpack/common";

import { addFavorite, deleteFavorite, editFavorite, favorites, isConnected, isFluxerMedia, isGifCopy, onFavoritesChange, sendFavorite } from "./bridge";
import { extension, Favorite, favoriteFile, filterFavorites, mediaName, parseTags } from "./convert";

const VIEW = "fluxer-favorites";
const KINDS = [["all", "All"], ["image", "Images"], ["gif", "GIFs"], ["video", "Videos"], ["audio", "Audio"], ["sticker", "Stickers"], ["link", "Links"]] as const;

const describe = (e: any) => e?.message ?? String(e);

/** The tab, made like Discord's own GIF tab next to it. There is none where GIFs can't be sent either. */
export function favoritesTab(gifTab: React.ReactElement<any> | null, activeView: string) {
    if (!gifTab || !isConnected()) return null;
    const Tab = gifTab.type as React.ComponentType<any>;
    const active = activeView === VIEW;
    return <Tab id="gg-media-tab" aria-controls="gg-media-panel" aria-selected={active} isActive={active} viewType={VIEW}>Favorites</Tab>;
}

const StarIcon = ({ width = 20, height = 20, className }: { width?: number | string; height?: number | string; className?: string; }) => (
    <svg viewBox="0 0 24 24" width={width} height={height} className={className} aria-hidden="true">
        <path fill="currentColor" d="m12 1.8 3.1 6.5 7.1 1-5.2 4.9 1.3 7.1-6.3-3.5-6.3 3.5L7 14.2 1.8 9.3l7.1-1L12 1.8Z" />
    </svg>
);

/** The star next to the message box, like Fluxer's. Shown where Discord shows its GIF button. */
const FavoritesButton: ChatBarButtonFactory = ({ channel, type }) => !isConnected() || !type.gifs?.button ? null : (
    <ChatBarButton tooltip="Fluxer Favorites" onClick={() => ExpressionPickerStore.toggleExpressionPicker(VIEW, type, channel.id)}>
        <StarIcon />
    </ChatBarButton>
);
export const favoritesButton = { icon: StarIcon, render: FavoritesButton };

export const favoritesPanel = (activeView: string, channel: { id: string; } | undefined, close: () => void) =>
    activeView === VIEW && channel && isConnected() ? <Panel channelId={channel.id} close={close} /> : null;

const Panel = ErrorBoundary.wrap(({ channelId, close }: { channelId: string; close: () => void; }) => {
    const [list, setList] = useState<Favorite[]>();
    const [error, setError] = useState("");
    const [query, setQuery] = useState("");
    const [kind, setKind] = useState<string>("all");

    // Asked for each time the tab opens: the addresses in the list expire
    useEffect(() => {
        let open = true;
        const load = () => favorites().then(l => open && (setList(l), setError("")), e => open && setError(describe(e)));
        load();
        const unsubscribe = onFavoritesChange(load);
        return () => {
            open = false;
            unsubscribe();
        };
    }, []);
    // Shift+Delete removes the favorite under the mouse or with the keyboard focus. On the document, as focus is lost with a removed tile
    const pointed = useRef<Favorite | undefined>(undefined);
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== "Delete" || !e.shiftKey || e.repeat || !pointed.current) return;
            e.preventDefault(); // in the search box it cuts
            remove(pointed.current);
            pointed.current = undefined;
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, []);
    const search = useRef<HTMLInputElement>(null);
    useEffect(() => {
        // Twice: the picker's focus trap moves a focus that comes from outside it, from the star button, to its first button
        const timer = setTimeout(() => {
            search.current?.focus();
            search.current?.focus();
        });
        return () => clearTimeout(timer);
    }, []);
    const shown = useMemo(() => filterFavorites(list ?? [], kind, query), [list, kind, query]);

    return (
        <div id="gg-media-panel" role="tabpanel" aria-labelledby="gg-media-tab" className="gg-media-panel">
            {/* in a box of its own, or it grows to share the height with the grid */}
            <div><TextInput inputRef={search} value={query} onChange={setQuery} placeholder="Search names, tags, alt text and file names" aria-label="Search favorites" /></div>
            <div className="gg-media-kinds" role="group" aria-label="File type">
                {KINDS.map(([id, label]) =>
                    <button key={id} type="button" aria-pressed={kind === id} className="gg-media-kind" onClick={() => setKind(id)}>{label}</button>
                )}
            </div>
            {error ? <div className="gg-media-empty" role="alert">Could not load your favorites: {error}</div>
                : !list ? <div className="gg-media-empty">Loading…</div>
                    : !shown.length ? <div className="gg-media-empty">{list.length ? "Nothing matches" : "No favorites yet. Right-click an image, video or audio file to add it."}</div>
                        : <ScrollerThin className="gg-media-scroller">
                            <div className="gg-media-grid">
                                {shown.map(m => <Tile key={m.id} media={m} onPoint={on => pointed.current = on ? m : undefined} onSend={() => {
                                    sendFavorite(channelId, m);
                                    close();
                                }} />)}
                            </div>
                        </ScrollerThin>}
        </div>
    );
}, { noop: true });

/** A small preview: the one Fluxer names, never the page a favorite came from */
function thumbnail(m: Favorite) {
    const gif = m.media?.tinygif ?? m.media?.mediumgif ?? m.media?.gif;
    if (gif?.proxy_src) return gif.proxy_src;
    if (m.kind === "audio" || !m.proxy_url && (m.kind === "link" || !isFluxerMedia(m.url))) return null;
    const url = URL.parse(m.proxy_url ?? m.url);
    if (!url || !isFluxerMedia(url.href)) return m.proxy_url; // a GIF provider's or Discord's media host
    url.searchParams.set("width", "240"); // no height: it would crop
    // The media host only makes a still of a video as WebP; a GIF keeps its format, and so its animation
    if (m.content_type !== "image/gif") url.searchParams.set("format", "webp");
    return url.href;
}

function Tile({ media: m, onPoint, onSend }: { media: Favorite; onPoint: (on: boolean) => void; onSend: () => void; }) {
    const [failed, setFailed] = useState(0);
    const src = m.status === "unavailable" ? null : thumbnail(m);
    // There is no still of a video on another site, only the video itself
    const video = failed === 1 && m.kind !== "image" ? m.proxy_url : null;
    const seconds = Math.round(m.duration ?? 0);
    return (
        <div className="gg-media-tile" onMouseOver={() => onPoint(true)} onMouseLeave={() => onPoint(false)} onFocus={() => onPoint(true)} onBlur={() => onPoint(false)}
            title={[favoriteFile(m), m.alt_text, m.tags.length && `Tags: ${m.tags.join(", ")}`].filter(Boolean).join("\n")}>
            <button type="button" className="gg-media-send" aria-label={`Send ${m.name}`} onClick={onSend}>
                <span className="gg-media-preview">
                    {src && !failed ? <img src={src} alt={m.alt_text ?? ""} loading="lazy" onError={() => setFailed(1)} />
                        : src && video ? <video src={video} autoPlay loop muted playsInline aria-label={m.alt_text ?? undefined} onError={() => setFailed(2)} />
                        : <span aria-hidden="true">{m.kind === "audio" ? "♪" : m.kind === "link" ? "🔗" : "?"}</span>}
                    <span className="gg-media-type">{m.status === "unavailable" ? "File missing" : extension(m)}{seconds > 0 && ` ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}</span>
                </span>
                <span className="gg-media-name">{m.name}</span>
                {m.tags.length > 0 && <span className="gg-media-tags">{m.tags.map(t => `#${t}`).join(" ")}</span>}
            </button>
            <span className="gg-media-actions">
                <button type="button" aria-label={`Edit ${m.name}`} onClick={() => openEditor("Edit Favorite", { name: m.name, alt: m.alt_text ?? "", tags: m.tags }, d => editFavorite(m.id, d))}>
                    <PencilIcon width={16} height={16} />
                </button>
                <button type="button" aria-label={`Remove ${m.name}`} title="Remove (hold Shift to skip the question)" onClick={e => e.shiftKey ? remove(m) : confirmDelete(m)}>
                    <DeleteIcon width={16} height={16} />
                </button>
            </span>
        </div>
    );
}

const remove = (m: Favorite) => deleteFavorite(m.id).catch(e => showToast({ text: `Could not remove it: ${describe(e)}`, variant: "critical" }));

const confirmDelete = (m: Favorite) => confirmAction({
    title: `Remove "${m.name}" from Favorites?`,
    subtitle: (m.stored ? "Fluxer deletes its copy of the file, which can't be undone." : "It is removed from your Fluxer favorites.")
        + (isGifCopy(m.id) ? " This is the copy one of your favorite GIFs uses on Fluxer, where that favorite will stop working." : ""),
    confirmText: "Remove",
    variant: "critical",
    onConfirm: () => remove(m)
});

interface Details { name: string; alt: string; tags: string[]; }

const openEditor = (title: string, initial: Details, save: (d: Details) => Promise<void>) =>
    openModal(props => <Editor {...props} title={title} initial={initial} save={save} />);

const Editor = ErrorBoundary.wrap(({ title, initial, save, ...props }: any) => {
    const [name, setName] = useState<string>(initial.name);
    const [alt, setAlt] = useState<string>(initial.alt);
    const [tags, setTags] = useState<string>(initial.tags.join(", "));
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);
    const longTag = parseTags(tags).find(t => t.length > 30);

    async function submit() {
        setSaving(true);
        setError("");
        try {
            await save({ name: name.trim(), alt: alt.trim(), tags: parseTags(tags) });
            props.onClose();
        } catch (e) {
            setError(describe(e));
            setSaving(false);
        }
    }
    return (
        <Modal
            {...props}
            title={title}
            notice={error ? { message: error, type: "critical", role: "alert" } : undefined}
            actions={[
                { text: "Cancel", variant: "secondary", onClick: props.onClose },
                { text: "Save", variant: "primary", onClick: submit, disabled: saving || !name.trim() || !!longTag, loading: saving }
            ]}
        >
            <div className="gg-media-form">
                <TextInput label="Name" value={name} onChange={setName} maxLength={100} autoFocus />
                <TextArea label="Alt text" value={alt} onChange={setAlt} maxLength={500} />
                <TextInput label="Tags" value={tags} onChange={setTags} placeholder="Separated by commas" error={longTag && `"${longTag}" is longer than 30 characters`} />
            </div>
        </Modal>
    );
}, { noop: true });

const isMedia = (type?: string) => /^(image|video|audio)\//.test(type ?? "");

/** The message menu. Opened on a piece of media it offers that one, elsewhere every media file of the message. */
export const messageMenu: NavContextMenuPatchCallback = (children, props) => {
    const message = props?.message;
    if (!message || !isConnected()) return;
    const plain = (url?: string) => url?.split("?")[0];
    const clicked: string | undefined = props.mediaItem?.url ?? (props.itemSrc && (props.itemHref ?? props.itemSrc));
    const files: any[] = (message.attachments ?? []).filter((a: any) => isMedia(a.content_type));
    const file = clicked && files.find(a => plain(a.url) === plain(clicked) || plain(a.proxy_url) === plain(clicked));
    // Emoji and stickers open this menu with an address too
    const embedded = clicked && !file && !props.favoriteableType && /^https?:/.test(clicked);
    const items = file ? [file] : embedded ? [{ url: clicked, filename: new URL(clicked).pathname.split("/").pop() }] : files;
    if (!items.length) return;

    const open = (a: any) => openEditor("Add to Fluxer Favorites", { name: mediaName(a), alt: a.description ?? "", tags: [] },
        d => addFavorite(message, a, d).then(() => showToast({ text: "Added to Favorites", variant: "success" })));
    const item = items.length === 1
        ? <Menu.MenuItem id="gg-save-media" key="gg-save-media" label="Add to Fluxer Favorites" action={() => open(items[0])} />
        : <Menu.MenuItem id="gg-save-media" key="gg-save-media" label="Add to Fluxer Favorites">
            {items.map((a, i) => <Menu.MenuItem id={`gg-save-media-${i}`} key={i} label={a.filename} action={() => open(a)} />)}
        </Menu.MenuItem>;
    (findGroupChildrenByChildId("copy-link", children) ?? children).push(item);
};
