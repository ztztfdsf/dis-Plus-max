import { attachmentSource, autoPriority, acquireDecode, hasDecode, tileFor, paint } from './attachment.mjs';
export { clearDecodes } from './attachment.mjs';

const waiting = new Map();
let running = 0;
function pump() {
    while (running < 3 && waiting.size) {
        const [run] = [...waiting].sort((a, b) => b[1] - a[1])[0];
        waiting.delete(run);
        ++running;
        run().finally(() => { --running; pump(); });
    }
}

const icons = {
    idle: 'M7 10V7a5 5 0 0 1 10 0 M5 10h14v11H5z M12 14v3',
    busy: 'M21 12a9 9 0 1 1-9-9',
    done: 'M4 12l5 5L20 6',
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
    svg.style.cssText = 'width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linejoin:round;stroke-linecap:round';
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', icons[kind]);
    svg.append(path);
    return svg;
}

function mount(row, img, entry, salt, live, auto) {
    const { a, url } = entry;
    const panel = document.createElement('span');
    panel.style.cssText = 'position:absolute;z-index:3;display:flex;gap:4px;align-items:flex-start;pointer-events:none;opacity:0;transition:opacity 100ms ease';
    const button = control('button');
    button.type = 'button';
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
        if (inside !== hover) { hover = inside; visibility(); }
    }
    function leave() { hover = false; visibility(); }
    row.addEventListener('pointermove', track, true);
    row.addEventListener('pointerleave', leave);
    panel.addEventListener('focusin', visibility);
    panel.addEventListener('focusout', () => queueMicrotask(visibility));
    function status(kind, label, tip) {
        spin?.cancel();
        button.dataset.state = kind;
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
    function place() {
        const box = img.getBoundingClientRect(), parent = row.getBoundingClientRect();
        panel.style.display = box.width && box.height ? 'flex' : 'none';
        panel.style.left = (box.left - parent.left + row.scrollLeft - row.clientLeft + 6) + 'px';
        panel.style.top = (box.top - parent.top + row.scrollTop - row.clientTop + 6) + 'px';
        panel.style.maxWidth = Math.max(30, box.width - 12) + 'px';
    }
    function reset() {
        clearTimeout(timer);
        undo?.();
        undo = null;
        save.remove();
        lease?.release();
        lease = null;
        object = null;
        requested = confirmed = false;
        status('idle', '', '点击解码此图');
    }
    reset();
    place();
    const resize = new ResizeObserver(place);
    resize.observe(img);
    resize.observe(row);
    async function run(automatic = true) {
        if (lease || object || !live()) return;
        watcher?.disconnect();
        waiting.delete(run);
        clearTimeout(timer);
        requested = !automatic;
        const current = lease = acquireDecode(url, salt, () => {
            confirmed = true;
            status('busy', '解码中…', '正在还原 PNG');
        }, automatic);
        confirmed = !!current.confirmed;
        if (!current.ready) status('busy', automatic && !confirmed ? '识别中…' : '解码中…', '正在读取图片');
        try {
            const src = current.ready || await current.promise;
            if (lease !== current || !live()) return;
            if (!src) {
                if (!requested) return reset();
                status('error', '非混淆图', '没有 MoeGuard 标记');
                timer = setTimeout(reset, 2200);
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
        if (lease) { requested = true; visibility(); return; }
        entry.manual = true;
        void run(false);
    };
    const priority = auto && entry.manual !== false && autoPriority(a, url);
    const resume = entry.manual || (priority && hasDecode(url, salt));
    if (priority && !resume) {
        watcher = new IntersectionObserver(([item]) => {
            if (item.isIntersecting) {
                waiting.set(run, priority);
                queueMicrotask(pump);
            } else waiting.delete(run);
        });
        watcher.observe(img);
    }
    return {
        get img() { return img; },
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

export function bindMessage(marker, message, salt, auto = false) {
    const row = marker.closest('[id^="chat-messages-"],[data-list-item-id^="chat-messages___"]');
    if (!row) return () => {};
    const entries = message.attachments.map(a => ({ a, url: attachmentSource(a, String(message.channel_id)) })).filter(e => e.url);
    if (!entries.length) return () => {};
    const sameRow = () => marker.isConnected && row.contains(marker) && [row.id, row.dataset.listItemId || ''].some(x => x.endsWith('-' + message.id) || x === 'chat-messages___' + message.id);
    const oldPos = row.style.position;
    const positioned = getComputedStyle(row).position === 'static';
    if (positioned) row.style.position = 'relative';
    function sync() {
        for (const entry of entries) {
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
    const observer = new MutationObserver(sync);
    observer.observe(row, { childList: true, subtree: true, attributes: true, attributeFilter: ['src','srcset','href','id','class','aria-hidden','data-spoiler','data-list-item-id'] });
    sync();
    return () => {
        observer.disconnect();
        for (const entry of entries) {
            entry.view?.dispose();
            entry.view = null;
        }
        if (positioned && row.style.position === 'relative') row.style.position = oldPos;
    };
}
