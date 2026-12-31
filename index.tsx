/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { addMessagePreEditListener, addMessagePreSendListener, removeMessagePreEditListener, removeMessagePreSendListener } from "@api/MessageEvents";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { LinkIcon } from "@components/Icons";
import { copyWithToast } from "@utils/discord";
import definePlugin, { OptionType } from "@utils/types";
import { FluxDispatcher, Menu, React, TextInput, Tooltip, UserStore } from "@webpack/common";

import { displayAuthor, favoriteGif, fluxerBanner, fluxerVideo, fluxerProfileTabs, editFluxerProfile, editingFluxerProfile, fluxerProfileId, setEditedProfile, isFluxerSelf, popoutViewer, fluxerAuthor, fluxerAuthorResult, fluxerAvatarHook, fluxerInviteCode, gifKey, gifSnapshot, groupDmLimitFor, inFluxer, inFluxerCall, isFluxerChat, isFluxerMedia, maxMessageLength, fluxerFileSize, recipientsFor, inviteHostFor, notesChannelId, channelLink, isLinkChannel, openFluxerLink, openLinkChannel, matchAttachmentLink, matchMessageLink, openableLink, withFluxerCall, withPlutonium, onDiscordReady, onDiscordSettings, onPreEdit, onPreSend, saveFolders, sendGifAcross, start, roleIconUrl, stickerUrl, stop, subscribeGifs, unfavoriteGif, withFluxerGifs } from "./bridge";
import { interceptor, relayedFrom } from "./bifrost";
import { favoritesButton, favoritesPanel, favoritesTab, linkIcon, messageMenu } from "./media";
import { ids, leaksJson } from "./scan";

const settings = definePluginSettings({
    token: {
        type: OptionType.STRING,
        description: "Your Fluxer user token. It is stored with your plugin settings, so anyone who can read those can use your Fluxer account.",
        default: "",
        restartNeeded: true
    },
    instance: {
        type: OptionType.STRING,
        description: "The Fluxer instance to connect to",
        default: "https://fluxer.com",
        restartNeeded: true
    }
});

// Fluxer's logo, (c) Fluxer Platform AB, CC-BY-SA-4.0
const LOGO_PATH = "M40.84 154.16c-.83 0-1.53-.68-1.42-1.5.1-.9.34-1.66.69-2.29a5 5 0 0 1 2.1-2.08 6.07 6.07 0 0 1 2.74-.65c.97 0 1.84.21 2.63.65a17 17 0 0 1 2.76 1.96c.7.6 1.26 1.02 1.66 1.28.41.24.88.36 1.4.36.82 0 1.47-.29 1.94-.88.23-.28.4-.62.52-1.03a1.9 1.9 0 0 1 1.73-1.57c.83 0 1.53.66 1.43 1.5a7.5 7.5 0 0 1-.69 2.3 5 5 0 0 1-2.12 2.08c-.87.43-1.79.65-2.75.65-.98 0-1.86-.21-2.65-.62a17.3 17.3 0 0 1-2.75-2c-.69-.6-1.24-1.02-1.67-1.27a2.71 2.71 0 0 0-1.4-.38c-.77 0-1.4.27-1.9.8-.26.27-.45.65-.57 1.12a1.86 1.86 0 0 1-1.68 1.57Zm0 8.64c-.83 0-1.53-.68-1.42-1.5.1-.9.34-1.67.69-2.3a5 5 0 0 1 2.1-2.08 6.07 6.07 0 0 1 2.74-.65c.97 0 1.84.22 2.63.65a17 17 0 0 1 2.76 1.96c.7.6 1.26 1.03 1.66 1.28.41.25.88.37 1.4.37.82 0 1.47-.3 1.94-.89.23-.28.4-.62.52-1.03a1.9 1.9 0 0 1 1.73-1.57c.83 0 1.53.67 1.43 1.5a7.5 7.5 0 0 1-.69 2.3 5 5 0 0 1-2.12 2.08c-.87.44-1.79.66-2.75.66-.98 0-1.86-.21-2.65-.62a17.3 17.3 0 0 1-2.75-2c-.69-.6-1.24-1.03-1.67-1.27a2.71 2.71 0 0 0-1.4-.39c-.77 0-1.4.27-1.9.8-.26.28-.45.65-.57 1.12a1.86 1.86 0 0 1-1.68 1.57z";
const Logo = ({ name, viewBox, path, height = 15, color = "currentColor", marginRight = 0 }) => (
    <Tooltip text={name}>
        {props => (
            <svg {...props} viewBox={viewBox} width={height * 1.2} height={height} role="img" aria-label={name} style={{ flex: "none", marginLeft: 4, marginRight, verticalAlign: "middle" }}>
                <path fill={color} d={path} />
            </svg>
        )}
    </Tooltip>
);
const FluxerLogo = (props: { height?: number; color?: string; marginRight?: number; }) => <Logo name="Fluxer" viewBox="39 147.2 20.4 16.7" path={LOGO_PATH} {...props} />;
// Discord's logo, on messages Bifröst brought over from Discord
const DISCORD_PATH = "M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z";
const DiscordLogo = () => <Logo name="Discord" viewBox="0 2.6 24 19" path={DISCORD_PATH} />;

let SidebarLink: React.ComponentType<any> | undefined;

// Built like Discord's own icons, which the sidebar asks for in the size "refresh_sm" (20 px), so themes treat it alike
const NotesIcon = ({ size, color = "currentColor", ...props }: any) => (
    <svg {...props} viewBox="0 0 24 24" width={typeof size === "number" ? size : 20} height={typeof size === "number" ? size : 20} fill="none" aria-hidden="true" role="img" xmlns="http://www.w3.org/2000/svg">
        <path fill={color} d="M6 2a3 3 0 0 0-3 3v14a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3V5a3 3 0 0 0-3-3H6Zm2 5h8a1 1 0 1 1 0 2H8a1 1 0 0 1 0-2Zm0 4h8a1 1 0 1 1 0 2H8a1 1 0 1 1 0-2Zm0 4h5a1 1 0 1 1 0 2H8a1 1 0 1 1 0-2Z" />
    </svg>
);

