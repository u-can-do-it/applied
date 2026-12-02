# Architecture

How Jobwatch is put together: what runs when, which code writes which table, the three lifecycles, where
each module lives, and the words the code uses. Running it: [OPERATIONS.md](OPERATIONS.md). Changing it:
[CONTRIBUTING.md](../CONTRIBUTING.md). Why it is built this way: [decisions/](decisions).

## At a glance

```mermaid
flowchart LR
  Cron[Supabase Cron] -->|Bearer secret| CronApi["/api/cron/scrape"]
  Button["Scrape now"] --> ScrapeApi["/api/scrape"]
  Bot[Telegram commands] --> TgApi["/api/telegram"]
  CronApi --> Pipeline["scrape pipeline (lib/listings): fetch → own → ingest → select → record → AI filter → notify"]
  ScrapeApi --> Pipeline
  TgApi --> Pipeline
  Pipeline --> Boards[("board registry (lib/boards) + parsers")]
  Pipeline --> Outbound["fetchOutbound (SSRF checks)"] --> Sites[(job boards)]
  Outbound -->|refused by a board that blocks the server| Ant["ScrapingAnt (lib/scraping-ant.ts)"] --> Sites
  Pipeline --> Channels["notification channels (lib/channels)"]
  Channels --> Telegram[Telegram Bot API]
  Channels --> Push["Web Push (web-push → push services)"] --> Phone["your phone: the installed PWA, public/sw.js"]
  CronApi -->|after the scrape| AiRuns["AI runs: slices under a lock (lib/ai)"]
  AiRuns --> OpenAI
  UI["features/*: offers · ai · applications · scraping · notifications · telegram · health · activity"] --> Actions["server actions: action() = login + zod + Result"]
  Actions --> Services["services (lib/*): the rules"] --> Repos["lib/db/repos: one per table"] --> DB[("Supabase Postgres: Drizzle schema + migrations")]
  Pipeline --> Repos
  AiRuns --> Repos
```

Everything runs in one Next.js app on Vercel. There is no queue or worker service: background work runs in
`after()` (after the response, in the same function) and is picked up again by the next trigger when it runs
out of time. Every database access is server-side, through Drizzle over postgres.js, connected to Supabase's
Session pooler ([ADR 0001](decisions/0001-drizzle-over-postgrest.md)).

## Data flow

### Triggers

