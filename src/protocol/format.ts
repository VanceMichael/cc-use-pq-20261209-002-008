import { createHash, timingSafeEqual } from 'node:crypto';

export const MAX_PACKET = 256 * 1024;
export const MAX_BODY = 64 * 1024;
export const MAX_ITEMS = 256;
const HEADER_BYTES = 16;
const DIGEST_BYTES = 32;
const magic = Buffer.from('CDSK', 'ascii');
const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });

export type FaultCode = 'invalid' | 'too-large' | 'missing' | 'conflict' | 'forbidden' | 'unavailable';

export class DeskFault extends Error {
  constructor(readonly code: FaultCode, message: string, readonly offset?: number) {
    super(message);
    this.name = 'DeskFault';
  }
}

export function digest(bytes: string | Uint8Array): Buffer {
  return createHash('sha256').update(bytes).digest();
}

export function sameDigest(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

export function token(value: string, label: string): string {
  if (typeof value !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{0,39}$/.test(value)) {
    throw new DeskFault('invalid', `${label} is not a valid identifier`);
  }
  return value;
}

export function text(value: string, label: string, limit: number): string {
  if (typeof value !== 'string' || !value.length || Buffer.byteLength(value) > limit ||
      /\p{Cc}|\p{Cs}/u.test(value) || value.trim() !== value) {
    throw new DeskFault('invalid', `${label} is empty, too long or contains invalid characters`);
  }
  return value;
}

export function integer(value: number, label: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new DeskFault('invalid', `${label} is outside its permitted range`);
  }
  return value;
}

export class Reader {
  private position = 0;

  constructor(private readonly bytes: Buffer, private readonly base = 0) {}

  get offset(): number {
    return this.position + this.base;
  }

  get remaining(): number {
    return this.bytes.length - this.position;
  }

  take(size: number): Buffer {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.remaining) {
      throw new DeskFault('invalid', 'truncated field', this.offset);
    }
    const result = this.bytes.subarray(this.position, this.position + size);
    this.position += size;
    return result;
  }

  byte(): number {
    return this.take(1).readUInt8();
  }

  u16(): number {
    return this.take(2).readUInt16LE();
  }

  u32(): number {
    return this.take(4).readUInt32LE();
  }

  i32(): number {
    return this.take(4).readInt32LE();
  }

  time(): number {
    const value = this.take(8).readBigUInt64LE();
    if (value > 8_640_000_000_000_000n) {
      throw new DeskFault('invalid', 'invalid observation time', this.offset - 8);
    }
    return Number(value);
  }

  string(label: string, maxLength: number, allowEmpty = false): string {
    const start = this.offset;
    const size = this.u16();
    if (size > maxLength) {
      throw new DeskFault('invalid', `${label} exceeds field limit`, start);
    }
    const wire = this.take(size);
    let decoded: string;
    try {
      decoded = utf8.decode(wire);
    } catch {
      throw new DeskFault('invalid', `${label} is not UTF-8`, start);
    }
    return allowEmpty && !size ? '' : text(decoded, label, maxLength);
  }

  end(): void {
    if (this.remaining) {
      throw new DeskFault('invalid', 'unexpected trailing bytes', this.offset);
    }
  }
}

export class Writer {
  private readonly parts: Buffer[] = [];

  byte(value: number): void {
    const bytes = Buffer.alloc(1);
    bytes.writeUInt8(integer(value, 'byte', 0, 255));
    this.parts.push(bytes);
  }

  u16(value: number): void {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16LE(integer(value, 'u16', 0, 65_535));
    this.parts.push(bytes);
  }

  u32(value: number): void {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(integer(value, 'u32', 0, 4_294_967_295));
    this.parts.push(bytes);
  }

  i32(value: number): void {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32LE(integer(value, 'i32', -2_147_483_648, 2_147_483_647));
    this.parts.push(bytes);
  }

  time(value: number): void {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(integer(value, 'time', 0, 8_640_000_000_000_000)));
    this.parts.push(bytes);
  }

  string(value: string, label: string, maxLength: number, allowEmpty = false): void {
    if (value || !allowEmpty) {
      text(value, label, maxLength);
    }
    const bytes = Buffer.from(value, 'utf8');
    this.u16(bytes.length);
    this.parts.push(bytes);
  }

  bytes(value: Buffer): void {
    this.parts.push(value);
  }

  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}

export type PacketKind = 'survey' | 'handoff';

export function encodeEnvelope(kind: PacketKind, records: readonly Buffer[]): Buffer {
  integer(records.length, 'number of records', 1, MAX_ITEMS);
  const body = new Writer();
  let budget = MAX_PACKET - HEADER_BYTES - DIGEST_BYTES;
  for (const record of records) {
    integer(record.length, 'record length', 1, MAX_BODY);
    budget -= 4 + record.length;
    if (budget < 0) {
      throw new DeskFault('too-large', 'packet exceeds its byte budget');
    }
    body.u32(record.length);
    body.bytes(record);
  }
  const data = body.finish();
  const header = Buffer.alloc(HEADER_BYTES);
  magic.copy(header);
  header[4] = 1;
  header[5] = kind === 'survey' ? 1 : 2;
  header.writeUInt16LE(records.length, 6);
  header.writeUInt32LE(data.length, 8);
  const signed = Buffer.concat([header, data]);
  return Buffer.concat([signed, digest(signed)]);
}

export interface Envelope {
  records: Reader[];
  fingerprint: string;
}

export function decodeEnvelope(bytes: Buffer, kind: PacketKind): Envelope {
  if (bytes.length > MAX_PACKET) {
    throw new DeskFault('too-large', 'packet exceeds its byte budget');
  }
  const reader = new Reader(bytes);
  if (!reader.take(4).equals(magic)) {
    throw new DeskFault('invalid', 'unrecognized packet identifier', 0);
  }
  if (reader.byte() !== 1) {
    throw new DeskFault('invalid', 'unsupported packet version', 4);
  }
  const type = kind === 'survey' ? 1 : 2;
  if (reader.byte() !== type) {
    throw new DeskFault('invalid', 'packet has the wrong purpose', 5);
  }
  const count = integer(reader.u16(), 'number of records', 1, MAX_ITEMS);
  const bodyLength = reader.u32();
  if (reader.u32() !== 0) {
    throw new DeskFault('invalid', 'reserved header bytes must be zero', 12);
  }
  if (bodyLength + DIGEST_BYTES !== reader.remaining) {
    throw new DeskFault('invalid', 'declared packet length does not match input', 8);
  }
  const body = new Reader(reader.take(bodyLength), HEADER_BYTES);
  const stored = reader.take(DIGEST_BYTES);
  const calculated = digest(bytes.subarray(0, bytes.length - DIGEST_BYTES));
  if (!sameDigest(stored, calculated)) {
    throw new DeskFault('invalid', 'packet checksum does not match', bytes.length - DIGEST_BYTES);
  }
  const records: Reader[] = [];
  for (let index = 0; index < count; index += 1) {
    const lengthOffset = body.offset;
    const length = body.u32();
    if (!length || length > MAX_BODY) {
      throw new DeskFault('invalid', 'invalid nested record length', lengthOffset);
    }
    const start = body.offset;
    records.push(new Reader(body.take(length), start));
  }
  body.end();
  return { records, fingerprint: calculated.toString('hex') };
}
