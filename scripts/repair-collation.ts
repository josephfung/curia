// repair-collation.ts — rebuilds text indexes after the system sort rules change (#3054).
// Curia does this itself at boot. install.sh runs it because it applies migrations before
// Curia starts, and an operator can run it to retry a failed repair:
//   docker compose run --rm curia ./node_modules/.bin/tsx scripts/repair-collation.ts
import pino from 'pino';
import { repairCollation } from '../src/db/collation-repair.js';

const logger = pino({ name: 'repair-collation', level: process.env.LOG_LEVEL ?? 'info' });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  logger.error('DATABASE_URL is not set');
  process.exitCode = 1;
} else {
  const result = await repairCollation(databaseUrl, logger);
  if (result.status === 'current') logger.info('Text indexes match the system sort rules; nothing to rebuild');
  if (result.status === 'failed') process.exitCode = 1;
}
