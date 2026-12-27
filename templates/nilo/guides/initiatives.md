# Initiatives: one per problem, and each one publishes on its own

Read this when turning into work a piece of research, a large request, or the improvements from an exploration.

## Splitting the work

- A new request opens a new stream: declare `placement.stream` with `{ "id": "slug", "title": "Request name" }` in its
  first initiative and the same id in the others. Do not reuse a stream from another request. `nilo stream:list` shows
  the streams and their progress.
- For earlier initiatives, propose the groupings to the owner and, only once they confirm them, apply
  `nilo stream:assign --stream ID --title TITLE --initiatives A,B`.
- Pausing a stream is up to the owner: when they say "pause X", run `nilo stream:pause --stream ID [--reason TEXT]`;
  "resume X" is `nilo stream:resume --stream ID`. While paused, its units do not show up in `next` for any session or
  for autonomy, and they come back as they were. What a unit had claimed finishes its step and releases; do not open
  anything new in the stream.
- If the owner wants **this session** to work only some initiatives, without stopping the others for anyone, do not
  pause: `nilo session:purpose work --session-id ID --initiatives A,B`. `next` and the end of turn do not leave them.
  Without setting anything, the end of turn continues only with those your session claimed, delegated, or planned:
  another one is requested by the owner.
- A query that ends up as work is not researched again: `nilo session:purpose work --session-id ID` and the new stream
  with what was researched in `placement.stream`, `"summary"` (what was found) and `"note": "N-NNN"` (the note that
  keeps it in full) or `"sources": ["path", …]` (what backs it). `stream:list` and the view show it as its origin.
  If the owner says it goes first, confirm with them and run `nilo stream:pause --all --except STREAM --reason
  TEXT`: it pauses the other active streams, which are resumed one by one with `stream:resume`. Then, `nilo
  session:purpose work --session-id ID --stream STREAM` to work on it in this same session.
- An initiative solves a single problem or improvement and reaches production on its own. If the work brings several (a
  data column, a calculation, a screen, an email), they are several initiatives, each with its tree.
- Before writing the tree, check each part against these four criteria. One is enough to separate it into its own
  initiative:
  1. It publishes on its own: the owner would find it useful in production even if the others did not exist.
  2. It is tested on its own: it can be checked end to end without the others.
  3. It depends on an external service or another approval: it sends data outside (to an AI provider, to another API)
     or needs a permission the others do not.
  4. It uses other data or permissions: other tables, other user roles, other secrets.
  They only go together if they cannot be published separately (a schema change and its first use).
- Example: "upload invoices and read them with AI". Uploading without reading may not seem useful to anyone
  (criterion 1), but reading them sends the invoice to an external provider and asks for another approval
  (criterion 3): they are two initiatives, and the upload is published first.
- If the request yields more than one part, show the owner the list before writing the tree: each part with its
  delivery order number, what it solves, and the criterion that separates it. It is to inform, not to get approval:
  continue with the tree and correct it if they ask. Then, `nilo work:plan:write` or `nilo work:add`.
- Phases and blocks order the work within an initiative; they are not for fitting in another purpose.

## What to declare

- `purpose` (`--initiative-purpose`, or `initiative_purpose` in `--from`): the problem in one sentence, in the owner's
  words. If you need an "and" to join two problems, they are two initiatives. Whoever builds, audits, or debugs its units
  gets it in their brief, as the reason for the work: do not repeat it in each unit.
- `release` (`--initiative-release`, or `initiative_release`): what the owner sees in production when it is finished,
  without the others.
- `signals` (`--initiative-signals`, or `initiative_signals`), if any applies and is not yet visible in the code:
  `guarda-datos`, `tiene-usuarios`, `se-publica`, `varios-servicios`. With them Nilo suggests to the owner what that
  project is going to need (guide `suggestions`). Declare what is going to be built, not what it might become.
- Nilo requires the first two when opening the initiative (`nilo work:add`, `nilo work:plan:write`) and shows them in
  `nilo work:review` and in `nilo view`, so the owner sees at a glance whether one mixes things.

## Dependencies between initiatives

- A unit does not depend on an unfinished unit of another initiative: `nilo work:add` and `nilo work:update` reject it
  (`WORK-DEPENDENCY-CROSS-INITIATIVE`).
- If an initiative takes advantage of something from another, it works without it (graceful degradation): it shows what
  there is, hides what is missing or uses a default value, and takes advantage of it when the other is published.
- Depending on a unit already `DONE` is allowed: that part is already published and makes nobody wait.
- If two parts cannot be published separately, they go in the same initiative.

## Earlier trees

- An initiative marked `restructure_required` (reason "declare purpose and publication") keeps working its units.
  Before planning more in it, rewrite its tree with `nilo work:plan:write` declaring `purpose` and `release`.
- If it already mixes purposes, split the pending work with `nilo work:split --initiative ID --units U-000,U-001 --title
  TEXT --initiative-purpose TEXT --initiative-release TEXT`: what has not started yet moves to a new initiative with its
  phase and block, and what is closed or in progress is finished where it is. Show the owner first what moves and by
  which criterion.
- Existing cross dependencies are not broken: `nilo validate` and `nilo work:review` warn about them with their remedy.
