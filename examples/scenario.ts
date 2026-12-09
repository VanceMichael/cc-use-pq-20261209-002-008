import { CollectionDesk } from '../src/desk/desk.js';
import type { HandoffRequest } from '../src/custody/handoff.js';
import { encodeSurvey, type Survey } from '../src/protocol/survey.js';
import { ScanPacketWriter, type ScanStrip } from '../src/protocol/scan-format.js';
import type { LoanPlan, Instrument } from '../src/register/catalog.js';

export const sampleKey = Buffer.alloc(32, 0x31);
export const plan: LoanPlan = {
  id: 'DRUM-17',
  label: '借展铜鼓甲',
  owner: 'OWNER',
  host: 'HOST',
  createdAt: 100,
  dueAt: 1000,
  zones: [
    { zone: 'RIM', metric: 'width', tolerance: 5 },
    { zone: 'RIM', metric: 'moisture', tolerance: 10 },
    { zone: 'BASE', metric: 'width', tolerance: 4 },
  ],
};
export const meter: Instrument = {
  id: 'METER-A',
  institution: 'HOST',
  validFrom: 50,
  validUntil: 950,
  widthMax: 1000,
  moistureMax: 250,
};
export const arrival: Survey = {
  id: 'ARR-1',
  objectId: 'DRUM-17',
  institution: 'HOST',
  instrument: 'METER-A',
  phase: 'arrival',
  observedAt: 200,
  readings: [
    { zone: 'BASE', metric: 'width', value: 22 },
    { zone: 'RIM', metric: 'moisture', value: 120 },
    { zone: 'RIM', metric: 'width', value: 160 },
  ],
};
export const returned: Survey = {
  ...arrival,
  id: 'RET-1',
  phase: 'return',
  observedAt: 400,
  readings: [
    { zone: 'RIM', metric: 'width', value: 165 },
    { zone: 'BASE', metric: 'width', value: 18 },
    { zone: 'RIM', metric: 'moisture', value: 120 },
  ],
};
export const request: HandoffRequest = {
  id: 'HANDOFF-1',
  objectId: 'DRUM-17',
  surveyId: 'RET-1',
  from: 'HOST',
  to: 'OWNER',
  issuedAt: 500,
  seal: 'SEAL-39',
};

export function setup(location = ':memory:'): CollectionDesk {
  const desk = new CollectionDesk(location, sampleKey);
  desk.catalogue.registerInstitution({ id: 'OWNER', displayName: '出借馆' });
  desk.catalogue.registerInstitution({ id: 'HOST', displayName: '展出馆' });
  desk.catalogue.registerInstrument(meter);
  desk.catalogue.addLoan(plan);
  return desk;
}

export function acceptArrival(desk: CollectionDesk) {
  return desk.intake.accept(encodeSurvey(arrival));
}

export function heldSurvey(): Survey {
  return {
    ...returned,
    readings: [{ zone: 'RIM', metric: 'width', value: 173 }, ...returned.readings.slice(1)],
  };
}

export interface ScanPoint {
  zone: string;
  metric: 'width' | 'moisture';
  position: number;
  value: number;
  stripId?: number;
}

/**
 * Builds a version 2 scan packet. Points sharing a (zone, metric) pair are
 * grouped into strips so boundary overlaps can be expressed naturally.
 */
export function buildScanPacket(
  head: { id: string; phase: 'arrival' | 'return'; observedAt: number },
  points: readonly ScanPoint[],
): Buffer {
  const writer = new ScanPacketWriter();
  writer.header({
    id: head.id,
    objectId: plan.id,
    institution: 'HOST',
    instrument: meter.id,
    phase: head.phase,
    observedAt: head.observedAt,
  });
  const groups = new Map<string, ScanPoint[]>();
  for (const point of points) {
    const key = `${point.zone}/${point.metric}`;
    const group = groups.get(key) ?? [];
    group.push(point);
    groups.set(key, group);
  }
  for (const [, group] of groups) {
    const byStrip = new Map<number, ScanPoint[]>();
    for (const point of group) {
      const stripId = point.stripId ?? 1;
      const stripPoints = byStrip.get(stripId) ?? [];
      stripPoints.push(point);
      byStrip.set(stripId, stripPoints);
    }
    for (const [stripId, stripPoints] of byStrip) {
      const first = stripPoints[0] as ScanPoint;
      const frame: ScanStrip = {
        zone: first.zone,
        metric: first.metric,
        stripId,
        positions: Uint32Array.from(stripPoints.map(point => point.position)),
        values: Int32Array.from(stripPoints.map(point => point.value)),
      };
      writer.strip(frame);
    }
  }
  return writer.finish();
}

export const arrivalScanPoints: ScanPoint[] = [
  { zone: 'RIM', metric: 'width', position: 0, value: 160 },
  { zone: 'RIM', metric: 'width', position: 1, value: 160 },
  { zone: 'RIM', metric: 'width', position: 2, value: 160 },
  { zone: 'RIM', metric: 'width', position: 3, value: 160 },
  { zone: 'RIM', metric: 'width', position: 4, value: 160 },
  { zone: 'RIM', metric: 'width', position: 5, value: 160 },
  { zone: 'RIM', metric: 'width', position: 6, value: 160 },
  { zone: 'RIM', metric: 'width', position: 7, value: 160 },
  { zone: 'RIM', metric: 'moisture', position: 0, value: 120 },
  { zone: 'RIM', metric: 'moisture', position: 1, value: 120 },
  { zone: 'BASE', metric: 'width', position: 0, value: 22 },
  { zone: 'BASE', metric: 'width', position: 1, value: 22 },
];

export function arrivalScan(id = 'SCAN-ARR-1'): Buffer {
  return buildScanPacket({ id, phase: 'arrival', observedAt: 200 }, arrivalScanPoints);
}

export async function acceptArrivalScan(desk: CollectionDesk, bytes: Buffer = arrivalScan()) {
  return desk.scans.accept((async function* () {
    for (let index = 0; index < bytes.length; index += 4096) {
      yield bytes.subarray(index, Math.min(index + 4096, bytes.length));
    }
  })());
}
