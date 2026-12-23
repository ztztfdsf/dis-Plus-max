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

async function decodeAttachment(url, salt, signal, onMarker, automatic) {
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

// Discord can replace the thumbnail, the entire row, or the URL's signed query.
// Share the work by immutable attachment path and salt, not by DOM node.
const jobs = new Map();
const idle = new Set();
let idleBytes = 0;
const jobKey = (url, salt) => JSON.stringify([url.pathname, salt]);

function wake(job) {
    clearTimeout(job.expiry);
    if (idle.delete(job)) idleBytes -= job.bytes;
}

function evict(job) {
    wake(job);
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    job.controller.abort();
    if (job.src) URL.revokeObjectURL(job.src);
}

function rest(job) {
    if (job.listeners.size || jobs.get(job.key) !== job) return;
    wake(job);
    if (!job.src) {
        // Allow a brief gap while React remounts the replacement row.
        job.expiry = setTimeout(() => evict(job), 1500);
        return;
    }
    idle.add(job);
    idleBytes += job.bytes;
    job.expiry = setTimeout(() => evict(job), 60 * 60_000);
    while (idle.size > 128 || idleBytes > 256 * 1024 * 1024) evict(idle.values().next().value);
}

async function resolveJob(job, url, salt, automatic) {
    const { signal } = job.controller;
    const timeout = setTimeout(() => job.controller.abort(), 60_000);
    let src;
    try {
        const blob = await decodeAttachment(url, salt, signal, () => {
            job.confirmed = true;
            for (const listener of job.listeners) listener();
        }, automatic);
        signal.throwIfAborted();
        if (!blob) return null;
        src = URL.createObjectURL(blob);
        const ready = new Image();
        ready.src = src;
        await ready.decode();
        signal.throwIfAborted();
        job.src = src;
        job.bytes = blob.size;
        rest(job);
        return src;
    } finally {
        clearTimeout(timeout);
        if (!job.src) {
            if (src) URL.revokeObjectURL(src);
            evict(job);
        }
    }
}

export function hasDecode(url, salt) {
    return jobs.has(jobKey(url, salt));
}

export function acquireDecode(url, salt, onMarker, automatic) {
    const key = jobKey(url, salt);
    let job = jobs.get(key);
    if (!job) {
        job = { key, listeners: new Set(), controller: new AbortController() };
        jobs.set(key, job);
        job.promise = resolveJob(job, url, salt, automatic);
    }
    wake(job);
    job.listeners.add(onMarker);
    return {
        ready: job.src,
        confirmed: job.confirmed,
        promise: job.promise,
        release() { if (job.listeners.delete(onMarker)) rest(job); }
    };
}

export function clearDecodes() {
    for (const job of jobs.values()) evict(job);
    ordinary.clear();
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
export function paint(img, src, fade = false) {
    const css = { 'background-image': `url("${src}")`, 'background-size': 'contain', 'background-position': 'center', 'background-repeat': 'no-repeat', 'object-position': '-100000px -100000px' };
    const restore = [];
    for (const [k, v] of Object.entries(css)) {
        const old = img.style.getPropertyValue(k), priority = img.style.getPropertyPriority(k);
        img.style.setProperty(k, v, 'important'); const owned = img.style.getPropertyValue(k);
        restore.push(() => { if (img.style.getPropertyValue(k) === owned && img.style.getPropertyPriority(k) === 'important') { if (old) img.style.setProperty(k, old, priority); else img.style.removeProperty(k); } });
    }
    const animation = fade && !matchMedia('(prefers-reduced-motion: reduce)').matches
        ? img.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' })
        : null;
    return () => { animation?.cancel(); restore.forEach(fn => fn()); };
}
