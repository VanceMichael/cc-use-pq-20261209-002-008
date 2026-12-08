import { Conservation } from '../conservation/assessment.js';
import { DeskFault, digest, integer, token } from '../protocol/format.js';
import { Catalogue } from '../register/catalog.js';
import { CollectionDatabase } from '../register/database.js';
import { sealReceipt } from './receipt.js';

export interface HandoffRequest {
  id: string;
  objectId: string;
  surveyId: string;
  from: string;
  to: string;
  issuedAt: number;
  seal: string;
}

export interface HandoffResult {
  receipt: Buffer;
  repeated: boolean;
}

export class Custody {
  private readonly key: Buffer;

  constructor(
    private readonly db: CollectionDatabase,
    private readonly catalogue: Catalogue,
    private readonly conservation: Conservation,
    key: Buffer,
  ) {
    if (key.length !== 32) {
      throw new DeskFault('invalid', 'handoff signing key must be 32 bytes');
    }
    this.key = Buffer.from(key);
  }

  issue(request: HandoffRequest): HandoffResult {
    for (const [label, value] of [
      ['handoff id', request.id], ['object id', request.objectId], ['survey id', request.surveyId],
      ['sender', request.from], ['receiver', request.to], ['seal', request.seal],
    ] as const) {
      token(value, label);
    }
    integer(request.issuedAt, 'handoff time', 0, 8_640_000_000_000_000);
    const requestHash = digest(JSON.stringify([
      request.id, request.objectId, request.surveyId, request.from, request.to, request.issuedAt, request.seal,
    ])).toString('hex');
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT request_sha,receipt FROM handoffs WHERE id=?').get(request.id);
      if (old) {
        if (old.request_sha !== requestHash || !(old.receipt instanceof Uint8Array)) {
          throw new DeskFault('conflict', 'handoff id already identifies a different receipt');
        }
        return { receipt: Buffer.from(old.receipt), repeated: true };
      }
      const loan = this.catalogue.loan(request.objectId);
      if (loan.status !== 'held') {
        throw new DeskFault('conflict', 'object is outside the handoff stage');
      }
      this.catalogue.requireOpen(request.from);
      this.catalogue.requireOpen(request.to);
      if (loan.custodian !== request.from || loan.owner !== request.to) {
        throw new DeskFault('forbidden', 'handoff participants do not match custody and ownership');
      }
      const latest = this.db.query.prepare(`SELECT id, observed_at, fingerprint FROM surveys
        WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1`).get(loan.id);
      if (!latest || latest.id !== request.surveyId) {
        throw new DeskFault('conflict', 'handoff must use the latest return survey');
      }
      const assessment = this.conservation.get(request.surveyId);
      if (assessment.state === 'hold') {
        throw new DeskFault('conflict', 'outstanding conservation review blocks handoff');
      }
      const earliest = Math.max(Number(latest.observed_at), assessment.clearance?.decidedAt ?? 0);
      if (request.issuedAt < earliest || request.issuedAt > loan.dueAt) {
        throw new DeskFault('conflict', 'handoff is outside the authorized time window');
      }
      const receipt = sealReceipt({
        ...request,
        surveyFingerprint: String(latest.fingerprint),
        clearedBy: assessment.clearance?.reviewer ?? '',
        entries: assessment.comparisons.map(({ zone, metric, delta }) => ({ zone, metric, delta })),
      }, this.key);
      this.db.query.prepare('INSERT INTO handoffs VALUES(?,?,?,?,?,?)')
        .run(request.id, requestHash, loan.id, request.surveyId, request.issuedAt, receipt);
      this.db.query.prepare("UPDATE objects SET status='returned',custodian=? WHERE id=?")
        .run(request.to, loan.id);
      this.db.log(loan.id, 'handoff-issued', request.id, request.issuedAt);
      return { receipt, repeated: false };
    });
  }

  receipt(id: string): Buffer {
    token(id, 'handoff id');
    const row = this.db.query.prepare('SELECT receipt FROM handoffs WHERE id=?').get(id);
    if (!row || !(row.receipt instanceof Uint8Array)) {
      throw new DeskFault('missing', 'handoff not found');
    }
    return Buffer.from(row.receipt);
  }
}
