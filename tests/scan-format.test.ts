import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DeskFault, digest } from '../src/protocol/format.js';
import { MAX_SCAN_FRAME, MAX_SCAN_PACKET, ScanPacketWriter, ScanStreamParser,
  type ScanHeader, type ScanStrip } from '../src/protocol/scan-format.js';

const header: ScanHeader = {
  id: 'SCAN-1', objectId: 'DRUM-17', institution: 'HOST', instrument: 'METER-A',
  phase: 'arrival', observedAt: 200,
};

const strip = (stripId: number, positions: number[], values: number[],
  zone = 'RIM', metric: 'width' | 'moisture' = 'width'): ScanStrip => ({
  zone, metric, stripId,
  positions: Uint32Array.from(positions),
  values: Int32Array.from(values),
});

function packet(): Buffer {
  const writer = new ScanPacketWriter();
  writer.header(header);
  writer.strip(strip(1, [0, 1, 2], [160, 161, 162]));
  writer.strip(strip(2, [2, 3], [162, 163], 'RIM'));
  return writer.finish();
}

async function collect(chunks: AsyncIterable<Buffer> | Buffer[],
  sink: ConstructorParameters<typeof ScanStreamParser>[0]) {
  const parser = new ScanStreamParser(sink);
  for await (const chunk of chunks) {
    parser.push(chunk);
  }
  return parser.finish();
}

async function once(bytes: Buffer, chunkSize: number) {
  const strips: ScanStrip[] = [];
  const seen: ScanHeader[] = [];
  const chunks: Buffer[] = [];
  for (let index = 0; index < bytes.length; index += chunkSize) {
    chunks.push(bytes.subarray(index, Math.min(index + chunkSize, bytes.length)));
  }
  const meta = await collect(chunks, {
    onHeader: head => seen.push(head),
    onStrip: part => strips.push(part),
  });
  return { meta, strips, seen };
}

test('scan envelope carries a version 2 header, framed body and a sha-256 trailer', async () => {
  const bytes = packet();
  assert.deepEqual([...bytes.subarray(0, 4)], [0x43, 0x44, 0x53, 0x4b]);
  assert.equal(bytes[4], 2);
  assert.equal(bytes[5], 3);
  assert.equal(bytes.readUInt32LE(8), bytes.length - 48);
  assert.equal(bytes.subarray(-32).toString('hex'), digest(bytes.subarray(0, -32)).toString('hex'));
  const { meta, strips, seen } = await once(bytes, bytes.length);
  assert.equal(meta.fingerprint, bytes.subarray(-32).toString('hex'));
  assert.equal(meta.totalPoints, 5);
  assert.equal(meta.stripCount, 2);
  assert.deepEqual(seen[0], header);
  assert.deepEqual([...strips[0].positions], [0, 1, 2]);
  assert.deepEqual([...strips[1].values], [162, 163]);
});

test('equivalent chunking, one-byte delivery and empty segments yield the same parse', async () => {
  const bytes = packet();
  const reference = await once(bytes, bytes.length);
  for (const chunkSize of [1, 2, 3, 5, 7, 13, 16, 31, 64, 100, bytes.length]) {
    const result = await once(bytes, chunkSize);
    assert.equal(result.meta.fingerprint, reference.meta.fingerprint);
    assert.equal(result.meta.totalPoints, reference.meta.totalPoints);
    assert.deepEqual(result.strips.map(part => [...part.positions]),
      reference.strips.map(part => [...part.positions]));
  }
  // Explicit empty segments must be ignored without changing the result.
  const parser = new ScanStreamParser({ onHeader() {}, onStrip() {} });
  parser.push(Buffer.alloc(0));
  for (let index = 0; index < bytes.length; index += 29) {
    parser.push(Buffer.alloc(0));
    parser.push(bytes.subarray(index, Math.min(index + 29, bytes.length)));
  }
  const meta = parser.finish();
  assert.equal(meta.fingerprint, reference.meta.fingerprint);
});

test('the running digest is computed without retaining the input', async () => {
  const bytes = packet();
  let retained = 0;
  const parser = new ScanStreamParser({ onHeader() {}, onStrip() {} });
  const carry = (): number => Number((parser as unknown as { buffered: number }).buffered);
  for (let index = 0; index < bytes.length; index += 33) {
    const chunk = bytes.subarray(index, Math.min(index + 33, bytes.length));
    parser.push(chunk);
    retained = Math.max(retained, carry());
  }
  const meta = parser.finish();
  assert.equal(meta.fingerprint, bytes.subarray(-32).toString('hex'));
  assert.ok(retained < MAX_SCAN_FRAME + 64, `carry buffer grew to ${retained}`);
});

