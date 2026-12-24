/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Fluxer's Saved Media: a tab in the expression picker, and "Save to Fluxer Media" on the media of messages.

import "./media.css";

import { findGroupChildrenByChildId, NavContextMenuPatchCallback } from "@api/ContextMenu";
import ErrorBoundary from "@components/ErrorBoundary";
import { DeleteIcon, PencilIcon } from "@components/Icons";
import { confirmAction } from "@utils/discord";
import { Menu, Modal, openModal, React, ScrollerThin, showToast, TextArea, TextInput, useEffect, useMemo, useState } from "@webpack/common";

import { deleteMedia, editMedia, isConnected, isGifCopy, onSavedMediaChange, saveMedia, savedMedia, sendSavedMedia } from "./bridge";
import { extension, filterMedia, mediaKind, mediaName, parseTags, SavedMedia } from "./convert";

const VIEW = "fluxer-media";
const KINDS = [["all", "All"], ["image", "Images"], ["gif", "GIFs"], ["video", "Videos"], ["audio", "Audio"]] as const;

const describe = (e: any) => e?.message ?? String(e);

/** The tab, made like Discord's own GIF tab next to it. There is none where GIFs can't be sent either. */
export function savedMediaTab(gifTab: React.ReactElement<any> | null, activeView: string) {
    if (!gifTab || !isConnected()) return null;
    const Tab = gifTab.type as React.ComponentType<any>;
    const active = activeView === VIEW;
    return <Tab id="gg-media-tab" aria-controls="gg-media-panel" aria-selected={active} isActive={active} viewType={VIEW}>Fluxer Media</Tab>;
}

export const savedMediaPanel = (activeView: string, channel: { id: string; } | undefined, close: () => void) =>
    activeView === VIEW && channel && isConnected() ? <Panel channelId={channel.id} close={close} /> : null;

const Panel = ErrorBoundary.wrap(({ channelId, close }: { channelId: string; close: () => void; }) => {
    const [list, setList] = useState<SavedMedia[]>();
    const [error, setError] = useState("");
    const [query, setQuery] = useState("");
    const [kind, setKind] = useState<string>("all");

    // Asked for each time the tab opens: the addresses in the list expire
    useEffect(() => {
        let open = true;
        const load = () => savedMedia().then(l => open && (setList(l), setError("")), e => open && setError(describe(e)));
        load();
        const unsubscribe = onSavedMediaChange(load);
        return () => {
            open = false;
            unsubscribe();
        };
    }, []);
    const shown = useMemo(() => filterMedia(list ?? [], kind, query), [list, kind, query]);

    return (
        <div id="gg-media-panel" role="tabpanel" aria-labelledby="gg-media-tab" className="gg-media-panel">
            {/* in a box of its own, or it grows to share the height with the grid */}
            <div><TextInput autoFocus value={query} onChange={setQuery} placeholder="Search names, tags, alt text and file names" aria-label="Search saved media" /></div>
            <div className="gg-media-kinds" role="group" aria-label="File type">
                {KINDS.map(([id, label]) =>
                    <button key={id} type="button" aria-pressed={kind === id} className="gg-media-kind" onClick={() => setKind(id)}>{label}</button>
                )}
            </div>
            {error ? <div className="gg-media-empty" role="alert">Could not load your saved media: {error}</div>
                : !list ? <div className="gg-media-empty">Loading…</div>
                    : !shown.length ? <div className="gg-media-empty">{list.length ? "Nothing matches" : "No saved media yet. Right-click an image, video or audio file to save it."}</div>
                        : <ScrollerThin className="gg-media-scroller">
                            <div className="gg-media-grid">
                                {shown.map(m => <Tile key={m.id} media={m} onSend={() => {
                                    sendSavedMedia(channelId, m);
                                    close();
                                }} />)}
                            </div>
                        </ScrollerThin>}
        </div>
    );
}, { noop: true });

function Tile({ media: m, onSend }: { media: SavedMedia; onSend: () => void; }) {
    const kind = mediaKind(m);
    // The media host only makes a still of a video as WebP; a GIF keeps its format, and so its animation. No height: it would crop
    const thumbnail = `${m.url}&width=240${kind === "gif" && !m.content_type.startsWith("video/") ? "" : "&format=webp"}`;
    const seconds = Math.round(m.duration ?? 0);
    return (
        <div className="gg-media-tile" title={[m.filename, m.alt_text, m.tags.length && `Tags: ${m.tags.join(", ")}`].filter(Boolean).join("\n")}>
            <button type="button" className="gg-media-send" aria-label={`Send ${m.name}`} onClick={onSend}>
                <span className="gg-media-preview">
                    {kind === "audio" ? <span aria-hidden="true">♪</span> : <img src={thumbnail} alt={m.alt_text ?? ""} loading="lazy" />}
                    <span className="gg-media-type">{extension(m)}{seconds > 0 && ` ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}</span>
                </span>
                <span className="gg-media-name">{m.name}</span>
                {m.tags.length > 0 && <span className="gg-media-tags">{m.tags.map(t => `#${t}`).join(" ")}</span>}
            </button>
            <span className="gg-media-actions">
                <button type="button" aria-label={`Edit ${m.name}`} onClick={() => openEditor("Edit Saved Media", { name: m.name, alt: m.alt_text ?? "", tags: m.tags }, d => editMedia(m.id, d))}>
                    <PencilIcon width={16} height={16} />
                </button>
                <button type="button" aria-label={`Delete ${m.name}`} onClick={() => confirmDelete(m)}>
                    <DeleteIcon width={16} height={16} />
                </button>
            </span>
        </div>
    );
}

const confirmDelete = (m: SavedMedia) => confirmAction({
    title: `Delete "${m.name}"?`,
    subtitle: "Fluxer deletes its copy of the file, which can't be undone."
        + (isGifCopy(m.id) ? " This is the copy one of your favorite GIFs uses on Fluxer, where that favorite will stop working." : ""),
    confirmText: "Delete",
    variant: "critical",
    onConfirm: () => deleteMedia(m.id).catch(e => showToast({ text: `Could not delete it: ${describe(e)}`, variant: "critical" }))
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

    const open = (a: any) => openEditor("Save to Fluxer Media", { name: mediaName(a), alt: a.description ?? "", tags: [] },
        d => saveMedia(message, a, d).then(() => showToast({ text: "Added to your saved media", variant: "success" })));
    const item = items.length === 1
        ? <Menu.MenuItem id="gg-save-media" key="gg-save-media" label="Save to Fluxer Media" action={() => open(items[0])} />
        : <Menu.MenuItem id="gg-save-media" key="gg-save-media" label="Save to Fluxer Media">
            {items.map((a, i) => <Menu.MenuItem id={`gg-save-media-${i}`} key={i} label={a.filename} action={() => open(a)} />)}
        </Menu.MenuItem>;
    (findGroupChildrenByChildId("copy-link", children) ?? children).push(item);
};
