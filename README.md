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
2. **Add photos**: drag-select a batch (200–300 works; the iPhone picker struggles with more).
   Repeat as many times as you like. Each batch is compared with what's already kept, and the
   1,000 most varied of everything you've added stay (look-alikes like bursts are skipped).
   Sending the same photo twice is harmless: repeats (also re-saved or shrunk copies) are
   skipped when you add them, and any already saved are removed when the app opens. A
   must-include photo wins over an ordinary copy of it.
   A full library takes roughly 200 MB on the phone.
   - **Add must-include photos** (up to 12), e.g. you with a friend who'll be watching.
     They sit at the tip of the nose in the face.
   - **Set joke photo**: a photo with a tiny person in it; it sits bottom-right, for the
     "that's him walking" gag.
3. Type a name in **Type a name to test** to check the mosaic, then pinch out.
4. Check **Listening** says "Listening" and that names you say show up in the log.

## Performer controls
- Tap the screen once after opening: starts the mic and keeps the screen awake.
- **Ready signal = the last date under "Library"** (scrolled to the bottom, the newest photos):
  today = face ready; yesterday = listening, no name yet; 2 days ago = mic off, no name.
- When it catches a name it builds the face and switches the mic off, so the orange dot is
  gone before you lift the phone. To listen again: tap the bottom-left button, settings → Start listening, or close and
  reopen the app.
- Press and hold **Library**: the date line shows the name it heard. Keep holding 2 s: settings.
- Backup: tap the search button, type the name, press Search.
- Pinch out: each step morphs into the next with your fingers. The step before the face shows
  the face's own photos (in the same places), so the last pinch just colours them in and keeps
  zooming out until the whole face shows. You can stop halfway. Pinch in on the face to
  magnify it: the same photos just get bigger (up to normal-grid size), nothing swaps.
- Tap a photo to open it (grows from its thumbnail); swipe down to close it. On the face,
  tap the tip of the nose to open your must-include photo.
- **Next person:** tap the bottom-left button (the blue stack). It bounces like normal, and the
  face is gone: the library is back to 5 across, pinching snaps between 3/5/9/… again, and the
  mic listens for the next name (the date tell shows yesterday). Tapping photos never resets.
- **Mic cut out?** The date tell shows the real state: 2 days ago = mic not running. Touch the
  screen anywhere and it restarts. It also restarts itself when the iPhone stops it.
- Press and hold an open photo: remove it from the app (for photos that are too easy to
  spot). Your real camera roll isn't touched.
- Names: typos are corrected ("Zendya" → Zendaya), and when several people share a name it
  picks the one people are reading about most lately, leaning towards younger stars.
- Every button responds like Photos (Years/Months/All slide, Select ↔ Cancel, filter menu),
  but they don't change the library.
- **Face strength** (settings): how strongly the tiles take on the face's colours. Default 40%
  looks like a real photo mosaic; higher is sharper but starts to look too perfect.
  The strength isn't even: it is strongest on the features (eyes, brows, nose, mouth, jaw),
  lighter on flat skin and lightest on background and clothes, so those tiles keep more of
  their own colours and blend in while the face stays recognisable.
- No photo, or look-alike of it, repeats within 60% of the library size in grid positions.

## Known limits
- The home-screen icon only changes if you remove the app and add it again, which also
  deletes the photos saved in it (you'd add them again).
- Needs internet during the show (name lookup and photo come from Wikipedia).
- iPhone shows an orange microphone dot while listening; it can't be hidden, which is why
  the mic switches itself off once it has the name.
- The last person heard wins. Avoid naming celebrities in your own patter after theirs.
- Black-and-white (or sepia) Wikipedia photos are swapped for a colour photo of them from
  Wikipedia or Wikimedia Commons when there is one (adds about a second).
- Photo quality depends on the person's Wikipedia photo: most are clean portraits,
  some are distant or side-on and give a weaker face.
