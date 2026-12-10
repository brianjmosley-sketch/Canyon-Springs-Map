# Canyon Springs Field Map

A phone app for the Canyon Springs crew: the cleaned-up site map, spots with notes, section notes, guard scan tags and the contact sheet. Runs as a web app (installable on Android and iPhone) on GitHub Pages, with Firebase for sign-in and shared data.

## Who can do what

| Role | See map, spots, notes, Info, scan tags | Add, edit, finish spots and notes | Delete anyone's entries, read activity log | Approve people, set roles, import data |
|---|---|---|---|---|
| Waiting (new sign-ups) | – | – | – | – |
| View only | ✓ | – | – | – |
| Maintenance coordinator | ✓ | ✓ (deletes own only) | – | – |
| Manager | ✓ | ✓ | ✓ | – |
| Admin | ✓ | ✓ | ✓ | ✓ |
| Board member | Day-to-day work, timelines, dashboard, resident reports without names | Comments on work orders, sends reports | – | – |
| Resident | Only their own reports | Sends reports, photos and messages | – | – |
| Suspended | – | – | – | – |

Every spot shows who added it, who marked it done and who last changed it. Names come from the person's account and the database rules reject entries made under anyone else's name. The activity log is append-only and stamped with the server's clock.

## One-time setup (Firebase console, project `canyon-springs-8eaed`)

1. **Authentication → Sign-in method**: turn on **Email/Password** and **Google**.
2. **Authentication → Settings → Authorized domains**: add `brianjmosley-sketch.github.io`.
3. **Firestore Database → Rules**: replace everything with the contents of `firestore.rules`, then **Publish**.
4. Open the app, tap **New here**, create your account. You'll see "waiting for approval".
5. **Firestore Database → Data → users →** your document: change `role` from `pending` to `admin`. The app opens the map by itself.
6. In the app: **Menu → Import setup file** and pick `canyon-springs-setup.json` (kept privately, never in this repo). That loads the Info tab, the 42 scan tags and the spots and notes from the old map.

## Photos (needs the Blaze plan)

1. Upgrade the project to **Blaze** (pay as you go) and set a small budget alert in Google Cloud billing.
2. **Storage → Get started**, pick a US region (`us-central1`, `us-east1` or `us-west1` keep it in the always-free tier).
3. **Storage → Rules**: paste `storage.rules` and publish. Allow Storage to read Firestore if the console asks: the photo rules check each person's role there.

## Clock in and crew locations

Crew tap **Clock in** on the map. While clocked in with the app open, their position is shared with managers and admins (Menu → Crew & hours, and green dots on the map). Clocking out clears it. Web apps can't read GPS with the app closed or the screen off, so positions show "last seen" times.

## Work orders and timers

Every spot has a priority. Targets, counted from when the problem was first reported:

| Priority | Assign within | Fix within |
|---|---|---|
| Urgent (safety) | 4 hours | 24 hours |
| Normal | 1 day | 7 days |
| Low | 3 days | 30 days |
| Info only | – | – |

Managers and admins assign anyone; maintenance coordinators can take a work order. Stages: assigned → in progress → waiting on (parts, vendor, homeowner, weather, a board decision, management approval) → done. The clock turns amber at 75% of the target and red when overdue. Every change goes on the work order's timeline, which staff and board members can read and post to. The **Dashboard** shows open, overdue, urgent, fixed this week, typical time to fix and on-time rate, plus what's waiting on a board decision, with a shareable summary.

## Resident reports

Residents sign up with **New here → I live here** and give their address. Approve them in **People & roles** after checking the address. They drop a pin, pick a category, can mark it a safety hazard, describe it and add up to 3 photos. They see only their own reports, plus the category and date of open reports near a new one so they can tap **Me too** instead of filing a duplicate. Limits: one report every 10 minutes and 5 a day per resident, enforced by the database rules.

Staff see reports in **Inbox** and as triangles on the map. Opening a new one marks it received. Statuses: received, scheduled, fixed, not ours (forwarded, with who handles it), closed. **Make it a crew spot** links a spot; marking that spot done marks the report fixed. Only managers and admins see a resident's email and address.

## Adding people

Coworkers open the link, tap **New here** and sign up. Then **Menu → People & roles** and pick their role.

## Install on phones

- **Android (Chrome):** open the link, then **Menu → Install the app** (or Chrome's ⋮ → Install app).
- **iPhone (Safari):** open the link, tap **Share → Add to Home Screen**.

## What's in this repo

No contacts, codes or scan-tag locations live here. Those sit in Firestore behind sign-in. The Firebase config in `app.js` only identifies the project; the rules decide who sees what.

- `index.html`, `app.js` – the app
- `data.js` – street and section outlines
- `firebase.js` – Firebase SDK 13.4.0, bundled
- `leaflet.js`, `leaflet.css`, `map.webp` – map library and the map image
- `sw.js`, `manifest.webmanifest`, `icons/` – offline support and install
- `firestore.rules` – database access rules (paste into Firestore → Rules)
- `storage.rules` – photo access rules (paste into Storage → Rules)

When you change `app.js`, `index.html` or the map, bump `VERSION` in `sw.js` so phones pick up the new copy.

## Free-tier limits (Firebase Spark)

50,000 reads and 20,000 writes a day, 1 GiB stored. A crew of ten opening the app all day uses a small fraction of that.
