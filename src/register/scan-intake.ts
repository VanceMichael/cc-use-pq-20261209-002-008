import { Conservation, type Assessment } from '../conservation/assessment.js';
import { DeskFault, digest, integer, token } from '../protocol/format.js';
import { ScanStreamParser, type ScanHeader, type ScanStrip } from '../protocol/scan-format.js';
import { METRICS, readingKey, encodeSurvey, type Metric, type Phase, type Survey } from '../protocol/survey.js';
import { Catalogue, type LoanStatus, type ZonePolicy } from './catalog.js';
import { CollectionDatabase } from './database.js';

export const REVIEW_RUN_LENGTH = 2;

export interface ScanSummary {
  id: string;
  phase: Phase;
  institution: string;
  instrument: string;
  observedAt: number;
  fingerprint: string;
  totalPoints: number;
  stripCount: number;
  conflictCount: number;
  runCount: number;
  longRunCount: number;
  zones: ScanZoneStat[];
}

export interface ScanZoneStat {
  zone: string;
  metric: Metric;
  points: number;
  mean: number;
  min: number;
  max: number;
}

export interface ScanRun {
  rowid: number;
  zone: string;
  metric: Metric;
  firstPosition: number;
  lastPosition: number;
  length: number;
  reasons: string[];
}

export interface ScanConflict {
  rowid: number;
  zone: string;
  metric: Metric;
  position: number;
  firstValue: number;
  otherValue: number;
  readings: number;
}

export interface ScanIntakeResult {
  scan: ScanSummary;
  assessment: Assessment | null;
  repeated: boolean;
}

interface ScanMeta extends ScanHeader {
  fingerprint: string;
  totalPoints: number;
  stripCount: number;
}

/**
 * Streaming grid-scan intake. The medium is read exactly once: every strip is
 * persisted to the staging table as soon as its frame is parsed, so neither
 * the packet nor the point arrays are retained. All analysis runs inside one
 * transaction; a failure in the final frame rolls back every observation.
 */
export class ScanIntake {
  constructor(
    private readonly db: CollectionDatabase,
    private readonly catalogue: Catalogue,
    private readonly conservation: Conservation,
  ) {}

  async accept(stream: AsyncIterable<Buffer>): Promise<ScanIntakeResult> {
    this.db.query.exec('BEGIN IMMEDIATE');
    let meta: ScanMeta | null = null;
    try {
      const insertObservation = this.db.query.prepare(
        'INSERT OR IGNORE INTO scan_observations VALUES(?,?,?,?,?,?)');
      let scanId = '';
      const sink = {
        onHeader: (header: ScanHeader) => {
          scanId = header.id;
        },
        onStrip: (strip: ScanStrip) => {
          for (let index = 0; index < strip.positions.length; index += 1) {
            insertObservation.run(scanId, strip.zone, strip.metric,
              strip.positions[index], strip.values[index], strip.stripId);
          }
        },
      };
      const parser = new ScanStreamParser(sink);
      for await (const chunk of stream) {
        parser.push(chunk);
      }
      meta = parser.finish() as ScanMeta;
      const result = this.complete(meta);
      this.db.query.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.query.exec('ROLLBACK');
      throw error;
    }
  }

