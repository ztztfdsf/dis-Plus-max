import type { CloudUpload } from "@vencord/discord-types";

type Phase = "plain" | "busy" | "encoded" | "failed";
type Choice = {
    original: File;
    originalName: string;
    desired: boolean;
    manual: boolean;
    encoded: boolean;
    salt: string;
    phase: Phase;
    version: number;
    error?: string;
};

export function isImageDraft(upload: CloudUpload) {
    const f = upload?.item?.file;
    return !!f && (f.type.startsWith("image/") || upload.isImage || /\.(png|jpe?g|webp|gif|avif|bmp|heic)$/i.test(f.name));
}

type Host = {
    uploads(id: string): CloudUpload[];
    make(upload: CloudUpload, file: File, name: string, id: string): CloudUpload;
    replace(id: string, uploads: CloudUpload[]): void;
    encode(file: File, salt: string): Promise<File>;
    defaults(): { autoEncode: boolean; salt: string; };
    notify(reason: string): void;
};

export function createDrafts(host: Host) {
    const choices = new WeakMap<CloudUpload, Choice>();
    const carriers = new WeakMap<File, { original: File; salt: string }>();
    const subscribers = new Set<() => void>();
    let revision = 0;
    let queue = Promise.resolve();
    let active = true;
    function changed() {
        revision++;
        subscribers.forEach(fn => fn());
    }
    function choice(upload: CloudUpload): Choice {
        let c = choices.get(upload);
        if (!c) {
            const carrier = carriers.get(upload.item.file);
            c = carrier
                ? { original: carrier.original, originalName: carrier.original.name, desired: true, manual: true,
                    encoded: true, phase: "encoded", version: 0, salt: carrier.salt }
                : { original: upload.item.file, originalName: upload.filename, desired: host.defaults().autoEncode, manual: false,
                    encoded: false, phase: "plain", version: 0, salt: "" };
            choices.set(upload, c);
        }
        return c;
    }
    function update(id: string, upload: CloudUpload, desired: boolean, manual: boolean, retry = false) {
        const c = choice(upload);
        const { salt } = host.defaults();
        c.manual = manual;
        const same = desired === c.desired && (!desired || c.salt === salt);
        if (same && !retry && (c.phase === "busy" || c.phase === "failed" || c.encoded === desired)) return;
        c.desired = desired;
        const version = ++c.version;
        c.error = undefined;
        if (c.encoded === desired && (!desired || c.salt === salt && c.phase === "encoded")) {
            c.phase = desired ? "encoded" : "plain";
            changed();
            return;
        }
        c.salt = salt;
        c.phase = "busy";
        changed();
        const live = () => active && c.version === version && host.uploads(id).includes(upload);
        queue = queue.then(async () => {
            if (!live()) return;
            try {
                const file = desired ? await host.encode(c.original, salt) : c.original;
                if (!live()) return;
                const current = host.uploads(id);
                const name = upload.filename || c.originalName;
                const dot = name.lastIndexOf(".");
                const ext = c.originalName.match(/\.[^.]+$/)?.[0] || "";
                const filename = (dot > 0 ? name.slice(0, dot) : name) + (desired ? ".png" : ext);
                const next = host.make(upload, file, filename, id);
                const nextChoice: Choice = { ...c, encoded: desired, phase: desired ? "encoded" : "plain" };
                choices.set(next, nextChoice);
                host.replace(id, current.map(item => item === upload ? next : item));
                if (!host.uploads(id).includes(next)) throw Error("Discord 没有更新附件，请重新添加");
                changed();
            } catch (e) {
                if (!live()) return;
                c.phase = "failed";
                c.error = e instanceof Error ? e.message : "处理失败";
                changed();
                host.notify(c.error + "。已暂停发送，请切换单图开关或移除附件");
            }
        }).catch(e => console.error("MoeGuard draft", e));
    }
    function sync(id: string, reset = false) {
        if (!id || !active) return;
        for (const u of host.uploads(id)) {
            if (!isImageDraft(u)) continue;
            const c = choice(u);
            const manual = !reset && c.manual;
            update(id, u, manual ? c.desired : host.defaults().autoEncode, manual);
        }
    }
    return {
        choice, sync,
        registerCarrier(file: File, original: File, salt: string) { carriers.set(file, { original, salt }); },
        subscribe(fn: () => void) { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
        snapshot: () => revision,
        toggle(id: string, u: CloudUpload) {
            if (host.uploads(id).includes(u)) update(id, u, !choice(u).desired, true, true);
        },
        reason(id: string, outgoing?: CloudUpload[]) {
            const current = host.uploads(id);
            for (const u of [...new Set([...current, ...(outgoing ?? [])])]) {
                if (!isImageDraft(u)) continue;
                const c = choice(u);
                const desired = c.manual ? c.desired : host.defaults().autoEncode;
                if (c.phase === "failed") return c.error || "附件处理失败";
                if (c.phase === "busy" || c.encoded !== desired || (desired && c.salt !== host.defaults().salt))
                    return "图片尚未处理完成，请稍后再发送";
            }
        },
        stop() { active = false; subscribers.clear(); }
    };
}
