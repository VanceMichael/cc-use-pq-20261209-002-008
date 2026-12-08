import { DatabaseSync } from 'node:sqlite';
import { DeskFault } from '../protocol/format.js';

const schema = `
CREATE TABLE IF NOT EXISTS institutions (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))
) STRICT;
CREATE TABLE IF NOT EXISTS instruments (
  id TEXT PRIMARY KEY,
  institution TEXT NOT NULL REFERENCES institutions(id),
  valid_from INTEGER NOT NULL,
  valid_until INTEGER NOT NULL,
  width_max INTEGER NOT NULL,
  moisture_max INTEGER NOT NULL,
  CHECK(valid_until > valid_from)
) STRICT;
CREATE TABLE IF NOT EXISTS objects (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  owner TEXT NOT NULL REFERENCES institutions(id),
  custodian TEXT NOT NULL REFERENCES institutions(id),
  created_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('expected','held','returned')),
  CHECK(due_at > created_at)
) STRICT;
CREATE TABLE IF NOT EXISTS zones (
  object_id TEXT NOT NULL REFERENCES objects(id),
  zone TEXT NOT NULL,
  metric TEXT NOT NULL CHECK(metric IN ('width','moisture')),
  tolerance INTEGER NOT NULL CHECK(tolerance >= 0),
  PRIMARY KEY(object_id,zone,metric)
) STRICT;
CREATE TABLE IF NOT EXISTS surveys (
  id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id),
  institution TEXT NOT NULL REFERENCES institutions(id),
  instrument TEXT NOT NULL REFERENCES instruments(id),
  phase TEXT NOT NULL CHECK(phase IN ('arrival','return')),
  observed_at INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  packet BLOB NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_arrival ON surveys(object_id) WHERE phase='arrival';
CREATE INDEX IF NOT EXISTS survey_timeline ON surveys(object_id, phase, observed_at);
CREATE TABLE IF NOT EXISTS readings (
  id TEXT NOT NULL REFERENCES surveys(id),
  zone TEXT NOT NULL,
  metric TEXT NOT NULL,
  value INTEGER NOT NULL,
  PRIMARY KEY(id,zone,metric)
) STRICT;
CREATE TABLE IF NOT EXISTS assessments (
  survey_id TEXT PRIMARY KEY REFERENCES surveys(id),
  arrival_id TEXT NOT NULL REFERENCES surveys(id),
  state TEXT NOT NULL CHECK(state IN ('clear','hold','reviewed')),
  mismatches INTEGER NOT NULL CHECK(mismatches >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS comparisons (
  survey_id TEXT NOT NULL REFERENCES assessments(survey_id),
  zone TEXT NOT NULL,
  metric TEXT NOT NULL,
  baseline INTEGER NOT NULL,
  observed INTEGER NOT NULL,
  tolerance INTEGER NOT NULL,
  delta INTEGER NOT NULL,
  requires_review INTEGER NOT NULL CHECK(requires_review IN (0,1)),
  PRIMARY KEY(survey_id, zone, metric)
) STRICT;
CREATE TABLE IF NOT EXISTS clearances (
  survey_id TEXT PRIMARY KEY REFERENCES assessments(survey_id),
  reviewer TEXT NOT NULL,
  institution TEXT NOT NULL REFERENCES institutions(id),
  evidence TEXT NOT NULL,
  decided_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  request_sha TEXT NOT NULL,
  object_id TEXT NOT NULL UNIQUE REFERENCES objects(id),
  survey_id TEXT NOT NULL REFERENCES surveys(id),
  issued_at INTEGER NOT NULL,
  receipt BLOB NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS actions (
  sequence INTEGER PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id),
  action TEXT NOT NULL,
  reference TEXT NOT NULL,
  action_time INTEGER NOT NULL
) STRICT;`;

const schemaVersion = 1;

export class CollectionDatabase {
  readonly query: DatabaseSync;

  constructor(location: string) {
    this.query = new DatabaseSync(location, { enableForeignKeyConstraints: true });
    try {
      this.query.exec('PRAGMA busy_timeout=1500; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      const row = this.query.prepare('PRAGMA user_version').get();
      if (row?.user_version === 0) {
        this.write(() => {
          this.query.exec(schema);
          this.query.exec(`PRAGMA user_version = ${schemaVersion}`);
        });
      } else if (row?.user_version !== schemaVersion) {
        throw new DeskFault('unavailable', 'database schema version is unsupported');
      }
    } catch (error) {
      this.query.close();
      throw error;
    }
  }

  write<T>(work: () => T): T {
    this.query.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.query.exec('COMMIT');
      return result;
    } catch (error) {
      this.query.exec('ROLLBACK');
      throw error;
    }
  }

  read<T>(work: () => T): T {
    this.query.exec('BEGIN');
    try {
      const result = work();
      this.query.exec('COMMIT');
      return result;
    } catch (error) {
      this.query.exec('ROLLBACK');
      throw error;
    }
  }

  log(objectId: string, action: string, reference: string, time: number): void {
    this.query.prepare('INSERT INTO actions(object_id,action,reference,action_time) VALUES(?,?,?,?)')
      .run(objectId, action, reference, time);
  }

  close(): void {
    this.query.close();
  }
}
