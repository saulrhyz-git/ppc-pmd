// The backup file format.
//
//   "PMDBAK01" (8 bytes) | key id (8) | salt (16) | iv (12) | AES-256-GCM ciphertext | tag (16)
//
// The key is derived per file with HKDF-SHA256 from BACKUP_KEY and the salt; the 44-byte header is
// authenticated as additional data. A file that was changed in any way, or made with another key, fails to open.
// Inside, the plaintext is a list of records: type (1 byte, 1 = file, 0 = end) | name length (u16) | name | size (u64) | bytes.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

const MAGIC = Buffer.from("PMDBAK01");
const HEADER_LEN = 8 + 8 + 16 + 12;
const TAG_LEN = 16;
const MAX_ENTRIES = 1_000_000;

export class BackupFormatError extends Error {}

export function backupKey(): Buffer | null {
  const k = process.env.BACKUP_KEY || "";
  return k.length >= 32 ? Buffer.from(k, "utf8") : null;
}

/** A short public fingerprint of the key, so a backup can say which key it needs. Reveals nothing about the key. */
export function keyIdOf(key: Buffer): Buffer {
  return crypto.createHmac("sha256", key).update("pmd-backup-key-id").digest().subarray(0, 8);
}

function fileKey(key: Buffer, salt: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", key, salt, "pmd-backup-v1", 32));
}

/** Names allowed inside a backup. Anything else (paths, "..", odd characters) is refused. */
export const UPLOAD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
export function validEntryName(name: string): boolean {
  if (name === "manifest.json" || name === "db.dump") return true;
  return name.startsWith("uploads/") && UPLOAD_NAME_RE.test(name.slice(8)) && !name.includes("..");
}

export interface SourceEntry { name: string; file?: string; data?: Buffer }

function recordHead(name: string, size: number): Buffer {
  const n = Buffer.from(name, "utf8");
  const b = Buffer.alloc(1 + 2 + n.length + 8);
  b.writeUInt8(1, 0);
  b.writeUInt16BE(n.length, 1);
  n.copy(b, 3);
  b.writeBigUInt64BE(BigInt(size), 3 + n.length);
  return b;
}

async function* plaintext(entries: SourceEntry[]): AsyncGenerator<Buffer> {
  for (const e of entries) {
    if (!validEntryName(e.name)) throw new BackupFormatError(`Bad entry name ${e.name}`);
    if (e.data) {
      yield recordHead(e.name, e.data.length);
      yield e.data;
      continue;
    }
    const fh = await fsp.open(e.file!, "r");
    try {
      const { size } = await fh.stat();
      yield recordHead(e.name, size);
      let left = size;
      const buf = Buffer.alloc(1 << 20);
      while (left > 0) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, left), null);
        if (!bytesRead) throw new BackupFormatError(`${e.name} shrank while it was being backed up`);
        left -= bytesRead;
        yield Buffer.from(buf.subarray(0, bytesRead));
      }
    } finally {
      await fh.close();
    }
  }
  yield Buffer.from([0]);
}

/** Writes an encrypted backup to `dest` (created with owner-only permissions). */
export async function writeBackup(dest: string, key: Buffer, entries: SourceEntry[]): Promise<void> {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const header = Buffer.concat([MAGIC, keyIdOf(key), salt, iv]);
  const cipher = crypto.createCipheriv("aes-256-gcm", fileKey(key, salt), iv);
  cipher.setAAD(header);
  const out = fs.createWriteStream(dest, { mode: 0o600, flags: "wx" });
  out.write(header);
  await pipeline(Readable.from(plaintext(entries)), cipher, out, { end: false });
  await new Promise<void>((res, rej) => out.end(cipher.getAuthTag(), () => res()).once("error", rej));
}

export async function sha256File(file: string): Promise<string> {
  const h = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), h);
  return h.digest("hex");
}

/** Reads the unencrypted header: whether it is a backup at all, and which key made it. */
export async function readHeader(file: string): Promise<{ keyId: string; size: number }> {
  const fh = await fsp.open(file, "r");
  try {
    const { size } = await fh.stat();
    const b = Buffer.alloc(HEADER_LEN);
    await fh.read(b, 0, HEADER_LEN, 0);
    if (size < HEADER_LEN + TAG_LEN + 1 || !b.subarray(0, 8).equals(MAGIC)) throw new BackupFormatError("This is not a PMD backup file");
    return { keyId: b.subarray(8, 16).toString("hex"), size };
  } finally {
    await fh.close();
  }
}

