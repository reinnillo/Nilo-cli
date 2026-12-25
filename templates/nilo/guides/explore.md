# Guide: explore the project

The truth is what runs, not what the files say. Prove each finding with a test against the live system before
classifying it, and declare nothing dead because of its name or date. Exploration is read-only: it detects, tests and
proposes. The owner authorizes whatever mutates at the Human-Gate.

The explorer answers "what is there and in what state"; the hack, "what could an attacker do".
If what you observed requires adversarial intent, record `class: mejora` and in `action` ask the hack to evaluate
it; use `category: seguridad` only in the `seguridad` dimension. Describe the observable evidence, without claiming
an unproven exploit. Classification takes the proposal to the owner; once approved, the orchestrator opens
its initiative and the hack's unit. An active test keeps its own authorization at the Human-Gate.
The hack cites the explorer's findings and probes without repeating the inventory; pending descriptive work goes back
to the explorer.

## How it is opened

- `nilo explore` (the orchestrator, with its session) opens the initiative `exploracion-proyecto`: one explorer unit
  per group of dimensions (infrastructure, data and security, code) in one block, to launch them in parallel, and
  the `planeacion` unit that you classify.
- It is proposed, not imposed: what the owner asked for comes first. `next` carries `exploration_offer` once when the
  first job finishes, and again before launching a large plan. Tell them in one sentence, with what is lost without it,
  and do not start it without their yes. With their answer, you run the command: `nilo explore` (now),
  `nilo explore:offer --later` (later) or `nilo explore:offer --decline` (no; it is not asked again). If they do not
  answer, carry on with their work.
- In a folder with no code or declared services, the infrastructure group is not opened; the report says so.
- Scope a large ecosystem: one run per host or per repo, citing in each finding where it comes from.

## The daily inspection: exploration of what changed

Exploration is the complete audit at planning time; inspection (guide `autonomy`) is the recurring review.
`nilo inspect:explore` opens the initiative `inspeccion-proyecto` with the same explorers, but their brief carries only
what was committed since the **baseline** (the HEAD of the last finished pass with a model) and what `nilo
inspect` flagged. If one falls to you, do not leave that scope.
The baseline advances when triage (`nilo inspect:triage`)
closes the pass; the first time, with nothing flagged, it is only set. What you record during a pass belongs to it, goes
by its fingerprint (a repeat is not duplicated) and, since it can reach the owner whole, title and proof are written in
everyday words: if they leave it for later, it goes as is into a note. Exploration and inspection do not run at the
same time.

## Explorer (one group of dimensions)

1. Read your contract: your dimensions, their detection categories and their probes.
2. Inventory: `nilo explore:probe --type inventory` has the repos and the leftovers of the installation. Ask about what
   runs with probes: `nilo explore:probe` gives the catalog, and `nilo explore:probe --type TYPE --param
   NAME=VALUE` runs one, on this machine: another machine is inspected with the Nilo installed on it and you read it in
   the hub (`nilo hub:show`).
3. Do not run other commands on your own: evidence only admits registered probes and `ruta:línea`, so whatever you
   run outside them proves nothing. The write gate does not let you write outside `.Nilo/`.
4. Each conclusion is a finding. Draft the file in `.Nilo/exploration/drafts/` and record it with
   `nilo explore:finding --from FILE`. It carries `dimension`, `category`, `class`, `severity`, `subject` (what thing,
   stable across runs), `title`, `proof`, `consequence`, `impact`, `action`, `mutates`, `effect`, `deletes`,
   `paths` and `evidence`.
   The probes for ports, processes, containers, tasks and storage see the whole machine. Look for what in the project
   uses what you find: one of its paths, a port it declares, a container from its compose, its proxy. If nothing
   relates it, `belongs_to: "equipo"`, `class` `vigente` or `no-verificado`, and in `relation` what you looked at: it
   goes separately in the report, as a fact, with no `severity`, no `mutates` and no questions. When in doubt it belongs
   to the project, and you say what is left to check.
5. The owner reads `title`, `proof` and `consequence`: no commands, paths or jargon. Technical detail goes in
   `impact` and `action`.
6. When your dimensions are covered, record the delivery with `nilo history:record`.

## Probes with permitted data

### The project's browser

Declare `exploration.browser: { "command": "node scripts/probe-browser.mjs", "domains": ["app.example"] }`.
`nilo explore:probe --type browser --url https://app.example/status` checks the exact domain before running;
it admits no implicit subdomains or suffixes. It requires the same per-fingerprint AC0 authorization as queries:
without it, it gives the command to answer at the gate, and a changed command loses the permission.

