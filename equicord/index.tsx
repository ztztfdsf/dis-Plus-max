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
import { mascotPaths } from './mascot.mjs';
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
        <Mascot feedback width={20} height={20} active={c.encoded} busy={c.phase === 'busy'} failed={c.phase === 'failed'}/>
    </ActionBarIcon>;
}, { noop: true });

function Mascot({ width = 24, height = 24, className, feedback = false, active = false, busy = false, failed = false }: IconProps & { feedback?: boolean; active?: boolean; busy?: boolean; failed?: boolean; }) {
    const color = failed ? '#f57775' : busy ? '#efbe59' : active ? 'var(--text-positive,#47c98d)' : 'currentColor';
    if (feedback && (busy || failed)) return <svg viewBox="0 0 24 24" width={width} height={height} className={className} fill="none" stroke={color} strokeLinecap="round" strokeWidth="1.9" aria-hidden="true">
        {failed ? <path d="M12 7v6m0 4v.1M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0"/>
            : <path d="M21 12a9 9 0 1 1-9-9"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur=".85s" repeatCount="indefinite"/></path>}
    </svg>;
    return <svg data-moe-mascot="" className={className} width={width} height={height} style={{color}} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
        {mascotPaths.map((d, i) => <path key={i} d={d}/>)}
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
