import { ChatBarButton, type ChatBarButtonFactory } from '@api/ChatButtons';
import type { NavContextMenuPatchCallback } from '@api/ContextMenu';
import { definePluginSettings } from '@api/Settings';
import ErrorBoundary from '@components/ErrorBoundary';
import definePlugin, { type IconProps, OptionType } from '@utils/types';
import { chooseFile } from '@utils/web';
import type { Channel, CloudUpload } from '@vencord/discord-types';
import { CloudUploadPlatform } from '@vencord/discord-types/enums';
import { findByCodeLazy, findByPropsLazy } from '@webpack';
import { ChannelStore, CloudUploader, DraftType, Menu, React, SelectedChannelStore, showToast, UploadAttachmentStore, UploadHandler, UploadManager } from '@webpack/common';
import { bindMessage, clearDecodes } from './message.mjs';
import { encodeFile } from './media.mjs';
import { decodeReceived } from './receive-worker.mjs';
import { createDrafts, isImageDraft } from './drafts';

const settings = definePluginSettings({
    autoEncode: { type: OptionType.BOOLEAN, description: '自动收发：发送时混淆静态 PNG/JPEG，接收时自动还原可见的 MoeGuard 图片。', default: false },
    salt: { type: OptionType.STRING, description: '与收发双方使用相同的 MoeGuard 盐值；默认留空。', default: '' }
});

const ActionBarIcon = findByCodeLazy("Children.map", "isValidElement", "dangerous:");
const limits = findByPropsLazy("getUserMaxFileSize");
const uploads = (id: string) => UploadAttachmentStore?.getUploads(id, DraftType.ChannelMessage) ?? [];
const notify = (reason: string) => showToast({ text: 'MoeGuard：' + reason, variant: 'critical' });
function initDrafts() {
    return createDrafts({
        uploads, encode: encodeFile, notify, defaults: () => settings.store,
        make(old, file, name, channelId) {
            const channel = ChannelStore.getChannel(channelId);
            const limit = channel && limits.getChannelMaxFileSize?.(channel);
            if (limit && file.size > limit) throw Error('转换后超过频道附件大小上限');
            const next = new CloudUploader({ file, platform: CloudUploadPlatform.WEB, origin: old.item.origin }, channelId);
            next.filename = name;
            next.description = old.description;
            next.spoiler = old.spoiler;
            return next;
        },
        replace(channelId, list) {
            UploadManager.setUploads({ channelId, uploads: list, draftType: DraftType.ChannelMessage });
        }
    });
}
let drafts = initDrafts();

function Icon({ width = 24, height = 24, className, active = false, busy = false, failed = false }: IconProps & { active?: boolean; busy?: boolean; failed?: boolean; }) {
    const color = failed ? '#f57775' : busy ? '#efbe59' : active ? 'var(--text-positive,#47c98d)' : 'currentColor';
    return <svg viewBox="0 0 24 24" width={width} height={height} className={className} fill="none" stroke={color} strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.9" aria-hidden="true">
        {busy ? <path d="M21 12a9 9 0 1 1-9-9"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur=".85s" repeatCount="indefinite"/></path>
            : failed ? <path d="M12 7v6m0 4v.1M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0"/>
            : <><rect x="4.5" y="10" width="15" height="11" rx="2.5" fill={active ? color : 'none'}/>
                <path d={active ? 'M7 10V7a5 5 0 0 1 10 0v3' : 'M7 10V7a5 5 0 0 1 10 0'}/>
                <path d="M12 14v3" stroke={active ? 'var(--background-base-lowest,#202225)' : color}/></>}
    </svg>;
}

function hint(u: CloudUpload) {
    const c = drafts.choice(u);
    if (c.phase === 'failed') return c.error + '，点击取消本次切换';
    if (c.phase === 'busy') return '处理中，点击取消';
    return c.encoded ? '已混淆，点击恢复原图' : '原图，点击混淆';
}
const DraftButton = ErrorBoundary.wrap(({ upload }: {upload: CloudUpload}) => {
    React.useSyncExternalStore(drafts.subscribe, drafts.snapshot);
    if (!isImageDraft(upload)) return null;
    const id = upload.channelId || SelectedChannelStore.getChannelId();
    if (!uploads(id).includes(upload)) return null;
    const c = drafts.choice(upload);
    return <ActionBarIcon tooltip={'MoeGuard · ' + hint(upload)} onClick={() => drafts.toggle(id, upload)}>
        <Icon width={20} height={20} active={c.encoded} busy={c.phase === 'busy'} failed={c.phase === 'failed'}/>
    </ActionBarIcon>;
}, { noop: true });

