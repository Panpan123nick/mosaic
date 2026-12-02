(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Settings ----------
  const KEY = 'mosaic.settings.v1';
  const DEFAULTS = { maxCols: 40, tint: 0.6, seed: (Math.random() * 1e9) | 0 };
  let settings = { ...DEFAULTS };
  try { settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch (_) {}
  const saveSettings = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (_) {} };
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
  // Each record: { id, thumb: Blob (400px square), full: Blob (≤1080px), avg: [r,g,b], joke?: true }
  const THUMB = 400, FULL = 1080, MAX_PHOTOS = 400;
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
      return { thumb: await canvasBlob(tc), full: await canvasBlob(fc), avg: averageColor(tc) };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // ---------- Library in memory ----------
  // photos[i] = { img (thumb), avg, full (Blob or url), ax, ay (atlas slot) }
  const ATLAS = 96, ATLAS_COLS = 16;
  let photos = [];
  let atlas = null;
  let jokeIndex = -1;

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
    const list = [];
    jokeIndex = -1;
    await Promise.all(recs.map(async (rec) => {
      const url = URL.createObjectURL(rec.thumb);
      try {
        const img = await loadImg(url);
        list.push({ id: rec.id, img, url, avg: rec.avg, full: rec.full, joke: !!rec.joke });
      } catch (_) { URL.revokeObjectURL(url); }
    }));
    list.sort((a, b) => a.id - b.id);
    photos = list.length ? list : placeholderPhotos(80);
    jokeIndex = photos.findIndex((p) => p.joke);
    // Small copies of every photo in one canvas, for drawing tiny tiles fast.
    atlas = document.createElement('canvas');
    atlas.width = ATLAS * ATLAS_COLS;
    atlas.height = ATLAS * Math.ceil(photos.length / ATLAS_COLS);
    const g = atlas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    photos.forEach((p, i) => {
      p.ax = (i % ATLAS_COLS) * ATLAS;
      p.ay = Math.floor(i / ATLAS_COLS) * ATLAS;
      const s = p.img.naturalWidth || p.img.width, t = p.img.naturalHeight || p.img.height, m = Math.min(s, t);
      g.drawImage(p.img, (s - m) / 2, (t - m) / 2, m, m, p.ax, p.ay, ATLAS, ATLAS);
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
  let tint = [];                    // cell → 'rgb()' or null
  let target = null;                // { name, desc, src, image }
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
    const cols = [3, 5, 9, 15, 25].filter((c) => c < settings.maxCols - 4);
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
    // No photo repeats within WIN positions, so you never see a duplicate on screen at normal zoom.
    const r = rng(settings.seed), P = photos.length, win = repeatWindow();
    const last = new Float64Array(P).fill(-Infinity);
    for (let i = 0; i < N; i++) {
      let p, tries = 0;
      do { p = Math.floor(r() * P); } while (i - last[p] <= win && ++tries < 50);
      assign[i] = p;
      last[p] = i;
    }
    if (jokeIndex >= 0) assign[N - 1] = jokeIndex;
    ready = false;
    if (target) { buildMosaic(target.image, target.face); ready = true; }
    updateSubtitle();
  }

  const repeatWindow = () => Math.min(48, Math.floor(photos.length * 0.45));
  const rowsOf = (li) => Math.ceil(N / levels[li].cols);
  const contentH = (li) => topInset + rowsOf(li) * levels[li].t + bottomInset;
  const minTy = (li) => Math.min(0, H - contentH(li));

  // ---------- Mosaic ----------
  function buildMosaic(image, face) {
    const C = settings.maxCols, R = mosaicRows, start = N - C * R;
    // A blurred copy fills the frame first, so any edge the photo doesn't reach blends in.
    const big = document.createElement('canvas');
    big.width = C * 4; big.height = R * 4;
    const bg = big.getContext('2d');
    const BW = big.width, BH = big.height, iw = image.naturalWidth, ih = image.naturalHeight;
    bg.imageSmoothingQuality = 'high';
    const sc = Math.max(BW / iw, BH / ih) * 1.1;
    bg.filter = 'blur(' + Math.round(BW / 14) + 'px) brightness(.8)';
    bg.drawImage(image, (BW - iw * sc) / 2, (BH - ih * sc) / 2, iw * sc, ih * sc);
    bg.filter = 'contrast(1.12) saturate(1.1)';
    if (face) {
      // Head and shoulders: the frame is ~2.2 face-widths wide, face centre at 34% from the top,
      // shrunk and shifted to stay inside the photo so no hard photo edge shows.
      const cw = Math.min(face.width * 2.2, iw, ih * BW / BH), ch = cw * BH / BW;
      const x0 = clamp(face.originX + face.width / 2 - cw / 2, 0, iw - cw);
      const y0 = clamp(face.originY + face.height / 2 - ch * 0.34, 0, ih - ch);
      const s = BW / cw;
      bg.drawImage(image, -x0 * s, -y0 * s, iw * s, ih * s);
    } else {
      // No face found: fill the width (or ~62% of the height), a little above centre.
      const s = Math.max(BW / iw, 0.62 * BH / ih);
      const dw = iw * s, dh = ih * s;
      bg.drawImage(image, (BW - dw) / 2, Math.max(0, BH * 0.44 - dh / 2), dw, dh);
    }
    const small = document.createElement('canvas');
    small.width = C; small.height = R;
    const sg = small.getContext('2d', { willReadFrequently: true });
    sg.imageSmoothingQuality = 'high';
    sg.drawImage(big, 0, 0, C, R);
    const px = sg.getImageData(0, 0, C, R).data;

    // Closest average colour, but never a photo used within the last WIN positions:
    // the colour wash fixes the rest, and no duplicates show up when zoomed in.
    const P = photos.length, win = repeatWindow();
    const last = new Float64Array(P).fill(-Infinity);
    for (let i = Math.max(0, start - win); i < start; i++) last[assign[i]] = i;
    for (let k = 0; k < C * R; k++) {
      const i = start + k;
      const r = px[k * 4], g = px[k * 4 + 1], b = px[k * 4 + 2];
      const rm = (r + 128) / 256; // "redmean" colour distance
      let pick = -1, bestD = Infinity;
      for (let p = 0; p < P; p++) {
        if (i - last[p] <= win) continue;
        const a = photos[p].avg;
        const dr = r - a[0], dg = g - a[1], db = b - a[2];
        const d = (2 + rm) * dr * dr + 4 * dg * dg + (3 - rm) * db * db;
        if (d < bestD) { bestD = d; pick = p; }
      }
      if (pick < 0) pick = assign[i];
      assign[i] = pick;
      last[pick] = i;
      tint[i] = `rgb(${r},${g},${b})`;
    }
    if (jokeIndex >= 0) assign[N - 1] = jokeIndex;
    requestDraw();
  }

  // Colour wash over each tile: strong when the tiles are tiny (the face reads),
  // faint when they are big (they look like ordinary photos).
  function tintAlpha(T) {
    const tMin = levels[maxLevel].t, tBig = W / 6;
    const x = clamp(Math.log(tBig / T) / Math.log(tBig / tMin), 0, 1);
    return settings.tint * (0.15 + 0.85 * x * x);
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
    // On the face level the wash stays strong even when magnified, so the face never dissolves.
    const a = (li === maxLevel ? settings.tint * (1 - 0.3 * clamp((k - 1) / 3, 0, 1)) : tintAlpha(T)) * alpha;
    for (let r = r0; r <= r1; r++) {
      const y = (topInset + r * t) * k + ty;
      for (let c = c0; c <= c1; c++) {
        const i = r * cols + c;
        if (i >= N) break;
        const x = c * t * k + tx;
        const p = photos[assign[i]];
        ctx.globalAlpha = alpha;
        if (small || p.img.complete === false) ctx.drawImage(atlas, p.ax, p.ay, ATLAS, ATLAS, x, y, T - gap, T - gap);
        else ctx.drawImage(p.img, x, y, T - gap, T - gap);
        if (tint[i] && a > 0) {
          ctx.globalAlpha = a;
          ctx.fillStyle = tint[i];
          ctx.fillRect(x, y, T - gap, T - gap);
        }
      }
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
    const { i, fx, fy } = cellAt(m);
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

  function settle(m) {
    // A small pinch-in on the face just magnifies it, so people can inspect the photos.
    if (view.level === maxLevel && view.k > 1.1 && view.k < 4.5) {
      const b = magnifiedBounds(view.k);
      animateTo({ k: view.k, tx: clamp(view.tx, b.x0, 0), ty: clamp(view.ty, b.y0, 0) }, 200);
      return;
    }
    const eff = levels[view.level].t * view.k;
    let best = 0;
    levels.forEach((L, j) => { if (Math.abs(Math.log(L.t / eff)) < Math.abs(Math.log(levels[best].t / eff))) best = j; });
    const entering = best === maxLevel && view.level !== maxLevel;
    switchLevel(best, m);
    const cy = (m.y - view.ty) / view.k;
    let ty = clamp(m.y - cy, minTy(best), 0);
    if (entering || best === maxLevel) ty = minTy(best); // full zoom-out always lands on the mosaic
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
      if (next && eff < Math.sqrt(levels[view.level].t * next.t)) { switchLevel(view.level + 1, m); startPinch(); }
      else if (prev && view.level !== maxLevel && eff > Math.sqrt(levels[view.level].t * prev.t)) { switchLevel(view.level - 1, m); startPinch(); }
      else {
        // limits: a little rubber band past the smallest and largest sizes
        const lo = view.level === maxLevel ? 0.85 : 0.5, hi = view.level === maxLevel ? 5 : 1.6;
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
  const viewer = $('#viewer'), viewerImg = $('#viewerImg');
  let viewerUrl = null;
  function openViewer(m) {
    if (view.k !== 1) return;
    const { i } = cellAt(m);
    const p = photos[assign[i]];
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = typeof p.full === 'string' ? null : URL.createObjectURL(p.full);
    viewerImg.src = viewerUrl || p.full;
    viewer.hidden = false;
  }
  viewer.addEventListener('click', () => { viewer.hidden = true; });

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
      if (await useName(c, true)) return;
    }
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
    if (q) useName(q, false);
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
    $('#libInfo').textContent = real
      ? `${photos.length} photos loaded${jokeIndex >= 0 ? ', joke photo set' : ''}.`
      : 'No photos yet. Showing placeholder colours. Add 150–400 of your own photos for the real look.';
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

  async function addBlobs(blobs, opts = {}) {
    const prog = $('#libProgress');
    let have = 0;
    try { have = (await dbAll()).length; } catch (_) {}
    let done = 0;
    for (const b of blobs) {
      if (!opts.joke && have + done >= MAX_PHOTOS) { prog.textContent = `Stopped at ${MAX_PHOTOS} photos.`; break; }
      try {
        const rec = await blobToRecord(await b());
        if (opts.joke) rec.joke = true;
        await dbPut(rec);
        done++;
        prog.textContent = `Adding photos… ${done}/${blobs.length}`;
      } catch (err) { prog.textContent = 'Skipped one: ' + err.message; }
    }
    prog.textContent = `Added ${done} photo${done === 1 ? '' : 's'}.`;
    await reloadAll();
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
    addBlobs(files.map((f) => () => f));
  });
  $('#jokePhoto').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    for (const p of photos) if (p.joke && p.id !== undefined) await dbDel(p.id);
    addBlobs([() => f], { joke: true });
  });
  $('#samples').addEventListener('click', () => {
    const base = Date.now() % 100000;
    addBlobs(Array.from({ length: 150 }, (_, i) => async () => {
      const r = await fetch(`https://picsum.photos/seed/mosaic${base + i}/900/1200`);
      if (!r.ok) throw new Error('download failed');
      return r.blob();
    }));
  });
  $('#clearLib').addEventListener('click', async () => {
    if (!confirm('Remove all photos from this app? (Your real camera roll is not touched.)')) return;
    await dbClear();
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
  window.mosaic = { settings, buildCells, measure, useName, findPerson, candidates, view, levels: () => levels, switchLevel, settle };
})();
