import { createHash, type Hash } from 'node:crypto';
import { DeskFault, digest, integer, Reader, token, Writer } from './format.js';
import { METRICS, type Metric, type Phase } from './survey.js';

export const MAX_SCAN_PACKET = 64 * 1024 * 1024;
export const MAX_SCAN_FRAME = 16 * 1024;
export const MAX_SCAN_POINTS_PER_FRAME = 2000;
export const SCAN_HEADER_BYTES = 16;
export const SCAN_DIGEST_BYTES = 32;

const scanMagic = Buffer.from('CDSK', 'ascii');
const SCAN_VERSION = 2;
const SCAN_KIND = 3;
const FRAME_HEADER = 1;
const FRAME_STRIP = 2;
const FRAME_END = 3;

export interface ScanHeader {
  id: string;
  objectId: string;
  institution: string;
  instrument: string;
  phase: Phase;
  observedAt: number;
}

export interface ScanStrip {
  zone: string;
  metric: Metric;
  stripId: number;
  positions: Uint32Array;
  values: Int32Array;
}

export interface ScanPacketMeta extends ScanHeader {
  fingerprint: string;
  totalPoints: number;
  stripCount: number;
}

export interface ScanSink {
  onHeader(header: ScanHeader): void;
  onStrip(strip: ScanStrip): void;
}

function encodeHeaderFrame(header: ScanHeader): Buffer {
  const writer = new Writer();
  writer.byte(FRAME_HEADER);
  writer.string(token(header.id, 'scan id'), 'scan id', 40);
  writer.string(token(header.objectId, 'object id'), 'object id', 40);
  writer.string(token(header.institution, 'institution'), 'institution', 40);
  writer.string(token(header.instrument, 'instrument'), 'instrument', 40);
  if (header.phase !== 'arrival' && header.phase !== 'return') {
    throw new DeskFault('invalid', 'unsupported scan phase');
  }
  writer.byte(header.phase === 'arrival' ? 1 : 2);
  writer.time(header.observedAt);
  return writer.finish();
}

function encodeStripFrame(strip: ScanStrip): Buffer {
  if (strip.positions.length !== strip.values.length || !strip.positions.length) {
    throw new DeskFault('invalid', 'a scan strip must contain paired positions and values');
  }
  if (strip.positions.length > MAX_SCAN_POINTS_PER_FRAME) {
    throw new DeskFault('too-large', 'scan strip frame exceeds its point budget');
  }
  const writer = new Writer();
  writer.byte(FRAME_STRIP);
  writer.string(token(strip.zone, 'zone'), 'zone', 40);
  const metricIndex = METRICS.indexOf(strip.metric);
  if (metricIndex === -1) {
    throw new DeskFault('invalid', 'unsupported scan metric');
  }
  writer.byte(metricIndex + 1);
  writer.u32(integer(strip.stripId, 'strip id', 0, 4_294_967_295));
  writer.u32(strip.positions.length);
  for (let index = 0; index < strip.positions.length; index += 1) {
    writer.u32(strip.positions[index] as number);
    writer.i32(strip.values[index] as number);
  }
  return writer.finish();
}

function encodeEndFrame(totalPoints: number, stripCount: number): Buffer {
  const writer = new Writer();
  writer.byte(FRAME_END);
  writer.u32(integer(totalPoints, 'scan point count', 0, 4_294_967_295));
  writer.u32(integer(stripCount, 'scan strip count', 0, 4_294_967_295));
  return writer.finish();
}

export { encodeHeaderFrame, encodeStripFrame, encodeEndFrame };

/**
 * Builds a version 2 scan envelope. Frames stay individually small; only the
 * generator holds them, an importing service never reconstructs this array.
 */
export class ScanPacketWriter {
  private readonly frames: Buffer[] = [];
  private totalPoints = 0;
  private stripCount = 0;
  private headerSeen = false;
  private finished = false;

  header(header: ScanHeader): void {
    if (this.headerSeen) {
      throw new DeskFault('invalid', 'a scan packet has exactly one header frame');
    }
    this.frames.push(encodeHeaderFrame(header));
    this.headerSeen = true;
  }

  strip(strip: ScanStrip): void {
    if (!this.headerSeen || this.finished) {
      throw new DeskFault('invalid', 'scan strips must follow the header and precede the end frame');
    }
    this.frames.push(encodeStripFrame(strip));
    this.totalPoints += strip.positions.length;
    this.stripCount += 1;
  }

