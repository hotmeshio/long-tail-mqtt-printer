import { describe, expect, it } from 'vitest';
import { Machines } from '@hotmeshio/long-tail';

import { PRINT_RECIPE, bambuFleet, printersFromEnv } from '../src/printer/env';
import { printRow, unloadRow, type PrintPartInput } from '../src/workflows/print-part';

// The rows printPart parks, read the way the gateway reads them.

const ENV = {
  BAMBU_SITE_ID: 'site-1', BAMBU_FLEET_ID: 'printers', BAMBU_PRINTERS: 'p1s-01',
  BAMBU_P1S_01_SERIAL: '01P00A000000001', BAMBU_P1S_01_HOST: 'printer-sim', BAMBU_P1S_01_CODE: '12345678', BAMBU_P1S_01_ENABLED: 'true',
};
const fleet = bambuFleet(printersFromEnv(ENV), ENV);
const printer = Machines.machineById(fleet, 'p1s-01');

const input: PrintPartInput = {
  siteId: fleet.siteId, fleetId: fleet.fleetId, printer: 'p1s-01',
  printerRole: Machines.machineRole(printer), unloadRole: Machines.exitRole(fleet), servicingRole: Machines.operatorRole(fleet),
  printKey: 'P1', source: 'boat/benchy-p1s-0.8-tpu.gcode.3mf', recipe: { ...PRINT_RECIPE },
};
const file = { url: 'file:///sdcard/cache/P1.gcode.3mf', sha256: 'abc' };

const asGateway = (row: { role: string; type: string; metadata: Record<string, unknown> }) => Machines.standardRows.toHandoff({ id: 'row-1', ...row });

describe('printPart rows', () => {
  it('parks the print on the role the fleet declares for the printer', () => {
    expect(printRow(input, file, 1).role).toBe('line-print');
    expect(printRow(input, file, 1).role).toBe(Machines.machineRole(printer));
  });

  it('names the fleet whose gateway hears the printer', () => {
    expect(printRow(input, file, 1).metadata).toMatchObject({ siteId: 'site-1', fleetId: 'printers' });
    expect(unloadRow(input, true, 1).metadata).toMatchObject({ siteId: 'site-1', fleetId: 'printers' });
  });

  it('reads as a handoff into the printer, with the file the printer needs', () => {
    expect(asGateway(printRow(input, file, 1))).toMatchObject({
      siteId: 'site-1', lineId: 'printers', toMachine: 'p1s-01', fromMachine: null, jobId: 'P1-p1s-01',
      units: [{ unitId: 'U-P1', carrierId: 'PLATE-P1' }], artifactUrl: file.url, artifactSha256: 'abc',
    });
  });

  it('names a new job on a retry, so nothing meant for the last attempt reaches the printer', () => {
    expect(asGateway(printRow(input, file, 2))?.jobId).toBe('P1-p1s-01-a2');
  });

  it('hands the printed part to the unload role, from the printer that printed it', () => {
    const row = unloadRow(input, true, 2);
    expect(row.role).toBe(Machines.exitRole(fleet));
    expect(asGateway(row)).toMatchObject({ fromMachine: 'p1s-01', toMachine: null, senderJobId: 'P1-p1s-01-a2', jobId: 'P1-exit' });
  });

  it('is no handoff for a row missing its fleet or units', () => {
    const row = printRow(input, file, 1);
    expect(Machines.standardRows.toHandoff({ id: 'row-1', ...row, metadata: { ...row.metadata, units: [] } })).toBeNull();
  });
});
