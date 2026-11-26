// Read the HAR member of an ordinary ZIP32 archive in memory. Payload attachments
// are never decompressed. Member names and input contents stay out of diagnostics.
export class CaptureArchiveError extends Error {}

const harLimit = 128 * 1024 * 1024;
const invalid = () => new CaptureArchiveError('The ZIP directory or HAR member is damaged. Export the capture again.');
const unsupported = () => new CaptureArchiveError('This ZIP format is unsupported. Extract the HAR and open it directly.');
const utf8 = new TextDecoder('utf-8', { fatal: true });
const macMetadataPrefix = new TextEncoder().encode('__MACOSX/');
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let n = i;
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = (value >>> 8) ^ crcTable[(value ^ byte) & 255];
  return (value ^ 0xffffffff) >>> 0;
}

function findHar(bytes, view) {
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  // A ZIP may end with a 65,535-byte comment. Check its length to distinguish
  // an actual end record from the same byte sequence inside a comment.
  let end = bytes.length - 22;
  const lower = Math.max(0, end - 65535);
  let zip64 = false;
  for (; end >= lower; end--) {
    if (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length) continue;
    if (u32(end + 16) + u32(end + 12) === end) break;
    if (end >= 20 && u32(end - 20) === 0x07064b50) zip64 = true;
  }
  if (end < lower) throw zip64 ? unsupported() : invalid();
  const count = u16(end + 10);
  let offset = u32(end + 16);
  const start = offset;
  if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count ||
      offset === 0xffffffff || u32(end + 12) === 0xffffffff) throw unsupported();
  let member;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || u32(offset) !== 0x02014b50) throw invalid();
    const nameStart = offset + 46;
    const nameEnd = nameStart + u16(offset + 28);
    const next = nameEnd + u16(offset + 30) + u16(offset + 32);
    if (next > end) throw invalid();
    const name = bytes.subarray(nameStart, nameEnd);
    // Match the ASCII extension without interpreting or exposing filenames.
    if (name.length >= 4 && name.at(-4) === 46 && (name.at(-3) | 32) === 104 &&
        (name.at(-2) | 32) === 97 && (name.at(-1) | 32) === 114) {
      const base = name.lastIndexOf(47) + 1;
      // Finder stores a sidecar such as __MACOSX/captures/._before.har.
      if (name[base] === 46 && name[base + 1] === 95 && macMetadataPrefix.every((b, i) => b === name[i])) {
        offset = next;
        continue;
      }
      if (member) throw new CaptureArchiveError('The ZIP contains multiple HAR files. Extract the one you want to inspect.');
      if (u16(offset + 34) || u16(offset + 8) & 0x41) throw unsupported();
      member = { name, flags: u16(offset + 8), method: u16(offset + 10), crc: u32(offset + 16),
        packed: u32(offset + 20), size: u32(offset + 24), local: u32(offset + 42) };
    }
    offset = next;
  }
  if (offset !== end) throw invalid();
  if (!member) throw new CaptureArchiveError('The ZIP contains no HAR file. Choose a Playwright HAR archive or a plain HAR.');
  const { local, flags, method, name, size, packed } = member;
  if (size === 0xffffffff || packed === 0xffffffff || local === 0xffffffff) throw unsupported();
  if (size > harLimit) throw new CaptureArchiveError('The HAR inside the ZIP exceeds 128 MiB. Extract it and open it directly.');
  if (method !== 0 && method !== 8) throw unsupported();
  if (local + 30 > start || u32(local) !== 0x04034b50 || u16(local + 6) !== flags ||
      u16(local + 8) !== method || u16(local + 26) !== name.length) throw invalid();
  const dataStart = local + 30 + name.length + u16(local + 28);
  if (dataStart + packed > start || !name.every((b, i) => b === bytes[local + 30 + i])) throw invalid();
  if (!(flags & 8) && (u32(local + 14) !== member.crc || u32(local + 18) !== packed || u32(local + 22) !== size)) throw invalid();
  return { ...member, data: bytes.subarray(dataStart, dataStart + packed) };
}

async function inflateMember(member) {
  if (member.method === 0) return member.data;
  let inflater;
  try { inflater = new DecompressionStream('deflate-raw'); } catch { throw unsupported(); }
  const stream = new Blob([member.data]).stream().pipeThrough(inflater);
  const reader = stream.getReader();
  const output = new Uint8Array(member.size);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > output.length - used) {
        await reader.cancel();
        throw invalid();
      }
      output.set(value, used);
      used += value.length;
    }
  } catch { throw invalid(); }
  finally { reader.releaseLock(); }
  if (used !== member.size) throw invalid();
  return output;
}

export async function parseCaptureBytes(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = bytes.length >= 4 ? view.getUint32(0, true) : 0;
  const zip = signature === 0x04034b50 || signature === 0x06054b50 || signature === 0x08074b50;
  if (zip) {
    const member = findHar(bytes, view);
    bytes = await inflateMember(member);
    if (bytes.length !== member.size || crc32(bytes) !== member.crc) throw invalid();
  }
  try { return JSON.parse(utf8.decode(bytes)); } catch {
    if (zip) throw new CaptureArchiveError('The HAR inside the ZIP is not valid UTF-8 JSON. Export the capture again.');
    throw Error('Invalid UTF-8 JSON. Export a HAR file from the browser Network panel.');
  }
}
