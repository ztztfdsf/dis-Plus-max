import { mascotPaths } from './mascot.mjs';
import { attachmentSource, messageAttachments, sameTarget, autoPriority, acquireDecode, hasDecode, isOrdinary, isMarked, manualOnly, probeHeader, tileFor, paint } from './attachment.mjs';
import { clearDecodes as clearCache } from './attachment.mjs';
import { openGallery, closeGallery } from './viewer.mjs';

export function clearDecodes() {
    closeGallery();
    clearCache();
}

const waiting = new Map();
let checking = 0, active = 0;
const layout = new Set();
let frame = 0;
function queuePlacement(measure) {
    layout.add(measure);
    if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        const writes = Array.from(layout, read => read());
        layout.clear();
        for (const write of writes) write();
    });
}
function pump() {
    // Release the header slot as soon as a marker is found. Limit parked streams too.
    while (checking < 4 && active < 8 && waiting.size) {
        const [run] = [...waiting].sort((a, b) => b[1] - a[1])[0];
        waiting.delete(run);
        ++checking;
        ++active;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            --checking;
            queueMicrotask(pump);
        };
        run(true, release).finally(() => { --active; release(); pump(); });
    }
}

const icons = {
    busy: 'M21 12a9 9 0 1 1-9-9',
    error: 'M12 6v7 M12 17v.3 M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
    save: 'M12 3v12m-5-5 5 5 5-5 M4 16v5h16v-5'
};

function control(tag) {
    const el = document.createElement(tag);
    el.style.cssText = 'display:inline-flex;align-items:center;gap:5px;min-width:28px;min-height:28px;box-sizing:border-box;padding:5px 6px;background:rgba(22,24,31,.9);border:1px solid #ffffff30;border-radius:8px;color:white;font:600 12px/16px var(--font-primary,sans-serif);cursor:pointer;box-shadow:0 1px 4px #0004;text-decoration:none;white-space:nowrap;overflow:hidden';
    el.onmousedown = e => e.stopPropagation();
    el.ondblclick = e => e.stopPropagation();
    return el;
}

function icon(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (kind === 'idle' || kind === 'done') {
        svg.setAttribute('data-moe-mascot', '');
        svg.style.cssText = 'width:20px;height:20px;flex:none;fill:currentColor;fill-rule:evenodd;stroke:none';
        for (const d of mascotPaths) {
            const path = document.createElementNS(svg.namespaceURI, 'path');
            path.setAttribute('d', d);
            svg.append(path);
        }
        return svg;
    }
    svg.style.cssText = 'width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linejoin:round;stroke-linecap:round';
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', icons[kind]);
    svg.append(path);
    return svg;
}

