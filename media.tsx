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
import { ClockIcon, DeleteIcon, GifIcon, ImageIcon, LinkIcon, MagnifyingGlassIcon, PencilIcon, StickerIcon, VideoIcon, WarningIcon } from "@components/Icons";
import { confirmAction } from "@utils/discord";
import { ContextMenuApi, ExpressionPickerStore, Menu, Modal, openModal, React, ScrollerThin, showToast, TextArea, TextInput, Tooltip, useEffect, useMemo, useRef, useState } from "@webpack/common";

import { addFavorite, deleteFavorite, editFavorite, favorites, isConnected, isFluxerMedia, isGifCopy, onFavoritesChange, sendFavorite } from "./bridge";
import { extension, Favorite, favoriteFile, filterFavorites, mediaName, parseTags } from "./convert";

const VIEW = "fluxer-favorites";
const KIND_NAME: Record<string, string> = { image: "Image", gif: "GIF", video: "Video", sticker: "Sticker", link: "Link", audio: "Audio" };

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

/** The icon of an attachment link's pill: a star for a Fluxer favorite, as in Fluxer's client */
const LinkStar = ({ className }: { className?: string; }) => <StarIcon width={16} height={16} className={className} />;
export const linkIcon = (url: string, icon: React.ComponentType<any>) => isFluxerMedia(url) ? LinkStar : icon;

const PlayIcon = () => <svg viewBox="0 0 24 24" width={12} height={12} aria-hidden="true"><path fill="currentColor" d="M8 5v14l11-7z" /></svg>;
const AudioIcon = ({ width = 20, height = 20 }: { width?: number; height?: number; }) => (
    <svg viewBox="0 0 24 24" width={width} height={height} aria-hidden="true">
        <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" d="M9 18V5l12-2v13" />
        <circle fill="currentColor" cx="6" cy="18" r="3" /><circle fill="currentColor" cx="18" cy="16" r="3" />
    </svg>
);
/** The views of the rail, in Fluxer's order */
const VIEWS: [id: string, label: string, Icon: React.ComponentType<{ width?: number; height?: number; }>][] = [
    ["all", "All favorites", StarIcon], ["recent", "Recently used", ClockIcon], ["image", "Images", ImageIcon], ["gif", "GIFs", GifIcon],
    ["video", "Videos", VideoIcon], ["sticker", "Stickers", StickerIcon], ["link", "Links", LinkIcon], ["audio", "Audio", AudioIcon]
];

/** The star next to the message box, like Fluxer's. Shown where Discord shows its GIF button. */
const FavoritesButton: ChatBarButtonFactory = ({ channel, type }) => !isConnected() || !type.gifs?.button ? null : (
    <ChatBarButton tooltip="Fluxer Favorites" onClick={() => ExpressionPickerStore.toggleExpressionPicker(VIEW, type, channel.id)}>
        <StarIcon />
    </ChatBarButton>
);
export const favoritesButton = { icon: StarIcon, render: FavoritesButton };

export const favoritesPanel = (activeView: string, channel: { id: string; } | undefined, close: () => void) =>
    activeView === VIEW && channel && isConnected() ? <Panel channelId={channel.id} close={close} /> : null;

const KIND_ICON: Record<string, React.ComponentType<{ width?: number; height?: number; }>> = { image: ImageIcon, gif: GifIcon, video: VideoIcon, sticker: StickerIcon, link: LinkIcon, audio: AudioIcon };
const KindIcon = ({ kind, size = 20 }: { kind: string; size?: number; }) => {
    const Icon = KIND_ICON[kind] ?? ImageIcon;
    return <Icon width={size} height={size} />;
};
const hostOf = (m: Favorite) => URL.parse(m.source.url ?? m.url)?.host.replace(/^www\./, "") ?? "";

