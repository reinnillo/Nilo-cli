# Guide: suggest what the project is going to need

Someone who does not know a piece does not ask for it. Nilo suggests it to the owner when the project is going to need
it: one at a time, only once, and never with someone working or with another decision waiting for them.
`nilo suggest:list` says which ones fit here, why, and what they answered.

## What to do with `suggestion` in `next`

1. **To be asked.** If the owner already asked you for it, do not ask them about it: plan it and record it with
   `nilo suggest:apply --id PIEZA --initiative ID`. If not, run `nilo suggest:propose`: the question enters the
   Human-Gate batch, with the recommended option first and "Keep it as today" always.
2. **Accepted.** Nothing has been installed. Plan an initiative with what it says below and record which one it is.
   Anything that costs money, an account or a new dependency is asked about first, with alternatives (guide
   `human-gate`).
3. **Answered in their own words** (`said`). Do what they said and record it: `--initiative ID`, `--already` if they
   already have it, or `--decline` if they said no.

"I already have it" and "Keep it as today" ask for nothing more, and are not repeated. If they change their mind,
`nilo suggest:propose --id PIEZA` asks again. An unattended session neither asks nor answers.

## Where it comes from

Nilo reads, without a model, what is in the project: database dependencies, a compose, a hosting, how it is
deployed. What does not exist yet you declare when opening the initiative, with `signals` (guide `initiatives`). Do not
declare a signal to provoke a suggestion: if you believe something is needed and it is not on the list, tell them.

## Backups (`copias`)

- What gets copied (the database and the files users upload), how often and how long it is kept: have them say how much
  work they can afford to lose.
- The copy leaves the computer where the data is. One on the same disk is no use when the disk fails.
- The unit is not done until a copy is **restored** somewhere else and the data checked. That is its acceptance command.
- A copy that fails sends an alert. Access keys do not go in the repository.
- If the database is a provider's, first check what backups its plan already makes, and do not set up others on top
  without telling them.

## A Docker just for this project (`docker`)

There is nothing to plan here: run `nilo docker:on` and tell them what it uses (guide `docker`). With it on, the
suggestion resolves itself. If Docker is missing on the computer, the command says how to install it, and the owner
does that.

## A separate test environment (`pruebas`)

- The same steps that publish, with another destination: `nilo deploy:config` publishes to production; the test one
  goes out first.
- Its own data and its own keys. Made-up data: their users' real data is not copied there.
- Anything that sends email, charges or notifies someone is off or in test mode there.
- Make it noticeable that it is the test one, and keep search engines from finding it.
