/**
 * Bring each enabled printer's twin to life, once. A twin runs for as long as
 * its printer does; running this again leaves a living twin as it is.
 *
 *   docker compose exec app npm run twin
 */

try { require('dotenv/config'); } catch { /* dotenv is optional */ }

import { Machines } from '@hotmeshio/long-tail';

import { bambuFleet, printersFromEnv } from '../src/printer/env';
import { PRINTER_TWIN_WORKFLOW, twinWorkflowId, type PrinterTwinInput } from '../src/workflows/printer-twin';
import { TASK_QUEUE } from '../src/workflows/queue';
import { api, signIn } from './api';

async function main(): Promise<void> {
  const printers = printersFromEnv();
  const fleet = bambuFleet(printers);
  await signIn();
  for (const machine of fleet.machines) {
    const serialNumber = machine.address ?? machine.machineId;
    const data: PrinterTwinInput = { printer: Machines.commandTarget(fleet, machine.machineId), serialNumber, taskQueue: TASK_QUEUE };
    const workflowId = twinWorkflowId(serialNumber);
    const started = await api('POST', `/workflows/${PRINTER_TWIN_WORKFLOW}/invoke`, { data, metadata: { source: 'twin-script' }, workflowId })
      .then(() => true)
      .catch((err) => {
        if (/duplicate|exists/i.test(err.message)) return false;
        throw err;
      });
    console.log(`${machine.machineId} (${serialNumber}): ${started ? 'twin started' : 'twin already alive'} as ${workflowId}`);
  }
  console.log('npm run history shows what each twin has seen');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