function Mascot({ width = 24, height = 24, className, active = false, busy = false, failed = false }: IconProps & { active?: boolean; busy?: boolean; failed?: boolean; }) {
    const color = failed ? '#f57775' : busy ? '#efbe59' : active ? 'var(--text-positive,#47c98d)' : 'currentColor';
    return <svg className={className} width={width} height={height} style={{color}} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M10.8 3.7C9.4 2.2 7.7 1 6.8 1.7c-1 .8-1.1 3.3-.3 4.6.6.9 2.3.3 4.3-.6zm2.4 0C14.6 2.2 16.3 1 17.2 1.7c1 .8 1.1 3.3.3 4.6-.6.9-2.3.3-4.3-.6z"/>
        <rect x="10.7" y="3.4" width="2.6" height="2.6" rx="1"/>
        <path fillRule="evenodd" d="M12 7c1.7 0 3.3.4 4.5 1 1-1.2 2.8-2.9 3.7-2.1 1.1.9 1.2 3.6.7 5.1a4.6 4.6 0 0 1 .9 4.6c2.8 3.3.4 6.5-1.9 5.3-1.2 1.5-2.9 2-4.2 1.4a14 14 0 0 1-7.4 0c-1.3.6-3 .1-4.2-1.4-2.3 1.2-4.7-2-1.9-5.3a4.6 4.6 0 0 1 .9-4.6c-.5-1.5-.4-4.2.7-5.1.9-.8 2.7.9 3.7 2.1A10.6 10.6 0 0 1 12 7Zm-4 6c-.7 1-1.4 1.4-2.3 1.8C4.3 19 7.1 21.3 12 21.3s7.7-2.3 6.3-6.5c-.9-.4-1.6-.8-2.3-1.8-1.8 2.5-6.2 2.5-8 0ZM5.4 8.9l-.7 1.6-1.5.7 1.5.7.7 1.6.7-1.6 1.6-.7-1.6-.7Z"/>
        <ellipse cx="8.9" cy="17.1" rx=".95" ry="1.3"/>
        <ellipse cx="15.1" cy="17.1" rx=".95" ry="1.3"/>
        <path d="M10.8 18.5q1.2 1.3 2.4 0" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round"/>
    </svg>;
}

async function localFile(channel: Channel, action: 'encode' | 'decode') {
    const owner = drafts;
    const live = () => owner === drafts && enabled && SelectedChannelStore.getChannelId() === channel.id;
    try {
        const file = await chooseFile(action === 'encode' ? 'image/png,image/jpeg' : 'image/png');
        if (!file || !live()) return;
        const salt = settings.store.salt;
        showToast({ text: action === 'encode' ? 'MoeGuard · 正在混淆图片…' : 'MoeGuard · 正在还原图片…' });
        if (action === 'encode') {
            const carrier = await encodeFile(file, salt);
            if (!live()) return;
            owner.registerCarrier(carrier, file, salt);
            await UploadHandler.promptToUpload([carrier], channel, DraftType.ChannelMessage);
            return;
        }
        const plain = await decodeReceived(file, salt, new AbortController().signal, true);
        if (!live()) return;
        const url = URL.createObjectURL(plain);
        try {
            const a = document.createElement('a');
            a.href = url;
            a.download = file.name.replace(/\.png$/i, '') + '-decoded.png';
            a.click();
        } finally { setTimeout(() => URL.revokeObjectURL(url), 10_000); }
    } catch (error) { if (live()) notify(error instanceof Error ? error.message : String(error)); }
}

let enabled = false;
const localMenu: NavContextMenuPatchCallback = (children, { channel }) => {
    if (!channel || channel.id !== SelectedChannelStore.getChannelId() || children.some(c => c?.props?.id === 'moeguard-local')) return;
    children.push(
        <Menu.MenuItem id="moeguard-local" key="moeguard-local" label="MoeGuard" iconLeft={Mascot}>
            <Menu.MenuItem id="moeguard-encode" label="选图混淆到草稿" action={() => localFile(channel, 'encode')}/>
            <Menu.MenuItem id="moeguard-decode" label="还原本地 PNG 并保存" action={() => localFile(channel, 'decode')}/>
        </Menu.MenuItem>
    );
};