The program receives `NILO_PROBE_URL` and a temporary folder `NILO_PROBE_OUT`. It must leave `screenshot.png`,
`console.json`, `failed-requests.json` and `accessibility.json`. If one is missing, is not regular or is not valid,
the probe is left `unavailable`. Nilo keeps the local capture and the redacted JSON files in
`.Nilo/exploration/probes/<id>/`, with fingerprints of the originals and of what was saved; the record carries redacted
excerpts. The temporary folder is deleted even if the program fails. Screenshots may contain personal data:
they stay out of git and are not sent to the hub.

Nilo does not include a browser. This example uses the Playwright the project already has (ARIA snapshots since 1.49):

```js
import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const config = JSON.parse(await readFile(".Nilo/config.json", "utf8"));
const domains = new Set(config.exploration.browser.domains.map((domain) => domain.toLowerCase()));
const out = process.env.NILO_PROBE_OUT;
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ serviceWorkers: "block" });
  // Redirects and resources must also stay within the declared domains.
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return ["http:", "https:"].includes(url.protocol) && domains.has(url.hostname.toLowerCase())
      ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  const messages = []; const failed = [];
  page.on("console", (message) => messages.push({ type: message.type(), text: message.text() }));
  page.on("pageerror", (error) => messages.push({ type: "pageerror", text: error.message }));
  page.on("requestfailed", (request) => failed.push({ url: request.url(), error: request.failure()?.errorText }));
  page.on("response", (response) => {
    if (response.status() >= 400) failed.push({ url: response.url(), status: response.status() });
  });
  await page.goto(process.env.NILO_PROBE_URL, { waitUntil: "load" });
  await page.screenshot({ path: join(out, "screenshot.png"), fullPage: true });
  const accessibility = await page.locator("body").ariaSnapshot();
  for (const [name, value] of [["console.json", messages], ["failed-requests.json", failed], ["accessibility.json", accessibility]]) {
    await writeFile(join(out, name), JSON.stringify(value));
  }
} finally {
  await browser.close();
}
```

