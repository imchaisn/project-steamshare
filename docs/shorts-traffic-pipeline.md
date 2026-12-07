# Shorts traffic pipeline: design (YouTube Shorts now, TikTok later)

**Status:** DESIGN ONLY, written 2026-12-08 on the overnight branch. No code exists, nothing has
been posted, no account or channel has been created, and no API credentials exist. Every action
below that touches a platform is for after Chaison approves it.
**Owner rule this design serves:** zero manual steps after a one-time setup. No hand-posting, no
hand-recording, no replying to comments.
**Built on:** `research/2026-12-08-off-shopee-traffic.md` (rated YouTube Shorts "good", TikTok
"good, partly automatable"), `scripts/gen-banners.mjs`, `scripts/gen-clips.mjs`,
`scripts/fetch-trailers.mjs`, `scripts/games-data.mjs`, `lib/catalogue.ts`,
`scripts/shopee-metrics.mjs`, `.claude/skills/ss-market/SKILL.md` (claim rules).

Tags: `FACT-V` = fetched or read by me this session (2026-12-08), `FACT-S` = sourced in a repo
research file, `FACT-C` = Chaison's decision on record, `ASSUMPTION` = modelled,
`UNSOURCED` = not established, must be checked before it is relied on.

---

## 0. Decisions in one screen

| # | Call | Why |
|---|---|---|
| 1 | **No trailer footage, no trailer audio, no game screenshots in a Short by default.** Shorts are our own motion graphics: game name as text, price, the honest terms, the Shopee search call to action. | Trailers are the publisher's copyright and are Content ID'd; advertising a shop is not a fair-use or fair-dealing purpose; 3 copyright strikes in 90 days ends the channel and blocks the person from making new ones (section 2). |
| 2 | **CTA is spoken + on-screen: "Cari `<SHOP>` `<game>` di Shopee" / "Search `<SHOP>` `<game>` on Shopee".** No gameshare.space anywhere, no link in the Short. | Shorts description links are not clickable (`FACT-S` S22 in the research); gameshare.space in promo copy breaks the claim rules. The channel profile link points at the Shopee shop page only. |
| 3 | **Upload as `private` with `status.publishAt`; YouTube publishes on time.** GitHub Actions only has to fire some time in a 3-day window. | Actions cron on this repo has fired 5 to 26 h apart (`FACT-V`, comments in `.github/workflows/chat-sweep.yml` and `shopee-bump.yml`). `publishAt` moves the timing duty to YouTube (section 5). |
| 4 | **One Short per day, at most.** Each one differently structured. | Quota allows 100 uploads/day (`FACT-V`), but YouTube's spam policy names "automated tools or AI to churn out high volumes of similar content" (`FACT-V`). Volume is capped by policy, not quota. |
| 5 | **Promote only titles that pass a gate**: live and buyable in `lib/catalogue.ts`, not on any hold list, no Denuvo activation cap, enough accounts holding the title. | A viral video sends many buyers to one pool in a day. Capped titles (Resident Evil Requiem, 5 PCs a day) and risky ones (Black Myth: Wukong, Hogwarts Legacy) turn traffic into lockouts. |
| 6 | **Measure with listing views, not orders.** Daily `get_item_extra_info` view snapshots on promoted vs control listings, plus YouTube's own view counts by country. | Shopee has no organic-traffic or traffic-source API (`FACT-S`, `research/2026-09-13-shopee-metrics-playbook.md` via the ss-market skill). Orders at this volume are too few to read. |
| 7 | **TikTok waits** until (a) the YouTube experiment clears its bar and (b) TikTok's Content Posting API audit passes. | Unaudited TikTok API posts stay private (`FACT-S` S20). Posting by hand breaks the zero-manual rule. |
| 8 | **Comments off, brand identity only**, never the owner's personal Google account. | Every "scam?" comment is a manual-work trap (research section 3.6). A terminated channel also blocks its owner from new channels (`FACT-V`, section 2). |

Small calls I decided rather than left open (owner can overrule; each is A/B-able later): publish
time 20:00 MYT; no voiceover in v1 (text-on-screen only), TTS as a later A/B; the word
"akaun kongsi" / "shared account" stays in every title; price on screen only, never in title or
description, with a date stamp.

---

## 1. What already exists and what each script contributes

| Existing | What it does today | What the Shorts pipeline takes from it | What it must NOT take |
|---|---|---|---|
| `scripts/games-data.mjs` | One list of slugs, Steam app ids, genres, titles for every asset script | The slug and display title per game, so the Shorts list cannot drift from banners and clips | The `features[].head/body` lines are written for Shopee banners; reuse only after a claim-rule lint (section 3.3) |
| `scripts/gen-banners.mjs` | HTML to PNG via headless Chrome; brand tokens (`#7c5cff`, `#ff4fa3`, `#241638`), Archivo font, the GameShare loop mark | The whole rendering method: each Short scene is an HTML page screenshotted at 1080x1920, same tokens, same mark | The Windows-only `CHROME` path is hard-coded; a CI renderer needs it from an env var. Do not reuse the `STEAM` bar wording as a logo, and never the Steam logo |
| `scripts/gen-clips.mjs` | ffmpeg cut of a 12 s, 720p, H.264/AAC, `+faststart` clip from a trailer | The encoder flags (libx264, yuv420p, AAC 128k stereo, faststart, 30 fps), retargeted to 1080x1920 9:16 and scene images instead of a trailer | The trailer input. Its own header says the footage "must not be committed"; the same reasoning keeps it off YouTube |
| `scripts/fetch-trailers.mjs` | Downloads each game's Steam highlight trailer over HLS, renders a frame strip | Nothing in the default design. Kept only as the Tier C input if the owner ever opts in (section 2), which I do not recommend | Any automatic use. YouTube fingerprints trailers; Shopee's product-video slot is a different exposure and out of scope here |
| `lib/catalogue.ts` | `shopeeItemId` present = a NORMAL listing confirmed live and buyable | The eligibility source: no `shopeeItemId`, no Short. Cyberpunk 2077 and God of War Ragnarök are live on Shopee but deliberately held back here "until the gamersfantasy bundle fix is deployed" (`FACT-V`, comment in the file), so they are gated | `shopee_listings` as an eligibility source (the file explains why: rows exist before a listing is live) |
| `lib/shopee-auth.ts` + `lib/shopee-token-refresh.ts` | Single-use refresh token, protected by a claim/lease (finding 2026-12-08) | Live price and item status at render time, read through `getValidAccessToken()` so the lease is honoured | A second refresh path. `scripts/shopee-metrics.mjs` carries its own copied refresh; a CI job doing that alongside the app could race the single-use token |
| `scripts/shopee-metrics.mjs` | Read-only per-listing views, sales, ads, shop health | The measurement reads (section 7) and the account-health halt check (section 6) | Its token refresh (above) |

