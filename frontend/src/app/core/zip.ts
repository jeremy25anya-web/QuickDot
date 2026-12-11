/**
 * A minimal zip writer. Entries are stored, not compressed: shared files are
 * mostly audio, images and PDFs, which barely shrink. The result references
 * the original blobs, so zipping a large room does not copy it in memory.
 * No zip64: a room holds at most 1 GiB and 200 items, well inside the limits.
 */

export interface ZipEntry {
  name: string;
  blob: Blob;
}

const CHUNK = 4 * 1024 * 1024;

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

async function crc32(blob: Blob): Promise<number> {
  let crc = 0xffffffff;
  for (let offset = 0; offset < blob.size; offset += CHUNK) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) crc = TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Names come from other people, so no folders and no "..": unzipping must not
 * write outside the folder it is unzipped into. Repeats get " (2)", " (3)".
 */
export function zipNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((raw) => {
    const clean = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^[. ]+/, '').trim() || 'file';
    const dot = clean.lastIndexOf('.');
    const stem = dot > 0 ? clean.slice(0, dot) : clean;
    const ext = dot > 0 ? clean.slice(dot) : '';
    let name = clean;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext}`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** Little-endian fields: [2 or 4 bytes, value]. */
function record(fields: [2 | 4, number][]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(fields.reduce((sum, [width]) => sum + width, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const [width, value] of fields) {
    if (width === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value >>> 0, true);
    at += width;
  }
  return out;
}

/** MS-DOS date and time, which is what zip stores. */
function dosTime(date: Date): { time: number; day: number } {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    day: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}

export async function buildZip(entries: readonly ZipEntry[], now = new Date()): Promise<Blob> {
  const encoder = new TextEncoder();
  const names = zipNames(entries.map((e) => e.name));
  const { time, day } = dosTime(now);
  const UTF8_NAMES = 0x0800;
  const body: BlobPart[] = [];
  const directory: BlobPart[] = [];
  let offset = 0;
  let directorySize = 0;

  for (let i = 0; i < entries.length; i++) {
    const blob = entries[i].blob;
    const name = encoder.encode(names[i]);
    const crc = await crc32(blob);
    const local = record([
      [4, 0x04034b50], [2, 20], [2, UTF8_NAMES], [2, 0], [2, time], [2, day],
      [4, crc], [4, blob.size], [4, blob.size], [2, name.length], [2, 0]
    ]);
    body.push(local, name, blob);
    const central = record([
      [4, 0x02014b50], [2, 20], [2, 20], [2, UTF8_NAMES], [2, 0], [2, time], [2, day],
      [4, crc], [4, blob.size], [4, blob.size], [2, name.length], [2, 0], [2, 0],
      [2, 0], [2, 0], [4, 0], [4, offset]
    ]);
    directory.push(central, name);
    offset += local.length + name.length + blob.size;
    directorySize += central.length + name.length;
  }

  const end = record([
    [4, 0x06054b50], [2, 0], [2, 0], [2, entries.length], [2, entries.length],
    [4, directorySize], [4, offset], [2, 0]
  ]);
  return new Blob([...body, ...directory, end], { type: 'application/zip' });
}
