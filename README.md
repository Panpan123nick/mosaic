# Mosaic: celebrity photo-mosaic prop (PWA)

A fake Photos library. The spectator names any celebrity out loud, the app hears it,
finds their photo, and quietly rearranges the camera roll so that pinching all the way
out turns the thumbnails into that person's face.

Plain HTML/CSS/JS, no build step. Files: `index.html`, `style.css`, `app.js`,
`sw.js`, `manifest.webmanifest`, `icon-*.png`.

## Run locally
    python3 serve.py
Live: https://panpan123nick.github.io/mosaic/ — open http://localhost:8000 for local edits. The microphone only works over HTTPS (or localhost),
so for the iPhone it has to be hosted (below).

## Host free on GitHub Pages
Same as the Bell app: put these files in the root of a public repo (e.g. `mosaic`),
Settings → Pages → deploy from `main`, root. Then on the iPhone open
`https://<user>.github.io/mosaic/` in Safari → Share → Add to Home Screen.

## First-time setup on the phone
1. Open the app, hold **Library** for 2 seconds → settings.
2. **Add photos from camera roll**: pick 150–400 of your own photos (more = better
   colour matching). Optionally set a **joke photo** (it sits bottom-right, for the
   "that's him walking" gag).
3. Type a name in **Type a name to test** to check the mosaic, then pinch out.
4. Check **Listening** says "Listening" and that names you say show up in the log.

## Performer controls
- Tap the screen once after opening: starts the mic and keeps the screen awake.
- Subtitle "… Items" = listening. "… Photos" = mic off or failed.
- The count goes up by one when the mosaic for the latest name is ready.
- Press and hold **Library**: the subtitle shows the name it heard. Keep holding 2 s: settings.
- Backup: tap the search button, type the name, press Search.
- Pinch out to the smallest tiles: the face appears. A small pinch-in on the face
  magnifies it (the face stays); pinch further to go back to normal.

## Known limits
- Needs internet during the show (name lookup and photo come from Wikipedia).
- iPhone shows an orange microphone dot at the top while listening.
- The last person heard wins. Avoid naming celebrities in your own patter after theirs.
- Photo quality depends on the person's Wikipedia photo: most are clean portraits,
  some are distant or side-on and give a weaker face.