Proposed new files (names only, nothing written): `scripts/shorts/plan.json` (the scripts in
section 11 as data), `scripts/shorts/render.mjs`, `scripts/shorts/lint.mjs`,
`scripts/shorts/upload.mjs`, `scripts/shorts/halt.mjs`, `.github/workflows/shorts.yml`.

---

## 2. Content rules: what is safe and what is not

### 2.1 Footage and images, in risk tiers

| Tier | Material | Verdict | Reason |
|---|---|---|---|
| **A** | Our own motion graphics: brand gradient, game **name as plain text**, price card, three-step "how it works" card, a generic search-bar graphic with typed text, the GameShare mark. Silent, or a synthetic voice reading our own script. | **Safe. Default.** | Nothing copyrighted by a publisher. Naming a game to say what we sell is the same nominative use the Shopee titles already make. No Content ID reference exists for it. |
| **B** | Steam store screenshots or header/key art (already fetched by `scripts/fetch-art.mjs`, already printed on the Shopee banners) as a blurred background. | **Grey. Off by default; owner decides.** | Still the publisher's copyright, and press-kit style permissions cover coverage, not advertising for a reseller. Content ID matches video and audio, so stills are less likely to auto-claim (`ASSUMPTION`), but a publisher's manual takedown is a copyright strike. |
| **C** | Trailer clips from `fetch-trailers.mjs` / `gen-clips.mjs`, with or without their audio. | **Not safe. Do not use.** | Trailers are exactly what publishers register in Content ID, and trailer music is often third-party licensed. A claim can block the video; a takedown is a strike; "Channels that get 3 copyright strikes in 90 days are subject to termination", and a terminated owner "can't create new YouTube channels" (`FACT-V`, support.google.com/youtube/answer/2814000). The help page lists fair use only as grounds for a counter-notice, not as protection from a claim. Using the publisher's own advert to sell access to that same game is about as far from fair use as content gets. Malaysia's fair-dealing purposes (Copyright Act 1987 s.13(2)(a): research, private study, criticism, review, news; `UNSOURCED` this session, from general knowledge) do not include advertising. Trailers also carry PS5/Xbox end cards and rating-board slates (`FACT-V`, the Tekken 8 note in `gen-clips.mjs`). |
| **D** | Our own recorded gameplay in Offline Mode (the research's suggestion and the ss-market weekly-routine rule for Shopee videos). | **Rejected for this pipeline.** | It needs a person or a capture rig on the owner's PC, which breaks both "zero manual" and "no desktop control during runs". It is also still derivative footage of the publisher's work, and a recording risks showing the Steam client, library, or account name (section 8). |
| **E** | Any music track we did not make (YouTube Audio Library included). | **Not used.** | Audio Library tracks cannot be pulled through the API, and any commercial track risks a claim. v1 is silent apart from optional TTS. |

### 2.2 Copy rules (the ss-market claim rules, applied to video)

Every Short and every title/description must:

- **State the real terms in the first 8 seconds, on screen:** shared Steam account (not the
  buyer's own), Offline Mode, single-player. Hiding them is where the Bitdefender-documented
  Steam-account scam pattern lives (research section 3.4), and YouTube's spam policy bans
  "maliciously misleading titles, thumbnails, descriptions" (`FACT-V`).
- Say **"dalam masa 24 jam" / "within 24 hours"**. Never "instant", "segera", "serta-merta".
- Never claim lifetime access, a guarantee, or a refund: no "lifetime", "seumur hidup",
  "selama-lamanya", "forever", "jaminan", "guarantee", "refund", "pulangan wang".
- Never claim online play, multiplayer, PvP or co-op. **Saying a mode is NOT included is allowed and
  wanted** (Tekken 8, Palworld below); the lint allows only the exact negation phrases listed in
  `plan.json`.
- Never mention DLC (it is per-account, not per-game).
- Never compare with the Steam price ("RM249 on Steam, RM2.49 here"). It reads as a "was" price
  and implies the buyer gets the same thing.
- Never include gameshare.space, a URL of any kind, a Steam username, or an order id.
- No "free", "giveaway", "like and subscribe to win" (incentivisation spam, `FACT-V`).

### 2.3 Price on screen

Price comes from the live listing at render time, never from a file. It appears on screen only,
with a small date line ("Harga pada 12 Jan 2027" / "Price on 12 Jan 2027"); never in the title or
description. Reason: prices move (bids, campaigns; see the auto-memory note on the Bid Programme),
and a stale price in searchable metadata is misleading copy. Each pipeline run re-reads the live
price of every published Short's listing. **If the live price is higher than the price shown, the
video is set to `private` automatically** (section 6). Lower is fine.

### 2.4 Title eligibility gate (checked by the pipeline on every run, not once)

A title gets a Short only if all of these hold:

1. `lib/catalogue.ts` has a `shopeeItemId` for it (live and buyable), and the Shopee item status
   read at render time is `NORMAL`.
2. It is not on `docs/publish-packets/DO-NOT-PUBLISH.md` (main checkout) or the halted
   Ubisoft/Rockstar list (`FACT-C` 2026-09-08).
3. Steam's `drm_notice` has no activation cap, and the title is not one of the research's RISKY
   Denuvo class (Black Myth: Wukong, Hogwarts Legacy). Resident Evil Requiem is excluded outright:
   5 PCs per account per day (`FACT-S`, `research/2026-12-08-title-opportunities.md`).
4. At least 2 accounts hold the title, counted from `account_games` (the auto-memory rule: what we
   sell comes from `/admin` `account_games`, never from Steam's family library). The threshold is
   an `ASSUMPTION` for the owner to set.
5. No promotion pause is active for it (the 24 h order surge guard, section 6).

This gate never touches stock. Stock stays 99999 on every listing (`FACT-C`); the gate only decides
whether the pipeline *advertises* a title.

---

## 3. Pipeline stages

```
 plan.json (scripts, sec. 11)
     |
 [1] SELECT   next eligible (title, language) pair not yet uploaded; gate in 2.4
     |
 [2] FILL     <SHOP> from repo variable, [RM] + date from the live listing
     |
 [3] LINT     claim-rule check on every string that will be shown or spoken  -- fail = skip, log
     |
 [4] RENDER   5 HTML scenes -> PNG (headless Chrome, gen-banners method)
     |        -> ffmpeg: 1080x1920, 30 fps, H.264/AAC, faststart, 18-25 s
     |        -> optional TTS track (v2 only)
     |
 [5] VERIFY   duration < 60 s, 9:16, file size sane, audio present or deliberately silent
     |
 [6] UPLOAD   videos.insert, privacyStatus=private, publishAt=<next free 20:00 MYT slot>
     |
 [7] CHECK    next run: videos.list status (uploadStatus, rejectionReason) -> halt rules
     |
 [8] MEASURE  listing view snapshots + YouTube view counts -> artifact (sec. 7)
```

### 3.1 Select

- Order: the rotation in section 10 (alternate languages, never the same title two days running).
- Idempotency without a database: each upload carries a tag `gs-short:<slug>:<lang>:v<n>`. Before
  uploading, list the channel's uploads playlist (`playlistItems.list`, 1 unit) and the tags of
  those videos (`videos.list`, 1 unit). If the tag exists, skip. YouTube is the record of what was
  posted, so no Supabase migration is needed.

### 3.2 Fill

- `<SHOP>` is the exact Shopee shop name, held in a repository **variable** (not a secret; it is
  public anyway) so a rename is one change.
- `[RM]` and the date come from the live listing via `getValidAccessToken()` and the item base-info
  call. If the read fails, skip the day. Never render a remembered price.

### 3.3 Lint

A deterministic check modelled on `scripts/audit-listing-copy.mjs` (exits 1 on a finding). It
runs on every on-screen line, the VO line, the title and the description, in both languages:

| Check | Rule |
|---|---|
| Banned terms (EN + BM, case-insensitive, whole-word and substring) | instant, segera, serta-merta, lifetime, seumur hidup, selama-lamanya, forever, guarantee, jaminan, refund, pulangan wang, online, dalam talian, multiplayer, berbilang pemain, co-op, PvP, DLC, free, percuma, giveaway |
| Allowed negations | Only exact strings declared per script in `plan.json` (`"Tak termasuk: perlawanan online"`, `"Not included: online matches"`, `"Tiada co-op atau pelayan"`, `"No co-op, no servers"`). Anything else containing a banned term fails |
| Required terms | each script has: (kongsi or shared) AND Offline Mode AND (24 jam or 24 hours) AND Shopee AND (satu pemain or single-player) |
| No URL | no `http`, `www.`, `.com`, `.space`, `.my` |
| Placeholders resolved | no `<SHOP>`, `[RM]`, `[DATE]` left |
| Lengths | title <= 100 characters; description <= 5,000 (YouTube's limits, `UNSOURCED` this session) |

The lint reads the HTML source of each scene, not OCR of the frame. Lesson carried from the
auto-memory note "Empty search is not absence": a line break inside a word (`FULL\nACCOUNT`) hid a
claim from a grep once. The lint therefore normalises whitespace and strips tags before matching.

### 3.4 Render

- Five scenes per Short, each an HTML page at 1080x1920 with the gen-banners tokens and font. The
  scene list and order differ per script (section 11) so no two videos share a template order.
- Motion is cheap and deterministic: ffmpeg `zoompan` slow push on each PNG, 0.3 s cross-fades,
  captions burned in as part of the HTML (so the text is linted, not generated by ffmpeg).
- Encoder: the gen-clips flags, retargeted: `-vf scale=1080:1920`, `-r 30`, `libx264 -crf 23
  -pix_fmt yuv420p`, `aac 128k stereo` (a silent AAC track if no voice), `+faststart`.
- A Short is "square or vertical ... up to three minutes" (`FACT-V`,
  support.google.com/youtube/answer/15424877). Ours run 18-25 s.
- The rendered MP4 never enters git (public repo). It lives in the runner and is discarded after
  upload; a copy may be kept as a 7-day Actions artifact for checking.

### 3.5 Voice (v2, A/B only)

v1 is silent with on-screen text: no cost, no voice-quality risk, and Shorts are widely watched
muted (`ASSUMPTION`). v2 tests TTS against silent on the same scripts. Google Cloud Text-to-Speech
has Malay voices and a free tier (`UNSOURCED`: the pricing page did not load this session).
Monthly volume is about 12 scripts x 400 characters, roughly 5,000 characters, so cost is near
zero on any tier. If TTS is used, set `status.containsSyntheticMedia: true`. It is a cheap
disclosure even though a narrator reading text may not be the "realistic" A/S content the field
targets (`FACT-V` on the field; the interpretation is mine).

---

## 4. YouTube Data API: auth, upload flow, quota

### 4.1 One-time authorisation (owner, about 30 minutes, once)

1. A **separate brand Google account** and a **brand YouTube channel**. Not Chaison's personal
   account (blast radius: a terminated channel blocks its owner from new channels, section 2).
   Creating it is the owner's action.
2. A Google Cloud project with YouTube Data API v3 and YouTube Analytics API enabled; an OAuth
   client (Desktop type).
3. **Set the OAuth consent screen's publishing status to "In production", not "Testing".** A
   project with external user type in Testing "is issued a refresh token expiring in 7 days"
   (`FACT-V`, developers.google.com/identity/protocols/oauth2). In Testing the pipeline would
   silently die every week. Whether an unverified production app requesting `youtube.upload` for
   its own single account needs Google verification is `UNSOURCED - MUST VERIFY` (in my
   understanding, unverified apps work for a small number of users behind a warning screen).
4. Run a local consent once for scopes `https://www.googleapis.com/auth/youtube.upload` (upload),
   `https://www.googleapis.com/auth/youtube.readonly` (list uploads, read status) and
   `https://www.googleapis.com/auth/yt-analytics.readonly` (views by country). Store client id,
   client secret and refresh token as **GitHub Actions secrets** `YT_CLIENT_ID`,
   `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN`. Never in a file: the repo is public.
5. Refresh tokens also die if "not used for six months", if access is revoked, or past "100
   refresh tokens per Google Account per OAuth 2.0 client ID" (`FACT-V`, same page). Daily use
   covers the first. Re-running consent repeatedly burns the third, so do it once.
6. Channel settings (YouTube Studio, one time): default comments **off** for new uploads; channel
   profile link to the Shopee shop page (profile links stay clickable, `FACT-S` S22); channel name
   and banner from the brand kit. Whether Studio's upload defaults apply to API uploads is
   `UNSOURCED`. The API has no per-video field to disable comments (`FACT-V`, videos resource
   page). Fallback: set channel comment moderation to hold everything for review, which needs no
   reply.

### 4.2 Upload call

`videos.insert` (resumable upload; scope `youtube.upload`, `FACT-V`), `part=snippet,status`:

| Field | Value |
|---|---|
| `snippet.title` | from `plan.json`, linted |
| `snippet.description` | from `plan.json`, linted, no links |
| `snippet.tags` | 3-5 plain tags + the idempotency tag `gs-short:<slug>:<lang>:v1` |
| `snippet.categoryId` | `20` (Gaming) |
| `snippet.defaultLanguage` / `defaultAudioLanguage` | `ms` or `en` |
| `status.privacyStatus` | `private` (required for `publishAt`) |
| `status.publishAt` | next free 20:00 MYT slot, ISO 8601. "It can be set only if the video's privacy status is `private` and the video has never been published"; a time in the past publishes at once (`FACT-V`, videos resource page) |
| `status.selfDeclaredMadeForKids` | `false` |
| `status.containsSyntheticMedia` | `false` in v1 (no voice); `true` if TTS (section 3.5) |
| `status.license` | `youtube` |

No audit needed for public uploads: "You don't need an API Compliance Audit to upload `public` or
`unlisted` videos", and "Videos uploaded from unverified API projects aren't restricted to private
viewing mode" (`FACT-V`, developers.google.com/youtube/v3/guides/uploading_a_video). The old
"unverified projects upload private-only" rule no longer applies.

### 4.3 Quota

`FACT-V`, developers.google.com/youtube/v3/determine_quota_cost and the `videos.insert` page,
2026-12-08: uploads use a **dedicated bucket of 100 `videos.insert` calls per day, 1 unit each**,
plus **10,000 units per day** for everything else.

| Call | Unit cost | Per day in this design |
|---|---|---|
| `videos.insert` | 1 (upload bucket) | at most 1-3 (buffer refill) |
| `playlistItems.list` (uploads playlist) | 1 | 1-4 |
| `videos.list` (status, tags, view counts) | 1 | 1-4 |
| `videos.update` (set private on halt or price drift) | `UNSOURCED` this session (historically 50) | 0 normally |
| `videos.delete` (cancel scheduled on halt) | `UNSOURCED` this session (historically 50) | 0 normally |
| `thumbnails.set` | 50 | 0: Shorts thumbnails are not set by this pipeline |

Under 20 units a day against 10,000. **Quota is not the constraint; the repetitive-content policy
is.** Earlier research had the upload cost as unknown; this closes that gap.

### 4.4 Failure handling

- Upload error or quota error: log, leave the slot empty, retry next run. Never retry inside the
  same run in a loop.
- `status.uploadStatus` of `rejected` with any `rejectionReason` (`copyright`, `claim`,
  `trademark`, `termsOfUse`, `inappropriate`, `duplicate`, `uploaderAccountSuspended`, among
  others, `FACT-V` value list) or `failed`: **halt the whole pipeline** (section 6), do not
  re-upload. The research's rule stands: a removal is a signal to stop, not to retry.

---

## 5. Scheduling

**GitHub Actions cron is not a timetable on this repo.** `chat-sweep.yml` asks for every 15 minutes
and `shopee-bump.yml` for hourly; both have been observed firing anywhere from about 5 to 26 hours
apart (`FACT-V`, the comments in both workflow files; also CHECKPOINT owner action 6). GitHub also
disables scheduled workflows after 60 days without repo activity (`FACT-V`, same comment).

Design that tolerates it:

1. `.github/workflows/shorts.yml` **asks** for a run every 6 hours and has `workflow_dispatch`.
2. Each run tops up a **buffer of scheduled videos to 3 days ahead** (at most 3 private videos with
   future `publishAt`). YouTube, not GitHub, publishes each one at 20:00 MYT.
3. With observed gaps up to 26 h, a 3-day buffer survives two missed days in a row. A run that
   finds the buffer full only does checks and measurement.
4. The buffer is capped at 3 on purpose: everything in it would still publish after a halt unless
   the halt job deletes it, so a short buffer bounds what a slow halt can leak (section 6).

Why not the alternatives:

| Option | Verdict |
|---|---|
| Vercel cron | Hobby plan caps cron at once a day (`FACT-V`, chat-sweep.yml comment), and a serverless function has no Chrome or ffmpeg for rendering. No. |
| Supabase `pg_cron` | Can call an endpoint on a schedule but cannot render video. Could be a reliable *trigger* for a `workflow_dispatch` call later if Actions gaps ever exceed the buffer (`ASSUMPTION`, needs a GitHub token stored in Supabase). Not needed for v1. |
| The owner's PC (Task Scheduler) | Off or asleep when it matters, and it puts a job on his desktop. No. |
| A small VPS | Reliable, but monthly cost and one more server to secure. Not justified at RM0.1-0.7 per 1,000 views (research model). |
| Third-party schedulers (Buffer, Publora, etc.) | Hand a brand-channel token to an unvetted third party. No. |

Runner notes for whoever builds it: `ubuntu-latest` runners ship Google Chrome (`UNSOURCED` this
session), so the gen-banners `CHROME` constant must come from an env var; ffmpeg is not a project
dependency (`gen-clips.mjs` header), so the workflow installs it (apt or `ffmpeg-static` outside
`package.json`). The Shopee secrets the job needs must be scoped to this workflow; `schedule` and
`workflow_dispatch` run on the base repo, and fork PRs cannot read secrets (`FACT-V`, chat-sweep
comment).

---

## 6. Kill switches and automatic halts

| Switch | How | Effect |
|---|---|---|
| **Manual kill** | Actions tab, disable `shorts.yml` | No new uploads. **Already-scheduled videos still publish**, hence the next row |
| **Halt job** | `shorts-halt` (dispatch-only workflow, or the same workflow with `halt=true`) | Deletes every not-yet-published scheduled video (they are re-renderable), and with `unpublish=true` also sets published Shorts to `private`. Then sets repo variable `SHORTS_HALT=1` |
| `SHORTS_HALT=1` repo variable | Checked first on every run | Run does checks only, uploads nothing |

**Automatic halts**, evaluated at the start of every run. Any one sets `SHORTS_HALT=1`, runs the
halt job's delete step, and writes the reason to the run summary:

1. Any of our videos has `uploadStatus` `rejected` or `failed`, or the API returns an account
   suspended or closed error.
2. Shopee account health changes for the worse: new penalty points, or a listing violation, read
   from `account_health.get_shop_performance` (`FACT-V` that the call returns data,
   `scripts/shopee-metrics.mjs` header).
3. Any Steam-side signal the repo already records (a promoted title's account marked locked,
   banned or 429-blocked in the admin data). Exact field `UNSOURCED`, to be wired to whatever the
   factory and fulfilment code already log.

**Automatic per-title pause** (does not halt the pipeline): if a promoted title gets more than
**N orders in 24 h** (`ASSUMPTION`: N = 3x its 14-day daily mean, minimum 5), stop scheduling new
Shorts for that title for 7 days and set its published Shorts private. This is the pool-strain
guard: many buyers logging into one shared account from different networks in one day is the
pattern most likely to draw a Valve lock (section 8). It is not a stock cap; stock stays 99999.

**Automatic price-drift unpublish:** a published Short whose listing's live price is now above the
price shown on screen is set to `private` (section 2.3).

---

## 7. Measurement

### 7.1 What can and cannot be read

| Want | Can we read it? |
|---|---|
| Shopee organic traffic, traffic source, search terms that led to a listing | **No API.** Seller Centre only (`FACT-S`, metrics playbook via ss-market). Top Keywords is a Chaison export, which is a manual step, so it is not part of the loop |
| Per-listing cumulative **views**, sales, likes | **Yes**, `v2.product.get_item_extra_info` (`FACT-S`, `FACT-V` 2026-09-13 per the metrics script) |
| Our own order lines per listing per day | **Yes**, Supabase `order_games` (item id + timestamp, no buyer data) |
| YouTube views per video, and the share from Malaysia | **Yes**, `videos.list statistics.viewCount` (1 unit) and the YouTube Analytics API `reports.query` with a `country` dimension (`UNSOURCED` this session: the API and scope exist, quota not checked) |

### 7.2 The proxy

The CTA asks viewers to search the shop + game on Shopee, which ends on the listing page. So the
first measurable effect is **extra listing views on the promoted title**, and views are far more
plentiful than orders.

- **Primary metric:** incremental listing views per 1,000 Malaysian YouTube views.
  Incremental = (promoted listing views/day in treatment − baseline) − (same for the control
  listings), a difference-in-differences that cancels shop-wide swings (12.12, the Steam Winter
  Sale running 17 Dec 2026 to 4 Jan 2027 (`FACT-V`, `research/2026-12-08-steam-platform-risk-watch.md`),
  bumps, ads).
- **Secondary metric:** incremental orders per 1,000 MY views, against the research model of
  **0.1-0.5 orders per 1,000 views** (`ASSUMPTION`, research section 2).
- **Guard metrics:** chat volume on promoted titles (more "is this legit?" chats cost response rate),
  negative reviews on promoted titles, any halt trigger.

Views are cumulative and the job runs irregularly, so each snapshot stores its own timestamp, and
per-day rates are interpolated between snapshots. Snapshots go to a JSON **Actions artifact** per
run (retention long enough for the experiment; `UNSOURCED` exact default) so no migration is
needed. If the pipeline outlives the experiment, a `listing_view_snapshots` table is a later
migration for the owner to apply.

### 7.3 Honest limits

- At the research model, 3,000 MY views gives 0.3-1.5 orders. **Two weeks cannot prove an order
  effect.** It can show whether listing views move at all, which is the precondition.
- `get_item_extra_info` "sale" lags our own order count (`FACT-V`, metrics script header); use
  `order_games` for orders.
- Non-Malaysian views cannot convert (Shopee MY). YouTube's audience for a BM Short may still be
  mostly Indonesian; the country split decides whether views count.
- A per-channel voucher code would attribute orders exactly, but whether a hidden, code-only
  voucher's usage count is readable by API is `UNSOURCED - MUST VERIFY`, and a voucher is a price
  cut, which is the owner's money decision. Not in v1.

---

## 8. Steam-exposure risk

The research's standing context: the product breaches the Steam Subscriber Agreement on its face,
the pooled accounts are the whole inventory, and "public promotion raises the chance Valve notices
the pooled accounts" (`FACT-S`, research TL;DR). Valve can restrict accounts without notice or
refund (`FACT-S`, steam-platform-risk-watch). The Shopee listings are already public, so a Short
adds **more eyes and more buyers**, not a new kind of signal. The design limits both:

| Exposure | Control in this design |
|---|---|
| A video shows an account: username, profile, library, Steam Guard code, family view, client UI | **Structurally impossible**: the renderer gets no account data at all. It reads `plan.json`, the catalogue, and the live price. Its credentials cover only YouTube and a read-only Shopee price call; no Supabase access to the accounts tables. No Tier D screen recordings |
| A spike of buyers on one pooled account (many logins, many networks, one day) | Eligibility gate (2+ accounts per title, no capped DRM) and the per-title 24 h order pause (section 6) |
| Volume makes the shop easy to find and report | At most one Short a day, comments off, no hashtags of the scam genre (no `#steamsharing`, `#akaunsteammurah`; research section 4C), no paid boosts, no Shop tagging |
| Searchable metadata advertising ToS breaches | Titles carry the game, "Steam Offline Mode" and "akaun kongsi" / "shared account". I kept the honest disclosure in the title on purpose: dropping it would make the title read as a key sale, which is misleading metadata and repeats the scam pattern. The exposure from the disclosure word is small next to the exposure from the video existing |
| The owner's identity tied to the promotion | Brand Google account and channel only; nothing linked to his personal profiles |
| Valve or a publisher acts | **Any** Valve action on any account, or any publisher takedown: halt job, unpublish all, and stop. The research's own stop rule: "the inventory is worth more than any of this traffic" |

What this design does not reduce: the base risk of the business model, and the fact that anyone,
including Valve, can buy from the shop and see an account. Those exist with or without Shorts.

---

## 9. TikTok, later

- **Blocked today:** "All content posted by unaudited clients will be restricted to private
  viewing mode" (`FACT-S` S20, TikTok Content Posting API). Private posts reach no one; posting by
  hand is manual work. So no TikTok until the audit passes.
- **Order:** only start the TikTok audit after the YouTube experiment meets its continue bar
  (section 10). The audit's requirements (app review, privacy policy URL, demo video) are
  `UNSOURCED` this session and would be a one-time owner task.
- **Same render, separate rules:** the 1080x1920 MP4 is reusable as is. TikTok carries more genre
  scrutiny ("high-risk goods" rule, documented "free Steam game" scam videos, research 4C). Use a
  brand account, comments off, no Shop tag, no Promote boost, and re-run the lint with TikTok's own
  banned-phrase additions.
- **Never** a third-party poster holding the TikTok token, and never TikTok Shop (research row L).

---

## 10. Cost and the two-week experiment

### 10.1 Cost

| Item | Cash | Note |
|---|---|---|
| YouTube Data + Analytics API | RM0 | Quota is free; usage under 20 units/day (section 4.3) |
| GitHub Actions | RM0 | Free standard runners on a public repo (`UNSOURCED` this session; the repo already runs three workflows) |
| Rendering (Chrome + ffmpeg) | RM0 | In the runner |
| TTS (v2 only) | about RM0 | about 5,000 characters/month; pricing page not read (`UNSOURCED`) |
| Brand Google account, channel | RM0 | Owner's one-time setup |
| Build | agent time | About one session for render + lint + upload + halt + workflow, plus tests |
| Owner time | about 1 h, once | Section 4.1 plus approving this doc |
| **Risk cost** | not RM | Losing the brand channel (cheap); a Steam account lock (expensive: delivery stops for that title until replaced); Shopee penalty points (shop-wide). The halts exist for these |

Expected value at the research model: RM0.1-0.7 net per 1,000 views. This is a cheap test of a
modelled number, not a revenue plan.

### 10.2 Experiment E-shorts-1 (log it in `docs/experiments.md` before it starts; that file is not in this worktree)

- **Window (recommended):** baseline **5-11 Jan 2027** (snapshots only, no Shorts), treatment
  **12-25 Jan 2027**. Reason: 12.12 and the Steam Winter Sale (17 Dec to 4 Jan) would swamp the
  signal, and `research/2026-12-08-holiday-campaign-plan.md` marks 5-31 Jan as baseline weeks. If
  the owner wants December, run it anyway and lean on the control group.
- **Treatment titles (4 that pass the gate today, if 2.4 point 4 holds):** Marvel's Spider-Man 2,
  Sekiro: Shadows Die Twice, The Last of Us Part II Remastered, TEKKEN 8. Add Palworld as the fifth.
  Cyberpunk 2077 joins only when its Buy is un-held in `lib/catalogue.ts`.
- **Control titles (no Shorts):** comparable live single-player titles, for example Ghost of
  Tsushima, Uncharted: Legacy of Thieves, Horizon Zero Dawn Remastered, Final Fantasy XVI, Indiana
  Jones and the Great Circle. Picked before the window and not changed during it.
- **Cadence:** one Short per day at 20:00 MYT, 14 slots. Rotation: Spider-Man 2 BM, Sekiro EN,
  TLOU2 BM, Tekken 8 EN, Palworld BM, Spider-Man 2 EN, Sekiro BM, TLOU2 EN, Tekken 8 BM, Palworld
  EN, then 4 slots for Cyberpunk BM/EN if un-held, otherwise left empty. **No re-uploads or clones
  to fill slots.**
- **Hold everything else still:** no price change, title change or new voucher on treatment or
  control listings during the window (one experiment at a time, the standing rule). Bumps and ads
  keep running as they are; the control group absorbs them.
- **Read-out (automated, written to the run summary on day 14 and day 21):** MY views per Short;
  incremental listing views per 1,000 MY views; incremental orders; chat count and reviews on
  treatment titles; halts fired.
- **Decision rule:**
  - **Stop** if any halt fired, or total MY views < 1,000 (no reach; the channel is not being
    shown), or incremental listing views per 1,000 MY views are about zero.
  - **Continue at 1/day, no TikTok** if listing views move but orders stay under 0.1 per 1,000 MY
    views.
  - **Continue and start the TikTok audit** if orders reach 0.5 per 1,000 MY views or better (the
    research's own bar for "worth building properly").
  - Either way, run the silent-vs-TTS A/B next, as its own logged experiment.

---

## 11. Six ready scripts (BM + EN)

Top held titles from `research/2026-12-08-title-opportunities.md` that pass, or are close to
passing, the gate in 2.4. Excluded on purpose: Resident Evil Requiem (5-PC/day cap), Black Myth:
Wukong and Hogwarts Legacy (risky Denuvo class), God of War Ragnarök (Buy held back, like
Cyberpunk; reuse script 6's structure when it is un-held).

Conventions: `<SHOP>` = exact Shopee shop name; `[RM]` and `[DATE]` = live price and date at
render time; times in seconds; each script has its own structure so no two Shorts share a template
order. None of the copy below comes from publisher marketing text. No script mentions a URL, an
edition extra, DLC, or a Steam price.

### Script 1: Marvel's Spider-Man 2 (live). Structure: "honesty first"

| t | On screen (BM) | On screen (EN) |
|---|---|---|
| 0-3 | Marvel's Spider-Man 2 · PC · RM[RM] | Marvel's Spider-Man 2 · PC · RM[RM] |
| 3-7 | Tapi baca dulu: ini BUKAN kunci Steam. | Read this first: this is NOT a Steam key. |
| 7-13 | Akaun Steam kongsi · Offline Mode · satu pemain | Shared Steam account · Offline Mode · single-player |
| 13-18 | Bayar di Shopee → butiran log masuk dalam Shopee Chat, dalam masa 24 jam | Pay on Shopee → login details in Shopee Chat within 24 hours |
| 18-23 | Cari: **<SHOP> Spider-Man 2** di Shopee · Harga pada [DATE] | Search **<SHOP> Spider-Man 2** on Shopee · Price on [DATE] |

- **VO (BM):** Marvel's Spider-Man 2 untuk PC, RM[RM]. Sebelum beli, baca dulu: ini bukan kunci
  Steam. Ini akaun Steam kongsi, dimainkan dalam Offline Mode, satu pemain sahaja. Selepas bayar di
  Shopee, butiran log masuk dihantar automatik melalui Shopee Chat dalam masa 24 jam. Cari
  <SHOP> Spider-Man 2 di Shopee.
- **VO (EN):** Marvel's Spider-Man 2 for PC, RM[RM]. Before you buy, read this: it is not a Steam
  key. It is a shared Steam account, played in Offline Mode, single-player only. After you pay on
  Shopee, your login details arrive automatically in Shopee Chat within 24 hours. Search <SHOP>
  Spider-Man 2 on Shopee.
- **Title (BM):** Marvel's Spider-Man 2 PC, Steam Offline Mode (akaun kongsi)
- **Title (EN):** Marvel's Spider-Man 2 PC, Steam Offline Mode (shared account)
- **Description (BM):** Akaun Steam kongsi, bukan akaun anda sendiri. Main dalam Offline Mode, satu
  pemain sahaja. Butiran dihantar automatik melalui Shopee Chat dalam masa 24 jam selepas
  pembayaran. Cari "<SHOP> Spider-Man 2" di Shopee. #pcgaming #steamgames #gamemalaysia
- **Description (EN):** Shared Steam account, not your own. Played in Offline Mode, single-player
  only. Details arrive automatically in Shopee Chat within 24 hours of payment. Search
  "<SHOP> Spider-Man 2" on Shopee. #pcgaming #steamgames #gamemalaysia

### Script 2: Sekiro: Shadows Die Twice (live). Structure: "3 things before you buy"

| t | On screen (BM) | On screen (EN) |
|---|---|---|
| 0-3 | Sekiro: Shadows Die Twice · 3 perkara sebelum beli | Sekiro: Shadows Die Twice · 3 things before you buy |
| 3-8 | 1. Akaun Steam kongsi, bukan akaun anda sendiri | 1. A shared Steam account, not your own |
| 8-13 | 2. Main dalam Offline Mode, satu pemain | 2. Played in Offline Mode, single-player |
| 13-18 | 3. Butiran log masuk dalam Shopee Chat, dalam masa 24 jam | 3. Login details in Shopee Chat within 24 hours |
| 18-23 | RM[RM] · Cari **<SHOP> Sekiro** di Shopee · Harga pada [DATE] | RM[RM] · Search **<SHOP> Sekiro** on Shopee · Price on [DATE] |

- **VO (BM):** Sekiro: Shadows Die Twice. Tiga perkara sebelum anda beli. Satu: ini akaun Steam
  kongsi, bukan akaun anda sendiri. Dua: anda main dalam Offline Mode, satu pemain. Tiga: selepas
  bayar di Shopee, butiran log masuk sampai melalui Shopee Chat dalam masa 24 jam. Harganya RM[RM].
  Cari <SHOP> Sekiro di Shopee.
- **VO (EN):** Sekiro: Shadows Die Twice. Three things before you buy. One: this is a shared Steam
  account, not your own. Two: you play in Offline Mode, single-player. Three: after you pay on
  Shopee, your login details come through Shopee Chat within 24 hours. It's RM[RM]. Search <SHOP>
  Sekiro on Shopee.
- **Title (BM):** Sekiro: Shadows Die Twice PC, Steam Offline Mode (akaun kongsi)
- **Title (EN):** Sekiro: Shadows Die Twice PC, Steam Offline Mode (shared account)
- **Description (BM/EN):** same pattern as Script 1, with "<SHOP> Sekiro".

### Script 3: The Last of Us Part II Remastered (live). Structure: "question hook"

| t | On screen (BM) | On screen (EN) |
|---|---|---|
| 0-3 | Nak main The Last of Us Part II di PC? | Want to play The Last of Us Part II on PC? |
| 3-8 | Kisah satu pemain → sesuai untuk Offline Mode | A single-player story → a fit for Offline Mode |
| 8-13 | Cara kami jual: akaun Steam kongsi, main offline sahaja | How we sell it: a shared Steam account, offline play only |
| 13-18 | RM[RM] di Shopee · butiran dalam Shopee Chat, dalam masa 24 jam | RM[RM] on Shopee · details in Shopee Chat within 24 hours |
| 18-23 | Cari **<SHOP> Last of Us** di Shopee · Harga pada [DATE] | Search **<SHOP> Last of Us** on Shopee · Price on [DATE] |

- **VO (BM):** Nak main The Last of Us Part II Remastered di PC? Ia permainan cerita satu pemain,
  jadi ia sesuai dimainkan dalam Offline Mode. Cara kami jual: akaun Steam kongsi, main offline
  sahaja. RM[RM] di Shopee, dan butiran log masuk dihantar melalui Shopee Chat dalam masa 24 jam.
  Cari <SHOP> Last of Us di Shopee.
- **VO (EN):** Want to play The Last of Us Part II Remastered on PC? It's a single-player story,
  so it suits Offline Mode. How we sell it: a shared Steam account, offline play only. RM[RM] on
  Shopee, with login details sent through Shopee Chat within 24 hours. Search <SHOP> Last of Us on
  Shopee.
- **Title (BM):** The Last of Us Part II Remastered PC, Steam Offline Mode (akaun kongsi)
- **Title (EN):** The Last of Us Part II Remastered PC, Steam Offline Mode (shared account)
- **Description (BM/EN):** Script 1 pattern, with "<SHOP> Last of Us".

### Script 4: TEKKEN 8 (live). Structure: "what you get / what you don't"

| t | On screen (BM) | On screen (EN) |
|---|---|---|
| 0-3 | TEKKEN 8 · PC · RM[RM] | TEKKEN 8 · PC · RM[RM] |
| 3-9 | Termasuk (satu pemain): Story, Arcade Quest, latihan lawan CPU | You get (single-player): Story, Arcade Quest, practice against the CPU |
| 9-13 | **Tak termasuk: perlawanan online** | **Not included: online matches** |
| 13-18 | Akaun Steam kongsi · Offline Mode · butiran dalam Shopee Chat, 24 jam | Shared Steam account · Offline Mode · details in Shopee Chat, 24 hours |
| 18-23 | Cari **<SHOP> Tekken 8** di Shopee · Harga pada [DATE] | Search **<SHOP> Tekken 8** on Shopee · Price on [DATE] |

- **VO (BM):** TEKKEN 8 untuk PC, RM[RM]. Apa yang anda dapat: mod Story, Arcade Quest, dan
  latihan melawan CPU. Apa yang tak termasuk: perlawanan online, sebab akaun ini akaun Steam kongsi
  yang dimainkan dalam Offline Mode. Butiran log masuk sampai melalui Shopee Chat dalam masa 24 jam
  selepas bayaran. Cari <SHOP> Tekken 8 di Shopee.
- **VO (EN):** TEKKEN 8 for PC, RM[RM]. What you get: Story mode, Arcade Quest, and practice against
  the CPU. What's not included: online matches, because this is a shared Steam account played in
  Offline Mode. Login details come through Shopee Chat within 24 hours of payment. Search <SHOP>
  Tekken 8 on Shopee.
- **Allowed negations (lint):** "Tak termasuk: perlawanan online", "Apa yang tak termasuk:
  perlawanan online", "Not included: online matches", "What's not included: online matches".
- **Note:** never mention local versus or a second controller. The co-op override covers
  split-screen *co-op* only (`FACT-C` 2026-09-07), not PvP.
- **Title (BM):** TEKKEN 8 PC, Steam Offline Mode, lawan CPU (akaun kongsi)
- **Title (EN):** TEKKEN 8 PC, Steam Offline Mode, vs CPU (shared account)
- **Description (BM/EN):** Script 1 pattern, plus "Tak termasuk: perlawanan online." /
  "Not included: online matches." and "<SHOP> Tekken 8".

### Script 5: Palworld (live). Structure: "solo only"

| t | On screen (BM) | On screen (EN) |
|---|---|---|
| 0-3 | Palworld, main solo | Palworld, played solo |
| 3-8 | Satu pemain dalam Offline Mode | Single-player in Offline Mode |
| 8-12 | **Tiada co-op atau pelayan** | **No co-op, no servers** |
| 12-18 | Akaun Steam kongsi · RM[RM] · butiran dalam Shopee Chat, dalam masa 24 jam | Shared Steam account · RM[RM] · details in Shopee Chat within 24 hours |
| 18-23 | Cari **<SHOP> Palworld** di Shopee · Harga pada [DATE] | Search **<SHOP> Palworld** on Shopee · Price on [DATE] |

- **VO (BM):** Palworld, untuk dimainkan solo. Ini akaun Steam kongsi, satu pemain dalam Offline
  Mode, jadi tiada co-op atau pelayan. Harganya RM[RM] di Shopee, dan butiran log masuk dihantar
  automatik melalui Shopee Chat dalam masa 24 jam. Cari <SHOP> Palworld di Shopee.
- **VO (EN):** Palworld, for solo play. This is a shared Steam account, single-player in Offline
  Mode, so no co-op, no servers. It's RM[RM] on Shopee, and login details arrive automatically in
  Shopee Chat within 24 hours. Search <SHOP> Palworld on Shopee.
- **Allowed negations (lint):** "Tiada co-op atau pelayan", "jadi tiada co-op atau pelayan",
  "No co-op, no servers", "so no co-op, no servers".
- **Title (BM):** Palworld PC solo, Steam Offline Mode (akaun kongsi)
- **Title (EN):** Palworld PC solo, Steam Offline Mode (shared account)
- **Description (BM/EN):** Script 1 pattern, plus the negation line and "<SHOP> Palworld".

### Script 6: Cyberpunk 2077 (GATED: publish only after its Buy is un-held in `lib/catalogue.ts`). Structure: "price first, steps after"

| t | On screen (BM) | On screen (EN) |
|---|---|---|
| 0-3 | RM[RM] · Cyberpunk 2077 · PC | RM[RM] · Cyberpunk 2077 · PC |
| 3-7 | Apa yang anda beli: akaun Steam kongsi | What you're buying: a shared Steam account |
| 7-12 | Main kempen satu pemain dalam Offline Mode | Play the single-player campaign in Offline Mode |
| 12-18 | Langkah: bayar di Shopee → Shopee Chat → log masuk, dalam masa 24 jam | Steps: pay on Shopee → Shopee Chat → log in, within 24 hours |
| 18-23 | Cari **<SHOP> Cyberpunk** di Shopee · Harga pada [DATE] | Search **<SHOP> Cyberpunk** on Shopee · Price on [DATE] |

- **VO (BM):** Cyberpunk 2077 untuk PC, RM[RM]. Apa yang anda beli ialah akaun Steam kongsi, dan
  anda main kempen satu pemain dalam Offline Mode. Langkahnya: bayar di Shopee, butiran log masuk
  sampai melalui Shopee Chat dalam masa 24 jam, kemudian log masuk dan main offline. Cari <SHOP>
  Cyberpunk di Shopee.
- **VO (EN):** Cyberpunk 2077 for PC, RM[RM]. What you're buying is a shared Steam account, and you
  play the single-player campaign in Offline Mode. The steps: pay on Shopee, your login details
  arrive in Shopee Chat within 24 hours, then log in and play offline. Search <SHOP> Cyberpunk on
  Shopee.
- **Never add** the expansion's name: whether the account holds it is unknown
  (`research/2026-12-08-title-opportunities.md`), and it would be a DLC claim.
- **Title (BM):** Cyberpunk 2077 PC, Steam Offline Mode (akaun kongsi)
- **Title (EN):** Cyberpunk 2077 PC, Steam Offline Mode (shared account)
- **Description (BM/EN):** Script 1 pattern, with "<SHOP> Cyberpunk".

### 11.1 Manual claim check on the six (the lint repeats it mechanically)

| Rule | Result |
|---|---|
| No instant / lifetime / guarantee / refund / DLC / free | Pass: none present |
| No online, co-op or multiplayer claim | Pass: the only uses are the declared negations in Scripts 4 and 5 |
| Real terms in the first 13 s on screen (shared account, Offline Mode) | Pass in all six |
| "24 jam" / "24 hours" | Pass in all six |
| No URL, no gameshare.space, no Steam price, no "was" price | Pass |
| Price on screen only, dated; not in title or description | Pass |

---

## 12. One-time owner setup and open questions

**Owner setup, in order (about 1 hour, once; after this, zero recurring steps):**

1. Approve or amend this design, especially section 0 and the Tier B question (screenshots: off by
   default).
2. Create the brand Google account and the brand YouTube channel; channel art from the brand kit;
   profile link to the Shopee shop page; default comments off (section 4.1).
3. Create the Cloud project and OAuth client, set the consent screen to **In production**, run the
   one consent, and add the three `YT_*` secrets plus the `SHOP_NAME` variable to GitHub.
4. Confirm the per-title account threshold (2.4 point 4) and the surge-pause N (section 6).
5. Approve the experiment window (section 10.2) and log E-shorts-1 in `docs/experiments.md`.

**Open, `UNSOURCED - MUST VERIFY` before or during the build:**

- Whether an "In production" but unverified OAuth app can hold `youtube.upload` for its own account
  without Google verification.
- Whether YouTube Studio's upload defaults (comments off) apply to API uploads.
- `videos.update` and `videos.delete` quota costs today (historically 50 each; irrelevant at this
  volume).
- YouTube Analytics API quota and the exact `country` report shape.
- Google Cloud TTS free tier and Malay voice list (v2 only).
- Whether a code-only Shopee voucher's usage is readable by API (attribution option, not v1).
- TikTok Content Posting API audit requirements.
- Which admin field marks a Steam account locked or 429-blocked (halt rule 3).

---

## 13. Sources

Fetched 2026-12-08 unless noted (`FACT-V`):

- YouTube Data API uploading guide (no audit for public/unlisted; unverified projects not limited to
  private; `youtube.upload` scope): https://developers.google.com/youtube/v3/guides/uploading_a_video
- Quota costs (100 `videos.insert`/day bucket at 1 unit; 10,000 units/day otherwise;
  `thumbnails.set` 50): https://developers.google.com/youtube/v3/determine_quota_cost
- `videos.insert` (dedicated upload bucket, 1 unit; scopes; `video/*`, 256 GiB max):
  https://developers.google.com/youtube/v3/docs/videos/insert
- `videos` resource (`publishAt` requires `private`, past time publishes at once;
  `containsSyntheticMedia`; `uploadStatus` / `rejectionReason` values; no per-video comments
  field): https://developers.google.com/youtube/v3/docs/videos
- OAuth refresh-token expiry (7 days in Testing with external users; six months unused; 100 per
  account per client): https://developers.google.com/identity/protocols/oauth2
- Shorts up to three minutes, square or vertical: https://support.google.com/youtube/answer/15424877
- Copyright strikes (3 in 90 days, termination, no new channels; claims vs strikes; fair use only
  as counter-notice ground): https://support.google.com/youtube/answer/2814000
- Spam, deceptive practices and scams (automated high-volume similar content; misleading
  metadata; incentivisation spam; off-platform diversion): https://support.google.com/youtube/answer/2801973
- Illegal or regulated goods (names bank passwords and financial info; does not name game
  accounts): https://support.google.com/youtube/answer/9229611
- Google Cloud TTS pricing: https://cloud.google.com/text-to-speech/pricing (did not render;
  figures `UNSOURCED`)

Repo sources: `research/2026-12-08-off-shopee-traffic.md` (S20 TikTok API, S22 Shorts links, S21
spam policy, economics model, Steam-exposure context), `research/2026-12-08-title-opportunities.md`
(held titles, DRM gates), `research/2026-12-08-steam-platform-risk-watch.md` (Winter Sale dates,
termination terms), `research/2026-12-08-holiday-campaign-plan.md` (baseline weeks),
`.claude/skills/ss-market/SKILL.md` (claim rules, overrides, metrics API notes),
`.github/workflows/chat-sweep.yml` and `shopee-bump.yml` (observed cron gaps, Vercel Hobby cap),
`lib/catalogue.ts` (live-and-buyable source, held-back titles), `scripts/gen-banners.mjs`,
`scripts/gen-clips.mjs`, `scripts/fetch-trailers.mjs`, `scripts/games-data.mjs`,
`scripts/shopee-metrics.mjs`.
