import engine from './engine.mjs' with { type: 'text' };
import media from './file-media.js' with { type: 'text' };
import { decodeFile } from './media.mjs';

// The worker uses the same bundled codec as uploads. No import or fetch at runtime.
const handler = `
const decoder = globalThis.MoeGuardFileMedia(API);
self.onmessage = async ({ data: { file, salt, manual } }) => {
    try {
        self.postMessage({ blob: await decoder.decodeFile(file, salt, manual) });
    } catch (error) {
        self.postMessage({ error: error.message || '解码失败' });
    }
};`;

let worker, sourceURL, failed = false, pending, tail = Promise.resolve();

function terminate() {
    worker?.terminate();
    if (sourceURL) URL.revokeObjectURL(sourceURL);
    sourceURL = null;
    worker = null;
}

function createWorker() {
    sourceURL = URL.createObjectURL(new Blob([engine.replace('export default API;', ''), '\n', media, '\n', handler], { type: 'text/javascript' }));
    return new Worker(sourceURL, { name: 'MoeGuard decode' });
}

function decode(file, salt, signal, manual) {
    signal.throwIfAborted();
    if (!failed && !worker) {
        try { worker = createWorker(); }
        catch { terminate(); failed = true; }
    }
    if (!worker) return decodeFile(file, salt, manual);
    return new Promise((resolve, reject) => {
        const clean = () => {
            signal.removeEventListener('abort', abort);
            pending = null;
            worker.onmessage = worker.onerror = worker.onmessageerror = null;
        };
        const abort = () => {
            clean();
            terminate();
            reject(new DOMException('已取消', 'AbortError'));
        };
        const fallback = () => {
            clean();
            terminate();
            failed = true;
            resolve(decodeFile(file, salt, manual));
        };
        pending = abort;
        signal.addEventListener('abort', abort, { once: true });
        worker.onmessage = ({ data }) => {
            clean();
            if (data.error) reject(Error(data.error));
            else resolve(data.blob);
        };
        worker.onerror = e => { console.warn('MoeGuard worker:', e.message, e.lineno); e.preventDefault(); fallback(); };
        worker.onmessageerror = fallback;
        try { worker.postMessage({ file, salt, manual }); }
        catch { fallback(); }
    });
}

export function decodeReceived(file, salt, signal, manual = false) {
    const result = tail.then(() => decode(file, salt, signal, manual));
    tail = result.catch(() => {});
    return result;
}

export function stopWorker() {
    pending?.();
    terminate();
    failed = false;
}
