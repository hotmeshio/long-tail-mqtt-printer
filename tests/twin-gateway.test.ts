import { afterEach, describe, expect, it } from 'vitest';
import { Machines } from '@hotmeshio/long-tail';
import { FakeLongTail, until, type FakeRow } from '@hotmeshio/long-tail/build/services/machines/testing';

import { bambuCodec } from '../src/printer/codec';
import { bambuFleet, printersFromEnv } from '../src/printer/env';
import { twinWatch, type PrinterTwinInput } from '../src/workflows/printer-twin';
import { PRINTER_STATE } from '../src/workflows/twin-watch';
import { SERIAL, SUBTASK, fullReport, partial } from './fixtures/reports';

// The twin's watches, served by the real gateway reading the Bambu codec: a
// report goes in on the printer's topic, and the watch is read back.

const ENV = {
  BAMBU_SITE_ID: 'site-1', BAMBU_FLEET_ID: 'printers', BAMBU_PRINTERS: 'p1s-01',
  BAMBU_P1S_01_SERIAL: SERIAL, BAMBU_P1S_01_HOST: 'printer-sim', BAMBU_P1S_01_CODE: '12345678', BAMBU_P1S_01_ENABLED: 'true',
};
const ROOT = 'line/v1';
const fleet = bambuFleet(printersFromEnv(ENV), ENV);
const input: PrinterTwinInput = { printer: Machines.commandTarget(fleet, 'p1s-01'), serialNumber: SERIAL, taskQueue: 'printers' };
const REPORT = `${ROOT}/site-1/printers/${SERIAL}/report`;

let gateway: Machines.MachineGateway | undefined;
afterEach(async () => gateway?.stop());

async function startFleet() {
  const broker = new Machines.MemoryBroker();
  const feed = new Machines.MemoryEscalationFeed(broker);
  const lt = new FakeLongTail(feed);
  const codec = bambuCodec({ root: ROOT, fleet });
  gateway = new Machines.MachineGateway({
    bus: new Machines.MemoryMachineBus(broker, Machines.lineFilter(ROOT, fleet.siteId, fleet.fleetId)),
    feed, lt, line: Machines.fleetLine(fleet), codec,
    settings: { topicRoot: ROOT, replyTimeoutMs: 50, dispatchAttempts: 1, offlineDebounceMs: 10, dispatchTtlMs: 60_000, quietMs: 0 },
  });
  await gateway.start();
  const report = (msg: Record<string, unknown>) => broker.publish(REPORT, JSON.stringify(msg));
  const park = (state: Parameters<typeof twinWatch>[1], orderRef: string | null = null) => lt.parkRow(twinWatch(input, state, orderRef) as any);
  const ended = async (row: FakeRow) => {
    await until(() => lt.rows.get(row.id)?.status === 'resolved', 3_000);
    return lt.rows.get(row.id)!;
  };
  return { lt, report, park, ended };
}

const keys = (row: FakeRow) => row.items.map((i) => i.itemKey);

describe('the printer twin, served by the gateway', () => {
  it('tags each watch with the serial number, the state and the order', () => {
    expect(twinWatch(input, PRINTER_STATE.PRINTING, 'J1').metadata).toMatchObject({
      serialNumber: SERIAL, printerState: 'printing', orderRef: 'J1', machineId: 'p1s-01', siteId: 'site-1',
    });
    expect(twinWatch(input, PRINTER_STATE.IDLING, null).metadata).not.toHaveProperty('orderRef');
  });

  it('wakes from idle when a print starts, with the order it is printing', async () => {
    const { report, park, ended } = await startFleet();
    report(fullReport({ gcode_state: 'IDLE', stg_cur: 255, subtask_name: '', mc_percent: 0, print_error: 0 }));
    const idle = park(PRINTER_STATE.IDLING);
    report(partial({ gcode_state: 'RUNNING', stg_cur: 2, subtask_name: SUBTASK, mc_percent: 0 }));
    const row = await ended(idle);
    expect(row.resolver_payload).toMatchObject({ machineId: 'p1s-01', matched: 'is:lastEvent=started|progress' });
    expect(row.resolver_payload?.aggregate.orderRef).toBe(SUBTASK.split('~')[0]);
  });

  it('keeps progress and temperatures while printing, and wakes on an alarm', async () => {
    const { report, park, ended } = await startFleet();
    report(fullReport({ gcode_state: 'RUNNING', stg_cur: 0, subtask_name: SUBTASK, mc_percent: 10, print_error: 0 }));
    const printing = park(PRINTER_STATE.PRINTING, 'J1');
    report(partial({ mc_percent: 30, layer_num: 10 }));
    report(partial({ gcode_state: 'PAUSE', print_error: 134184977 }));
    const row = await ended(printing);
    expect(row.resolver_payload).toMatchObject({ matched: 'is:alarm=raised', aggregate: { percent: 30, peakBedC: 31.625 } });
    expect(keys(row).some((k) => k.startsWith('progress:') && k.endsWith(':25'))).toBe(true);
    expect(keys(row).some((k) => k.startsWith('alarm:'))).toBe(true);
  });

  it('services until the alarm clears', async () => {
    const { report, park, ended } = await startFleet();
    report(fullReport({ gcode_state: 'PAUSE', stg_cur: 0, subtask_name: SUBTASK, mc_percent: 30, print_error: 134184977 }));
    const servicing = park(PRINTER_STATE.SERVICING, 'J1');
    await until(() => keys(servicing).includes('seed'));
    expect(servicing.status).toBe('pending');
    report(partial({ gcode_state: 'RUNNING', print_error: 0 }));
    expect((await ended(servicing)).resolver_payload).toMatchObject({ matched: 'is:alarm=none' });
  });
});
