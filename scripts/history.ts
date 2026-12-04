/**
 * A printer's history, by its serial number: every state its twin has seen,
 * oldest first, each one escalation with what happened while it lasted.
 *
 *   docker compose exec app npm run history -- [serial]
 *
 * The same search works anywhere escalations are searched: the dashboard,
 * the API (`GET /api/escalations?facets={"serialNumber":"..."}`), or an agent.
 */

try { require('dotenv/config'); } catch { /* dotenv is optional */ }

import { bambuFleet, printersFromEnv } from '../src/printer/env';
import { api, signIn } from './api';

const time = (iso?: string | null) => (iso ? new Date(iso).toISOString().slice(5, 19).replace('T', ' ') : '');

function resolution(row: Record<string, any>): Record<string, any> {
  let payload = row.resolver_payload;
  if (typeof payload === 'string') try { payload = JSON.parse(payload); } catch { return {}; }
  return payload && typeof payload === 'object' ? payload : {};
}

async function main(): Promise<void> {
  const fleet = bambuFleet(printersFromEnv());
  const serialNumber = process.argv[2] || fleet.machines[0].address || fleet.machines[0].machineId;
  await signIn();
  const facets = encodeURIComponent(JSON.stringify({ serialNumber }));
  const { escalations, total } = await api('GET', `/escalations?facets=${facets}&limit=100&sort_by=created_at&order=asc`);
  console.log(`${serialNumber}: ${total ?? escalations.length} escalations`);
  for (const row of escalations) {
    const md = row.metadata ?? {};
    const { items = [] } = await api('GET', `/escalations/${row.id}/items`);
    const { matched, aggregate } = resolution(row);
    const kept = items.map((i: any) => i.itemKey).filter((k: string) => k !== 'seed');
    console.log([
      time(row.created_at), (md.printerState ?? row.type).padEnd(9), (md.orderRef ?? '').padEnd(22),
      row.status === 'pending' ? 'now' : `until ${time(row.resolved_at)} ${matched ?? ''}`,
    ].join('  ').trimEnd());
    if (kept.length) console.log(`                   items      ${kept.join(', ')}`);
    if (aggregate && Object.keys(aggregate).length) console.log(`                   aggregate  ${JSON.stringify(aggregate)}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
