/**
 * Print one file through Long Tail and watch the rows change.
 *
 *   docker compose exec app npm run print -- [path/to/part.gcode.3mf] [station]
 *
 * Without a file it prints the boat: a half-size #3DBenchy sliced for a P1S
 * with a 0.8 nozzle and TPU (boat/README.md).
 *
 * 1. Put the file on the printer over FTPS (a printer on the LAN prints only
 *    files on its own storage) and hash it.
 * 2. Start printPart with that file.
 * 3. Print each row of the run, and the items on it, as they change, until
 *    the workflow ends. The unload row waits for a person on the dashboard.
 *
 * Env: BASE_URL (http://localhost:3000), LT_USERNAME and LT_PASSWORD, and the
 * printers in .env.
 */

try { require('dotenv/config'); } catch { /* dotenv is optional */ }

import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { basename } from 'path';

import { Machines } from '@hotmeshio/long-tail';

import { PRINT_RECIPE, bambuLine, printersFromEnv } from '../src/printer/env';
import { stageFile } from '../src/printer/files';
import { PRINT_PART_WORKFLOW, type PrintPartInput } from '../src/workflows/print-part';

const env = process.env;
const BASE_URL = env.BASE_URL || 'http://localhost:3000';
const BOAT = 'boat/benchy-p1s-0.8-tpu.gcode.3mf';
const WATCH_MS = 2_000;

const ts = () => new Date().toISOString().slice(11, 19);
const say = (msg: string) => console.log(`[${ts()}] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let token = '';

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

const names = new Map<string, string>();

/** The account that holds a row: the printer's bot account, or a person. */
async function holderName(userId: string): Promise<string> {
  if (!names.has(userId)) {
    const user = await api('GET', `/users/${userId}`).catch(() => null);
    names.set(userId, user?.external_id ?? userId.slice(0, 8));
  }
  return names.get(userId)!;
}

/** One line per row: its type and role, status, who holds it, and its items. */
async function look(printKey: string, workflowId: string, shown: Map<string, string>): Promise<unknown> {
  const facets = encodeURIComponent(JSON.stringify({ orderRef: printKey }));
  const { escalations } = await api('GET', `/escalations?facets=${facets}&limit=20&sort_by=created_at&order=asc`);
  for (const row of escalations) {
    const { items = [] } = row.type === Machines.ROW_TYPE.HANDOFF ? await api('GET', `/escalations/${row.id}/items`) : {};
    const holder = row.assigned_to ? ` claimed by ${await holderName(row.assigned_to)}` : '';
    const view = `${row.type} on ${row.role}: ${row.status}${holder} [${items.map((i: any) => i.itemKey).join(', ')}]`;
    if (shown.get(row.id) !== view) say(`${row.id.slice(0, 8)} ${view}`);
    shown.set(row.id, view);
  }
  const resp = await api('GET', `/workflows/${workflowId}/result`).catch(() => null);
  return resp?.result?.data?.status ? resp.result.data : null;
}

async function follow(printKey: string, workflowId: string): Promise<unknown> {
  const shown = new Map<string, string>();
  for (;;) {
    try {
      const result = await look(printKey, workflowId, shown);
      if (result) return result;
    } catch (err) {
      say(`(could not read the run: ${(err as Error).message}; trying again)`);
    }
    await sleep(WATCH_MS);
  }
}

async function main(): Promise<void> {
  const [file = BOAT, stationArg] = process.argv.slice(2);
  if (!existsSync(file)) throw new Error(`${file} is missing; usage: npm run print -- [path/to/part.gcode.3mf] [station]`);
  const printers = printersFromEnv();
  const line = bambuLine(printers);
  const station = stationArg || line.machines[0].machineId;
  const printer = printers.find((p) => p.station === station);
  if (!printer || !line.machines.some((m) => m.machineId === station)) throw new Error(`${station} is not an enabled printer in .env`);

  // 1. The file, on the printer
  const printKey = `P${Date.now().toString(36)}`;
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  say(`copying ${basename(file)} to ${station} over FTPS`);
  const url = await stageFile(printer, file, `${printKey}.gcode.3mf`);
  say(`on the printer at ${url}`);

  // 2. The workflow
  const { LT_USERNAME: username, LT_PASSWORD: password } = env;
  if (!username || !password) throw new Error('set LT_USERNAME and LT_PASSWORD in .env');
  token = (await api('POST', '/auth/login', { username, password })).token;
  const input: PrintPartInput = {
    siteId: line.siteId,
    lineId: line.lineId,
    printer: station,
    printerRole: Machines.machineRole(Machines.machineById(line, station)),
    unloadRole: Machines.exitRole(line),
    servicingRole: Machines.operatorRole(line),
    printKey,
    file: { url, sha256 },
    recipe: { ...PRINT_RECIPE },
    printTimeout: env.PRINT_TIMEOUT || '6h',
  };
  const workflowId = `print-${printKey}`;
  await api('POST', `/workflows/${PRINT_PART_WORKFLOW}/invoke`, { data: input, metadata: { source: 'print-script' }, workflowId });
  say(`started ${workflowId}: a print row on ${input.printerRole} for ${station}`);
  say(`when it finishes, resolve the unload row on ${input.unloadRole} in the dashboard`);

  // 3. Follow it
  say(`done: ${JSON.stringify(await follow(printKey, workflowId))}`);
}

main().catch((err) => {
  console.error(`[${ts()}] failed: ${err.message}`);
  process.exit(1);
});
