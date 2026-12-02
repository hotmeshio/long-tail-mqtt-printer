# Long Tail MQTT printer

A Bambu 3D printer resolves a [Long Tail](https://hotmesh.io) escalation row over MQTT, the same kind of row a person resolves on the dashboard. A simulated P1S runs the whole thing without a printer.

Long Tail parks work as rows, and every actor needs a translation between the row and what it understands. For a person, that translation is a **form**: JSON that renders the row as fields and turns the submission into the row's resolution. For a machine, it is a **codec**: code that renders the row as the machine's own request and turns the machine's reports into the row's resolution. This repo makes that second translation visible, one file at a time.

| | Form, for a person | Codec, for a printer |
|---|---|---|
| Shows the row as | Fields on the dashboard | `print.project_file` on MQTT |
| The actor answers with | A submission | Reports: `gcode_state`, `mc_percent`, `print_error` |
| The answer becomes | The resolver payload | `started`, `progress`, `arrived` → items and `{ received: true }` |
| Works the row with | Claim, items, submit | Claim, items, resolve |
| Explains problems with | Field help | The error catalog: "The external spool ran out of filament." |

Read [docs/codec.md](docs/codec.md) for the whole codec, field by field, and [docs/lifecycle.md](docs/lifecycle.md) for one print row from claim to resolution.

## Run it

You need Docker. Nothing else.

```bash
cp .env.example .env
docker compose up -d --build
docker compose exec app npm run print
```

`npm run print` starts the `printPart` workflow with the boat, a half-size #3DBenchy, and prints each row as it changes. A simulated print takes a minute:

```
[18:47:00] started print-Pmx6h9h7i: push benchy-p1s-0.8-tpu.gcode.3mf to p1s-01 over FTPS, then a print row on line-print
[18:47:02] 9d71d36d created   handoff on line-print
[18:49:09] 9d71d36d claimed   by machine-site-1-print-1-01P00A000000001
[18:49:09] 9d71d36d item      stage:U-Pmx6h9h7i:heatbed-preheating
[18:49:11] 9d71d36d item      stage:U-Pmx6h9h7i:auto-bed-leveling
[18:49:11] 9d71d36d item      stage:U-Pmx6h9h7i:heating-hotend
[18:49:13] 9d71d36d item      started:U-Pmx6h9h7i
[18:49:27] 9d71d36d item      progress:U-Pmx6h9h7i:25
[18:49:41] 9d71d36d item      progress:U-Pmx6h9h7i:50
[18:49:58] 9d71d36d item      progress:U-Pmx6h9h7i:75
[18:50:12] 9d71d36d item      arrived:U-Pmx6h9h7i
[18:50:12] 9d71d36d resolved  {"units":["U-Pmx6h9h7i"],"received":true,"receiver":"p1s-01"}
[18:50:12] 42520555 created   handoff on print-unload
[18:50:12] 42520555 item      released:U-Pmx6h9h7i
```

Each line is one verb on one row: created, claimed, an item added, resolved. The print row was claimed, given its items and resolved by `machine-site-1-print-1-01P00A000000001`: the printer's own bot account, working the row with the verbs a person uses. Now play the person who takes the part off the plate. Open the dashboard at http://localhost:3000, sign in as `superadmin` with the password in `.env`, and resolve the row on **print-unload**. Its form is "Receive units", the person's half of the same handoff. The script then prints the workflow's steps:

```
[06:16:50] done: complete
[06:16:50]   push     {"attempt":1,"url":"file:///sdcard/cache/Pmx4azg3g.gcode.3mf","bytes":2650821}
[06:16:50]   print    {"attempt":1,"received":true}
[06:16:50]   clear    {"cleared":true}
[06:16:50]   unload   {"received":true}
```

To see the MQTT side of the same print:

```bash
docker compose exec app npm run wire
```

```
00:39:59 OUT line/v1/site-1/print-1/01P00A000000001/request
         {"print":{"sequence_id":"c20dc53b-...:dispatch","command":"project_file","param":"Metadata/plate_1.gcode",
          "subtask_name":"Pmx3yzpgt-p1s-01~U-Pmx3yzpgt","url":"file:///sdcard/cache/Pmx3yzpgt.gcode.3mf", ...}}
00:39:59 IN  reply accepted c20dc53b-...:dispatch
00:40:00 IN  job started U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate started:U-Pmx3yzpgt on row c20dc53b
         … 14 more messages, nothing to do
00:40:14 IN  job progress U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate progress:U-Pmx3yzpgt:25 on row c20dc53b
  ...
00:40:59 IN  job arrived U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate arrived:U-Pmx3yzpgt on row c20dc53b; resolve on row c20dc53b
00:40:59 IN  job finished U-Pmx3yzpgt (Pmx3yzpgt-p1s-01) ok  →  accumulate released:U-Pmx3yzpgt on row 29f54a49
```

Each `OUT` line is a request exactly as the codec wrote it. Each `IN` line is the event the codec read, and what the gateway did with it. The dashboard's **Lines** view shows the same tape live: open the line `site-1 / print-1`.

## The workflow: push, print, clear, unload

[`src/workflows/print-part.ts`](src/workflows/print-part.ts) never imports MQTT or FTP:

| Step | What | Carries |
|---|---|---|
| 1. Push | An activity uploads the file to the printer over FTPS | The bytes, once |
| 2. Print | A row on the printer's role, resolved by the printer | A path, over MQTT |
| 3. Clear | An activity deletes the file over FTPS | Nothing left behind |
| 4. Unload | A row on the unload role, resolved by a person | |

A Bambu printer on the LAN prints only files on its own storage, so the file is pushed before the print row exists. The MQTT exchange stays a few hundred bytes that name the file by path. Machines that fetch their own files from a network share work the other way round: the row names a network path and the machine pulls it after the message. Both shapes keep the bytes out of the message and the codec identical in shape; [docs/codec.md](docs/codec.md#where-the-bytes-go-pushed-before-or-pulled-after) compares them.

The activities retry on their own (three retries, backing off), then return their failure as a value. A push that keeps failing asks `print-servicing` to retry or scrap. A print that is retried reuses the file already on the printer.

## How a row becomes MQTT

The print row the workflow parks:

```ts
await conditionalAccumulator(signalKeys.handoff(printKey, 0, attempt), {
  role: 'line-print',                 // the role the line declares for the printer
  type: 'handoff',
  metadata: {
    siteId: 'site-1', lineId: 'print-1',
    toMachine: 'p1s-01', fromMachine: null,
    jobId: 'Pmx4azg3g-p1s-01',
    units: [{ unitId: 'U-Pmx4azg3g', carrierId: 'PLATE-Pmx4azg3g' }],
    artifactUrl: 'file:///sdcard/cache/Pmx4azg3g.gcode.3mf', artifactSha256: '…',  // from step 1
    recipeId: 'print-file', recipeVersion: '1', process: 'print', attempt: 1,
  },
  accumulate: {},
  timeout: '6h',
});
```

From there, every step belongs to Long Tail's gateway for the line, except two that belong to the codec:

| # | What happens | Who |
|---|---|---|
| 1 | The row is created. Long Tail publishes an escalation event in process. | Long Tail |
| 2 | The gateway leading `site-1/print-1` reads the row back and checks it is a handoff into `p1s-01` on `p1s-01`'s role. | Gateway |
| 3 | The printer has room (`queueDepth: 1`) and the row names a file (`requireArtifact`), so the gateway builds a generic `dispatch` command. | Gateway |
| 4 | `encode` turns it into `print.project_file` on `line/v1/site-1/print-1/<serial>/request`. | **Codec** ([requests.ts](src/printer/codec/requests.ts)) |
| 5 | The gateway publishes it to the machine broker at QoS 1; a Mosquitto bridge carries it to the printer's own broker as `device/<serial>/request`. | Gateway, broker |
| 6 | The printer acknowledges and prints. Its reports come back over the bridge into the site NATS, where JetStream keeps every one. | Printer, broker, NATS |
| 7 | `decode` turns each report into generic events: `reply accepted`, `started`, `progress`, `arrived`, alarms, presence. | **Codec** ([reports.ts](src/printer/codec/reports.ts)) |
| 8 | The gateway acts on the events as the printer's bot account: it claims the row, notes items, and resolves it with `{ received: true, receiver: 'p1s-01' }`. | Gateway |
| 9 | The workflow wakes with that result and moves on. | Workflow |

## Claim, items, resolve

A person works an escalation with three verbs, and the printer works its print row with the same three, through the same API:

| Verb | A person, on the dashboard | The printer, through the codec |
|---|---|---|
| Claim | Presses **Claim** | Acknowledges the print request |
| Add an item | Adds one in the **Items** panel | Reports a stage, its start, its progress, a pause |
| Resolve | Submits the form | Reports `FINISH`: the part has arrived |

Open the print row on the dashboard while it prints: the footer reads "Claimed by" the printer, and the **Items** panel fills as it goes. How much lands there is two settings in `docker-compose.yml`: `MACHINE_LIFECYCLE` turns the items on, and `MACHINE_PROGRESS_STEP` sets how often progress is noted. [docs/lifecycle.md](docs/lifecycle.md) has the sequence diagram, what claiming means, and every way a print row ends.

## Why the codec handles this row

There is no special role type. `line-print` is an ordinary role. Three things together make a row the printer's to resolve:

1. **It is a handoff.** Its type is `handoff` and its metadata carries the handoff facets: `siteId`, `lineId`, `jobId`, `units`, `toMachine`.
2. **It is on the machine's role.** The line declares which role each machine resolves (`machines[].role`, by default `line-<process>`, so `line-print` here).
3. **It names a line the gateway leads.** `siteId` and `lineId` must match. Each line has one gateway, led by one replica that holds a Postgres advisory lock.

The line and its codec are declared once, in [src/index.ts](src/index.ts):

```ts
const line = bambuLine(printersFromEnv()); // a print station per printer in .env

await start({
  // ...database, auth, workers
  machines: { lines: [line], codec: bambuCodec({ root, line }) },
});
```

`start({ machines })` makes the line's roles (`line-print`, `print-unload`, `print-servicing`, each with its form), a bot account for each printer on the printer's role, and a controller account for the gateway. Sending a printer a job means parking a row on its role, so Long Tail's role permissions decide who can.

## The components

| Component | Where | What it does |
|---|---|---|
| Workflow | [src/workflows/print-part.ts](src/workflows/print-part.ts) | Push, print, clear, unload; asks `print-servicing` when a step stops |
| Activities | [src/workflows/activities.ts](src/workflows/activities.ts) | `pushFile` and `clearFile`: the bytes, over FTPS |
| Codec | [src/printer/codec/](src/printer/codec) | The printer's form: [requests.ts](src/printer/codec/requests.ts) (what it is asked), [reports.ts](src/printer/codec/reports.ts) (what it says), [protocol.ts](src/printer/codec/protocol.ts) (its vocabulary), [catalog.ts](src/printer/codec/catalog.ts) (its errors, in sentences) |
| Printer storage | [src/printer/files.ts](src/printer/files.ts) | Upload and delete over implicit FTPS on port 990 |
| Line | [src/printer/env.ts](src/printer/env.ts) | The printers from `.env`: station, serial, role, `queueDepth: 1`, `requireArtifact` |
| Gateway | inside Long Tail (`app`) | Watches the line's rows and the printers' reports, and connects them |
| Machine broker | `machine-broker` (Mosquitto) | TLS with client certificates and an ACL; one bridge per printer to the printer's own broker |
| Site NATS | `site-nats` (JetStream) | Keeps every report in a durable stream |
| Site setup | [src/site/](src/site) | Renders the certificates, the broker and NATS configuration, and the bridges |
| Simulated printer | [src/sim/](src/sim) | A P1S on the network: its own broker on 8883, FTPS on 990, real report shapes, and drills |

## When something goes wrong

The simulated printer takes drills on port 8092: what someone standing at a real printer would do.

```bash
curl localhost:8092/                    # the printer's state and the files on its storage
curl -X POST localhost:8092/runout      # the spool runs out mid-print
curl -X POST localhost:8092/resume      # filament loaded, resumed at the printer
curl -X POST localhost:8092/occupy      # a print started elsewhere takes the printer
curl -X POST localhost:8092/vacate      # that print ends; the printer is idle
```

- **Runout:** the printer pauses with error `07FF-8011`. A `line-alarm` row goes to `print-servicing` with the catalog's sentence. The print row gets a `paused:print-error:…` item and stays open. After `resume`, the alarm row resolves itself and the print finishes.
- **Busy printer:** after `occupy`, the printer refuses the next print. The print row resolves `dispatch-refused` and the workflow asks `print-servicing`: retry, manual or scrap. `vacate`, then answer `retry`: the print runs again from the file already on the printer.
- **Unreachable printer before the push:** `docker compose stop printer-sim-broker printer-sim`, then print. The push fails four times over about 30 seconds, and the workflow asks `print-servicing` to retry or scrap. Start the printer again (`docker compose start printer-sim`, then `printer-sim-broker`) and answer `retry`.
- **Printer offline mid-print:** a `machine-offline` row goes to `print-servicing` after 15 seconds and resolves itself when the printer is heard again.
- **A second print:** the printer is held until its part is unloaded. A second print's row waits on `line-print`, unclaimed, until the unload is resolved.

`curl localhost:8092/` lists the files on the printer's storage: the boat appears when the push finishes and disappears when the print does.

## Print on a real printer

1. On the printer: **Settings → Network**, turn on **LAN Only**, then **Developer Mode**. The same screen shows the IP address and the **Access Code**. Without Developer Mode the printer reports its status but refuses prints from anything but Bambu's own software.
2. In `.env`, clear `COMPOSE_PROFILES`, and set the printer's serial, IP address and access code in the `BAMBU_P1S_01_*` block (`.env.example` shows both).
3. Delete `deploy/` so the site setup reads the printer's CA, and start again: `docker compose up -d --build`.
4. Clear the bed. The boat is sliced for a P1S with a **0.8 nozzle and TPU** ([boat/README.md](boat/README.md)). For any other nozzle or filament, slice your own `.gcode.3mf`, put it in `files/`, and run `docker compose exec app npm run print -- files/<name>.gcode.3mf`.

In Developer Mode a printer may not pause on its own filament runout sensor. Watch prints in this mode, and turn Developer Mode and LAN Only off when you are done.

## Layout

| Path | Holds |
|---|---|
| `src/index.ts` | `start()`: the database, the worker, the line and its codec |
| `src/workflows/` | `printPart` and its activities |
| `src/printer/codec/` | The codec: what the printer is asked, what it says, its vocabulary and its errors |
| `src/printer/` | The line from `.env`, and the printer's storage over FTPS |
| `src/site/` | The site setup and the printer bridges |
| `src/sim/` | The simulated printer: its broker's files, FTPS storage, the printer, the drills |
| `scripts/print.ts` | Start `printPart` with a file and follow its rows |
| `scripts/wire.ts` | The line's wire record: what went out, what came in, what the gateway did |
| `docs/codec.md` | The codec, read like a form |
| `docs/lifecycle.md` | One print row: claimed, given its items, resolved |
| `boat/` | The boat and the presets it was sliced with |
| `tests/` | The codec against reports taken from a real P1S, the rows as the gateway reads them, the simulator and its storage |

```bash
npm install
npm test
```

## Further reading

- [Machines](https://hotmesh.io/docs/build/machines) on hotmesh.io: the full contract for lines, rows, commands, the codec seam and the topology.
- [A row becomes a print job](https://hotmesh.io/blog/a-row-becomes-a-print-job): this repo, told as a story.
- [The codec is the form](https://hotmesh.io/blog/the-codec-is-the-form): the lifecycle a person and a printer share, claim, items, resolve.

#3DBenchy by Creative Tools is in the public domain ([CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)).