| Trigger                                     | Route                       | What it does                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supabase Cron (`pg_cron` + `pg_net`)        | `GET /api/cron/scrape`      | Knocks every 5 minutes. Checks the secret, then whether a run is due (`checkDue`: not paused, within the hours, the interval passed), or else a [follow-up](#linkedins-pace-and-the-follow-up). Takes the lock, answers 202 at once, runs the scrape in `after()`, then continues waiting AI runs in the time left. `?force=1`, `?wait=1` by hand. |
| "Scrape now" (header, Notifications)        | `POST /api/scrape`          | Same-origin and login checks, then a full run whatever the schedule; the AI check and the notifications go on in `after()`.                                                                                                                                                                                                                        |
| `/scrape` in Telegram                       | `POST /api/telegram`        | A full run in `after()`; the bot replies with the counts. The other commands mute, unmute, send the queue and report status.                                                                                                                                                                                                                       |
| Settings → AI filter / "Check …"            | server render, action       | Starts an AI run, and on every render (and every 4 s while a run is open) continues a paused one in `after()`.                                                                                                                                                                                                                                     |
| "Mark applied", "Add", "Fetch again"        | server actions              | Save the application, then fetch its ad text in `after()`.                                                                                                                                                                                                                                                                                         |
| An offer's window (Offers, after its title) | `GET /api/offer`            | Asked as you point at its button: the job's complete ad with the board's details (fetched then the first time, saved in `offer_details`), your note on it (`job_notes`) and the verdict. "Mark applied" there takes the note to the application.                                                                                                   |
| Opening the Applied tab                     | server render               | Marks applications with no news for 30 days (a year in the talent pool) as ghosted.                                                                                                                                                                                                                                                                |
| Any page, once a minute                     | `GET /api/changes`          | `AutoRefresh` compares a fingerprint (last run, newest offer, queue size, lock, mute) and refreshes the page only when it changed.                                                                                                                                                                                                                 |
| The Gmail script, every 10 minutes          | `POST /api/alerts/linkedin` | Checks its secret (derived from the cron one), takes one LinkedIn job alert email and queues the jobs it links to in `alert_jobs` for the next run (`lib/listings/alert-email.ts` reads only their ids).                                                                                                                                           |

### The scrape pipeline

`runAll()` in [`lib/listings/run.ts`](../lib/listings/run.ts) puts the steps in
[`lib/listings/pipeline/`](../lib/listings/pipeline) in order, under the scrape lock, with a row in
`scrape_runs`:

1. **`fetchListings`** (`fetch.ts`): every enabled scraper's pages (4 scrapers at once, 20 s per page), through
   `fetchOutbound`, parsed by the scraper's kind ([`lib/listings/registry.ts`](../lib/listings/registry.ts)),
   then filtered: a keyword in the title or skills and a city (or remote), each where the scraper checks it,
   and not an ignored title. On a board whose cards have no skills while its search reads the whole ad
   (`listing.keywordsInAd`: LinkedIn), a title without a keyword that passed the rest has its ad read for one
   (`ad-check.ts`): once per offer (a kept one is in `offers`, a miss in `keyword_misses`), one at a time, at most 10 a run, none
   after one that fails or comes back empty, nor past `AD_CHECK_MS` or LinkedIn's batch
   ([below](#linkedins-pace-and-the-follow-up)). Paging stops at a page short of a full
   one; `{since}` in a link is the seconds back to an hour before the scraper's last complete run (every page
   and ad read: `scrapers.last_complete_at`), so LinkedIn's `f_TPR=r{since}` covers the night and a failed
   run, and what an incomplete run left is still in the next one's window. A scraper's failure is part of its
   result, never the run's. After the scrapers, the jobs LinkedIn's alert emails queued (`alerts.ts`): each one a
   scraper hasn't got has its posting read (title, company, place, ad; the ad check's limits) and the same
   filters applied; what became of them is saved once the offers are. A board with a quota
   of calls (`listing.minutesPerCall`: Adzuna and Himalayas one every 20 minutes, Jobicy and Remote OK one an hour, Remotive one every 6 hours, as their terms ask; The Protocol and Pracuj.pl one every 10 minutes, for ScrapingAnt's credits; a scraper of theirs may set its own interval instead, `config.everyMinutes`, and leaves the board's to the others) is scraped by the schedule only as often as its
   scrapers' calls allow ([`lib/listings/quota.ts`](../lib/listings/quota.ts)): `scrapersToRun` leaves them
   out of a cron run in between; "Scrape now" and `/scrape` take them anyway. What its API needs in every link (the keys, from the environment, and
   Adzuna's `content-type`) is added to the request only (`lib/listings/api-params.ts`); an `ats` scraper's
   careers link is requested as its ATS's public API ([`lib/listings/ats.ts`](../lib/listings/ats.ts)), and Eldorado's
   search, its link's query, as a call to its MCP server's `search_jobs` tool
   ([`lib/listings/eldorado-mcp.ts`](../lib/listings/eldorado-mcp.ts), [ADR 0010](decisions/0010-eldorado-through-its-mcp-server.md)).
2. **`pickOwners`** (`owners.ts`, pure): the first scraper that found an offer owns it.
3. **`ingest`** (`persist.ts`): `jw_ingest_offers` inserts the offers the database doesn't have and answers with
   them, each with its job key and whether that job was seen before. An offer whose title key's job was first seen
   30+ days before is a **repost**, a job of its own.
4. **`selectAnnouncable`** (`announce.ts`, pure): which new offers are worth a message. Not on a scraper's first
   run (its `mark` is null), not an old offer bumped up (its sort value is at or below the scraper's mark), not
   another board's offer of a known job, not a muted title. One per job.
5. **`recordOutcomes`** (`outcomes.ts` pure, `persist.ts` writes): each scraper's last status, counts and new
   mark; the run's counts go into `scrape_runs`. The announced offers go into `notify_queue` when sending is on
   and a notification channel is ready (Telegram set up and switched on, or push set up with a subscribed device).
6. **`mergeNew`** (`dedup.ts`), then **`aiFilter`** (`ai-filter.ts`): first the AI's
   [duplicate check](#ai-runs) on the last 3 days' jobs (two rounds of up to 30 pairs, each pair asked once, or again when
   it was called not the same before an ad of its was read):
   a new job that is a known one under a title its key misses is merged into it, and its queued offer taken
   out of `notify_queue`. Then every new job (announced or not) is judged against the active AI profile.
   Both only if the AI filter is on and `OPENAI_API_KEY` is set; the judging also needs a usable profile.
   No new batch after `AI_BUDGET_MS`.
7. **`notify`** (`notify.ts`): what waits in the queue goes, as one batch, to every ready
   [channel](#notification-channels): matches listed with their fit, the rest counted. An offer without a
   verdict waits for the next run, and after 20 minutes is sent anyway, marked "not checked". While muted
   nothing is sent (verdicts are still made). An offer no channel delivered goes back into the queue. Also run
   on its own by "Send the … now" in Settings → Notifications and `/send`.

The cron and `/scrape` already run the whole pipeline after their answer, in `after()`. "Scrape now" waits
for steps 1–5 and gets its counts; steps 6 and 7 go on in `after()` (`background`), still under the lock.

### LinkedIn's pace and the follow-up

LinkedIn answers a burst of requests with HTTP 429 (two searches' pages and their ads, some thirty in a few
seconds, were turned away in most runs; Oct 2026). Its board has a `pace` (`lib/boards/linkedin.ts`), and
[`lib/pace.ts`](../lib/pace.ts) keeps to it for every request to it in a function (a run's pages, its ads, the
alert emails' postings, the AI's ads): one at a time, 2 s apart, at most 15 in any 3 minutes, none for 3 minutes
after a 429. A request past that isn't sent: it fails at once as `Deferred`, which is not an error.

What a LinkedIn scraper's run couldn't read (a page deferred or failed, an ad its keyword check didn't get to)
is saved in `scrapers.follow_up` ([`follow-up.ts`](../lib/listings/pipeline/follow-up.ts)), for a follow-up 5
minutes later: Supabase Cron's knock between the runs finds it due (`checkDue`) and runs those pages and ads
alone (trigger `follow-up`, under the lock, without moving the schedule: `lock(…, false)`), through the same
pipeline; a run due by then does it as that scraper's part. Until then the runs leave the scraper out, so its
backlog isn't asked for again. Once nothing is left, its last complete run is the run that left it (its
`{since}` narrows again); after 6 follow-ups it's given up, and the next run reads its whole window again.
Settings shows the waiting follow-up under the scraper.

### Ads

An offer's full text comes from its board ([`lib/ads/`](../lib/ads)): JustJoin, No Fluff Jobs and Himalayas
through their APIs (Himalayas' job pages turn servers away), Built In and LinkedIn from their pages, the other scraped boards (Remotive, Jobicy and Remote OK too) from the page's schema.org
`JobPosting`, any other site from its `<main>`. A text under 80 characters counts as none. Two uses:

- **The AI** (`scrapeOffer`, capped at 8 000 characters) reads it once per offer and caches it in
  `offer_details`; a network error isn't cached, so a later run tries again. A job is judged on its title if
  no offer has a text.
- **An offer's window** (`scrapeOfferFull`, with the board's details) saves it complete in `offer_details`
  (`complete`, `details`), so the next opening and the AI have it; an AI run reads it cut to its 8 000
  characters, and its own shorter copy never overwrites it. Fetching fails: the AI's copy, if there is one.
- **Applications** (`scrapeOfferFull`, plus salary, contract, location, work mode, dates) save it in the
  application, trying the job's other boards if the clicked one fails. The state machine is
  [below](#application-ad-content). What the board didn't give (salary, location, remote / hybrid / on-site,
  a hybrid job's office and home days, and the tech stack: each skill on JustJoin's 1–5 scale, the languages
  with their level) OpenAI reads from the saved text (`lib/application-details.ts`, `details.textRead`,
  `details.skills`); JustJoin's API gives the skills itself. A saved text not read yet (or read before there
  were skills) is read when the Applied page has rendered, 40 per visit.

"Fill in from the link" (Add application) reads the page the same way and lets OpenAI
(`OPENAI_EXTRACT_MODEL`) fill in the form. A page that can't be read (a login wall, one drawn by scripts):
"Fill in from the ad text" gives OpenAI the text pasted into the form instead.

### AI runs

A run checks a date range against one profile version ([`lib/ai/runs.ts`](../lib/ai/runs.ts)):

1. **Duplicates** (phase `dedup`; every scrape run does it too, on the last 3 days, [step 6](#the-scrape-pipeline)): `ai_dup_candidates` proposes pairs of jobs the title key misses (same company
   or one a prefix of the other, similar titles by `pg_trgm`, under 180 days apart, two title keys, an archived job only
   30+ days from the other). The AI (low effort) decides each pair once (`ai_dup_pairs`), but a "not the same" decided
   without a job's ad (a scrape run asks before the new jobs' ads are read) is asked again once that ad is read; same pairs under 30 days apart
   are merged (`jw_merge_jobs`: `job_links`, and the verdicts, application, note, seen and archived marks move to the
   kept job, the earliest). A same pair further apart is a reworded **repost** and its earlier job: not merged, only linked.
2. **Assessment** (phase `assess`): each job this profile version hasn't judged, 4 per OpenAI call, 3 calls at
   once, with its ad text. Verdicts are stored per profile version and job, so a second run sends only
   what's new, and editing a profile's text or file (a new version) has its jobs checked again – unless it's
   saved keeping its verdicts (same version: only the jobs it hasn't judged get the new criteria).

The work runs in slices of `SLICE_MS` under the run's lock, each in `after()`
([ADR 0003](decisions/0003-ai-runs-in-after-slices.md)). A slice is started by Settings → AI filter (on every
render, every 4 s while a run is open, and right after "Check") or by Supabase Cron's next call (`continueWaitingRuns`, after the
scrape). The scrape's own AI filter (pipeline step 6) uses the same `assessJobs` without a run.

The offers list shows the active profile version's verdict on every job it judged (the fit badge), and
`?fit=match` / `?fit=rejected` narrows it to those (with the count of what's checked in the date range). Each
day's heading counts its good and fair fits (green from 70%, yellow from 40%, the badge's tiers in
`lib/shared/fit.ts`) beside its offers, on every page, as it counts those; each count links to that day's
`?fit=good` / `?fit=fair`, the matches in that tier (chips of their own beside Matches). `/ai`,
the AI filter tab that was, redirects there. The Applied list has it too (`listApplications` joins it), with the
verdict's line under the title; "Check fit" in an application's window refreshes the list. Its Edit form's "Check
the fit again" judges the job anew once it's saved (and its ad text is in), replacing the verdict.

Every verdict also says whether the job is a software house's, an outsourcing / staffing firm's or an agency's
that would hire you out to a client (`body_leasing`; null: judged before it was asked), shown as a "Rent-a-dev"
badge by the fit badge. It doesn't change the match or the score. An application keeps its own call on it
(`applications.body_leasing`: the latest fit check's, or one made by hand with the Rent-a-dev chip after the
outcomes in its window), which wins over the verdict's.

### Notification channels

[`lib/channels/`](../lib/channels): a `Channel` has a `name`, `ready()` (set up, and someone to send to) and
`send(batch)`, which answers with what it couldn't deliver. `notify` claims the batch from the queue (mute,
the AI check and the 20-minute rule decide what's in it) and `deliver()` hands the same batch to
every ready channel at once; one failing or throwing doesn't stop the others. An offer goes back into the queue
only if no channel got it to you, so a working channel doesn't get it twice
([ADR 0009](decisions/0009-notification-channels-and-push.md)). When no channel delivered, the errors go into the
run log (`AI / Notify`); when one failed and another delivered, it's a warning there (`Notify`: "Sent N; …").

- **Telegram** (`channels/telegram.ts`): the messages below; ready with `TELEGRAM_BOT_TOKEN` and
  `TELEGRAM_CHAT_ID`, while "Send to Telegram" (`telegramEnabled` in the settings) is on.
- **Push** (`channels/push.ts`, [`lib/push.ts`](../lib/push.ts)): one notification per batch ("5 new
  offers", the first ones named) to every device in `push_subscriptions`, through `web-push` (encrypted per
  device, signed with the VAPID keys; only to a known push service's https endpoint, through the SSRF guard's address check in production, 10 s
  each; urgency high, which Android doesn't hold while the phone dozes). Ready with the three `VAPID_*` variables
  and at least one subscribed device. A device the push service answers 404 / 410 for is removed. Tapping the
  notification opens `/`, the whole offers list with the new ones marked (`public/sw.js`).

The PWA side: `app/manifest.ts` (installable, standalone), the icons in `public/icons/` (`scripts/icons.ts`),
and `public/sw.js`, registered on every page by `features/shell/service-worker.tsx`: it shows a push and opens
the app where it points, and caches nothing. The same component takes down the notifications still showing
(`clearNotifications`) when the app is opened or comes back to the front (`visibilitychange`), so a tapped one
doesn't leave the earlier ones behind; one that arrives while the app is on the screen stays until the next
time. Settings → Notifications subscribes this browser
(`features/notifications/`) and saves it with `pushSubscribeAction`, its subscription checked with
`lib/shared/schemas/push.ts`.

### New in the latest run

The lists mark **new** the jobs whose earliest offer (`offers_unique.first_seen`) was first seen during the
latest finished scrape run that brought at least one such job (`runsRepo.latestWithNewJobs()`: its
`started_at`…`finished_at`, the window Activity's `addedPerBoard` counts a run's offers in), compared in SQL to
the microsecond. A run that only added another board's offer of a known job brought no new job, so it isn't the
one. The count line says how many ("3 new in the
last run"), and `?new=1` lists only those, with any other filter.

### Telegram

[`lib/telegram.ts`](../lib/telegram.ts) sends through the Bot API (one message per batch, one block per board in
it; what doesn't fit in Telegram's 4096 characters is counted, with a link to the new offers; if it fails to
send, the batch counts as undelivered by Telegram, as [above](#notification-channels)). Commands arrive at
`/api/telegram` once the webhook is connected in Settings: Telegram sends back a secret derived from the bot
token, and only `TELEGRAM_CHAT_ID` may give commands. Set-up: [OPERATIONS.md → Telegram](OPERATIONS.md#telegram).

### Cron

Supabase Cron's job (`jobwatch-scrape`) is created by `jw_cron_connect` with the app's URL and secret, and
rescheduled by `jw_cron_reschedule` whenever the hours, time zone or pause change
([`lib/listings/cron.ts`](../lib/listings/cron.ts): every 5 minutes whatever the interval, the hours turned
into UTC for every offset the zone has in a year, so an hour wider where clocks change). The app decides
whether a run is due, or a [follow-up](#linkedins-pace-and-the-follow-up). A second job
(`jobwatch-cron-cleanup`) runs daily and keeps a week of `cron.job_run_details`.

### Time zone

The app has one time zone (Settings; `lib/time-zone.ts`): the scraping hours, "today" and the date filters,
every date and time shown, and Telegram's. Only a pick in Settings changes it (and reschedules Supabase Cron);
the browser's zone is only offered. Without a pick, the stored settings' `browserTimeZone` if they have one
(the app never writes it); without either, Europe/Warsaw (`effectiveTimeZone`).

## Tables

Declared in [`lib/db/schema.ts`](../lib/db/schema.ts); what Drizzle can't declare (extensions, the view, the
functions, grants, `pg_cron`, seed rows) is in the custom migrations in [`drizzle/`](../drizzle). Queries
live in [`lib/db/repos/`](../lib/db/repos), one file per table; the rules on top of them stay in `lib/`.

| Table                | Holds                                                                        | Written by                                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `offers`             | every board's posting, keyed by `src` + `id`; title and job keys generated   | `lib/listings/pipeline/persist.ts` (`ingest` → `jw_ingest_offers`)                                                                                           |
| `job_links`          | job keys merged into another job                                             | `lib/ai/merge-duplicates.ts` (`jw_merge_jobs`)                                                                                                               |
| `ai_dup_pairs`       | every pair the AI was asked about, and its answer; the ones you merged       | `lib/ai/merge-duplicates.ts` (`mergeByHand` too)                                                                                                             |
| `applications`       | yours, per job: snapshot, ad text, status, history, note                     | `lib/applications.ts` (mark, add, edit, status, note, ghosting, ad text); `jw_merge_jobs` moves them                                                         |
| `ai_profiles`        | criteria, CV text, version                                                   | `lib/ai/profiles.ts`                                                                                                                                         |
| `ai_verdicts`        | one per profile version and job                                              | `lib/ai/runs.ts` (`assessBatch`); `lib/ai/profiles.ts` drops older versions' on edit (unless kept); `jw_merge_jobs` moves them                               |
| `ai_runs`            | manual AI runs: range, phase, progress, lock                                 | `lib/ai/runs.ts` (`startRun`, and each slice writes its state's `save`, `lib/ai/run-state.ts`)                                                               |
| `offer_details`      | an offer's ad text for the AI (`ok` / `empty`)                               | `lib/ai/runs.ts` (`descriptions`)                                                                                                                            |
| `scrapers`           | saved searches, their config, mark, last result and last complete run        | `features/scraping/actions.ts` (Settings), `lib/listings/pipeline/persist.ts` (`recordOutcomes`), `lib/db/seed.ts`                                           |
| `scrape_settings`    | one row: schedule, filters, switches, time zone (jsonb)                      | `features/scraping/actions.ts`, `features/notifications/actions.ts`; created by `0003_seed`                                                                  |
| `scrape_state`       | one row: run lock, last call, last run, muted, last alert email              | `lib/listings/run.ts` and `/api/cron/scrape` (lock), `lib/listings/schedule.ts` (last call), `/api/telegram` and `features/notifications/actions.ts` (muted) |
| `login_attempts`     | wrong passwords in a row, and the last attempt let through (one row)         | `features/login/actions.ts` (`lib/db/repos/login-attempts.ts`)                                                                                               |
| `alert_jobs`         | jobs LinkedIn's alert emails named, waiting or what became of them (a month) | `app/api/alerts/linkedin/route.ts` (add), `lib/listings/pipeline/alerts.ts` (settle)                                                                         |
| `keyword_misses`     | offers whose ad named none of the keywords, per keyword set (two weeks)      | `lib/listings/pipeline/ad-check.ts` (`checkAds`)                                                                                                             |
| `scrape_seeds`       | which seeds were added (`board:<id>` markers), so deleted ones stay deleted  | `lib/db/seed.ts`, `0003_seed`, `0004_board_seeds`                                                                                                            |
| `scrape_runs`        | the run log (two weeks)                                                      | `lib/listings/run.ts`                                                                                                                                        |
| `notify_queue`       | new jobs waiting to be sent (every channel)                                  | `lib/listings/run.ts` (enqueue), `lib/listings/pipeline/notify.ts` (claims = deletes; puts back what no channel sent), `dropMerged` after a merge            |
| `push_subscriptions` | the browsers that get push notifications: endpoint, keys, device             | `features/notifications/actions.ts` (enable, disable), `lib/push.ts` (removes one the push service says is gone)                                             |
| `seen_jobs`          | the jobs you opened from a list (title or board link), per job id            | `features/offers/actions.ts` (`markSeenAction`, on a click in the row, `features/offers/seen.tsx`); `jw_merge_jobs` moves them                               |
| `archived_jobs`      | the jobs you archived from a list, per job id                                | `features/offers/actions.ts` (`archiveAction`, `restoreAction`, from the row's button, `features/offers/archive.tsx`); `jw_merge_jobs` moves them            |
| `offers_unique`      | view: each job once, its earliest offer, every board's link                  | read-only; defined in `0014_offers_unique_own_board_first` (a board's own offer over an aggregator's)                                                        |
| `cron.job`           | Supabase Cron's job                                                          | `jw_cron_*` through `lib/db/repos/cron.ts`, from `features/scraping/actions.ts` and `syncCron` (`lib/listings/schedule.ts`)                                  |

RLS is on for every table, with no policies: Supabase's public API can't read anything.

## Lifecycles

### Scrape run

There is no state machine in code: the lifecycle is the lock in `scrape_state` and the row in `scrape_runs`.

```mermaid
stateDiagram-v2
  [*] --> Called: cron knock, Scrape now or /scrape
  Called --> Skipped: cron only, not due (paused, outside the hours, too soon) and no follow-up due
  Called --> Busy: the lock is held
  Called --> Locked: lock taken (locked_until = now + SCRAPE_LOCK_MS)
  Locked --> Fetching: scrape_runs row started
  Fetching --> Recorded: ingest, select, recordOutcomes, run finished with its counts
  Fetching --> Failed: database or unexpected error (in the run log as Run)
  Recorded --> Tail: AI filter, then notify (now, or in after())
  Tail --> Unlocked: run row updated (notified, matched, errors)
  Failed --> Unlocked
  Locked --> Expired: the function died, the lock runs out by itself
  Skipped --> [*]
  Busy --> [*]
  Unlocked --> [*]
  Expired --> [*]
```

A cron call goes on to continue the waiting AI runs in every case (skipped, busy or done). A run whose
function died keeps `finished_at` null: the Health card says it didn't finish.

### AI run

[`lib/ai/run-state.ts`](../lib/ai/run-state.ts): one slice as `transition(state, event)`. The worker takes the
run's lock, does the step its state names, turns what happened into an event and saves the next state's
`save`. Stored, the run is `running` (with its `phase`) until it is `done`, `failed` or `cancelled`; between
slices it is paused (`lock_until` free or expired, `isPaused` in `lib/ai/run-view.ts`).

```mermaid
stateDiagram-v2
  [*] --> checkProfile: a slice takes the lock
  checkProfile --> cancelled: profileLoaded, the profile changed
  checkProfile --> dedup: profileLoaded, phase dedup
  checkProfile --> assess: profileLoaded, phase assess
  dedup --> dedup: dedupRound (pairs decided, or a failed round)
  dedup --> recount: dedupRound, no pairs left
  dedup --> failed: 3rd failed round in the slice
  recount --> assess: recounted (phase = assess, total updated)
  assess --> assess: assessRound
  assess --> failed: 3rd round in a row without answers
  assess --> done: nothingLeft
  dedup --> paused: outOfTime or crashed
  recount --> paused: crashed
  assess --> paused: outOfTime or crashed
  paused --> checkProfile: next slice (Settings → AI filter or Supabase Cron)
  done --> [*]
  failed --> [*]
  cancelled --> [*]
```

`startRun` creates the run in `dedup` (or `done` at once when nothing in the range is unjudged), and returns
the open one if this profile version already has one. A job the model skips twice in a slice is left out
and counted in the finished run's note.

### Application ad content

[`lib/ad-content-state.ts`](../lib/ad-content-state.ts): an application's `content`, `content_status`,
`content_error` and `scraped_at`. The services in `lib/applications.ts` turn what happened into an event and
save the next state when it changed; `fetchDue` says when the text is then fetched in `after()`
(`saveContent`).

```mermaid
stateDiagram-v2
  [*] --> ok: added, 80+ characters typed
  [*] --> pending: added, less and a link, or marked applied
  [*] --> empty: added, less and no link
  pending --> ok: fetchSucceeded
  pending --> empty: fetchFoundNoText
  pending --> failed: fetchFailed
```

- **edited**, from any state: 80+ characters → `ok`; a shorter or cleared text → `pending` with a link (the
  ad is fetched), else `empty`; the same text as before → unchanged.
- **"Fetch again"** fetches from any state: `fetchSucceeded` → `ok`, `fetchFoundNoText` → `empty`,
  `fetchFailed` → `failed`. It tries the offer that was marked first, then the job's other boards.

Outside `ok` the text is always what you typed, so a fetch that fails or finds no ad keeps it.

## Module map

| Where                                      | What                                                                                                                                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`app/`](../app)                           | Routes only: pages (`/` offers, `/ai` its old redirect, `/applied`, `/activity`, `/settings`, `/login`), layout, `manifest.ts`, `error.tsx`, `globals.css` (tokens), and `api/` (`application`, `changes`, `cron/scrape`, `health`, `scrape`, `telegram`).                |
| [`public/`](../public)                     | `sw.js` (the service worker: push notifications, no cache) and `icons/` (made by `scripts/icons.ts`); served without the login.                                                                                                                                           |
| [`features/`](../features)                 | One folder per area, with its components and its `actions.ts`: `offers`, `ai`, `applications`, `scraping`, `notifications`, `telegram`, `health`, `activity`, `login`, `shell` (header, tabs, auto-refresh, service worker).                                              |
| [`components/`](../components)             | Pieces more than one feature uses (forms, confirm, date input, time zone, hooks); `components/ui/` holds the shadcn/ui components.                                                                                                                                        |
| [`server/`](../server)                     | The request's gate: the login cookie (`auth.ts`), `requireLogin()` (`session.ts`), the action wrapper (`action.ts`).                                                                                                                                                      |
| [`proxy.ts`](../proxy.ts)                  | Every request but the login page, `/api/cron/`, `/api/telegram`, the manifest, the icons and `sw.js` needs the cookie; production without `APP_PASSWORD` answers 503.                                                                                                     |
| [`lib/boards/`](../lib/boards)             | The board registry: one file per board (hosts, link ids, listing defaults, seeds); `index.ts` lists them.                                                                                                                                                                 |
| [`lib/listings/`](../lib/listings)         | Scraping: `run.ts` and `pipeline/` (the steps), `parsers/` (one per board, plus generic JSON / HTML / RSS / ATS), `ats.ts` (the ATSs), `registry.ts`, `kinds.ts`, `match.ts` (filters), `settings.ts`, `schedule.ts` (cron secret, `checkDue`), `cron.ts` (the schedule). |
| [`lib/ads/`](../lib/ads)                   | An offer's full ad text and details, one reader per board that needs one.                                                                                                                                                                                                 |
| [`lib/ai/`](../lib/ai)                     | OpenAI calls (`openai.ts`), profiles, runs and their state machine, the run card's view, merging duplicates.                                                                                                                                                              |
| [`lib/db/`](../lib/db)                     | `schema.ts`, `client.ts` (the connection), `connection.ts`, `health.ts` (pending migrations), `seed.ts` (board seeds), `repos/` (one per table).                                                                                                                          |
| [`lib/health/`](../lib/health)             | The Health card's checks (pure) and the reads they need.                                                                                                                                                                                                                  |
| [`lib/shared/`](../lib/shared)             | What client components may import: `Result`, errors, formatting, URL filters, `cn()`, the Zod schemas (`schemas/`).                                                                                                                                                       |
| [`lib/channels/`](../lib/channels)         | The notification channels (Telegram, push) and `deliver()`, which hands each the batch.                                                                                                                                                                                   |
| `lib/*.ts`                                 | Services and helpers: `applications.ts`, `ad-content-state.ts`, `stages.ts`, `jobs.ts`, `dates.ts`, `time-zone.ts`, `telegram.ts`, `push.ts`, `changes.ts`, `budgets.ts`, `env.ts`, `log.ts`, `outbound.ts`, `scraping-ant.ts`, `dom.ts`, `hmac.ts`.                      |
| [`drizzle/`](../drizzle)                   | The migrations (written by `npm run db:generate`, custom ones by hand) and drizzle-kit's snapshots.                                                                                                                                                                       |
| [`scripts/`](../scripts)                   | `db-migrate.ts` (`npm run db:migrate`), `db-preflight.sql`, `db-verify-migrations.sh`, `test-db.sh`, `db-reset-local.sh`, `lib-local-db.sh` (the localhost guard), `icons.ts` (the app's icons).                                                                          |
| [`test/`](../test)                         | Vitest: unit tests mirroring the source tree, `test/db/` against a real database, `test/fixtures/` (recorded board pages).                                                                                                                                                |
| [`supabase/scripts/`](../supabase/scripts) | `remove-duplicates.sql`, a one-off cleanup of duplicate offers, run once by hand; kept for reference, not to be run.                                                                                                                                                      |

## Glossary

The words Jobwatch uses for its things, and what each one means in the code. One word per idea: a code
identifier uses the word below, never a synonym. Where the database or a stored format spells it differently,
the entry says so (_stored as_): those names stay (production data and applied migrations), and
`lib/db/schema.ts` maps them to the word used in TypeScript.

### The domain

- **board**: A job site: JustJoin, No Fluff Jobs, LinkedIn… Built-in boards are in `lib/boards/`; a generic
  scraper's site is a board too, under the id you give it. In code, `board` is a board's id (a string) or its
  registry entry (`Board`).
- **`src`**: The field that stores a board's id on a record, and the URL's board filter. A name for that field
  (or a value read straight from it), not for a board in general.
  _Stored as:_ `offers.src`, `applications.src`, `scrapers.src`, the `?src=` URL filter, `src` in
  `offers_unique.copies`.
- **scraper**: One saved search on a board: its link, its filters and how its last run went.
  _Stored as:_ `scrapers`.
- **kind**: Which parser reads a scraper's pages: a board's own (`justjoin`, `linkedin`…) or a generic one
  (`json`, `html`, `rss`, and `ats`: one company's careers page on an ATS, its offers under the ATS's name,
  `greenhouse`, `lever`…). _Stored as:_ `scrapers.kind`.
- **follow-up**: A run of only what a LinkedIn scraper's run couldn't read (its pages and ads), 5 minutes
  later ([LinkedIn's pace](#linkedins-pace-and-the-follow-up)). _Stored as:_ `scrapers.follow_up`, the
  `follow-up` trigger in `scrape_runs`.
- **mark**: A scraper's newest sort value seen; an offer at or below it is saved but not announced. Null until
  the scraper's first run, which only saves. _Stored as:_ `scrapers.mark`.
- **offer**: One posting on one board: a row in `offers`, identified by `src` + `id`. `OfferLink` is an
  offer's board, id and link. _Stored as:_ `offers`; a job's offers are `offers_unique.copies`.
- **job**: The same position across boards: every offer with the same job key, plus the ones the AI merged
  into it. The offer lists show jobs (`ListedJob`), each once, with its earliest offer and every board's link.
  Since 08.10.2026 a board's own offer stands for it over an aggregator's (`aggregator` in `lib/boards/`: Eldorado,
  Adzuna), and comes first among its offers; it is still dated by its earliest. _Stored as:_ `offers_unique` (one row per job).
- **title key** (`titleKey`): An offer's company (without legal suffix) + title (without gender tags, nor a
  work mode at its end: "(Remote)", "- 100% zdalnie"), normalised: the database computes it. Offers with the same title key are one job,
  until a repost. _Stored as:_ `offers.dup_key` (generated by `jw_dup_key`).
- **repost**: An offer whose title key's latest job was first seen 30+ days before (counting the offers the AI merged
  into it): a job of its own, announced and judged like any new one, with none of the old job's marks. Since 27.10.2026.
  A reworded one is a job the AI called the same as one first seen 30+ days before it. Either way, both tabs' rows show a
  repost badge that opens the earlier job's window (`lib/db/repos/reposts.ts`, `features/offers/repost-badge.tsx`).
  _Stored as:_ `offers.repost` (the day it began; null for the title key's first job); a reworded one's link: its
  `ai_dup_pairs` row (`same`, not merged).
- **job key** (`jobKey`): An offer's job before AI merges: its title key, plus `~` and the day for a repost.
  _Stored as:_ `offers.job_key` (generated), `job_links.dup_key`.
- **job id** (`jobId`): Which job something belongs to. A job's id is one of its job keys: its own, or, after
  an AI merge, the kept job's. An application, a verdict and a queued notification point at a job by its id.
  _Stored as:_ `offers_unique.dup_key`, `job_links.job_key`, `applications.dup_key`, `ai_verdicts.dup_key`,
  `notify_queue.dup_key`, `seen_jobs.dup_key`, `archived_jobs.dup_key`, `ai_dup_pairs.key_a`/`key_b`.
- **first seen**: When a scraper first saw an offer; "newest" everywhere means this
  ([ADR 0002](decisions/0002-newest-by-first-seen.md)). _Stored as:_ `offers.first_seen`.
- **new**: A job first seen in the latest finished scrape run that brought new jobs: marked in the lists, listed by
  `?new=1` (`isNew`, `latestWithNewJobs`). Not a stored flag.
- **seen**: A job whose offer you opened from a list (its title or a board's link): a check mark after its title,
  on every device. An AI merge moves it to the kept job. _Stored as:_ `seen_jobs`.
- **archived**: A job you took out of the lists with its archive button (a repost you already decided on, say):
  left out of the offers and their counts, listed by `?archived=1` (the count line's "3 archived"),
  where the same button restores it. The job's later offers (same job key: under 30 days on) stay archived with it; the AI doesn't pair
  it with look-alikes under 30 days on, so a reworded repost is a job of its own (one 30+ days on is linked to it). An AI merge moves it to the kept job.
  _Stored as:_ `archived_jobs`.
- **channel**: Where new offers are sent: Telegram or push (`lib/channels/`, `Channel`). A **device** is one
  browser subscribed to push. _Stored as:_ `push_subscriptions`.
- **merge**: The AI deciding two jobs are one (`lib/ai/merge-duplicates.ts`), or you, with a row's "Same job as…"
  in the offers (`features/offers/merge.tsx`, recorded in `ai_dup_pairs` as `by hand`): the later one's title keys then
  point at the kept job's id (`job_links`), and its verdicts, application, note, seen and archived marks follow. Not to be confused with
  `supabase/scripts/remove-duplicates.sql`, a one-off cleanup of duplicate rows.
  _Stored as:_ `job_links`, `ai_dup_pairs`, `jw_merge_jobs`.
- **application**: Yours, per job: you applied to it. Keeps a snapshot of the ad (title, company, link, the
  full text), its status, its history and your note. _Stored as:_ `applications`, keyed by the job id.
- **stage**: How far an application got: submitted, initial contact, screening, online test, technical, HR, offer
  (`STAGES`). _Stored as:_ `applications.stage`.
- **outcome**: How the current stage went: in progress, passed, rejected, ghosted, withdrawn (`OUTCOMES`).
  The offer stage names them received / accepted / taken back / declined, and has no ghosted.
  _Stored as:_ `applications.stage_state`; `state` in each history entry (jsonb).
- **status**: An application's stage + outcome together (the history is the list of its statuses). Elsewhere,
  a record's stored lifecycle value: an AI run's `status`, an ad text's `contentStatus`, a scraper's
  `lastStatus`.
- **ghosted**: No news for 30 days since the last change: the application's outcome becomes ghosted by itself
  (`GHOST_AFTER_DAYS`), marked "(auto)" in its history. A year (`POOL_GHOST_AFTER_DAYS`) in the talent pool.
- **withdrawn**: Your own no: you pulled out, or declined an offer. Never set by the app, never ghosted, not
  counted as rejected (rejected is theirs: a no at any stage, or an offer taken back).
- **talent pool**: "We'll keep your CV": a mark on an application, not a status, set with its chip after the
  outcomes in its window, like Rent-a-dev; a badge by the status in the list (`TALENT_POOL`).
  _Stored as:_ `applications.talent_pool`.
- **profile**: What the AI judges jobs against: a prompt and, optionally, your CV as text. The most recently
  used one is active. _Stored as:_ `ai_profiles`.
- **version**: A profile's version number, bumped when its prompt or file changes (unless saved keeping its
  verdicts). Verdicts belong to one profile version. _Stored as:_ `ai_profiles.version`, `ai_verdicts.version`,
  `ai_runs.version`.
- **verdict**: The AI's judgement of one job for one profile version: match or not, a score, a summary and the
  checks behind it. _Stored as:_ `ai_verdicts`.
- **run**: Say which. A _scrape run_ is one pass over the enabled scrapers (`scrape_runs`,
  `lib/listings/run.ts`, `ScrapeRun`). An _AI run_ is a manual "check this date range" (`ai_runs`,
  `lib/ai/runs.ts`, `AiRun`): a duplicate check (merges; the `dedup` phase), then the verdicts (`assess`), in
  slices. The UI calls the two steps _Duplicates_ → _Assessment_ (`lib/ai/run-view.ts`). Inside a module that
  only has one, `run` is enough. _Stored as:_ `scrape_runs`, `ai_runs`.
- **slice**: One stretch of an AI run's work, in one function's `after()`, under the run's lock.
- **trigger**: What started a scrape run: `cron`, `manual` ("Scrape now") or `telegram` (older runs: `bookmarklet`).
  _Stored as:_ `scrape_runs.trigger`.
- **ad**: An offer's full text and details as its board's page shows it (`lib/ads/`). Fetched once per offer
  for the AI (`offer_details`), and for an application into the application itself.
  _Stored as:_ `offer_details`, `applications.content`.

### Words with one meaning in code

- **key**: only in its plain JavaScript sense (a `Map` key, a React `key`, an object key, the `localStorage`
  key of a note draft). It never names a job or an offer: that is `titleKey` or `jobId`. `offerKey()` is the
  `Map` key of an offer (`src` + `id`); `companyKey` is the title key's company part.
- **state**: a state machine's state (`lib/ad-content-state.ts`, `lib/ai/run-state.ts`), the scraping machine
  state (`scrape_state`: lock, last call, muted) or React state. Not an outcome, except as the stored name in an
  application's history (`HistoryEntry.state`, kept because it's in the database's jsonb).
- **status**: see above. A stored, user-facing lifecycle value; `state` is the machinery.
- **copy**: not a domain word. One board's posting of a job is an _offer_; "copy" only means a copy (of a URL,
  an object). The view's `copies` column is mapped to `offers` in TypeScript.
- **source**: not a domain word. What the filter chips show are boards (`BoardOption`, `boardOptions()`); the
  view's `sources` column (every board of a job) is mapped to `boards`. The UI says "board" (a scraper's
  "Board id" is its `src`).
- **z**: only Zod's `z`. A time zone's helpers are a `zone` (made by `zoneOf(tz)`); `tz` is a zone's name.

### Kept on the wire

Values that live outside the code keep their names, so nothing breaks across a deploy:

- the database's columns and SQL functions (`dup_key`, `job_key`, `stage_state`, `key_a`/`key_b`, `copies`,
  `sources`, `jw_dup_key`…), mapped in `lib/db/schema.ts`;
- an application's history entries (`{ stage, state, at, auto }`, jsonb);
- note drafts in the browser: `localStorage` key `jobwatch:note:<job id>`, value `{ text, base }`;
- the URL's filters (`?q=`, `?src=`, `?days=`…; the Applied tab's `?q=` and `?status=`, its ids in
  `features/applications/status-filter.ts`);
- `/api/application` takes `?jobId=` (or `?key=`, the same); `/api/offer` takes `?jobId=`;
- what the prompts send OpenAI and read back (a job's `board`, `first_seen`; a pair's `p`; an offer's `n`).
