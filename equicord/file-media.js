'use strict';
// Shared by browser drafts and the Equicord adapter. No transport or host APIs.
globalThis.MoeGuardFileMedia = function createFileMedia(core) {
    const maxBytes = 32 * 1024 * 1024;
    const maxPixels = 12 * 1024 * 1024;
    function dimensions(w, h, limit = maxPixels) {
        if (!(w > 0 && h > 0 && Number.isSafeInteger(w * h))) throw new Error('图片尺寸无效');
        if (limit !== Infinity && (w > 65535 || h > 65535 || w * h > limit)) throw new Error('图片尺寸超过本地处理上限');
    }
    // Carrier padding/frame can make an otherwise supported input a little larger.
    const maxCarrierPixels = 16 * 1024 * 1024;
    function checkPng(bytes, limit) {
        if (bytes.length < 33 || !core.isPng(bytes)) throw new Error('PNG 文件头不完整');
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) throw new Error('缺少 PNG 尺寸头');
        dimensions(view.getUint32(16), view.getUint32(20), limit);
        for (let i = 8; i + 12 <= bytes.length;) {
            const len = view.getUint32(i), type = view.getUint32(i + 4);
            if (len > bytes.length - i - 12) throw new Error('PNG 数据块不完整');
            if (type === 0x6163544c) throw new Error('不支持动画 PNG，未将其转换成单帧'); // acTL precedes IDAT
            if (type === 0x49444154) return;
            i += len + 12;
        }
        throw new Error('缺少 PNG 像素数据');
    }
    // Reject unsupported or oversized JPEGs before the browser allocates the bitmap.
    function checkJpeg(bytes) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) throw new Error('不是 JPEG 文件');
        for (let i = 2; i < bytes.length;) {
            if (bytes[i++] !== 0xff) break;
            while (i < bytes.length && bytes[i] === 0xff) i++;
            const marker = bytes[i++];
            if (marker === 0xd9 || marker === 0xda || i + 2 > bytes.length) break;
            if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
            const n = view.getUint16(i);
            if (n < 2 || n > bytes.length - i) break;
            if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
                if (n < 8) break;
                dimensions(view.getUint16(i + 5), view.getUint16(i + 3));
                return;
            }
            i += n;
        }
        throw new Error('缺少 JPEG 尺寸头');
    }
    async function pixels(blob, limit, maxDim = 0) {
        const bmp = await createImageBitmap(blob);
        try {
            dimensions(bmp.width, bmp.height, limit);
            const scale = maxDim > 0 ? Math.min(1, maxDim / Math.max(bmp.width, bmp.height)) : 1;
            const c = new OffscreenCanvas(Math.max(1,Math.round(bmp.width*scale)), Math.max(1,Math.round(bmp.height*scale)));
            const ctx = c.getContext('2d', { willReadFrequently: true });
            if (!ctx) throw new Error('无法读取图片像素');
            ctx.drawImage(bmp, 0, 0, c.width, c.height);
            return ctx.getImageData(0, 0, c.width, c.height);
        } finally { bmp.close(); }
    }
    async function makeCarrier(img, inputBytes, salt, tile = 0) {
        dimensions(img.width, img.height);
        const t = tile ? Math.min(tile,core.V3_CAP_TILE || 256) : core.v3TileSize(img.width, img.height), pad = 2 * core.V3_FRAME;
        dimensions(Math.ceil(img.width / t) * t + pad, Math.ceil(img.height / t) * t + pad, maxCarrierPixels);
        const enc = core.encodeImage(img, { salt, tile });
        let bytes = await core.encodePngFast(enc);
        const chunks = core.pngGetTextChunks(inputBytes);
        bytes = core.pngEmbedMeta(bytes, enc.meta, chunks?.length ? chunks : null);
        const m = core.pngReadMarker(bytes.subarray(0, 128), salt);
        if (!m?.saltOk || m.w !== img.width || m.h !== img.height) throw new Error('输出标记校验失败');
        return bytes;
    }
    async function encodeFile(file, salt, opts = {}) {
        if (!file.size || file.size > maxBytes || !['image/png', 'image/jpeg'].includes(file.type)) throw new Error('请选择 32 MiB 以内的 PNG 或 JPEG');
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (core.pngMarkerPayload(bytes.subarray(0, 128))) throw new Error('已经是 MoeGuard 图，未重复混淆');
        if (file.type === 'image/png') checkPng(bytes, maxPixels);
        else checkJpeg(bytes);
        const carrier = await makeCarrier(await pixels(file, maxPixels, opts.maxDim), bytes, salt, opts.tile);
        if (carrier.byteLength > maxBytes) throw new Error('生成的 PNG 超过本插件的 32 MiB 上限，未加入草稿');
        return new File([carrier], (file.name.replace(/\.[^.]*$/, '') || 'image') + '.png', { type: 'image/png' });
    }
    async function restorePixels(img, bytes, salt, limit = maxCarrierPixels) {
        dimensions(img.width, img.height, limit);
        const dec = core.decodeImage(img, { salt });
        if (!dec.ok) throw new Error('无法还原：' + dec.reason);
        let out = await core.encodePngFast(dec);
        const chunks = core.pngReadMetaChunks(bytes);
        if (chunks?.length) out = core.pngRestoreTextChunks(out, chunks);
        return out;
    }
    async function decodeFile(file, salt, manual = false) {
        if (!file.size || (!manual && file.size > maxBytes)) throw new Error('文件为空或超过 32 MiB');
        const limit = manual ? Infinity : maxCarrierPixels;
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!core.pngMarkerPayload(bytes.subarray(0, 128))) throw new Error('不是带 MoeGuard 标记的 PNG 原文件');
        if (core.pngReadMarker(bytes.subarray(0, 128), salt)?.saltOk === false) throw new Error('盐值不匹配');
        // restorePixels verifies the actual image metadata and both salt bytes before producing output.
        checkPng(bytes, limit);
        return new Blob([await restorePixels(await pixels(file, limit), bytes, salt, limit)], { type: 'image/png' });
    }
    // 预览解码: 接 ImageData (本地缩略图 canvas 直读) 或 Blob, 产物是可直接上屏的 PNG。
    // tile 来自 moEg 标记里的权威 T; 未知时省略交给 decodePreview 按比例拟合。
    async function previewPixels(img, opts = {}) {
        if (!img || !(opts.w > 0 && opts.h > 0)) return null;
        const pv = core.decodePreview(img, { w: opts.w, h: opts.h, salt: opts.salt || '', tile: opts.tile || undefined, denoise: opts.denoise !== false });
        if (!pv || !pv.ok) return null;
        const png = await core.encodePngFast(pv);
        return { blob: new Blob([png], { type: 'image/png' }), width: pv.width, height: pv.height, scale: pv.scale, tile: pv.tile, solver: pv.solver };
    }
    async function previewBlob(blob, opts = {}) {
        if (!blob || !blob.size || blob.size > maxBytes) return null;
        const img = await pixels(blob, maxCarrierPixels);
        return previewPixels(img, opts);
    }
    return {maxBytes, maxCarrierPixels, makeCarrier, encodeFile, restorePixels, decodeFile, previewBlob, previewPixels};
};