  private complete(meta: ScanMeta): ScanIntakeResult {
    const priorScan = this.db.query.prepare('SELECT fingerprint FROM scans WHERE id=?').get(meta.id);
    const priorSurvey = this.db.query.prepare('SELECT id FROM surveys WHERE id=?').get(meta.id);
    if (priorScan || priorSurvey) {
      // A replay still streamed observations into staging; drop them so the
      // committed database keeps no duplicate raw rows.
      this.db.query.prepare('DELETE FROM scan_observations WHERE scan_id=?').run(meta.id);
      if (priorScan && String(priorScan.fingerprint) === meta.fingerprint) {
        return { scan: this.summary(meta.id), assessment: this.assessmentFor(meta), repeated: true };
      }
      throw new DeskFault('conflict', 'scan id already belongs to a different packet');
    }
    const loan = this.catalogue.loan(meta.objectId);
    this.authorize(meta, loan);
    const arrivalId = this.requireStage(meta, loan);
    const instrument = this.db.query.prepare('SELECT * FROM instruments WHERE id=?').get(meta.instrument);
    if (!instrument || instrument.institution !== meta.institution) {
      throw new DeskFault('forbidden', 'instrument has no calibration for this institution');
    }
    if (meta.observedAt < Number(instrument.valid_from) ||
        meta.observedAt >= Number(instrument.valid_until)) {
      throw new DeskFault('conflict', 'instrument calibration does not cover the scan time');
    }
    this.recordConflicts(meta.id);
    this.recordPoints(meta.id);
    const zones = this.zoneStats(meta.id);
    this.requireCoverage(loan.id, zones);
    const arrivalScanId = meta.phase === 'return'
      ? String(this.db.query.prepare(
        "SELECT id FROM scans WHERE object_id=? AND phase='arrival'").get(loan.id)?.id ?? '')
      : '';
    const policies = new Map(this.catalogue.zones(loan.id).map(
      policy => [readingKey(policy.zone, policy.metric), policy]));
    this.recordRuns(meta.id, arrivalScanId, instrument, policies);
    this.db.query.prepare('DELETE FROM scan_observations WHERE scan_id=?').run(meta.id);
    const derived = this.buildDerivedSurvey(meta, zones);
    const derivedPacket = encodeSurvey(derived);
    const derivedFingerprint = digest(derivedPacket.subarray(0, derivedPacket.length - 32)).toString('hex');
    this.db.query.prepare('INSERT INTO surveys VALUES(?,?,?,?,?,?,?,?)')
      .run(derived.id, loan.id, derived.institution, derived.instrument, derived.phase,
        derived.observedAt, derivedFingerprint, derivedPacket);
    const insertReading = this.db.query.prepare('INSERT INTO readings VALUES(?,?,?,?)');
    for (const reading of derived.readings) {
      insertReading.run(derived.id, reading.zone, reading.metric, reading.value);
    }
    let assessment: Assessment | null = null;
    if (arrivalId) {
      assessment = this.conservation.assess({ ...derived, fingerprint: derivedFingerprint }, arrivalId);
    }
    const conflictCount = this.countTable('scan_conflicts', meta.id);
    const runCount = this.countTable('scan_runs', meta.id);
    const longRunCount = Number(this.db.query.prepare(
      'SELECT COUNT(*) AS c FROM scan_runs WHERE scan_id=? AND length>=?').get(meta.id, REVIEW_RUN_LENGTH)!.c);
    if (assessment && (conflictCount > 0 || longRunCount > 0)) {
      this.db.query.prepare(
        'UPDATE assessments SET state=?, mismatches=MAX(mismatches,1) WHERE survey_id=?')
        .run('hold', meta.id);
      assessment = this.conservation.get(meta.id);
    }
    this.db.query.prepare('INSERT INTO scans VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(meta.id, loan.id, meta.institution, meta.instrument, meta.phase, meta.observedAt,
        meta.fingerprint, meta.totalPoints, meta.stripCount, conflictCount, runCount, longRunCount);
    if (!arrivalId) {
      this.db.query.prepare("UPDATE objects SET status='held' WHERE id=?").run(loan.id);
    }
    this.db.log(loan.id, meta.phase === 'arrival' ? 'arrival-scanned' : 'return-scanned',
      meta.id, meta.observedAt);
    return { scan: this.summary(meta.id), assessment, repeated: false };
  }

  private authorize(meta: ScanMeta, loan: LoanStatus): void {
    this.catalogue.requireOpen(meta.institution);
    if (loan.custodian !== meta.institution) {
      throw new DeskFault('forbidden', 'scan came from an institution outside the custody record');
    }
    if (meta.observedAt < loan.createdAt) {
      throw new DeskFault('conflict', 'scan predates the recorded loan');
    }
  }

  private requireStage(meta: ScanMeta, loan: LoanStatus): string | null {
    if (meta.phase === 'arrival') {
      if (loan.status !== 'expected') {
        throw new DeskFault('conflict', 'arrival has already been recorded');
      }
      return null;
    }
    if (loan.status !== 'held') {
      throw new DeskFault('conflict', 'return scans require a held object');
    }
    const arrival = this.db.query.prepare(
      "SELECT id,observed_at FROM surveys WHERE object_id=? AND phase='arrival'").get(loan.id);
    if (!arrival || meta.observedAt <= Number(arrival.observed_at)) {
      throw new DeskFault('conflict', 'return scans must follow the arrival survey');
    }
    const newest = this.db.query.prepare(
      'SELECT observed_at FROM surveys WHERE object_id=? AND phase=? ORDER BY observed_at DESC LIMIT 1')
      .get(loan.id, 'return');
    if (newest && meta.observedAt <= Number(newest.observed_at)) {
      throw new DeskFault('conflict', 'return scans must advance the survey timeline');
    }
    return String(arrival.id);
  }

  private recordConflicts(scanId: string): void {
    this.db.query.prepare(`INSERT INTO scan_conflicts
      (scan_id,zone,metric,position,first_value,other_value,readings)
      SELECT scan_id,zone,metric,position,MIN(value),MAX(value),COUNT(*)
      FROM scan_observations WHERE scan_id=?
      GROUP BY scan_id,zone,metric,position HAVING COUNT(DISTINCT value)>1`).run(scanId);
  }

