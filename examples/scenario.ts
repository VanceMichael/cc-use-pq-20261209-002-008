import { CollectionDesk } from '../src/desk/desk.js';
import type { HandoffRequest } from '../src/custody/handoff.js';
import { encodeSurvey, type Survey } from '../src/protocol/survey.js';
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
