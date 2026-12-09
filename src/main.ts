import { readOfflinePacket, explainReceipt } from './desk/inspection.js';
import { CollectionDesk } from './desk/desk.js';
import { createDeskServer } from './desk/server.js';
import { verifyReceipt } from './custody/receipt.js';
import { decodeSurvey } from './protocol/survey.js';
import { MAX_PACKET, integer } from './protocol/format.js';
import { MAX_SCAN_PACKET, ScanStreamParser, type ScanStrip } from './protocol/scan-format.js';
import { open, constants } from 'node:fs/promises';

function loadKey(): Buffer {
  const hex = process.env.DESK_KEY ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('DESK_KEY must contain 32 bytes in hexadecimal');
  }
  return Buffer.from(hex, 'hex');
}

async function run(args: string[]): Promise<void> {
  switch (args[0] ?? 'serve') {
    case 'serve': {
      if (args.length > 1) {
        throw new Error('Usage: npm start -- serve');
      }
      const path = process.env.DESK_DATABASE ?? 'collection.sqlite';
      const port = integer(Number(process.env.DESK_PORT ?? '8080'), 'port', 0, 65_535);
      const desk = new CollectionDesk(path, loadKey());
      const server = createDeskServer(desk);
      server.once('error', error => {
        desk.close();
        console.error(error.message);
        process.exitCode = 1;
      });
      const stop = () => server.close(() => desk.close());
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address !== 'string') {
          console.log(`Collection desk listening on http://127.0.0.1:${address.port}`);
        }
      });
      return;
    }
    case 'verify': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- verify RECEIPT');
      }
      const receipt = verifyReceipt(await readOfflinePacket(args[1], MAX_PACKET + 32), loadKey());
      console.log(JSON.stringify(receipt, null, 2));
      return;
    }
    case 'inspect-survey': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- inspect-survey SURVEY');
      }
      const survey = decodeSurvey(await readOfflinePacket(args[1], MAX_PACKET));
      console.log(JSON.stringify(survey, null, 2));
      return;
    }
    case 'inspect-scan': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- inspect-scan SCAN');
      }
      const report = await inspectScanFile(args[1]);
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case 'check-pair': {
      if (args.length !== 4) {
        throw new Error('Usage: npm start -- check-pair RECEIPT ARRIVAL RETURN');
      }
      const receipt = verifyReceipt(await readOfflinePacket(args[1], MAX_PACKET + 32), loadKey());
      const arrival = decodeSurvey(await readOfflinePacket(args[2], MAX_PACKET));
      const returned = decodeSurvey(await readOfflinePacket(args[3], MAX_PACKET));
      const result = explainReceipt(receipt, arrival, returned);
      console.log(JSON.stringify(result, null, 2));
      if (!result.consistent) {
        process.exitCode = 2;
      }
      return;
    }
    default:
      throw new Error('Usage: npm start -- serve | verify RECEIPT | inspect-survey SURVEY | inspect-scan SCAN | check-pair RECEIPT ARRIVAL RETURN');
  }
}

async function inspectScanFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  const zoneStats = new Map<string, { zone: string; metric: string; points: number; sum: number;
    min: number; max: number }>();
  try {
    const initial = await file.stat();
    if (!initial.isFile()) {
      throw new Error('input must be a regular packet file');
    }
    if (initial.size > MAX_SCAN_PACKET) {
      throw new Error('scan packet exceeds the byte limit');
    }
    const parser = new ScanStreamParser({
      onHeader() {},
      onStrip(strip: ScanStrip) {
        const key = `${strip.zone}/${strip.metric}`;
        const stat = zoneStats.get(key) ?? { zone: strip.zone, metric: strip.metric,
          points: 0, sum: 0, min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY };
        for (let index = 0; index < strip.values.length; index += 1) {
          const value = strip.values[index] as number;
          stat.points += 1;
          stat.sum += value;
          stat.min = Math.min(stat.min, value);
          stat.max = Math.max(stat.max, value);
        }
        zoneStats.set(key, stat);
      },
    });
    const bufferSize = 64 * 1024;
    let position = 0;
    for (;;) {
      // Allocate per read so a frame tail the parser retains is never overwritten.
      const buffer = Buffer.allocUnsafe(bufferSize);
      const result = await file.read(buffer, 0, buffer.length, position);
      if (result.bytesRead === 0) {
        break;
      }
      parser.push(buffer.subarray(0, result.bytesRead));
      position += result.bytesRead;
    }
    const meta = parser.finish();
    return {
      ...meta,
      zones: [...zoneStats.values()].sort((left, right) =>
        left.zone.localeCompare(right.zone) || left.metric.localeCompare(right.metric))
        .map(({ sum, ...stat }) => ({ ...stat, mean: sum / stat.points })),
    };
  } finally {
    await file.close();
  }
}

void run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
