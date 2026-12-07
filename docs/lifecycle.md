# The life of a print job: claim, items, resolve

A person works an escalation with three verbs: they **claim** it, they may **add items** to it while they work, and they **resolve** it by submitting the form. A printer works its print job with the same three verbs, through the same API, under its fleet's bot account. The gateway performs them; the codec decides which printer messages mean which verb; the job's own watch decides which of them it keeps.

| Verb | A person, on the dashboard | The printer, through the codec | The API both use |
|---|---|---|---|
| Claim | Presses **Claim** | Acknowledges the print request (`sequence_id`, `result: success`) | `POST /api/escalations/:id/claim` |
| Add an item | Adds one in the **Items** panel | Reports a stage, its start, its progress, an alarm | `POST /api/escalations/:id/accumulate` |
| Resolve | Submits the form | Reports `FINISH`: the part has arrived | `POST /api/escalations/:id/resolve` |

One escalation, many messages. A printer reports about once a second for as long as it prints. The print job keeps only what its watch takes, in order:

```
1cdb973b created   handoff on line-print
1cdb973b claimed   by line-controller-site-1-printers
1cdb973b item      stage:U-Pmxcxfm5y:heatbed-preheating
1cdb973b item      stage:U-Pmxcxfm5y:auto-bed-leveling
1cdb973b item      stage:U-Pmxcxfm5y:heating-hotend
1cdb973b item      started:U-Pmxcxfm5y
1cdb973b item      progress:U-Pmxcxfm5y:25
1cdb973b item      progress:U-Pmxcxfm5y:50
1cdb973b item      progress:U-Pmxcxfm5y:75
1cdb973b item      arrived:U-Pmxcxfm5y
1cdb973b resolved  {"units":["U-Pmxcxfm5y"],"received":true,"receiver":"p1s-01"}
1cdb973b kept      {"percent":75,"peakBedC":31.625,"peakNozzleC":249.96875,"remainingSec":60}
```

That is `npm run print`, which names every change by its verb. `kept` is the watch's running values, read from the escalation's `metadata.aggregate`.

## The exchange

```mermaid
sequenceDiagram
    autonumber
    participant W as printPart
    participant LT as Long Tail (the escalation)
    participant G as Gateway
    participant C as Codec
    participant P as Printer

    W->>LT: conditionalAccumulator(print job, with its watch)
    LT-->>G: escalation created
    G->>C: encode(dispatch)
    C->>P: print.project_file (sequence_id, subtask_name, url)
    P-->>C: acknowledgement (sequence_id, success)
    C-->>G: reply accepted
    G->>LT: claim, for the printer
    loop while it prints
        P-->>C: push_status (stg_cur, gcode_state, mc_percent, print_error)
        C-->>G: job progress (stage or percent), job started, alarm
        G->>LT: accumulate what the watch takes
    end
    P-->>C: push_status (gcode_state FINISH)
    C-->>G: job arrived, job finished
    G->>LT: accumulate arrived:<unit>
    G->>LT: resolve { received: true }
    LT-->>W: the wait returns
```

The workflow parks the job and waits. It never sees MQTT, and the printer never sees the escalation.

## Claiming

A claim says the escalation is someone's. On the dashboard a person picks a duration and presses **Claim**; the footer then reads "Claimed by" them. A print job's footer reads "Claimed by line-controller-site-1-printers": the fleet's bot account, which `start({ machines })` made and placed on the printers' role. One account acts for every printer in the fleet, and the job's `station` names which printer it is for.

The gateway claims only once the printer has the job. It sends the print request, waits for the acknowledgement that carries the request's `sequence_id`, and claims then. So an unclaimed print job means the printer does not have the print yet:

- **Waiting for room.** The printer still holds the last part, or another print. The job waits on `line-print`, pending and unclaimed, until the unload escalation is resolved.
- **Refused.** The printer answers with an error code. The gateway resolves the job `dispatch-refused` instead of claiming it, and the workflow asks `print-servicing`.
- **Silent.** No acknowledgement after the gateway's attempts. It asks the printer for a full report (`pushall`); if the printer is running the print anyway, that counts as accepted and the job is claimed. Otherwise it resolves `no-reply`.

A gateway that restarts reads the claim back: a claimed print job is a print the printer already accepted, and nothing is sent again.

## Interim updates are items

The print job is parked as an accumulator: `conditionalAccumulator(..., { accumulate: {} })`. An accumulator holds keyed items in arrival order until it resolves. A person adds them in the Items panel; the gateway adds them for the printer. An item key is added once, so a report delivered twice adds nothing twice.

What becomes an item is decided in two places.

**The codec decides what the printer said.** [`reports.ts`](../src/printer/codec/reports.ts) reads the merged report and emits an event only when something worth saying changes:

