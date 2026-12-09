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

Every spot shows who added it, who marked it done and who last changed it. Names come from the person's account and the database rules reject entries made under anyone else's name. The activity log is append-only and stamped with the server's clock.

## One-time setup (Firebase console, project `canyon-springs-8eaed`)

1. **Authentication → Sign-in method**: turn on **Email/Password** and **Google**.
2. **Authentication → Settings → Authorized domains**: add `brianjmosley-sketch.github.io`.
3. **Firestore Database → Rules**: replace everything with the contents of `firestore.rules`, then **Publish**.
4. Open the app, tap **New here**, create your account. You'll see "waiting for approval".
5. **Firestore Database → Data → users →** your document: change `role` from `pending` to `admin`. The app opens the map by itself.
6. In the app: **Menu → Import setup file** and pick `canyon-springs-setup.json` (kept privately, never in this repo). That loads the Info tab, the 42 scan tags and the spots and notes from the old map.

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
- `firestore.rules` – database access rules (paste into the console)

When you change `app.js`, `index.html` or the map, bump `VERSION` in `sw.js` so phones pick up the new copy.

## Free-tier limits (Firebase Spark)

50,000 reads and 20,000 writes a day, 1 GiB stored. A crew of ten opening the app all day uses a small fraction of that.
