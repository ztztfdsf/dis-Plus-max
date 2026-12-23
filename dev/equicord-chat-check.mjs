// Browser fixture for the shipped Equicord attachment module. No real CDN/socket/account.
import { mascotPaths } from '/mascot.mjs';
import { bindMessage, clearDecodes } from '/message.mjs';
import { attachmentSource, probeHeader, manualOnly } from '/attachment.mjs';
export async function checkChat(file, carrier, ok) {
    const pause = ms => new Promise(r => setTimeout(r, ms));
    const wait = async predicate => { for (let i=0;i<90;i++){if(predicate())return;await pause(30);}throw Error('timeout waiting for fixture: '+predicate); };
    const bytes = new Uint8Array(await carrier.arrayBuffer());
    const a = { id:'200', filename:'test.png', size:bytes.length, url:'https://cdn.discordapp.com/attachments/100/200/test.png?hm=fixture' };
    const msg = { id:'300',channel_id:'100', attachments:[a] };
    ok(!!attachmentSource(a,'100') && !attachmentSource({...a,spoiler:true},'100') && !attachmentSource({...a,filename:'SPOILER_test.png'},'100') && !attachmentSource({...a, flags:1},'100') && !attachmentSource(a,'101') && !attachmentSource({...a,url:a.url.replace('cdn.discordapp.com','cdn.discordapp.com.invalid')},'100'), 'chat:attachment-boundary');
    const oldFetch = window.fetch, local = URL.createObjectURL(carrier); const log=[];
    let release; const gate = new Promise(r => { release=r; });
    let rangeAttempts=0;
    window.fetch=async (url,init) => {
        if(String(url)!==a.url) return oldFetch(url,init);
        if(init.credentials!=='omit' || init.referrerPolicy!=='no-referrer' || init.redirect!=='error')throw Error('request policy');
        if(init.headers?.Range) { if(++rangeAttempts===1){log.push('503');return new Response(null,{status:503});} log.push('range'); return new Response(bytes.slice(0,128),{status:206}); }
        log.push('full');
        return new Response(new ReadableStream({async start(controller) {
            controller.enqueue(bytes.slice(0,128));
            await gate;
            controller.enqueue(bytes.slice(128));
            controller.close();
        }}));
    };
    const scroll = document.createElement('div'); scroll.style.cssText='height:160px;width:300px;overflow-y:scroll';
    const spacer=document.createElement('div');spacer.style.height='900px';scroll.append(spacer);
    const row=document.createElement('div');row.id='chat-messages-100-300';row.style.cssText='position:relative;padding-left:50px';scroll.append(row);
    const anchor=document.createElement('a');anchor.href=a.url;
    const img=new Image();img.width=220;img.height=110;img.src=local;anchor.append(img);row.append(anchor);
    const marker=document.createElement('span');marker.hidden=true;row.append(marker);
    const next=document.createElement('div');next.textContent='next';scroll.append(next);document.body.append(scroll);await img.decode();
    let off=()=>{};try{
        const button = () => row.querySelector('[data-moe-decode]');
        const showsMascot = () => {
            const paths = button()?.querySelectorAll('svg[data-moe-mascot] path');
            return paths?.length === mascotPaths.length && mascotPaths.every((d,i) => paths[i].getAttribute('d') === d);
        };
        const hover = () => {
            const box = img.getBoundingClientRect();
            row.dispatchEvent(new PointerEvent('pointermove', {clientX:box.x+4, clientY:box.y+4}));
        };
        const leave = () => row.dispatchEvent(new PointerEvent('pointerleave'));
        off=bindMessage(marker,msg,'group');
        scroll.scrollTop=scroll.scrollHeight;
        await pause(150);
        ok(!log.length && button().parentElement.style.opacity==='0','chat:manual-idle');
        hover();
        ok(!log.length && button().parentElement.style.opacity==='1','chat:instant-hover');
        ok(showsMascot() && button().getAttribute('aria-pressed')==='false','chat:idle-mascot');
        await wait(()=>log.includes('503'));
        leave();
        await pause(60);
        ok(log.join(',')==='503' && button().dataset.state==='idle','chat:503-no-spin');
        hover();
        await wait(()=>log.includes('range'));
        leave();
        await pause(60);
        ok(log.join(',')==='503,range' && !img.style.backgroundImage,'chat:hover-header-only');
        off();
        off=bindMessage(marker,msg,'group',true);
        const before=img.getBoundingClientRect(),y=next.getBoundingClientRect().top;
        await wait(()=>button()?.dataset.state==='busy');
        ok(button().parentElement.style.opacity==='1' && !img.style.backgroundImage,'chat:loading-before-body');
        release();
        await wait(()=>button()?.dataset.state==='done');
        await pause(260);
        const label=button().parentElement;
        ok(img.src===local && img.style.backgroundImage.includes('blob:') && img.style.objectPosition.includes('-100000px'),'chat:original-node');
        ok(getComputedStyle(img).backgroundPositionX==='0%','chat:left-aligned');
        ok(showsMascot() && button().getAttribute('aria-pressed')==='true' && !label.querySelector('a [data-moe-mascot]'),'chat:decoded-mascot-and-save');
        const after=img.getBoundingClientRect();ok(['top','left','width','height'].every(k=>before[k]===after[k]) && y===next.getBoundingClientRect().top,'chat:zero-layout-delta');
        const shot=await oldFetch('/paint',{method:'POST',body:JSON.stringify({x:Math.floor(after.x),y:Math.floor(after.y),width:Math.round(after.width),height:Math.round(after.height)})});
        if(!shot.ok)throw Error('screen capture failed');const painted=await createImageBitmap(await shot.blob());try{
            const ctx=new OffscreenCanvas(painted.width,painted.height).getContext('2d');ctx.drawImage(painted,0,0);
            const matches=(x,y,rgb)=>{const px=ctx.getImageData(Math.floor(painted.width*x),Math.floor(painted.height*y),1,1).data;return rgb.every((v,i)=>Math.abs(px[i]-v)<=3);};
            ok(matches(.2,.4,[254,220,186])&&matches(.64,.75,[18,52,86]),'chat:decoded-pixels-on-screen');
        }finally{painted.close();}
        const dl=label.querySelector('a');const bmp=await createImageBitmap(await (await oldFetch(dl.href)).blob());const src=await createImageBitmap(file);try{ok(dl.download==='test-decoded.png'&&bmp.width===src.width&&bmp.height===src.height,'chat:decoded-download');}finally{src.close();bmp.close();}
        img.click();
        const modal=document.querySelector('dialog[data-moe-viewer][open]');
        const large=modal?.querySelector('img');
        ok(large?.src===dl.href && modal.matches(':modal'),'chat:gallery-reuses-local-png');
        await large.decode();
        const clip={x:Math.floor(innerWidth/2),y:Math.floor(innerHeight/2),width:1,height:1};
        const screen=await oldFetch('/paint',{method:'POST',body:JSON.stringify(clip)});
        const pixel=await createImageBitmap(await screen.blob());
        try {
            const ctx=new OffscreenCanvas(1,1).getContext('2d');
            ctx.drawImage(pixel,0,0);
            ok([18,52,86].every((v,i)=>Math.abs(ctx.getImageData(0,0,1,1).data[i]-v)<=3),'chat:gallery-not-blank');
        } finally { pixel.close(); }
        // Test the actual ClipboardItem, with a fake sink to avoid writing the user's clipboard.
        let copied, copiedLink, saved;
        Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
            write:async ([item])=>{copied=await item.getType('image/png');},
            writeText:async value=>{copiedLink=value;}
        }});
        try {
            const context=()=>{
                large.dispatchEvent(new MouseEvent('contextmenu',{button:2,bubbles:true,cancelable:true,clientX:innerWidth-1,clientY:innerHeight-1}));
                return modal.querySelector('[role="menu"]');
            };
            const menu=context();
            const rect=menu.getBoundingClientRect();
            ok(!menu.hidden && rect.right<=innerWidth && rect.bottom<=innerHeight,'chat:context-in-bounds');
            menu.children[0].click();
            await wait(()=>copied);
            const original=await (await oldFetch(dl.href)).arrayBuffer();
            const bytes=new Uint8Array(await copied.arrayBuffer());
            const expected=new Uint8Array(original);
            ok(copied.type==='image/png' && bytes.length===expected.length && bytes.every((v,i)=>v===expected[i]),'chat:copy-decoded-png');
            modal.querySelector('a').onclick=e=>{e.preventDefault();saved=e.currentTarget.href;};
            context().children[1].click();
            ok(saved===dl.href,'chat:save-decoded-png');
            context().children[2].click();
            ok(copiedLink===a.url,'chat:copy-carrier-link');
            context();
            modal.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
            ok(menu.hidden && modal.open,'chat:close-menu-before-gallery');
            copied=null;
            modal.dispatchEvent(new KeyboardEvent('keydown',{key:'c',ctrlKey:true}));
            await wait(()=>copied);
            ok(copied.type==='image/png','chat:copy-keyboard');
        } finally { delete navigator.clipboard; }
        modal.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
        ok(!modal.isConnected && img.style.backgroundImage,'chat:gallery-close');
        anchor.classList.add('spoilerHidden');
        await wait(()=>!button());
        ok(img.src===local&&!img.style.backgroundImage,'chat:concealed-clears-paint');
        anchor.classList.remove('spoilerHidden');
        await wait(()=>button()?.dataset.state==='done');
        ok(row.querySelector('a[download]').href===dl.href && log.join(',')==='503,range,full','chat:cache-without-refetch');
        row.id='chat-messages-100-301';
        await pause(60);
        ok(!button()&&!img.style.objectPosition,'chat:row-reuse-no-stale-badge');
        const plain=new Uint8Array(await file.arrayBuffer());
        let cancelled=false;
        window.fetch=async()=>new Response(new ReadableStream({
            pull(c){c.enqueue(plain.slice(0,128));},cancel(){cancelled=true;}
        }));
        const url=new URL('https://cdn.discordapp.com/attachments/100/201/ordinary.png');
        ok(!await probeHeader(url,new AbortController().signal) && cancelled,'chat:normal-png-cancels-range-ignored');
        ok(manualOnly({size:33*1024*1024}) && manualOnly({width:4097,height:4096}) && !manualOnly(a),'chat:large-auto-guard');
    }finally{release();off();clearDecodes();scroll.remove();URL.revokeObjectURL(local);window.fetch=oldFetch;}
}
