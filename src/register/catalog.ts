import { DeskFault, integer, text, token } from '../protocol/format.js';
import { METRICS, readingKey, type DecodedSurvey, type Metric } from '../protocol/survey.js';
import { CollectionDatabase } from './database.js';

const MAX_TIME = 8_640_000_000_000_000;

export interface Institution {
  id: string;
  displayName: string;
}

export interface Instrument {
  id: string;
  institution: string;
  validFrom: number;
  validUntil: number;
  widthMax: number;
  moistureMax: number;
}

export interface ZonePolicy {
  zone: string;
  metric: Metric;
  tolerance: number;
}

export interface LoanPlan {
  id: string;
  label: string;
  owner: string;
  host: string;
  createdAt: number;
  dueAt: number;
  zones: ZonePolicy[];
}

export interface LoanStatus {
  id: string;
  label: string;
  owner: string;
  custodian: string;
  createdAt: number;
  dueAt: number;
  status: 'expected' | 'held' | 'returned';
}

export class Catalogue {
  constructor(private readonly db: CollectionDatabase) {}

  registerInstitution(input: Institution): void {
    token(input.id, 'institution id');
    text(input.displayName, 'institution name', 120);
    this.db.write(() => {
      if (this.db.query.prepare('SELECT id FROM institutions WHERE id=?').get(input.id)) {
        throw new DeskFault('conflict', 'institution is already registered');
      }
      this.db.query.prepare('INSERT INTO institutions(id,display_name) VALUES(?,?)')
        .run(input.id, input.displayName);
    });
  }

  registerInstrument(input: Instrument): void {
    token(input.id, 'instrument id');
    token(input.institution, 'instrument institution');
    integer(input.validFrom, 'calibration start', 0, MAX_TIME - 1);
    integer(input.validUntil, 'calibration end', input.validFrom + 1, MAX_TIME);
    integer(input.widthMax, 'width measurement limit', 1, 2_000_000);
    integer(input.moistureMax, 'moisture measurement limit', 1, 2_000_000);
    this.db.write(() => {
      this.requireOpen(input.institution);
      if (this.db.query.prepare('SELECT id FROM instruments WHERE id=?').get(input.id)) {
        throw new DeskFault('conflict', 'instrument id already identifies a calibration');
      }
      this.db.query.prepare('INSERT INTO instruments VALUES(?,?,?,?,?,?)')
        .run(input.id, input.institution, input.validFrom, input.validUntil, input.widthMax, input.moistureMax);
    });
  }

  addLoan(input: LoanPlan): void {
    token(input.id, 'object id');
    text(input.label, 'object label', 120);
    token(input.owner, 'owning institution');
    token(input.host, 'host institution');
    integer(input.createdAt, 'loan start', 0, MAX_TIME - 1);
    integer(input.dueAt, 'loan due time', input.createdAt + 1, MAX_TIME);
    if (input.owner === input.host) {
      throw new DeskFault('invalid', 'host and owner must be different institutions');
    }
    const keys = new Set<string>();
    integer(input.zones.length, 'number of expected readings', 1, 255);
    for (const zone of input.zones) {
      token(zone.zone, 'zone');
      if (!METRICS.includes(zone.metric)) {
        throw new DeskFault('invalid', 'unsupported survey metric');
      }
      integer(zone.tolerance, 'tolerance', 0, 2_000_000);
      const key = readingKey(zone.zone, zone.metric);
      if (keys.has(key)) {
        throw new DeskFault('invalid', `duplicate expected reading ${key}`);
      }
      keys.add(key);
    }
    this.db.write(() => {
      this.requireOpen(input.owner);
      this.requireOpen(input.host);
      if (this.db.query.prepare('SELECT id FROM objects WHERE id=?').get(input.id)) {
        throw new DeskFault('conflict', 'object is already registered');
      }
      this.db.query.prepare(`INSERT INTO objects VALUES(?,?,?,?,?,?,'expected')`)
        .run(input.id, input.label, input.owner, input.host, input.createdAt, input.dueAt);
      const insert = this.db.query.prepare('INSERT INTO zones VALUES(?,?,?,?)');
      for (const zone of input.zones) {
        insert.run(input.id, zone.zone, zone.metric, zone.tolerance);
      }
      this.db.log(input.id, 'loan-opened', input.host, input.createdAt);
    });
  }

  requireOpen(institution: string): void {
    const row = this.db.query.prepare('SELECT active FROM institutions WHERE id=?').get(institution);
    if (!row) {
      throw new DeskFault('missing', 'institution is not registered');
    }
    if (row.active !== 1) {
      throw new DeskFault('forbidden', 'institution is inactive');
    }
  }

  loan(id: string): LoanStatus {
    token(id, 'object id');
    const row = this.db.query.prepare(`SELECT id, label, owner, custodian,
      created_at AS createdAt,due_at AS dueAt,status FROM objects WHERE id=?`).get(id);
    if (!row) {
      throw new DeskFault('missing', 'object is not on the loan register');
    }
    return row as unknown as LoanStatus;
  }

  zones(id: string): ZonePolicy[] {
    return this.db.query.prepare(`SELECT zone,metric,tolerance FROM zones
      WHERE object_id=? ORDER BY zone,metric`).all(id) as unknown as ZonePolicy[];
  }

  authorizeSurvey(survey: DecodedSurvey, loan: LoanStatus): void {
    this.requireOpen(survey.institution);
    if (loan.custodian !== survey.institution) {
      throw new DeskFault('forbidden', 'survey came from an institution outside the custody record');
    }
    if (survey.observedAt < loan.createdAt) {
      throw new DeskFault('conflict', 'survey predates the recorded loan');
    }
    const instrument = this.db.query.prepare('SELECT * FROM instruments WHERE id=?').get(survey.instrument);
    if (!instrument || instrument.institution !== survey.institution) {
      throw new DeskFault('forbidden', 'instrument has no calibration for this institution');
    }
    if (survey.observedAt < Number(instrument.valid_from) || survey.observedAt >= Number(instrument.valid_until)) {
      throw new DeskFault('conflict', 'instrument calibration does not cover the survey time');
    }
    const expected = new Set(this.zones(loan.id).map(({ zone, metric }) => readingKey(zone, metric)));
    for (const reading of survey.readings) {
      const key = readingKey(reading.zone, reading.metric);
      if (!expected.delete(key)) {
        throw new DeskFault('invalid', `reading ${key} is outside the loan plan`);
      }
      const max = reading.metric === 'width' ? instrument.width_max : instrument.moisture_max;
      if (reading.value > Number(max)) {
        throw new DeskFault('invalid', `reading ${key} exceeds calibration range`);
      }
    }
    if (expected.size) {
      throw new DeskFault('invalid', `survey is missing ${[...expected].join(', ')}`);
    }
  }
}
