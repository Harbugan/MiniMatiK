/**
 * MiniMatik — Zero-Dependency ZIP-Compatible Archive Codec for .mmt Containers
 *
 * Pure, DOM-free leaf module (zero internal imports).
 * Implements standards-compliant PKZIP writing (STORE method 0 with UTF-8 flag
 * and IEEE CRC-32) and strict PKZIP reading (STORE method 0 + optional DEFLATE
 * method 8 via Web Streams DecompressionStream when available).
 *
 * Security & integrity guarantees:
 * - Rejects path traversal (`..`, leading `/`, backslashes, NUL bytes).
 * - Verifies exact CRC-32 checksums and byte lengths on every extracted entry.
 * - Rejects truncated archives, invalid signatures, and duplicate entry names.
 */

const SIG_LOCAL_HEADER = 0x04034b50;
const SIG_CENTRAL_HEADER = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

// Precomputed standard IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export class ZipCodecError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ZipCodecError';
    this.code = code;
  }
}

export function crc32(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let crc = 0xffffffff;
  for (let i = 0; i < u8.length; i++) {
    crc = CRC32_TABLE[(crc ^ u8[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateEntryName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new ZipCodecError('INVALID_ENTRY_NAME', 'ZIP entry name must be a non-empty string.');
  }
  if (name.includes('\0') || name.startsWith('/') || name.includes('\\')) {
    throw new ZipCodecError('UNSAFE_ENTRY_NAME', `Unsafe ZIP entry path: "${name}"`);
  }
  const segments = name.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new ZipCodecError('UNSAFE_ENTRY_NAME', `Path traversal rejected in ZIP entry: "${name}"`);
    }
  }
  return name;
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Builds a standard ZIP-compatible Uint8Array from `{ name, data }[]` entries.
 */
export function buildZipArchive(entries, date = new Date()) {
  if (!Array.isArray(entries)) {
    throw new ZipCodecError('INVALID_INPUT', 'ZIP entries must be an array.');
  }

  const { dosTime, dosDate } = toDosTimeDate(date);
  const seen = new Set();
  const prepared = [];

  let localTotalSize = 0;
  let centralTotalSize = 0;

  for (const entry of entries) {
    const name = validateEntryName(entry?.name);
    if (seen.has(name)) {
      throw new ZipCodecError('DUPLICATE_ENTRY', `Duplicate ZIP entry name: "${name}"`);
    }
    seen.add(name);

    const nameBytes = textEncoder.encode(name);
    const dataBytes = entry.data instanceof Uint8Array
      ? entry.data
      : (typeof entry.data === 'string'
        ? textEncoder.encode(entry.data)
        : new Uint8Array(entry.data || 0));
    const checksum = crc32(dataBytes);

    prepared.push({
      nameBytes,
      dataBytes,
      crc: checksum,
      localOffset: localTotalSize
    });

    localTotalSize += 30 + nameBytes.length + dataBytes.length;
    centralTotalSize += 46 + nameBytes.length;
  }

  const totalSize = localTotalSize + centralTotalSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // 1. Local file headers + payloads
  let offset = 0;
  for (const item of prepared) {
    view.setUint32(offset, SIG_LOCAL_HEADER, true);
    view.setUint16(offset + 4, 20, true); // version needed 2.0
    view.setUint16(offset + 6, FLAG_UTF8, true);
    view.setUint16(offset + 8, 0, true); // method 0: STORE
    view.setUint16(offset + 10, dosTime, true);
    view.setUint16(offset + 12, dosDate, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, item.dataBytes.length, true);
    view.setUint32(offset + 22, item.dataBytes.length, true);
    view.setUint16(offset + 26, item.nameBytes.length, true);
    view.setUint16(offset + 28, 0, true); // extra length
    out.set(item.nameBytes, offset + 30);
    out.set(item.dataBytes, offset + 30 + item.nameBytes.length);
    offset += 30 + item.nameBytes.length + item.dataBytes.length;
  }

  // 2. Central directory records
  const centralStart = offset;
  for (const item of prepared) {
    view.setUint32(offset, SIG_CENTRAL_HEADER, true);
    view.setUint16(offset + 4, 20, true); // version made by
    view.setUint16(offset + 6, 20, true); // version needed
    view.setUint16(offset + 8, FLAG_UTF8, true);
    view.setUint16(offset + 10, 0, true); // method 0: STORE
    view.setUint16(offset + 12, dosTime, true);
    view.setUint16(offset + 14, dosDate, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, item.dataBytes.length, true);
    view.setUint32(offset + 24, item.dataBytes.length, true);
    view.setUint16(offset + 28, item.nameBytes.length, true);
    view.setUint16(offset + 30, 0, true); // extra length
    view.setUint16(offset + 32, 0, true); // comment length
    view.setUint16(offset + 34, 0, true); // disk start
    view.setUint16(offset + 36, 0, true); // internal attrs
    view.setUint32(offset + 38, 0, true); // external attrs
    view.setUint32(offset + 42, item.localOffset, true);
    out.set(item.nameBytes, offset + 46);
    offset += 46 + item.nameBytes.length;
  }

  // 3. End of Central Directory record
  view.setUint32(offset, SIG_EOCD, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralTotalSize, true);
  view.setUint32(offset + 16, centralStart, true);
  view.setUint16(offset + 20, 0, true); // comment length

  return out;
}

async function inflateRawBytes(compressed) {
  if (typeof DecompressionStream !== 'function') {
    throw new ZipCodecError(
      'DEFLATE_UNSUPPORTED',
      'This environment cannot decompress DEFLATE-compressed ZIP entries.'
    );
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(compressed).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;

  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/**
 * Parses and integrity-checks a ZIP-compatible Uint8Array.
 * Returns Map<string, Uint8Array>.
 */
export async function parseZipArchive(bytes) {
  const u8 = bytes instanceof Uint8Array
    ? bytes
    : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);

  if (!u8 || u8.byteLength < 22) {
    throw new ZipCodecError('TRUNCATED_ARCHIVE', 'File is too small to be a valid .mmt ZIP archive.');
  }

  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  // Locate EOCD record (scanning back up to 65557 bytes)
  const minEocdOffset = Math.max(0, u8.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = u8.byteLength - 22; i >= minEocdOffset; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === u8.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }

  if (eocdOffset === -1) {
    throw new ZipCodecError('INVALID_ZIP', 'File is not a valid ZIP-compatible .mmt archive.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);

  if (centralOffset + centralSize > eocdOffset) {
    throw new ZipCodecError('CORRUPT_CENTRAL_DIR', 'ZIP central directory exceeds archive bounds.');
  }

  const files = new Map();
  let cdCursor = centralOffset;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cdCursor + 46 > centralOffset + centralSize) {
      throw new ZipCodecError('TRUNCATED_CENTRAL_DIR', 'Truncated ZIP central directory record.');
    }
    if (view.getUint32(cdCursor, true) !== SIG_CENTRAL_HEADER) {
      throw new ZipCodecError('INVALID_CENTRAL_HEADER', 'Corrupted ZIP central directory header.');
    }

    const method = view.getUint16(cdCursor + 10, true);
    const expectedCrc = view.getUint32(cdCursor + 16, true);
    const compSize = view.getUint32(cdCursor + 20, true);
    const uncompSize = view.getUint32(cdCursor + 24, true);
    const nameLen = view.getUint16(cdCursor + 28, true);
    const extraLen = view.getUint16(cdCursor + 30, true);
    const commentLen = view.getUint16(cdCursor + 32, true);
    const localHeaderOffset = view.getUint32(cdCursor + 42, true);

    const nameStart = cdCursor + 46;
    if (nameStart + nameLen + extraLen + commentLen > centralOffset + centralSize) {
      throw new ZipCodecError('TRUNCATED_CENTRAL_DIR', 'ZIP entry metadata exceeds central directory.');
    }

    const rawName = textDecoder.decode(u8.subarray(nameStart, nameStart + nameLen));
    const entryName = validateEntryName(rawName);
    cdCursor = nameStart + nameLen + extraLen + commentLen;

    // Skip directory entries cleanly
    if (entryName.endsWith('/')) continue;

    if (files.has(entryName)) {
      throw new ZipCodecError('DUPLICATE_ENTRY', `Duplicate entry in archive: "${entryName}"`);
    }

    if (localHeaderOffset + 30 > centralOffset) {
      throw new ZipCodecError('CORRUPT_LOCAL_HEADER', `Local header out of bounds for "${entryName}".`);
    }
    if (view.getUint32(localHeaderOffset, true) !== SIG_LOCAL_HEADER) {
      throw new ZipCodecError('INVALID_LOCAL_HEADER', `Corrupted local header for "${entryName}".`);
    }

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;

    if (dataEnd > centralOffset) {
      throw new ZipCodecError('TRUNCATED_ENTRY', `Truncated payload for "${entryName}".`);
    }

    const rawSlice = u8.subarray(dataStart, dataEnd);
    let extracted;
    if (method === 0) {
      extracted = rawSlice.slice();
    } else if (method === 8) {
      try {
        extracted = await inflateRawBytes(rawSlice);
      } catch (err) {
        if (err instanceof ZipCodecError) throw err;
        throw new ZipCodecError('DECOMPRESS_FAILED', `Failed to decompress "${entryName}".`);
      }
    } else {
      throw new ZipCodecError('UNSUPPORTED_COMPRESSION', `Unsupported ZIP method ${method} for "${entryName}".`);
    }

    if (extracted.byteLength !== uncompSize) {
      throw new ZipCodecError('SIZE_MISMATCH', `Size mismatch for "${entryName}".`);
    }
    if (crc32(extracted) !== expectedCrc) {
      throw new ZipCodecError('CRC_MISMATCH', `CRC-32 integrity check failed for "${entryName}".`);
    }

    files.set(entryName, extracted);
  }

  return files;
}
