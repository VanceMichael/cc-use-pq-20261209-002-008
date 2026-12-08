import { decodeEnvelope, DeskFault, encodeEnvelope, integer, Reader, token, Writer } from './format.js';

export const METRICS = ['width', 'moisture'] as const;
export type Metric = typeof METRICS[number];
export type Phase = 'arrival' | 'return';

export interface Reading {
  zone: string;
  metric: Metric;
  value: number;
}

export interface Survey {
  id: string;
  objectId: string;
  institution: string;
  instrument: string;
  phase: Phase;
  observedAt: number;
  readings: Reading[];
}

export interface DecodedSurvey extends Survey {
  fingerprint: string;
}

export function readingKey(zone: string, metric: Metric): string {
  return `${zone}/${metric}`;
}

function header(survey: Survey): Buffer {
  const writer = new Writer();
  writer.byte(1);
  writer.string(token(survey.id, 'survey id'), 'survey id', 40);
  writer.string(token(survey.objectId, 'object id'), 'object id', 40);
  writer.string(token(survey.institution, 'institution'), 'institution', 40);
  writer.string(token(survey.instrument, 'instrument'), 'instrument', 40);
  if (survey.phase !== 'arrival' && survey.phase !== 'return') {
    throw new DeskFault('invalid', 'unsupported survey phase');
  }
  writer.byte(survey.phase === 'arrival' ? 1 : 2);
  writer.time(survey.observedAt);
  return writer.finish();
}

function readHeader(reader: Reader): Omit<Survey, 'readings'> {
  if (reader.byte() !== 1) {
    throw new DeskFault('invalid', 'first survey record must be the header', reader.offset - 1);
  }
  const id = token(reader.string('survey id', 40), 'survey id');
  const objectId = token(reader.string('object id', 40), 'object id');
  const institution = token(reader.string('institution', 40), 'institution');
  const instrument = token(reader.string('instrument', 40), 'instrument');
  const phase = reader.byte();
  if (phase !== 1 && phase !== 2) {
    throw new DeskFault('invalid', 'unsupported survey phase', reader.offset - 1);
  }
  const observedAt = reader.time();
  reader.end();
  return { id, objectId, institution, instrument, phase: phase === 1 ? 'arrival' : 'return', observedAt };
}

function packReading(reading: Reading): Buffer {
  const writer = new Writer();
  writer.byte(2);
  writer.string(token(reading.zone, 'zone'), 'zone', 40);
  const index = METRICS.indexOf(reading.metric);
  if (index === -1) {
    throw new DeskFault('invalid', 'unsupported metric');
  }
  writer.byte(index + 1);
  writer.i32(integer(reading.value, 'reading', 0, 2_000_000));
  return writer.finish();
}

function unpackReading(reader: Reader): Reading {
  if (reader.byte() !== 2) {
    throw new DeskFault('invalid', 'unexpected record in survey body', reader.offset - 1);
  }
  const zone = token(reader.string('zone', 40), 'zone');
  const metric = METRICS[reader.byte() - 1];
  if (!metric) {
    throw new DeskFault('invalid', 'unsupported metric', reader.offset - 1);
  }
  const value = integer(reader.i32(), 'reading', 0, 2_000_000);
  reader.end();
  return { zone, metric, value };
}

function unique(readings: readonly Reading[]): void {
  if (!readings.length) {
    throw new DeskFault('invalid', 'a survey must contain a measurement');
  }
  const seen = new Set<string>();
  for (const reading of readings) {
    const key = readingKey(reading.zone, reading.metric);
    if (seen.has(key)) {
      throw new DeskFault('invalid', `duplicate reading ${key}`);
    }
    seen.add(key);
  }
}

export function encodeSurvey(survey: Survey): Buffer {
  unique(survey.readings);
  return encodeEnvelope('survey', [header(survey), ...survey.readings.map(packReading)]);
}

export function decodeSurvey(bytes: Buffer): DecodedSurvey {
  const { records, fingerprint } = decodeEnvelope(bytes, 'survey');
  const [first, ...tail] = records;
  const survey = readHeader(first);
  const readings = tail.map(unpackReading);
  unique(readings);
  return { ...survey, readings, fingerprint };
}