function mount(row, img, entry, salt, live, auto) {
    const { a, url } = entry;
    const panel = document.createElement('span');
    panel.dataset.moePanel = '';
    // Avoid extending the scroll area at the inline insertion point before the first frame.
    panel.style.cssText = 'position:absolute;top:0;left:0;z-index:3;display:flex;gap:4px;align-items:flex-start;pointer-events:none;opacity:0;transition:opacity 100ms ease';
    const button = control('button');
    button.type = 'button';
    button.style.padding = '3px 5px';
    button.dataset.moeDecode = a.id;
    button.setAttribute('aria-live', 'polite');
    const save = control('a');
    save.download = a.filename.replace(/\.png$/i, '') + '-decoded.png';
    save.title = '保存已解码的 PNG';
    save.setAttribute('aria-label', save.title);
    save.append(icon('save'));
    save.onclick = e => e.stopPropagation();
    panel.append(button);
    row.append(panel);
    let lease, object, undo, timer, spin, watcher, hover = false, requested = false, confirmed = false;
    let probeTimer, probe, visibleTimer, disposed = false;
    function cancelProbe() {
        clearTimeout(probeTimer);
        probe?.abort();
        probe = null;
    }
    function hideOrdinary() {
        if (disposed || !isOrdinary(url)) return;
        entry.view?.dispose();
        entry.view = null;
    }
    function prioritise() {
        if (disposed || object) return;
        if (lease) { lease.promote(); return; }
        if (isOrdinary(url)) return hideOrdinary();
        if (priority && entry.manual !== false && button.dataset.state === 'idle') {
            clearTimeout(visibleTimer);
            waiting.set(run, 10);
            queueMicrotask(pump);
        } else if (!isMarked(url) && !hasDecode(url, salt) && button.dataset.state === 'idle') {
            cancelProbe();
            probeTimer = setTimeout(async () => {
                if (!hover || disposed || lease || object || !live()) return;
                const current = probe = new AbortController();
                const timeout = setTimeout(() => current.abort(), 8000);
                try {
                    if (!await probeHeader(url, current.signal) && probe === current) hideOrdinary();
                } catch { /* Keep the manual action available on network errors. */ }
                finally { clearTimeout(timeout); if (probe === current) probe = null; }
            }, 150);
        }
    }
    function visibility() {
        const state = button.dataset.state;
        const keyboard = !!panel.querySelector(':focus-visible');
        const show = hover || keyboard || (state === 'busy' && (confirmed || requested)) || (state === 'error' && requested);
        panel.style.opacity = show ? '1' : '0';
        panel.style.pointerEvents = show ? 'auto' : 'none';
    }
    function track(e) {
        const box = img.getBoundingClientRect();
        const inside = panel.contains(e.target) || (e.clientX >= box.left && e.clientX < box.right && e.clientY >= box.top && e.clientY < box.bottom);
        if (inside !== hover) {
            hover = inside;
            visibility();
            if (hover) prioritise();
            else cancelProbe();
        }
    }
    function leave() { hover = false; cancelProbe(); visibility(); }
    row.addEventListener('pointermove', track, true);
    row.addEventListener('pointerleave', leave);
    panel.addEventListener('focusin', visibility);
    panel.addEventListener('focusout', () => queueMicrotask(visibility));
    function status(kind, label, tip) {
        spin?.cancel();
        button.dataset.state = kind;
        button.setAttribute('aria-pressed', String(kind === 'done'));
        button.title = tip;
        button.setAttribute('aria-label', 'MoeGuard · ' + tip + ' · ' + a.filename);
        button.setAttribute('aria-busy', String(kind === 'busy'));
        button.style.color = ({ done: '#85efb7', error: '#ffb6af', busy: '#c5cdff' })[kind] || 'white';
        button.style.cursor = kind === 'busy' ? 'progress' : 'pointer';
        const glyph = icon(kind);
        const text = document.createElement('span');
        text.style.cssText = 'overflow:hidden;text-overflow:ellipsis';
        text.textContent = label;
        button.replaceChildren(glyph);
        if (label) button.append(text);
        if (kind === 'busy') spin = glyph.animate([{transform: 'rotate(0deg)'}, {transform: 'rotate(360deg)'}], { duration: 850, iterations: Infinity });
        visibility();
    }
    function measure() {
        const box = img.getBoundingClientRect(), parent = row.getBoundingClientRect();
        const left = box.left - parent.left + row.scrollLeft - row.clientLeft + 6;
        const top = box.top - parent.top + row.scrollTop - row.clientTop + 6;
        return () => {
            panel.style.display = box.width && box.height ? 'flex' : 'none';
            panel.style.left = left + 'px';
            panel.style.top = top + 'px';
            panel.style.maxWidth = Math.max(30, box.width - 12) + 'px';
        };
    }
    function place() { if (!disposed) queuePlacement(measure); }
    function reset() {
        clearTimeout(timer);
        undo?.();
        undo = null;
        save.remove();
        lease?.release();
        lease = null;
        object = null;
        requested = confirmed = false;
        status('idle', '', manualOnly(a) ? '大图，仅手动解码' : '点击解码此图');
    }
    reset();
    place();
    const resize = new ResizeObserver(place);
    resize.observe(img);
    resize.observe(row);
    async function run(automatic = true, release = () => {}) {
        if (disposed || lease || object || !live()) return;
        if (isOrdinary(url)) return hideOrdinary();
        cancelProbe();
        clearTimeout(visibleTimer);
        watcher?.disconnect();
        waiting.delete(run);
        clearTimeout(timer);
        requested = !automatic;
        const current = lease = acquireDecode(url, salt, () => {
            release();
            confirmed = true;
            status('busy', '解码中…', '正在还原 PNG');
        }, automatic);
        if (hover || requested) current.promote();
        confirmed = !!current.confirmed;
        if (confirmed || current.ready) release();
        if (!current.ready && (confirmed || requested)) status('busy', '解码中…', '正在读取图片');
        try {
            const src = current.ready || await current.promise;
            if (lease !== current || !live()) return;
            if (!src) {
                if (!requested) return hideOrdinary();
                status('error', '非混淆图', '没有 MoeGuard 标记');
                timer = setTimeout(hideOrdinary, 1400);
                return;
            }
            object = src;
            undo = paint(img, object, !current.ready);
            save.href = object;
            panel.append(save);
            status('done', '已解码', '点击切回混淆图');
        } catch (err) {
            if (lease !== current || !live()) return;
            const reason = err.name === 'AbortError' ? '读取超时' : err instanceof TypeError ? '网络错误' : err.message || '解码失败';
            status('error', reason, reason + '，点击重试');
            timer = setTimeout(reset, 5500);
        } finally {
            if (!object && lease === current) {
                current.release();
                lease = null;
            }
        }
    }
    button.onclick = event => {
        event.stopPropagation();
        event.preventDefault();
        if (object) { entry.manual = false; return reset(); }
        if (lease) {
            requested = true;
            entry.manual = true;
            lease.requestManual();
            if (button.dataset.state !== 'busy') status('busy', '解码中…', '正在读取图片');
            visibility();
            return;
        }
        entry.manual = true;
        void run(false);
    };
    const priority = auto && entry.manual !== false && autoPriority(a, url);
    const resume = entry.manual || (priority && hasDecode(url, salt));
    if (priority && !resume) {
        watcher = new IntersectionObserver(([item]) => {
            if (disposed || lease || object || item.target !== img) return;
            clearTimeout(visibleTimer);
            if (item.isIntersecting) {
                visibleTimer = setTimeout(() => {
                    if (disposed || lease || object || entry.manual === false) return;
                    waiting.set(run, hover ? 10 : priority);
                    queueMicrotask(pump);
                }, hover ? 0 : 65);
            } else waiting.delete(run);
        });
        watcher.observe(img);
    }
    return {
        get img() { return img; },
        get decoded() { return !!object && !disposed; },
        pinViewer() { return lease.pinViewer(); },
        panel,
        resume() { if (resume) void run(!entry.manual); },
        retarget(next) {
            if (next === img) return place();
            resize.unobserve(img);
            watcher?.unobserve(img);
            undo?.();
            img = next;
            undo = object ? paint(img, object) : null;
            resize.observe(img);
            if (watcher && !lease && !object && entry.manual !== false) watcher.observe(img);
            place();
        },
        dispose() {
            disposed = true;
            layout.delete(measure);
            clearTimeout(visibleTimer);
            cancelProbe();
            watcher?.disconnect();
            waiting.delete(run);
            row.removeEventListener('pointermove', track, true);
            row.removeEventListener('pointerleave', leave);
            resize.disconnect();
            clearTimeout(timer);
            spin?.cancel();
            undo?.();
            lease?.release();
            lease = null;
            panel.remove();
        }
    };
}