  finish(): Buffer {
    if (!this.headerSeen) {
      throw new DeskFault('invalid', 'a scan packet requires a header frame');
    }
    if (this.finished) {
      throw new DeskFault('invalid', 'a scan packet has exactly one end frame');
    }
    this.finished = true;
    this.frames.push(encodeEndFrame(this.totalPoints, this.stripCount));
    const bodyWriter = new Writer();
    for (const frame of this.frames) {
      bodyWriter.u32(frame.length);
      bodyWriter.bytes(frame);
    }
    const body = bodyWriter.finish();
    if (SCAN_HEADER_BYTES + body.length + SCAN_DIGEST_BYTES > MAX_SCAN_PACKET) {
      throw new DeskFault('too-large', 'scan packet exceeds its byte budget');
    }
    const envelope = Buffer.alloc(SCAN_HEADER_BYTES);
    scanMagic.copy(envelope);
    envelope[4] = SCAN_VERSION;
    envelope[5] = SCAN_KIND;
    envelope.writeUInt16LE(0, 6);
    envelope.writeUInt32LE(body.length, 8);
    envelope.writeUInt32LE(0, 12);
    const signed = Buffer.concat([envelope, body]);
    return Buffer.concat([signed, digest(signed)]);
  }
}

type ParserState = 'envelope' | 'frames' | 'trailer' | 'done';

/**
 * One-pass, bounded-memory parser for scan packets. Every pushed byte is
 * consumed immediately or retained in a carry buffer no larger than one frame
 * plus the envelope header. The running digest covers exactly the signed
 * prefix, so the input stream is never rewound or re-read.
 */
export class ScanStreamParser {
  private readonly chunks: Buffer[] = [];
  private buffered = 0;
  private readonly hash: Hash = createHash('sha256');
  private state: ParserState = 'envelope';
  private signedTotal = 0;
  private bodyRemaining = 0;
  private absoluteOffset = 0;
  private hashed = 0;
  private frameCount = 0;
  private stripCount = 0;
  private pointCount = 0;
  private endSeen = false;
  private fingerprint = '';

  constructor(private readonly sink: ScanSink) {}

  push(chunk: Buffer): void {
    if (this.state === 'done') {
      throw new DeskFault('invalid', 'scan parser received bytes after completion');
    }
    if (!chunk.length) {
      return;
    }
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    this.drain();
  }

  finish(): ScanPacketMeta {
    if (this.state !== 'done' || this.buffered !== 0) {
      throw new DeskFault('invalid', 'scan packet ended before its declared trailer', this.absoluteOffset);
    }
    if (!this.endSeen) {
      throw new DeskFault('invalid', 'scan packet is missing its end frame');
    }
    return { ...this.headerResult, fingerprint: this.fingerprint,
      totalPoints: this.pointCount, stripCount: this.stripCount };
  }

  private headerResult!: ScanHeader;

  private drain(): void {
    if (this.state === 'envelope') {
      if (this.buffered < SCAN_HEADER_BYTES) {
        return;
      }
      const envelope = this.take(SCAN_HEADER_BYTES);
      if (!envelope.subarray(0, 4).equals(scanMagic)) {
        throw new DeskFault('invalid', 'unrecognized scan packet identifier', 0);
      }
      if (envelope[4] !== SCAN_VERSION) {
        throw new DeskFault('invalid', 'unsupported scan packet version', 4);
      }
      if (envelope[5] !== SCAN_KIND) {
        throw new DeskFault('invalid', 'scan packet has the wrong purpose', 5);
      }
      if (envelope.readUInt16LE(6) !== 0 || envelope.readUInt32LE(12) !== 0) {
        throw new DeskFault('invalid', 'reserved scan header bytes must be zero', 6);
      }
      const bodyLength = envelope.readUInt32LE(8);
      if (!bodyLength) {
        throw new DeskFault('invalid', 'scan packet declares an empty body', 8);
      }
      this.signedTotal = SCAN_HEADER_BYTES + bodyLength;
      // The envelope was consumed before its declared length was known, so
      // fold it into the digest now that the signed boundary is established.
      this.hash.update(Buffer.from(envelope));
      this.hashed = SCAN_HEADER_BYTES;
      if (this.signedTotal + SCAN_DIGEST_BYTES > MAX_SCAN_PACKET) {
        throw new DeskFault('too-large', 'scan packet exceeds its byte budget');
      }
      this.bodyRemaining = bodyLength;
      this.state = 'frames';
    }
    while (this.state === 'frames') {
      if (this.bodyRemaining === 0) {
        this.state = 'trailer';
        break;
      }
      if (this.buffered < 4) {
        return;
      }
      const frameOffset = this.absoluteOffset;
      const length = Buffer.concat(this.peek(4)).readUInt32LE();
      if (!length || length > MAX_SCAN_FRAME || length > this.bodyRemaining - 4) {
        throw new DeskFault('invalid', 'invalid scan frame length', frameOffset);
      }
      if (this.buffered < 4 + length) {
        return;
      }
      this.take(4);
      const body = this.take(length);
      this.bodyRemaining -= 4 + length;
      this.readFrame(body, frameOffset);
    }
    if (this.state === 'trailer') {
      if (this.buffered < SCAN_DIGEST_BYTES) {
        return;
      }
      const stored = this.take(SCAN_DIGEST_BYTES);
      this.fingerprint = this.hash.digest('hex');
      if (stored.toString('hex') !== this.fingerprint) {
        throw new DeskFault('invalid', 'scan packet checksum does not match',
          this.absoluteOffset - SCAN_DIGEST_BYTES);
      }
      if (this.buffered !== 0) {
        throw new DeskFault('invalid', 'unexpected trailing bytes after the scan packet',
          this.absoluteOffset);
      }
      this.state = 'done';
    }
  }