The [ARIA snapshot](https://playwright.dev/docs/api/class-locator#locator-aria-snapshot) is saved as a JSON string.
Blocking Service Workers allows [intercepting requests](https://playwright.dev/docs/api/class-browsercontext#browser-context-route).
The owner must check that the program only navigates, without clicks or forms; Nilo cannot prove it.
Opening a page runs its JavaScript: use pages prepared for reading and credentials with limited permissions.

### Named data queries

The owner declares `exploration.queries`, for example:

```json
{ "exploration": { "queries": {
  "totals": { "command": "node scripts/read-totals.mjs", "description": "Operation totals" }
} } }
```

`nilo explore:probe --type db-read --query totals` only picks that name; it accepts no SQL and no command from the
agent. The first time it refuses without running and gives the command to answer the project gate's question. The
owner reviews the command and authorizes it there; the answer is kept by fingerprint (AC0), separate from other
queries and from deployment. A changed command requires another permission.

The command runs from the project root and gets credentials from its own environment: never declare them in
config or print them. Use a read-only database user and a bounded query. Nilo cannot
prove that an arbitrary program does not write: the owner's permission covers exactly that program.
The record keeps fingerprints of the command and of the full output, and a redacted excerpt of the output. A
failure is left `unavailable` and proves nothing.

### HTTP fields and PM2 variables

The owner declares in config the JSON paths permitted per exact URL and the flags whose boolean may be seen:

```json
{ "exploration": {
  "http_fields": { "https://app.example/status": ["ready", "flags.enabled", "workers.0.active"] },
  "flags": ["FEATURE_ENABLED"]
} }
```

`nilo explore:probe --type http --param url=https://app.example/status --param fields=ready,flags.enabled`
queries only those fields; paths use dots and numeric indexes, with no wildcards. A field that is not permitted is
rejected before querying. The summary shows fields that are absent and fields discarded as sensitive material. The body
leaves only its fingerprint, never an excerpt. Without `fields`, HTTP keeps status, type and size.

`nilo explore:probe --type pm2env --param process=api` queries PM2 on this machine. Per variable it gives `set` or
`unset` (empty or null); only for names in `flags` does it return a boolean `value`, when the original is `true`,
`false`, `0` or `1` (also as strings). Any other value gives only presence. If the process name is
ambiguous, use its id. Neither the environment nor an excerpt is saved: only the summary and the fingerprint of the
response.

## What each class requires

| Class | Evidence |
| --- | --- |
| `publicado-sin-registrar` | `compare` with equal fingerprints: production without a commit, propose committing it |
| `trabajo-ajeno` | `compare` with different fingerprints: it is someone's half-done work, do not touch it |
| `muerto` | a liveness probe (`processes`, `ports` or `containers`) and `traffic` of 7 days or more without people |
| `duplicado` | the liveness of both instances and the `traffic` of each one |
| `caida-o-exposicion` | the path in `proxy` and the probe of its port (`ports`, or `http` to see who answers) |
| `falsa-alarma` | the probe that disproves it |
| `vigente`, `mejora` | one piece of evidence, probe or `ruta:línea` |
| `no-verificado` | `missing`: what evidence was lacking; in the report it goes under "Not verified", never as a problem |

An `unavailable` probe proves nothing. If the logs do not cover 7 days, "dead" and "duplicate" are unverified.
Anything to be deleted requires a `usage` probe of the path or volume.

Before raising the alarm over a 200 on a credential-like name, check the content type and size with `http`: it is almost
always the HTML fallback. Never print the content. Compare secrets by fingerprint (the inventory gives it),
never in plain text.

## Categories by dimension

- **topologia:** proxy routes to ports that are dead or taken by another service; duplicate services alive at the
  same time (double background jobs, an internal name that resolves to both).
- **despliegue:** what is published but not recorded, compared file by file with what runs; definitions that
  lie (compose against the real containers, `definitions` for its validator).
- **datos:** migrations applied by hand, checked by their effect on the schema. Record the file and note
  "do not run with the migrator"; never edit SQL already applied.
- **practicas:** old documentation and instructions that mislead people and AI. What a document contradicts
  in the chosen architecture contract is already opened by `nilo inspect`, without a model; do not duplicate it.
- **seguridad:** secrets in comments or in history; routes with a relaxed CSP that are no longer used.
- **operacion:** unused pieces, one-off programs that have already served, programs that name things that do not exist
  or would do harm if run today, and leftovers (`-prev`/`-old` containers, `dist.prev-*`, `.env.bak`, a nested `.Nilo`,
  stray agent outputs, unignored local configuration).
- **arquitectura:** besides services, repos and how they communicate, `arquitectura-del-codigo`: how each app is
  organized (by type, by feature, layers or none), folders that mix everything and what crosses from one
  feature or app to another, with `ruta:línea`. What the project has already declared (its architecture
  documents and the configurations that already enforce boundaries) is evidence for that same detection; do not
  record it again as a finding. You do not write its question to the owner: at
  classification, `nilo architecture:propose` puts it in the same batch, with its alternatives and the size one
  (`structure:check`); guide `architecture`.
- **arquitectura, pruebas, metodologia, interfaz:** what is current and the improvements, by severity. Whatever you
  discover that the flow must know goes in `discovered` of a `vigente` finding: the validation the project runs, its
  deploy command or the paths of its interface.

## Classification (the planeacion unit)

1. Review the findings (`nilo explore:findings`) and rewrite with `nilo explore:finding --id H-NNN --from FILE` those
   that do not hold up.
2. `nilo explore:classify` and `nilo architecture:propose`: Nilo composes the Human-Gate batch. It asks for one
   authorization per finding that mutates and one decision per improvement, in everyday words (what it is, the proof and
   what happens if it is removed). It also writes `EXPLORACION.md` and the outputs: memory per dimension, validations,
   deployment and interface paths.
3. Release the claim. The unit stays held until the owner answers; the rest of the flow continues.
4. With the answers, claim it again and run `nilo explore:apply`. It creates one cleanup unit per topic and per
   authorization granted, and the verification. A denied one creates nothing.
5. Each approved improvement is a separate request, not work of `exploracion-proyecto`: open its own initiative, with
   what it solves and what it publishes on its own (guide `initiatives`), and note it with
   `nilo explore:finding --id H-NNN --request SLUG`.

## Cleanup and verification

- What changes a repo is a code unit: only the finding's paths, and the PASS commits per repo. Its
  acceptance is `nilo explore:verify --finding H-NNN`.
- What needs root is delivered as an idempotent program in `.Nilo/exploration/programs/`. It backs up,
  tests (`nginx -t` or equivalent), reloads and rolls back on its own if it fails. It is preceded by the diff of what
  would change against what is live, without comments. The auditor requires it.

```sh
#!/bin/sh
set -eu
BACKUP="/var/backups/nilo-$(date +%Y%m%d%H%M%S)"
mkdir -p "$BACKUP" && cp -a /etc/nginx "$BACKUP/"           # backup
# … the change, idempotent: does not fail or duplicate if already done …
if nginx -t; then systemctl reload nginx                    # test and reload
else rm -rf /etc/nginx && cp -a "$BACKUP/nginx" /etc/nginx; exit 1; fi   # rollback
```

- Verification smoke-tests each affected site and API with `http`, and checks with `ports` and `http` that the
  paths and ports that had to close are no longer reachable. What is durable goes to memory (`nilo memory:add`), what
  is pending to units, and the rollback to the finding (`nilo explore:finding --id H-NNN --rollback TEXT`).
