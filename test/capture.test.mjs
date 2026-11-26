import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { parseCaptureBytes, CaptureArchiveError } from '../src/capture.mjs';

const har = { log: { entries: [] } };
const json = Buffer.from(JSON.stringify(har));
function checksum(bytes) {
  let value = -1;
  for (const byte of bytes) {
    value ^= byte;
    for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return ~value >>> 0;
}
// Independent ZIP writer for both local-size and streaming data-descriptor variants.
function archive(entries, comment = '') {
  const files = [], directory = [];
  let position = 0;
  for (const [filename, contents, method = 8, flags = 0] of entries) {
    const name = Buffer.from(filename);
    const raw = Buffer.from(contents);
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const sizes = Buffer.alloc(12);
    sizes.writeUInt32LE(checksum(raw));
    sizes.writeUInt32LE(data.length, 4);
    sizes.writeUInt32LE(raw.length, 8);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6); header.writeUInt16LE(method, 8);
    if (!(flags & 8)) sizes.copy(header, 14);
    header.writeUInt16LE(name.length, 26);
    files.push(header, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    header.copy(central, 8, 6, 14); sizes.copy(central, 16);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(position, 42);
    directory.push(central, name);
    position += header.length + name.length + data.length;
    if (flags & 8) { files.push(sizes); position += sizes.length; }
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(position, 16); end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([...files, central, end, Buffer.from(comment)]);
}

test('reads plain UTF-8 and one stored or deflated HAR, including streamed ZIP metadata', async () => {
  assert.deepEqual(await parseCaptureBytes(Buffer.concat([Buffer.from([239,187,191]),json])), har);
  for (const method of [0, 8]) {
    for (const flags of [0, 8, 2048]) {
      const bytes = archive([['body.json', '[not the recording]', 99], ['抓包/TRACE.HAR', json, method, flags]], 'comment');
      assert.deepEqual(await parseCaptureBytes(bytes), har);
    }
  }
  const comment = 'PK' + String.fromCharCode(5, 6) + '\0'.repeat(18);
  assert.deepEqual(await parseCaptureBytes(archive([['one.har', json]], comment)), har);
  const macZip = archive([['__MACOSX/项目/._one.har', Buffer.from([0,5,22,7])], ['项目/one.har', json]]);
  assert.deepEqual(await parseCaptureBytes(macZip), har);
  await assert.rejects(parseCaptureBytes(archive([['._custom.har', json], ['one.har',json]])), /multiple HAR/);
});
test('rejects an empty, ambiguous, encrypted, or unsupported recording with a shareable error', async () => {
  for (const [entries, re] of [
    [[], /no HAR file/], [[['assets/private.json',json]], /no HAR file/],
    [[['private-one.har',json],['private-two.har',json]], /multiple HAR/],
    [[['private.har',json,0,1]], /unsupported/], [[['private.har',json,99]], /unsupported/],
    [[['private.har',Buffer.from([0xff])]], /UTF-8 JSON/],
  ]) {
    await assert.rejects(parseCaptureBytes(archive(entries)), error =>
      error instanceof CaptureArchiveError && re.test(error.message) && !error.message.includes('private'));
  }
});
test('checks HAR integrity, member boundaries, actual output length and declared size limit', async () => {
  const original = archive([['case.har',json,8,8]]);
  const end = original.length - 22;
  const central = original.readUInt32LE(end + 16);
  for (const modify of [
    b => b.writeUInt32LE(12, central + 16),
    b => b.writeUInt32LE(1, central + 24),
    b => b.writeUInt32LE(json.length + 1, central + 24),
    b => b.writeUInt32LE(128 * 1024 * 1024 + 1, central + 24),
    b => b.writeUInt32LE(central, central + 42),
    b => b.writeUInt32LE(b.length, central + 20),
    b => b.fill(0xff, 38, 42),
    b => b.writeUInt16LE(44, end + 20),
    b => b.writeUInt16LE(1, end + 4),
  ]) {
    const bad = Buffer.from(original);
    modify(bad);
    await assert.rejects(parseCaptureBytes(bad), CaptureArchiveError);
  }
});
