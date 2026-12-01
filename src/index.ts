/**
 * Long Tail with one line of Bambu printers.
 *
 * `start()` runs everything in this process: the API and dashboard, the
 * workflow worker for printPart, and the machine surface. For each line it
 * declares, the surface makes the line's roles and bot accounts, and one
 * replica leads the line and runs its gateway. The gateway watches
 * escalation rows on the printers' roles and speaks to the printers through
 * the codec; the workflow only parks rows.
 *
 * Transports come from the environment (docker-compose.yml sets them):
 * MACHINE_TRANSPORT=nats with MACHINE_SITE_NATS_URL for the printers'
 * reports, MACHINE_MQTT_URL and its certificates for the requests.
 */

try { require('dotenv/config'); } catch { /* dotenv is optional */ }

import { Machines, start, type LTStartConfig } from '@hotmeshio/long-tail';

import { bambuCodec } from './printer/codec';
import { bambuLine, printersFromEnv } from './printer/env';
import { PRINT_PART_WORKFLOW, printPart } from './workflows/print-part';

const WORKERS: LTStartConfig['workers'] = [
  {
    taskQueue: 'printers',
    workflow: printPart,
    config: { description: 'Print one file on one printer, then a person unloads the part.', invocable: true, reset: true },
  },
];

async function main(): Promise<void> {
  // 1. The line: one print station per enabled printer in .env
  const line = bambuLine(printersFromEnv());
  const root = process.env.MACHINE_TOPIC_ROOT || Machines.DEFAULT_TOPIC_ROOT;

  // 2. Long Tail, with the line and the codec its printers speak
  await start({
    database: { connectionString: process.env.DATABASE_URL },
    server: { port: Number(process.env.PORT || 3000) },
    auth: { secret: process.env.JWT_SECRET || 'change-me' },
    // A superadmin to sign in with, created on first boot
    seed: { admin: { externalId: 'superadmin', displayName: 'Super Admin', password: process.env.SEED_ADMIN_PASSWORD } },
    workers: WORKERS,
    machines: {
      lines: [line],
      codec: bambuCodec({ root, line }),
    },
  });
  console.log(JSON.stringify({ level: 'info', event: 'app.ready', line: `${line.siteId}/${line.lineId}`, workflow: PRINT_PART_WORKFLOW }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