  private recordPoints(scanId: string): void {
    this.db.query.prepare(`INSERT INTO scan_points
      SELECT scan_id,zone,metric,position,MIN(value)
      FROM scan_observations WHERE scan_id=?
      GROUP BY scan_id,zone,metric,position HAVING COUNT(DISTINCT value)=1`).run(scanId);
  }

  private zoneStats(scanId: string): ScanZoneStat[] {
    return this.db.query.prepare(`SELECT zone,metric,COUNT(*) AS points,AVG(value) AS mean,
      MIN(value) AS min,MAX(value) AS max FROM scan_points WHERE scan_id=?
      GROUP BY zone,metric ORDER BY zone,metric`).all(scanId).map(row => ({
        zone: String(row.zone),
        metric: row.metric as Metric,
        points: Number(row.points),
        mean: Number(row.mean),
        min: Number(row.min),
        max: Number(row.max),
      }));
  }

  private requireCoverage(objectId: string, zones: ScanZoneStat[]): void {
    const expected = new Map(this.catalogue.zones(objectId).map(
      policy => [readingKey(policy.zone, policy.metric), policy]));
    const seen = new Set<string>();
    for (const stat of zones) {
      const key = readingKey(stat.zone, stat.metric);
      if (!expected.has(key)) {
        throw new DeskFault('invalid', `scan ${key} is outside the loan plan`);
      }
      seen.add(key);
    }
    const missing = [...expected.keys()].filter(key => !seen.has(key));
    if (missing.length) {
      throw new DeskFault('invalid', `scan is missing ${missing.join(', ')}`);
    }
  }

  private recordRuns(
    scanId: string,
    arrivalScanId: string,
    instrument: Record<string, unknown>,
    policies: Map<string, ZonePolicy>,
  ): void {
    const insert = this.db.query.prepare(`INSERT INTO scan_runs
      (scan_id,zone,metric,first_position,last_position,length,reasons) VALUES(?,?,?,?,?,?,?)`);
    for (const metric of METRICS) {
      const maximum = Number(metric === 'width' ? instrument.width_max : instrument.moisture_max);
      const rows = this.db.query.prepare(`SELECT zone FROM scan_points WHERE scan_id=? AND metric=?
        GROUP BY zone ORDER BY zone`).all(scanId, metric);
      for (const row of rows) {
        const zone = String(row.zone);
        const policy = policies.get(readingKey(zone, metric));
        if (!policy) {
          throw new DeskFault('invalid', `scan ${readingKey(zone, metric)} is outside the loan plan`);
        }
        const runs = this.detectRuns(scanId, zone, metric, maximum, policy.tolerance, arrivalScanId);
        for (const run of runs) {
          insert.run(scanId, zone, metric, run.firstPosition, run.lastPosition, run.length,
            run.reasons.join(','));
        }
      }
    }
  }

  private detectRuns(
    scanId: string,
    zone: string,
    metric: Metric,
    maximum: number,
    tolerance: number,
    arrivalScanId: string,
  ): Array<{ firstPosition: number; lastPosition: number; length: number; reasons: string[] }> {
    const flagged = this.db.query.prepare(`WITH marked AS (
        SELECT p.position AS pos, p.value AS val,
          (p.value < 0 OR p.value > ?) AS range_bad,
          (? != '' AND a.value IS NOT NULL AND ABS(p.value - a.value) > ?) AS delta_bad,
          ROW_NUMBER() OVER (PARTITION BY p.zone,p.metric ORDER BY p.position) AS rn
        FROM scan_points p
        LEFT JOIN scan_points a
          ON a.scan_id=? AND a.zone=p.zone AND a.metric=p.metric AND a.position=p.position
        WHERE p.scan_id=? AND p.zone=? AND p.metric=?
      )
      SELECT MIN(pos) AS first_position, MAX(pos) AS last_position, COUNT(*) AS length,
        SUM(range_bad) AS range_hits, SUM(delta_bad) AS delta_hits
      FROM marked WHERE range_bad OR delta_bad
      GROUP BY pos - rn ORDER BY first_position`);
    return flagged.all(maximum, arrivalScanId, tolerance, arrivalScanId, scanId, zone, metric)
      .map(run => {
        const reasons: string[] = [];
        if (Number(run.range_hits) > 0) {
          reasons.push('range');
        }
        if (Number(run.delta_hits) > 0) {
          reasons.push('delta');
        }
        return {
          firstPosition: Number(run.first_position),
          lastPosition: Number(run.last_position),
          length: Number(run.length),
          reasons,
        };
      });
  }

  private buildDerivedSurvey(meta: ScanMeta, zones: ScanZoneStat[]): Survey {
    return {
      id: meta.id,
      objectId: meta.objectId,
      institution: meta.institution,
      instrument: meta.instrument,
      phase: meta.phase,
      observedAt: meta.observedAt,
      readings: zones.map(stat => ({
        zone: stat.zone,
        metric: stat.metric,
        value: integer(Math.round(stat.mean), 'zone mean', 0, 2_000_000),
      })),
    };
  }

