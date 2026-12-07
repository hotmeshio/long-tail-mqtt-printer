# The codec is the printer's form

Long Tail parks work as escalations. Who resolves one depends on its role, and every kind of actor needs a translation between the escalation and what it understands. For a person, that translation is the role's **form**. For a machine, it is the fleet's **codec**. This page reads the Bambu codec the way you would read a form.

## Two actors, one escalation

A form schema is JSON that says what a person sees and what they must fill in. The dashboard renders it, the person submits, and the submission becomes the escalation's resolution. The codec does the same job for a printer: it renders the escalation as a request the printer understands, and reads the printer's reports back into its resolution.

| | Form, for a person | Codec, for a printer |
|---|---|---|
| Declared on | The role: `form_schema` | The fleet: `start({ machines: { fleets: [{ ...printers, codec }] } })` |
| Shows the escalation as | Fields on the dashboard | A request on MQTT: `print.project_file` |
| Names what it needs | `required: ['received']` | The job's file: `artifactUrl`, `artifactSha256` (`requireArtifact` on the machine) |
| The actor answers with | A submission | Reports: `gcode_state`, `mc_percent`, `print_error` |
| The answer becomes | The resolver payload | Events: `started`, `progress`, `arrived` → a claim, items and `{ received: true }` |
| Works the escalation with | Claim, items, submit | Claim, items, resolve, under the fleet's bot account |
| Explains problems with | Field help and pattern errors | The error catalog: "The external spool ran out of filament." |
| Rejects bad input with | A 422 | A contract violation, under a strict codec |
| Never knows about | The workflow that parked it | The workflow that parked it |

The same job reaches either actor. The print job parked on `line-print` is rendered by the codec; the unload job parked on `print-unload` is rendered by the role's form, "Receive units", for the person who takes the part off the plate. Both resolve to `{ received: true }`.

## Where the bytes go: pushed before, or pulled after

A print needs a file of a few megabytes. A good MQTT exchange is a few hundred bytes. So the file never rides in the message: the message names the file, and the bytes move on a channel of their own. There are two shapes, and the codec looks the same in both.

**Pulled after.** Many machines take a recipe over MQTT that names an asset on the shared network, then fetch it themselves. Long Tail's generic line protocol works this way: the gateway copies the job's `artifactUrl` and `artifactSha256` into the dispatch, and the machine pulls the file after it reads the message. Trimmed to the body, with an example share path:

```json
{
  "body": {
    "op": "dispatch",
    "cmdId": "…:dispatch",
    "args": {
      "jobId": "P42-press-01",
      "recipe": { "id": "RCP-PRESS-A", "version": "2" },
      "units": [{ "unitId": "U-42", "carrierId": null }],
      "artifact": {
        "url": "smb://files.site-1/recipes/P42.bin",
        "sha256": "…"
      }
    }
  }
}
```

**Pushed before.** A Bambu printer on the LAN prints only files on its own storage, and it fetches nothing from the network. So the bytes are pushed onto it over FTPS before the print job exists, by an activity in the workflow. The job then names the printer-local path, and the codec puts that path in the request:

```json
{
  "print": {
    "sequence_id": "…:dispatch",
    "command": "project_file",
    "param": "Metadata/plate_1.gcode",
    "subtask_name": "Pmx3yzpgt-p1s-01~U-Pmx3yzpgt",
    "url": "file:///sdcard/cache/Pmx3yzpgt.gcode.3mf"
  }
}
```

| | Pulled after | Pushed before |
|---|---|---|
| Who moves the bytes | The machine, after the message | An activity, before the job |
| The job's `artifactUrl` | A network location | A path on the machine |
| The MQTT message carries | A reference | A reference |
| The codec | Copies the reference into the recipe | Copies the reference into the request |

Either way, the codec stays a pure translation of small messages, and the transfer is a separate, retried step you can see. In `printPart` the push is step 1, the print job is step 2, and clearing the file is step 3:

```ts
// 1. Push: the file onto the printer, over FTPS, before any job exists
const file = await push(input, history);
if (!file) return end('scrapped');

// 2. Print: a job on the printer's role, resolved by the printer over MQTT
const printed = await handoff(signalKeys.handoff(input.printKey, STEP.PRINT, attempt), printJob(input, file, attempt), timeout);

// 3. Clear: the printer is done with the file
await clear(input, history);
```

`pushFile` and `clearFile` are activities with a retry policy. Once their retries run out they return the failure as a value (`throwOnError: false`), so the workflow branches on it: a push that keeps failing asks `print-servicing` to retry or scrap, and a clear that fails is recorded and left at that, since the part is already printed. A print that is retried reuses the file already on the printer; nothing is pushed twice.

## What the printer is asked

[`src/printer/codec/requests.ts`](../src/printer/codec/requests.ts) is a table: one entry per command the gateway can send, each producing the printer's own request. A command with no entry has no request, and a command asking for it resolves `unsupported`.

| Gateway command | Printer request | When |
|---|---|---|
| `dispatch` | `print.project_file` | A print job is parked and the printer has room |
| `pause` / `resume` | `print.pause` / `print.resume` | A command escalation asks for it |
| `cancel` | `print.stop` | Only for the print it names |
| `snapshot` | `pushing.pushall` | On taking the fleet, and whenever the gateway needs the printer's whole state |

The print request, field by field:

