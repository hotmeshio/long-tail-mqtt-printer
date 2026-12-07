/**
 * Long Tail with a fleet of Bambu printers.
 *
 * `start()` runs everything in this process: the API and dashboard, the
 * workflow workers, and the machine surface. The fleet is the printers and
 * the codec they speak. One replica leads the fleet and runs its gateway,
 * the single listener for every printer in it: it reads each report through
 * the codec and serves the escalations workflows park for the printers. Workflows
 * never touch MQTT.
 *
 *   printPart    assigns a print: a handoff the printer resolves
 *   printerTwin  watches a printer for as long as it runs, and asks it to pause when an alarm stops a print
 *
 * Transports come from the environment (docker-compose.yml sets them):
 * MACHINE_TRANSPORT=nats with MACHINE_SITE_NATS_URL for the printers'
 * reports, MACHINE_MQTT_URL and its certificates for the requests.
 */

try { require('dotenv/config'); } catch { /* dotenv is optional */ }

import { Machines, start, type LTStartConfig } from '@hotmeshio/long-tail';

import { bambuCodec } from './printer/codec';
import { bambuFleet, printersFromEnv } from './printer/env';
import { PRINT_PART_WORKFLOW, printPart } from './workflows/print-part';
import { PRINTER_TWIN_WORKFLOW, printerTwin } from './workflows/printer-twin';
import { TASK_QUEUE } from './workflows/queue';

const WORKERS: LTStartConfig['workers'] = [
  {
    taskQueue: TASK_QUEUE,
    workflow: printPart,
    config: { description: 'Print one file on one printer, then a person unloads the part.', invocable: true, reset: true },
  },
  {
    taskQueue: TASK_QUEUE,
    workflow: printerTwin,
    config: { description: 'A printer\'s digital twin: one escalation per state the printer is in, found by its serial number.', invocable: true, reset: true },
  },
];

async function main(): Promise<void> {
  // 1. The fleet: one print station per enabled printer in .env
  const printers = bambuFleet(printersFromEnv());
  const root = process.env.MACHINE_TOPIC_ROOT || Machines.DEFAULT_TOPIC_ROOT;

  // 2. Long Tail, with the fleet and the codec its printers speak
  await start({
    database: { connectionString: process.env.DATABASE_URL },
    server: { port: Number(process.env.PORT || 3000) },
    auth: { secret: process.env.JWT_SECRET || 'change-me' },
    // A superadmin to sign in with, created on first boot
    seed: { admin: { externalId: 'superadmin', displayName: 'Super Admin', password: process.env.SEED_ADMIN_PASSWORD } },
    workers: WORKERS,
    machines: {
      fleets: [{ ...printers, codec: bambuCodec({ root, fleet: printers }) }],
    },
  });
  console.log(JSON.stringify({ level: 'info', event: 'app.ready', fleet: `${printers.siteId}/${printers.fleetId}`, workflows: [PRINT_PART_WORKFLOW, PRINTER_TWIN_WORKFLOW] }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