  private countTable(table: 'scan_conflicts' | 'scan_runs', scanId: string): number {
    return Number(this.db.query.prepare(
      `SELECT COUNT(*) AS c FROM ${table} WHERE scan_id=?`).get(scanId)!.c);
  }

  private assessmentFor(meta: ScanMeta): Assessment | null {
    if (meta.phase !== 'return') {
      return null;
    }
    return this.conservation.get(meta.id);
  }

  private requireScan(scanId: string): Record<string, unknown> {
    token(scanId, 'scan id');
    const row = this.db.query.prepare('SELECT * FROM scans WHERE id=?').get(scanId);
    if (!row) {
      throw new DeskFault('missing', 'scan not found');
    }
    return row as Record<string, unknown>;
  }

  summary(scanId: string): ScanSummary {
    const row = this.requireScan(scanId);
    const zones = this.zoneStats(scanId);
    return {
      id: String(row.id),
      phase: row.phase as Phase,
      institution: String(row.institution),
      instrument: String(row.instrument),
      observedAt: Number(row.observed_at),
      fingerprint: String(row.fingerprint),
      totalPoints: Number(row.total_points),
      stripCount: Number(row.strip_count),
      conflictCount: Number(row.conflict_count),
      runCount: Number(row.run_count),
      longRunCount: Number(row.long_run_count),
      zones,
    };
  }

  timeline(objectId: string): ScanSummary[] {
    this.catalogue.loan(objectId);
    const rows = this.db.query.prepare(`SELECT id FROM scans WHERE object_id=?
      ORDER BY observed_at,id`).all(objectId);
    return rows.map(row => this.summary(String(row.id)));
  }

  runs(scanId: string, after: number, limit: number): { data: ScanRun[]; next: number | null } {
    integer(after, 'runs cursor', 0, Number.MAX_SAFE_INTEGER);
    integer(limit, 'runs limit', 1, 200);
    this.requireScan(scanId);
    const rows = this.db.query.prepare(`SELECT cursor_id AS rowid,zone,metric,first_position AS firstPosition,
      last_position AS lastPosition,length,reasons FROM scan_runs
      WHERE scan_id=? AND cursor_id>? ORDER BY cursor_id LIMIT ?`).all(scanId, after, limit + 1);
    const data = rows.slice(0, limit).map(row => ({
      rowid: Number(row.rowid),
      zone: String(row.zone),
      metric: row.metric as Metric,
      firstPosition: Number(row.firstPosition),
      lastPosition: Number(row.lastPosition),
      length: Number(row.length),
      reasons: String(row.reasons).split(','),
    }));
    return { data, next: rows.length === limit + 1 ? data.at(-1)!.rowid : null };
  }

  conflicts(scanId: string, after: number, limit: number): { data: ScanConflict[]; next: number | null } {
    integer(after, 'conflicts cursor', 0, Number.MAX_SAFE_INTEGER);
    integer(limit, 'conflicts limit', 1, 200);
    this.requireScan(scanId);
    const rows = this.db.query.prepare(`SELECT cursor_id AS rowid,zone,metric,position,first_value AS firstValue,
      other_value AS otherValue,readings FROM scan_conflicts
      WHERE scan_id=? AND cursor_id>? ORDER BY cursor_id LIMIT ?`).all(scanId, after, limit + 1);
    const data = rows.slice(0, limit).map(row => ({
      rowid: Number(row.rowid),
      zone: String(row.zone),
      metric: row.metric as Metric,
      position: Number(row.position),
      firstValue: Number(row.firstValue),
      otherValue: Number(row.otherValue),
      readings: Number(row.readings),
    }));
    return { data, next: rows.length === limit + 1 ? data.at(-1)!.rowid : null };
  }

  point(scanId: string, zone: string, metric: Metric, position: number) {
    token(scanId, 'scan id');
    token(zone, 'zone');
    if (!METRICS.includes(metric)) {
      throw new DeskFault('invalid', 'unsupported scan metric');
    }
    integer(position, 'position', 0, 4_294_967_295);
    this.requireScan(scanId);
    const conflict = this.db.query.prepare(
      'SELECT first_value,other_value,readings FROM scan_conflicts WHERE scan_id=? AND zone=? AND metric=? AND position=?')
      .get(scanId, zone, metric, position);
    if (conflict) {
      throw new DeskFault('conflict', 'position needs a re-check because its repeated readings disagree');
    }
    const point = this.db.query.prepare(
      'SELECT value FROM scan_points WHERE scan_id=? AND zone=? AND metric=? AND position=?')
      .get(scanId, zone, metric, position);
    if (!point) {
      throw new DeskFault('missing', 'scan position not found');
    }
    return { scanId, zone, metric, position, value: Number(point.value) };
  }
}
