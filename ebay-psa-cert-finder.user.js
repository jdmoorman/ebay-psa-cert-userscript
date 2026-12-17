// ==UserScript==
// @name         eBay PSA Cert Finder
// @namespace    https://github.com/jdmoorman/ebay-psa-cert-userscript
// @version      0.1.1
// @description  Reads PSA cert numbers from listing photos on eBay search results and flags listings whose cert falls in your range.
// @author       jdmoorman
// @license      MIT
// @match        https://www.ebay.com/sch/*
// @match        https://www.ebay.com/b/*
// @require      https://cdn.jsdelivr.net/npm/zxing-wasm@3.1.8/dist/iife/reader/index.js
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      cdn.jsdelivr.net
// @connect      i.ebayimg.com
// @connect      www.ebay.com
// @run-at       document-idle
// @noframes
// @downloadURL  https://raw.githubusercontent.com/jdmoorman/ebay-psa-cert-userscript/main/ebay-psa-cert-finder.user.js
// @updateURL    https://raw.githubusercontent.com/jdmoorman/ebay-psa-cert-userscript/main/ebay-psa-cert-finder.user.js
// ==/UserScript==

/* global ZXingWASM, GM, GM_xmlhttpRequest, GM_getValue, GM_setValue */

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------
  const ZXING_VERSION = '3.1.8';
  const WASM_URL = `https://cdn.jsdelivr.net/npm/zxing-wasm@${ZXING_VERSION}/dist/reader/zxing_reader.wasm`;
  const WASM_SHA256 = '8451d7fe72f3d8e9ced56c7b6805e8bab88a0c218bfcd25c47c0a999e8188f3d';
  const STORE_PREFIX = 'psaCertFinder.';
  const CACHE_MAX = 4000; // listings remembered
  const NEG_TTL_MS = 7 * 24 * 3600 * 1000; // re-check "no cert found" listings after a week
  const MOBILE = window.matchMedia('(pointer: coarse)').matches;
  const SCAN_CONCURRENCY = MOBILE ? 2 : 3; // parallel photo downloads/decodes
  const DEEP_GAP_MS = 1500; // pause between listing-page fetches (be polite to eBay)
  const MAX_DEEP_PHOTOS = 5; // extra photos to try per listing during deep scan
  const LOOKAHEAD = '400px 0px'; // start scanning cards slightly before they scroll into view

  const imgUrl = (id) => `https://i.ebayimg.com/images/g/${id}/s-l1600.webp`;
  const log = (...a) => console.debug('[PSA Cert Finder]', ...a);
  const warn = (...a) => console.warn('[PSA Cert Finder]', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------------------
  // Cert number parsing
  // ---------------------------------------------------------------------------
  const CERT_LABEL_RE = /\bcert(?:ification)?\.?\s*(?:number|num\.?|no\.?|#)?\s*[:#]?\s*(\d{7,10})\b/gi;

  /** A barcode payload -> cert number, or null. Handles plain digits and PSA QR links (…/cert/123456789). */
  function certFromBarcode(text) {
    if (!text) return null;
    const url = text.match(/cert\/(\d{7,10})\b/i);
    if (url) return url[1];
    const t = text.trim();
    return /^\d{7,10}$/.test(t) ? t : null;
  }

  /** Cert numbers explicitly labelled in free text ("Cert #12345678", "Certification Number: …"). */
  function certsFromLabelledText(text) {
    const out = new Set();
    for (const m of (text || '').matchAll(CERT_LABEL_RE)) out.add(m[1]);
    return [...out];
  }

  // ---------------------------------------------------------------------------
  // eBay image ids
  // ---------------------------------------------------------------------------
  const IMG_G_RE = /i\.ebayimg\.com\/(?:thumbs\/)?images\/g\/([A-Za-z0-9~_-]{6,})\/s-l\d+/g;
  const IMG_Z_RE = /i\.ebayimg\.com\/\d+\/s\/[A-Za-z0-9=_-]+\/z\/([A-Za-z0-9~_-]{6,})\//g;

  function imageIdsIn(str) {
    const ids = [];
    for (const re of [IMG_G_RE, IMG_Z_RE]) for (const m of (str || '').matchAll(re)) if (!ids.includes(m[1])) ids.push(m[1]);
    return ids;
  }

  // ---------------------------------------------------------------------------
  // Storage (GM storage when available, localStorage otherwise)
  // ---------------------------------------------------------------------------
  const hasGM4 = (fn) => typeof GM !== 'undefined' && GM && typeof GM[fn] === 'function';

  const store = {
    async get(key, fallback) {
      try {
        let v;
        if (hasGM4('getValue')) v = await GM.getValue(STORE_PREFIX + key);
        else if (typeof GM_getValue === 'function') v = GM_getValue(STORE_PREFIX + key);
        else v = localStorage.getItem(STORE_PREFIX + key);
        if (v === undefined || v === null) return fallback;
        return typeof v === 'string' ? JSON.parse(v) : v;
      } catch (e) {
        warn('storage read failed', e);
        return fallback;
      }
    },
    async set(key, value) {
      const s = JSON.stringify(value);
      try {
        if (hasGM4('setValue')) await GM.setValue(STORE_PREFIX + key, s);
        else if (typeof GM_setValue === 'function') GM_setValue(STORE_PREFIX + key, s);
        else localStorage.setItem(STORE_PREFIX + key, s);
      } catch (e) {
        warn('storage write failed', e);
      }
    },
  };

  /** Small IndexedDB key/value store on the eBay origin, used to cache the ~1 MB decoder binary. */
  function idb(mode, fn) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('psa-cert-finder', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('kv');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('kv', mode);
        const req = fn(tx.objectStore('kv'));
        tx.oncomplete = () => { db.close(); resolve(req && req.result); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  }
  const idbGet = (k) => idb('readonly', (s) => s.get(k)).catch(() => null);
  const idbPut = (k, v) => idb('readwrite', (s) => s.put(v, k)).catch(() => null);

  // ---------------------------------------------------------------------------
  // Network helpers
  // ---------------------------------------------------------------------------
  /** Cross-origin GET via the userscript manager (not subject to eBay's page CSP). */
  function gmRequest(url, responseType = 'text') {
    const fn = hasGM4('xmlHttpRequest') ? GM.xmlHttpRequest : typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null;
    if (!fn) return Promise.reject(new Error('GM.xmlHttpRequest unavailable'));
    return new Promise((resolve, reject) => {
      const ret = fn({
        method: 'GET',
        url,
        responseType,
        timeout: 30000,
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) resolve(responseType === 'text' ? res.responseText : res.response);
          else reject(new Error(`HTTP ${res.status} for ${url}`));
        },
        onerror: () => reject(new Error(`network error for ${url}`)),
        ontimeout: () => reject(new Error(`timeout for ${url}`)),
      });
      if (ret && typeof ret.catch === 'function') ret.catch(reject);
    });
  }

  /** Copy anything buffer-like into a plain ArrayBuffer owned by this realm. */
  function toArrayBuffer(x) {
    if (!x) throw new Error('empty response');
    const u8 = ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : new Uint8Array(x);
    return u8.slice().buffer;
  }

  async function sha256Hex(buf) {
    if (!(window.crypto && crypto.subtle)) return null;
    const h = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // ---------------------------------------------------------------------------
  // Barcode decoder (zxing-wasm, with the browser's BarcodeDetector as a fallback)
  // ---------------------------------------------------------------------------
  const ZX_OPTIONS = {
    formats: ['Code128', 'ITF', 'QRCode'], // PSA: Code128 (9-digit certs), ITF (older 8-digit), QR on slab backs
    tryHarder: true,
    tryRotate: false,
    tryInvert: false,
    tryDownscale: false,
    maxNumberOfSymbols: 8,
  };

  const status = { decoder: 'not loaded', deepPaused: false, notice: '' };

  async function loadWasm() {
    const key = `zxing_reader_${ZXING_VERSION}`;
    const cached = await idbGet(key);
    if (cached && cached.byteLength > 100000) return cached;
    let buf;
    try {
      buf = toArrayBuffer(await gmRequest(WASM_URL, 'arraybuffer'));
    } catch (e) {
      log('GM download of decoder failed, trying fetch()', e);
      const res = await fetch(WASM_URL);
      if (!res.ok) throw new Error(`decoder download failed: HTTP ${res.status}`);
      buf = await res.arrayBuffer();
    }
    const hex = await sha256Hex(buf);
    if (hex && hex !== WASM_SHA256) throw new Error('decoder download was corrupted (checksum mismatch)');
    idbPut(key, buf);
    return buf;
  }

  let decoderPromise = null;
  function getDecoder() {
    if (decoderPromise) return decoderPromise;
    decoderPromise = (async () => {
      let zxErr = null;
      if (typeof ZXingWASM !== 'undefined') {
        try {
          status.decoder = 'loading…';
          updatePanel();
          const wasmBinary = await loadWasm();
          await ZXingWASM.prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });
          status.decoder = 'ready (zxing)';
          updatePanel();
          return {
            read: async (imageData, extra) => {
              const res = await ZXingWASM.readBarcodes(imageData, { ...ZX_OPTIONS, ...extra });
              return res.map((r) => r.text);
            },
          };
        } catch (e) {
          zxErr = e;
          warn('zxing failed to initialise', e);
        }
      } else {
        zxErr = new Error('zxing library did not load (@require)');
      }
      if ('BarcodeDetector' in window) {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        const formats = ['code_128', 'itf', 'qr_code'].filter((f) => supported.includes(f));
        if (formats.length) {
          const det = new window.BarcodeDetector({ formats });
          status.decoder = `ready (built-in; zxing failed: ${zxErr && zxErr.message})`;
          updatePanel();
          return { read: async (imageData) => (await det.detect(imageData)).map((b) => b.rawValue) };
        }
      }
      status.decoder = `FAILED: ${zxErr && zxErr.message}`;
      updatePanel();
      throw zxErr || new Error('no barcode decoder available');
    })();
    return decoderPromise;
  }

  // ---------------------------------------------------------------------------
  // Image loading + decoding pipeline
  // ---------------------------------------------------------------------------
  const work = document.createElement('canvas');
  const wctx = work.getContext('2d', { willReadFrequently: true });

  function loadImg(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous'; // i.ebayimg.com sends Access-Control-Allow-Origin: *
      img.decoding = 'async';
      const timer = setTimeout(() => { img.src = ''; reject(new Error('image load timed out')); }, 30000);
      img.onload = () => { clearTimeout(timer); resolve(img); };
      img.onerror = () => { clearTimeout(timer); reject(new Error('image failed to load')); };
      img.src = url;
    });
  }

  function canReadPixels(src) {
    try {
      work.width = work.height = 1;
      wctx.drawImage(src, 0, 0, 1, 1);
      wctx.getImageData(0, 0, 1, 1);
      return true;
    } catch {
      return false;
    }
  }

  /** Full-size listing photo as something drawable on a canvas. */
  async function loadPhoto(imgId) {
    const url = imgUrl(imgId);
    try {
      const img = await loadImg(url);
      if (canReadPixels(img)) return { src: img, w: img.naturalWidth, h: img.naturalHeight, release: () => { img.src = ''; } };
    } catch (e) {
      log('plain image load failed, falling back to GM request', imgId, e);
    }
    const buf = toArrayBuffer(await gmRequest(url, 'arraybuffer'));
    const bmp = await createImageBitmap(new Blob([buf], { type: 'image/webp' }));
    return { src: bmp, w: bmp.width, h: bmp.height, release: () => bmp.close && bmp.close() };
  }

  /** Crop region r (source pixels) scaled by `scale` -> ImageData. `sharp` uses a Lanczos-3 resample (crisper bars). */
  function grab(src, r, scale, sharp = false) {
    let w = Math.max(1, Math.round(r.w * scale));
    let h = Math.max(1, Math.round(r.h * scale));
    const maxPx = 6e6; // stay well inside iOS canvas limits
    if (w * h > maxPx) {
      const k = Math.sqrt(maxPx / (w * h));
      w = Math.round(w * k);
      h = Math.round(h * k);
    }
    if (sharp) {
      const sw = Math.max(1, Math.round(r.w));
      const sh = Math.max(1, Math.round(r.h));
      work.width = sw;
      work.height = sh;
      wctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, sw, sh);
      return lanczosGray(wctx.getImageData(0, 0, sw, sh), w, h);
    }
    work.width = w;
    work.height = h;
    wctx.imageSmoothingEnabled = true;
    wctx.imageSmoothingQuality = 'high';
    wctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, w, h);
    return wctx.getImageData(0, 0, w, h);
  }

  /** Separable Lanczos-3 resize of an RGBA ImageData to a grayscale ImageData of size w x h. */
  function lanczosGray(img, w, h) {
    const { width: sw, height: sh, data } = img;
    const gray = new Float32Array(sw * sh);
    for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
    const kernel = (x) => {
      if (x === 0) return 1;
      if (x <= -3 || x >= 3) return 0;
      const px = Math.PI * x;
      return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
    };
    // Precompute 1-D weights for one axis.
    const weights = (srcLen, dstLen) => {
      const ratio = srcLen / dstLen;
      const support = 3 * Math.max(1, ratio);
      const fscale = Math.max(1, ratio);
      const idx = [];
      const wts = [];
      for (let d = 0; d < dstLen; d++) {
        const center = (d + 0.5) * ratio - 0.5;
        const lo = Math.max(0, Math.ceil(center - support));
        const hi = Math.min(srcLen - 1, Math.floor(center + support));
        let sum = 0;
        const ws = [];
        for (let s = lo; s <= hi; s++) { const v = kernel((s - center) / fscale); ws.push(v); sum += v; }
        idx.push(lo);
        wts.push(ws.map((v) => v / (sum || 1)));
      }
      return { idx, wts };
    };
    const hx = weights(sw, w);
    const tmp = new Float32Array(w * sh);
    for (let y = 0; y < sh; y++) {
      const row = y * sw;
      for (let x = 0; x < w; x++) {
        const lo = hx.idx[x];
        const ws = hx.wts[x];
        let acc = 0;
        for (let k = 0; k < ws.length; k++) acc += gray[row + lo + k] * ws[k];
        tmp[y * w + x] = acc;
      }
    }
    const vy = weights(sh, h);
    const out = new ImageData(w, h);
    const o = out.data;
    for (let y = 0; y < h; y++) {
      const lo = vy.idx[y];
      const ws = vy.wts[y];
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let k = 0; k < ws.length; k++) acc += tmp[(lo + k) * w + x] * ws[k];
        const v = acc < 0 ? 0 : acc > 255 ? 255 : acc;
        const j = (y * w + x) * 4;
        o[j] = o[j + 1] = o[j + 2] = v;
        o[j + 3] = 255;
      }
    }
    return out;
  }

  /** Locate the red PSA label border in the top 60% of the photo (on a downscaled copy). */
  function findLabel(src, W, H) {
    const SW = 480;
    const k = SW / W;
    const SH = Math.max(1, Math.round(H * 0.6 * k));
    work.width = SW;
    work.height = SH;
    wctx.drawImage(src, 0, 0, W, H * 0.6, 0, 0, SW, SH);
    const d = wctx.getImageData(0, 0, SW, SH).data;
    const isRed = (i) => d[i] > 140 && d[i] - d[i + 1] > 70 && d[i] - d[i + 2] > 60;
    const thr = SW * 0.12;
    let top = -1;
    let bottom = -1;
    for (let y = 0; y < SH; y++) {
      let c = 0;
      for (let x = 0, i = y * SW * 4; x < SW; x++, i += 4) if (isRed(i)) c++;
      if (c > thr) {
        if (top < 0) top = y;
        bottom = y;
      }
    }
    if (top < 0 || bottom - top < SH * 0.05) return null;
    let left = SW;
    let right = 0;
    for (let y = top; y <= bottom; y++) {
      for (let x = 0, i = y * SW * 4; x < SW; x++, i += 4) {
        if (isRed(i)) {
          if (x < left) left = x;
          if (x > right) right = x;
        }
      }
    }
    const pad = (bottom - top) * 0.1;
    const x0 = Math.max(0, (left - pad) / k);
    const y0 = Math.max(0, (top - pad) / k);
    const x1 = Math.min(W, (right + 1 + pad) / k);
    const y1 = Math.min(H, (bottom + 1 + pad) / k);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /**
   * Try progressively more expensive crops/scales until a cert barcode is read.
   * Order chosen from an in-browser test on 60 real listings (55/60 read; the cheap first step alone reads 39).
   * Steps: [region, scale, sharp (Lanczos) resample, extra zxing options]
   */
  async function scanPhoto(imgId) {
    const dec = await getDecoder();
    const photo = await loadPhoto(imgId);
    try {
      const W = photo.w;
      const H = photo.h;
      const full = { x: 0, y: 0, w: W, h: H };
      const top = { x: 0, y: 0, w: W, h: Math.round(H * 0.4) };
      const label = findLabel(photo.src, W, H);
      const plan = [
        [top, 1, false],
        [top, 1.5, true],
        [top, 1.25, true],
      ];
      if (label) plan.push([label, 2.5, true], [label, 2, false]);
      plan.push([full, 1.5, false, { tryRotate: true }]);
      for (const [region, scale, sharp, extra] of plan) {
        const texts = await dec.read(grab(photo.src, region, scale, sharp), extra);
        const certs = [...new Set(texts.map(certFromBarcode).filter(Boolean))];
        if (certs.length) return certs;
        await sleep(0); // let the page breathe between attempts
      }
      return [];
    } finally {
      photo.release();
    }
  }

  // ---------------------------------------------------------------------------
  // Deep scan: the listing page (item specifics + other photos)
  // ---------------------------------------------------------------------------
  function looksLikeBotCheck(res, html) {
    if (res.status === 403 || res.status === 429) return true;
    if (/splashui|captcha/i.test(res.url || '')) return true;
    const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
    return /security measure|pardon our interruption|access denied|verify/i.test(title);
  }

  function certsFromItemHtml(html) {
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;|&#160;/g, ' ')
      .replace(/\s+/g, ' ');
    const certs = new Set(certsFromLabelledText(text));
    // Item specifics are sometimes only present as JSON inside <script>.
    for (const m of html.matchAll(/"Certification Number"[^0-9]{0,80}?"(\d{7,10})"/gi)) certs.add(m[1]);
    return [...certs];
  }

  /** Photo ids from the listing's own gallery only (never "similar items" further down the page). */
  function galleryImageIds(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const ids = [];
    const add = (list) => list.forEach((id) => { if (!ids.includes(id)) ids.push(id); });
    const gallerySel = [
      '.ux-image-carousel',
      '.ux-image-carousel-item',
      '.ux-image-filmstrip-carousel',
      '.ux-image-grid',
      '[class*="image-carousel"]',
      '[class*="picture-panel"]',
      '#PicturePanel',
      '.vi-image-gallery',
    ].join(',');
    doc.querySelectorAll(gallerySel).forEach((n) => add(imageIdsIn(n.outerHTML)));
    doc.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
      try {
        const walk = (o) => {
          if (!o || typeof o !== 'object') return;
          if (Array.isArray(o)) return o.forEach(walk);
          if (/Product/i.test(o['@type'] || '') && o.image) add(imageIdsIn(JSON.stringify(o.image)));
          Object.values(o).forEach((v) => typeof v === 'object' && walk(v));
        };
        walk(JSON.parse(s.textContent));
      } catch { /* ignore malformed JSON-LD */ }
    });
    const og = doc.querySelector('meta[property="og:image"]');
    if (og) add(imageIdsIn(og.getAttribute('content')));
    return ids;
  }

  async function fetchItemPage(itemId) {
    const url = `https://www.ebay.com/itm/${itemId}`;
    const res = await fetch(url, { credentials: 'include' });
    const html = await res.text();
    if (looksLikeBotCheck(res, html)) {
      const e = new Error('eBay asked for a verification check');
      e.botCheck = true;
      throw e;
    }
    if (!res.ok) throw new Error(`listing page HTTP ${res.status}`);
    return html;
  }

  async function deepScan(itemId, mainImgId) {
    const html = await fetchItemPage(itemId);
    const fromText = certsFromItemHtml(html);
    if (fromText.length) return { c: fromText, s: 'listing details' };
    const photos = galleryImageIds(html).filter((id) => id !== mainImgId).slice(0, MAX_DEEP_PHOTOS);
    for (let i = 0; i < photos.length; i++) {
      const certs = await scanPhoto(photos[i]);
      if (certs.length) return { c: certs, s: 'another listing photo' };
    }
    return { c: [], s: null };
  }

  // ---------------------------------------------------------------------------
  // Task queues
  // ---------------------------------------------------------------------------
  function makeQueue(concurrency, gapMs = 0) {
    const jobs = [];
    let running = 0;
    const pump = () => {
      while (running < concurrency && jobs.length) {
        const job = jobs.shift();
        running++;
        Promise.resolve()
          .then(job)
          .catch((e) => warn('job failed', e))
          .then(() => sleep(gapMs))
          .then(() => { running--; pump(); updatePanel(); });
      }
    };
    return {
      push(job) { jobs.push(job); pump(); },
      get size() { return jobs.length + running; },
    };
  }
  const scanQueue = makeQueue(SCAN_CONCURRENCY);
  const deepQueue = makeQueue(1, DEEP_GAP_MS);

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  let settings = { min: null, max: null, deep: true };
  let cache = {}; // itemId -> { c: certs[], s: source, i: imgId, t: time, d: deepDone }
  const recsById = new Map(); // itemId -> [rec]
  const elToRec = new WeakMap();
  const inflight = new Map(); // itemId -> 'scan' | 'deep'

  let saveTimer = null;
  function saveCacheSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const keys = Object.keys(cache);
      if (keys.length > CACHE_MAX) {
        keys.sort((a, b) => cache[a].t - cache[b].t).slice(0, keys.length - CACHE_MAX).forEach((k) => delete cache[k]);
      }
      store.set('cache', cache);
    }, 1500);
  }

  function setResult(itemId, patch) {
    cache[itemId] = { ...(cache[itemId] || { c: [] }), ...patch, t: Date.now() };
    saveCacheSoon();
    (recsById.get(itemId) || []).forEach((rec) => { rec.view = 'result'; render(rec); });
    updatePanel();
  }

  function setView(itemId, view, msg) {
    (recsById.get(itemId) || []).forEach((rec) => { rec.view = view; rec.msg = msg; render(rec); });
  }

  function inRange(cert) {
    const n = Number(cert);
    const { min, max } = settings;
    if (min == null && max == null) return null; // no range configured
    return (min == null || n >= min) && (max == null || n <= max);
  }

  // ---------------------------------------------------------------------------
  // Finding listing cards on the page (layout-agnostic: any small container with one /itm/ link + a photo)
  // ---------------------------------------------------------------------------
  const ITEM_RE = /\/itm\/(?:[^/?#]*\/)?(\d{9,15})(?:[/?#]|$)/;

  function itemIdOf(a) {
    const m = (a.getAttribute('href') || '').match(ITEM_RE);
    return m ? m[1] : null;
  }

  function cardImageId(card) {
    for (const el of card.querySelectorAll('img, source')) {
      for (const attr of el.attributes) {
        const ids = imageIdsIn(attr.value);
        if (ids.length) return ids[0];
      }
    }
    return null;
  }

  /** The whole listing card for a link: the OUTERMOST ancestor that still contains only this one listing.
   *  (eBay photo carousels put each photo in its own <li>, so the nearest <li> is not the card.) */
  function cardFor(a, itemId) {
    const marked = a.closest('[data-listingid], .s-card, .s-item, .su-item-card, .s-item-card');
    if (marked && !marked.closest('.carousel__list')) return marked;
    let best = null;
    for (let el = a.parentElement; el && el !== document.body; el = el.parentElement) {
      const ids = new Set([...el.querySelectorAll('a[href*="/itm/"]')].map(itemIdOf).filter(Boolean));
      if (ids.size !== 1 || !ids.has(itemId)) break;
      if (el.tagName === 'LI' || el.matches('[data-listingid]')) best = el;
    }
    return best;
  }

  function findCards() {
    // Re-attach badges that eBay wiped while re-rendering a card.
    recsById.forEach((recs) => recs.forEach((rec) => {
      if (rec.el.isConnected && rec.badge && !rec.badge.isConnected) { mountBadge(rec); }
    }));
    for (const a of document.querySelectorAll('a[href*="/itm/"]')) {
      const itemId = itemIdOf(a);
      if (!itemId || a.closest('[aria-hidden="true"], #psa-cf-panel')) continue;
      const card = cardFor(a, itemId);
      if (!card || elToRec.has(card)) continue;
      const ids = new Set([...card.querySelectorAll('a[href*="/itm/"]')].map(itemIdOf).filter(Boolean));
      if (ids.size !== 1) continue; // a carousel/section, not a single listing
      const titleEl = card.querySelector('.s-card__title, .s-item__title, [role="heading"]');
      const rec = { el: card, itemId, title: (titleEl || a).textContent.trim(), view: 'idle', msg: '' };
      elToRec.set(card, rec);
      if (!recsById.has(itemId)) recsById.set(itemId, []);
      recsById.get(itemId).push(rec);
      mountBadge(rec);
      io.observe(card);
    }
    updatePanel();
  }

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      const rec = elToRec.get(e.target);
      if (rec) start(rec);
    }
  }, { rootMargin: LOOKAHEAD });

  // ---------------------------------------------------------------------------
  // Per-listing workflow
  // ---------------------------------------------------------------------------
  function isFresh(entry) {
    return entry.c.length > 0 || Date.now() - entry.t < NEG_TTL_MS;
  }

  function start(rec) {
    const { itemId } = rec;
    const imgId = cardImageId(rec.el);
    const cached = cache[itemId];
    if (cached && isFresh(cached) && (!imgId || !cached.i || cached.i === imgId)) {
      rec.view = 'result';
      render(rec);
      if (!cached.c.length && !cached.d && settings.deep) enqueueDeep(itemId);
      return;
    }
    if (inflight.has(itemId)) return; // another card for the same listing is already being scanned
    const fromTitle = certsFromLabelledText(rec.title);
    if (fromTitle.length) {
      setResult(itemId, { c: fromTitle, s: 'listing title', i: imgId });
      return;
    }
    inflight.set(itemId, 'scan');
    setView(itemId, 'queued');
    scanQueue.push(() => scanMain(rec));
  }

  async function scanMain(rec) {
    const { itemId } = rec;
    try {
      let imgId = cardImageId(rec.el);
      for (let i = 0; !imgId && i < 5; i++) { await sleep(800); imgId = cardImageId(rec.el); } // lazy-loaded thumbnails
      if (!imgId) {
        // Photo not rendered yet: free the slot and retry when the card scrolls into view again.
        inflight.delete(itemId);
        setView(itemId, 'idle');
        io.observe(rec.el);
        return;
      }
      setView(itemId, 'scanning');
      const certs = await scanPhoto(imgId);
      setResult(itemId, { c: certs, s: certs.length ? 'barcode in main photo' : null, i: imgId, d: false });
      inflight.delete(itemId);
      if (!certs.length && settings.deep) enqueueDeep(itemId);
    } catch (e) {
      inflight.delete(itemId);
      warn('scan failed', itemId, e);
      setView(itemId, 'error', e.message);
    }
  }

  function enqueueDeep(itemId) {
    if (inflight.has(itemId) || status.deepPaused) return;
    inflight.set(itemId, 'deep');
    setView(itemId, 'deepQueued');
    deepQueue.push(async () => {
      try {
        if (status.deepPaused) { setView(itemId, 'result'); return; }
        setView(itemId, 'deep');
        const r = await deepScan(itemId, cache[itemId] && cache[itemId].i);
        setResult(itemId, { c: r.c, s: r.s, d: true });
      } catch (e) {
        if (e.botCheck) {
          status.deepPaused = true;
          status.notice = 'eBay asked for a verification check, so listing checks are paused. Open any listing normally to clear it, then reload this page.';
        }
        warn('deep scan failed', itemId, e);
        if (e.botCheck) setView(itemId, 'result');
        else setResult(itemId, { c: [], s: null, d: true, e: e.message });
      } finally {
        inflight.delete(itemId);
        updatePanel();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // UI: badges
  // ---------------------------------------------------------------------------
  const CSS = `
  .psa-cf-badge{display:block!important;position:absolute!important;top:6px!important;left:6px!important;right:auto!important;bottom:auto!important;
    width:auto!important;height:auto!important;z-index:5;max-width:calc(100% - 12px);box-sizing:border-box;
    font:600 12px/1.25 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;padding:4px 7px;border-radius:6px;
    color:#fff;background:rgba(0,0,0,.55);box-shadow:0 1px 3px rgba(0,0,0,.3);pointer-events:auto;cursor:default;
    white-space:normal;word-break:break-word;letter-spacing:.1px}
  .psa-cf-badge a{color:inherit;text-decoration:underline;text-underline-offset:2px}
  .psa-cf-badge.psa-cf-match{background:#1a7f37}
  .psa-cf-badge.psa-cf-nomatch{background:#b42318}
  .psa-cf-badge.psa-cf-norange{background:#0969da}
  .psa-cf-badge.psa-cf-none{background:rgba(90,90,90,.85)}
  .psa-cf-badge.psa-cf-error{background:#9a6700}
  .psa-cf-badge.psa-cf-tap{cursor:pointer}
  #psa-cf-fab{position:fixed;right:12px;bottom:12px;z-index:2147483646;border:0;border-radius:20px;padding:9px 14px;
    font:700 14px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#fff;background:#1f2328;
    box-shadow:0 2px 8px rgba(0,0,0,.35);cursor:pointer}
  #psa-cf-panel{position:fixed;right:12px;bottom:58px;z-index:2147483647;width:min(340px,calc(100vw - 24px));box-sizing:border-box;
    background:#fff;color:#1f2328;border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.3);padding:14px 16px;
    font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}
  #psa-cf-panel[hidden]{display:none}
  #psa-cf-panel h2{font-size:16px;margin:0 0 10px}
  #psa-cf-panel label{display:block;margin:8px 0 2px;font-weight:600}
  #psa-cf-panel .psa-cf-row{display:flex;gap:8px}
  #psa-cf-panel .psa-cf-row > div{flex:1}
  #psa-cf-panel input[type=text]{width:100%;box-sizing:border-box;font-size:16px;padding:6px 8px;border:1px solid #d0d7de;border-radius:6px}
  #psa-cf-panel .psa-cf-check{display:flex;gap:8px;align-items:flex-start;font-weight:400;margin-top:12px}
  #psa-cf-panel .psa-cf-hint{color:#59636e;font-size:12px;margin-top:4px}
  #psa-cf-panel .psa-cf-stats{margin-top:12px;font-size:13px}
  #psa-cf-panel .psa-cf-notice{margin-top:8px;font-size:13px;color:#9a6700}
  #psa-cf-panel .psa-cf-buttons{display:flex;gap:8px;margin-top:12px}
  #psa-cf-panel button{font-size:14px;padding:6px 10px;border-radius:6px;border:1px solid #d0d7de;background:#f6f8fa;cursor:pointer}
  `;

  function injectCss() {
    const style = document.createElement('style');
    style.id = 'psa-cf-style';
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function mountBadge(rec) {
    const media = rec.el.querySelector('.su-card-container__media, .s-card__media-wrapper, .su-media-container, .s-item__image-section, .s-item__image');
    const img = rec.el.querySelector('img');
    const link = img && img.closest('a');
    const host = media || (link && rec.el.contains(link) && link.parentElement ? link.parentElement : img ? img.parentElement : rec.el);
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const badge = document.createElement('psa-cf-badge'); // custom tag: eBay styles `.su-image > div` to fill the photo
    badge.className = 'psa-cf-badge';
    badge.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.closest('a')) return; // cert link opens psacard.com in a new tab
      e.preventDefault();
      const entry = cache[rec.itemId];
      if (rec.view === 'result' && entry && !entry.c.length && !entry.d && !inflight.has(rec.itemId)) {
        status.deepPaused = false;
        enqueueDeep(rec.itemId);
      } else if (rec.view === 'error') {
        start(rec);
      }
    });
    host.appendChild(badge);
    rec.badge = badge;
    render(rec);
  }

  function render(rec) {
    const b = rec.badge;
    if (!b) return;
    const entry = cache[rec.itemId];
    let cls = '';
    let html = '';
    let title = '';
    switch (rec.view) {
      case 'idle':
      case 'queued': html = 'PSA…'; break;
      case 'scanning': html = 'Reading cert…'; break;
      case 'deepQueued': html = 'No cert in photo · checking listing soon…'; break;
      case 'deep': html = 'Checking listing…'; break;
      case 'error': cls = 'psa-cf-error psa-cf-tap'; html = 'Error · tap to retry'; title = rec.msg || ''; break;
      default: {
        if (!entry) { html = 'PSA…'; break; }
        if (entry.c.length) {
          const flags = entry.c.map(inRange);
          const anyMatch = flags.some((f) => f === true);
          cls = flags[0] === null ? 'psa-cf-norange' : anyMatch ? 'psa-cf-match' : 'psa-cf-nomatch';
          const prefix = flags[0] === null ? 'Cert' : anyMatch ? '✓ In range' : '✗ Out of range';
          const links = entry.c
            .map((c) => `<a href="https://www.psacard.com/cert/${c}" target="_blank" rel="noopener noreferrer">${c}</a>`)
            .join(', ');
          html = `${prefix}: ${links}`;
          title = `Found via ${entry.s || 'scan'}. Tap the number to verify on psacard.com.`;
        } else if (entry.d) {
          cls = 'psa-cf-none';
          html = 'No cert found';
          title = 'No readable barcode in the photos and no cert number in the listing details.';
        } else {
          cls = 'psa-cf-none psa-cf-tap';
          html = status.deepPaused ? 'No cert in photo (listing checks paused)' : 'No cert in photo · tap to check listing';
        }
      }
    }
    b.className = `psa-cf-badge ${cls}`;
    b.title = title;
    b.innerHTML = html;
    rec.el.classList.toggle('psa-cf-card-match', b.classList.contains('psa-cf-match'));
    rec.el.classList.toggle('psa-cf-card-nomatch', b.classList.contains('psa-cf-nomatch'));
  }

  const renderAll = () => recsById.forEach((recs) => recs.forEach(render));

  // ---------------------------------------------------------------------------
  // UI: floating button + settings panel
  // ---------------------------------------------------------------------------
  let fab = null;
  let panel = null;

  function parseCert(v) {
    const d = String(v || '').replace(/[^\d]/g, '');
    return d ? Number(d) : null;
  }

  function buildPanel() {
    fab = document.createElement('button');
    fab.id = 'psa-cf-fab';
    fab.type = 'button';
    fab.textContent = 'PSA';
    panel = document.createElement('div');
    panel.id = 'psa-cf-panel';
    panel.hidden = true;
    panel.innerHTML = `
      <h2>PSA Cert Finder</h2>
      <div class="psa-cf-row">
        <div><label for="psa-cf-min">Cert from</label><input id="psa-cf-min" type="text" inputmode="numeric" placeholder="no minimum" autocomplete="off"></div>
        <div><label for="psa-cf-max">Cert to</label><input id="psa-cf-max" type="text" inputmode="numeric" placeholder="no maximum" autocomplete="off"></div>
      </div>
      <div class="psa-cf-hint">Only "to" = below that number. Only "from" = above it. Both = between (inclusive). Neither = just show certs.</div>
      <label class="psa-cf-check"><input id="psa-cf-deep" type="checkbox"> <span>If the main photo has no readable cert, check the listing page and its other photos (slower).</span></label>
      <div class="psa-cf-stats"></div>
      <div class="psa-cf-notice"></div>
      <div class="psa-cf-buttons"><button type="button" id="psa-cf-clear">Clear saved results</button><button type="button" id="psa-cf-close">Close</button></div>
    `;
    document.body.append(panel, fab);
    const $ = (id) => panel.querySelector(id);
    $('#psa-cf-min').value = settings.min ?? '';
    $('#psa-cf-max').value = settings.max ?? '';
    $('#psa-cf-deep').checked = settings.deep;
    fab.addEventListener('click', () => { panel.hidden = !panel.hidden; updatePanel(); });
    $('#psa-cf-close').addEventListener('click', () => { panel.hidden = true; });
    const onRange = () => {
      settings.min = parseCert($('#psa-cf-min').value);
      settings.max = parseCert($('#psa-cf-max').value);
      store.set('settings', settings);
      renderAll();
      updatePanel();
    };
    $('#psa-cf-min').addEventListener('input', onRange);
    $('#psa-cf-max').addEventListener('input', onRange);
    $('#psa-cf-deep').addEventListener('change', (e) => {
      settings.deep = e.target.checked;
      store.set('settings', settings);
      if (settings.deep) {
        status.deepPaused = false;
        Object.keys(cache).forEach((id) => { if (recsById.has(id) && !cache[id].c.length && !cache[id].d) enqueueDeep(id); });
      }
      renderAll();
    });
    $('#psa-cf-clear').addEventListener('click', async () => {
      if (!window.confirm('Forget all saved cert results and rescan this page?')) return;
      cache = {};
      await store.set('cache', cache);
      window.location.reload();
    });
  }

  function updatePanel() {
    if (!fab) return;
    let total = 0;
    let done = 0;
    let withCert = 0;
    let matches = 0;
    recsById.forEach((_, id) => {
      total++;
      const e = cache[id];
      if (inflight.has(id)) return;
      const view = (recsById.get(id) || [])[0];
      if (view && view.view === 'error') done++;
      else if (e && (e.c.length || e.d || !settings.deep || status.deepPaused)) done++;
      if (e && e.c.length) {
        withCert++;
        if (e.c.some((c) => inRange(c) === true)) matches++;
      }
    });
    const busy = scanQueue.size + deepQueue.size > 0;
    const hasRange = settings.min != null || settings.max != null;
    fab.textContent = `PSA ${hasRange ? `✓${matches} · ` : ''}${done}/${total}${busy ? ' …' : ''}`;
    if (panel.hidden) return;
    panel.querySelector('.psa-cf-stats').innerHTML =
      `Listings checked: <b>${done}</b> of ${total}<br>Cert found: <b>${withCert}</b>` +
      (hasRange ? ` · In range: <b>${matches}</b>` : '') +
      `<br>Decoder: ${status.decoder}`;
    panel.querySelector('.psa-cf-notice').textContent = status.notice;
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  async function main() {
    settings = { ...settings, ...(await store.get('settings', {})) };
    cache = await store.get('cache', {});
    injectCss();
    buildPanel();
    findCards();
    let t = null;
    const ours = (n) => n.nodeType === 1 && n.closest && n.closest('.psa-cf-badge, #psa-cf-panel, #psa-cf-fab');
    new MutationObserver((muts) => {
      if (muts.every((m) => ours(m.target) || [...m.addedNodes].every(ours))) return; // ignore our own badge updates
      clearTimeout(t);
      t = setTimeout(findCards, 400);
    }).observe(document.body, { childList: true, subtree: true });
    getDecoder().catch(() => {}); // warm up the decoder while the first photos download
    window.__psaCertFinder = { get cache() { return cache; }, settings: () => settings, status, recsById, _debug: { loadPhoto, findLabel, grab, getDecoder, certFromBarcode } };
    log('started', { cards: recsById.size, mobile: MOBILE });
  }

  main().catch((e) => warn('failed to start', e));
})();