const Panel = ErrorBoundary.wrap(({ channelId, close }: { channelId: string; close: () => void; }) => {
    const [list, setList] = useState<Favorite[]>();
    const [error, setError] = useState("");
    const [query, setQuery] = useState("");
    const [chosen, setView] = useState<string>("all");
    const [inspected, setInspected] = useState<string>();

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
    // Keys for the favorite under the mouse or with the keyboard focus, as in Fluxer: Delete removes it (with Shift
    // without asking) and F2 edits it. On the document, as focus is lost with a removed tile
    const pointed = useRef<Favorite | undefined>(undefined);
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const m = pointed.current;
            if (!m || e.repeat) return;
            const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
            if (e.key === "F2") edit(m);
            else if (e.key === "Delete" && e.shiftKey) {
                remove(m);
                pointed.current = undefined;
            } else if (e.key === "Delete" && !typing) confirmDelete(m);
            else return;
            e.preventDefault(); // in the search box Shift+Delete cuts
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
    // Only the views that have something in them, as in Fluxer
    const views = useMemo(() => VIEWS.filter(([id]) => id === "all" || list?.some(m => id === "recent" ? m.last_used_at : m.kind === id)), [list]);
    const view = views.some(([id]) => id === chosen) ? chosen : "all";
    const shown = useMemo(() => {
        if (view !== "recent") return filterFavorites(list ?? [], view, query);
        return filterFavorites(list ?? [], "all", query).filter(m => m.last_used_at).sort((a, b) => Date.parse(b.last_used_at!) - Date.parse(a.last_used_at!));
    }, [list, view, query]);
    const selected = shown.find(m => m.id === inspected) ?? shown[0];
    const searching = query.trim();

    return (
        <div id="gg-media-panel" role="tabpanel" aria-labelledby="gg-media-tab" className="gg-media-panel">
            <div className="gg-media-header"><TextInput inputRef={search} value={query} onChange={setQuery} placeholder="Search favorites" aria-label="Search favorites" /></div>
            <div className="gg-media-body">
                <nav className="gg-media-rail" aria-label="Favorites">
                    {views.map(([id, label, Icon]) =>
                        <Tooltip key={id} text={label} position="left">
                            {tip => <button {...tip} type="button" aria-label={label} aria-pressed={view === id} className="gg-media-rail-button" onClick={() => setView(id)}>
                                <Icon width={20} height={20} />
                            </button>}
                        </Tooltip>
                    )}
                </nav>
                <div className="gg-media-main">
                    {searching && shown.length > 0 && <div className="gg-media-head">{shown.length} {shown.length === 1 ? "result" : "results"} for "{searching}"</div>}
                    {error ? <Notice title="Could not load your favorites" text={error} alert />
                        : !list ? <Notice text="Loading…" />
                            : !list.length ? <Notice icon={<StarIcon width={48} height={48} />} title="No favorites yet" text="Right-click an image, video or audio file to add it." />
                                : !shown.length ? <Notice icon={<MagnifyingGlassIcon width={48} height={48} />} title="No results" text={view !== "all" ? "Try another word or show all types." : "Try another word."} />
                                    : <ScrollerThin className="gg-media-scroller">
                                        <Grid items={shown} onPoint={(m, on) => {
                                            pointed.current = on ? m : undefined;
                                            if (on) setInspected(m.id);
                                        }} onSend={m => {
                                            sendFavorite(channelId, m);
                                            close();
                                        }} />
                                    </ScrollerThin>}
                    {selected && !error && <Inspector media={selected} />}
                </div>
            </div>
        </div>
    );
}, { noop: true });

const Notice = ({ icon, title, text, alert }: { icon?: React.ReactNode; title?: string; text: string; alert?: boolean; }) => (
    <div className="gg-media-empty" role={alert ? "alert" : undefined}>
        {icon}
        {title && <strong>{title}</strong>}
        <span>{text}</span>
    </div>
);

/** Fluxer's tile shape: the media's own, within limits */
const aspect = (m: Favorite) => m.width && m.height && m.status !== "unavailable" ? Math.min(2.5, Math.max(0.4, m.height / m.width)) : 1;

/** A masonry grid like Fluxer's: columns of at least 160px, each tile in the shortest one so far. */
function Grid({ items, onPoint, onSend }: { items: Favorite[]; onPoint: (m: Favorite, on: boolean) => void; onSend: (m: Favorite) => void; }) {
    const ref = useRef<HTMLDivElement>(null);
    const [count, setCount] = useState(2);
    useEffect(() => {
        const observer = new ResizeObserver(([e]) => setCount(Math.max(2, Math.floor((e.contentRect.width + 8) / 168))));
        observer.observe(ref.current!);
        return () => observer.disconnect();
    }, []);
    const columns = useMemo(() => {
        const columns = Array.from({ length: count }, () => ({ height: 0, items: [] as Favorite[] }));
        for (const m of items) {
            const shortest = columns.reduce((a, b) => b.height < a.height ? b : a);
            shortest.items.push(m);
            shortest.height += aspect(m) + 0.04; // the gap, about that much of a tile's width
        }
        return columns;
    }, [items, count]);
    return (
        <div ref={ref} className="gg-media-grid">
            {columns.map((c, i) => <div key={i} className="gg-media-column">
                {c.items.map(m => <Tile key={m.id} media={m} onPoint={on => onPoint(m, on)} onSend={() => onSend(m)} />)}
            </div>)}
        </div>
    );
}

