import { createHmac } from 'node:crypto';
import { decodeEnvelope, DeskFault, encodeEnvelope, Reader, sameDigest, token, Writer } from '../protocol/format.js';
import { METRICS, readingKey, type Metric } from '../protocol/survey.js';

export interface ReceiptEntry {
  zone: string;
  metric: Metric;
  delta: number;
}

export interface HandoffReceipt {
  id: string;
  objectId: string;
  from: string;
  to: string;
  surveyId: string;
  surveyFingerprint: string;
  issuedAt: number;
  seal: string;
  clearedBy: string;
  entries: ReceiptEntry[];
}

function identity(receipt: HandoffReceipt): Buffer {
  const writer = new Writer();
  writer.byte(1);
  for (const [label, value] of [
    ['handoff id', receipt.id], ['object id', receipt.objectId], ['sender', receipt.from],
    ['receiver', receipt.to], ['survey id', receipt.surveyId], ['seal', receipt.seal],
  ] as const) {
    writer.string(token(value, label), label, 40);
  }
  writer.time(receipt.issuedAt);
  writer.string(receipt.clearedBy ? token(receipt.clearedBy, 'reviewer') : '', 'reviewer', 40, true);
  if (!/^[a-f0-9]{64}$/.test(receipt.surveyFingerprint)) {
    throw new DeskFault('invalid', 'survey fingerprint is invalid');
  }
  writer.bytes(Buffer.from(receipt.surveyFingerprint, 'hex'));
  return writer.finish();
}

function readIdentity(reader: Reader): Omit<HandoffReceipt, 'entries'> {
  if (reader.byte() !== 1) {
    throw new DeskFault('invalid', 'handoff identity is missing');
  }
  const id = token(reader.string('handoff id', 40), 'handoff id');
  const objectId = token(reader.string('object id', 40), 'object id');
  const from = token(reader.string('sender', 40), 'sender');
  const to = token(reader.string('receiver', 40), 'receiver');
  const surveyId = token(reader.string('survey id', 40), 'survey id');
  const seal = token(reader.string('seal', 40), 'seal');
  const issuedAt = reader.time();
  const clearance = reader.string('reviewer', 40, true);
  const clearedBy = clearance ? token(clearance, 'reviewer') : '';
  const surveyFingerprint = reader.take(32).toString('hex');
  reader.end();
  return { id, objectId, from, to, surveyId, seal, issuedAt, clearedBy, surveyFingerprint };
}

function encodeEntry(entry: ReceiptEntry): Buffer {
  const writer = new Writer();
  writer.byte(2);
  writer.string(token(entry.zone, 'zone'), 'zone', 40);
  const index = METRICS.indexOf(entry.metric);
  if (index < 0) {
    throw new DeskFault('invalid', 'receipt contains unsupported metric');
  }
  writer.byte(index + 1);
  writer.i32(entry.delta);
  return writer.finish();
}

function decodeEntry(reader: Reader): ReceiptEntry {
  if (reader.byte() !== 2) {
    throw new DeskFault('invalid', 'unexpected receipt measurement record');
  }
  const zone = token(reader.string('zone', 40), 'zone');
  const metric = METRICS[reader.byte() - 1];
  if (!metric) {
    throw new DeskFault('invalid', 'receipt contains unsupported metric');
  }
  const delta = reader.i32();
  reader.end();
  return { zone, metric, delta };
}

function sign(key: Buffer, data: Buffer): Buffer {
  if (key.length !== 32) {
    throw new DeskFault('invalid', 'handoff verification key must be 32 bytes');
  }
  return createHmac('sha256', key).update(data).digest();
}

function requireUnique(entries: readonly ReceiptEntry[]): void {
  if (!entries.length) {
    throw new DeskFault('invalid', 'receipt is missing its measurement summary');
  }
  const keys = new Set(entries.map(row => readingKey(row.zone, row.metric)));
  if (entries.length !== keys.size) {
    throw new DeskFault('invalid', 'receipt repeats a measurement');
  }
}

export function sealReceipt(receipt: HandoffReceipt, key: Buffer): Buffer {
  requireUnique(receipt.entries);
  const data = encodeEnvelope('handoff', [identity(receipt), ...receipt.entries.map(encodeEntry)]);
  return Buffer.concat([data, sign(key, data)]);
}

export function verifyReceipt(bytes: Buffer, key: Buffer): HandoffReceipt {
  if (bytes.length < 32) {
    throw new DeskFault('invalid', 'handoff signature is truncated');
  }
  const data = bytes.subarray(0, bytes.length - 32);
  const proof = bytes.subarray(data.length);
  const { records } = decodeEnvelope(data, 'handoff');
  if (!sameDigest(proof, sign(key, data))) {
    throw new DeskFault('forbidden', 'handoff signature could not be verified');
  }
  const [first, ...tail] = records;
  const entries = tail.map(decodeEntry);
  requireUnique(entries);
  return { ...readIdentity(first), entries };
}
