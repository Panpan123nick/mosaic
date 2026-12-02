(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Settings ----------
  const KEY = 'mosaic.settings.v1';
  const DEFAULTS = { maxCols: 50, tint: 0.6, seed: (Math.random() * 1e9) | 0, v: 2 };
  let settings = { ...DEFAULTS }, saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); settings = { ...DEFAULTS, ...saved }; } catch (_) {}
  const saveSettings = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (_) {} };
  if (saved.maxCols && saved.v !== 2) { settings.maxCols = DEFAULTS.maxCols; settings.v = 2; } // new default face resolution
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
  // (0 = flat, 1 = very busy) and its look-alike hash.
  function signature(src, sx, sy, sw, sh) {
    const c = document.createElement('canvas');
    c.width = c.height = 12;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, sx, sy, sw, sh, 0, 0, 12, 12);
    const d = g.getImageData(0, 0, 12, 12).data;
    let r = 0, gg = 0, b = 0, l2 = 0;
    for (let i = 0; i < d.length; i += 4) {
      r += d[i]; gg += d[i + 1]; b += d[i + 2];
      const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
      l2 += l * l;
    }
    const n = d.length / 4;
    const avg = [r / n, gg / n, b / n], lum = 0.3 * avg[0] + 0.59 * avg[1] + 0.11 * avg[2];
    return { avg, hash: dHash(src, sx, sy, sw, sh), busy: clamp(Math.sqrt(Math.max(0, l2 / n - lum * lum)) / 70, 0, 1) };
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
    photos.forEach((p) => { const sig = signature(atlas, p.ax, p.ay, ATLAS, ATLAS); p.hash = sig.hash; p.busy = sig.busy; });
    const hashes = photos.map((p) => p.hash);
    const root = photos.map((_, i) => i);
    const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
    for (let i = 0; i < photos.length; i++)
      for (let j = i + 1; j < photos.length; j++)
        if (lookAlike(hashes[i], hashes[j])) root[find(j)] = find(i);
    const ids = new Map();
    photos.forEach((p, i) => { const r = find(i); if (!ids.has(r)) ids.set(r, ids.size); p.group = ids.get(r); });
    groupCount = ids.size;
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
  let tint = [];                    // cell → 'rgb()' or null
  let target = null;                // { name, desc, src, image }
  let overlay = null;               // the face at high resolution, laid faintly over the mosaic
  let noseIndex = -1;               // grid cell at the tip of the nose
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
    W = window.innerWidth; H = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const [st, sb] = safeInsets();
    topInset = st + 92;
    bottomInset = sb + 78;
    // The step before the face is a smooth zoom (see settle), not another reflow.
    const cols = [3, 5, 9, 15].filter((c) => c < settings.maxCols / 2.5);
    cols.push(settings.maxCols);
    levels = cols.map((c) => ({ cols: c, t: W / c }));
    maxLevel = levels.length - 1;
  }

  const neededRows = () => Math.ceil((H - bottomInset) / levels[maxLevel].t) + 1;

  function buildCells() {
    mosaicRows = neededRows();
    const extraRows = Math.ceil(mosaicRows * 0.6);
    N = settings.maxCols * (mosaicRows + extraRows);
    assign = new Int32Array(N);
    tint = new Array(N).fill(null);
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
    ready = false;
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
    if (face) {
      // Head and shoulders: the frame is ~2.2 face-widths wide, face centre at 34% from the top,
      // shrunk and shifted to stay inside the photo so no hard photo edge shows.
      const cw = Math.min(face.width * 2.2, iw, ih * BW / BH), ch = cw * BH / BW;
      const x0 = clamp(face.originX + face.width / 2 - cw / 2, 0, iw - cw);
      const y0 = clamp(face.originY + face.height / 2 - ch * 0.34, 0, ih - ch);
      const s = BW / cw;
      bg.drawImage(image, -x0 * s, -y0 * s, iw * s, ih * s);
      nose = [(face.originX + face.width / 2 - x0) * s / S, (face.originY + face.height * 0.62 - y0) * s / S];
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
      tint[i] = `rgb(${r},${g},${b})`;
    }
    // Must-include photos: tip of the nose first, then spaced out around it.
    const SPOTS = [[0, 0], [-2, -1], [2, -1], [0, 2], [-3, 2], [3, 2], [-2, -4], [2, -4], [0, -3], [-4, 0], [4, 0], [0, 4]];
    pinned.forEach((p, j) => {
      const col = clamp(Math.round(nose[0] + SPOTS[j][0]), 0, C - 1), row = clamp(Math.round(nose[1] + SPOTS[j][1]), 0, R - 1);
      assign[start + row * C + col] = p;
    });
    if (jokeIndex >= 0) assign[N - 1] = jokeIndex;
    requestDraw();
  }

  // Colour wash over each tile: strong when the tiles are tiny (the face reads),
  // faint when they are big (they look like ordinary photos).
  // One smooth curve over tile size, so the colour builds up gradually as you zoom out.
  function tintAlpha(T) {
    const tMin = levels[maxLevel].t, tBig = W / 6;
    const x = clamp(Math.log(tBig / T) / Math.log(tBig / tMin), 0, 1);
    return settings.tint * (0.12 + 0.88 * Math.pow(x, 1.6));
  }

  // ---------- Drawing ----------
  // View: content point (cx, cy) appears on screen at (cx*k + tx, cy*k + ty).
  const view = { level: 0, k: 1, tx: 0, ty: 0 };
  let fade = null;   // old layer fading out after a level change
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
    if (fade) {
      fade.alpha = 1 - clamp((now - fade.t0) / 200, 0, 1);
      if (fade.alpha <= 0) fade = null; else more = true;
    }
    render();
    if (more) requestDraw();
  }

  function render() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, W, H);
    drawLayer(view.level, view.k, view.tx, view.ty, 1);
    if (fade) drawLayer(fade.level, fade.k, fade.tx, fade.ty, fade.alpha);
    ctx.globalAlpha = 1;
  }

  function drawLayer(li, k, tx, ty, alpha) {
    const L = levels[li], cols = L.cols, t = L.t, T = t * k;
    const rows = rowsOf(li);
    const r0 = Math.max(0, Math.floor((-ty / k - topInset) / t));
    const r1 = Math.min(rows - 1, Math.floor(((H - ty) / k - topInset) / t));
    const c0 = Math.max(0, Math.floor(-tx / k / t));
    const c1 = Math.min(cols - 1, Math.floor((W - tx) / k / t));
    const gap = T > 60 ? 4 / 3 : T > 20 ? 2 / 3 : T > 14 ? 1 / dpr : 0;
    const small = T * dpr < 110;
    // On the face level the face photo itself is laid over the tiles (finer detail than the
    // tiles alone); the wash never drops below half strength there, so the face doesn't dissolve.
    const face = li === maxLevel && overlay && target;
    const a = (face ? Math.max(tintAlpha(T), settings.tint * 0.55) : tintAlpha(T)) * alpha;
    for (let r = r0; r <= r1; r++) {
      const y = (topInset + r * t) * k + ty;
      for (let c = c0; c <= c1; c++) {
        const i = r * cols + c;
        if (i >= N) break;
        const x = c * t * k + tx;
        const p = photos[assign[i]];
        ctx.globalAlpha = alpha;
        const im = small ? null : thumbFor(p);
        if (im) ctx.drawImage(im, x, y, T - gap, T - gap);
        else ctx.drawImage(atlas, p.ax, p.ay, ATLAS, ATLAS, x, y, T - gap, T - gap);
        if (tint[i] && a > 0 && !face) {
          ctx.globalAlpha = a;
          ctx.fillStyle = tint[i];
          ctx.fillRect(x, y, T - gap, T - gap);
        }
      }
    }
    if (face && a > 0) {
      const C = settings.maxCols, startRow = N / C - mosaicRows;
      ctx.globalAlpha = a;
      ctx.drawImage(overlay, tx, (topInset + startRow * t) * k + ty, C * t * k, mosaicRows * t * k);
    }
  }

  // Which cell (and where inside it) sits under screen point m in the current view.
  function cellAt(m) {
    const L = levels[view.level];
    const cx = (m.x - view.tx) / view.k, cy = (m.y - view.ty) / view.k;
    const col = clamp(Math.floor(cx / L.t), 0, L.cols - 1);
    const row = clamp(Math.floor((cy - topInset) / L.t), 0, rowsOf(view.level) - 1);
    return { i: Math.min(N - 1, row * L.cols + col), fx: cx / L.t - col, fy: (cy - topInset) / L.t - row };
  }

  // Reflow into another level, keeping the photo under m where it is on screen.
  function switchLevel(li, m) {
    if (li === view.level) return;
    let { i, fx, fy } = cellAt(m);
    // Zooming out into the face: start with the face centred under the fingers, so it
    // grows into view as you keep pinching.
    if (li === maxLevel && view.level < li && noseIndex >= 0 && target) { i = noseIndex; fx = fy = 0.5; }
    const eff = levels[view.level].t * view.k;
    fade = { level: view.level, k: view.k, tx: view.tx, ty: view.ty, alpha: 1, t0: performance.now() };
    const L = levels[li];
    const col = i % L.cols, row = Math.floor(i / L.cols);
    view.level = li;
    view.k = eff / L.t;
    view.tx = m.x - (col + fx) * L.t * view.k;
    view.ty = m.y - (topInset + (row + fy) * L.t) * view.k;
    requestDraw();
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
  function magnifiedBounds(k) {
    return { x0: W - W * k, y0: H - contentH(maxLevel) * k };
  }

  // How far you can magnify the face before it turns back into the previous level.
  const faceZoomMax = () => levels[maxLevel - 1].t / levels[maxLevel].t;

  function settleMagnified() {
    const b = magnifiedBounds(view.k);
    animateTo({ k: view.k, tx: clamp(view.tx, b.x0, 0), ty: clamp(view.ty, b.y0, 0) }, 200);
  }

  function settle(m) {
    // On the face level you can stop anywhere between fully zoomed out and nearly the previous
    // level's size (where pinching out enters the face): the in-between stage, face big and cropped.
    if (view.level === maxLevel && view.k > 1.08 && view.k < faceZoomMax() * 0.9) { settleMagnified(); return; }
    const eff = levels[view.level].t * view.k;
    let best = 0;
    levels.forEach((L, j) => { if (Math.abs(Math.log(L.t / eff)) < Math.abs(Math.log(levels[best].t / eff))) best = j; });
    switchLevel(best, m);
    if (best === maxLevel && view.k > 1.08) { settleMagnified(); return; }
    const cy = (m.y - view.ty) / view.k;
    let ty = clamp(m.y - cy, minTy(best), 0);
    if (best === maxLevel) ty = minTy(best); // full zoom-out always lands on the whole face
    animateTo({ k: 1, tx: 0, ty });
  }

  // ---------- Touch ----------
  const pts = new Map();
  let pinch = null, drag = null;

  const mid = () => { const [a, b] = [...pts.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  const spread = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y) || 1; };

  function startPinch() {
    const m = mid();
    pinch = { d0: spread(), k0: view.k, c: { x: (m.x - view.tx) / view.k, y: (m.y - view.ty) / view.k } };
    drag = null; fling = null; anim = null;
  }

  canvas.addEventListener('pointerdown', (e) => {
    wake();
    canvas.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) startPinch();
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
      // Live reflow when pinching out (and in, except on the mosaic level, where pinching in magnifies the face).
      const eff = levels[view.level].t * k;
      const next = levels[view.level + 1], prev = levels[view.level - 1];
      view.k = k;
      view.tx = m.x - pinch.c.x * k;
      view.ty = m.y - pinch.c.y * k;
      // Into the face level as soon as you pinch out a little, so it starts big and grows into view.
      const outAt = view.level + 1 === maxLevel ? levels[view.level].t * 0.88 : next && Math.sqrt(levels[view.level].t * next.t);
      if (next && eff < outAt) { switchLevel(view.level + 1, m); startPinch(); }
      else if (prev && view.level !== maxLevel && eff > Math.sqrt(levels[view.level].t * prev.t)) { switchLevel(view.level - 1, m); startPinch(); }
      else {
        // limits: a little rubber band past the smallest and largest sizes
        const lo = view.level === maxLevel ? 0.85 : 0.5, hi = view.level === maxLevel ? faceZoomMax() * 1.2 : 1.6;
        if (k < lo || k > hi) {
          const kk = k < lo ? lo - (lo - k) * 0.3 : hi + (k - hi) * 0.3;
          view.k = kk;
          view.tx = m.x - pinch.c.x * kk;
          view.ty = m.y - pinch.c.y * kk;
        }
      }
      requestDraw();
    } else if (drag) {
      const dy = e.clientY - drag.y0;
      if (Math.abs(dy) > 6 || Math.abs(e.clientX - drag.x0) > 6) drag.moved = true;
      if (view.k > 1.01) { // magnified face: pan in both directions
        const b = magnifiedBounds(view.k);
        view.tx = clamp(drag.tx0 + e.clientX - drag.x0, b.x0, 0);
        view.ty = clamp(drag.ty0 + dy, b.y0, 0);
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

  async function openViewer(m) {
    if (view.k !== 1 && view.level !== maxLevel) return; // on the face you can tap while zoomed in
    const { i } = cellAt(m);
    const p = photos[assign[i]];
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = typeof p.full === 'string' ? null : URL.createObjectURL(p.full);
    viewerImg.src = viewerUrl || p.full;
    try { await viewerImg.decode(); } catch (_) {}
    const iw = viewerImg.naturalWidth || 1, ih = viewerImg.naturalHeight || 1, s = Math.min(W / iw, H / ih);
    vs = { cell: cellRect(i), fit: { w: iw * s, h: ih * s, x: (W - iw * s) / 2, y: (H - ih * s) / 2 } };
    viewerImg.style.width = vs.fit.w + 'px';
    viewerImg.style.height = vs.fit.h + 'px';
    viewerImg.style.transform = xf(vs.fit.x, vs.fit.y, 1);
    viewerBg.style.opacity = 1;
    viewer.hidden = false;
    const a = overRect(vs.cell);
    viewerImg.animate([{ transform: xf(a.x, a.y, a.s) }, { transform: xf(vs.fit.x, vs.fit.y, 1) }], { duration: 300, easing: EASE });
    viewerBg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 250, easing: 'ease-out' });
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

  let vdrag = null;
  viewer.addEventListener('pointerdown', (e) => {
    if (vdrag || !vs) return;
    viewer.setPointerCapture(e.pointerId);
    vdrag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t: performance.now(), hist: [[performance.now(), e.clientY]], dx: 0, dy: 0 };
  });
  viewer.addEventListener('pointermove', (e) => {
    if (!vdrag || e.pointerId !== vdrag.id) return;
    vdrag.dx = e.clientX - vdrag.x0;
    vdrag.dy = e.clientY - vdrag.y0;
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
  function updateSubtitle() {
    if (peeking) {
      subtitle.textContent = target ? (ready ? target.name : target.name + '…') : '—';
      return;
    }
    // Tells: "Items" = mic is listening, "Photos" = it isn't. Count + 1 = mosaic ready.
    const n = N + (ready ? 1 : 0);
    subtitle.textContent = n.toLocaleString('en-US') + (listening ? ' Items' : ' Photos');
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

  async function wikiSearch(q) {
    const u = 'https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&redirects=1' +
      '&generator=search&gsrlimit=4&gsrsearch=' + encodeURIComponent(q) +
      '&prop=pageimages|description&piprop=thumbnail&pithumbsize=800';
    const r = await fetch(u);
    const j = await r.json();
    const pages = Object.values((j.query && j.query.pages) || {});
    pages.sort((a, b) => a.index - b.index);
    return pages;
  }

  const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  // strict: from speech, so it must look like a person and match the words heard.
  async function findPerson(q, strict) {
    const pages = await wikiSearch(q);
    const words = norm(q).split(/\s+/).filter(Boolean);
    for (const p of pages) {
      if (!p.thumbnail) continue;
      const title = norm(p.title.replace(/\s*\(.*\)$/, ''));
      if (strict) {
        if (!PERSON.test(p.description || '')) continue;
        const lastWord = words[words.length - 1];
        const joined = title.replace(/[^a-z0-9]/g, ''); // "MrBeast" vs "mr beast"
        const sameWord = title.split(/\s+/).some((w) => w === lastWord || (lastWord.length > 4 && w.startsWith(lastWord.slice(0, 4))));
        if (!sameWord && !joined.includes(words.join('').replace(/[^a-z0-9]/g, ''))) continue;
      }
      return { name: p.title.replace(/\s*\(.*\)$/, ''), desc: p.description || '', src: p.thumbnail.source };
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
    const image = await loadImg(person.src, true);
    const face = await findFace(image);
    if (seq !== lookupSeq) return;
    target = { ...person, image, face };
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
  // Largest face in the photo, or null.
  async function findFace(image) {
    try {
      const d = await detector();
      if (!d) return null;
      const faces = d.detect(image).detections.map((x) => x.boundingBox);
      faces.sort((a, b) => b.width * b.height - a.width * a.height);
      return faces[0] || null;
    } catch (err) {
      log('face finder error: ' + err.message);
      return null;
    }
  }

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
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null, listening = false, wantListen = true, restartTimer = 0, lastInterim = '', interimTimer = 0;

  function startListening() {
    if (!SR || listening || !wantListen) return;
    try {
      rec = new SR();
      rec.lang = 'en-US';
      rec.continuous = true;
      rec.interimResults = true;
      rec.onstart = () => { listening = true; micState(); updateSubtitle(); };
      rec.onresult = (e) => {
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
      rec.onerror = (e) => {
        log('mic error: ' + e.error);
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') wantListen = false;
        micState();
      };
      rec.onend = () => {
        listening = false; micState(); updateSubtitle();
        clearTimeout(restartTimer);
        if (wantListen) restartTimer = setTimeout(startListening, 300);
      };
      rec.start();
    } catch (err) {
      log('mic start failed: ' + err.message);
    }
  }
  function stopListening() {
    wantListen = false;
    clearTimeout(restartTimer);
    try { rec && rec.stop(); } catch (_) {}
  }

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
    await reloadAll();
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
    // Photos already in the library (or look-alikes of them) are skipped, not re-added.
    const sameColour = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 24;
    const fresh = scans.filter((x) => !photos.some((p) => p.id !== undefined && lookAlike(p.hash, x.hash, 12) && sameColour(p.avg, x.avg)));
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
    await addBlobs(add.map((f) => () => f), 'auto');
    prog.textContent = `Done: ${add.length} of these ${total} made the cut` +
      (already ? ` (${already} were already in).` : '.') + ' Add another batch any time.';
  }


  async function reloadAll() {
    await loadLibrary();
    buildCells();
    view.level = 0; view.k = 1; view.tx = 0; view.ty = minTy(0);
    requestDraw();
  }

  $('#addPhotos').addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) choosePhotos(files);
  });
  $('#pinPhotos').addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    const room = MAX_PINNED - pinned.length;
    if (files.length > room) $('#libProgress').textContent = `Only ${MAX_PINNED} must-include photos fit; using the first ${Math.max(0, room)}.`;
    if (room > 0) addBlobs(files.slice(0, room).map((f) => () => f), 'pinned');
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
    view.level = 0; view.k = 1; view.tx = 0; view.ty = minTy(0);
    requestDraw();
  }
  $('#colsMinus').addEventListener('click', () => changeCols(-2));
  $('#colsPlus').addEventListener('click', () => changeCols(2));
  $('#tint').addEventListener('input', (e) => {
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
    view.ty = minTy(0); // Photos opens on the newest photos, at the bottom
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
  window.mosaic = { stats, settings, buildCells, measure, useName, findPerson, candidates, view, levels: () => levels, switchLevel, settle };
})();
