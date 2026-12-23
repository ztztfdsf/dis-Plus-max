// Keep blob URLs local. The host media viewer may treat them as CDN attachments.
let closeCurrent;
export function closeGallery() { closeCurrent?.(); }

export function openGallery(items, index, release) {
    closeGallery();
    const modal = document.createElement('dialog');
    modal.setAttribute('aria-label', 'MoeGuard 图片预览');
    modal.dataset.moeViewer = '';
    modal.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;padding:0;border:0;overflow:hidden;background:rgba(0,0,0,.80);color:white;user-select:none;overscroll-behavior:contain';
    const image = new Image();
    image.draggable = false;
    image.style.cssText = 'position:absolute;inset:0;margin:auto;max-width:none;max-height:none;touch-action:none;cursor:zoom-in';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    status.style.cssText = 'position:absolute;top:50%;width:100%;text-align:center;pointer-events:none';
    const bar = document.createElement('div');
    bar.style.cssText = 'position:absolute;top:12px;right:12px;display:flex;align-items:center;gap:6px;padding:4px 8px;background:#171820e8;border-radius:10px;font:14px/1.4 var(--font-primary,sans-serif)';
    modal.append(image, status, bar);
    const counter = document.createElement('span');
    const save = document.createElement('a');
    save.textContent = '下载';
    save.style.cssText = 'color:white;padding:6px;text-decoration:none';
    function button(label, icon, action) {
        const el = document.createElement('button');
        el.type = 'button';
        el.title = label;
        el.setAttribute('aria-label', label);
        el.style.cssText = 'color:white;cursor:pointer;background:transparent;border:none;font:22px/32px sans-serif;width:32px;padding:0';
        el.textContent = icon;
        el.onclick = action;
        bar.append(el);
    }

    let zoom = 1, x = 0, y = 0, drag, closed = false;
    function render() {
        const { width, height } = items[index];
        const fit = Math.min(1, innerWidth * .96 / width, Math.max(1, innerHeight - 120) / height);
        const w = width * fit, h = height * fit;
        const clamp = (v, range) => Math.sign(v) * Math.min(Math.abs(v), Math.max(0, range));
        x = clamp(x, (w * zoom - innerWidth) / 2);
        y = clamp(y, (h * zoom - innerHeight) / 2);
        image.style.width = w + 'px';
        image.style.height = h + 'px';
        image.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + zoom + ')';
        image.style.cursor = zoom > 1 ? 'grab' : 'zoom-in';
    }
    function change(step) {
        index = (index + step + items.length) % items.length;
        const { name, url } = items[index];
        zoom = 1;
        x = y = 0;
        drag = null;
        status.textContent = '加载中…';
        image.alt = name;
        image.src = save.href = url;
        save.download = name.replace(/\.png$/i, '') + '-decoded.png';
        counter.textContent = (index + 1) + ' / ' + items.length;
        render();
    }
    function close() {
        if (closed) return;
        closed = true;
        closeCurrent = null;
        window.removeEventListener('resize', render);
        if (modal.open) modal.close();
        modal.remove();
        release();
    }
    if (items.length > 1) {
        button('上一张', '‹', () => change(-1));
        bar.append(counter);
        button('下一张', '›', () => change(1));
    }
    bar.append(save);
    button('关闭', '×', close);
    image.onload = () => { status.textContent = ''; };
    image.onerror = () => { status.textContent = '图片加载失败，请关闭后重试'; };
    image.onpointerdown = e => {
        if (e.button !== 0) return;
        image.setPointerCapture(e.pointerId);
        drag = { id: e.pointerId, x, y, startX: e.clientX, startY: e.clientY, moved: false };
    };
    image.onpointermove = e => {
        if (drag?.id !== e.pointerId || zoom === 1) return;
        const dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
        if (Math.hypot(dx, dy) > 3) drag.moved = true;
        x = drag.x + dx;
        y = drag.y + dy;
        render();
    };
    image.onpointercancel = () => { drag = null; };
    image.onpointerup = e => {
        if (drag?.id !== e.pointerId) return;
        if (!drag.moved) zoom = zoom > 1 ? 1 : 2;
        drag = null;
        render();
    };
    modal.onwheel = e => {
        e.preventDefault();
        e.stopPropagation();
        zoom = Math.max(1, Math.min(12, zoom * Math.exp(-e.deltaY * .002)));
        render();
    };
    modal.onkeydown = e => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        if (items.length > 1 && e.key === 'ArrowLeft') change(-1);
        if (items.length > 1 && e.key === 'ArrowRight') change(1);
    };
    modal.onclick = e => { if (e.target === modal) close(); };
    modal.onclose = close;
    document.body.append(modal);
    try {
        change(0);
        modal.showModal();
        window.addEventListener('resize', render);
        closeCurrent = close;
    } catch (error) {
        close();
        throw error;
    }
}
