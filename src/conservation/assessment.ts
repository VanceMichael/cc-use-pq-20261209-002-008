import { DeskFault, integer, text, token } from '../protocol/format.js';
import { readingKey, type DecodedSurvey, type Metric } from '../protocol/survey.js';
import { Catalogue } from '../register/catalog.js';
import { CollectionDatabase } from '../register/database.js';

export interface Comparison {
  zone: string;
  metric: Metric;
  baseline: number;
  observed: number;
  tolerance: number;
  delta: number;
  requiresReview: boolean;
}

export interface Assessment {
  surveyId: string;
  arrivalId: string;
  state: 'clear' | 'hold' | 'reviewed';
  mismatches: number;
  comparisons: Comparison[];
  clearance: Clearance | null;
}

export interface Clearance {
  reviewer: string;
  institution: string;
  evidence: string;
  decidedAt: number;
}

export class Conservation {
  constructor(private readonly db: CollectionDatabase, private readonly catalogue: Catalogue) {}

  assess(survey: DecodedSurvey, arrivalId: string): Assessment {
    const baseline = this.db.query.prepare('SELECT zone,metric,value FROM readings WHERE id=?')
      .all(arrivalId);
    const previous = new Map(baseline.map(row => [readingKey(String(row.zone), row.metric as Metric), Number(row.value)]));
    const observed = new Map(survey.readings.map(row => [readingKey(row.zone, row.metric), row.value]));
    const comparisons = this.catalogue.zones(survey.objectId).map(({ zone, metric, tolerance }) => {
      const key = readingKey(zone, metric);
      const before = previous.get(key);
      const after = observed.get(key);
      if (before === undefined || after === undefined) {
        throw new DeskFault('conflict', `both surveys must cover ${key}`);
      }
      const delta = after - before;
      return {
        zone,
        metric,
        baseline: before,
        observed: after,
        tolerance,
        delta,
        requiresReview: Math.abs(delta) > tolerance,
      };
    });
    const mismatches = comparisons.filter(row => row.requiresReview).length;
    const state = mismatches ? 'hold' : 'clear';
    this.db.query.prepare('INSERT INTO assessments VALUES(?,?,?,?)')
      .run(survey.id, arrivalId, state, mismatches);
    const insert = this.db.query.prepare('INSERT INTO comparisons VALUES(?,?,?,?,?,?,?,?)');
    for (const row of comparisons) {
      insert.run(survey.id, row.zone, row.metric, row.baseline, row.observed, row.tolerance,
        row.delta, Number(row.requiresReview));
    }
    return { surveyId: survey.id, arrivalId, state, mismatches, comparisons, clearance: null };
  }

  recordClearance(surveyId: string, input: Clearance): Assessment {
    token(surveyId, 'survey id');
    token(input.reviewer, 'reviewer');
    token(input.institution, 'reviewing institution');
    text(input.evidence, 'clearance explanation', 512);
    integer(input.decidedAt, 'clearance time', 0, 8_640_000_000_000_000);
    return this.db.write(() => {
      const survey = this.db.query.prepare('SELECT * FROM surveys WHERE id=?').get(surveyId);
      if (!survey || survey.phase !== 'return') {
        throw new DeskFault('missing', 'return survey not found');
      }
      const assessment = this.get(surveyId);
      const prior = assessment.clearance;
      if (prior) {
        if (prior.reviewer === input.reviewer && prior.institution === input.institution &&
            prior.evidence === input.evidence && prior.decidedAt === input.decidedAt) {
          return assessment;
        }
        throw new DeskFault('conflict', 'different clearance already recorded');
      }
      const loan = this.catalogue.loan(String(survey.object_id));
      this.catalogue.requireOpen(input.institution);
      if (loan.owner !== input.institution || survey.instrument === input.reviewer) {
        throw new DeskFault('forbidden', 'clearance requires a separate reviewer from the owning institution');
      }
      if (loan.status !== 'held') {
        throw new DeskFault('conflict', 'loan no longer accepts review decisions');
      }
      const newest = this.db.query.prepare(
        "SELECT id FROM surveys WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1",
      ).get(loan.id);
      if (newest?.id !== surveyId || assessment.state !== 'hold' || input.decidedAt < Number(survey.observed_at)) {
        throw new DeskFault('conflict', 'clearance requires the latest held survey and an eligible time');
      }
      this.db.query.prepare('INSERT INTO clearances VALUES(?,?,?,?,?)')
        .run(surveyId, input.reviewer, input.institution, input.evidence, input.decidedAt);
      this.db.query.prepare("UPDATE assessments SET state='reviewed' WHERE survey_id=?").run(surveyId);
      this.db.log(loan.id, 'clearance-recorded', surveyId, input.decidedAt);
      return this.get(surveyId);
    });
  }

  get(surveyId: string): Assessment {
    const row = this.db.query.prepare(`SELECT survey_id AS surveyId,arrival_id AS arrivalId,state,mismatches
      FROM assessments WHERE survey_id=?`).get(surveyId);
    if (!row) {
      throw new DeskFault('missing', 'assessment not found');
    }
    const comparisons = this.db.query.prepare(`SELECT zone,metric,baseline,observed,tolerance,delta,
      requires_review AS requiresReview FROM comparisons WHERE survey_id=? ORDER BY zone,metric`)
      .all(surveyId).map(item => ({ ...item, requiresReview: item.requiresReview === 1 })) as unknown as Comparison[];
    const clearance = this.db.query.prepare(`SELECT reviewer,institution,evidence,decided_at AS decidedAt
      FROM clearances WHERE survey_id=?`).get(surveyId) as unknown as Clearance | undefined;
    return { ...row, comparisons, clearance: clearance ?? null } as unknown as Assessment;
  }
}