const logoFor = (id?: string, props?: Parameters<typeof FluxerLogo>[0]) => id && ids.has(id) ? <FluxerLogo {...props} /> : null;
const connect = () => start(settings.store.instance, settings.store.token);

/** The bottom of your own Fluxer profile card, where Discord has "Edit Profile" */
const EditProfileButton = ErrorBoundary.wrap(({ onClose }: { onClose?: () => void; }) => (
    <Button
        style={{ width: "100%" }}
        onClick={() => {
            onClose?.();
            editFluxerProfile();
        }}
    >
        Edit Fluxer Profile
    </Button>
), { noop: true });

export default definePlugin({
    name: "GoldenGates",
    description: "Shows your Fluxer DMs, group chats, friends and communities inside Discord, marked with a Fluxer logo",
    authors: [{ name: "nmac101", id: 0n }],
    dependencies: ["MemberListDecoratorsAPI", "MessageDecorationsAPI", "NicknameIconsAPI", "MessageEventsAPI"],
    settings,

    contextMenus: {
        message: messageMenu,
        // Link channels: the address they open
        "channel-context": (children, { channel }) => {
            if (isLinkChannel(channel) && channel.topic) children.unshift(
                <Menu.MenuGroup>
                    <Menu.MenuItem id="gg-copy-link" label="Copy Link" icon={LinkIcon} action={() => copyWithToast(channel.topic, "Link copied!")} />
                </Menu.MenuGroup>
            );
        }
    },
    chatBarButton: favoritesButton,

    patches: [
        {
            // Fluxer's Favorites, as a tab of the GIF, sticker and emoji picker
            find: "#{intl::EXPRESSION_PICKER_CATEGORIES_A11Y_LABEL}",
            replacement: [{
                match: /children:\[(\i),\i,\i(?=,\i&&\i&&\(0,\i\.jsx\)\(\i,\{id:\i\.\i,"aria-controls":\i\.\i,"aria-selected":(\i)===\i\.\i\.SOUNDBOARD)/,
                replace: "$&,$self.favoritesTab($1,$2)"
            }, {
                match: /(\i)===\i\.\i\.STICKER&&\i\?\(0,\i\.jsx\)\(\i,\{isLoading:\i,channel:(\i),.{0,60}?closePopout:(\i),/,
                replace: "$self.favoritesPanel($1,$2,$3),$&"
            }]
        },
        {
            // Discord's avatar hook: your Fluxer avatar and no Discord decoration in Fluxer places
            find: "avatarOverride:E,avatarDecorationOverride:A}=e",
            replacement: {
                match: /function\((\i)\)\{(?=let\{userId:\i,guildId:\i,size:\i,showPending:\i=!1,animateOnHover:\i=!1,avatarOverride:\i,avatarDecorationOverride:\i\}=\1)/,
                replace: "$&$1=$self.fluxerAvatarHook($1);"
            }
        },
        {
            // The profile card from a message's avatar: your Fluxer profile on your Fluxer messages
            find: ".isInteractionPlaceholder(),",
            replacement: {
                match: /(\{targetElementRef:\i,user:)(\i)\.author(,guildId:\i,channelId:\2\.channel_id)/,
                replace: "$1$self.displayAuthor($2)$3"
            }
        },
        {
            // The profile card itself, which takes the user again from the message
            find: "renderUserGuildPopout: user should never be null",
            replacement: {
                match: /(let (\i)=null!=(\i)\.webhookId\?\3\.author:\i\.default\.getUser\(\3\.author\.id\)\?\?\3\.author;)(.{0,120}?let (\i)=\i\.default\.getCurrentUser\(\);)/,
                // ... and shows it as your own
                replace: "$1$2=$self.displayAuthor({author:$2,channel_id:$3.channel_id});$4$5=$self.popoutViewer($5,$2);"
            }
        },
        {
            // The bottom of a profile card: no "Message @you" box on your own Fluxer card
            find: '"edit-profile-popout"',
            replacement: [
                {
                    match: /(\i=\(0,\i\.\i\)\((\i)\.id,\i\))(?=;return\(0,\i\.jsxs\)\("div",\{className:\i\.\i,children:\[\i&&)/,
                    replace: "$1&&!$self.isFluxerSelf($2.id)"
                },
                {
                    // ... but a button that edits your Fluxer profile, where Discord's edits your Discord one
                    match: /(!\i&&\(0,\i\.jsx\)\()(\i)(?=,\{user:(\i),guildId:\i,onClose:\i,fullWidth:!0,appContext:\i\}\))/,
                    replace: "$1$self.isFluxerSelf($3.id)?$self.EditProfileButton:$2"
                }
            ]
        },
        {
            // The top of that card: no "Add Friend" button
            find: /\i=\i\.length>0\|\|\i\|\|\i;if\(null==\i\|\|\i\.bot\|\|\i\|\|/,
            replacement: {
                match: /(\i)=(\(0,\i\.\i\)\(\[\i\.default\],\(\)=>\i\.default\.getId\(\)===(\i)\.id\))(?=,\i=\(0,\i\.\i\)\(\[\i\.\i\],\(\)=>\i\.\i\.getRelationshipType\()/,
                replace: "$1=$2||$self.isFluxerSelf($3.id)"
            }
        },
        {
            // ... and no "More" menu, which is all about another user (block, report, ...): on the card, and in the full profile
            find: '"UserProfileOverflowMenuBannerButton"',
            replacement: {
                match: /function \i\((\i)\)\{(?=(?:let \i=\i\.useRef\(null\);)?return\(0,\i\.jsx\)\(\i\.\i,\{user:\1\.user,guildId:\1\.guildId,location:"UserProfileOverflowMenu(?:Banner|Icon)Button")/g,
                replace: "$&if($self.isFluxerSelf($1.user.id))return null;"
            }
        },
        {
            // The profile editor's list of profiles: your Fluxer profile, below the main one
            find: '"MAIN_PROFILE"',
            replacement: [
                {
                    match: /\?\[(\i),\.\.\.(\i)\]:\[\1,(?=\{id:\i\.id,label:\i\.name,value:\i\.id,leading:)/,
                    replace: "?[$1,...$self.fluxerProfileOptions(),...$2]:[$1,...$self.fluxerProfileOptions(),"
                },
                {
                    // The editor itself, which tells here whose profile it has open ...
                    match: /(\i=\(0,\i\.\i\)\(\i\.id,)(\i)(?=\);\(0,\i\.\i\)\(\i,\i,\i\.\i\.MODAL_V2\))/,
                    replace: "$1$self.setEditedProfile($2)"
                },
                {
                    // ... so that its Nitro checks let you change the avatar, banner and bio of your Fluxer profile
                    match: /\i\.\i\.canUsePremiumProfileCustomization\(\i(?:\.default\.getCurrentUser\(\))?\)/g,
                    replace: "($self.editingFluxerProfile()||$&)"
                },
                {
                    // The full profile of your Fluxer account is viewed as your own
                    match: /(\{user:(\i),currentUser:(\i),guildId:\i,originGuildId:\i,channelId:\i,messageId:[^}]{0,400}\}=\i,\i=\2\.id===)\3\.id/,
                    replace: "$1($3=$self.popoutViewer($3,$2)).id"
                },
                {
                    // The theme colors of your Fluxer profile are its one accent color: one picker, which sets both
                    match: /(function \i\((\i)\)\{let\{user:\i,guildId:(\i),disabled:\i=!1\}=\2,)(?=\i=\(0,\i\.\i\)\(\i\.id,\3\),\{currentProfileThemeColors:)/,
                    replace: "$1vcFluxer=$self.isFluxerSelf($3),"
                },
                {
                    match: /(onSelectPrimaryColor:(\i)=>\{\(\i\?\.\[0\]==null\|\|\2!==\i\[0\]\)&&\i\(\[\2,)(\i)(\]\)\}.{0,120}?,suggestedColors:\i,disabled:\i)(?=,deleteButton:)/,
                    replace: "$1vcFluxer?$2:$3$4,vcSingle:vcFluxer"
                },
                {
                    match: /(?=\(0,\i\.jsx\)\(\i,\{color:\i,ariaLabel:[^}]{0,200}isOpen:"theme-secondary"===)/,
                    replace: "!arguments[0].vcSingle&&"
                },
                {
                    // No avatar decoration, which Fluxer doesn't have
                    match: /(errorMessageId:null!=\i\?\i:void 0\}\),)(\(0,\i\.jsx\)\(\i\.A,\{user:\i,guildId:(\i),disabled:\i,errorMessageId:null!=\i\?\i:void 0\}\))/,
                    replace: "$1!$self.isFluxerSelf($3)&&$2"
                },
                {
                    // A full profile's tabs: no board, activity or wishlist on a Fluxer profile, and no tab row when none is left
                    match: /\(0,\i\.jsx\)\(\i,\{user:(\i),currentUser:\i,displayProfile:\i,guildId:(\i),channelId:\i,(?:modalKey:\i,)?items:(\i),/,
                    replace: "$self.fluxerProfileTabs($3,$1.id,$2).length>0&&$&"
                },
                {
                    match: /(\(0,\i\.jsx\)\(\i,\{user:(\i),currentUser:\i,displayProfile:\i,guildId:(\i),channelId:\i,(?:modalKey:\i,)?items:)(\i),/,
                    replace: "$1$self.fluxerProfileTabs($4,$2.id,$3),"
                },
                {
                    // What Fluxer has no place for is left out: nameplate, display name style, profile effect and frame
                    match: /\(0,\i\.jsx\)\(\i,\{user:\i,guildId:(\i),disabled:\i\|\|\i(?:,errorMessage:\i)?\}\)/g,
                    replace: "!$self.isFluxerSelf($1)&&$&"
                }
            ]
        },
        {
            // Banner URLs: those of Fluxer users, and of your Fluxer profile, are on Fluxer
            find: "GUILD_MEMBER_BANNER(",
            replacement: {
                match: /function \i\((\i)\)\{let \i,\{id:\i,(?:guildId:\i,)?banner:\i,canAnimate:\i,size:\i\}=\1;/g,
                replace: "$&{const fluxerBanner=$self.fluxerBanner($1);if(fluxerBanner)return fluxerBanner}"
            }
        },
        {
            // ... and from its name
            find: '"data-username-has-gradient"',
            all: true,
            replacement: {
                match: /(\i=\i\?\?)(\i)\.author(?=,\i=null!=\i&&null!=\i\?\(0,\i\.jsx\)\(\i\.\i,\{targetElementRef)/,
                replace: "$1$self.displayAuthor($2)"
            }
        },
        {
            // The name on a message: your Fluxer name on your messages in Fluxer chats
            find: "Result cannot be null because the message is not null",
            replacement: {
                match: /function (\i)\((\i)\)\{(?=let\{user:\i,channel:\i,guild:\i,memberColorRole:\i,member:\i,userName:\i)/,
                replace: "function $1($2){$2=$self.fluxerAuthor($2);return $self.fluxerAuthorResult($2,vc$1($2))}function vc$1($2){"
            }
        },
        {
            // A message update normally only changes some fields of a message; one flagged by bifrost.ts builds it anew
            find: "premiumGroupInviteId:n,call:",
            replacement: {
                match: /(function \i\(\i,(\i)\)\{if\(null!=\2\.edited_timestamp)/,
                replace: "$1||$2.vcRecreate"
            }
        },
        {
            // The message length limit (chat bar, character counter): in a Fluxer chat, Fluxer's
            find: ".getCurrentUser())?4e3:2e3}",
            replacement: {
                match: /\i\.\i\.canUseIncreasedMessageLength\(\i\.getCurrentUser\(\)\)\?4e3:2e3/,
                replace: "$self.maxMessageLength($&)"
            }
        },
        {
            // ... and the check before sending: in a Fluxer chat, the "message too long" alert instead of a Nitro upsell
            find: "userCanUsePremiumMessageLength:",
            replacement: {
                match: /(channel:(\i),.{0,300}?let \i=)(\i\?4e3:2e3)(;if\(\i\.length>\i\)\{if\()/,
                replace: "$1$self.maxMessageLength($3,$2?.id)$4$self.isFluxerChat($2?.id)||"
            }
        },
        {
            // The file size limit when files are attached: in a Fluxer chat, Fluxer's
            find: ".getUserMaxFileSize(",
            replacement: {
                match: /function \i\((\i)\)\{(?=let \i=\i\.default\.getCurrentUser\(\),\i=\i\.\i\.getUserMaxFileSize\()/,
                replace: "$&{let limit=$self.fluxerFileSize($1??void 0);if(limit)return limit}"
            }
        },
        {
            // ... and when they are uploaded, which may be after another chat was opened
            find: '"MessageAttachmentUploadTarget"',
            replacement: {
                match: /(getMaxFileSize\((\i)\)\{let \i=\i\.\i\.getBasicChannel\(\2\);return)(?=\(0,)/,
                replace: "$1 $self.fluxerFileSize($2)??"
            }
        },
        {
            // Channel names (create channel, channel settings): Fluxer allows spaces, capitals and symbols, so in a Fluxer
            // community they are left as typed instead of turned into Discord's lowercase-with-dashes form
            find: 'replace(/[\\s-~]+/g,"-")',
            replacement: {
                match: /(\i):function\((\i)\)\{(?=return \2\.replace\(\/\[\\s-~\]\+\/g)/,
                replace: "$&if($self.inFluxer())return $2;"
            }
        },
        {
            // The "add people" dialog of a group DM: only that platform's people, and that platform's size limit
            find: '"PrivateChannelRecipientsInvite"',
            replacement: [
                {
                    // the limit (Discord's 10, or 25 for its staff); the module's only argumentless call of an `.A`
                    match: /\(0,\i\.A\)\(\)/g,
                    // parenthesised: one site is `return(0,x.y)(...)`, and `return$self` would be one identifier
                    replace: "($self.groupDmLimitFor(this,$&))"
                },
                {
                    match: /getDisplayedResults\(\)\{/,
                    replace: "getDisplayedResults(){return $self.recipientsFor(this,this.vcAllDisplayedResults())}vcAllDisplayedResults(){"
                },
                {
                    match: /getResultsSections\(\)\{/,
                    replace: "getResultsSections(){return this.vcAllResultsSections()?.map(s=>({...s,results:$self.recipientsFor(this,s.results)}))??null}vcAllResultsSections(){"
                }
            ]
        },
        {
            // Links in messages: a Fluxer invite link counts as an invite, so it gets an invite card
            find: "url:null,inviteHostRemainingPath:null",
            replacement: {
                match: /function (\i)\((\i),(\i)\)\{\i\.has\(\3\)\|\|\(\i\.add\(\3\),\i\.push\(\{type:\2,code:\3,url:(\i)\}\)\)\}/,
                replace: "$&{const fluxerCode=$self.fluxerInviteCode($4);if(fluxerCode){$1(\"INVITE\",fluxerCode);continue}}"
            }
        },
        {
            // The address of an invite: fluxer.gg for a Fluxer one
            find: "GUILD_TEMPLATE_HOST}/${",
            replacement: {
                match: /(\i):function\((\i)\)\{return`\$\{location\.protocol\}\/\/\$\{window\.GLOBAL_ENV\.INVITE_HOST\}/,
                replace: "$1:function($2){return`${location.protocol}//${$self.inviteHostFor($2)}"
            }
        },
        {
            find: "=window.GLOBAL_ENV.INVITE_HOST;return e=`/${",
            replacement: {
                match: /(\i)=window\.GLOBAL_ENV\.INVITE_HOST;return (\i)=`\/\$\{(\i)\}`/,
                replace: "$1=$self.inviteHostFor($3);return $2=`/${$3}`"
            }
        },
        {
            // Copying a message or channel link: a Fluxer one points at Fluxer (the message hover bar and channel menu)
            find: "?summaryId=${",
            replacement: {
                match: /(?<=function \i\(\i,(\i),\i,\i\)\{let \i=null==\i\?"":`\?summaryId=\$\{\i\}`;return)(`.+?`)/,
                replace: " $self.channelLink($2,$1)" // `return` is followed by the backtick, without a space
            }
        },
        {
            // the same in the message's context menu, which builds its own
            find: /location\.host\}\$\{\i\.\i\.CHANNEL\(\i\.guild_id,/,
            replacement: {
                match: /`\$\{location\.protocol\}\/\/\$\{[^}]+\}\$\{\i\.\i\.CHANNEL\((\i)\.guild_id,\1\.id,\i\.id\)\}`/,
                replace: "$self.channelLink($&,$1.id)"
            }
        },
        {
            // Message and channel links in messages: a Fluxer one gets Discord's channel/message pill, like a discord.com one
            find: 'requiredFirstCharacters:["h"],match(',
            replacement: {
                match: /(requiredFirstCharacters:\["h"\],match\((\i)\)\{let \i=)(\i\.\i)\.exec\(\2\)/,
                replace: "$1$self.matchMessageLink($3,$2)"
            }
        },
        {
            // A favorite's link next to other text: Discord's pill with the file name, as for its own attachments ...
            find: 'type:"attachmentLink",content:',
            replacement: {
                match: /(?<=match:\i=>|let \i=)(\i)\.exec\((\i)\)/g,
                replace: "$self.matchAttachmentLink($1,$2)"
            }
        },
        {
            // ... with a star. Discord has two renderers for messages
            find: 'className:"attachmentLink"',
            all: true,
            replacement: {
                match: /(?<=href:(\i(?:\.attachmentUrl)?),[^{}]{0,90}className:"attachmentLink",children:\[\(0,\i\.jsx\)\()\i\.AttachmentIcon/,
                replace: "$self.linkIcon($1,$&)"
            }
        },
        {
            // Clicking a link: Fluxer invites, message links and bot install links open in Discord
            find: "trackAnnouncementMessageLinkClicked({",
            replacement: {
                match: /function (\i\(\i,\i\)\{)(?=.{0,150}trusted:)/,
                replace: "function $1if($self.openFluxerLink(arguments[0]?.href,arguments[1]))return;"
            }
        },
        {
            // Link channels (Discord's store channels, see convert.ts): going to one opens its address
            find: "transitionTo - Transitioning to",
            replacement: {
                match: /(function \i\((\i),\i\)\{let \i;if\()(?=\i\(\2,"assign"\)\)return;)/,
                replace: "$1$self.openLinkChannel($2)||"
            }
        },
        {
            // ... so none is the channel a server opens on
            find: "getFirstChannelOfType(",
            replacement: {
                match: /(getFirstChannelOfType\(\i,(\i),\i\)\{let \i=this\.getChannels\(\i\)\[\i\]\.find\()\2\)/,
                replace: "$1c=>!$self.isLinkChannel(c.channel)&&$2(c))"
            }
        },
        {
            // ... or one that the next/previous channel shortcuts stop at
            find: /\{withVoiceChannels:\i,withCurrentVoiceChannel:\i\}=arguments/,
            replacement: {
                match: /(\.forEachShownChannel\((\i)=>\{)(?=\(\(0,\i\.\i\)\(\2\.type\))/,
                replace: "$1!$self.isLinkChannel($2)&&"
            }
        },
        {
            // ... nor can one be invited to
            find: /CREATE_INSTANT_INVITE,\i\)\|\|null!=\i&&null!=\i\.vanityURLCode/,
            replacement: {
                match: /(?<=K:function\(\i,\i,(\i),\i\)\{)(?=let \i=\1\?\?)/,
                replace: "if($self.isLinkChannel($1))return!1;"
            }
        },
        {
            // (its menu has an item for those who can't invite, too)
            find: /source:\i,guild:\i,channel:\i,stageInstance:\i\}=/,
            replacement: {
                match: /(,channel:(\i),stageInstance:\i\}=.+?return )(?=\i\?\i:\i\}\})/,
                replace: "$1$self.isLinkChannel($2)?null:"
            }
        },
        {
            // ... their icon and its tooltip
            find: /AnnouncementsSpoilerIcon;if\(/,
            replacement: [{
                match: /(?<=\.GUILD_STORE:return )\i\.TagIcon/g,
                replace: "$self.LinkIcon"
            }, {
                match: /(?<=\.GUILD_STORE:return )\i\.intl\.string\(\i\.\i\.\i\)/,
                replace: '"Link"'
            }]
        },
        {
            // ... what a screen reader calls one
            find: /\.GUILD_STORE:\i=\i\.t/,
            replacement: {
                match: /(\i)=\[\i\.intl\.formatToPlainString\(\i,\{channelName:(\i),mentionCount:.{0,300}?\.GUILD_STORE:/,
                replace: "$&$1=`${$2}, link channel`;break;"
            }
        },
        {
            // ... creating one: Discord's dialog has the type, with a game's SKU to pick, whose place the address takes
            find: "renderStoreOptions(){",
            replacement: [{
                match: /\i&&(\i\.push\(\{leadingIcon:)\i\.TagIcon,name:[^,]+(,value:\i\.\i\.GUILD_STORE,desc:)[^}]+\}\)/,
                replace: '$self.inFluxer(this?.props?.guildId)&&$1$self.LinkIcon,name:"Link"$2"Opens a website or another place on Fluxer"})||$&'
            }, {
                match: /(?<=\.GUILD_STORE:return )\i\.TagIcon/,
                replace: "$self.LinkIcon"
            }, {
                match: /renderStoreOptions\(\)\{/,
                replace: "$&if($self.inFluxer(this.getGuildId()))return $self.linkUrlField(this.state.skuId,v=>this.handleSKUChange(v||null),this.state.errors.url);"
            }]
        },
        {
            // ... and editing one: the address, where other channels have their topic
            find: "getChannelTopicTextAreaChannel(",
            replacement: {
                match: /(renderChannelInfo\((\i),\i\)\{let \i,\i,\{canManageChannels:(\i),.{0,900}?,\i=)(?=\i\.\i\.has\(\2\.type\)\?\(0,\i\.jsx\)\(\i\.\i,\{label:\i\?)/,
                replace: '$1$self.isLinkChannel($2)?$self.linkUrlField($2.topic,v=>this.handleChangeTopic(v),this.getError("url"),!$3):'
            }
        },
        {
            // Discord's Nitro checks for emoji and stickers: in a Fluxer chat, Plutonium counts instead
            find: "canUseCustomStickersEverywhere:",
            replacement: [{
                match: /(canUseAnimatedEmojis:|canUseEmojisEverywhere:|canUseCustomStickersEverywhere:)(\i\.\i)(?=[,}])/g,
                replace: "$1$self.withPlutonium($2)"
            }, {
                // ... and in a Fluxer call every soundboard sound can be played
                match: /(canUseSoundboardEverywhere:)(\i\.\i)(?=[,}])/,
                replace: "$1$self.withFluxerCall($2)"
            }]
        },
        {
            // Soundboard sounds are played by Discord's voice engine, which has no connection in a Fluxer call: there the
            // window plays them, as it does in a browser
            find: "reportSoundStartedPlaying:()=>",
            replacement: {
                match: /\i\.\i\.supports\(\i\.\i\.SAMPLE_PLAYBACK\)(?=\?await async function\(\i\)\{let\{soundKey:)/,
                replace: "!$self.inFluxerCall()&&$&"
            }
        },
        {
            // Picking a GIF: a favorite of the other platform is uploaded instead of linked
            find: "handleSelectGIF=",
            all: true, // Discord has two GIF pickers, the old one and the one with the category strip
            replacement: {
                // in the new one Enter on the category strip opens a category, which must not send the focused GIF
                match: /handleSelectGIF=\((\i),\i\)=>\{(document\.activeElement[^;]+?\):)?/,
                replace: (m, item, strip) => strip ? `${m}$self.sendGifAcross(${item})||` : `${m}if($self.sendGifAcross(${item}))return;`
            }
        },
        {
            // What the GIF picker lists as favorites, and whether a GIF's star is filled
            find: /return \i\.favoriteGifs\?\.gifs\?\?\i\}/,
            replacement: {
                match: /return (\i)\.favoriteGifs\?\.gifs\?\?(\i)\}/,
                // the hook also listens to the switch, so the picker redraws when it changes
                replace: "return $self.useGifs(),$self.withFluxerGifs($1.favoriteGifs?.gifs??$2)}"
            }
        },
        {
            // Links to Fluxer's files expire after a day. Discord fetches a chat again when it's opened with expired links in
            // it, but looks at embeds only when they're on its own hosts, and never at forwarded messages
            find: ".ATTACHMENTS_REFRESH_URLS,body:{attachment_urls:",
            replacement: [{
                match: /!(\i\((\i)\))(?=\|\|\2\.pathname\.startsWith\("\/external\/"\))/,
                replace: "!($1||$self.isFluxerMedia($2.href))"
            }, {
                // not for messages MessageLogger kept after they were deleted: fetching the chat again loses them
                match: /(?<=\.attachments\.some\((\i)\))\|\|(\i)\.embeds\.some\((\i)\)/,
                replace: "||!$2.deleted&&($2.embeds.some($3)||$2.messageSnapshots?.some(s=>s.message.attachments.some($1)||s.message.embeds.some($3)))"
            }, {
                // opening an attachment link, which Discord would have its own API sign again
                match: /(?<=async function\((\i)\)\{)(?=let \i=\i\.\i\.toURLSafe\(\1\);return null!=)/,
                replace: "if($self.isFluxerMedia($1))return $self.openableLink($1);"
            }]
        },
        {
            // A message that is only a link to a video shows just the video, as in Fluxer's client; Discord does so for images and GIFs
            find: '"redundant_link"',
            replacement: {
                match: /\i\.\i\.has\((\i)\.type\)(?=&&\(0,\i\.\i\)\(\1\)\})/,
                replace: '($&||$1.type==="video"&&$self.isFluxerMedia($1.video?.proxyURL))'
            }
        },
        {
            // Favoriting and unfavoriting a GIF
            find: "GIF_UNFAVORITED,{total_num_favorited",
            replacement: [{
                // inside the update, which other plugins (FavoriteAnything) leave alone when they wrap the function
                match: /updateAsync\("favoriteGifs",\i=>\{(?=(\i) in \i\.gifs\?delete)/,
                replace: "$&$self.unfavoriteGif($1);"
            }, {
                // the address a favorite is saved, looked up and removed under
                match: /function \i\((\i)\)\{(?=let \i=\i\.\i\.toURLSafe\(\1\);return null==\i\?\1:)/,
                replace: "$&$1=$self.gifKey($1);"
            }, {
                // Favoriting one: a Fluxer attachment goes to Fluxer. Returning false tells Discord nothing changed
                match: /function \i\((\i),(\i),\i\)\{(?=[^{}]{0,40}\.max\(Object\.values\(\1\.gifs\))/,
                replace: "$&if($self.favoriteGif($2))return false;"
            }]
        },
        {
            // The Personal Notes link gets its logo in the slot the DM rows below it use, so both sit alike
            find: "PrivateChannel.renderAvatar",
            replacement: {
                match: /(?<=color:"currentColor"\}\),name:\i,)(?=innerClassName:)/,
                replace: "decorators:$self.renderNotesDecorator(arguments[0].route),"
            }
        },
        {
            // Personal Notes, below Friends in the DM sidebar
            find: '"nitro-tab-group"',
            replacement: [
                {
                    // the sidebar's link component, taken from the Friends link
                    match: /(\(0,\i\.jsx\)\()(\i\.\i)(?=,\{showHoverGradient:\i,onClick:\i,selected:\i,route:\i\.\i\.FRIENDS)/,
                    replace: "$1$self.setSidebarLink($2)"
                },
                {
                    match: /(?<=\(0,\i\.jsx\)\(\i,\{selected:\i===\i\.\i\.FRIENDS\},"friends"\),)/,
                    replace: "$self.renderNotesLink(arguments[0].selectedChannelId),"
                }
            ]
        },
        {
            // Community name in the tooltip of the server list: the full one and the plain one
            find: "GuildTooltip.serverTooltipNotificationContext",
            replacement: [
                {
                    match: /(?<=className:\i\(\)\(\i\.\i,\i\.\i\),children:)(\i)\.name(?=\}\)\]\}\),"disabled"!==)/,
                    replace: "[$1.name,$self.renderGuildLogo($1.id,12)]"
                },
                {
                    match: /(?<=shouldShowNotificationContext:\i\}\):)(\i)\.name(?=\}\),\[)/,
                    replace: "[$1.name,$self.renderGuildLogo($1.id,12)]"
                }
            ]
        },
        {
            // Community name at the top of the channel list
            find: "favorite-guild-header-add-context",
            replacement: {
                // inside the name text, so it sits right after the name
                match: /(?<=function \i\(\i\)\{let\{guild:(\i)\}=\i;return\(0,\i\.jsx\)\(\i\.\i,\{variant:"body-md\/semibold",lineClamp:1,className:\i\.\i,children:)\(0,\i\.\i\)\(\i\)(?=\}\))/,
                replace: "[$&,$self.renderGuildLogo($1.id,12)]"
            }
        },
        {
            // The one function that saves Discord's server list, whatever changed it
            find: 'updateAsync("guildFolders"',
            replacement: {
                match: /function\((\i)\)\{(?=return \i\.\i\.updateAsync\("guildFolders",)/,
                replace: "$&$1=$self.saveFolders($1);"
            }
        },
        {
            // Sticker images. The function that builds their address can't be replaced at runtime like the avatar ones.
            find: 'location:"sticker_url"',
            replacement: {
                match: /function\((\i)\)\{(?=let\{isPreview:\i=!1,size:\i=\d+\})/,
                replace: "$&const fluxerUrl=$self.stickerUrl($1,arguments[1]);if(fluxerUrl)return fluxerUrl;"
            }
        },
        {
            // Role icon images, built inline from Discord's CDN like the sticker ones
            find: 'GLOBAL_ENV.CDN_HOST}/role-icons`',
            replacement: {
                match: /function\((\i),(\i)\)\{(?=let\{id:\i,icon:\i\}=\1;)/,
                replace: "$&const fluxerUrl=$self.roleIconUrl($1,$2);if(fluxerUrl)return fluxerUrl;"
            }
        },
        {
            // Server list icon
            find: "getRecipientId()):null;",
            replacement: {
                match: /(?<="data-drop-hovering".{0,100}selected:(?:\i|!0),upperBadge:[^,]+,lowerBadge:\i)(?=,)/,
                replace: ",...$self.guildBadge(arguments[0]?.guild?.id)"
            }
        },
        {
            // Analytics events are dropped where they are queued, which covers both the batched and the on-unload request.
            // NoTrack blocks all of them by default; this is for when it is turned off or badge tracking is allowed.
            find: '"AnalyticsTrackingStore"',
            replacement: {
                match: /handleTrack=function\((\i)\)\{/,
                replace: "$&if($self.leaksJson($1.properties))return false;"
            }
        },
        {
            // Server member list: a bot's logo goes after its APP tag, where the decorators (placed before it) can't reach
            find: "#{intl::GUILD_OWNER}),children:",
            replacement: {
                match: /\(0,\i\.jsx\)\(\i,\{user:(\i)\}\)(?=,\(0,\i\.jsx\)\(\i,\{isOwner:)/,
                replace: "$&,$self.renderBotLogo($1)"
            }
        },
        {
            // Friends list row: hands the logo to the name component below
            find: "hasUniqueUsername()}),usernameClass",
            replacement: {
                match: /(?<=discriminatorClass:\i\.\i,showAccountIdentifier:\i,)showGuildTag:!0/,
                replace: "$&,vcFluxerLogo:$self.renderFriendLogo(arguments[0].user)"
            }
        },
        {
            // The name component puts it where a server tag goes: between the display name and the username
            find: "overrideDiscriminator:",
            replacement: [
                {
                    // taken out of the props it passes on, so it can't reach the page as an attribute
                    match: /(?<=hideDiscriminator:\i=!1,)(?=displayNameStylesType:)/,
                    replace: "vcFluxerLogo,"
                },
                {
                    match: /(?<=\i\.hasUniqueUsername\(\),)(\i)=(\i\?\(0,\i\.jsx\)\(\i,\{user:\i\}\):null)/,
                    replace: "$1=vcFluxerLogo?[vcFluxerLogo,$2]:$2"
                }
            ]
        },
        {
            // A Fluxer stream has no Discord RTC connection (rtcServerId null). Discord's STREAM_CREATE handler then reads
            // the missing connection and throws, which stops the stores after it from hearing that the stream is up.
            find: 'displayName="StreamRTCConnectionStore"',
            replacement: {
                match: /(?<=STREAM_CREATE:function\(\i\)\{.+?delete \i\[\i\],)(?=\i\.\i\.dispatch\(\{type:"MEDIA_ENGINE_CONNECTION_STATS_HISTORY_RESET",mediaEngineConnectionId:(\i)\.)/,
                replace: "null!=$1&&"
            }
        },
        {
            // The video of a stream ID: a Fluxer screen share's comes from us, not from Discord's voice engine
            find: "Direct video streams are unavailable outside the native client",
            replacement: {
                match: /(?<=:function\((\i)\)\{)(?=let \i=\i\.get\(\1\);null==\i&&\(\i=new \i\(\1\),\(0,\i\.\i\)\(\)\.addDirectVideoOutputSink)/,
                replace: "let vcFluxer=$self.fluxerVideo($1);if(vcFluxer)return vcFluxer;"
            }
        },
        {
            // The 18+ channel gate: in a Fluxer channel it ignores Discord's age verification and Discord age, so it is
            // just the "continue" prompt (once per community) rather than "verify your age with Discord"
            find: 'new Date("06/16/2020")',
            replacement: [
                {
                    match: /(\i)=(!\((\i)&&!\i\)\|\|\i&&\i);if\((\i)\.isNSFW\(\)&&\1\)/,
                    replace: "$1=$self.isFluxerChat($4.id)?!$3:$2;if($4.isNSFW()&&$1)"
                },
                {
                    match: /(\i)=(!\((\i)&&!\i\)\|\|\i&&\i);return null!=(\i)&&/,
                    replace: "$1=$self.isFluxerChat($4?.id)?!$3:$2;return null!=$4&&"
                },
                {
                    match: /return (\i)\?(\i)\?\{title:/,
                    replace: "return!$self.inFluxer()&&$1?$2?{title:"
                },
                {
                    match: /:(\i)(\?\{title:.{0,300}?modalType:\i\.\i\.NSFW_CHANNEL_UNDERAGE\})/,
                    replace: ":!$self.inFluxer()&&$1$2"
                }
            ]
        },
        {
            // Verification levels: Discord waives them for a phone-verified account, Fluxer doesn't, so in a Fluxer community
            // the chat bar shows the "member for 10 minutes" (and "account for 5 minutes") countdown instead of letting you type
            find: '"GuildVerificationStore"',
            replacement: {
                match: /(let (\i)=\i\.\i\.getGuild\(\i\).{0,600}?if\(\i&&)(!\i\.isPhoneVerified\(\))/,
                replace: "$1($3||$self.inFluxer($2.id))"
            }
        },
        {
            // ... and "continue" sticks: the store answers "not agreed" while Discord wants age verification, except for Fluxer
            find: '"GuildNSFWAgreeStore"',
            replacement: {
                match: /didAgree\((\i)\)\{return!\(null==\1\|\|/,
                replace: "$&!$self.inFluxer($1)&&"
            }
        }
    ],

    leaksJson,
    fluxerVideo,
    inFluxerCall,
    withFluxerCall,
    fluxerAuthorResult,
    fluxerAvatarHook,
    displayAuthor,
    popoutViewer,
    isFluxerSelf,
    EditProfileButton,
    setEditedProfile,
    fluxerBanner,
    fluxerProfileTabs,
    editingFluxerProfile,
    fluxerProfileOptions() {
        const id = fluxerProfileId();
        return id ? [{ id, value: id, label: "Fluxer Profile", leading: <FluxerLogo color="var(--icon-default)" /> }] : [];
    },
    fluxerAuthor,
    groupDmLimitFor,
    inFluxer,
    isFluxerChat,
    maxMessageLength,
    fluxerFileSize,
    recipientsFor,
    fluxerInviteCode,
    inviteHostFor,
    openFluxerLink,
    matchMessageLink,
    matchAttachmentLink,
    openableLink,
    linkIcon,
    channelLink,
    isLinkChannel,
    openLinkChannel,
    LinkIcon,
    linkUrlField: (value: string | null, onChange: (value: string) => void, error?: string, disabled?: boolean) =>
        <TextInput label="URL" type="url" placeholder="https://example.com" value={value ?? ""} onChange={onChange} error={error} disabled={disabled} />,
    withPlutonium,
    sendGifAcross,
    useGifs: () => React.useSyncExternalStore(subscribeGifs, gifSnapshot),
    withFluxerGifs,
    unfavoriteGif,
    gifKey,
    isFluxerMedia,
    favoriteGif,
    favoritesTab,
    favoritesPanel,
    setSidebarLink(component: typeof SidebarLink) {
        return SidebarLink = component;
    },
    // In the wrapper Equicord puts around the decorators of a DM row, for the same spacing and centering
    renderNotesDecorator: (route?: string) => route === `/channels/@me/${notesChannelId()}`
        ? <div className="vc-member-list-decorators-wrapper"><FluxerLogo height={11} /></div>
        : null,
    // null while Fluxer isn't connected: the sidebar keeps a row for anything else
    renderNotesLink(selected?: string) {
        const id = notesChannelId();
        return id && SidebarLink
            ? <SidebarLink key="fluxer-notes" selected={selected === id} route={`/channels/@me/${id}`} icon={NotesIcon} text="Personal Notes" />
            : null;
    },
    roleIconUrl,
    stickerUrl,
    saveFolders,
    renderGuildLogo: (id?: string, height?: number) => logoFor(id, { color: "var(--text-default)", height }),
    // In the color of the display name next to it; the default one is too faint on that row
    renderFriendLogo: (user?: { id: string; }) => logoFor(user?.id, { color: "var(--text-default)" }),
    // Spread into the props of a server list icon: a round badge at its top right corner
    guildBadge: (id?: string) => id && ids.has(id) ? {
        upperBadge: (
            <div style={{ width: 16, height: 16, borderRadius: 8, background: "var(--background-base-lowest)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                <svg viewBox="39 147.2 20.4 16.7" width={11} height={9} role="img" aria-label="Fluxer"><path fill="var(--text-default)" d={LOGO_PATH} /></svg>
            </div>
        )
    } : {},
    // DM list: `user` is missing on group DMs. Discord fades out the last 16px of a row, where a long name pushes
    // the logo; the margin makes the name give way instead.
    renderMemberListDecorator: ({ type, user, channel }) => type === "guild" && user?.bot ? null : logoFor(channel?.id ?? user?.id, { height: 11, marginRight: 16 }),
    renderBotLogo: (user?: { id: string; bot?: boolean; }) => user?.bot ? logoFor(user.id, { height: 11 }) : null,
    // A message Bifröst relayed carries the logo of the platform it was written on
    renderMessageDecoration: ({ message }) => {
        const from = relayedFrom(message?.id);
        return from === "discord" ? <DiscordLogo /> : from === "fluxer" ? <FluxerLogo /> : logoFor(message?.channel_id);
    },
    // Profiles, next to the name. The icons sit in a container with its own (dark) color, so the text color is named.
    renderNicknameIcon: ({ userId }) => logoFor(userId, { color: "var(--text-default)" }),

    flux: {
        // Discord's own READY wipes its stores, and it is also the first moment the Discord account is known
        CONNECTION_OPEN() {
            onDiscordReady(settings.store.instance, settings.store.token);
        },
        // Favorite GIFs changed on Discord, which are mirrored to Fluxer
        USER_SETTINGS_PROTO_UPDATE: onDiscordSettings
    },

    start() {
        if (UserStore.getCurrentUser()) connect();
        addMessagePreSendListener(onPreSend);
        addMessagePreEditListener(onPreEdit);
        FluxDispatcher.addInterceptor(interceptor);
    },
    stop() {
        removeMessagePreSendListener(onPreSend);
        removeMessagePreEditListener(onPreEdit);
        const interceptors = (FluxDispatcher as any)._interceptors ?? [];
        if (interceptors.includes(interceptor)) interceptors.splice(interceptors.indexOf(interceptor), 1);
        stop();
    }
});
