/**
 * One Mosquitto bridge per printer. A Bambu printer hosts its own MQTT broker
 * (port 8883, user bblp, its access code as the password), so the site broker
 * connects out to it: the printer's report comes in and the fleet's requests
 * go out, both under the printer's level of the fleet's topics. The bridge's
 * own state (1 or 0), kept on the site broker, says whether the printer is
 * reachable. The printer's certificate is issued to its serial, not its
 * address, so the bridge checks the chain against the printer's CA and skips
 * the host name.
 */

import type { FleetDef } from '@hotmeshio/long-tail';

import { BAMBU_CHANNEL } from '../printer/codec';
import { PRINTER_ACCESS, type BambuPrinter } from '../printer/env';

/** The printer's CA certificate file, as the broker sees it. */
export const printerCaFile = (certDir: string, serial: string) => `${certDir}/bambu-ca-${serial}.pem`;

export function renderPrinterBridge(fleet: FleetDef, printer: BambuPrinter, opts: { root: string; certDir: string }): string {
  const local = `${opts.root}/${fleet.siteId}/${fleet.fleetId}/${printer.serial}/`;
  const remote = `${PRINTER_ACCESS.TOPIC_ROOT}/${printer.serial}/`;
  return `connection ${fleet.siteId}-${fleet.fleetId}-${printer.station}
address ${printer.host}:${PRINTER_ACCESS.MQTT_PORT}
bridge_protocol_version mqttv311
bridge_cafile ${printerCaFile(opts.certDir, printer.serial)}
bridge_insecure true
remote_username ${PRINTER_ACCESS.USER}
remote_password ${printer.code}
remote_clientid line-bridge-${fleet.siteId}-${fleet.fleetId}-${printer.station}
cleansession true
try_private false
notifications true
notifications_local_only true
notification_topic ${local}${BAMBU_CHANNEL.BRIDGE}
topic ${BAMBU_CHANNEL.REPORT} in 0 ${local} ${remote}
topic ${BAMBU_CHANNEL.REQUEST} out 0 ${local} ${remote}
`;
}

/** Bridges for the printers in the fleet. */
export function renderPrinterBridges(fleet: FleetDef, printers: BambuPrinter[], opts: { root: string; certDir: string }): string {
  const inFleet = new Set(fleet.machines.map((m) => m.machineId));
  return printers.filter((p) => inFleet.has(p.station)).map((p) => renderPrinterBridge(fleet, p, opts)).join('\n');
}
