(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Settings ----------
  const KEY = 'mosaic.settings.v1';
  const DEFAULTS = { maxCols: 50, tint: 0.4, seed: (Math.random() * 1e9) | 0, v: 3 };
  let settings = { ...DEFAULTS }, saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); settings = { ...DEFAULTS, ...saved }; } catch (_) {}
  const saveSettings = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (_) {} };
  // One-time updates to new defaults for settings saved by older versions.
  if (saved.maxCols && !(saved.v >= 2)) settings.maxCols = DEFAULTS.maxCols; // sharper face
  if (saved.tint && !(saved.v >= 3)) settings.tint = DEFAULTS.tint;          // subtler, more "real" face
  settings.v = DEFAULTS.v;
  saveSettings(); // keeps the random seed, so the library looks the same every launch

  function rng(seed) { // mulberry32
    return () => {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---------- Photo store (IndexedDB) ----------
  // Each record: { id, mini: Blob (96px square), thumb: Blob (400px square), full: Blob (≤1080px), avg: [r,g,b],
  //   kind: 'auto' (picked for colour), 'pinned' (must-include, sits at the nose) or 'joke' }
  const THUMB = 400, FULL = 1080, AUTO_KEEP = 1000, MAX_PINNED = 12;
  let dbp = null;
  function db() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('mosaic', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id', autoIncrement: true });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction('photos', mode);
      const out = fn(t.objectStore('photos'));
      t.oncomplete = () => res(out && out.result);
      t.onerror = () => rej(t.error);
    });
  }
  const dbAll = () => tx('readonly', (s) => s.getAll());
  const dbPut = (rec) => tx('readwrite', (s) => s.put(rec));
  const dbDel = (id) => tx('readwrite', (s) => s.delete(id));
  const dbGet = (id) => tx('readonly', (s) => s.get(id));
  const dbClear = () => tx('readwrite', (s) => s.clear());

  function loadImg(src, cors) {
    return new Promise((res, rej) => {
      const im = new Image();
      if (cors) im.crossOrigin = 'anonymous';
      im.onload = () => res(im);
      im.onerror = () => rej(new Error('image failed: ' + src));
      im.src = src;
    });
  }
  const canvasBlob = (c, q = 0.85) => new Promise((res) => c.toBlob(res, 'image/jpeg', q));

  function averageColor(src) {
    const c = document.createElement('canvas');
    c.width = c.height = 12;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, 0, 0, 12, 12);
    const d = g.getImageData(0, 0, 12, 12).data;
    let r = 0, gg = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; }
    const n = d.length / 4;
    return [r / n, gg / n, b / n];
  }

  // 64-bit "difference hash" of a picture: near-identical photos (bursts, the same shot
  // saved twice) get nearly the same bits. Returned as two 32-bit numbers.
  function dHash(src, sx = 0, sy = 0, sw, sh) {
    const c = document.createElement('canvas');
    c.width = 9; c.height = 8;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, sx, sy, sw || src.naturalWidth || src.width, sh || src.naturalHeight || src.height, 0, 0, 9, 8);
    const d = g.getImageData(0, 0, 9, 8).data;
    const lum = (i) => 0.3 * d[i * 4] + 0.59 * d[i * 4 + 1] + 0.11 * d[i * 4 + 2];
    const h = [0, 0];
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const bit = y * 8 + x;
      if (lum(y * 9 + x) > lum(y * 9 + x + 1)) h[bit >> 5] |= 1 << (bit & 31);
    }
    return h;
  }
  const bits = (v) => { v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); return (((v + (v >>> 4)) & 0xF0F0F0F) * 0x1010101) >>> 24; };
  const lookAlike = (a, b, limit = 8) => bits(a[0] ^ b[0]) + bits(a[1] ^ b[1]) <= limit;

  function miniCanvas(src) {
    const c = document.createElement('canvas');
    c.width = c.height = ATLAS;
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, ATLAS, ATLAS);
    return c;
  }

  async function blobToRecord(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const im = await loadImg(url);
      const w = im.naturalWidth, h = im.naturalHeight, s = Math.min(w, h);
      const tc = document.createElement('canvas');
      tc.width = tc.height = THUMB;
      tc.getContext('2d').drawImage(im, (w - s) / 2, (h - s) / 2, s, s, 0, 0, THUMB, THUMB);
      const f = Math.min(1, FULL / Math.max(w, h));
      const fc = document.createElement('canvas');
      fc.width = Math.round(w * f); fc.height = Math.round(h * f);
      fc.getContext('2d').drawImage(im, 0, 0, fc.width, fc.height);
      return { mini: await canvasBlob(miniCanvas(tc)), thumb: await canvasBlob(tc), full: await canvasBlob(fc), avg: averageColor(tc) };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Colour signature of a square region of a picture: average colour, how busy it is
  // (0 = flat, 1 = very busy), its look-alike hash and a 12×12 brightness grid (for spotting copies).
  function signature(src, sx, sy, sw, sh) {
    const c = document.createElement('canvas');
    c.width = c.height = 12;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, sx, sy, sw, sh, 0, 0, 12, 12);
    const d = g.getImageData(0, 0, 12, 12).data;
    let r = 0, gg = 0, b = 0, l2 = 0;
    const grid = new Uint8Array(144);
    for (let i = 0; i < d.length; i += 4) {
      r += d[i]; gg += d[i + 1]; b += d[i + 2];
      const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
      l2 += l * l;
      grid[i >> 2] = l;
    }
    const n = d.length / 4;
    const avg = [r / n, gg / n, b / n], lum = 0.3 * avg[0] + 0.59 * avg[1] + 0.11 * avg[2];
    return { avg, grid, hash: dHash(src, sx, sy, sw, sh), busy: clamp(Math.sqrt(Math.max(0, l2 / n - lum * lum)) / 70, 0, 1) };
  }

  // Quick look at one photo file, without keeping it.
  async function scanPhoto(file) {
    let src;
    // Width only, so the aspect ratio is kept; big enough to crop a 96px square from.
    try { src = await createImageBitmap(file, { resizeWidth: 256, resizeQuality: 'medium' }); }
    catch (_) {
      const url = URL.createObjectURL(file);
      try { src = await loadImg(url); } finally { URL.revokeObjectURL(url); }
    }
    // Same centre square at the same size as the saved photos' small copies, so the
    // look-alike check recognises a photo that is already in the library.
    const w = src.naturalWidth || src.width, h = src.naturalHeight || src.height, m = Math.min(w, h);
    const sq = document.createElement('canvas');
    sq.width = sq.height = ATLAS;
    const g = sq.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, (w - m) / 2, (h - m) / 2, m, m, 0, 0, ATLAS, ATLAS);
    if (src.close) src.close();
    return signature(sq, 0, 0, ATLAS, ATLAS);
  }

  function toLab([r, g, b]) {
    const f = (v) => { v /= 255; return v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92; };
    const R = f(r), G = f(g), B = f(b);
    const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047, y = R * 0.2126 + G * 0.7152 + B * 0.0722, z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const h = (t) => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
    return [116 * h(y) - 16, 500 * (h(x) - h(y)), 200 * (h(y) - h(z))];
  }

  // Pick `keep` photos that cover the widest spread of colours and brightness (farthest-point
  // sampling in Lab). Busy photos count as a bit closer to the rest, so calmer ones win ties:
  // they read better as single "pixels" of the face.
  function pickDiverse(scans, keep) {
    const lab = scans.map((s) => toLab(s.avg));
    const dist = (a, b) => Math.hypot((a[0] - b[0]) * 1.5, a[1] - b[1], a[2] - b[2]);
    const near = new Float64Array(scans.length).fill(Infinity);
    const chosen = [];
    let next = 0; // start from the darkest photo
    lab.forEach((l, i) => { if (l[0] < lab[next][0]) next = i; });
    while (chosen.length < keep) {
      chosen.push(next);
      near[next] = -1;
      // drop look-alikes of the one just kept (burst shots, duplicates)
      for (let i = 0; i < lab.length; i++) if (near[i] >= 0 && lookAlike(scans[i].hash, scans[next].hash)) near[i] = -1;
      let best = -1, bestScore = -1;
      for (let i = 0; i < lab.length; i++) {
        if (near[i] < 0) continue;
        near[i] = Math.min(near[i], dist(lab[i], lab[next]));
        const score = near[i] * (1 - 0.35 * scans[i].busy);
        if (score > bestScore) { bestScore = score; best = i; }
      }
      if (best < 0) break;
      next = best;
    }
    return chosen;
  }

  // ---------- Library in memory ----------
  // photos[i] = { img (thumb), avg, full (Blob or url), ax, ay (atlas slot) }
  const ATLAS = 96, ATLAS_COLS = 32; // 1,024 photos fit in 3072×3072
  let photos = [];
  let atlas = null;
  let jokeIndex = -1;
  let pinned = [];   // photo indices of must-include photos
  let groupCount = 0; // number of distinct-looking photos

  // 400px thumbnails for big tiles, loaded on demand; only the most recent 150 are kept,
  // so a 1,000-photo library doesn't exhaust the iPhone's memory.
  const thumbsLoaded = new Map(); // photo → true, oldest first
  function thumbFor(p) {
    if (!p.thumb) return p.img; // placeholder colours
    if (p.img) {
      thumbsLoaded.delete(p); thumbsLoaded.set(p, true);
      return p.img.complete ? p.img : null;
    }
    p.url = URL.createObjectURL(p.thumb);
    p.img = new Image();
    p.img.onload = requestDraw;
    p.img.onerror = async () => { // stored picture went stale (iPhone): read it again once
      if (p.reread || p.id === undefined) return;
      p.reread = true;
      const rec = await dbGet(p.id).catch(() => null);
      if (rec) { p.thumb = rec.thumb; p.full = rec.full; }
      if (p.url) URL.revokeObjectURL(p.url);
      thumbsLoaded.delete(p); p.img = null; p.url = null;
      requestDraw();
    };
    p.img.src = p.url;
    thumbsLoaded.set(p, true);
    if (thumbsLoaded.size > 150) {
      const old = thumbsLoaded.keys().next().value;
      thumbsLoaded.delete(old);
      URL.revokeObjectURL(old.url);
      old.img = null; old.url = null;
    }
    return null;
  }

  function placeholderPhotos(n) {
    // Used only until real photos are loaded, so the app still runs.
    const r = rng(7), list = [];
    for (let i = 0; i < n; i++) {
      const c = document.createElement('canvas');
      c.width = c.height = 200;
      const g = c.getContext('2d');
      const h = r() * 360, l = 25 + r() * 50;
      const gr = g.createLinearGradient(0, 0, 200 * r(), 200);
      gr.addColorStop(0, `hsl(${h} ${30 + r() * 50}% ${l}%)`);
      gr.addColorStop(1, `hsl(${(h + 40 + r() * 80) % 360} ${30 + r() * 50}% ${20 + r() * 60}%)`);
      g.fillStyle = gr; g.fillRect(0, 0, 200, 200);
      for (let k = 0; k < 5; k++) {
        g.fillStyle = `hsla(${r() * 360} 60% ${30 + r() * 60}% / .5)`;
        g.beginPath(); g.arc(r() * 200, r() * 200, 10 + r() * 60, 0, 7); g.fill();
      }
      list.push({ img: c, avg: averageColor(c), full: c.toDataURL('image/jpeg', .8) });
    }
    return list;
  }

  // Copies of one photo (sent twice, or re-saved) have the same colour and nearly the same
  // brightness grid. The look-alike hash is too jumpy for this: a photo read straight from
  // the picker and the same photo read back from storage can differ by 10+ bits.
  const sameColour = (a, b, limit = 24) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < limit;
  function gridDiff(a, b) {
    let s = 0;
    for (let i = 0; i < 144; i++) s += Math.abs(a[i] - b[i]);
    return s / 144;
  }
  const COPY_DIFF = 4; // average brightness difference (0-255): copies measure ~1, different photos 25+
  const isCopy = (a, b) => sameColour(a.avg, b.avg, 18) && gridDiff(a.grid, b.grid) < COPY_DIFF;
  let copiesRemoved = 0;

  // Which saved photos are extra copies: must-include beats the joke photo beats the rest,
  // then the one added first stays.
  function findCopies(list) {
    const rank = { pinned: 0, joke: 1, auto: 2 };
    const order = list.filter((p) => p.id !== undefined).sort((a, b) => (rank[a.kind] ?? 2) - (rank[b.kind] ?? 2) || a.id - b.id);
    const keep = [], drop = [];
    for (const p of order) (keep.some((q) => isCopy(p, q)) ? drop : keep).push(p);
    return drop;
  }

  async function loadLibrary() {
    let recs = [];
    try { recs = await dbAll(); } catch (_) {}
    for (const p of photos) if (p.url) URL.revokeObjectURL(p.url);
    thumbsLoaded.clear();
    const list = [];
    jokeIndex = -1;
    // Only the small copies are decoded now; the 400px thumbnails load when they're on screen.
    await Promise.all(recs.map(async (rec) => {
      try {
        if (!rec.mini) { // saved before small copies existed: make one once
          const tu = URL.createObjectURL(rec.thumb);
          try { rec.mini = await canvasBlob(miniCanvas(await loadImg(tu))); } finally { URL.revokeObjectURL(tu); }
          dbPut(rec).catch(() => {});
        }
        const url = URL.createObjectURL(rec.mini);
        try {
          const mini = await loadImg(url);
          list.push({ id: rec.id, mini, img: null, thumb: rec.thumb, avg: rec.avg, full: rec.full, kind: rec.kind || (rec.joke ? 'joke' : 'auto') });
        } finally { URL.revokeObjectURL(url); }
      } catch (_) {}
    }));
    list.sort((a, b) => a.id - b.id);
    photos = list.length ? list : placeholderPhotos(80);
    jokeIndex = photos.findIndex((p) => p.kind === 'joke');
    pinned = photos.map((p, i) => (p.kind === 'pinned' ? i : -1)).filter((i) => i >= 0);
    // Small copies of every photo in one canvas, for drawing tiny tiles fast.
    atlas = document.createElement('canvas');
    atlas.width = ATLAS * ATLAS_COLS;
    atlas.height = ATLAS * Math.ceil(photos.length / ATLAS_COLS);
    const g = atlas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    photos.forEach((p, i) => {
      p.ax = (i % ATLAS_COLS) * ATLAS;
      p.ay = Math.floor(i / ATLAS_COLS) * ATLAS;
      const src = p.mini || p.img;
      const s = src.naturalWidth || src.width, t = src.naturalHeight || src.height, m = Math.min(s, t);
      g.drawImage(src, (s - m) / 2, (t - m) / 2, m, m, p.ax, p.ay, ATLAS, ATLAS);
      p.mini = null;
    });
    // Look-alike photos share a group; spacing rules treat a group as one photo.
    photos.forEach((p) => { const sig = signature(atlas, p.ax, p.ay, ATLAS, ATLAS); p.hash = sig.hash; p.grid = sig.grid; p.busy = sig.busy; });
    // The same photo added twice is kept once; drop the extra copies and load again.
    const copies = findCopies(photos);
    let deleted = 0;
    for (const p of copies) await dbDel(p.id).then(() => deleted++, () => {});
    if (deleted) { copiesRemoved += deleted; return loadLibrary(); }
    const hashes = photos.map((p) => p.hash);
    const root = photos.map((_, i) => i);
    const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
    for (let i = 0; i < photos.length; i++)
      for (let j = i + 1; j < photos.length; j++)
        if (lookAlike(hashes[i], hashes[j])) root[find(j)] = find(i);
    const ids = new Map();
    photos.forEach((p, i) => { const r = find(i); if (!ids.has(r)) ids.set(r, ids.size); p.group = ids.get(r); });
    groupCount = ids.size;
    // About one in eight photos shows a video length, like a real camera roll.
    const vr = rng(settings.seed ^ 0x5bd1);
    photos.forEach((p) => {
      p.video = null;
      if (p.kind === 'auto' && vr() < 0.13) {
        const sec = vr() < 0.75 ? 2 + Math.floor(vr() * 40) : 40 + Math.floor(vr() * 100);
        p.video = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
      }
    });
    libInfo();
  }

  // ---------- Layout ----------
  const canvas = $('#grid');
  const ctx = canvas.getContext('2d');
  let W = 0, H = 0, dpr = 1, topInset = 0, bottomInset = 0;
  let levels = [];          // [{ cols, t }] t = tile size in CSS px
  let maxLevel = 0;
  let mosaicRows = 0, N = 0;
  let assign = new Int32Array(0);   // cell → photo index
  let grade = [];                   // face cell → { mul, scr } colour grade, or null
  let daysAgo = new Int32Array(0);  // position → how many days before the newest photo it was "taken"
  let faceCache = null;             // the finished face, drawn once (see faceImage)
  let target = null;                // { name, desc, src, image }
  let overlay = null;               // the face at high resolution, laid faintly over the mosaic
  let noseIndex = -1;               // grid cell at the tip of the nose
  // The level before the face shows the face's own photos, bigger, in the same arrangement,
  // so pinching out from it swaps nothing: { level, photo: Map, dr, dc, start }.
  let bridge = null;
  let ready = false;

  function safeInsets() {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom);visibility:hidden';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const out = [parseFloat(cs.paddingTop) || 0, parseFloat(cs.paddingBottom) || 0];
    probe.remove();
    return out;
  }

  function measure() {
    // The canvas's real on-screen size, not window.innerHeight: in an iPhone home-screen app
    // the two can differ (status bar area), which would stretch the drawing and make taps land
    // on the wrong photo.
    const box = canvas.getBoundingClientRect();
    W = box.width || window.innerWidth; H = box.height || window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const [st, sb] = safeInsets();
    topInset = st + 92;
    bottomInset = sb + 62; // last row sits just above the floating bottom bar
    // The step before the face is a smooth zoom (see settle), not another reflow.
    const cols = [3, 5, 9, 15].filter((c) => c < settings.maxCols / 2.5);
    cols.push(settings.maxCols);
    levels = cols.map((c) => ({ cols: c, t: W / c }));
    maxLevel = levels.length - 1;
  }

  const START = 1; // level Photos opens at: 5 across
  const neededRows = () => Math.ceil((H - bottomInset) / levels[maxLevel].t) + 1;

  function buildCells() {
    mosaicRows = neededRows();
    const extraRows = Math.ceil(mosaicRows * 0.6);
    N = settings.maxCols * (mosaicRows + extraRows);
    assign = new Int32Array(N);
    grade = new Array(N).fill(null);
    faceCache = null;
    // No photo (or look-alike) repeats within WIN positions, so you never see a duplicate nearby.
    const r = rng(settings.seed), P = photos.length, win = repeatWindow(), skip = reservedGroups();
    const last = new Float64Array(groupCount).fill(-Infinity);
    skip.forEach((g) => { last[g] = Infinity; }); // never "free" again
    for (let i = 0; i < N; i++) {
      let p, tries = 0;
      do { p = Math.floor(r() * P); } while (i - last[photos[p].group] <= win && ++tries < 60);
      if (tries >= 60) { // fall back to the photo whose group was used longest ago
        p = -1;
        for (let q = 0; q < P; q++) if (!skip.has(photos[q].group) && (p < 0 || last[photos[q].group] < last[photos[p].group])) p = q;
      }
      assign[i] = p;
      last[photos[p].group] = i;
    }
    if (jokeIndex >= 0) assign[N - 1] = jokeIndex;
    // Days ago for every position, newest last: a few photos a day, with quiet days in between.
    daysAgo = new Int32Array(N);
    const dr = rng(settings.seed ^ 0x2c1b);
    for (let i = N - 1, d = 0, left = 1 + Math.floor(dr() * 9); i >= 0; i--) {
      daysAgo[i] = d;
      if (--left <= 0) { d += 1 + (dr() < 0.35 ? Math.floor(dr() * 4) : 0); left = 1 + Math.floor(dr() * (dr() < 0.2 ? 25 : 9)); }
    }
    ready = false;
    bridge = null;
    if (target) { buildMosaic(target.image, target.face); ready = true; }
    updateSubtitle();
  }

  // Must-include and joke photos only appear at their own spots, never placed automatically.
  function reservedGroups() {
    const g = new Set([...pinned, jokeIndex].filter((i) => i >= 0).map((i) => photos[i].group));
    return g.size < groupCount ? g : new Set(); // tiny library: don't reserve everything
  }
  // Minimum gap (in grid positions) between two uses of the same-looking photo: 60% of the
  // library, so 1,000 photos = 600 positions (12 rows even at the smallest tiles).
  const repeatWindow = () => Math.max(1, Math.floor(groupCount * 0.6));
  const rowsOf = (li) => Math.ceil(N / levels[li].cols);
  const contentH = (li) => topInset + rowsOf(li) * levels[li].t + bottomInset;
  const minTy = (li) => Math.min(0, H - contentH(li));

  // ---------- Mosaic ----------
  function buildMosaic(image, face) {
    const C = settings.maxCols, R = mosaicRows, start = N - C * R;
    // A blurred copy fills the frame first, so any edge the photo doesn't reach blends in.
    const S = 12; // pixels per cell in the high-resolution face
    const big = document.createElement('canvas');
    big.width = C * S; big.height = R * S;
    const bg = big.getContext('2d');
    const BW = big.width, BH = big.height, iw = image.naturalWidth, ih = image.naturalHeight;
    bg.imageSmoothingQuality = 'high';
    const sc = Math.max(BW / iw, BH / ih) * 1.1;
    bg.filter = 'blur(' + Math.round(BW / 14) + 'px) brightness(.8)';
    bg.drawImage(image, (BW - iw * sc) / 2, (BH - ih * sc) / 2, iw * sc, ih * sc);
    bg.filter = 'contrast(1.12) saturate(1.1)';
    let nose = [C / 2, R * 0.4]; // cell where the must-include photos go
    let faceCell = null;          // the face as an ellipse, in cells
    if (face) {
      // Head and shoulders: the frame is ~2.2 face-widths wide, face centre at 34% from the top,
      // shrunk and shifted to stay inside the photo so no hard photo edge shows.
      const cw = Math.min(face.width * 2.2, iw, ih * BW / BH), ch = cw * BH / BW;
      const x0 = clamp(face.originX + face.width / 2 - cw / 2, 0, iw - cw);
      const y0 = clamp(face.originY + face.height / 2 - ch * 0.34, 0, ih - ch);
      const s = BW / cw;
      bg.drawImage(image, -x0 * s, -y0 * s, iw * s, ih * s);
      nose = [(face.originX + face.width / 2 - x0) * s / S, (face.originY + face.height * 0.62 - y0) * s / S];
      faceCell = { x: nose[0], y: (face.originY + face.height * 0.45 - y0) * s / S, rx: face.width * 0.62 * s / S, ry: face.height * 0.78 * s / S };
    } else {
      // No face found: fill the width (or ~62% of the height), a little above centre.
      const s = Math.max(BW / iw, 0.62 * BH / ih);
      const dw = iw * s, dh = ih * s;
      bg.drawImage(image, (BW - dw) / 2, Math.max(0, BH * 0.44 - dh / 2), dw, dh);
    }
    overlay = big;
    noseIndex = start + clamp(Math.round(nose[1]), 0, R - 1) * C + clamp(Math.round(nose[0]), 0, C - 1);
    // Average colour per cell, in two steps so every pixel counts.
    const half = document.createElement('canvas');
    half.width = C * 3; half.height = R * 3;
    const hg = half.getContext('2d');
    hg.imageSmoothingQuality = 'high';
    hg.drawImage(big, 0, 0, half.width, half.height);
    const small = document.createElement('canvas');
    small.width = C; small.height = R;
    const sg = small.getContext('2d', { willReadFrequently: true });
    sg.imageSmoothingQuality = 'high';
    sg.drawImage(half, 0, 0, C, R);
    const px = sg.getImageData(0, 0, C, R).data;
    const weight = faceWeights(px, C, R, faceCell);
    // The faint face overlay follows the same weights: clear on the features, faint elsewhere.
    const mask = document.createElement('canvas');
    mask.width = C; mask.height = R;
    const mg = mask.getContext('2d'), md = mg.createImageData(C, R);
    for (let k = 0; k < C * R; k++) md.data[k * 4 + 3] = Math.round(255 * weight[k] / W_MAX);
    mg.putImageData(md, 0, 0);
    bg.filter = 'none';
    bg.globalCompositeOperation = 'destination-in';
    bg.drawImage(mask, 0, 0, BW, BH);
    bg.globalCompositeOperation = 'source-over';

    // Closest average colour, but never a photo used within the last WIN positions:
    // the colour wash fixes the rest, and no duplicates show up when zoomed in.
    const P = photos.length, win = repeatWindow(), skip = reservedGroups();
    const last = new Float64Array(groupCount).fill(-Infinity);
    for (let i = Math.max(0, start - win); i < start; i++) last[photos[assign[i]].group] = i;
    skip.forEach((g) => { last[g] = Infinity; });
    for (let k = 0; k < C * R; k++) {
      const i = start + k;
      const r = px[k * 4], g = px[k * 4 + 1], b = px[k * 4 + 2];
      const rm = (r + 128) / 256; // "redmean" colour distance
      let pick = -1, bestD = Infinity;
      for (let p = 0; p < P; p++) {
        if (i - last[photos[p].group] <= win) continue;
        const a = photos[p].avg;
        const dr = r - a[0], dg = g - a[1], db = b - a[2];
        const d = (2 + rm) * dr * dr + 4 * dg * dg + (3 - rm) * db * db;
        if (d < bestD) { bestD = d; pick = p; }
      }
      if (pick < 0) pick = assign[i];
      assign[i] = pick;
      last[photos[pick].group] = i;
    }
    // Must-include photos: tip of the nose first, then spaced out around it.
    const SPOTS = [[0, 0], [-2, -1], [2, -1], [0, 2], [-3, 2], [3, 2], [-2, -4], [2, -4], [0, -3], [-4, 0], [4, 0], [0, 4]];
    pinned.forEach((p, j) => {
      const col = clamp(Math.round(nose[0] + SPOTS[j][0]), 0, C - 1), row = clamp(Math.round(nose[1] + SPOTS[j][1]), 0, R - 1);
      assign[start + row * C + col] = p;
    });
    if (jokeIndex >= 0) assign[N - 1] = jokeIndex;
    // Colour grade per cell: multiply darkens channels that are too bright, screen lifts the
    // ones too dark, so the tile's average lands on the face's colour while the photo keeps
    // its own contrast (unlike a flat colour wash, which looks like tinted glass).
    for (let k = 0; k < C * R; k++) {
      const i = start + k, m = photos[assign[i]].avg, mul = [], scr = [];
      for (let ch = 0; ch < 3; ch++) {
        const t = px[k * 4 + ch] / 255, a = clamp(m[ch] / 255, 0.02, 0.98);
        mul.push(Math.round(255 * Math.min(1, t / a)));
        scr.push(Math.round(255 * (t > a ? 1 - (1 - t) / (1 - a) : 0)));
      }
      grade[i] = { mul: `rgb(${mul})`, scr: `rgb(${scr})`, w: weight[k] };
    }
    faceCache = null;
    buildBridge(start, C, R);
    requestDraw();
  }

  // How strongly each cell takes on the face (1 = the Face strength setting, up to W_MAX).
  // People recognise a face by its features, so the strength goes there: most on the eyes,
  // brows, nose, mouth and jaw (where brightness changes fast), less on flat skin, least on
  // background and clothes, whose tiles then keep more of their own colours and blend in.
  const W_MAX = 1.3;
  function faceWeights(px, C, R, fc) {
    const lum = new Float32Array(C * R);
    for (let k = 0; k < C * R; k++) lum[k] = 0.3 * px[k * 4] + 0.59 * px[k * 4 + 1] + 0.11 * px[k * 4 + 2];
    const at = (a, x, y) => a[clamp(y, 0, R - 1) * C + clamp(x, 0, C - 1)];
    const grad = new Float32Array(C * R), det = new Float32Array(C * R);
    for (let y = 0; y < R; y++) for (let x = 0; x < C; x++)
      grad[y * C + x] = Math.hypot(at(lum, x + 1, y) - at(lum, x - 1, y), at(lum, x, y + 1) - at(lum, x, y - 1));
    // spread over the neighbours (a feature spans a few cells)
    for (let y = 0; y < R; y++) for (let x = 0; x < C; x++) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) sum += at(grad, x + dx, y + dy);
      det[y * C + x] = sum / 9;
    }
    // the busiest 10% of the picture counts as full detail
    const top = Float32Array.from(det).sort()[Math.floor(C * R * 0.9)] || 1;
    const w = new Float32Array(C * R);
    for (let y = 0; y < R; y++) for (let x = 0; x < C; x++) {
      const k = y * C + x, d = Math.min(1, det[k] / top);
      if (!fc) { w[k] = 0.7 + 0.4 * d; continue; } // no face found: detail only
      const e = Math.hypot((x + 0.5 - fc.x) / fc.rx, (y + 0.5 - fc.y) / fc.ry);
      let f = clamp((1.45 - e) / 0.55, 0, 1);
      f = f * f * (3 - 2 * f); // 1 on the face, fading out around it
      w[k] = 0.45 + 0.3 * d + f * (0.3 + 0.25 * d); // face: 0.75 flat skin – 1.3 features; elsewhere 0.45–0.75
    }
    return w;
  }

  // Copy a window of the face (around the nose) onto the bottom of the level before it:
  // cell (r, c) there shows the photo of face cell (r + dr, c + dc), centred on screen.
  function buildBridge(start, C, R) {
    bridge = null;
    if (maxLevel < 1 || noseIndex < 0) return;
    const LA = maxLevel - 1, A = levels[LA], CA = A.cols, rowsA = rowsOf(LA);
    const centreRow = Math.floor((H / 2 - minTy(LA) - topInset) / A.t);
    const noseR = Math.floor((noseIndex - start) / C), noseC = (noseIndex - start) % C;
    const dc = clamp(noseC - Math.floor(CA / 2), 0, C - CA), dr = noseR - centreRow;
    const photo = new Map();
    // every row of that level that lines up with a row of the face level (the face, and the
    // older photos above it), so zooming out from anywhere near the bottom swaps nothing
    const startRow = start / C;
    for (let r = Math.max(0, -(dr + startRow)); r < Math.min(rowsA, R - dr); r++) {
      for (let c = 0; c < CA; c++) {
        const iA = r * CA + c, br = r + dr;
        if (iA >= N || (iA === N - 1 && jokeIndex >= 0)) continue;
        const iB = start + br * C + c + dc;
        photo.set(iA, assign[iB]);
      }
    }
    bridge = { level: LA, photo, dr, dc, start };
  }
  const photoAt = (li, i) => (bridge && li === bridge.level && bridge.photo.has(i) ? bridge.photo.get(i) : assign[i]);

  // How developed the face is, from its tile size: 0 where the morph into the face starts
  // (so the tiles there look exactly like the level before), 1 from 1.25× zoom down to the
  // whole face. In between it eases in, so the face develops as you pinch out.
  function faceStrength(T) {
    const from = levels[maxLevel - 1] ? levels[maxLevel - 1].t : T, to = levels[maxLevel].t * 1.25;
    const x = clamp(Math.log(from / T) / Math.log(from / to), 0, 1);
    return x * x * (3 - 2 * x);
  }
  // Face strength setting → how far tiles are graded to the face's colours, and how much of
  // the face photo itself shows through (the overlay adds detail a real mosaic couldn't have,
  // so it's kept low: too much looks too good to be true).
  const gradeAmount = () => clamp(settings.tint / 0.6 * 0.82, 0, 1);
  const overlayAmount = () => clamp(settings.tint / 0.6 * 0.12, 0, 0.5);

  // ---------- Drawing ----------
  // View: content point (cx, cy) appears on screen at (cx*k + tx, cy*k + ty).
  const view = { level: 0, k: 1, tx: 0, ty: 0 };
  // While a pinch is between two levels, both are drawn at the same tile size with their
  // grids lined up, and the pinch decides how much of each shows (see morphAt).
  let link = null;   // { j, pa, pb }: content points in levels j and j+1 that sit on the same screen spot
  let anim = null;   // { from, to, t0, dur }
  let fling = null;  // { v } px/ms
  let drawQueued = false;

  function requestDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(frame);
  }

  function frame(now) {
    drawQueued = false;
    let more = false;
    if (anim) {
      const p = clamp((now - anim.t0) / anim.dur, 0, 1), e = 1 - Math.pow(1 - p, 3);
      for (const key of ['k', 'tx', 'ty']) view[key] = anim.from[key] + (anim.to[key] - anim.from[key]) * e;
      if (p >= 1) anim = null; else more = true;
    }
    if (fling) {
      const dt = Math.min(32, now - (fling.last || now));
      fling.last = now;
      view.ty += fling.v * dt;
      fling.v *= Math.pow(0.9975, dt);
      const lo = minTy(view.level);
      if (view.ty > 0 || view.ty < lo) { fling = null; springBack(); }
      else if (Math.abs(fling.v) < 0.02) fling = null;
      else more = true;
    }
    render();
    updateSubtitle(); // the dates follow what's on screen
    if (more) requestDraw();
  }

  function render() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, W, H);
    const z = morphAt();
    if (z) {
      // the smaller-tile level underneath, the bigger-tile level on top fading out
      const o = otherView(), vA = view.level === z.j ? view : o, vB = view.level === z.j ? o : view;
      drawLayer(z.j + 1, vB.k, vB.tx, vB.ty, 1);
      drawLayer(z.j, vA.k, vA.tx, vA.ty, 1 - z.p);
    } else {
      drawLayer(view.level, view.k, view.tx, view.ty, 1);
    }
    ctx.globalAlpha = 1;
  }

  function drawLayer(li, k, tx, ty, alpha, c = ctx, forCache = false) {
    const L = levels[li], cols = L.cols, t = L.t, T = t * k;
    const rows = rowsOf(li);
    const r0 = Math.max(0, Math.floor((-ty / k - topInset) / t));
    const r1 = Math.min(rows - 1, Math.floor(((H - ty) / k - topInset) / t));
    const c0 = Math.max(0, Math.floor(-tx / k / t));
    const c1 = Math.min(cols - 1, Math.floor((W - tx) / k / t));
    const gap = T > 20 ? 2 / 3 : T > 14 ? 1 / dpr : 0; // hairlines, like Photos
    const small = T * dpr < 110;
    const face = li === maxLevel && overlay && target;
    const g = face ? (forCache ? 1 : faceStrength(T)) : 0;
    const faceTop = N / settings.maxCols - mosaicRows; // first row of the face
    // Fully developed face at (nearly) full zoom-out: draw the finished face in one go.
    const cached = face && !forCache && g >= 1 && alpha === 1;
    for (let r = r0; r <= r1; r++) {
      if (cached && r >= faceTop) break;
      const y = (topInset + r * t) * k + ty;
      for (let col = c0; col <= c1; col++) {
        const i = r * cols + col;
        if (i >= N) break;
        const x = col * t * k + tx;
        const p = photos[photoAt(li, i)];
        c.globalAlpha = alpha;
        const im = small ? null : thumbFor(p);
        if (im) c.drawImage(im, x, y, T - gap, T - gap);
        else c.drawImage(atlas, p.ax, p.ay, ATLAS, ATLAS, x, y, T - gap, T - gap);
        if (T >= 56 && p.video) videoLabel(c, p.video, x + T - gap - 5, y + T - gap - 5, alpha);
      }
    }
    if (cached) {
      const fc = faceImage();
      c.globalAlpha = 1;
      c.drawImage(fc, tx, (topInset + faceTop * t) * k + ty, W * k, mosaicRows * t * k);
      return;
    }
    if (!face || g <= 0) return;
    // Colour grade (partial strength = partial alpha, which is exact for multiply and screen).
    const fr0 = Math.max(r0, faceTop);
    for (const [op, key] of [['multiply', 'mul'], ['screen', 'scr']]) {
      c.globalCompositeOperation = op;
      const base = g * gradeAmount() * alpha;
      for (let r = fr0; r <= r1; r++) {
        const y = (topInset + r * t) * k + ty;
        for (let col = c0; col <= c1; col++) {
          const gr = grade[r * cols + col];
          if (!gr) continue;
          c.globalAlpha = Math.min(1, base * gr.w);
          c.fillStyle = gr[key];
          c.fillRect(col * t * k + tx, y, T - gap, T - gap);
        }
      }
    }
    c.globalCompositeOperation = 'source-over';
    c.globalAlpha = Math.min(1, g * overlayAmount() * W_MAX * alpha); // the overlay carries its own weights
    c.drawImage(overlay, tx, (topInset + faceTop * t) * k + ty, cols * t * k, mosaicRows * t * k);
  }

  // Video length in the corner of a tile, like Photos ("0:13").
  function videoLabel(c, text, x, y, alpha) {
    c.globalAlpha = alpha;
    c.font = '600 12.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
    c.textAlign = 'right';
    c.textBaseline = 'alphabetic';
    c.shadowColor = 'rgba(0, 0, 0, .55)';
    c.shadowBlur = 3;
    c.fillStyle = '#fff';
    c.fillText(text, x, y);
    c.shadowBlur = 0;
    c.shadowColor = 'transparent';
  }

  // The whole face at full zoom-out, drawn once into its own canvas: ~5,000 tiles plus two
  // grading passes would be too slow to redraw on every frame of a pinch.
  function faceImage() {
    if (faceCache) return faceCache;
    const t = levels[maxLevel].t, top = topInset + (N / settings.maxCols - mosaicRows) * t;
    const cv = document.createElement('canvas');
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(mosaicRows * t * dpr);
    const c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawLayer(maxLevel, 1, 0, -top, 1, c, true);
    faceCache = cv;
    return cv;
  }

  // Which cell (and where inside it) sits under screen point m in the current view.
  function cellAt(m) {
    const L = levels[view.level];
    const cx = (m.x - view.tx) / view.k, cy = (m.y - view.ty) / view.k;
    const col = clamp(Math.floor(cx / L.t), 0, L.cols - 1);
    const row = clamp(Math.floor((cy - topInset) / L.t), 0, rowsOf(view.level) - 1);
    return { i: Math.min(N - 1, row * L.cols + col), fx: cx / L.t - col, fy: (cy - topInset) / L.t - row };
  }

  // ---------- Morphing between levels ----------
  // Pinching from level j (bigger tiles) towards j+1 (smaller) crossfades between them while
  // the tile size is between `hi` and `lo`. Into the face it starts early and ends with the
  // face still big (the in-between stage), so it grows into view as you keep pinching.
  function zone(j) {
    const A = levels[j], B = levels[j + 1];
    return { hi: A.t, lo: j + 1 === maxLevel ? A.t * 0.7 : B.t * 1.1 };
  }
  const effSize = () => levels[view.level].t * view.k;
  // How far through the morph between j and j+1 a tile size is: 0 = all j, 1 = all j+1.
  const progress = (j, eff) => { const z = zone(j); return clamp((z.hi - eff) / (z.hi - z.lo), 0, 1); };

  // The current morph, if the view is part-way between the two levels of the link.
  function morphAt() {
    if (!link || (view.level !== link.j && view.level !== link.j + 1)) return null;
    const p = progress(link.j, effSize());
    return p > 0 && p < 1 ? { j: link.j, p } : null;
  }

  function cellPoint(li, idx, fx, fy) {
    const L = levels[li];
    return { x: (idx % L.cols + fx) * L.t, y: topInset + (Math.floor(idx / L.cols) + fy) * L.t };
  }

  // Tie levels j and j+1 together at screen point m. Grids line up because both points sit
  // at the same spot inside their cells. Into the face, each cell lines up with the face cell
  // holding the same photo (the bridge).
  function makeLink(j, m) {
    const { i, fx, fy } = cellAt(m);
    if (bridge && bridge.level === j) {
      const CA = levels[j].cols, C = settings.maxCols;
      let iA = -1, iB = -1;
      if (view.level === j) {
        const b = bridge.start + (Math.floor(i / CA) + bridge.dr) * C + (i % CA) + bridge.dc;
        if (b >= 0 && b < N) { iA = i; iB = b; }
      } else if (view.level === j + 1 && i >= bridge.start) {
        const br = Math.floor((i - bridge.start) / C), c = (i - bridge.start) % C - bridge.dc;
        const cand = (br - bridge.dr) * CA + c;
        if (c >= 0 && c < CA && bridge.photo.has(cand)) { iA = cand; iB = i; }
      }
      if (iA >= 0) { link = { j, pa: cellPoint(j, iA, fx, fy), pb: cellPoint(j + 1, iB, fx, fy), bridged: true }; return; }
    }
    // otherwise the same photo index in both levels (reflow), keeping your place
    link = { j, pa: cellPoint(j, i, fx, fy), pb: cellPoint(j + 1, i, fx, fy) };
    // At the end of the library, line the two levels up by their last rows instead, so both
    // stay pinned to the bottom (rows still line up: same tile size, same bottom edge).
    if (atBottom()) { link.pa.y = contentEnd(j); link.pb.y = contentEnd(j + 1); }
    // The smaller-tile level must cover the whole width under the fading one: shift it
    // sideways by whole tiles (keeps the grid lines lined up) if an edge would show.
    if (view.level === j) {
      const o = otherView(), tb = levels[j + 1].t;
      if (o.tx > 0) link.pb.x += Math.ceil(o.tx / (tb * o.k)) * tb;
      else if (o.tx + W * o.k < W) link.pb.x -= Math.ceil((W - o.tx - W * o.k) / (tb * o.k)) * tb;
    } else if (!(bridge && bridge.level === j)) {
      // Zooming in: the bigger-tile level (narrower than the screen at first) comes in
      // centred, shifted by whole tiles, instead of hanging off one side.
      const o = otherView(), ta = levels[j].t, centre = (W - W * Math.min(1, o.k)) / 2;
      link.pa.x += Math.round((o.tx - centre) / (ta * o.k)) * ta;
    }
  }

  // Where the other level of the link sits on screen, given the current view.
  function otherView() {
    const isA = view.level === link.j;
    const cur = levels[view.level], oth = levels[isA ? link.j + 1 : link.j];
    const pc = isA ? link.pa : link.pb, po = isA ? link.pb : link.pa;
    const k = view.k * cur.t / oth.t;
    const o = {
      level: isA ? link.j + 1 : link.j, k,
      tx: pc.x * view.k + view.tx - po.x * k,
      ty: pc.y * view.k + view.ty - po.y * k
    };
    // Same rules as the main view: cover the screen (or stay inside it while smaller than it)
    // and keep the newest photos pinned to the bottom, so no gap opens at any edge. Not for the
    // hand-over into the face: it already covers, and nudging would misalign the shared photos.
    if (link.bridged) return o;
    if (o.level === maxLevel && overlay && target && k >= 1) {
      const b = faceBounds(k);
      o.tx = clamp(o.tx, b.x0, b.x1); o.ty = clamp(o.ty, b.y0, b.y1);
    } else {
      const spare = W - W * k;
      o.tx = spare < 0 ? clamp(o.tx, spare, 0) : clamp(o.tx, 0, spare);
      o.ty = clamp(o.ty, Math.min(0, H - bottomInset - contentEnd(o.level) * k), 0);
    }
    return o;
  }

  // On the face level the face keeps filling the screen while it shrinks: no other photos
  // creep in at the edges until it's fully zoomed out.
  function faceBounds(k) {
    k = Math.max(1, k);
    const t = levels[maxLevel].t, C = settings.maxCols;
    const top = topInset + (N / C - mosaicRows) * t, bottom = topInset + (N / C) * t;
    const y0 = H - bottomInset - bottom * k, y1 = -top * k;
    return { x0: W - W * k, x1: 0, y0, y1: Math.max(y0, y1) };
  }
  function onFace() {
    if (view.level !== maxLevel) return false;
    const b = faceBounds(view.k), slack = levels[maxLevel].t * view.k;
    return view.ty >= b.y0 - slack && view.ty <= b.y1 + slack;
  }
  function keepFaceOnScreen() {
    if (view.k < 1) { // overshoot past the whole face: shrink towards the bottom centre
      view.tx = (W - W * view.k) / 2;
      view.ty = H - bottomInset - contentEnd(maxLevel) * view.k;
      return;
    }
    const b = faceBounds(view.k);
    view.tx = clamp(view.tx, b.x0, b.x1);
    view.ty = clamp(view.ty, b.y0, b.y1);
  }

  // Where the last row ends, in content coordinates.
  const contentEnd = (li) => topInset + rowsOf(li) * levels[li].t;
  const atBottom = () => contentEnd(view.level) * view.k + view.ty <= H - bottomInset + 2;
  // While zooming, the newest photos stay pinned to the bottom (and the oldest to the top):
  // no empty space opens up under the last row.
  function keepEndsOnScreen() {
    view.ty = clamp(view.ty, Math.min(0, H - bottomInset - contentEnd(view.level) * view.k), 0);
    // and never drift off the sides: fill the width when bigger than it, stay inside when smaller
    const spare = W - W * view.k;
    view.tx = spare < 0 ? clamp(view.tx, spare, 0) : clamp(view.tx, 0, spare);
  }

  // Hand the view over to the other level of the link (nothing moves on screen).
  function commitOther() {
    const o = otherView();
    view.level = o.level; view.k = o.k; view.tx = o.tx; view.ty = o.ty;
  }

  // After the view changed during a pinch: start, continue or finish a morph.
  function updateMorph(m) {
    for (let n = 0; n < levels.length; n++) {
      const eff = effSize(), cur = view.level;
      if (cur < maxLevel && eff < zone(cur).hi) {          // heading to smaller tiles
        if (!link || link.j !== cur) makeLink(cur, m);
        if (progress(cur, eff) >= 1) { commitOther(); continue; }
        return;
      }
      // heading to bigger tiles (never out of the face: zooming in there just enlarges the
      // face's own photos, so nothing gets swapped)
      if (cur > 0 && cur !== maxLevel && eff > zone(cur - 1).lo) {
        if (!link || link.j !== cur - 1) makeLink(cur - 1, m);
        if (progress(cur - 1, eff) <= 0) { commitOther(); continue; }
        return;
      }
      return;
    }
  }

  function animateTo(to, dur = 260) {
    anim = { from: { k: view.k, tx: view.tx, ty: view.ty }, to, t0: performance.now(), dur };
    requestDraw();
  }
  function springBack() {
    animateTo({ k: 1, tx: 0, ty: clamp(view.ty, minTy(view.level), 0) }, 320);
  }

  // After a pinch: snap to the level nearest the current tile size.
  // While magnified on the mosaic, the view must stay inside the content.
  function settleMagnified() {
    // pinched past the biggest size: spring back (around the middle of the screen)
    const kMax = levels[START].t / levels[maxLevel].t, k = Math.min(view.k, kMax), s = k / view.k;
    let tx = W / 2 - (W / 2 - view.tx) * s, ty = H / 2 - (H / 2 - view.ty) * s;
    const b = onFace() ? faceBounds(k)
      : { x0: W - W * k, x1: 0, y0: H - contentH(maxLevel) * k, y1: 0 };
    animateTo({ k, tx: clamp(tx, b.x0, b.x1), ty: clamp(ty, b.y0, b.y1) }, 200);
  }

  function settle(m) {
    const z = morphAt();
    if (z) {
      // let go mid-morph: finish towards whichever level is closer
      const toB = z.p >= 0.5, target = toB ? z.j + 1 : z.j;
      if (view.level !== target) commitOther();
      const faceStage = toB && target === maxLevel;
      const k = faceStage ? zone(z.j).lo / levels[maxLevel].t : 1;
      const c = { x: (m.x - view.tx) / view.k, y: (m.y - view.ty) / view.k };
      if (faceStage) {
        const b = faceBounds(k);
        animateTo({ k, tx: clamp(m.x - c.x * k, b.x0, b.x1), ty: clamp(m.y - c.y * k, b.y0, b.y1) }, 300);
      } else {
        animateTo({ k: 1, tx: 0, ty: clamp(m.y - c.y, minTy(target), 0) }, 300);
      }
      return;
    }
    // On the face level you can stop anywhere between fully zoomed out and the end of the
    // morph: the in-between stage, face big and partly cropped.
    if (view.level === maxLevel && view.k > 1.08) { settleMagnified(); return; }
    const cy = (m.y - view.ty) / view.k;
    let ty = clamp(m.y - cy, minTy(view.level), 0);
    if (onFace()) { const b = faceBounds(1); ty = clamp(m.y - cy, b.y0, b.y1); }
    animateTo({ k: 1, tx: 0, ty });
  }

  // ---------- Touch ----------
  const pts = new Map();
  let pinch = null, drag = null;

  const mid = () => { const [a, b] = [...pts.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  const spread = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y) || 1; };

  function startPinch() {
    const m = mid();
    pinch = { d0: spread(), k0: view.k, c: { x: (m.x - view.tx) / view.k, y: (m.y - view.ty) / view.k }, face: onFace() };
    drag = null; fling = null; anim = null;
  }

  canvas.addEventListener('pointerdown', (e) => {
    wake();
    canvas.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { if (!morphAt()) link = null; startPinch(); }
    else if (pts.size === 1) {
      fling = null;
      if (anim) { anim = null; }
      drag = { y0: e.clientY, ty0: view.ty, tx0: view.tx, t0: performance.now(), x0: e.clientX, moved: false, hist: [[performance.now(), e.clientY]] };
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size >= 2) {
      const m = mid();
      let k = pinch.k0 * spread() / pinch.d0;
      // a little rubber band past the biggest tiles and past the whole face
      if (view.level === 0 && k > 1.6) k = 1.6 + (k - 1.6) * 0.3;
      const faceMax = levels[START].t / levels[maxLevel].t; // face photos up to normal-grid size
      if (view.level === maxLevel && k > faceMax) k = faceMax + (k - faceMax) * 0.3;
      if (view.level === maxLevel && k < 1) k = 1 - (1 - k) * 0.08; // past the whole face: barely gives
      view.k = k;
      view.tx = m.x - pinch.c.x * k;
      view.ty = m.y - pinch.c.y * k;
      if (pinch.face) keepFaceOnScreen();
      else keepEndsOnScreen();
      const before = view.level;
      updateMorph(m);
      if (view.level !== before) startPinch(); // re-base the gesture on the new level
      requestDraw();
    } else if (drag) {
      const dy = e.clientY - drag.y0;
      if (Math.abs(dy) > 6 || Math.abs(e.clientX - drag.x0) > 6) drag.moved = true;
      if (view.k > 1.01) { // magnified face: pan in both directions
        const b = faceBounds(view.k);
        view.tx = clamp(drag.tx0 + e.clientX - drag.x0, b.x0, b.x1);
        view.ty = clamp(drag.ty0 + dy, b.y0, b.y1);
        requestDraw();
        return;
      }
      let ty = drag.ty0 + dy;
      const lo = minTy(view.level);
      if (ty > 0) ty *= 0.4; else if (ty < lo) ty = lo + (ty - lo) * 0.4;
      view.ty = ty;
      drag.hist.push([performance.now(), e.clientY]);
      if (drag.hist.length > 6) drag.hist.shift();
      requestDraw();
    }
  });

  function pointerEnd(e) {
    if (!pts.has(e.pointerId)) return;
    if (pinch) {
      const m = pts.size >= 2 ? mid() : null;
      pts.delete(e.pointerId);
      if (pts.size < 2 && m) {
        pinch = null;
        drag = null; // a remaining finger does nothing until lifted
        settle(m);
      }
      return;
    }
    pts.delete(e.pointerId);
    if (drag && pts.size === 0) {
      const d = drag;
      drag = null;
      if (!d.moved && performance.now() - d.t0 < 350) { openViewer({ x: e.clientX, y: e.clientY }); return; }
      if (view.k > 1.01) return;
      const h = d.hist, a = h[0], b = h[h.length - 1];
      const v = b[0] - a[0] > 0 ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
      const lo = minTy(view.level);
      if (view.ty > 0 || view.ty < lo) springBack();
      else if (Math.abs(v) > 0.15 && performance.now() - b[0] < 80) { fling = { v: v, last: 0 }; requestDraw(); }
    }
  }
  canvas.addEventListener('pointerup', pointerEnd);
  canvas.addEventListener('pointercancel', pointerEnd);

  document.addEventListener('touchmove', (e) => { if (settingsEl.hidden) e.preventDefault(); }, { passive: false });
  ['gesturestart', 'gesturechange', 'contextmenu', 'dblclick'].forEach((t) =>
    document.addEventListener(t, (e) => e.preventDefault(), { passive: false })
  );

  // ---------- Photo viewer ----------
  // Like Photos: the picture grows out of its thumbnail, follows your finger when you drag it
  // down, and shrinks back into the thumbnail when let go far enough.
  const viewer = $('#viewer'), viewerImg = $('#viewerImg'), viewerBg = $('#viewerBg');
  let viewerUrl = null, vs = null; // { cell, fit }
  let viewing = null;              // id of the photo open in the viewer
  const xf = (x, y, s) => `translate(${x}px, ${y}px) scale(${s})`;
  const EASE = 'cubic-bezier(.2, .8, .2, 1)';

  // Image rect (fit) placed over another rect, the way a square thumbnail crops it.
  function overRect(r) {
    const s = Math.max(r.w / vs.fit.w, r.h / vs.fit.h);
    return { x: r.x + r.w / 2 - vs.fit.w * s / 2, y: r.y + r.h / 2 - vs.fit.h * s / 2, s };
  }
  function cellRect(i) {
    const L = levels[view.level], T = L.t * view.k;
    const col = i % L.cols, row = Math.floor(i / L.cols);
    return { x: col * T + view.tx, y: (topInset + row * L.t) * view.k + view.ty, w: T, h: T };
  }

  // Load a photo's full-size picture. On iPhone, stored pictures can stop loading after the
  // app has been in the background; then read it again from storage, and as a last resort use
  // the small copy, so the viewer never shows a different (left-over) photo instead.
  async function fullImage(p) {
    // plain load events: Safari's img.decode() is unreliable
    const tryUrl = (url) => new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error('photo failed to load'));
      im.src = url;
    });
    if (typeof p.full === 'string') return tryUrl(p.full);
    for (let attempt = 0; attempt < 2; attempt++) {
      const url = URL.createObjectURL(p.full);
      try { const im = await tryUrl(url); im.blobUrl = url; return im; }
      catch (_) {
        URL.revokeObjectURL(url);
        if (attempt === 0 && p.id !== undefined) {
          const rec = await dbGet(p.id).catch(() => null);
          if (!rec) break;
          p.full = rec.full; p.thumb = rec.thumb;
        }
      }
    }
    const c = document.createElement('canvas');
    c.width = c.height = ATLAS;
    c.getContext('2d').drawImage(atlas, p.ax, p.ay, ATLAS, ATLAS, 0, 0, ATLAS, ATLAS);
    return tryUrl(c.toDataURL('image/jpeg', 0.9));
  }

  let openSeq = 0;
  async function openViewer(m) {
    if (view.k !== 1 && view.level !== maxLevel) return; // on the face you can tap while zoomed in
    const { i } = cellAt(m);
    const p = photos[photoAt(view.level, i)];
    const cell = cellRect(i), seq = ++openSeq;
    let im;
    try { im = await fullImage(p); } catch (_) { return; }
    if (seq !== openSeq) { if (im.blobUrl) URL.revokeObjectURL(im.blobUrl); return; } // a newer tap won
    viewing = p.id;
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = im.blobUrl || null;
    viewerImg.src = im.src;
    const iw = im.naturalWidth || 1, ih = im.naturalHeight || 1, s = Math.min(W / iw, H / ih);
    vs = { cell, photo: p, fit: { w: iw * s, h: ih * s, x: (W - iw * s) / 2, y: (H - ih * s) / 2 } };
    viewerImg.style.width = vs.fit.w + 'px';
    viewerImg.style.height = vs.fit.h + 'px';
    viewerImg.style.transform = xf(vs.fit.x, vs.fit.y, 1);
    viewerBg.style.opacity = 1;
    viewer.hidden = false;
    const a = overRect(vs.cell);
    viewerImg.animate([{ transform: xf(a.x, a.y, a.s) }, { transform: xf(vs.fit.x, vs.fit.y, 1) }], { duration: 300, easing: EASE });
    viewerBg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 250, easing: 'ease-out' });
  }

  // Ready for the next person (the bottom-left button): the face is gone, the library is back
  // to 5 across with pinching snapping between 3/5/9/… again, and the mic listens again.
  function resetForNext() {
    ++lookupSeq; // drop any lookup still running for the old name
    target = null; ready = false;
    link = null; fling = null;
    buildCells();
    view.level = START; view.k = 1; view.tx = 0; view.ty = minTy(START);
    wantListen = true;
    startListening();
    syncPerson(); micState(); updateSubtitle(); requestDraw();
    log('reset: ready for the next person');
  }

  function closeViewer(fromT, fromBg) {
    const c = vs.cell, onScreen = c.x + c.w > 0 && c.x < W && c.y + c.h > 0 && c.y < H;
    const to = onScreen ? overRect(c) : { x: vs.fit.x, y: H, s: 0.6 };
    const dur = 280;
    viewerImg.animate([{ transform: fromT }, { transform: xf(to.x, to.y, to.s) }], { duration: dur, easing: EASE, fill: 'forwards' });
    const fade = viewerBg.animate([{ opacity: fromBg }, { opacity: 0 }], { duration: dur, easing: 'ease-out', fill: 'forwards' });
    fade.onfinish = () => {
      viewer.hidden = true;
      viewerImg.getAnimations().forEach((x) => x.cancel());
      viewerBg.getAnimations().forEach((x) => x.cancel());
    };
  }

  let vdrag = null, holdTimer = 0;
  viewer.addEventListener('pointerdown', (e) => {
    if (vdrag || !vs) return;
    viewer.setPointerCapture(e.pointerId);
    vdrag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t: performance.now(), hist: [[performance.now(), e.clientY]], dx: 0, dy: 0 };
    // Performer only: press and hold an open photo to take it out of the app (e.g. one that's
    // too easy to spot). Your real camera roll isn't touched.
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => removeShownPhoto(), 900);
  });
  async function removeShownPhoto() {
    const p = vs && vs.photo;
    vdrag = null;
    if (!p || p.id === undefined) return;
    if (!confirm('Remove this photo from the app? (Your real camera roll is not touched.)')) return;
    await dbDel(p.id);
    viewer.hidden = true;
    await reloadAll();
  }
  viewer.addEventListener('pointermove', (e) => {
    if (!vdrag || e.pointerId !== vdrag.id) return;
    vdrag.dx = e.clientX - vdrag.x0;
    vdrag.dy = e.clientY - vdrag.y0;
    if (Math.abs(vdrag.dx) > 8 || Math.abs(vdrag.dy) > 8) clearTimeout(holdTimer);
    vdrag.hist.push([performance.now(), e.clientY]);
    if (vdrag.hist.length > 5) vdrag.hist.shift();
    const dy = vdrag.dy > 0 ? vdrag.dy : vdrag.dy * 0.25; // dragging up barely moves it
    const p = clamp(dy / (H * 0.6), 0, 1), s = 1 - 0.4 * p;
    // shrink around the finger so the photo stays under it
    const fx = vdrag.x0 - vs.fit.x, fy = vdrag.y0 - vs.fit.y;
    viewerImg.style.transform = xf(vs.fit.x + vdrag.dx + fx * (1 - s), vs.fit.y + dy + fy * (1 - s), s);
    viewerBg.style.opacity = 1 - clamp(dy / (H * 0.35), 0, 1);
  });
  function viewerUp(e) {
    clearTimeout(holdTimer);
    if (!vdrag || e.pointerId !== vdrag.id) return;
    const d = vdrag;
    vdrag = null;
    const h = d.hist, a = h[0], b = h[h.length - 1];
    const v = b[0] - a[0] > 0 ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
    const cur = viewerImg.style.transform, bg = parseFloat(viewerBg.style.opacity || '1');
    if (d.dy > 110 || (d.dy > 20 && v > 0.5)) { closeViewer(cur, bg); return; }
    // not far enough: spring back
    const back = xf(vs.fit.x, vs.fit.y, 1);
    viewerImg.style.transform = back;
    viewerBg.style.opacity = 1;
    viewerImg.animate([{ transform: cur }, { transform: back }], { duration: 250, easing: EASE });
    viewerBg.animate([{ opacity: bg }, { opacity: 1 }], { duration: 250 });
  }
  viewer.addEventListener('pointerup', viewerUp);
  viewer.addEventListener('pointercancel', viewerUp);

  // ---------- Header: count tells, name check, settings ----------
  const subtitle = $('#subtitle');
  let peeking = false;
  // Under "Library": the dates of the photos on screen, like Photos ("Nov 7–18, 2026").
  // The tell is the newest date: today = face ready, yesterday = listening, 2 days ago = mic off.
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function dateRange() {
    if (!N || !levels.length) return '';
    const L = levels[view.level], t = L.t, k = view.k;
    const r0 = clamp(Math.floor((-view.ty / k - topInset) / t), 0, rowsOf(view.level) - 1);
    const r1 = clamp(Math.floor(((H - bottomInset - view.ty) / k - topInset) / t), 0, rowsOf(view.level) - 1);
    const shift = ready ? 0 : micRunning() ? 1 : 2;
    const day = (i) => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - shift - daysAgo[i]); return d; };
    const a = day(Math.min(N - 1, r0 * L.cols)), b = day(Math.min(N - 1, r1 * L.cols + L.cols - 1));
    const md = (d) => MONTHS[d.getMonth()] + ' ' + d.getDate();
    if (a.getFullYear() !== b.getFullYear()) return `${md(a)}, ${a.getFullYear()} – ${md(b)}, ${b.getFullYear()}`;
    if (a.getMonth() !== b.getMonth()) return `${md(a)} – ${md(b)}, ${b.getFullYear()}`;
    if (a.getDate() !== b.getDate()) return `${md(a)}–${b.getDate()}, ${b.getFullYear()}`;
    return `${md(b)}, ${b.getFullYear()}`;
  }
  function updateSubtitle() {
    const text = peeking ? (target ? (ready ? target.name : target.name + '…') : '—') : dateRange();
    if (subtitle.textContent !== text) subtitle.textContent = text;
  }

  const titleHit = $('#titleHit');
  let peekTimer = 0, settingsTimer = 0;
  titleHit.addEventListener('pointerdown', (e) => {
    wake();
    titleHit.setPointerCapture(e.pointerId);
    peekTimer = setTimeout(() => { peeking = true; updateSubtitle(); }, 400);
    settingsTimer = setTimeout(() => { endPeek(); openSettings(); }, 2200);
  });
  function endPeek() {
    clearTimeout(peekTimer); clearTimeout(settingsTimer);
    if (peeking) { peeking = false; updateSubtitle(); }
  }
  ['pointerup', 'pointercancel'].forEach((t) => titleHit.addEventListener(t, endPeek));

  // ---------- Finding the person ----------
  const PERSON = /\((born|b\.|c\.)?\s*\d{4}|\d{4}\s*[–-]\s*\d{4}|\b(actor|actress|singer|rapper|musician|songwriter|footballer|soccer|basketball|athlete|player|youtuber|streamer|comedian|model|presenter|host|personality|entrepreneur|business(man|woman)|politician|influencer|boxer|wrestler|dancer|director|author|writer|celebrity|chef|tennis|golfer|racing driver|character|superhero|president|king|queen|prince|princess)\b/i;
  let lookupSeq = 0;

  // One request: up to 10 search results with photo, description and last-30-days page views,
  // plus Wikipedia's spelling suggestion ("Zendya" → "zendaya").
  async function wikiSearch(q) {
    const enc = encodeURIComponent(q);
    const u = 'https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&redirects=1' +
      '&generator=search&gsrlimit=10&gsrsearch=' + enc +
      '&prop=pageimages|description|pageviews&piprop=thumbnail&pithumbsize=800&pvipdays=30' +
      '&list=search&srsearch=' + enc + '&srinfo=suggestion&srlimit=1&srprop=';
    const j = await (await fetch(u)).json();
    const q2 = j.query || {};
    return { pages: Object.values(q2.pages || {}), suggestion: (q2.searchinfo || {}).suggestion || null };
  }

  const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const squash = (s) => norm(s).replace(/[^a-z0-9]/g, '');
  const baseTitle = (t) => t.replace(/\s*\(.*\)$/, '');
  // 1 = same letters, 0 = nothing alike ("billyeilish" vs "billieeilish" ≈ 0.83).
  function similarity(a, b) {
    a = squash(a); b = squash(b);
    if (!a || !b) return 0;
    const d = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = d[0]; d[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = d[j];
        d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return 1 - d[b.length] / Math.max(a.length, b.length);
  }
  // Leaning towards people a 16–20-year-old audience knows: born more recently, or online stars.
  function youthBonus(desc) {
    const m = /born (\d{4})/.exec(desc || '');
    const year = m ? +m[1] : 0;
    let b = year >= 1995 ? 0.6 : year >= 1985 ? 0.4 : year >= 1975 ? 0.15 : 0;
    if (/youtuber|tiktok|streamer|influencer|rapper|twitch/i.test(desc || '')) b += 0.25;
    return b;
  }

  // Best person for what was heard (strict) or typed. Scores each result by how closely its
  // name matches (counts most, so "Michael Jordan" stays the basketball player), how many
  // people read about them lately, and the youth bonus. Misspelt? Try Wikipedia's suggestion.
  async function findPerson(q, strict) {
    const pick = ({ pages }, query) => {
      let best = null, bestScore = -Infinity;
      for (const p of pages) {
        if (!p.thumbnail) continue;
        const desc = p.description || '';
        if (!PERSON.test(desc)) continue;
        const sim = Math.max(similarity(query, baseTitle(p.title)),
          // "Drake" matches "Drake (musician)"; a surname alone also counts a bit
          squash(baseTitle(p.title)).includes(squash(query)) ? 0.85 : 0);
        if (sim < (strict ? 0.78 : 0.6)) continue;
        const views = Object.values(p.pageviews || {}).reduce((s, v) => s + (v || 0), 0);
        const score = sim * 5 + Math.log10(views + 10) + youthBonus(desc);
        if (score > bestScore) { bestScore = score; best = p; }
      }
      return best;
    };
    let res = await wikiSearch(q), best = pick(res, q);
    if (!best && res.suggestion && squash(res.suggestion) !== squash(q)) {
      const fixed = res.suggestion;
      best = pick(await wikiSearch(fixed), fixed);
    }
    if (!best) return null;
    return { name: baseTitle(best.title), title: best.title, desc: best.description || '', src: best.thumbnail.source };
  }

  // ---------- Black-and-white photos ----------
  // How much real colour the head-and-shoulders part of a photo has. A black-and-white
  // photo, even a brown (sepia) or blue-tinted one, has one colour per brightness level; a
  // colour photo has different colours at the same brightness (skin, clothes, background).
  // So: group pixels by brightness and measure how far they stray from their group's
  // average colour (0 = black and white). These make a grey face, so another photo is used.
  const GREY = 9; // black and white 0, sepia ~4, colour photos 15+
  function colourfulness(image, face) {
    const iw = image.naturalWidth || image.width, ih = image.naturalHeight || image.height;
    let sx = 0, sy = 0, sw = iw, sh = ih;
    if (face) {
      sw = Math.min(iw, face.width * 2.2); sh = Math.min(ih, sw * 1.2);
      sx = clamp(face.originX + face.width / 2 - sw / 2, 0, iw - sw);
      sy = clamp(face.originY + face.height / 2 - sh * 0.34, 0, ih - sh);
    }
    const c = document.createElement('canvas');
    c.width = c.height = 48;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(image, sx, sy, sw, sh, 0, 0, 48, 48);
    const d = g.getImageData(0, 0, 48, 48).data, n = d.length / 4;
    // colour without brightness: red–green and yellow–blue
    const rg = new Float64Array(n), yb = new Float64Array(n), bin = new Uint8Array(n);
    const mean = new Float64Array(16 * 3); // rg, yb, count per brightness level
    for (let i = 0, j = 0; i < d.length; i += 4, j++) {
      rg[j] = d[i] - d[i + 1]; yb[j] = (d[i] + d[i + 1]) / 2 - d[i + 2];
      bin[j] = Math.min(15, (0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]) >> 4);
      const k = bin[j] * 3; mean[k] += rg[j]; mean[k + 1] += yb[j]; mean[k + 2]++;
    }
    for (let k = 0; k < 48; k += 3) if (mean[k + 2]) { mean[k] /= mean[k + 2]; mean[k + 1] /= mean[k + 2]; }
    let sum = 0;
    for (let j = 0; j < n; j++) { const k = bin[j] * 3; sum += Math.abs(rg[j] - mean[k]) + Math.abs(yb[j] - mean[k + 1]); }
    return sum / n;
  }
  // Other photos of them, best guesses first: from their Wikipedia page, then a search of
  // Wikimedia Commons. Only files named after them, no logos, posters or signatures.
  async function otherPhotos(title) {
    const info = '&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=800';
    const page = 'https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&redirects=1' +
      '&generator=images&gimlimit=80&titles=' + encodeURIComponent(title) + info;
    const commons = 'https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*' +
      '&generator=search&gsrnamespace=6&gsrlimit=30&gsrsearch=' + encodeURIComponent('"' + baseTitle(title) + '" filetype:bitmap') + info;
    const [a, b] = await Promise.all([page, commons].map((u) => fetch(u).then((r) => r.json()).catch(() => ({}))));
    const fromPage = rankPhotos(title, a), seen = new Set(fromPage.map((x) => x.src));
    // best name match first; on a tie the Wikipedia page's own photos go first (stable sort)
    return fromPage.concat(rankPhotos(title, b).filter((x) => !seen.has(x.src))).sort((x, y) => y.score - x.score);
  }
  function rankPhotos(title, j) {
    const names = squash(baseTitle(title)), parts = norm(baseTitle(title)).split(/\s+/).filter((w) => w.length > 2);
    const out = [];
    for (const p of Object.values((j.query || {}).pages || {})) {
      const ii = (p.imageinfo || [])[0], file = norm(p.title || '');
      if (!ii || ii.mime !== 'image/jpeg' || ii.width < 400 || ii.height < 400 || !ii.thumburl) continue;
      if (/logo|signature|autograph|flag|icon|map|poster|cover|album|award|trophy|stamp|grave|plaque|statue|star on|walk of fame|building|house|car\b|wax|museum|mural|graffiti|painting|drawing|cartoon/.test(file)) continue;
      if (/\b(and|und|with|y|et|meets)\b|&/.test(file.replace(/^file:/, ''))) continue; // usually them with someone else
      const hits = parts.filter((w) => file.includes(w)).length;
      if (!hits && !squash(file).includes(names)) continue;
      out.push({ src: ii.thumburl, score: hits + (squash(file).includes(names) ? 2 : 0) });
    }
    return out;
  }
  // First colour photo of them with a clear face, or null. Small copies of up to 24 photos
  // are checked for colour first (all at once, quick), then only colour ones are looked at
  // properly, since older stars often have mostly black-and-white photos.
  async function colourPhoto(title, seq) {
    let list = [];
    try { list = await otherPhotos(title); } catch (_) { return null; }
    const small = (src) => src.replace(/\/\d+px-([^/]+)$/, '/250px-$1');
    const colour = await Promise.all(list.slice(0, 24).map((c) =>
      loadImg(small(c.src), true).then((im) => colourfulness(im, null) >= GREY, () => true)));
    list = list.slice(0, 24).filter((_, i) => colour[i]);
    for (const c of list.slice(0, 6)) {
      if (seq !== lookupSeq) return null;
      try {
        const image = await loadImg(c.src, true);
        if (image.naturalWidth > image.naturalHeight * 1.1) continue; // portraits are upright; wide ones are often scenes or statues
        const [face, next] = await findFaces(image);
        if (!face || face.width < 0.15 * image.naturalWidth) continue; // no face, or a small one in a scene
        if (next && next.width > 0.6 * face.width) continue; // someone else is just as big: could be them
        if (colourfulness(image, face) >= GREY) return { src: c.src, image, face };
      } catch (_) {}
    }
    return null;
  }

  async function useName(q, strict) {
    const seq = ++lookupSeq;
    try {
      const person = await findPerson(q, strict);
      if (!person || seq !== lookupSeq) return false;
      await setTarget(person, seq);
      return true;
    } catch (err) {
      log('lookup failed: ' + err.message);
      return false;
    }
  }

  async function setTarget(person, seq) {
    let src = person.src, image = await loadImg(src, true), face = await findFace(image);
    if (seq !== lookupSeq) return;
    if (person.title && colourfulness(image, face) < GREY) { // a black-and-white photo
      const alt = await colourPhoto(person.title, seq);
      if (seq !== lookupSeq) return;
      if (alt) ({ src, image, face } = alt);
      log(person.name + ': photo was black and white, ' + (alt ? 'found a colour one' : 'no colour one found'));
    }
    target = { ...person, src, image, face };
    ready = false; updateSubtitle();
    buildMosaic(image, face);
    ready = true; updateSubtitle();
    log('ready: ' + person.name + (face ? '' : ' (no face found, used whole photo)'));
    syncPerson();
  }

  // ---------- Face finding (MediaPipe, loaded once from a CDN) ----------
  const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
  let detectorP = null;
  function detector() {
    if (!detectorP) detectorP = (async () => {
      const { FilesetResolver, FaceDetector } = await import(MP + '/vision_bundle.mjs');
      const files = await FilesetResolver.forVisionTasks(MP + '/wasm');
      return FaceDetector.createFromOptions(files, {
        baseOptions: {
          modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
          delegate: 'CPU'
        },
        runningMode: 'IMAGE',
        minDetectionConfidence: 0.4
      });
    })().catch((err) => { log('face finder failed to load: ' + err.message); detectorP = null; return null; });
    return detectorP;
  }
  // Faces in the photo, largest first.
  async function findFaces(image) {
    try {
      const d = await detector();
      if (!d) return [];
      const faces = d.detect(image).detections.map((x) => x.boundingBox);
      return faces.sort((a, b) => b.width * b.height - a.width * a.height);
    } catch (err) {
      log('face finder error: ' + err.message);
      return [];
    }
  }
  // Largest face in the photo, or null.
  const findFace = async (image) => (await findFaces(image))[0] || null;

  // Name candidates in a phrase: runs of capitalised words (dictation capitalises names),
  // or the whole phrase when it is short ("mark wahlberg").
  const STOP = new Set(['i', "i'm", 'im', 'it', "it's", 'its', 'the', 'a', 'an', 'and', 'my', 'is', 'ok', 'okay', 'yes', 'yeah', 'no', 'oh', 'so', 'well', 'he', 'she', 'his', 'her', 'who', 'what', 'that', 'this', 'definitely', 'probably', 'maybe', 'um', 'uh', 'hmm']);
  function candidates(text) {
    const words = text.replace(/[.,!?"“”]/g, ' ').split(/\s+/).filter(Boolean);
    const out = [];
    let run = [];
    const flush = () => { if (run.length) out.push(run.join(' ')); run = []; };
    for (const w of words) {
      if (/^[A-ZÀ-Ý]/.test(w) && !STOP.has(w.toLowerCase())) run.push(w); else flush();
    }
    flush();
    const content = words.filter((w) => !STOP.has(w.toLowerCase()));
    if (content.length && content.length <= 3) out.push(content.join(' '));
    // longest first, no repeats, at most 3 lookups per phrase
    return [...new Set(out)].sort((a, b) => b.split(' ').length - a.split(' ').length).slice(0, 3);
  }

  async function handleHeard(text) {
    log('heard: ' + text);
    for (const c of candidates(text)) {
      if (await useName(c, true)) { micOffAfterName(); return; }
    }
  }
  // Once a name is in, the mic goes off so the iPhone's orange mic dot is gone before the reveal.
  function micOffAfterName() {
    if (!wantListen && !listening) return;
    stopListening();
    log('mic off (name caught)');
    micState(); updateSubtitle();
  }

  // ---------- Listening ----------
  // iPhone ends speech recognition on its own (after silence, a call, another app using the
  // mic…), so it is restarted whenever it stops. A restart can fail; then it retries with
  // growing gaps, and any touch on the screen restarts it straight away (some restarts are
  // only allowed right after a touch). The date tell shows the real state: 2 days ago = mic
  // not running, so a quick touch brings it back.
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null, listening = false, wantListen = true, restartTimer = 0, lastInterim = '', interimTimer = 0;
  let everStarted = false, failures = 0, lastAttempt = 0, lastEnd = 0, lastHeard = 0, startedAt = 0;

  function startListening() {
    if (!SR || listening || !wantListen) return;
    if (rec && performance.now() - lastAttempt < 1500) return; // a start is already on its way
    clearTimeout(restartTimer);
    lastAttempt = performance.now();
    if (rec) { const old = rec; rec = null; try { old.abort(); } catch (_) {} }
    try {
      const r = new SR();
      rec = r;
      r.lang = 'en-US';
      r.continuous = true;
      r.interimResults = true;
      r.onstart = () => {
        if (r !== rec) return;
        listening = true; everStarted = true; startedAt = lastHeard = performance.now();
        micState(); updateSubtitle();
      };
      r.onsoundstart = r.onspeechstart = () => { lastHeard = performance.now(); };
      r.onresult = (e) => {
        if (r !== rec) return;
        lastHeard = performance.now();
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i], text = res[0].transcript.trim();
          if (!text) continue;
          if (res.isFinal) { clearTimeout(interimTimer); lastInterim = ''; handleHeard(text); }
          else if (text !== lastInterim) {
            // iPhone often holds results as "interim" for a long time; treat a pause as final.
            lastInterim = text;
            clearTimeout(interimTimer);
            interimTimer = setTimeout(() => { const t = lastInterim; lastInterim = ''; if (t) handleHeard(t); }, 1300);
          }
        }
      };
      r.onerror = (e) => {
        if (r !== rec) return;
        if (e.error !== 'no-speech' && e.error !== 'aborted') log('mic error: ' + e.error);
        // Refused before it ever ran = no permission: stop trying. Refused later = iPhone wants
        // a fresh touch; keep wanting to listen so the next touch starts it.
        if ((e.error === 'not-allowed' || e.error === 'service-not-allowed') && !everStarted) wantListen = false;
        micState();
      };
      r.onend = () => {
        if (r !== rec) return;
        if (listening && performance.now() - startedAt > 1000) failures = 0; // it really ran
        rec = null; listening = false; lastEnd = performance.now();
        micState(); updateSubtitle();
        scheduleRestart();
      };
      r.start();
    } catch (err) {
      rec = null;
      log('mic start failed: ' + err.message);
      scheduleRestart();
    }
  }
  // It ran for a while (a normal stop): restart at once. It failed to start or died straight
  // away: wait longer each time, up to 10 s.
  function scheduleRestart() {
    clearTimeout(restartTimer);
    if (!wantListen) return;
    failures++;
    const wait = failures === 1 ? 300 : Math.min(10000, 500 * 2 ** (failures - 2));
    restartTimer = setTimeout(startListening, wait);
  }
  function stopListening() {
    wantListen = false;
    clearTimeout(restartTimer);
    const r = rec;
    rec = null; listening = false;
    try { r && r.stop(); } catch (_) {}
  }
  // Recognition can go quiet without ending. If it hasn't heard a sound for two minutes,
  // start it afresh.
  setInterval(() => {
    if (listening && rec && performance.now() - lastHeard > 120000) {
      log('mic restarted (quiet too long)');
      lastHeard = performance.now();
      try { rec.abort(); } catch (_) {}
    }
  }, 10000);
  // Counts as listening through the short gap of a normal restart, so the tell doesn't flicker.
  const micRunning = () => listening || (wantListen && performance.now() - lastEnd < 2500 && failures <= 1);

  // ---------- Wake lock ----------
  let wakeLock = null;
  async function keepAwake() {
    if (!('wakeLock' in navigator) || wakeLock || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (_) {}
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { keepAwake(); startListening(); }
  });
  // Any touch: keep the screen on and (re)start the mic. iPhone needs a tap to allow both.
  function wake() { keepAwake(); startListening(); }
  // A finger lifting is what iPhone counts as a tap, so restart there too, anywhere on screen.
  ['pointerup', 'touchend'].forEach((t) => document.addEventListener(t, () => {
    if (wantListen && !listening) wake();
  }, true));

  // ---------- Buttons: they all respond, like Photos ----------
  // Liquid-glass press on every glass button
  document.querySelectorAll('#top .glass, #bottom .glass').forEach((el) => {
    el.addEventListener('pointerdown', () => el.classList.add('pressed'));
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => el.addEventListener(t, () => el.classList.remove('pressed')));
  });
  // Years / Months / All: the highlight slides to the tapped one
  const seg3 = $('#seg3'), segThumb = seg3.querySelector('.seg-thumb');
  function placeSegThumb(animate) {
    const on = seg3.querySelector('span.on');
    if (!animate) segThumb.style.transition = 'none';
    segThumb.style.left = on.offsetLeft + 'px';
    segThumb.style.width = on.offsetWidth + 'px';
    if (!animate) { segThumb.getBoundingClientRect(); segThumb.style.transition = ''; }
  }
  seg3.querySelectorAll('span').forEach((sp) => sp.addEventListener('click', () => {
    seg3.querySelectorAll('span').forEach((x) => x.classList.toggle('on', x === sp));
    placeSegThumb(true);
  }));
  setTimeout(() => placeSegThumb(false), 0);
  window.addEventListener('load', () => placeSegThumb(false));
  window.addEventListener('resize', () => placeSegThumb(false));
  // Select ↔ Cancel
  $('#selectBtn').addEventListener('click', (e) => {
    e.currentTarget.textContent = e.currentTarget.textContent === 'Select' ? 'Cancel' : 'Select';
  });
  // Filter menu: opens, the check mark moves, a tap anywhere else closes it
  const filterMenu = $('#filterMenu');
  $('#filterBtn').addEventListener('click', (e) => { e.stopPropagation(); filterMenu.hidden = !filterMenu.hidden; });
  filterMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    const it = e.target.closest('.item[data-v]');
    if (it) filterMenu.querySelectorAll('.item[data-v]').forEach((x) => x.classList.toggle('on', x === it));
    setTimeout(() => { filterMenu.hidden = true; }, 160);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!filterMenu.hidden && !e.target.closest('#filterMenu, #filterBtn')) filterMenu.hidden = true;
  }, true);
  // Bottom-left button: a bounce, and (performer) reset for the next person
  $('#collBtn').addEventListener('click', (e) => {
    const el = e.currentTarget;
    el.classList.remove('bounce'); void el.offsetWidth; el.classList.add('bounce');
    if (target || !wantListen) resetForNext();
  });

  // ---------- Search (backup input) ----------
  const search = $('#search'), searchInput = $('#searchInput');
  $('#searchBtn').addEventListener('click', () => {
    wake();
    search.hidden = false;
    searchInput.value = '';
    searchInput.focus();
  });
  const closeSearch = () => { searchInput.blur(); search.hidden = true; };
  $('#searchCancel').addEventListener('click', closeSearch);
  $('#searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = searchInput.value.trim();
    closeSearch();
    if (q) { micOffAfterName(); useName(q, false); }
  });

  // ---------- Settings screen ----------
  const settingsEl = $('#settings');
  const heardEl = $('#heard');
  const lines = [];
  function log(s) {
    lines.push(s);
    if (lines.length > 30) lines.shift();
    heardEl.textContent = lines.join('\n');
    heardEl.scrollTop = heardEl.scrollHeight;
  }

  function micState() {
    const el = $('#micState'), btn = $('#micToggle');
    if (!SR) { el.textContent = 'Not supported here'; el.className = 'badge bad'; btn.disabled = true; return; }
    el.textContent = listening ? 'Listening' : wantListen ? 'Starting…' : 'Off';
    el.className = 'badge ' + (listening ? 'ok' : wantListen ? '' : 'bad');
    btn.textContent = wantListen ? 'Stop listening' : 'Start listening';
  }
  $('#micToggle').addEventListener('click', () => {
    if (wantListen) stopListening(); else { wantListen = true; startListening(); }
    micState();
  });

  function libInfo() {
    const real = photos.length && photos[0].id !== undefined;
    const auto = photos.filter((p) => p.kind === 'auto').length;
    $('#libInfo').textContent = real
      ? `${auto} photos kept${settings.seen > auto ? ` (best of ${settings.seen} looked at)` : ''}, ${pinned.length} must-include${jokeIndex >= 0 ? ', joke photo set' : ''}.`
      : 'No photos yet. Showing placeholder colours. Tap "Add photos" and select a batch (200–300 at a time works).';
  }

  function syncPerson() {
    $('#personName').textContent = target ? target.name : 'None yet';
    $('#personDesc').textContent = target ? target.desc : '';
    if (target) $('#personImg').src = target.src; else $('#personImg').removeAttribute('src');
  }

  function syncSettingsUI() {
    $('#colsOut').textContent = settings.maxCols;
    $('#tint').value = Math.round(settings.tint * 100);
    $('#tintOut').textContent = Math.round(settings.tint * 100) + '%';
    micState(); syncPerson(); libInfo();
  }

  // Save photos as records of one kind. `blobs` are functions returning a Blob (so downloads happen one at a time).
  async function addBlobs(blobs, kind) {
    const prog = $('#libProgress');
    let done = 0;
    for (const b of blobs) {
      try {
        const rec = await blobToRecord(await b());
        rec.kind = kind;
        await dbPut(rec);
        done++;
        prog.textContent = `Saving photos… ${done}/${blobs.length}`;
      } catch (err) { prog.textContent = 'Skipped one: ' + err.message; }
    }
    prog.textContent = `Saved ${done} photo${done === 1 ? '' : 's'}.`;
    const before = copiesRemoved;
    await reloadAll();
    const gone = copiesRemoved - before;
    if (gone) prog.textContent += ` Removed ${gone} repeat${gone === 1 ? '' : 's'}.`;
  }

  // Add photos in batches: each batch is compared with the photos already kept, and the
  // AUTO_KEEP most varied of everything seen so far stay. Must-include and joke photos aren't touched.
  async function choosePhotos(files) {
    const prog = $('#libProgress');
    const scans = [];
    for (let i = 0; i < files.length; i++) {
      try { scans.push({ file: files[i], ...(await scanPhoto(files[i])) }); } catch (_) {}
      if (i % 5 === 0) prog.textContent = `Looking at your photos… ${i + 1}/${files.length}`;
    }
    if (!scans.length) { prog.textContent = 'No photos could be read.'; return; }
    const kept = photos.filter((p) => p.kind === 'auto' && p.id !== undefined)
      .map((p) => ({ id: p.id, avg: p.avg, hash: p.hash, busy: p.busy }));
    // Photos already in the library (or look-alikes of them), and the same photo picked
    // twice in this batch, are skipped, not re-added.
    const inLibrary = (x) => photos.some((p) => p.id !== undefined && (isCopy(p, x) || (lookAlike(p.hash, x.hash, 12) && sameColour(p.avg, x.avg))));
    const fresh = [];
    for (const x of scans) if (!inLibrary(x) && !fresh.some((y) => isCopy(x, y))) fresh.push(x);
    const already = scans.length - fresh.length;
    scans.length = 0; scans.push(...fresh);
    const all = kept.concat(scans);
    const chosen = new Set(pickDiverse(all, AUTO_KEEP));
    const drop = kept.filter((_, i) => !chosen.has(i));
    const add = scans.filter((_, i) => chosen.has(kept.length + i)).map((x) => x.file);
    for (const p of drop) await dbDel(p.id);
    settings.seen = (settings.seen || kept.length) + scans.length;
    const total = scans.length + already;
    saveSettings();
    prog.textContent = `Saving ${add.length} new photos…`;
    const before = copiesRemoved;
    await addBlobs(add.map((f) => () => f), 'auto');
    const repeats = already + copiesRemoved - before;
    prog.textContent = `Done: ${add.length - (copiesRemoved - before)} of these ${total} made the cut` +
      (repeats ? ` (${repeats} ${repeats === 1 ? 'was a repeat' : 'were repeats'}, skipped).` : '.') + ' Add another batch any time.';
  }


  async function reloadAll() {
    await loadLibrary();
    buildCells();
    view.level = START; view.k = 1; view.tx = 0; view.ty = minTy(START);
    requestDraw();
  }

  $('#addPhotos').addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) choosePhotos(files);
  });
  $('#pinPhotos').addEventListener('change', async (e) => {
    const all = [...e.target.files];
    e.target.value = '';
    const prog = $('#libProgress');
    // Skip photos that are already must-include, and the same photo picked twice.
    const seen = photos.filter((p) => p.kind === 'pinned' && p.id !== undefined);
    const files = [];
    for (const f of all) {
      let s;
      try { s = await scanPhoto(f); } catch (_) { files.push(f); continue; }
      if (seen.some((q) => isCopy(q, s) || (lookAlike(q.hash, s.hash, 12) && sameColour(q.avg, s.avg)))) continue;
      seen.push(s); files.push(f);
    }
    const repeats = all.length - files.length;
    const note = repeats ? ` Skipped ${repeats} already in.` : '';
    const room = MAX_PINNED - pinned.length;
    if (!files.length) { prog.textContent = `Nothing new: ${repeats === 1 ? 'that one was' : 'those were all'} already in.`; return; }
    if (room <= 0) { prog.textContent = `All ${MAX_PINNED} must-include spots are used.${note}`; return; }
    await addBlobs(files.slice(0, room).map((f) => () => f), 'pinned');
    if (files.length > room) prog.textContent += ` Only ${MAX_PINNED} fit; used the first ${room}.`;
    prog.textContent += note;
  });
  $('#clearPinned').addEventListener('click', async () => {
    for (const p of photos) if (p.kind === 'pinned' && p.id !== undefined) await dbDel(p.id);
    $('#libProgress').textContent = 'Must-include photos removed.';
    await reloadAll();
  });
  $('#jokePhoto').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    for (const p of photos) if (p.kind === 'joke' && p.id !== undefined) await dbDel(p.id);
    addBlobs([() => f], 'joke');
  });
  $('#samples').addEventListener('click', () => {
    const base = Date.now() % 100000;
    addBlobs(Array.from({ length: 150 }, (_, i) => async () => {
      const r = await fetch(`https://picsum.photos/seed/mosaic${base + i}/900/1200`);
      if (!r.ok) throw new Error('download failed');
      return r.blob();
    }), 'auto');
  });
  $('#clearLib').addEventListener('click', async () => {
    if (!confirm('Remove all photos from this app? (Your real camera roll is not touched.)')) return;
    await dbClear();
    settings.seen = 0; saveSettings();
    $('#libProgress').textContent = 'Cleared.';
    await reloadAll();
  });

  $('#testForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('#testName').value.trim();
    if (!q) return;
    $('#personName').textContent = 'Looking up…';
    const ok = await useName(q, false);
    if (!ok) $('#personName').textContent = 'Not found';
  });

  function changeCols(d) {
    settings.maxCols = clamp(settings.maxCols + d, 24, 60);
    saveSettings(); syncSettingsUI();
    measure(); buildCells();
    view.level = START; view.k = 1; view.tx = 0; view.ty = minTy(START);
    requestDraw();
  }
  $('#colsMinus').addEventListener('click', () => changeCols(-2));
  $('#colsPlus').addEventListener('click', () => changeCols(2));
  $('#tint').addEventListener('input', (e) => {
    faceCache = null;
    settings.tint = e.target.value / 100;
    saveSettings(); syncSettingsUI(); requestDraw();
  });
  $('#done').addEventListener('click', () => { settingsEl.hidden = true; });

  function openSettings() {
    syncSettingsUI();
    settingsEl.hidden = false;
    settingsEl.scrollTop = 0;
  }

  // ---------- Boot ----------
  // A new width changes every tile size, so the mosaic must be rebuilt to line up.
  window.addEventListener('resize', () => {
    const oldW = W;
    measure();
    if (W !== oldW || neededRows() !== mosaicRows) {
      buildCells();
      view.level = Math.min(view.level, maxLevel); view.k = 1; view.tx = 0; view.ty = minTy(view.level);
    }
    view.ty = clamp(view.ty, minTy(view.level), 0);
    requestDraw();
  });

  (async () => {
    measure();
    await loadLibrary();
    buildCells();
    view.level = START; view.ty = minTy(START); // Photos opens 5 across, on the newest photos at the bottom
    requestDraw();
    micState();
    detector(); // load the face finder now, so the first name builds quickly
  })();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () =>
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {})
    );
  }

  // For testing from the browser console.
  // closestRepeat: smallest gap between two uses of look-alike photos anywhere in the grid.
  function stats() {
    const lastAt = new Map();
    let closest = Infinity;
    for (let i = 0; i < N; i++) {
      const g = photos[assign[i]].group;
      if (lastAt.has(g)) closest = Math.min(closest, i - lastAt.get(g));
      lastAt.set(g, i);
    }
    const C = settings.maxCols, start = N - C * mosaicRows;
    const pinnedAt = pinned.map((p) => { const k = assign.indexOf(p, start) - start; return [k % C, Math.floor(k / C)]; });
    return { photos: photos.length, groups: groupCount, window: repeatWindow(), closestRepeat: closest, pinnedAt, mosaicRows };
  }
  // Which photo each level shows at screen point (x, y) during a morph (testing aid).
  function probe(x, y) {
    const at = (v) => {
      const L = levels[v.level], cx = (x - v.tx) / v.k, cy = (y - v.ty) / v.k;
      const col = Math.floor(cx / L.t), row = Math.floor((cy - topInset) / L.t);
      if (col < 0 || col >= L.cols || row < 0) return null;
      const i = row * L.cols + col;
      return i < N ? photos[photoAt(v.level, i)].id : null;
    };
    const z = morphAt();
    return z ? { cur: at(view), other: at(otherView()) } : { cur: at(view) };
  }
  window.mosaic = { bridge: () => bridge && { level: bridge.level, dr: bridge.dr, dc: bridge.dc, start: bridge.start, size: bridge.photo.size }, similarity, viewing: () => viewing, probe, stats, settings, buildCells, measure, useName, findPerson, candidates, view, levels: () => levels, settle, morphAt: () => morphAt(), link: () => link, colourfulness, otherPhotos, faces: findFaces, target: () => target && { name: target.name, src: target.src }, library: () => photos.map((p) => ({ id: p.id, kind: p.kind, hash: p.hash, grid: p.grid, avg: p.avg })), copies: () => copiesRemoved, scan: scanPhoto };
})();
