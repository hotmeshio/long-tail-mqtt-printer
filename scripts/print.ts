/**
 * Print one file through Long Tail and watch its escalations change.
 *
 *   docker compose exec app npm run print -- [path/to/part.gcode.3mf] [station]
 *
 * Without a file it prints the boat: a half-size #3DBenchy sliced for a P1S
 * with a 0.8 nozzle and TPU (boat/README.md). The path is read by the worker,
 * which runs in the same container.
 *
 * 1. Start printPart with the file. The workflow pushes the file onto the
 *    printer over FTPS, then parks the print job.
 * 2. Print each change to the run's escalations as the verb behind it (created,
 *    claimed, item, resolved) until the workflow ends. The unload escalation waits
 *    for a person on the dashboard.
 * 3. Print the workflow's steps: push, print, clear, unload.
 *
 * Env: BASE_URL (http://localhost:3000), LT_USERNAME and LT_PASSWORD, and the
 * printers in .env.
 */

try { require('dotenv/config'); } catch { /* dotenv is optional */ }

import { existsSync } from 'fs';
import { basename } from 'path';

import { Machines } from '@hotmeshio/long-tail';

import { PRINT_RECIPE, bambuFleet, printersFromEnv } from '../src/printer/env';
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

/** The account that holds an escalation: the printer's bot account, or a person. */
async function holderName(userId: string): Promise<string> {
  if (!names.has(userId)) {
    const user = await api('GET', `/users/${userId}`).catch(() => null);
    names.set(userId, user?.external_id ?? userId.slice(0, 8));
  }
  return names.get(userId)!;
}

interface Seen {
  status: string;
  holder: string;
  items: Set<string>;
}

/** The resolver payload as the list returns it, without the collection the accumulator adds. */
function resolution(row: Record<string, any>): string {
  let payload = row.resolver_payload;
  if (typeof payload === 'string') try { payload = JSON.parse(payload); } catch { /* shown as stored */ }
  if (!payload || typeof payload !== 'object') return '';
  const { $accumulated, $trigger, ...rest } = payload;
  return JSON.stringify(rest);
}

/**
 * One line per change to an escalation, named by the verb behind it: created, claimed,
 * an item added, resolved, and the running values its watch kept. The same verbs a person performs on the dashboard.
 */
async function look(printKey: string, workflowId: string, seen: Map<string, Seen>): Promise<unknown> {
  const facets = encodeURIComponent(JSON.stringify({ orderRef: printKey }));
  const { escalations } = await api('GET', `/escalations?facets=${facets}&limit=20&sort_by=created_at&order=asc`);
  for (const row of escalations) {
    const id = row.id.slice(0, 8);
    const { items = [] } = row.type === Machines.ROW_TYPE.HANDOFF ? await api('GET', `/escalations/${row.id}/items`) : {};
    const holder = row.assigned_to ? await holderName(row.assigned_to) : '';
    let before = seen.get(row.id);
    if (!before) {
      say(`${id} created   ${row.type} on ${row.role}`);
      seen.set(row.id, (before = { status: 'pending', holder: '', items: new Set() }));
    }
    if (holder && holder !== before.holder) say(`${id} claimed   by ${holder}`);
    for (const { itemKey } of items) if (!before.items.has(itemKey)) say(`${id} item      ${itemKey}`);
    if (row.status !== before.status) say(`${id} ${row.status.padEnd(9)} ${row.status === 'resolved' ? resolution(row) : ''}`.trimEnd());
    if (row.status !== before.status && row.metadata?.aggregate) say(`${id} kept      ${JSON.stringify(row.metadata.aggregate)}`);
    seen.set(row.id, { status: row.status, holder, items: new Set(items.map((i: any) => i.itemKey)) });
  }
  const resp = await api('GET', `/workflows/${workflowId}/result`).catch(() => null);
  return resp?.result?.data?.status ? resp.result.data : null;
}

async function follow(printKey: string, workflowId: string): Promise<unknown> {
  const seen = new Map<string, Seen>();
  for (;;) {
    try {
      const result = await look(printKey, workflowId, seen);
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
  const fleet = bambuFleet(printers);
  const station = stationArg || fleet.machines[0].machineId;
  const printer = printers.find((p) => p.station === station);
  if (!printer || !fleet.machines.some((m) => m.machineId === station)) throw new Error(`${station} is not an enabled printer in .env`);

  // 1. The workflow, with the file it pushes onto the printer
  const { LT_USERNAME: username, LT_PASSWORD: password } = env;
  if (!username || !password) throw new Error('set LT_USERNAME and LT_PASSWORD in .env');
  token = (await api('POST', '/auth/login', { username, password })).token;
  const printKey = `P${Date.now().toString(36)}`;
  const input: PrintPartInput = {
    siteId: fleet.siteId,
    fleetId: fleet.fleetId,
    printer: station,
    printerRole: Machines.machineRole(Machines.machineById(fleet, station)),
    unloadRole: Machines.exitRole(fleet),
    servicingRole: Machines.operatorRole(fleet),
    printKey,
    source: file,
    recipe: { ...PRINT_RECIPE },
    printTimeout: env.PRINT_TIMEOUT || '6h',
  };
  const workflowId = `print-${printKey}`;
  await api('POST', `/workflows/${PRINT_PART_WORKFLOW}/invoke`, { data: input, metadata: { source: 'print-script' }, workflowId });
  say(`started ${workflowId}: push ${basename(file)} to ${station} over FTPS, then a print job on ${input.printerRole}`);
  say(`when it finishes, resolve the unload escalation on ${input.unloadRole} in the dashboard`);

  // 2. Follow its escalations
  const result = (await follow(printKey, workflowId)) as { status: string; history: Record<string, unknown>[] };

  // 3. Its steps
  say(`done: ${result.status}`);
  for (const { step, ...rest } of result.history) say(`  ${String(step).padEnd(8)} ${JSON.stringify(rest)}`);
}

main().catch((err) => {
  console.error(`[${ts()}] failed: ${err.message}`);
  process.exit(1);
});
