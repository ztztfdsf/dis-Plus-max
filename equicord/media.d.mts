export function encodeFile(file: File, salt: string): Promise<File>;
export function decodeFile(file: Blob, salt: string, manual?: boolean): Promise<Blob>;
export const maxBytes: number;
export const maxCarrierPixels: number;
