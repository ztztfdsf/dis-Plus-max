// Run: node build-equicord.js && node --test tests/equicord.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import mediaCore from '../src/core.js';
import pngDecode from './png-decode.js';
import { encodeFile, makeCarrier, restorePixels } from '../dist/equicord/moeGuard/media.mjs';
import { attachmentSource, messageAttachments, canonicalEmbeddedUrl } from '../dist/equicord/moeGuard/attachment.mjs';

const img = { width: 47, height: 31, data: Uint8ClampedArray.from({length: 47*31*4}, (_,i) => (i*17 + (i >>> 2)) & 255) };
const empty = new Uint8Array();
test('Discord embedded image proxies unwrap to the attachment source', () => {
    const raw = 'https://cdn.discordapp.com/attachments/100/200/test.png?ex=a&hm=b';
    const emb = 'https://images-ext-1.discordapp.net/external/tok/https/cdn.discordapp.com/attachments/100/200/test.png?ex=a&width=110&format=webp&hm=b';
    const enc = 'https://images-ext-2.discordapp.net/external/tok/https%3A%2F%2Fcdn.discordapp.com%2Fattachments%2F100%2F200%2Ftest.png%3Fex%3Da%26hm%3Db';
    assert.equal(canonicalEmbeddedUrl(emb), 'https://cdn.discordapp.com/attachments/100/200/test.png?ex=a&width=110&format=webp&hm=b');
    assert.equal(canonicalEmbeddedUrl(enc), raw);
    const embQ = 'https://images-ext-1.discordapp.net/external/tok/%3Fex%3Da%26hm%3Db%26width%3D110/https/cdn.discordapp.com/attachments/100/200/test.png';
    assert.equal(canonicalEmbeddedUrl(embQ), 'https://cdn.discordapp.com/attachments/100/200/test.png?ex=a&hm=b&width=110');
    const msg = { id: '300', channel_id: '100', attachments: [], embeds: [{ image: { url: emb } }] };
    const list = messageAttachments(msg);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, '200'); assert.equal(list[0].filename, 'test.png');
    assert.equal(attachmentSource(list[0], '100').pathname, '/attachments/100/200/test.png');
    const ext = 'https://images-ext-1.discordapp.net/external/tok/%3Fwidth%3D898%26height%3D1280/https/sparktocomfy.com/v1/images/abc?width=898&height=1280';
    const extMsg = { id: '301', channel_id: '100', attachments: [], embeds: [{ image: { url: ext } }] };
    const extList = messageAttachments(extMsg);
    assert.equal(extList.length, 1);
    assert.equal(attachmentSource(extList[0], '100').href, 'https://images-ext-1.discordapp.net/external/tok/%3Fwidth%3D898%26height%3D1280/https/sparktocomfy.com/v1/images/abc');
    assert.equal(extList[0].filename, 'abc.png');
});
test('mislabeled JPEG is rejected before invoking the pixel decoder', async () => {
    await assert.rejects(encodeFile(new File(['not a photo'], 'sample.jpg', { type: 'image/jpeg' }), ''), /不是 JPEG/);
});
test('truncated JPEG does not reach the pixel decoder', async () => {
    await assert.rejects(encodeFile(new File([new Uint8Array([255,216,255,224])], 'sample.jpg', { type: 'image/jpeg' }), ''), /缺少 JPEG 尺寸头/);
});
for (const salt of ['', 'test-group']) {
    test('Equicord → browser: RGBA, marker, dimensions, salt: '+JSON.stringify(salt), async () => {
        const bytes = await makeCarrier(img, empty, salt);
        const m = mediaCore.pngReadMarker(bytes.subarray(0,128),salt);
        assert.equal(m.saltOk,true); assert.equal(m.w,img.width); assert.equal(m.h,img.height);
        const pixels = pngDecode(Buffer.from(bytes));
        const dec = mediaCore.decodeImage(pixels, {salt});
        assert.equal(dec.ok,true); assert.deepEqual(dec.data,img.data);
        assert.equal(mediaCore.decodeImage(pixels, {salt:salt+'wrong'}).ok,false);
    });
    test('browser → Equicord: decoded PNG RGBA and text chunk: '+JSON.stringify(salt), async () => {
        const chunks = [{k:'Comment',v:'regression-fixture'}];
        const enc = mediaCore.encodeImage(img,{salt});
        const carrier = mediaCore.pngAddMarker(mediaCore.pngPutTextChunks(mediaCore.encodePngStore(enc),chunks),enc.meta);
        const pixels = pngDecode(Buffer.from(carrier));
        const plain = await restorePixels(pixels,carrier,salt);
        assert.deepEqual(pngDecode(Buffer.from(plain)).data,img.data);
        assert.deepEqual(mediaCore.pngGetTextChunks(plain),chunks);
        await assert.rejects(restorePixels(pixels,carrier,salt+'wrong'),/bad-salt/);
    });
}
