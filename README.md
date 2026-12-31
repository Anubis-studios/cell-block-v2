# Cell Block V2 — Unified Cross-Platform Build

One game, one public server, three platforms:

| Platform | How it runs | Source |
| --- | --- | --- |
| Web | GitHub Pages (HTTPS) | `www/` |
| Windows | Installable PWA from Edge/Chrome (standalone window, no browser bar) | `www/` + `manifest.json` + `sw.js` |
| Android | Capacitor APK built by GitHub Actions | `www/` wrapped by Capacitor |
| Multiplayer server | Node.js + `ws` WebSocket server on Render | `server/` |

The client is fully self-contained (no CDNs, no portal wrappers), so it plays
offline in the Android WebView and as an installed PWA. When the server URL is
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

- **Controls:** virtual joystick (touch), WASD/arrow keys, drag to pan the
  camera (double-tap to re-centre), contextual action button in each zone.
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
- **Save data:** progression (name, Prisoner ID, level, cash, bank, cell
  comfort, inventory, records) is stored in `localStorage` on each device,
  with a save-code export/import in the in-game menu for moving between
  devices. The server holds live presence only (who is online and where),
  not accounts.

## Honest limitations

- **Free Render tier sleeps:** after ~15 minutes idle the server spins down;
  the first connection afterwards can take up to a minute to wake. The
  client shows "Reconnecting…" and retries with backoff, so just wait.
- **Debug APK:** the CI-built APK is a debug-signed sideload build for your
  own phone/testing. It is not a Play Store release build (that needs a
  release signing key and an AAB).
- **No server-side accounts yet:** anyone with the link can join under any
  name; progression lives on the device. Server-validated accounts/economy
  are a later step if the game grows.

## Repository layout

```
www/            Standalone game client (index.html, manifest.json, sw.js, icons/)
server/         Node.js WebSocket server (deploy this folder to Render)
package.json    Capacitor wrapper dependencies
capacitor.config.json
.github/workflows/build-apk.yml    Automated Android APK build
.github/workflows/deploy-web.yml   Automated GitHub Pages deploy
render.yaml     Optional Render Blueprint
```

## Local development

```bash
# Server
cd server && npm install && npm start        # http://localhost:8080/ , /health

# Client: open www/index.html in a browser, or serve the folder:
npx serve www
```

To test multiplayer locally, temporarily set `SERVER_URL` to
`ws://localhost:8080` in `www/index.html` (don't commit that change).
