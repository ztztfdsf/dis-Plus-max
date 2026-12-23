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

    // A modal dialog is in the browser's top layer, above Discord's menu portal.
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '图片操作');
    menu.style.cssText = 'position:absolute;z-index:2;min-width:186px;padding:6px;background:var(--background-surface-higher,#202127);border:1px solid #8884;border-radius:10px;box-shadow:0 6px 24px #0006;color:var(--text-default,#eee);font:500 14px/20px var(--font-primary,sans-serif)';
    menu.hidden = true;
    const toast = document.createElement('div');
    toast.setAttribute('role', 'status');
    toast.style.cssText = 'position:absolute;bottom:24px;left:50%;transform:translateX(-50%);border-radius:8px;padding:8px 14px;background:#171820ee;color:white;pointer-events:none;font:14px/20px var(--font-primary,sans-serif)';
    toast.hidden = true;
    modal.append(menu, toast);
    let toastTimer;
    function hideMenu() {
        if (menu.hidden) return;
        menu.hidden = true;
        modal.focus({ preventScroll: true });
    }
    async function copy(link = false) {
        const item = items[index];
        hideMenu();
        let message;
        try {
            if (link) await navigator.clipboard.writeText(item.attachment);
            else await navigator.clipboard.write([new ClipboardItem({ 'image/png': item.blob })]);
            message = link ? '已复制混淆图链接' : '已复制解码图片';
        } catch {
            message = link ? '无法复制链接，请检查剪贴板权限' : '无法复制图片，请使用「保存图片」';
        }
        if (closed || items[index] !== item) return;
        clearTimeout(toastTimer);
        toast.textContent = message;
        toast.hidden = false;
        toastTimer = setTimeout(() => { toast.hidden = true; }, 2000);
    }
    function command(label, action) {
        const el = document.createElement('button');
        el.type = 'button';
        el.setAttribute('role', 'menuitem');
        el.textContent = label;
        el.style.cssText = 'display:block;width:100%;padding:8px 10px;text-align:left;cursor:pointer;border:none;border-radius:5px;font:inherit;background:transparent;color:inherit';
        el.onmouseenter = () => el.focus({ preventScroll: true });
        el.onfocus = () => { el.style.background = 'var(--background-modifier-hover,#8883)'; };
        el.onblur = () => { el.style.background = 'transparent'; };
        el.onclick = () => { hideMenu(); action(); };
        menu.append(el);
    }
    command('复制图片', () => copy());
    command('保存图片', () => save.click());
    command('复制混淆图链接', () => copy(true));
    image.oncontextmenu = e => {
        e.preventDefault();
        e.stopPropagation();
        drag = null;
        menu.hidden = false;
        menu.style.left = Math.max(4, Math.min(e.clientX, innerWidth - menu.offsetWidth - 6)) + 'px';
        menu.style.top = Math.max(4, Math.min(e.clientY, innerHeight - menu.offsetHeight - 6)) + 'px';
        menu.firstElementChild.focus({ preventScroll: true });
    };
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
        hideMenu();
        toast.hidden = true;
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
        clearTimeout(toastTimer);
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
        if (e.button !== 0 || !menu.hidden) return;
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
        if (!menu.hidden) return hideMenu();
        zoom = Math.max(1, Math.min(12, zoom * Math.exp(-e.deltaY * .002)));
        render();
    };
    modal.onkeydown = e => {
        e.stopPropagation();
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
            e.preventDefault();
            void copy();
            return;
        }
        if (!menu.hidden) {
            if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); hideMenu(); }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const buttons = [...menu.children];
                const step = e.key === 'ArrowDown' ? 1 : -1;
                buttons[(buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length].focus();
            }
            return;
        }
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        if (items.length > 1 && e.key === 'ArrowLeft') change(-1);
        if (items.length > 1 && e.key === 'ArrowRight') change(1);
    };
    modal.onclick = e => {
        if (!menu.hidden && !menu.contains(e.target)) return hideMenu();
        if (e.target === modal) close();
    };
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
