/**
 * Prepare the site for the printers in .env, once, before the broker and the
 * site NATS start. Everything lands in MACHINE_SITE_DIR (deploy/site):
 *
 * - a development CA, and certificates for the machine broker, the site
 *   NATS, the fleet's controller (Long Tail's gateway) and the fleet's bridge;
 * - site.conf for the site NATS: JetStream, and the users that may publish
 *   and read the fleet's streams;
 * - mosquitto.conf and its ACL for the machine broker, with one bridge per
 *   printer appended, and each printer's CA read from the printer itself.
 *
 * Certificates already on disk are kept; the configuration is rendered again
 * on every run.
 *
 *   MACHINE_SITE_DIR=deploy/site npx ts-node src/site/setup.ts
 */

import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { connect, type DetailedPeerCertificate } from 'tls';

import { Machines, type FleetDef } from '@hotmeshio/long-tail';

import { bambuCodec } from '../printer/codec';
import { PRINTER_ACCESS, bambuFleet, printersFromEnv, type BambuPrinter } from '../printer/env';
import { printerCaFile, renderPrinterBridges } from './bridge';

const DAYS = '825';
const NATS_NAMES = ['site-nats', 'localhost'];
const BROKER_NAMES = ['machine-broker', 'localhost'];
/** Where the broker container mounts the certificates. */
const BROKER_CERTS = '/certs';
/** Where the site NATS and Long Tail mount the site directory. */
const SITE_MOUNT = '/etc/site';

const sansOf = (names: string[]) => names.map((n) => `DNS:${n}`).concat('IP:127.0.0.1').join(',');

function openssl(dir: string, ...args: string[]): void {
  execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
}

function issue(dir: string, name: string, cn: string, extensions: string): void {
  if (existsSync(join(dir, `${name}.pem`))) return;
  writeFileSync(join(dir, `${name}.ext`), extensions);
  openssl(dir, 'req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${cn}`, '-keyout', `${name}.key`, '-out', `${name}.csr`);
  openssl(dir, 'x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', DAYS, '-extfile', `${name}.ext`, '-out', `${name}.pem`);
}

/** The development CA, and a certificate for every identity the site needs. */
function issueCertificates(certDir: string, fleet: FleetDef): void {
  if (!existsSync(join(certDir, 'ca.pem'))) {
    openssl(certDir, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', DAYS, '-subj', '/CN=machine-line-dev-ca', '-keyout', 'ca.key', '-out', 'ca.pem');
  }
  issue(certDir, 'server', NATS_NAMES[0], `subjectAltName=${sansOf(NATS_NAMES)}\nextendedKeyUsage=serverAuth\n`);
  issue(certDir, 'broker', BROKER_NAMES[0], `subjectAltName=${sansOf(BROKER_NAMES)}\nextendedKeyUsage=serverAuth\n`);
  for (const id of [...Machines.clientIds(fleet), Machines.controllerId(fleet), Machines.bridgeId(fleet)]) {
    issue(certDir, id, id, 'extendedKeyUsage=clientAuth\n');
  }
}

/** The root of the chain the printer presents on its MQTT port, as PEM. */
function readPrinterCa(printer: BambuPrinter): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: printer.host, port: PRINTER_ACCESS.MQTT_PORT, rejectUnauthorized: false, timeout: 8_000 }, () => {
      let cert: DetailedPeerCertificate = socket.getPeerCertificate(true);
      while (cert.issuerCertificate && cert.issuerCertificate !== cert) cert = cert.issuerCertificate;
      socket.end();
      const body = cert.raw.toString('base64').match(/.{1,64}/g)!.join('\n');
      resolve(`-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`);
    });
    socket.on('timeout', () => socket.destroy(new Error(`${printer.station} at ${printer.host}:${PRINTER_ACCESS.MQTT_PORT} did not answer`)));
    socket.on('error', reject);
  });
}

async function main(): Promise<void> {
  // 1. The fleet of enabled printers, from .env
  const printers = printersFromEnv();
  const fleet = bambuFleet(printers);
  const root = process.env.MACHINE_TOPIC_ROOT || Machines.DEFAULT_TOPIC_ROOT;
  const dir = process.env.MACHINE_SITE_DIR ?? 'deploy/site';
  const certDir = join(dir, 'certs');
  const brokerDir = join(dir, 'mosquitto');
  mkdirSync(certDir, { recursive: true });
  mkdirSync(brokerDir, { recursive: true });

  // 2. Certificates
  issueCertificates(certDir, fleet);

  // 3. The site NATS: JetStream keeps every report the bridge carries in
  writeFileSync(join(dir, 'site.conf'), Machines.renderSiteConf(fleet, {
    root,
    gatewayUser: process.env.MACHINE_SITE_NATS_USER ?? 'line-gateway',
    gatewayPassword: process.env.MACHINE_SITE_NATS_PASSWORD ?? 'dev_gateway_secret',
    certDir: `${SITE_MOUNT}/certs`,
    storeDir: '/data',
  }));

  // 4. The machine broker: the fleet's listener and ACL, then a bridge to each printer's own broker
  const brokerConf = Machines.renderMosquittoConf(fleet, {
    root, certDir: BROKER_CERTS, siteNats: 'site-nats:8883', aclFile: '/mosquitto/config/acl',
  });
  const bridges = renderPrinterBridges(fleet, printers, { root, certDir: BROKER_CERTS });
  writeFileSync(join(brokerDir, 'mosquitto.conf'), `${brokerConf}\n${bridges}`);
  writeFileSync(join(brokerDir, 'acl'), Machines.renderMosquittoAcl(fleet, bambuCodec({ root, fleet })));

  // 5. Each bridged printer's CA, read once from the printer
  const bridged = printers.filter((p) => fleet.machines.some((m) => m.machineId === p.station));
  for (const printer of bridged) {
    const file = join(certDir, printerCaFile('.', printer.serial));
    if (!existsSync(file)) writeFileSync(file, await readPrinterCa(printer));
  }
  console.log(JSON.stringify({ level: 'info', event: 'site.ready', dir, fleet: `${fleet.siteId}/${fleet.fleetId}`, printers: bridged.map((p) => p.station) }));
}

main().catch((err) => {
  console.error(JSON.stringify({ level: 'error', event: 'site.failed', error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