| Printer report | Event the codec emits | Item the gateway adds |
|---|---|---|
| `stg_cur` names a stage: heating, leveling, homing, … | `progress` with `stage` | `stage:<unit>:<stage>` |
| `gcode_state` RUNNING or PAUSE, the first time | `started` | `started:<unit>` |
| `mc_percent` changes | `progress` with `percent` | `progress:<unit>:<step>` |
| `print_error` set, then cleared | `alarm` raised, cleared | `alarm:<alarm>:raised:<at>`, `alarm:<alarm>:cleared:<at>` |

The stage names are a table in [`protocol.ts`](../src/printer/codec/protocol.ts) (`STAGE`), from the `stg_cur` codes as the community documents them. Add a code there and it becomes an item; leave it out and it stays in the stream.

**The job decides what it keeps.** `printPart` parks the print job with a watch in its metadata, built by `printWatch` in [`env.ts`](../src/printer/env.ts):

```ts
metadata: {
  ...facets,
  watch: {
    take: Machines.lifecycleTake(25),
    aggregate: {
      percent:      { from: 'progress.percent', reduce: 'latest' },
      remainingSec: { from: 'progress.remainingSec', reduce: 'latest' },
      peakBedC:     { from: 'progress.detail.bedC', reduce: 'max' },
      peakNozzleC:  { from: 'progress.detail.nozzleC', reduce: 'max' },
    },
  },
}
```

`take` names the events that become items and the key each one lands under. `Machines.lifecycleTake(step)` is the standard set:

| Event | Item key | Lands |
|---|---|---|
| `started` | `started:<unit>` | Once |
| `progress` with a `stage` | `stage:<unit>:<stage>` | Once per named stage, whatever order the printer reports it in |
| `progress` with a `percent` | `progress:<unit>:<step>` | Each time the print crosses another step: 25, 50, 75 |
| `alarm` | `alarm:<alarm>:raised:<at>`, `alarm:<alarm>:cleared:<at>` | Once when it is raised, once when it clears |

`progressStep` on the workflow's input picks the step for one print: `10` gives that job nine progress items.

`aggregate` names the values the job keeps current as its items land. They are stored on the escalation as `metadata.aggregate`, so a list of print jobs can show and filter where each print stands:

```
kept      {"percent":75,"peakBedC":31.625,"peakNozzleC":249.96875,"remainingSec":60}
```

Every report, item or not, is kept in the site NATS stream and shown on the fleet's wire (`npm run wire`). The job carries a handful of milestones; the stream keeps the full record. The printer's twin reads the same events through watches of its own, one escalation per state the printer is in ([README](../README.md#3-watch-the-twin)).

## Resolution

A job resolves when every unit it names has arrived. The codec reports an arrival when the printer reports `FINISH`: a printed part exists only once the print ends. The gateway adds `arrived:<unit>`, sees the job now holds an arrival for every unit, and resolves it for the printer with `{ received: true, receiver: 'p1s-01', units }`. The workflow's wait returns that payload, with the items in `$accumulated` and `$trigger: 'resolve'`.

The other ways a print job ends:

| What happened | How the job ends | What `printPart` does |
|---|---|---|
| The print failed, was stopped, or went back to idle | Resolved `{ received: false, errorCode: 'withdrawn' }` | Asks `print-servicing`: retry, manual or scrap |
| The printer refused the request | Resolved `dispatch-refused` | The same |
| No acknowledgement, and the printer does not hold the print | Resolved `no-reply` | The same |
| Nothing before `printTimeout` | The accumulator delivers with `$trigger: 'timeout'` | The same |
| Someone cancelled the job | Cancelled; the gateway sends `print.stop` for that print only | The same |

## One job, several parts

A plate can hold more than one part, and a job can name more than one unit (`units: [...]`). The job resolves on the last arrival, so a plate of four parts would be one print job that collects four `arrived:` items before it resolves.

How the units reach the printer is the codec's call. This codec declares `unitsPerDispatch: 1`: every unit becomes a print of its own, and the gateway splits a job of four units into four dispatches (`<jobId>#1` to `#4`). That fits one part per plate, as here. For a plate of several parts, a codec declares `unitsPerDispatch: null` so the units travel as one job in one request, and reports an arrival for every unit when the plate finishes. Its reports then have to name every unit on the plate, so `subtask_name` would carry the plate's units instead of one.

The same accumulator works above the printer, too. A person's escalation that collects the parts of an order from several printers, `conditionalAccumulator(..., { accumulate: { max: 4 } })`, resolves when the fourth part is added, by a person scanning it or by a workflow.

## For your own machine

1. **Claim:** answer every command with a reply under its command id. Accepted means the machine has the job.
2. **Items:** report `started`, and `progress` with a `percent` or a named `stage`, as the job moves. Report alarms with a raise and a clear.
3. **Resolve:** report an `arrived` event for each unit when it exists at the machine.
4. **End early:** report `withdrawn` when a job ends without its units.
5. **Keep:** give each job a `metadata.watch` that names what it keeps: `Machines.lifecycleTake(step)` for the standard items, and an `aggregate` for the values a list should show.

The form for the same job, "Receive units", resolves it the way a person would. [codec.md](codec.md) reads the codec beside that form.
