# Cell Block V2 — Unified Cross-Platform Build

One game, one public server, three platforms:

| Platform | How it runs | Source |
| --- | --- | --- |
| Web | GitHub Pages (HTTPS) | `www/` |
| Windows | Installable PWA from Edge/Chrome (standalone window, no browser bar) | `www/` + `manifest.json` + `sw.js` |
| Android | Capacitor APK built by GitHub Actions | `www/` wrapped by Capacitor |
| Multiplayer server | Node.js + `ws` WebSocket server on Render | `server/` |

The client is fully self-contained (no CDNs, no portal wrappers), so it plays
offline in the Android WebView and as an installed PWA. The 3D world uses
Three.js r128 (MIT, © Three.js Authors), bundled locally at
`www/vendor/three.min.js` (downloaded from cdnjs:
cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js) and referenced
relatively — no runtime CDN dependency. When the server URL is
set, every platform connects to the same `wss://` server and players see each
other in the same prison in real time.

## The 3-minute one-time hookup

1. **Push this repo to GitHub** (branch `main`).
2. **Server (Render):** Render dashboard → **New → Web Service** → select the
   repo → set **Root Directory** to `server`, **Build Command** to
   `npm install`, **Start Command** to `npm start`. Deploy, then copy the
   generated `https://….onrender.com` URL.
   *(Optional shortcut: `render.yaml` in this repo is a Render Blueprint —
   **New → Blueprint** → select the repo and it creates the same service.)*
3. **Plug in the URL:** in `www/index.html`, replace the one config constant
   near the top of the script:

   ```js
   const SERVER_URL = "wss://YOUR-RENDER-URL.onrender.com";
   ```

   with your real Render host, e.g. `wss://cell-block-v2-server.onrender.com`
   (note `wss://`, not `https://`). Commit and push to `main`.
4. **GitHub Pages:** repo **Settings → Pages → Build and deployment →
   Source: GitHub Actions**. The `deploy-web` workflow then publishes `www/`
   on every push to `main`.

That's it — everything else is automatic:

- **Android APK:** the `build-apk` workflow compiles the APK on every push to
  `main` (or run it manually from the Actions tab). Download
  `app-debug.apk` from the workflow run's **Artifacts** section
  (`cell-block-v2-debug-apk`) and sideload it on your phone.
- **Web & Windows:** open the GitHub Pages URL. On Windows, open it in
  Edge or Chrome and click **Install App** (address-bar icon / ⋯ menu) to get
  a standalone desktop window with its own icon.
- **Server:** Render redeploys `server/` automatically on every push.

Until step 3 is done, the game runs fully playable offline and shows
"Server not connected yet — playing offline" instead of erroring.

## Gameplay notes

- **Controls:** true third-person 3D. Virtual joystick (touch, camera-relative)
  or WASD/arrow keys to move, swipe-drag to orbit the camera (double-tap to
  re-centre behind you), pinch / mouse-wheel / +/− buttons to zoom,
  contextual ACT button in each zone. Graphics auto-tune (pixel-ratio cap,
  shadows off) if a phone struggles.
  The PWA manifest uses `orientation: "any"` so phones work in portrait and
  landscape.
- **Zones:** your cell, cell block, yard, noticeboard, graveyard, hallways,
  market, bank, and the jobs wing (laundry / kitchen / workshop). Jobs earn
  cash and XP, crimes pay more but raise Guard Heat, guards patrol and
  shakedown inmates with high heat, the market buys/sells goods, sparring in
  the yard tracks wins/losses, and the noticeboard + shoutbox carry messages
  to everyone online.
- **Banking (exploit-patched):** interest is **3% per real calendar day**
  (6% while Respected), applied once per elapsed calendar day when you open
  the game. The day counter is locked to the real-world date — there is no
  way to advance days from inside the game.
- **Accounts & server saves:** register in-game (Menu → Account) for a
  Prisoner ID + codeword (stored hashed with scrypt on the server). The
  **first account registered is the prison Owner** and gets the Owner Panel
  (ban/mute, codeword resets, stat/cash editing, gifts/confiscation, item
  grants, banners, Latest News, mail-all, events, audit log). Your save —
  progression, cash, bank, inventory, Surgeon look, cell layout — syncs to
  the server and follows you across Android, Web and Windows. Registering
  uploads your current device progress as the starting server save.
- **Server-validated systems:** player-to-player Open Market (My Posts /
  My Sales), bounties, cash transfers/gifts, mail, noticeboard, gangs and
  territory claims, roster/leaderboard, events/news. Bank interest is
  applied **server-side** per real calendar day.
- **The Surgeon & your cell:** 12-category look customiser with rotatable
  preview and 10 presets; furnishable cell with comfort tiers, layout
  presets and the $450 knock-through to 4×4.
- **Offline fallback:** with no connection the game plays from the device
  save (`localStorage`, clearly labelled) and syncs when the server is
  reachable again. Save-code export/import still works.

## Honest limitations

- **Free Render tier sleeps:** after ~15 minutes idle the server spins down;
  the first connection afterwards can take up to a minute to wake. The
  client shows "Reconnecting…" and retries with backoff, so just wait.
- **Debug APK:** the CI-built APK is a debug-signed sideload build for your
  own phone/testing. It is not a Play Store release build (that needs a
  release signing key and an AAB).
- **Database required for permanent accounts:** set `DATABASE_URL` on the
  Render service to a Neon Postgres connection string (free tier:
  neon.tech → new project → copy the connection string → Render service →
  Environment → add `DATABASE_URL`). Tables are created automatically.
  Without it the server runs in-memory and logs a loud warning — accounts
  then reset on every restart/redeploy. Never commit the connection string
  to this repo.

## Repository layout

```
www/            Standalone game client (index.html, vendor/three.min.js, manifest.json, sw.js, icons/)
server/         Node.js WebSocket server (deploy this folder to Render)
package.json    Capacitor wrapper dependencies
capacitor.config.json
.github/workflows/build-apk.yml    Automated Android APK build
.github/workflows/deploy-web.yml   Automated GitHub Pages deploy
render.yaml     Optional Render Blueprint
```

## Local development

```bash
# Server (in-memory accounts unless DATABASE_URL is set)
cd server && npm install && npm start        # http://localhost:8080/ , /health
# Permanent accounts locally:
DATABASE_URL=postgres://… npm start

# Client: open www/index.html in a browser, or serve the folder:
npx serve www
```

To test multiplayer locally, temporarily set `SERVER_URL` to
`ws://localhost:8080` in `www/index.html` (don't commit that change).
