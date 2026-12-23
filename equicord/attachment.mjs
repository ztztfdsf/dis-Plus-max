import { decodeFile, maxBytes } from './media.mjs';
import core from './engine.mjs';

// Only consider the original of an attachment the host gave this specific message.
export function attachmentSource(a, channel) {
    if (!a || !/^\d+$/.test(a.id) || !/^\d+$/.test(channel) || a.spoiler || a.flags || /^SPOILER_/i.test(a.filename || '') || !/\.png$/i.test(a.filename || '') || !(a.size > 0 && a.size <= maxBytes)) return null;
    try {
        const u = new URL(a.url);
        if (u.origin !== 'https://cdn.discordapp.com' || u.username || u.password || !u.pathname.startsWith(`/attachments/${channel}/${a.id}/`) || u.pathname.split('/').length !== 5) return null;
        return u;
    } catch { return null; }
}


const ordinary = new Set();

export function autoPriority(a, url) {
    if (ordinary.has(url.pathname)) return 0;
    if (!a.width || !a.height) return 1;
    const w = a.width - core.V3_FRAME * 2, h = a.height - core.V3_FRAME * 2;
    if (w < 1 || h < 1 || ((w % 2 || h % 2) && Math.max(w, h) > 1)) return 0;
    const tile = core.v3TileSize(w, h);
    return (w % tile === 0 && h % tile === 0) ? 2 : 1;
}

export async function decodeAttachment(url, salt, signal, onMarker, automatic = false) {
    if (automatic && ordinary.has(url.pathname)) return null;
    const response = await fetch(url.href, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal });
    if (!response.ok || !response.body) throw Error(`读取失败 HTTP ${response.status}`);
    const reader = response.body.getReader();
    const chunks = [];
    const head = new Uint8Array(128);
    let size = 0, ended = false;
    async function read() {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) { ended = true; return; }
        if (size < head.length) head.set(value.subarray(0, head.length - size), size);
        size += value.length;
        if (size > maxBytes) throw Error('附件超过 32 MiB');
        chunks.push(value);
    }
    try {
        while (!ended && size < head.length) await read();
        const header = head.subarray(0, Math.min(size, head.length));
        if (!core.pngMarkerPayload(header)) {
            if (size >= head.length && core.isPng(header)) {
                if (ordinary.size >= 1024) ordinary.delete(ordinary.values().next().value);
                ordinary.add(url.pathname);
            }
            return null;
        }
        const marker = core.pngReadMarker(header, salt);
        if (marker?.saltOk === false) throw Error('盐值不匹配');
        onMarker();
        while (!ended) await read();
    } finally {
        if (!ended) void reader.cancel().catch(() => {});
    }
    signal.throwIfAborted();
    return decodeFile(new Blob(chunks, { type: 'image/png' }), salt);
}

export function tileFor(row, url) {
    const matches = new Set();
    const matchesURL = value => {
        try {
            const u = new URL(value);
            return ['https://cdn.discordapp.com', 'https://media.discordapp.net'].includes(u.origin) && u.pathname === url.pathname;
        } catch { return false; }
    };
    for (const img of row.querySelectorAll('img')) {
        if (matchesURL(img.src) || matchesURL(img.currentSrc)) matches.add(img);
    }
    if (!matches.size) for (const link of row.querySelectorAll('a[href]')) {
        if (!matchesURL(link.href)) continue;
        for (let el = link; el && el !== row; el = el.parentElement) {
            if (el.querySelectorAll('a[href]').length > 1) break;
            const imgs = el.querySelectorAll('img');
            if (imgs.length === 1) matches.add(imgs[0]);
            if (imgs.length) break;
        }
    }
    const visible = [...matches].filter(img => !img.closest('[class*="spoiler" i],[class*="obscur" i],[data-spoiler],[aria-hidden="true"]'));
    return visible.length === 1 ? visible[0] : null;
}

// Paint on the existing replaced element: its source, intrinsic size, focus target, rounded
// clipping, and layout remain under Discord's control. Only our CSS properties are restored.
export function paint(img, src) {
    const css = { 'background-image': `url("${src}")`, 'background-size': 'contain', 'background-position': 'center', 'background-repeat': 'no-repeat', 'object-position': '-100000px -100000px' };
    const restore = [];
    for (const [k, v] of Object.entries(css)) {
        const old = img.style.getPropertyValue(k), priority = img.style.getPropertyPriority(k);
        img.style.setProperty(k, v, 'important'); const owned = img.style.getPropertyValue(k);
        restore.push(() => { if (img.style.getPropertyValue(k) === owned && img.style.getPropertyPriority(k) === 'important') { if (old) img.style.setProperty(k, old, priority); else img.style.removeProperty(k); } });
    }
    return () => restore.forEach(fn => fn());
}
