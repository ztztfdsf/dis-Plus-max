import { decodeFile, maxBytes } from './media.mjs';

// Only consider the original of an attachment the host gave this specific message.
export function attachmentSource(a, channel) {
    if (!a || !/^\d+$/.test(a.id) || !/^\d+$/.test(channel) || a.spoiler || a.flags || /^SPOILER_/i.test(a.filename || '') || !/\.png$/i.test(a.filename || '') || !(a.size > 0 && a.size <= maxBytes)) return null;
    try {
        const u = new URL(a.url);
        if (u.origin !== 'https://cdn.discordapp.com' || u.username || u.password || !u.pathname.startsWith(`/attachments/${channel}/${a.id}/`) || u.pathname.split('/').length !== 5) return null;
        return u;
    } catch { return null; }
}


export async function decodeAttachment(url, salt, signal) {
    const response = await fetch(url.href, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal });
    if (!response.ok) throw Error(`读取失败 HTTP ${response.status}`);
    const blob = await response.blob();
    signal.throwIfAborted();
    return decodeFile(blob, salt);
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