| Field | From | Why |
|---|---|---|
| `sequence_id` | The command's id | The printer's acknowledgement carries it back, so the gateway knows which command it answers |
| `command` | `project_file` | Print a project file |
| `param` | `Metadata/plate_1.gcode`, or the job's `parameters.plate` | The plate inside the `.3mf` |
| `subtask_name` | `<jobId>~<unitId>` | The name the print runs under. Every later report carries it, so each report finds its job |
| `url` | The job's `artifactUrl` | The file, already on the printer |
| `bed_levelling`, `use_ams` | The job's `parameters` | Print settings, passed through |
| `project_id`, `task_id`, … | `'0'` | Always 0 for a local print |

## What the printer says

[`src/printer/codec/reports.ts`](../src/printer/codec/reports.ts) is the other half of the form. A person submits once; a printer reports about once a second, and after a full report it sends only the fields that changed. So the codec keeps one merged report per printer ([`state.ts`](../src/printer/codec/state.ts)), reads the print's phase from it, and emits an event only when something meaningful changes:

| Printer report | Event | On the print job |
|---|---|---|
| An acknowledgement with `result: success` | `reply accepted` | Claimed by the fleet's bot account |
| An acknowledgement with an `err_code` | `reply refused` | Resolved `dispatch-refused` |
| `stg_cur` names a stage: heating, leveling, … | `job progress` with `stage` | Item `stage:<unit>:<stage>` |
| `gcode_state` RUNNING or PAUSE, the first time | `job started` | Item `started:<unit>` |
| `mc_percent` changes | `job progress` with `percent`, and `layer_num`, `bed_temper`, `nozzle_temper` as `detail.layer`, `detail.bedC`, `detail.nozzleC` | Items at the watch's step: 25, 50 and 75 |
| `gcode_state` FINISH | `job arrived`, `job finished` | Resolved `{ received: true }` |
| `gcode_state` FAILED, or back to IDLE before FINISH | `job withdrawn` | Resolved `withdrawn` |
| `print_error` set, then back to 0 | `alarm raised`, `alarm cleared` | Items `alarm:…:raised:…`, `alarm:…:cleared:…`, and a `line-alarm` escalation |
| A full report, answering `pushall` | `snapshot` | The gateway's view of the printer |

Claimed, items, resolved: these are the verbs a person performs on the same escalation. Which events become items is the job's own choice, declared as its `metadata.watch`; [lifecycle.md](lifecycle.md) follows one print through them.

Two keys tie everything together, and neither needs the codec to know about escalations: `sequence_id` ties an acknowledgement to a command, and `subtask_name` ties a report to a print. The codec stays a function of messages; the gateway owns the escalations.

## What a watch can read

A form's fields are what a person can fill in. A codec's `vocabulary` is what a workflow can watch for. The events carry the line protocol's fields, and the codec declares what it adds, by kind:

```ts
vocabulary: { progress: ['detail.layer', 'detail.layers', 'detail.bedC', 'detail.nozzleC'] },
```

A watch that names `progress.detail.bedC` reads the printer's `bed_temper`, through the codec, without knowing the printer's field name. A watch that names a field the codec does not declare, `detail.bedTemp` say, is refused when it is parked, the way a form refuses a field it does not have. The printer's twin keeps the hottest bed and nozzle of each print this way ([README](../README.md#3-watch-the-twin)).

## When something goes wrong

A form explains itself to a person with help text. The codec explains a printer's errors the same way, in [`catalog.ts`](../src/printer/codec/catalog.ts):

```ts
'07FF-8011': 'The external spool ran out of filament. Load filament and resume the print.',
```

The printer reports `print_error: 134184977`; the codec writes it as `07FF-8011`, raises an alarm with the catalog's text, and the gateway raises a `line-alarm` escalation on `print-servicing` with that sentence. When the printer clears the error, the alarm clears and the escalation resolves itself.

## The FTPS exchange

[`src/printer/files.ts`](../src/printer/files.ts) is the printer's storage, and the only place that knows FTP. Each operation is one session:

| Operation | Commands | Answer |
|---|---|---|
| Upload | `USER bblp`, `PASS <access code>`, `TYPE I`, `PBSZ 0`, `PROT P`, `PASV`, `STOR cache/<name>` | `226` once the printer has written the file |
| Delete | `USER bblp`, `PASS <access code>`, `DELE cache/<name>` | `250`, or `550` when it is already gone (counted as deleted) |

The printer serves implicit FTPS on port 990. Uploads use passive mode with the data channel on the control channel's TLS session, which the printer requires. A file in `cache/` is named in the print request as `file:///sdcard/cache/<name>`. The printer writes to its card slowly: the 2.6 MB boat takes a few seconds against the simulator and can take over a minute on a printer.

## What a codec never does

- **No I/O.** `encode` returns messages and `decode` returns events. The gateway may call `encode` as a dry run, replay messages after a restart, or hand the fleet to another replica; a codec that wrote files or called APIs would do it twice.
- **No escalations.** The codec never reads, claims or resolves one. The gateway does, under the fleet's bot account.
- **No bytes.** Files move before (pushed) or after (pulled) the message, never inside it.

## A codec for another machine

1. Write down the machine's vocabulary: its topics, its commands, its report fields ([`protocol.ts`](../src/printer/codec/protocol.ts)).
2. Fill in what it is asked: one entry per gateway command it supports ([`requests.ts`](../src/printer/codec/requests.ts)).
3. Fill in what it says: which reports become which events ([`reports.ts`](../src/printer/codec/reports.ts)).
4. Give its error codes sentences a person can act on ([`catalog.ts`](../src/printer/codec/catalog.ts)).
5. Decide where its files come from: pulled after the message from a network path, or pushed before it by an activity.
6. Test it against captured messages ([`tests/codec.test.ts`](../tests/codec.test.ts) decodes reports taken from a real printer).
