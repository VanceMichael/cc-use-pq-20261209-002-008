import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { HandoffReceipt } from '../custody/receipt.js';
import { DeskFault } from '../protocol/format.js';
import { readingKey, type DecodedSurvey } from '../protocol/survey.js';

export async function readOfflinePacket(path: string, budget: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const initial = await file.stat();
    if (!initial.isFile()) {
      throw new DeskFault('invalid', 'input must be a regular packet file');
    }
    if (initial.size > budget) {
      throw new DeskFault('too-large', 'offline packet exceeds the byte limit');
    }
    const data = Buffer.alloc(initial.size);
    let position = 0;
    while (position < data.length) {
      const result = await file.read(data, position, data.length - position, position);
      if (result.bytesRead === 0) {
        throw new DeskFault('conflict', 'packet changed while it was being read');
      }
      position += result.bytesRead;
    }
    const guard = Buffer.alloc(1);
    const remainder = await file.read(guard, 0, 1, position);
    const final = await file.stat();
    if (remainder.bytesRead || final.mtimeMs !== initial.mtimeMs || final.ctimeMs !== initial.ctimeMs) {
      throw new DeskFault('conflict', 'packet changed while it was being read');
    }
    return data;
  } finally {
    await file.close();
  }
}

interface AuditIssue {
  kind: 'phase' | 'object' | 'binding' | 'dates' | 'sender' | 'coverage' | 'delta';
  scope: string;
  detail: string;
}

export function explainReceipt(receipt: HandoffReceipt, arrival: DecodedSurvey, returned: DecodedSurvey) {
  const issues: AuditIssue[] = [];
  if (arrival.phase !== 'arrival' || returned.phase !== 'return') {
    issues.push({ kind: 'phase', scope: receipt.id, detail: 'the two packets do not record arrival and return' });
  }
  if (arrival.objectId !== receipt.objectId || returned.objectId !== receipt.objectId) {
    issues.push({ kind: 'object', scope: receipt.objectId, detail: 'both packets must describe the receipted object' });
  }
  if (receipt.surveyId !== returned.id || receipt.surveyFingerprint !== returned.fingerprint) {
    issues.push({ kind: 'binding', scope: receipt.surveyId, detail: 'return survey does not match signed identity' });
  }
  if (arrival.observedAt >= returned.observedAt || receipt.issuedAt < returned.observedAt) {
    issues.push({ kind: 'dates', scope: receipt.id, detail: 'arrival, return and receipt dates are out of sequence' });
  }
  if (returned.institution !== receipt.from || arrival.institution !== receipt.from) {
    issues.push({ kind: 'sender', scope: receipt.from, detail: 'sender differs from the original survey institution' });
  }
  const readings = (packet: DecodedSurvey) =>
    new Map(packet.readings.map(row => [readingKey(row.zone, row.metric), row.value]));
  const baseline = readings(arrival);
  const end = readings(returned);
  const claimed = new Map(receipt.entries.map(row => [readingKey(row.zone, row.metric), row.delta]));
  const keys = [...new Set([...baseline.keys(), ...end.keys(), ...claimed.keys()])].sort();
  for (const key of keys) {
    const before = baseline.get(key);
    const after = end.get(key);
    const delta = claimed.get(key);
    if (before === undefined || after === undefined || delta === undefined) {
      issues.push({ kind: 'coverage', scope: key, detail: 'measurement is absent from a packet or the receipt' });
    } else if (after - before !== delta) {
      issues.push({ kind: 'delta', scope: key, detail: 'signed delta differs from the supplied observations' });
    }
  }
  return { consistent: issues.length === 0, receipt: receipt.id, checkedMeasurements: keys.length, issues };
}
