/*
 * Memory-bound import probe, executed in its own process by scan-http.test.ts.
 * The synthetic packet is streamed frame-by-frame to disk, so its generation
 * never holds the packet or its point arrays in resident memory. The import
 * side then reads that file sequentially through the scan intake.
 *
 * Usage: node memory-import.js TARGET_BYTES CHUNK
 */
import { mkdtemp, rm, open, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from '../examples/scenario.js';
import {
  encodeEndFrame,
  encodeHeaderFrame,
  encodeStripFrame,
  MAX_SCAN_POINTS_PER_FRAME,
  SCAN_DIGEST_BYTES,
  SCAN_HEADER_BYTES,
  type ScanStrip,
} from '../src/protocol/scan-format.js';

const target = Number(process.argv[2]);
const chunkSize = Number(process.argv[3] ?? 16384);
if (!Number.isSafeInteger(target) || target < 1) {
  throw new Error('target packet size must be a positive integer');
}

const directory = await mkdtemp(join(tmpdir(), 'scan-memory-'));
const packetPath = join(directory, 'large-scan.bin');
const dbPath = join(directory, 'register.sqlite');

const headerFrame = encodeHeaderFrame({
  id: 'SCAN-BIG-ARR',
  objectId: 'DRUM-17',
  institution: 'HOST',
  instrument: 'METER-A',
  phase: 'arrival',
  observedAt: 200,
});
const moistureFrame = encodeStripFrame({
  zone: 'RIM', metric: 'moisture', stripId: 1,
  positions: Uint32Array.from([0]), values: Int32Array.from([120]),
});
const baseFrame = encodeStripFrame({
  zone: 'BASE', metric: 'width', stripId: 1,
  positions: Uint32Array.from([0]), values: Int32Array.from([22]),
});
const perFrame = MAX_SCAN_POINTS_PER_FRAME;
const fixedOverhead = SCAN_HEADER_BYTES + SCAN_DIGEST_BYTES + 4 + headerFrame.length +
  4 + moistureFrame.length + 4 + baseFrame.length;
// Measure one real frame so the size math stays correct if the wire encoding
// changes; the probe never stores more than a single frame at a time.
const frameCost = (points: number): number => 4 + encodeStripFrame({
  zone: 'RIM', metric: 'width', stripId: 1,
  positions: new Uint32Array(points), values: new Int32Array(points),
}).length;
const fullCost = frameCost(perFrame);
const slope = fullCost - frameCost(perFrame - 1);
const intercept = fullCost - slope * perFrame;
const linearCost = (points: number): number => intercept + slope * points;
const endFrame = encodeEndFrame(0, 0);
const fixedTotal = fixedOverhead + 4 + endFrame.length;

// Pure arithmetic convergence: choose frame counts so the packet is the
// largest valid packet not exceeding the target (which is the 64 MiB budget).
let fullFrames = Math.max(0, Math.ceil((target - fixedTotal) / fullCost));
let lastPoints = perFrame;
while (fixedTotal + fullFrames * fullCost + linearCost(lastPoints) > target) {
  lastPoints -= 1;
  if (lastPoints === 0) {
    fullFrames = Math.max(0, fullFrames - 1);
    lastPoints = perFrame;
  }
}
const measuredEnd = encodeEndFrame(fullFrames * perFrame + lastPoints + 2, fullFrames + 3);
const bodyLength = 4 + headerFrame.length + fullFrames * fullCost + linearCost(lastPoints) +
  4 + moistureFrame.length + 4 + baseFrame.length + 4 + measuredEnd.length;
const envelope = Buffer.alloc(SCAN_HEADER_BYTES);
Buffer.from('CDSK', 'ascii').copy(envelope);
envelope[4] = 2;
envelope[5] = 3;
envelope.writeUInt16LE(0, 6);
envelope.writeUInt32LE(bodyLength, 8);
envelope.writeUInt32LE(0, 12);

const handle = await open(packetPath, 'w');
const hash = createHash('sha256');
const writeFrame = async (frame: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(frame.length);
  await handle.write(length);
  await handle.write(frame);
  hash.update(length);
  hash.update(frame);
};
try {
  await handle.write(envelope);
  hash.update(envelope);
  await writeFrame(headerFrame);
  for (let strip = 1; strip <= fullFrames; strip += 1) {
    const positions = new Uint32Array(perFrame);
    const values = new Int32Array(perFrame);
    for (let index = 0; index < perFrame; index += 1) {
      const position = (strip - 1) * perFrame + index;
      positions[index] = position;
      values[index] = position % 997 === 0 ? 166 : 160;
    }
    await writeFrame(encodeStripFrame(
      { zone: 'RIM', metric: 'width', stripId: strip, positions, values }));
  }
  if (lastPoints > 0) {
    const positions = new Uint32Array(lastPoints);
    const values = new Int32Array(lastPoints);
    for (let index = 0; index < lastPoints; index += 1) {
      const position = fullFrames * perFrame + index;
      positions[index] = position;
      values[index] = 160;
    }
    await writeFrame(encodeStripFrame({ zone: 'RIM', metric: 'width',
      stripId: fullFrames + 1, positions, values }));
  }
  await writeFrame(moistureFrame);
  await writeFrame(baseFrame);
  const stripTotal = fullFrames + 3;
  const pointTotal = fullFrames * perFrame + lastPoints + 2;
  await writeFrame(encodeEndFrame(pointTotal, stripTotal));
  await handle.write(hash.digest());
  const packetBytes = SCAN_HEADER_BYTES + bodyLength + SCAN_DIGEST_BYTES;
  // Point frames grow in eight-byte steps, so a fully packed packet may land
  // up to seven bytes short of an arbitrary target.
  if (packetBytes < target - 7) {
    throw new Error(`synthetic packet only reached ${packetBytes} bytes`);
  }
} finally {
  await handle.close();
}
globalThis.gc?.();

const desk = setup(dbPath);
globalThis.gc?.();
await new Promise(resolve => setImmediate(resolve));
const baseline = process.memoryUsage.rss();

let reads = 0;
const stream = (async function* () {
  const file = await open(packetPath, 'r');
  try {
    let position = 0;
    for (;;) {
      // Allocate per read: the parser may retain a tail view until the next
      // frame is complete, so a shared buffer would overwrite it.
      const buffer = Buffer.allocUnsafe(chunkSize);
      const result = await file.read(buffer, 0, buffer.length, position);
      if (result.bytesRead === 0) {
        break;
      }
      reads += 1;
      yield buffer.subarray(0, result.bytesRead);
      position += result.bytesRead;
    }
  } finally {
    await file.close();
  }
})();

const accepted = await desk.scans.accept(stream);
globalThis.gc?.();
await new Promise(resolve => setImmediate(resolve));
const after = process.memoryUsage.rss();
const rssDelta = after - baseline;

const summary = desk.scans.summary('SCAN-BIG-ARR');
console.log(JSON.stringify({
  packetBytes: (await stat(packetPath)).size,
  reads,
  baselineRss: baseline,
  afterRss: after,
  rssDelta,
  totalPoints: accepted.scan.totalPoints,
  storedPoints: summary.totalPoints,
  runCount: summary.runCount,
  zones: summary.zones.map(row => ({ key: `${row.zone}/${row.metric}`, points: row.points })),
}));
desk.close();
await rm(directory, { recursive: true, force: true });
if (rssDelta > 48 * 1024 * 1024) {
  process.exitCode = 3;
}
