import { maxBytes, maxCarrierPixels } from './media.mjs';
import { decodeReceived, stopWorker } from './receive-worker.mjs';
import core from './engine.mjs';

// Only consider the original of an attachment the host gave this specific message.
export function attachmentSource(a, channel) {
    if (!a || !/^\d+$/.test(a.id) || !/^\d+$/.test(channel) || a.spoiler || a.flags || /^SPOILER_/i.test(a.filename || '') || !/\.png$/i.test(a.filename || '') || !(a.size > 0)) return null;
    try {
        const u = new URL(a.url);
        if (u.origin !== 'https://cdn.discordapp.com' || u.username || u.password || !u.pathname.startsWith(`/attachments/${channel}/${a.id}/`) || u.pathname.split('/').length !== 5) return null;
        return u;
    } catch { return null; }
}


const ordinary = new Set();
const marked = new Set();
export const isOrdinary = url => ordinary.has(url.pathname);
export const isMarked = url => marked.has(url.pathname);

function remember(set, path) {
    if (set.has(path)) return;
    if (set.size >= 1024) set.delete(set.values().next().value);
    set.add(path);
}

function classify(url, header) {
    if (!core.isPng(header)) throw Error('未读到 PNG 原文件');
    if (core.pngMarkerPayload(header)) {
        remember(marked, url.pathname);
        return true;
    }
    if (header.length < 128 && (header.length < 45 ||
        new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(header.length - 8) !== 0x49454e44))
        throw Error('PNG 文件头不完整');
    remember(ordinary, url.pathname);
    return false;
}

const policy = { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' };

// Manual mode checks only a hovered file's header. It never restores pixels on hover.
export async function probeHeader(url, signal) {
    const response = await fetch(url.href, { ...policy, signal, headers: { Range: 'bytes=0-127' } });
    if (!response.ok || !response.body) throw Error('无法检查图片');
    const reader = response.body.getReader();
    const head = new Uint8Array(128);
    let size = 0;
    try {
        while (size < head.length) {
            const { value, done } = await reader.read();
            if (done) break;
            const part = value.subarray(0, head.length - size);
            head.set(part, size);
            size += part.length;
        }
        signal.throwIfAborted();
        return classify(url, head.subarray(0, size));
    } finally { void reader.cancel().catch(() => {}); }
}

export function manualOnly({size, width, height}) {
    return size > maxBytes || width > 65535 || height > 65535 || width * height > maxCarrierPixels;
}

export function autoPriority(a, url) {
    if (manualOnly(a)) return 0;
    if (ordinary.has(url.pathname)) return 0;
    if (isMarked(url)) return 3;
    if (!a.width || !a.height) return 1;
    const w = a.width - core.V3_FRAME * 2, h = a.height - core.V3_FRAME * 2;
    if (w < 1 || h < 1 || ((w % 2 || h % 2) && Math.max(w, h) > 1)) return 0;
    const tile = core.v3TileSize(w, h);
    return (w % tile === 0 && h % tile === 0) ? 2 : 1;
}

const bodies = new Map();
let downloading = 0;
function takeBody(job) {
    if (downloading < 2) { downloading++; return Promise.resolve(); }
    const { signal } = job.controller;
    return new Promise((resolve, reject) => {
        const cancel = () => { bodies.delete(job); reject(signal.reason); };
        signal.addEventListener('abort', cancel, { once: true });
        bodies.set(job, () => {
            signal.removeEventListener('abort', cancel);
            resolve();
        });
    });
}
function releaseBody() {
    if (!bodies.size) { downloading--; return; }
    const next = [...bodies.keys()].find(job => job.urgent) || bodies.keys().next().value;
    const run = bodies.get(next);
    bodies.delete(next);
    run();
}

async function decodeAttachment(job, url, salt, signal, onMarker, automatic) {
    if (automatic && ordinary.has(url.pathname)) return null;
    const response = await fetch(url.href, { ...policy, signal });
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
        if (!job.manual && size > maxBytes) throw Error('大图，请点击手动解码');
        chunks.push(value);
    }
    try {
        while (!ended && size < head.length) await read();
        const header = head.subarray(0, Math.min(size, head.length));
        if (!classify(url, header)) return null;
        const marker = core.pngReadMarker(header, salt);
        if (marker?.saltOk === false) throw Error('盐值不匹配');
        const dimensions = new DataView(header.buffer, header.byteOffset, header.byteLength);
        if (!job.manual && manualOnly({width: dimensions.getUint32(16), height: dimensions.getUint32(20), size: Number(response.headers.get('Content-Length'))}))
            throw Error('大图，请点击手动解码');
        onMarker();
        await takeBody(job);
        try {
            signal.throwIfAborted();
            while (!ended) await read();
            return await decodeReceived(new Blob(chunks, { type: 'image/png' }), salt, signal, job.manual);
        } finally { releaseBody(); }
    } finally {
        if (!ended) void reader.cancel().catch(() => {});
    }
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
    if (!job.manual) job.timeout = setTimeout(() => job.controller.abort(), 60_000);
    let src;
    try {
        const blob = await decodeAttachment(job, url, salt, signal, () => {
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
        job.width = ready.naturalWidth;
        job.height = ready.naturalHeight;
        job.src = src;
        job.bytes = blob.size;
        rest(job);
        return src;
    } finally {
        clearTimeout(job.timeout);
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
        job = { key, listeners: new Set(), controller: new AbortController(), urgent: !automatic, manual: !automatic };
        jobs.set(key, job);
        job.promise = resolveJob(job, url, salt, automatic);
    }
    function requestManual() {
        job.manual = job.urgent = true;
        clearTimeout(job.timeout);
    }
    if (!automatic) requestManual();
    wake(job);
    job.listeners.add(onMarker);
    return {
        ready: job.src,
        confirmed: job.confirmed,
        promise: job.promise,
        promote() { job.urgent = true; },
        requestManual,
        // The viewer can outlive its chat row, including during channel switches.
        pinViewer() {
            const pin = () => {};
            job.listeners.add(pin);
            return {
                item: { url: job.src, width: job.width, height: job.height },
                release() { if (job.listeners.delete(pin)) rest(job); }
            };
        },
        release() { if (job.listeners.delete(onMarker)) rest(job); }
    };
}

export function clearDecodes() {
    for (const job of jobs.values()) evict(job);
    stopWorker();
    ordinary.clear();
    marked.clear();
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
    const css = { 'background-image': `url("${src}")`, 'background-size': 'contain', 'background-position': 'left center', 'background-repeat': 'no-repeat', 'object-position': '-100000px -100000px' };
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
