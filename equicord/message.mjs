import { attachmentSource, bindAttachment, downloadExact } from './attachment.mjs';

// One badge for one native message row; the rendered image and its link change in
// the same DOM turn. The marker belongs to a mounted MessageAccessoriesAPI component.
export function bindMessage(marker, message, salt) {
    const row = marker.closest('[id^="chat-messages-"],[data-list-item-id^="chat-messages___"]');
    if (!row) return () => {};
    const entries = message.attachments.filter(a => attachmentSource(a, String(message.channel_id)));
    if (!entries.length) return () => {};
    const label = document.createElement('span');
    label.dataset.moeDecoded = 'true'; label.style.cssText = 'position:absolute;z-index:1;display:flex;flex-direction:column;align-items:center;transform:translateX(-50%);font:600 11px/1.2 var(--font-primary,sans-serif);color:var(--text-positive,currentColor)';
    const oldPos = row.style.position; let positioned = false;
    function place() {
        if (!label.isConnected) return;
        const avatar = row.querySelector('img[class*="avatar" i]:not([class*="reply" i]):not([class*="decoration" i])');
        const r = row.getBoundingClientRect(), v = avatar?.getBoundingClientRect();
        label.style.left = `${v?.width ? v.left + v.width / 2 - r.left : Math.min(36, r.width / 8)}px`;
        label.style.top = `${v?.height ? v.bottom - r.top + 2 : 2}px`;
    }
    const previews = new Map();   // a.id → 本地粗解 objectURL (解码中)
    const finals = new Map();     // a.id → 云端细解 objectURL (视觉无损, 已解码)
    const failed = new Set();     // a.id → 两档都失败 (解码失败)
    function render() {
        if (!previews.size && !finals.size && !failed.size) { label.remove(); return; }
        if (!label.isConnected) {
            if (getComputedStyle(row).position === 'static') { row.style.position = 'relative'; positioned = true; }
            row.append(label);
        }
        label.replaceChildren(document.createTextNode(finals.size ? '已解码' : (failed.size && !previews.size ? '解码失败' : '解码中')));
        for (const a of entries) if (finals.has(a.id)) {
            const link = document.createElement('a');
            link.href = '#';
            link.download = a.filename.replace(/\.png$/i, '') + '-decoded.png';
            link.textContent = finals.size === 1 ? '下载' : `下载 ${entries.indexOf(a) + 1}`;
            link.setAttribute('aria-label', `下载已解码的 ${a.filename}`);
            link.onclick = async e => {
                e.preventDefault(); e.stopPropagation();
                if (link.dataset.busy) return;
                link.dataset.busy = '1';
                try {
                    // 逐像素精确原图只在点下载时才拉 (云端细解只是视觉无损预览)
                    const plain = await downloadExact(message, a, salt);
                    const url = URL.createObjectURL(plain);
                    try {
                        const tmp = document.createElement('a');
                        tmp.href = url; tmp.download = a.filename.replace(/\.png$/i, '') + '-decoded.png';
                        tmp.click();
                    } finally { setTimeout(() => URL.revokeObjectURL(url), 10_000); }
                } catch (err) { console.warn('MoeGuard：下载精确原图失败', err); }
                finally { delete link.dataset.busy; }
            };
            label.append(link);
        }
        place();
    }
    const resize = new ResizeObserver(place); resize.observe(row);
    const offs = entries.map(a => bindAttachment(marker, message, a, salt, (object, kind) => {
        if (!object) {
            if (kind === 'failed') failed.add(a.id); else failed.delete(a.id);
            previews.delete(a.id); finals.delete(a.id);
        } else if (kind === 'preview') {
            previews.set(a.id, object); failed.delete(a.id);
        } else {   // fine = 云端预览细解 / 本地即原尺寸 (视觉无损, 已解码)
            finals.set(a.id, object); previews.delete(a.id); failed.delete(a.id);
        }
        render();
    }));
    return () => { for (const off of offs) off(); resize.disconnect(); label.remove(); if (positioned && row.style.position === 'relative') row.style.position = oldPos; };
}