test('truncation at every byte boundary is rejected before the digest is accepted', async () => {
  const bytes = packet();
  for (let length = 0; length < bytes.length; length += 1) {
    const parser = new ScanStreamParser({ onHeader() {}, onStrip() {} });
    parser.push(bytes.subarray(0, length));
    assert.throws(() => parser.finish(), (error: unknown) =>
      error instanceof DeskFault && error.code === 'invalid');
  }
  const parser = new ScanStreamParser({ onHeader() {}, onStrip() {} });
  parser.push(bytes);
  assert.equal(parser.finish().id, 'SCAN-1');
});

test('tampered bodies, trailing bytes and wrong envelopes fail even with a valid digest', async () => {
  const bytes = packet();
  const rehash = (content: Buffer) => Buffer.concat([content, digest(content)]);
  const damaged = Buffer.from(bytes);
  // Flip a byte inside the first strip payload while keeping the digest stale.
  damaged[24] ^= 1;
  await assert.rejects(once(damaged, damaged.length), /checksum/);
  const trailing = Buffer.concat([bytes, Buffer.of(0)]);
  await assert.rejects(once(trailing, trailing.length), /trailing bytes/);
  const wrongMagic = rehash(Buffer.from(bytes.subarray(0, -32)));
  wrongMagic[0] = 0;
  await assert.rejects(once(wrongMagic, wrongMagic.length), /identifier/);
  const wrongVersion = rehash(Buffer.from(bytes.subarray(0, -32)));
  wrongVersion[4] = 1;
  await assert.rejects(once(wrongVersion, wrongVersion.length), /version/);
  const wrongKind = rehash(Buffer.from(bytes.subarray(0, -32)));
  wrongKind[5] = 1;
  await assert.rejects(once(wrongKind, wrongKind.length), /purpose/);
  const reserved = rehash(Buffer.from(bytes.subarray(0, -32)));
  reserved[12] = 1;
  await assert.rejects(once(reserved, reserved.length), /reserved/);
});

test('frame length declarations cannot escape the body or the frame byte budget', async () => {
  const bytes = packet();
  const rehash = (content: Buffer) => Buffer.concat([content, digest(content)]);
  const oversized = rehash(Buffer.from(bytes.subarray(0, -32)));
  oversized.writeUInt32LE(MAX_SCAN_FRAME + 1, 16);
  await assert.rejects(once(oversized, oversized.length), /frame length/);
  const greedy = rehash(Buffer.from(bytes.subarray(0, -32)));
  greedy.writeUInt32LE(bytes.readUInt32LE(8) - 3, 16);
  await assert.rejects(once(greedy, greedy.length), /frame length/);
});

test('frame ordering, point counts and end-frame totals are validated', async () => {
  const noHeader = new ScanPacketWriter();
  assert.throws(() => noHeader.strip(strip(1, [0], [1])), /follow the header/);
  const noStrip = new ScanPacketWriter();
  noStrip.header(header);
  assert.doesNotThrow(() => noStrip.finish());
  const writer = new ScanPacketWriter();
  writer.header(header);
  assert.throws(() => writer.strip(strip(1, [], [])), /paired positions/);
  assert.throws(() => writer.strip({
    ...strip(1, [0], [1]), values: Int32Array.from([]),
  }), /paired positions/);
  const big = new ScanPacketWriter();
  big.header(header);
  assert.throws(() => big.strip(strip(1, Array.from({ length: 2001 }, (_, index) => index),
    Array.from({ length: 2001 }, () => 1))), /point budget/);
  const bytes = packet();
  const rehash = (content: Buffer) => Buffer.concat([content, digest(content)]);
  const wrongTotal = rehash(Buffer.from(bytes.subarray(0, -32)));
  wrongTotal.writeUInt32LE(99, bytes.length - 32 - 8);
  await assert.rejects(once(wrongTotal, wrongTotal.length), /end frame/);
});

test('the packet byte budget is enforced for both writer and parser', async () => {
  const writer = new ScanPacketWriter();
  writer.header(header);
  // Each single-point strip frame is roughly 30 bytes including its length prefix.
  assert.throws(() => {
    for (let index = 0; index < 3_000_000; index += 1) {
      writer.strip(strip(index + 1, [index], [index % 100]));
    }
    writer.finish();
  }, /byte budget/);
  const parser = new ScanStreamParser({ onHeader() {}, onStrip() {} });
  const headerOnly = packet().subarray(0, 16);
  const oversized = Buffer.from(headerOnly);
  oversized.writeUInt32LE(MAX_SCAN_PACKET - 15, 8);
  assert.throws(() => parser.push(oversized), /byte budget/);
});

test('hash helpers and independent re-hashing agree on the signed prefix', async () => {
  const bytes = packet();
  const parser = new ScanStreamParser({ onHeader() {}, onStrip() {} });
  parser.push(bytes);
  const meta = parser.finish();
  const manual = createHash('sha256').update(bytes.subarray(0, bytes.length - 32)).digest('hex');
  assert.equal(meta.fingerprint, manual);
});
