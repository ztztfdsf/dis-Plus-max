import { createDrafts } from '../equicord/drafts.ts';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';

const defaults = {autoEncode: false, salt: ''};
const original = (name, type) => ({
    filename: name, item: {file: new File(['raw'], name, {type})}, spoiler: true, description: 'keep'
});
const a = original('one.jpg','image/jpeg'), b = original('two.png','image/png'), note = original('keep.txt','text/plain');
const rows = { chat: [a, note, b], other: [] };
let delay, failStore = false;
const errors = [];
const drafts = createDrafts({
    uploads: id => rows[id],
    make: (old,file,filename,id) => ({...old, item:{file}, filename, channelId:id}),
    replace: (id,list) => { if (failStore) throw Error('store failed'); rows[id] = list; drafts.sync(id); },
    encode: async (f,salt) => {
        if (delay) await delay;
        if (f.type==='image/gif') throw Error('unsupported');
        return new File(['encoded',salt], 'tile.png', { type:'image/png' });
    },
    defaults: () => defaults, notify: s => errors.push(s)
});
drafts.sync('chat');
assert.equal(drafts.reason('chat'), undefined);
assert.equal(rows.chat[0], a);
drafts.toggle('chat', a);
assert.ok(drafts.reason('chat'));
await tick();
assert.equal(rows.chat[0].filename, 'one.png');
assert.equal(rows.chat[0].spoiler, true);
assert.equal(rows.chat[0].description, 'keep');
assert.equal(rows.chat[2], b);
assert.equal(rows.chat[1], note);
assert.equal(drafts.reason('chat'), undefined);
assert.ok(drafts.reason('chat',[a]));
defaults.autoEncode=true;
drafts.sync('chat', true);
await tick();
assert.equal(await rows.chat[2].item.file.text(),'encoded');
drafts.toggle('chat',rows.chat[0]);
await tick();
assert.equal(rows.chat[0].item.file, a.item.file);
assert.equal(rows.chat[0].filename,'one.jpg');
defaults.salt='2';
drafts.sync('chat');
await tick();
assert.equal(await rows.chat[2].item.file.text(),'encoded2');
assert.equal(rows.chat[0].item.file,a.item.file);
let release;
delay = new Promise(resolve => release = resolve);
const c=original('remove.png','image/png');
rows.other.push(c);
drafts.sync('other');
await tick();
rows.other.length=0;
drafts.toggle('chat',rows.chat[0]);
drafts.toggle('chat',rows.chat[0]);
release();await tick();
assert.equal(rows.other.length,0);
assert.equal(rows.chat[0].item.file,a.item.file);
assert.equal(drafts.reason('chat'), undefined);
const gif=original('g.gif','image/gif');
rows.chat.push(gif);
drafts.sync('chat');
await tick();
assert.match(drafts.reason('chat'),/unsupported/);
drafts.toggle('chat',gif);
assert.equal(drafts.reason('chat'), undefined);
failStore=true;
drafts.toggle('chat',rows.chat[0]);
await tick();
assert.match(drafts.reason('chat'),/store failed/);
assert.equal(errors.length,2);
failStore=false;
defaults.autoEncode=false;
drafts.sync('chat',true);
await tick();
assert.equal(drafts.reason('chat'), undefined);
assert.equal(rows.chat[2].item.file,b.item.file);
for (const auto of [false,true]) {
    defaults.autoEncode=auto;
    const manual=original('one.png','image/png');
    drafts.registerCarrier(manual.item.file,a.item.file,defaults.salt);
    rows.other=[manual];
    drafts.sync('other');
    await tick();
    assert.equal(rows.other[0],manual);
    assert.equal(drafts.choice(manual).encoded,true);
    assert.equal(drafts.reason('other'),undefined);
    drafts.toggle('other',manual);
    await tick();
    assert.equal(rows.other[0].item.file,a.item.file);
    assert.equal(rows.other[0].filename,'one.jpg');
}
console.log('PASS: default off, single override, ordering, metadata, stale send, global on/off, salt, rapid toggle, deletion, isolation, errors and recovery');