const Tools: ChatBarButtonFactory = ({ channel, isMainChat, disabled, type }) => {
    const { autoEncode, salt } = settings.use(['autoEncode', 'salt']);
    const available = isMainChat && !disabled && type.attachments;
    const id = channel.id;
    React.useSyncExternalStore(drafts.subscribe, drafts.snapshot);
    React.useEffect(() => {
        if (!available) return;
        const sync = () => drafts.sync(id);
        UploadAttachmentStore?.addChangeListener(sync);
        sync();
        return () => UploadAttachmentStore?.removeChangeListener(sync);
    }, [id, available, autoEncode, salt]);
    if (!available) return null;
    const items = uploads(id).filter(isImageDraft);
    const busy = items.some(u => drafts.choice(u).phase === 'busy');
    const failed = items.some(u => drafts.choice(u).phase === 'failed');
    function toggleAll() {
        settings.store.autoEncode = !settings.store.autoEncode;
        drafts.sync(id, true);
        showToast({ text: settings.store.autoEncode ? 'MoeGuard：自动混淆发送、自动解码接收已开启' : 'MoeGuard：已关闭自动收发，仍可逐张操作' });
    }
    const tip = 'MoeGuard · 自动收发' + (autoEncode ? '已开启' : '已关闭') + '（发图混淆、收图解码）' + (failed ? ' · 附件处理失败' : busy ? ' · 正在处理' : '');
    return <ChatBarButton tooltip={tip} buttonProps={{'aria-pressed': !!autoEncode, 'aria-label': tip}} onClick={toggleAll}>
        <Mascot active={autoEncode} busy={busy} failed={failed}/>
    </ChatBarButton>;
};

type AttachedMessage = { id: string; channel_id: string; attachments: readonly {
    id: string; url: string; filename: string; spoiler?: boolean; flags?: number; size: number; width?: number; height?: number;
}[]; embeds?: readonly unknown[] };
function Received({ message }: { message: AttachedMessage }) {
    const marker = React.useRef<HTMLSpanElement>(null);
    const { salt, autoEncode } = settings.use(['salt', 'autoEncode']);
    const attachmentKey = JSON.stringify([message.attachments.map(a => [a.id, a.url, a.filename, a.spoiler, a.flags, a.size, a.width, a.height]), message.embeds || []]);
    React.useLayoutEffect(() => {
        if (marker.current) return bindMessage(marker.current, message, salt, autoEncode);
    }, [message.id, message.channel_id, attachmentKey, salt, autoEncode]);
    return <span hidden aria-hidden="true" ref={marker}/>;
}

export default definePlugin({
    name: 'MoeGuard',
    description: '头像控制自动收发。悬停图片可手动解码，本地文件操作在「＋ → MoeGuard」中。',
    authors: [{ name: 'MoeGuard', id: 0n }],
    settings,
    patches: [{
        find: "#{intl::ATTACHMENT_UTILITIES_SPOILER}",
        replacement: {
            match: /(?<=children:\[)(?=.{10,80}tooltip:.{0,100}#{intl::ATTACHMENT_UTILITIES_SPOILER})/,
            replace: "arguments[0].canEdit!==false?$self.renderLock(arguments[0]):null,"
        }
    }],
    renderLock({ upload }: {upload: CloudUpload}) {
        return <DraftButton key="moeguard-draft" upload={upload}/>;
    },
    contextMenus: { "channel-attach": localMenu },
    start() { drafts = initDrafts(); enabled = true; },
    stop() { enabled = false; drafts.stop(); clearDecodes(); },
    flux: {
        UPLOAD_ATTACHMENT_ADD_FILES({ channelId, draftType }) {
            if (draftType === DraftType.ChannelMessage && channelId)
                queueMicrotask(() => drafts.sync(channelId));
        }
    },
    onBeforeMessageSend(channelId, _message, options, props) {
        try {
            if (!props?.hasAttachments && !options?.uploads?.length && !uploads(channelId).length) return;
            drafts.sync(channelId);
            const reason = drafts.reason(channelId, options?.uploads);
            if (!reason) return;
            notify(reason);
        } catch {
            notify('无法确认附件状态，本次发送已取消');
        }
        return { cancel: true };
    },
    renderMessageAccessory: props => !props.isMessageSnapshot && (props.message?.attachments?.length || props.message?.embeds?.length) ? <Received message={props.message}/> : null,
    chatBarButton: { render: Tools, icon: Mascot }
});
