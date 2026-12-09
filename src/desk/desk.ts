import { Conservation } from '../conservation/assessment.js';
import { Custody } from '../custody/handoff.js';
import { Catalogue } from '../register/catalog.js';
import { CollectionDatabase } from '../register/database.js';
import { Intake } from '../register/intake.js';
import { ScanIntake } from '../register/scan-intake.js';
import { integer } from '../protocol/format.js';

export interface LoanEvent {
  sequence: number;
  action: string;
  reference: string;
  time: number;
}

export interface RegisterFilter {
  stage?: 'expected' | 'held' | 'returned';
  before?: number;
  limit: number;
  after: string;
}

export class CollectionDesk {
  readonly catalogue: Catalogue;
  readonly conservation: Conservation;
  readonly intake: Intake;
  readonly scans: ScanIntake;
  readonly custody: Custody;
  private readonly db: CollectionDatabase;

  constructor(location: string, key: Buffer) {
    this.db = new CollectionDatabase(location);
    try {
      this.catalogue = new Catalogue(this.db);
      this.conservation = new Conservation(this.db, this.catalogue);
      this.intake = new Intake(this.db, this.catalogue, this.conservation);
      this.scans = new ScanIntake(this.db, this.catalogue, this.conservation);
      this.custody = new Custody(this.db, this.catalogue, this.conservation, key);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  lookup(id: string) {
    return this.db.read(() => {
      const loan = this.catalogue.loan(id);
      const surveys = this.intake.timeline(id);
      const latest = surveys.findLast(survey => survey.phase === 'return');
      const assessment = latest ? this.conservation.get(latest.id) : null;
      const handoff = this.db.query.prepare(
        'SELECT id,issued_at AS issuedAt FROM handoffs WHERE object_id=?',
      ).get(id);
      return {
        loan,
        zones: this.catalogue.zones(id),
        surveys,
        scans: this.scans.timeline(id),
        assessment,
        handoff: handoff ?? null,
      };
    });
  }

  history(id: string, after: number, limit: number): LoanEvent[] {
    integer(after, 'history cursor', 0, Number.MAX_SAFE_INTEGER);
    integer(limit, 'history limit', 1, 200);
    this.catalogue.loan(id);
    return this.db.query.prepare(`SELECT sequence,action,reference,action_time AS time
      FROM actions WHERE object_id=? AND sequence>? ORDER BY sequence LIMIT ?`)
      .all(id, after, limit) as unknown as LoanEvent[];
  }

  register(filter: RegisterFilter) {
    integer(filter.limit, 'register limit', 1, 200);
    const limit = filter.limit + 1;
    const rows = this.db.query.prepare(`SELECT id,label,owner,custodian,status,
      created_at AS createdAt,due_at AS dueAt FROM objects
      WHERE id > ? AND (? IS NULL OR status=?) AND (? IS NULL OR due_at<=?)
      ORDER BY id LIMIT ?`).all(filter.after, filter.stage ?? null, filter.stage ?? null,
        filter.before ?? null, filter.before ?? null, limit);
    const data = rows.slice(0, filter.limit);
    return { data, next: rows.length === limit ? String(data.at(-1)?.id) : null };
  }

  close(): void {
    this.db.close();
  }
}
