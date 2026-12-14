# arcdub.github.io

ArcSkyDev's apps page, plus the files the apps rely on: Dead On's duel page (`deadon/`), the app link checks
(`.well-known/`) and AdMob's `app-ads.txt`.

## The apps page stays in step with the stores by itself

Every day at 09:00 UTC, `.github/workflows/sync.yml` runs `tools/sync.mjs`. It reads each app's live listing
(Google Play's public page, Apple's lookup service, or for Sower its GitHub repo) and rewrites the app cards and
sheets in `index.html`, the icons and the screenshots, then publishes if anything changed. Run it any time from
the Actions tab (Sync app listings, Run workflow).

- The words come from the listings: the card shows the Play short description; the sheet shows the full
  description's first paragraph and its first bullet lines. A listing written in plain paragraphs has no bullet lines:
  the sheet then shows the `points` kept for that app in `tools/apps.config.json`. Change a listing and the page follows the next day.
- Screenshots: the first six from Google Play (else the App Store, else the repo), 360 px wide.
- An app is "coming soon" until it has a live listing; when it goes live its badges appear by themselves.
- If a listing cannot be read (Google changes its page, say), that app keeps what it had and the run is marked
  failed, so GitHub sends an email. Nothing broken is published.

Kept by hand in `tools/apps.config.json`: the order, each app's name and label, its store ids, and the text shown
before an app has a listing. Adding an app: add it there, then run the workflow.

By hand on this PC: `cd tools`, `npm ci`, `node sync.mjs`.