function clickedImage(event, entry) {
    const img = entry.view.img, target = event.target;
    if (target === img) return true;
    const link = target.closest('a[href]');
    if (link) return sameTarget(link.href, entry.url);
    // Discord sometimes places a clickable surface over a non-interactive image.
    const box = img.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX >= box.right || event.clientY < box.top || event.clientY >= box.bottom) return false;
    return target === img.parentElement || target.parentElement === img.parentElement ||
        !!target.closest('[class*="imageWrapper" i],[class*="imageContainer" i]')?.contains(img);
}

export function bindMessage(marker, message, salt, auto = false) {
    const row = marker.closest('[id^="chat-messages-"],[data-list-item-id^="chat-messages___"]');
    if (!row) return () => {};
    const entries = messageAttachments(message).map(a => ({ a, url: attachmentSource(a, String(message.channel_id)) })).filter(e => e.url && !isOrdinary(e.url));
    if (!entries.length) return () => {};
    const sameRow = () => marker.isConnected && row.contains(marker) && [row.id, row.dataset.listItemId || ''].some(x => x.endsWith('-' + message.id) || x === 'chat-messages___' + message.id);
    const oldPos = row.style.position;
    const positioned = getComputedStyle(row).position === 'static';
    if (positioned) row.style.position = 'relative';
    let disposed = false;
    function zoom(event) {
        if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        if (!(event.target instanceof Element) || event.target.closest('[data-moe-panel],button,a[download],[role="menuitem"]')) return;
        if (!sameRow()) return;
        const decoded = entries.filter(e => e.view?.decoded);
        const selected = decoded.find(e => clickedImage(event, e));
        if (!selected) return;
        const gallery = decoded.filter(e => tileFor(row, e.url) === e.view.img);
        const startingIndex = gallery.indexOf(selected);
        if (startingIndex < 0) return;
        const pins = gallery.map(e => e.view.pinViewer());
        const release = () => pins.forEach(pin => pin.release());
        try {
            openGallery(pins.map((pin, i) => ({
                ...pin.item, name: gallery[i].a.filename, attachment: gallery[i].url.href
            })), startingIndex, release);
        } catch (error) {
            release();
            console.warn('MoeGuard：无法打开图片查看器', error);
            return;
        }
        event.preventDefault();
        event.stopPropagation();
    }
    row.addEventListener('click', zoom, true);
    function sync() {
        for (const entry of entries) {
            if (!entry.view && isOrdinary(entry.url)) continue;
            const img = sameRow() && tileFor(row, entry.url);
            if (img && entry.view?.panel.isConnected) {
                entry.view.retarget(img);
                continue;
            }
            entry.view?.dispose();
            entry.view = null;
            if (img) {
                const view = mount(row, img, entry, salt, () => entry.view === view && sameRow() && tileFor(row, entry.url) === view.img, auto);
                entry.view = view;
                view.resume();
            }
        }
    }
    const observer = new MutationObserver(changes => {
        const external = changes.some(change => {
            if (change.target.closest?.('[data-moe-panel]')) return false;
            if (change.type === 'attributes') return true;
            if (change.removedNodes.length) return true;
            return [...change.addedNodes].some(node => !node.hasAttribute?.('data-moe-panel'));
        });
        if (external) sync();
    });
    observer.observe(row, { childList: true, subtree: true, attributes: true, attributeFilter: ['src','srcset','href','id','class','aria-hidden','data-spoiler','data-list-item-id'] });
    sync();
    return () => {
        disposed = true;
        row.removeEventListener('click', zoom, true);
        observer.disconnect();
        for (const entry of entries) {
            entry.view?.dispose();
            entry.view = null;
        }
        if (positioned && row.style.position === 'relative') row.style.position = oldPos;
    };
}