  private readFrame(body: Buffer, frameOffset: number): void {
    const reader = new Reader(body, frameOffset);
    const kind = reader.byte();
    this.frameCount += 1;
    if (this.frameCount === 1 && kind !== FRAME_HEADER) {
      throw new DeskFault('invalid', 'first scan frame must be the header', frameOffset);
    }
    if (this.endSeen) {
      throw new DeskFault('invalid', 'the end frame must be the final scan frame', frameOffset);
    }
    if (kind === FRAME_HEADER) {
      if (this.frameCount !== 1) {
        throw new DeskFault('invalid', 'a scan packet has exactly one header frame', frameOffset);
      }
      const id = token(reader.string('scan id', 40), 'scan id');
      const objectId = token(reader.string('object id', 40), 'object id');
      const institution = token(reader.string('institution', 40), 'institution');
      const instrument = token(reader.string('instrument', 40), 'instrument');
      const phaseByte = reader.byte();
      if (phaseByte !== 1 && phaseByte !== 2) {
        throw new DeskFault('invalid', 'unsupported scan phase', reader.offset - 1);
      }
      const observedAt = reader.time();
      reader.end();
      this.headerResult = {
        id, objectId, institution, instrument,
        phase: phaseByte === 1 ? 'arrival' : 'return', observedAt,
      };
      this.sink.onHeader(this.headerResult);
      return;
    }
    if (kind === FRAME_STRIP) {
      const zone = token(reader.string('zone', 40), 'zone');
      const metric = METRICS[reader.byte() - 1];
      if (!metric) {
        throw new DeskFault('invalid', 'unsupported scan metric', reader.offset - 1);
      }
      const stripId = reader.u32();
      const count = reader.u32();
      if (!count || count > MAX_SCAN_POINTS_PER_FRAME) {
        throw new DeskFault('invalid', 'invalid scan point count', reader.offset - 4);
      }
      const positions = new Uint32Array(count);
      const values = new Int32Array(count);
      for (let index = 0; index < count; index += 1) {
        positions[index] = reader.u32();
        values[index] = reader.i32();
      }
      reader.end();
      this.pointCount += count;
      this.stripCount += 1;
      if (!Number.isSafeInteger(this.pointCount)) {
        throw new DeskFault('too-large', 'scan packet contains too many points');
      }
      this.sink.onStrip({ zone, metric, stripId, positions, values });
      return;
    }
    if (kind === FRAME_END) {
      const totalPoints = reader.u32();
      const declaredStrips = reader.u32();
      reader.end();
      if (!totalPoints || !declaredStrips ||
          totalPoints !== this.pointCount || declaredStrips !== this.stripCount) {
        throw new DeskFault('invalid', 'scan end frame does not match the streamed observations', frameOffset);
      }
      this.endSeen = true;
      return;
    }
    throw new DeskFault('invalid', 'unrecognized scan frame kind', frameOffset);
  }

  /**
   * Copies the first size queued bytes without consuming them, so frame
   * boundaries can be tested before a complete frame has arrived.
   */
  private peek(size: number): Buffer[] {
    if (size > this.buffered) {
      throw new DeskFault('invalid', 'truncated scan field', this.absoluteOffset);
    }
    const parts: Buffer[] = [];
    let needed = size;
    for (const chunk of this.chunks) {
      if (needed === 0) {
        break;
      }
      if (chunk.length <= needed) {
        parts.push(chunk);
        needed -= chunk.length;
      } else {
        parts.push(chunk.subarray(0, needed));
        needed = 0;
      }
    }
    return parts;
  }

  /**
   * Removes exactly size bytes from the queued chunks and folds every signed
   * prefix byte into the running digest. Returned slices never outlive the
   * current frame because callers parse them immediately.
   */
  private take(size: number): Buffer {
    if (size > this.buffered) {
      throw new DeskFault('invalid', 'truncated scan field', this.absoluteOffset);
    }
    const parts: Buffer[] = [];
    let needed = size;
    while (needed > 0) {
      const head = this.chunks[0] as Buffer;
      if (head.length <= needed) {
        parts.push(head);
        needed -= head.length;
        this.chunks.shift();
      } else {
        parts.push(head.subarray(0, needed));
        this.chunks[0] = head.subarray(needed);
        needed = 0;
      }
    }
    const result = parts.length === 1 ? parts[0] as Buffer : Buffer.concat(parts, size);
    this.buffered -= size;
    const start = this.absoluteOffset;
    this.absoluteOffset += size;
    // Only the signed prefix [0, signedTotal) enters the digest. A take that
    // straddles the boundary contributes just its in-range slice, and the
    // trailer itself contributes nothing.
    if (start < this.signedTotal) {
      const coverEnd = Math.min(start + size, this.signedTotal);
      this.hash.update(Buffer.from(result.subarray(0, coverEnd - start)));
      this.hashed = coverEnd;
    }
    return result;
  }
}