/**
 * Decrypts and unpacks a backup. `target(name)` returns a path to write the entry to, or null to skip it.
 * Entries are written as they arrive, but the file is only proven genuine at the very end: callers must
 * write into a scratch folder and use nothing from it unless this resolves.
 */
export async function readBackup(file: string, key: Buffer, target: (name: string) => string | null): Promise<string[]> {
  const { keyId, size } = await readHeader(file);
  if (keyId !== keyIdOf(key).toString("hex")) throw new BackupFormatError("This backup was made with a different backup key (BACKUP_KEY), so it cannot be opened here");
  const fh = await fsp.open(file, "r");
  const header = Buffer.alloc(HEADER_LEN), tag = Buffer.alloc(TAG_LEN);
  try {
    await fh.read(header, 0, HEADER_LEN, 0);
    await fh.read(tag, 0, TAG_LEN, size - TAG_LEN);
  } finally {
    await fh.close();
  }
  const salt = header.subarray(16, 32), iv = header.subarray(32, 44);
  const decipher = crypto.createDecipheriv("aes-256-gcm", fileKey(key, salt), iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const parser = new RecordParser(target);
  try {
    await pipeline(fs.createReadStream(file, { start: HEADER_LEN, end: size - TAG_LEN - 1 }), decipher, parser);
  } catch (e) {
    if (e instanceof BackupFormatError) throw e;
    if (e instanceof Error && /unable to authenticate|auth/i.test(e.message)) throw new BackupFormatError("This backup file is damaged or was changed after it was made, so it cannot be used");
    throw e;
  }
  return parser.names;
}

class RecordParser extends Writable {
  names: string[] = [];
  private seen = new Set<string>();
  private buf: Buffer = Buffer.alloc(0);
  private left = 0;
  private out: fs.WriteStream | null = null;
  private state: "head" | "data" | "done" = "head";
  constructor(private target: (name: string) => string | null) {
    super();
  }
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.drain().then(() => cb(), (e) => cb(e));
  }
  override _final(cb: (e?: Error | null) => void) {
    if (this.state !== "done" || this.buf.length) return cb(new BackupFormatError("This backup file is incomplete"));
    cb();
  }
  override _destroy(err: Error | null, cb: (e?: Error | null) => void) {
    this.out?.destroy();
    cb(err);
  }
  private async drain() {
    for (;;) {
      if (this.state === "done") {
        if (this.buf.length) throw new BackupFormatError("Unexpected data after the end of the backup");
        return;
      }
      if (this.state === "head") {
        if (this.buf.length < 1) return;
        const type = this.buf.readUInt8(0);
        if (type === 0) {
          this.state = "done";
          this.buf = this.buf.subarray(1);
          continue;
        }
        if (type !== 1) throw new BackupFormatError("Unknown record in backup");
        if (this.buf.length < 3) return;
        const nl = this.buf.readUInt16BE(1);
        if (this.buf.length < 3 + nl + 8) return;
        const name = this.buf.subarray(3, 3 + nl).toString("utf8");
        const size = this.buf.readBigUInt64BE(3 + nl);
        if (!validEntryName(name)) throw new BackupFormatError("Backup contains a file with a bad name");
        if (this.seen.has(name)) throw new BackupFormatError("Backup lists a file twice");
        if (this.names.length >= MAX_ENTRIES || size > BigInt(Number.MAX_SAFE_INTEGER)) throw new BackupFormatError("Backup is too large");
        this.names.push(name);
        this.seen.add(name);
        this.buf = this.buf.subarray(3 + nl + 8);
        this.left = Number(size);
        const dest = this.target(name);
        this.out = dest ? fs.createWriteStream(dest, { mode: 0o600, flags: "wx" }) : null;
        this.state = "data";
      }
      if (this.state === "data") {
        if (this.left > 0) {
          if (!this.buf.length) return;
          const n = Math.min(this.left, this.buf.length);
          const part = this.buf.subarray(0, n);
          this.buf = this.buf.subarray(n);
          this.left -= n;
          if (this.out && !this.out.write(part)) await new Promise<void>((r) => this.out!.once("drain", () => r()));
        }
        if (this.left === 0) {
          if (this.out) {
            const o = this.out;
            await new Promise<void>((res, rej) => o.end(() => res()).once("error", rej));
          }
          this.out = null;
          this.state = "head";
        }
      }
    }
  }
}

/** Joins a checked entry name to a folder, refusing anything that would land outside it. */
export function inside(dir: string, name: string): string {
  const p = path.resolve(dir, name);
  if (!p.startsWith(path.resolve(dir) + path.sep)) throw new BackupFormatError("Bad path in backup");
  return p;
}