/** A small preview: the one Fluxer names, never the page a favorite came from */
function thumbnail(m: Favorite) {
    const gif = m.media?.tinygif ?? m.media?.mediumgif ?? m.media?.gif;
    if (gif?.proxy_src) return gif.proxy_src;
    if (m.kind === "audio" || !m.proxy_url && (m.kind === "link" || !isFluxerMedia(m.url))) return null;
    const url = URL.parse(m.proxy_url ?? m.url);
    if (!url || !isFluxerMedia(url.href)) return m.proxy_url; // a GIF provider's or Discord's media host
    url.searchParams.set("width", "400"); // no height: it would crop
    // The media host only makes a still of a video as WebP; a GIF keeps its format, and so its animation
    if (m.content_type !== "image/gif") url.searchParams.set("format", "webp");
    return url.href;
}

const duration = (m: Favorite) => {
    const seconds = Math.round(m.duration ?? 0);
    return seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "";
};

function Tile({ media: m, onPoint, onSend }: { media: Favorite; onPoint: (on: boolean) => void; onSend: () => void; }) {
    const [failed, setFailed] = useState(0);
    const missing = m.status === "unavailable";
    const src = missing ? null : thumbnail(m);
    // There is no still of a video on another site, only the video itself
    const video = failed === 1 && m.kind !== "image" ? m.proxy_url : null;
    return (
        <button type="button" className="gg-media-tile" style={{ aspectRatio: String(1 / aspect(m)) }} aria-label={missing ? `${m.name}, file missing` : `Send ${m.name}`}
            title={[favoriteFile(m), m.alt_text, m.tags.length && `Tags: ${m.tags.join(", ")}`].filter(Boolean).join("\n")}
            onClick={onSend} onContextMenu={e => openMenu(e, m)}
            onMouseOver={() => onPoint(true)} onMouseLeave={() => onPoint(false)} onFocus={() => onPoint(true)} onBlur={() => onPoint(false)}>
            {src && !failed ? <img className={m.kind === "sticker" ? "gg-media-contain" : undefined} src={src} alt={m.alt_text ?? ""} loading="lazy" onError={() => setFailed(1)} />
                : src && video ? <video src={video} autoPlay loop muted playsInline aria-label={m.alt_text ?? undefined} onError={() => setFailed(2)} />
                : <span className={m.kind === "link" && !missing ? "gg-media-card gg-media-link-card" : "gg-media-card"}>
                    {missing ? <WarningIcon width={24} height={24} /> : <KindIcon kind={m.kind} size={m.kind === "link" ? 20 : 32} />}
                    <span>{missing ? "File missing" : m.name}</span>
                </span>}
            {!missing && m.kind === "video" && <span className="gg-media-badge"><PlayIcon />{duration(m)}</span>}
            {!missing && m.kind === "link" && src && <span className="gg-media-badge"><LinkIcon width={12} height={12} />{hostOf(m)}</span>}
        </button>
    );
}

/** The bar under the grid that says what the favorite under the mouse is */
function Inspector({ media: m }: { media: Favorite; }) {
    const [failed, setFailed] = useState<string>();
    const src = m.status === "unavailable" ? null : thumbnail(m);
    const kind = KIND_NAME[m.kind] ?? m.kind;
    const detail = m.status === "unavailable" ? "File missing" : m.kind === "link" ? hostOf(m) : m.tags.slice(0, 3).join(", ");
    return (
        <div className="gg-media-inspector">
            <span className="gg-media-inspector-thumb">
                {src && failed !== src ? <img src={src} alt="" onError={() => setFailed(src)} /> : <KindIcon kind={m.kind} size={16} />}
            </span>
            <span className="gg-media-inspector-text">
                <span className="gg-media-inspector-name">{m.name}</span>
                <span className="gg-media-inspector-meta">{detail ? `${kind}, ${detail}` : kind}</span>
            </span>
        </div>
    );
}

const edit = (m: Favorite) => openEditor("Edit Favorite", { name: m.name, alt: m.alt_text ?? "", tags: m.tags }, d => editFavorite(m.id, d));

const openMenu = (e: React.MouseEvent, m: Favorite) => ContextMenuApi.openContextMenu(e, () => (
    <Menu.Menu navId="gg-favorite" onClose={ContextMenuApi.closeContextMenu} aria-label={m.name}>
        <Menu.MenuItem id="gg-favorite-edit" label="Edit" icon={PencilIcon} action={() => edit(m)} />
        <Menu.MenuItem id="gg-favorite-remove" label="Remove from Favorites" color="danger" icon={DeleteIcon} action={() => confirmDelete(m)} />
    </Menu.Menu>
));

const remove = (m: Favorite) => deleteFavorite(m.id).catch(e => showToast({ text: `Could not remove it: ${describe(e)}`, variant: "critical" }));

const confirmDelete = (m: Favorite) => confirmAction({
    title: `Remove "${m.name}" from Favorites?`,
    subtitle: (m.stored ? "Fluxer deletes its copy of the file, which can't be undone." : "It is removed from your Fluxer favorites.")
        + (isGifCopy(m.id) ? " This is the copy of one of your favorite GIFs on Discord, which stops being a favorite there too." : ""),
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
