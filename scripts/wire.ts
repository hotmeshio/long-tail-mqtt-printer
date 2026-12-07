/**
 * The fleet's wire, oldest first: every message the gateway sent the printer
 * and every message it read back, with what it did to which escalation.
 *
 *   docker compose exec app npm run wire            the last 200 messages
 *   docker compose exec app npm run wire -- 500     more
 *
 * A command shows the request the codec wrote, exactly as it went out. An
 * inbound message shows the event the codec decoded and the gateway's
 * actions on escalations. Runs of progress messages that changed nothing fold into
 * one line.
 *
 * Env: BASE_URL (http://localhost:3000), LT_USERNAME and LT_PASSWORD, and the
 * fleet in .env.
 */

try { require('dotenv/config'); } catch { /* dotenv is optional */ }

import { bambuFleet, printersFromEnv } from '../src/printer/env';

const env = process.env;
const BASE_URL = env.BASE_URL || 'http://localhost:3000';
const ACTED = new Set(['claim', 'accumulate', 'resolve', 'create-row', 'refuse', 'hold', 'unmatched', 'unreadable']);

interface WireAction { verb: string; rowId?: string; itemKey?: string; detail?: string }
interface WireEvent {
  at: string; direction: 'in' | 'out'; kind: string; event: string | null; topic: string;
  summary: string; actions: WireAction[]; payload?: unknown;
}

async function api(path: string, token?: string, body?: unknown): Promise<any> {
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${await res.text()}`);
  return res.json();
}

const actionText = (a: WireAction) => `${a.verb}${a.itemKey ? ` ${a.itemKey}` : ''}${a.rowId ? ` on ${a.rowId.slice(0, 8)}` : ''}`;

async function main(): Promise<void> {
  const limit = Number(process.argv[2] || 200);
  const fleet = bambuFleet(printersFromEnv());
  const { token } = await api('/auth/login', undefined, { username: env.LT_USERNAME, password: env.LT_PASSWORD });
  const { events, leading } = await api(`/machines/lines/${fleet.siteId}/${fleet.fleetId}/wire?limit=${limit}`, token);
  if (leading === false) throw new Error('this replica is not leading the fleet; ask the one that is');

  let quiet = 0;
  const flush = () => {
    if (quiet) console.log(`         … ${quiet} more messages, nothing to do`);
    quiet = 0;
  };
  for (const e of (events as WireEvent[]).slice().reverse()) {
    const acted = e.actions.filter((a) => ACTED.has(a.verb));
    if (e.direction === 'in' && !acted.length && (e.kind === 'job' || e.kind === 'unknown')) {
      quiet += 1;
      continue;
    }
    flush();
    const time = e.at.slice(11, 19);
    if (e.direction === 'out') {
      console.log(`${time} OUT ${e.topic}`);
      console.log(`         ${JSON.stringify(e.payload)}`);
    } else {
      console.log(`${time} IN  ${e.summary}${acted.length ? `  →  ${acted.map(actionText).join('; ')}` : ''}`);
    }
  }
  flush();
}

main().catch((err) => {
  console.error(`failed: ${err.message}`);
  process.exit(1);
});
