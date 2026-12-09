import type { IncomingMessage } from 'node:http';
import { DeskFault, integer, token } from '../protocol/format.js';
import { METRICS, type Metric } from '../protocol/survey.js';
import type { Clearance } from '../conservation/assessment.js';
import type { HandoffRequest } from '../custody/handoff.js';
import type { Institution, Instrument, LoanPlan, ZonePolicy } from '../register/catalog.js';
import type { RegisterFilter } from './desk.js';

const JSON_BYTES = 48 * 1024;

/**
 * Streams an octet-stream request with a strict byte budget. The returned
 * iterable yields each network chunk exactly once and never buffers the whole
 * body, so import-side parsing stays bounded by its frame size.
 */
export async function* streamBody(req: IncomingMessage, limit: number): AsyncGenerator<Buffer> {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/octet-stream') {
    throw new DeskFault('invalid', 'expected content type application/octet-stream');
  }
  const declared = req.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    throw new DeskFault('too-large', 'request body exceeds its byte budget');
  }
  let consumed = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    consumed += bytes.length;
    if (consumed > limit) {
      throw new DeskFault('too-large', 'request body exceeds its byte budget');
    }
    yield bytes;
  }
}

export async function body(req: IncomingMessage, limit: number, media: string): Promise<Buffer> {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== media) {
    throw new DeskFault('invalid', `expected content type ${media}`);
  }
  const declared = req.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    throw new DeskFault('too-large', 'request body exceeds its byte budget');
  }
  const chunks: Buffer[] = [];
  let consumed = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    consumed += bytes.length;
    if (consumed > limit) {
      throw new DeskFault('too-large', 'request body exceeds its byte budget');
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, consumed);
}

type JsonObject = Record<string, unknown>;

function object(value: unknown, title: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DeskFault('invalid', `${title} must be an object`);
  }
  return value as JsonObject;
}

export async function jsonBody(req: IncomingMessage): Promise<JsonObject> {
  const bytes = await body(req, JSON_BYTES, 'application/json');
  let data: unknown;
  try {
    const input = new TextDecoder('utf8', { fatal: true }).decode(bytes);
    data = JSON.parse(input);
  } catch {
    throw new DeskFault('invalid', 'request body is not UTF-8 JSON');
  }
  return object(data, 'request body');
}

function string(input: JsonObject, field: string): string {
  const value = input[field];
  if (typeof value !== 'string') {
    throw new DeskFault('invalid', `${field} must be a string`);
  }
  return value;
}

function number(input: JsonObject, field: string): number {
  const value = input[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new DeskFault('invalid', `${field} must be an integer`);
  }
  return value;
}

export function institution(input: JsonObject): Institution {
  return { id: string(input, 'id'), displayName: string(input, 'displayName') };
}

export function instrument(input: JsonObject): Instrument {
  return {
    id: string(input, 'id'),
    institution: string(input, 'institution'),
    validFrom: number(input, 'validFrom'),
    validUntil: number(input, 'validUntil'),
    widthMax: number(input, 'widthMax'),
    moistureMax: number(input, 'moistureMax'),
  };
}

function zone(input: unknown): ZonePolicy {
  const value = object(input, 'zone');
  const metric = string(value, 'metric') as Metric;
  if (!METRICS.includes(metric)) {
    throw new DeskFault('invalid', 'unsupported survey metric');
  }
  return { zone: string(value, 'zone'), metric, tolerance: number(value, 'tolerance') };
}

export function loan(input: JsonObject): LoanPlan {
  const zones = input.zones;
  if (!Array.isArray(zones) || zones.length > 255) {
    throw new DeskFault('invalid', 'zones must be a list of at most 255 readings');
  }
  return {
    id: string(input, 'id'),
    label: string(input, 'label'),
    owner: string(input, 'owner'),
    host: string(input, 'host'),
    createdAt: number(input, 'createdAt'),
    dueAt: number(input, 'dueAt'),
    zones: zones.map(zone),
  };
}

export function clearance(input: JsonObject): Clearance {
  return {
    reviewer: string(input, 'reviewer'),
    institution: string(input, 'institution'),
    evidence: string(input, 'evidence'),
    decidedAt: number(input, 'decidedAt'),
  };
}

export function handoff(input: JsonObject): HandoffRequest {
  return {
    id: string(input, 'id'),
    objectId: string(input, 'objectId'),
    surveyId: string(input, 'surveyId'),
    from: string(input, 'from'),
    to: string(input, 'to'),
    issuedAt: number(input, 'issuedAt'),
    seal: string(input, 'seal'),
  };
}

export function numericParameter(
  query: URLSearchParams,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const values = query.getAll(key);
  if (!values.length) {
    return fallback;
  }
  if (values.length !== 1 || !/^\d+$/.test(values[0])) {
    throw new DeskFault('invalid', `invalid ${key} parameter`);
  }
  return integer(Number(values[0]), key, minimum, maximum);
}

export function registerFilter(query: URLSearchParams): RegisterFilter {
  const stage = query.get('stage');
  if (stage !== null && stage !== 'expected' && stage !== 'held' && stage !== 'returned') {
    throw new DeskFault('invalid', 'unknown loan stage');
  }
  const after = query.get('after');
  const result: RegisterFilter = {
    after: after === null ? '' : token(after, 'register cursor'),
    limit: numericParameter(query, 'limit', 50, 1, 200),
  };
  if (stage !== null) {
    result.stage = stage;
  }
  if (query.has('before')) {
    result.before = numericParameter(query, 'before', 0, 0, 8_640_000_000_000_000);
  }
  return result;
}
