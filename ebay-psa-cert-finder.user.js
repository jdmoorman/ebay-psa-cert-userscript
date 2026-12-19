// ==UserScript==
// @name         eBay PSA Cert Finder
// @namespace    https://github.com/jdmoorman/ebay-psa-cert-userscript
// @version      0.9.1
// @description  Reads PSA cert numbers from listing photos on eBay search results and flags listings whose cert falls in your range.
// @author       jdmoorman
// @license      MIT
// @match        https://www.ebay.com/sch/*
// @match        https://www.ebay.com/b/*
// @match        https://www.ebay.com/itm/*
// @match        https://www.ebay.com/mye/myebay/watchlist*
// @match        https://www.ebay.com/mye/myebay/v2/watchlist*
// @match        https://www.ebay.com/myb/WatchList*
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
  const VIEWED_MAX = 10000; // viewed listings remembered
  const NEG_TTL_MS = 7 * 24 * 3600 * 1000; // re-check "no cert found" listings after a week
  const MOBILE = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const IS_WATCHLIST = /^\/(?:mye\/myebay\/(?:v2\/)?watchlist|myb\/WatchList)/i.test(location.pathname);
  const SCAN_CONCURRENCY = MOBILE ? 2 : 3; // parallel photo downloads/decodes
  const DEEP_GAP_MS = 1500; // pause between listing-page fetches (be polite to eBay)
  const MAX_DEEP_PHOTOS = 5; // extra photos to try per listing during deep scan
  const LOOKAHEAD_PX = 400; // start scanning cards slightly before they scroll into view
  const IMG_TIMEOUT_MS = 15000;
  const ITEM_TIMEOUT_MS = 20000;
  const WASM_TIMEOUT_MS = 30000;
  const MAX_NO_IMG_TRIES = 2;

  const imgUrl = (id, ext = 'webp') => `https://i.ebayimg.com/images/g/${id}/s-l1600.${ext}`;
  const log = (...a) => console.debug('[PSA Cert Finder]', ...a);
  const warn = (...a) => console.warn('[PSA Cert Finder]', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------------------
  // Tiny DOM builder (avoids innerHTML for safety and Trusted Types compatibility)
  // ---------------------------------------------------------------------------
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null) continue;
        if (k === 'className') node.className = v;
        else if (k === 'dataset') Object.assign(node.dataset, v);
        else if (k in node && k !== 'list' && k !== 'type') node[k] = v;
        else node.setAttribute(k, String(v));
      }
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return node;
  }

  function svgEl(tag, attrs, ...children) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    }
    for (const c of children) if (c) node.append(c);
    return node;
  }

  function makeDollarIcon() {
    return svgEl(
      'svg',
      { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      svgEl('path', { d: 'M12 2v20' }),
      svgEl('path', { d: 'M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6' }),
    );
  }

  // ---------------------------------------------------------------------------
  // Supported graders (add new graders here to extend the capsule toggle UI)
  // ---------------------------------------------------------------------------
  const GRADERS = [
    {
      id: 'PSA',
      label: 'PSA',
      defaultOn: true,
      titleRe: /\bPSA\b/i,
      certUrl: (c) => `https://www.psacard.com/cert/${c}`,
    },
    {
      id: 'TAG',
      label: 'TAG',
      defaultOn: false,
      titleRe: /\bTAG(?!\s+TEAM\b)(?:\s+POK[EÉ]MON)?\s*(?:10|[1-9](?:\.5)?|GEM|MINT|PRISTINE|GRADED|SLAB)\b/i,
      certUrl: (c) => `https://my.taggrading.com/card/${c}`,
    },
    {
      id: 'CGC',
      label: 'CGC',
      defaultOn: false,
      titleRe: /\bCGC\b/i,
      certUrl: (c) => `https://www.cgccards.com/certlookup/${c}/`,
    },
    {
      id: 'ACE',
      label: 'ACE',
      defaultOn: false,
      titleRe: /\bACE(?!\s+(?:SPEC|TRAINER)\b)(?:\s+(?:GRAD(?:ED|ING)|10|[1-9](?:\.5)?|GEM|MINT|PRISTINE|SLAB|NM|EX|LP)\b)|\bPOP\s*\d+\s+ACE\b/i,
      certUrl: (c) => `https://acegrading.com/cert/${c}`,
    },
  ];
  const GRADER_MAP = Object.fromEntries(GRADERS.map((g) => [g.id, g]));
  const DEFAULT_GRADERS = Object.fromEntries(GRADERS.map((g) => [g.id, g.defaultOn]));
  const ALL_GRADERS = Object.fromEntries(GRADERS.map((g) => [g.id, true]));

  // ---------------------------------------------------------------------------
  // Cert number parsing
  // ---------------------------------------------------------------------------
  const PSA_CERT_LABEL_RE = /\bcert(?:ification)?\.?\s*(?:number|num\.?|no\.?|#)?\s*[:#]?\s*(\d{7,9})\b/gi;
  const PSA_CERT_SPEC_RE = /\bcert(?:ification)?\.?\s*(?:number|num\.?|no\.?|#)?\s*[:#]?\s*(\d{7,10})\b/gi;
  const TAG_CERT_LABEL_RE = /\bcert(?:ification)?\.?\s*(?:number|num\.?|no\.?|#)?\s*[:#]?\s*([A-Z]\d{7})\b/gi;
  const CGC_CERT_LABEL_RE = /\bcert(?:ification)?\.?\s*(?:number|num\.?|no\.?|#)?\s*[:#]?\s*(\d{10,12})\b/gi;
  const CGC_CERT_SPEC_RE = /\bcert(?:ification)?\.?\s*(?:number|num\.?|no\.?|#)?\s*[:#]?\s*(\d{8,12})\b/gi;
  const ACE_CERT_LABEL_RE = /\bcert(?:ification)?\.?\s*(?:number|num\.?|no\.?|#)?\s*[:#]?\s*(\d{5,9})\b/gi;
  const PSA_CERT_URL_RE = /(?:^|psacard\.com\/)cert\/(\d{7,10})\b/i;
  const TAG_CERT_URL_RE = /taggrading\.com\/card\/([A-Z]\d{7})\b/i;
  const CGC_CERT_URL_RE = /cgc(?:cards|comics)\.com\/certlookup\/(\d{7,12})\b/i;
  const ACE_CERT_URL_RE = /acegrading\.com\/(?:cert|verify)\/(\d{5,9})\b/i;

  /** A barcode payload -> { grader, cert } or null. */
  function parseBarcode(text, allowed) {
    if (!text) return null;
    const allowPsa = !allowed || allowed.PSA;
    const allowTag = !allowed || allowed.TAG;
    const allowCgc = !allowed || allowed.CGC;
    const allowAce = !allowed || allowed.ACE;
    if (allowTag) {
      const tagUrl = text.match(TAG_CERT_URL_RE);
      if (tagUrl) return { grader: 'TAG', cert: tagUrl[1].toUpperCase() };
    }
    if (allowCgc) {
      const cgcUrl = text.match(CGC_CERT_URL_RE);
      if (cgcUrl) return { grader: 'CGC', cert: cgcUrl[1] };
    }
    if (allowAce) {
      const aceUrl = text.match(ACE_CERT_URL_RE);
      if (aceUrl) return { grader: 'ACE', cert: aceUrl[1] };
    }
    if (allowPsa) {
      const psaUrl = text.match(PSA_CERT_URL_RE);
      if (psaUrl) return { grader: 'PSA', cert: psaUrl[1] };
    }
    const t = text.trim();
    if (allowCgc && /^\d{10,12}$/.test(t)) return { grader: 'CGC', cert: t };
    if (allowAce && !allowPsa && !allowCgc && /^\d{5,9}$/.test(t)) return { grader: 'ACE', cert: t };
    if (allowPsa && /^\d{7,9}$/.test(t)) return { grader: 'PSA', cert: t };
    return null;
  }

  /** Legacy helper returning just the cert string (kept for test harness compatibility). */
  function certFromBarcode(text) {
    const r = parseBarcode(text, ALL_GRADERS);
    return r ? r.cert : null;
  }

  /** Cert numbers explicitly labelled in free text ("Cert #12345678", "Certification Number: …"). */
  function certsFromLabelledText(text, allowed, explicitGrader = null) {
    const str = text || '';
    if (explicitGrader) {
      const out = new Set();
      if (explicitGrader === 'TAG') {
        for (const m of str.matchAll(TAG_CERT_LABEL_RE)) out.add(m[1].toUpperCase());
        for (const m of str.matchAll(new RegExp(TAG_CERT_URL_RE.source, 'gi'))) out.add(m[1].toUpperCase());
      } else if (explicitGrader === 'CGC') {
        for (const m of str.matchAll(new RegExp(CGC_CERT_URL_RE.source, 'gi'))) out.add(m[1]);
        for (const m of str.matchAll(CGC_CERT_SPEC_RE)) out.add(m[1]);
      } else if (explicitGrader === 'ACE') {
        for (const m of str.matchAll(new RegExp(ACE_CERT_URL_RE.source, 'gi'))) out.add(m[1]);
        for (const m of str.matchAll(ACE_CERT_LABEL_RE)) out.add(m[1]);
      } else if (explicitGrader === 'PSA') {
        for (const m of str.matchAll(new RegExp(PSA_CERT_URL_RE.source, 'gi'))) out.add(m[1]);
        for (const m of str.matchAll(PSA_CERT_SPEC_RE)) out.add(m[1]);
      }
      return out.size ? { g: explicitGrader, c: [...out] } : { g: null, c: [] };
    }
    if (!allowed || allowed.TAG) {
      const out = new Set();
      for (const m of str.matchAll(TAG_CERT_LABEL_RE)) out.add(m[1].toUpperCase());
      for (const m of str.matchAll(new RegExp(TAG_CERT_URL_RE.source, 'gi'))) out.add(m[1].toUpperCase());
      if (out.size) return { g: 'TAG', c: [...out] };
    }
    if (!allowed || allowed.CGC) {
      const out = new Set();
      for (const m of str.matchAll(new RegExp(CGC_CERT_URL_RE.source, 'gi'))) out.add(m[1]);
      const re = (!allowed || !allowed.PSA) ? CGC_CERT_SPEC_RE : CGC_CERT_LABEL_RE;
      for (const m of str.matchAll(re)) out.add(m[1]);
      if (out.size) return { g: 'CGC', c: [...out] };
    }
    if (!allowed || allowed.ACE) {
      const out = new Set();
      for (const m of str.matchAll(new RegExp(ACE_CERT_URL_RE.source, 'gi'))) out.add(m[1]);
      if (!allowed || (!allowed.PSA && !allowed.CGC)) {
        for (const m of str.matchAll(ACE_CERT_LABEL_RE)) out.add(m[1]);
      }
      if (out.size) return { g: 'ACE', c: [...out] };
    }
    if (!allowed || allowed.PSA) {
      const out = new Set();
      for (const m of str.matchAll(new RegExp(PSA_CERT_URL_RE.source, 'gi'))) out.add(m[1]);
      for (const m of str.matchAll(PSA_CERT_LABEL_RE)) out.add(m[1]);
      if (out.size) return { g: 'PSA', c: [...out] };
    }
    return { g: null, c: [] };
  }

  // ---------------------------------------------------------------------------
  // eBay image ids
  // ---------------------------------------------------------------------------
  const IMG_G_RE = /i\.ebayimg\.com\/(?:thumbs\/)?images\/g\/([A-Za-z0-9~_-]{6,})\/s-l\d+/g;
  const IMG_Z_RE = /i\.ebayimg\.com\/\d+\/s\/[A-Za-z0-9=_-]+\/z\/([A-Za-z0-9~_-]{6,})\//g;
  const HASH_G_RE = /[?&]hash=[^&#]*:g:([A-Za-z0-9~_-]{6,})(?:[&#]|$)/;

  function imageIdsIn(str) {
    const ids = [];
    for (const re of [IMG_G_RE, IMG_Z_RE]) {
      for (const m of (str || '').matchAll(re)) {
        if (!ids.includes(m[1])) ids.push(m[1]);
      }
    }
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
        tx.onabort = () => { db.close(); reject(tx.error || new Error('idb aborted')); };
      };
    });
  }
  const idbGet = (k) => idb('readonly', (s) => s.get(k)).catch(() => null);
  const idbPut = (k, v) => idb('readwrite', (s) => s.put(v, k)).catch(() => null);

  // ---------------------------------------------------------------------------
  // Network helpers
  // ---------------------------------------------------------------------------
  function httpError(status, url) {
    const err = new Error(`HTTP ${status} for ${url}`);
    err.httpStatus = status;
    return err;
  }

  /** Cross-origin GET via the userscript manager (not subject to eBay's page CSP). */
  function gmRequest(url, responseType = 'text', timeoutMs = IMG_TIMEOUT_MS) {
    const fn = hasGM4('xmlHttpRequest')
      ? GM.xmlHttpRequest
      : typeof GM_xmlhttpRequest === 'function'
        ? GM_xmlhttpRequest
        : null;
    if (!fn) return Promise.reject(new Error('GM.xmlHttpRequest unavailable'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        (ok ? resolve : reject)(val);
      };
      // Guard timer in case a manager ignores the timeout option or drops callbacks.
      const guard = setTimeout(() => done(false, new Error(`timeout for ${url}`)), timeoutMs + 2000);
      try {
        const ret = fn({
          method: 'GET',
          url,
          responseType,
          timeout: timeoutMs,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              done(true, responseType === 'text' ? res.responseText : res.response);
            } else {
              done(false, httpError(res.status, url));
            }
          },
          onerror: () => done(false, new Error(`network error for ${url}`)),
          ontimeout: () => done(false, new Error(`timeout for ${url}`)),
          onabort: () => done(false, new Error(`request aborted for ${url}`)),
        });
        if (ret && typeof ret.catch === 'function') ret.catch((e) => done(false, e));
      } catch (e) {
        done(false, e);
      }
    });
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = ITEM_TIMEOUT_MS) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      return await fetch(url, ctrl ? { ...options, signal: ctrl.signal } : options);
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error(`timeout for ${url}`);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
    }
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
    if (cached && cached.byteLength > 100000) return toArrayBuffer(cached);
    let buf;
    try {
      buf = toArrayBuffer(await gmRequest(WASM_URL, 'arraybuffer', WASM_TIMEOUT_MS));
    } catch (e) {
      log('GM download of decoder failed, trying fetch()', e);
      const res = await fetchWithTimeout(WASM_URL, {}, WASM_TIMEOUT_MS);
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
        try {
          const supported = await window.BarcodeDetector.getSupportedFormats();
          const formats = ['code_128', 'itf', 'qr_code'].filter((f) => supported.includes(f));
          if (formats.length) {
            const det = new window.BarcodeDetector({ formats });
            status.decoder = `ready (built-in; zxing failed: ${zxErr && zxErr.message})`;
            updatePanel();
            return { read: async (imageData) => (await det.detect(imageData)).map((b) => b.rawValue) };
          }
        } catch (e) {
          warn('built-in BarcodeDetector failed', e);
        }
      }
      status.decoder = `FAILED: ${zxErr && zxErr.message}`;
      updatePanel();
      decoderPromise = null; // allow subsequent retries if network recovers
      throw zxErr || new Error('no barcode decoder available');
    })();
    return decoderPromise;
  }

  // ---------------------------------------------------------------------------
  // Image loading + decoding pipeline
  // ---------------------------------------------------------------------------
  const work = document.createElement('canvas');
  const wctx = work.getContext('2d', { willReadFrequently: true });
  let activeScans = 0;

  function releaseWorkCanvas() {
    if (activeScans === 0) {
      work.width = 0;
      work.height = 0;
    }
  }

  function loadImg(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous'; // i.ebayimg.com sends Access-Control-Allow-Origin: *
      img.decoding = 'async';
      const timer = setTimeout(() => { img.src = ''; reject(new Error('image load timed out')); }, IMG_TIMEOUT_MS);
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

  async function decodePhotoBlob(buf) {
    const blob = new Blob([buf]);
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(blob);
      return { src: bmp, w: bmp.width, h: bmp.height, release: () => bmp.close && bmp.close() };
    }
    const blobUrl = URL.createObjectURL(blob);
    try {
      const img = await loadImg(blobUrl);
      return { src: img, w: img.naturalWidth, h: img.naturalHeight, release: () => { img.src = ''; URL.revokeObjectURL(blobUrl); } };
    } catch (e) {
      URL.revokeObjectURL(blobUrl);
      throw e;
    }
  }

  /** Full-size listing photo as something drawable on a canvas. */
  async function loadPhoto(imgId) {
    const webpUrl = imgUrl(imgId, 'webp');
    try {
      const img = await loadImg(webpUrl);
      if (canReadPixels(img)) {
        return { src: img, w: img.naturalWidth, h: img.naturalHeight, release: () => { img.src = ''; } };
      }
      img.src = '';
    } catch (e) {
      log('plain image load failed, falling back to GM request', imgId, e);
    }
    try {
      const buf = toArrayBuffer(await gmRequest(webpUrl, 'arraybuffer', IMG_TIMEOUT_MS));
      return await decodePhotoBlob(buf);
    } catch (e) {
      // Some older eBay photos only exist as .jpg, not .webp.
      if (e && e.httpStatus === 404) {
        const jpgUrl = imgUrl(imgId, 'jpg');
        try {
          const buf = toArrayBuffer(await gmRequest(jpgUrl, 'arraybuffer', IMG_TIMEOUT_MS));
          return await decodePhotoBlob(buf);
        } catch {
          throw e; // preserve original 404 error
        }
      }
      throw e;
    }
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
      const sx = Math.max(0, Math.floor(r.x));
      const sy = Math.max(0, Math.floor(r.y));
      const sw = Math.max(1, Math.min(Math.round(r.w), (src.naturalWidth || src.width) - sx));
      const sh = Math.max(1, Math.min(Math.round(r.h), (src.naturalHeight || src.height) - sy));
      work.width = sw;
      work.height = sh;
      wctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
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
    for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
      gray[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
    }
    const kernel = (x) => {
      if (x === 0) return 1;
      if (x <= -3 || x >= 3) return 0;
      const px = Math.PI * x;
      return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
    };
    const weights = (srcLen, dstLen) => {
      const ratio = srcLen / dstLen;
      const support = 3 * Math.max(1, ratio);
      const fscale = Math.max(1, ratio);
      const idx = new Int32Array(dstLen);
      const wts = new Array(dstLen);
      for (let d = 0; d < dstLen; d++) {
        const center = (d + 0.5) * ratio - 0.5;
        const lo = Math.max(0, Math.ceil(center - support));
        const hi = Math.min(srcLen - 1, Math.floor(center + support));
        const len = hi - lo + 1;
        const ws = new Float32Array(len);
        let sum = 0;
        for (let k = 0; k < len; k++) {
          const v = kernel((lo + k - center) / fscale);
          ws[k] = v;
          sum += v;
        }
        const inv = 1 / (sum || 1);
        for (let k = 0; k < len; k++) ws[k] *= inv;
        idx[d] = lo;
        wts[d] = ws;
      }
      return { idx, wts };
    };
    const hx = weights(sw, w);
    const tmp = new Float32Array(w * sh);
    for (let y = 0; y < sh; y++) {
      const row = y * sw;
      const dstRow = y * w;
      for (let x = 0; x < w; x++) {
        const lo = hx.idx[x];
        const ws = hx.wts[x];
        let acc = 0;
        for (let k = 0; k < ws.length; k++) acc += gray[row + lo + k] * ws[k];
        tmp[dstRow + x] = acc;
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
    const x0 = Math.max(0, Math.floor((left - pad) / k));
    const y0 = Math.max(0, Math.floor((top - pad) / k));
    const x1 = Math.min(W, Math.ceil((right + 1 + pad) / k));
    const y1 = Math.min(H, Math.ceil((bottom + 1 + pad) / k));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  const INV_GAMMA_LUTS = new Map();
  function invGamma(imgData, exp) {
    let lut = INV_GAMMA_LUTS.get(exp);
    if (!lut) {
      lut = new Uint8Array(256);
      for (let i = 0; i < 256; i++) lut[i] = Math.round((1 - (i / 255) ** exp) * 255);
      INV_GAMMA_LUTS.set(exp, lut);
    }
    const src = imgData.data;
    const out = new ImageData(imgData.width, imgData.height);
    const dst = out.data;
    for (let i = 0; i < src.length; i += 4) {
      const luma = (src[i] * 77 + src[i + 1] * 150 + src[i + 2] * 29) >> 8;
      const v = lut[luma];
      dst[i] = dst[i + 1] = dst[i + 2] = v;
      dst[i + 3] = 255;
    }
    return out;
  }

  function unsharp(imgData, amount = 1.5) {
    const { width: w, height: h, data: s } = imgData;
    const g = new Float32Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (s[j] * 77 + s[j + 1] * 150 + s[j + 2] * 29) >> 8;
    const out = new ImageData(w, h);
    const d = out.data;
    for (let y = 0; y < h; y++) {
      const ym = y > 0 ? y - 1 : 0;
      const yp = y < h - 1 ? y + 1 : h - 1;
      for (let x = 0; x < w; x++) {
        const xm = x > 0 ? x - 1 : 0;
        const xp = x < w - 1 ? x + 1 : w - 1;
        const idx = y * w + x;
        const blur = (
          g[ym * w + xm] + 2 * g[ym * w + x] + g[ym * w + xp] +
          2 * g[y * w + xm] + 4 * g[idx] + 2 * g[y * w + xp] +
          g[yp * w + xm] + 2 * g[yp * w + x] + g[yp * w + xp]
        ) / 16;
        const v = Math.max(0, Math.min(255, Math.round(g[idx] + amount * (g[idx] - blur))));
        const j = idx * 4;
        d[j] = d[j + 1] = d[j + 2] = v;
        d[j + 3] = 255;
      }
    }
    return out;
  }

  /** Extract the red channel as grayscale so bright red PSA borders turn white and restore barcode quiet zones. */
  function redChannel(imgData) {
    const { width: w, height: h, data: s } = imgData;
    const out = new ImageData(w, h);
    const d = out.data;
    for (let i = 0; i < s.length; i += 4) {
      const v = s[i];
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
    return out;
  }

  /** Horizontal unsharp + vertical smoothing (radius `vRad`) tailored for low-res / noisy 1D vertical barcodes. */
  function unsharp1D(imgData, amount = 2, useRed = false, vRad = 1) {
    const { width: w, height: h, data: s } = imgData;
    const g = new Float32Array(w * h);
    if (useRed) {
      for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = s[j];
    } else {
      for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (s[j] * 77 + s[j + 1] * 150 + s[j + 2] * 29) >> 8;
    }
    const vs = new Float32Array(w * h);
    if (vRad <= 1) {
      for (let y = 0; y < h; y++) {
        const ym = y > 0 ? y - 1 : 0;
        const yp = y < h - 1 ? y + 1 : h - 1;
        for (let x = 0; x < w; x++) {
          const idx = y * w + x;
          vs[idx] = (g[ym * w + x] + 2 * g[idx] + g[yp * w + x]) * 0.25;
        }
      }
    } else {
      for (let y = 0; y < h; y++) {
        const y0 = Math.max(0, y - vRad);
        const y1 = Math.min(h - 1, y + vRad);
        const inv = 1 / (y1 - y0 + 1);
        for (let x = 0; x < w; x++) {
          let sum = 0;
          for (let yy = y0; yy <= y1; yy++) sum += g[yy * w + x];
          vs[y * w + x] = sum * inv;
        }
      }
    }
    const out = new ImageData(w, h);
    const d = out.data;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const xm = x > 0 ? x - 1 : 0;
        const xp = x < w - 1 ? x + 1 : w - 1;
        const idx = y * w + x;
        const cur = vs[idx];
        const blur = (vs[y * w + xm] + 2 * cur + vs[y * w + xp]) * 0.25;
        const v = Math.max(0, Math.min(255, Math.round(cur + amount * (cur - blur))));
        const j = idx * 4;
        d[j] = d[j + 1] = d[j + 2] = v;
        d[j + 3] = 255;
      }
    }
    return out;
  }

  /**
   * CGC black-label slabs place their 10-digit Code 128 barcode ~5px from the solid black left frame,
   * which violates Code 128's quiet-zone requirement. Crop just inside the bright silver/white label
   * interior and pad clean white quiet zones on both sides.
   */
  function cgcQuietZoneCrop(topImg) {
    const { width: W, height: H, data: s } = topImg;
    let bestY0 = -1;
    let bestY1 = -1;
    const leftEdges = [];
    for (let y = Math.round(H * 0.15); y < H; y += 2) {
      let darkRun = 0;
      let brightRun = 0;
      let leftEdge = -1;
      let brightCount = 0;
      for (let x = Math.round(W * 0.04); x < Math.round(W * 0.85); x++) {
        const i = (y * W + x) * 4;
        const lum = (s[i] * 77 + s[i + 1] * 150 + s[i + 2] * 29) >> 8;
        if (lum > 130) brightCount++;
        if (leftEdge < 0) {
          if (lum < 90) {
            darkRun++;
            brightRun = 0;
          } else if (lum > 135 && darkRun >= 4) {
            brightRun++;
            if (brightRun >= 4) leftEdge = x - brightRun + 1;
          } else if (brightRun === 0) {
            darkRun = 0;
          }
        }
      }
      if (leftEdge >= 0 && brightCount > W * 0.25) {
        if (bestY0 < 0) bestY0 = y;
        bestY1 = y;
        leftEdges.push(leftEdge);
      }
    }
    if (leftEdges.length < 6) return null;
    leftEdges.sort((a, b) => a - b);
    const x0 = leftEdges[Math.floor(leftEdges.length * 0.75)] + 2;
    const x1 = Math.min(W, Math.round(x0 + W * 0.65));
    const y0 = Math.max(0, bestY0 - 6);
    const y1 = Math.min(H, bestY1 + 10);
    const sw = x1 - x0;
    const sh = y1 - y0;
    if (sw < 60 || sh < 20) return null;
    const pad = 48;
    const dw = sw + pad * 2;
    const out = new ImageData(dw, sh);
    out.data.fill(255);
    for (let y = 0; y < sh; y++) {
      const srcOff = ((y0 + y) * W + x0) * 4;
      out.data.set(s.subarray(srcOff, srcOff + sw * 4), (y * dw + pad) * 4);
    }
    return out;
  }

  async function scanCgcBarcode(dec, src, W, H) {
    const top = { x: 0, y: 0, w: W, h: Math.round(H * 0.42) };
    const topLeft = { x: 0, y: 0, w: Math.round(W * 0.72), h: Math.round(H * 0.42) };
    const base = { formats: ['Code128', 'QRCode'], tryRotate: false, tryInvert: false, tryDownscale: false };
    const qrOpts = { formats: ['QRCode'], tryRotate: true, tryInvert: true, tryDownscale: true };
    const extract = (texts) => [...new Set(texts.map((t) => parseBarcode(t, { CGC: true })).filter(Boolean).map((r) => r.cert))];

    // 1. Fast native top-42% passes (Code 128 front barcode + crisp back-of-slab QR).
    const topImg = grab(src, top, 1, false);
    for (const extra of [base, { ...base, binarizer: 'FixedThreshold' }]) {
      const certs = extract(await dec.read(topImg, extra));
      if (certs.length) return certs;
    }
    await sleep(0);

    const topSharp = unsharp1D(topImg, 1.5, false, 1);
    for (const extra of [base, { ...base, binarizer: 'FixedThreshold' }]) {
      const certs = extract(await dec.read(topSharp, extra));
      if (certs.length) return certs;
    }
    await sleep(0);

    // 2. Back-of-slab QR pass at native 1x (~5ms; CGC QRs sit top-center or top-right on the back).
    for (const binarizer of ['LocalAverage', 'GlobalHistogram']) {
      const certs = extract(await dec.read(topImg, { ...qrOpts, binarizer }));
      if (certs.length) return certs;
    }
    await sleep(0);

    // 3. CGC black-label quiet-zone crop (strips tight black left border and adds clean white quiet zone).
    const qz = cgcQuietZoneCrop(topImg);
    if (qz) {
      for (const extra of [base, { ...base, binarizer: 'FixedThreshold' }]) {
        const certs = extract(await dec.read(qz, extra));
        if (certs.length) return certs;
      }
      await sleep(0);

      let dw = qz.width * 2;
      let dh = qz.height * 2;
      if (dw * dh > 6e6) { const k = Math.sqrt(6e6 / (dw * dh)); dw = Math.round(dw * k); dh = Math.round(dh * k); }
      const qz2x = lanczosGray(qz, dw, dh);
      for (const imgData of [qz2x, unsharp1D(qz2x, 2, false, 3)]) {
        for (const extra of [base, { ...base, binarizer: 'FixedThreshold' }]) {
          const certs = extract(await dec.read(imgData, extra));
          if (certs.length) return certs;
        }
        await sleep(0);
      }
    }

    // 4. Upscaled top-left Code 128 + back-of-slab top QR fallback.
    const tl2x = grab(src, topLeft, 2, true);
    for (const extra of [base, { ...base, binarizer: 'FixedThreshold' }]) {
      const certs = extract(await dec.read(tl2x, extra));
      if (certs.length) return certs;
    }
    await sleep(0);

    const top2x = grab(src, top, 2, true);
    for (const imgData of [top2x, unsharp(top2x, 1.5)]) {
      for (const binarizer of ['LocalAverage', 'GlobalHistogram']) {
        const certs = extract(await dec.read(imgData, { ...qrOpts, binarizer }));
        if (certs.length) return certs;
      }
      await sleep(0);
    }

    const fullData = grab(src, { x: 0, y: 0, w: W, h: H }, 1, false);
    return extract(await dec.read(fullData, { ...base, tryRotate: true, tryInvert: true, tryDownscale: true }));
  }

  async function scanAceBarcode(dec, src, W, H) {
    const top = { x: 0, y: 0, w: W, h: Math.round(H * 0.42) };
    const topLeft = { x: 0, y: 0, w: Math.round(W * 0.72), h: Math.round(H * 0.45) };
    const base = { formats: ['Code39', 'QRCode'], tryRotate: false, tryInvert: false, tryDownscale: false };
    const qrOpts = { formats: ['QRCode'], tryRotate: true, tryInvert: true, tryDownscale: true };
    const extract = (texts) => [...new Set(texts.map((t) => parseBarcode(t, { ACE: true })).filter(Boolean).map((r) => r.cert))];

    // 1. Fast native top-42% passes (front Code 39 barcode + crisp back-of-slab QR).
    const topImg = grab(src, top, 1, false);
    for (const extra of [base, { ...base, binarizer: 'FixedThreshold' }]) {
      const certs = extract(await dec.read(topImg, extra));
      if (certs.length) return certs;
    }
    await sleep(0);

    const topSharp = unsharp1D(topImg, 1.5, false, 1);
    for (const extra of [base, { ...base, binarizer: 'FixedThreshold' }]) {
      const certs = extract(await dec.read(topSharp, extra));
      if (certs.length) return certs;
    }
    await sleep(0);

    // 2. Back-of-slab QR pass at native 1x (~5ms; ACE QRs sit top-left on the back).
    const tl1x = grab(src, topLeft, 1, false);
    for (const binarizer of ['LocalAverage', 'GlobalHistogram']) {
      const certs = extract(await dec.read(tl1x, { ...qrOpts, binarizer }));
      if (certs.length) return certs;
    }
    await sleep(0);

    // 3. Upscaled top-left 2x Lanczos + strong 1D unsharp (restores narrow 1.1px/module Code 39 gaps) + back QR.
    const tl2x = grab(src, topLeft, 2, true);
    for (const imgData of [tl2x, unsharp1D(tl2x, 2, false, 1), unsharp1D(tl2x, 5, false, 1), unsharp1D(tl2x, 2, false, 3)]) {
      for (const extra of [base, { ...base, binarizer: 'FixedThreshold' }]) {
        const certs = extract(await dec.read(imgData, extra));
        if (certs.length) return certs;
      }
      await sleep(0);
    }

    for (const imgData of [tl2x, unsharp(tl2x, 1.5)]) {
      for (const binarizer of ['LocalAverage', 'GlobalHistogram']) {
        const certs = extract(await dec.read(imgData, { ...qrOpts, binarizer }));
        if (certs.length) return certs;
      }
      await sleep(0);
    }

    const fullData = grab(src, { x: 0, y: 0, w: W, h: H }, 1, false);
    return extract(await dec.read(fullData, { ...base, tryRotate: true, tryInvert: true, tryDownscale: true }));
  }

  async function scanTagQr(dec, src, W, H) {
    const topRight = { x: Math.round(W * 0.38), y: 0, w: W - Math.round(W * 0.38), h: Math.round(H * 0.45) };
    const top = { x: 0, y: 0, w: W, h: Math.round(H * 0.45) };
    const base = { formats: ['QRCode'], tryRotate: true, tryDownscale: true };
    const extract = (texts) => [...new Set(texts.map((t) => parseBarcode(t, { TAG: true })).filter(Boolean).map((r) => r.cert))];

    // Fast native pass first (handles crisp direct photos in ~10ms).
    const nativeData = grab(src, topRight, 1, false);
    for (const binarizer of ['LocalAverage', 'GlobalHistogram']) {
      const certs = extract(await dec.read(nativeData, { ...base, tryInvert: true, binarizer }));
      if (certs.length) return certs;
    }
    await sleep(0);

    // TAG slabs etch frosted white QR codes on clear acrylic, so bright modules bloom wider than dark gaps.
    // Inverted power curves (1 - (L/255)^exp) shrink white bloom back to 1:1 module width and invert to black-on-white.
    // Try upper-right first (fast for centered slabs), then full top 45% for left-shifted slabs (e.g. timestamp notes on right).
    for (const [region, scales] of [[topRight, [2, 3]], [top, [2, 3]]]) {
      for (const scale of scales) {
        const imgData = grab(src, region, scale, true);
        for (const exp of [2.2, 3.2, 4.5]) {
          const certs = extract(await dec.read(invGamma(imgData, exp), { ...base, tryInvert: false, binarizer: 'LocalAverage' }));
          if (certs.length) return certs;
        }
        if (scale === 2) {
          for (const binarizer of ['LocalAverage', 'GlobalHistogram']) {
            const certs = extract(await dec.read(imgData, { ...base, tryInvert: true, binarizer }));
            if (certs.length) return certs;
          }
        }
        await sleep(0);
      }
    }

    // Last resort for soft-focus or low-seated slabs: 3x3 unsharp mask on upper-right 55%.
    const topRightTall = { x: Math.round(W * 0.38), y: 0, w: W - Math.round(W * 0.38), h: Math.round(H * 0.55) };
    for (const scale of [2, 3]) {
      const sharpData = unsharp(grab(src, topRightTall, scale, true), 1.5);
      for (const exp of [2.2, 3.2]) {
        const certs = extract(await dec.read(invGamma(sharpData, exp), { ...base, tryInvert: false, binarizer: 'LocalAverage' }));
        if (certs.length) return certs;
      }
      await sleep(0);
    }
    return [];
  }

  async function scanPsaBarcode(dec, src, W, H) {
    const top = { x: 0, y: 0, w: W, h: Math.round(H * 0.4) };
    const full = { x: 0, y: 0, w: W, h: H };
    let labelChecked = false;
    let labelCache = null;
    const getLabel = () => {
      if (!labelChecked) {
        labelChecked = true;
        labelCache = findLabel(src, W, H);
      }
      return labelCache;
    };
    const extract = (texts) => {
      const psa = [...new Set(texts.map((t) => parseBarcode(t, { PSA: true })).filter(Boolean).map((r) => r.cert))];
      if (psa.length) return { g: 'PSA', c: psa };
      // If a non-PSA slab (e.g. CGC 10-digit black label without "CGC" in the title) decoded here,
      // classify it accurately right away instead of mislabeling or wasting fallback passes.
      for (const t of texts) {
        const other = parseBarcode(t, { TAG: true, CGC: true, ACE: true });
        if (!other) continue;
        if (other.grader === 'CGC' && /^\d{10,12}$/.test(t.trim()) && getLabel()) continue;
        const allOther = [...new Set(texts.map((x) => parseBarcode(x, { [other.grader]: true })).filter(Boolean).map((r) => r.cert))];
        if (allOther.length) return { g: other.grader, c: allOther };
      }
      return null;
    };

    // 1. Fast native-scale top-40% passes (4-9ms each; resolves ~84% of all slabs before any upscaling).
    const topColor = grab(src, top, 1, false);
    for (const imgData of [topColor, redChannel(topColor), unsharp1D(topColor, 1.5, true)]) {
      const hit = extract(await dec.read(imgData));
      if (hit) return hit;
      await sleep(0); // let the page breathe between attempts
    }

    // 2. Red-border label crop (fast ~8ms at 1x, then 2x Lanczos reused for 1D unsharp).
    //    If no red front border is found (e.g. back-of-slab photo), try a fast ~5ms native QR pass on top-right first.
    const topRight = { x: Math.round(W * 0.38), y: 0, w: W - Math.round(W * 0.38), h: Math.round(H * 0.45) };
    const qrOpts = { formats: ['QRCode'], tryRotate: true, tryInvert: true, tryDownscale: true };
    const label = getLabel();
    if (label) {
      const label1x = grab(src, label, 1, false);
      for (const extra of [undefined, { binarizer: 'FixedThreshold' }]) {
        const hit = extract(await dec.read(label1x, extra));
        if (hit) return hit;
      }
      await sleep(0);

      const label2x = grab(src, label, 2, true);
      for (const imgData of [label2x, unsharp1D(label2x, 1.5)]) {
        for (const extra of [undefined, { binarizer: 'FixedThreshold' }]) {
          const hit = extract(await dec.read(imgData, extra));
          if (hit) return hit;
        }
        await sleep(0);
      }
    } else {
      const qr1x = grab(src, topRight, 1, false);
      for (const binarizer of ['LocalAverage', 'GlobalHistogram']) {
        const hit = extract(await dec.read(qr1x, { ...qrOpts, binarizer }));
        if (hit) return hit;
      }
      await sleep(0);
    }

    // 3. Medium-cost top-40% fallbacks (only reached by ~9% of listings).
    {
      const hit = extract(await dec.read(unsharp1D(topColor, 3, true)));
      if (hit) return hit;
      await sleep(0);
    }
    for (const scale of [1.5, 1.25]) {
      const hit = extract(await dec.read(grab(src, top, scale, true)));
      if (hit) return hit;
      await sleep(0);
    }

    // 4. Heavy specialist fallbacks (tight 9-digit front barcodes, or small/soft back-of-slab QRs).
    if (label) {
      const sharp3x = unsharp1D(grab(src, label, 3, true), 3);
      for (const extra of [undefined, { binarizer: 'FixedThreshold' }]) {
        const hit = extract(await dec.read(sharp3x, extra));
        if (hit) return hit;
      }
      await sleep(0);
    } else {
      const qr2x = grab(src, topRight, 2, true);
      for (const imgData of [qr2x, unsharp(qr2x, 1.5)]) {
        for (const binarizer of ['LocalAverage', 'GlobalHistogram']) {
          const hit = extract(await dec.read(imgData, { ...qrOpts, binarizer }));
          if (hit) return hit;
        }
        await sleep(0);
      }
    }

    // 5. Full-frame rotated fallback (handles sideways slabs and QRs anywhere in the frame).
    const fullData = grab(src, full, 1.5, false);
    for (const extra of [
      { tryRotate: true, tryDownscale: true, tryInvert: true },
      { tryRotate: true, tryDownscale: true, binarizer: 'FixedThreshold' },
    ]) {
      const hit = extract(await dec.read(fullData, extra));
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Try progressively more expensive crops/scales until a cert barcode/QR is read.
   * Runs enabled grader pipelines, prioritizing `hintGrader` when known from the title.
   */
  async function scanPhoto(imgId, hintGrader = null, allowed = settings.graders) {
    const dec = await getDecoder();
    const photo = await loadPhoto(imgId);
    activeScans++;
    try {
      const W = photo.w;
      const H = photo.h;
      const order = [];
      if (hintGrader && allowed[hintGrader]) order.push(hintGrader);
      for (const g of GRADERS) {
        if (allowed[g.id] && !order.includes(g.id)) order.push(g.id);
      }
      for (const g of order) {
        if (g === 'PSA') {
          const hit = await scanPsaBarcode(dec, photo.src, W, H);
          if (hit && hit.c.length) return hit;
          continue;
        }
        const certs = g === 'TAG'
          ? await scanTagQr(dec, photo.src, W, H)
          : g === 'CGC'
            ? await scanCgcBarcode(dec, photo.src, W, H)
            : await scanAceBarcode(dec, photo.src, W, H);
        if (certs.length) return { g, c: certs };
      }
      return { g: null, c: [] };
    } finally {
      photo.release();
      activeScans--;
      releaseWorkCanvas();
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

  const ITEM_SPECIFICS_SEL = [
    '[data-testid="ux-layout-section-evo"]',
    '.ux-layout-section--features',
    '.ux-layout-section-evo__item',
    '[data-testid*="item-specifics"]',
    '[class*="item-specifics"]',
    '#viTabs_0_is',
    '.ux-labels-values',
  ].join(',');

  const ITEM_OWN_TEXT_SEL = [
    'h1.x-item-title__mainTitle',
    '.x-item-title',
    '[data-testid="d-item-description"]',
    '.d-item-description',
    '.x-item-description',
    '#desc_div',
  ].join(',');

  const EXCLUDED_ITEM_SECTIONS = 'script, style, noscript, a[href*="/itm/"], .similar-items, [class*="merch"], [data-testid*="merch"], [class*="recommendations"], [class*="feedback"], [data-testid*="feedback"], [class*="fdbk"]';

  function extractVisibleText(root) {
    if (!root) return '';
    const doc = root.ownerDocument || root;
    const parts = [];
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (parent && parent.closest(EXCLUDED_ITEM_SECTIONS)) continue;
      const t = node.nodeValue.trim();
      if (t) parts.push(t);
    }
    return parts.join(' ');
  }

  function parseProfessionalGrader(raw) {
    const s = (raw || '').trim();
    if (!s || /^(?:none|n\/?a|ungraded|no|not\s+graded|-+)$/i.test(s)) return null;
    if (/\bPSA\b|Professional\s+Sports\s+Authenticator/i.test(s)) return { known: 'PSA', raw: s };
    if (/\bCGC\b|Certified\s+Guaranty\s+Company/i.test(s)) return { known: 'CGC', raw: s };
    if (/\bTAG\b|Technical\s+Authentication/i.test(s)) return { known: 'TAG', raw: s };
    if (/\bACE\b/i.test(s)) return { known: 'ACE', raw: s };
    return { known: null, unsupported: s };
  }

  function graderFromItemDoc(doc, html = null) {
    const labels = doc.querySelectorAll('.ux-labels-values__labels, dt');
    for (const lbl of labels) {
      if (lbl.closest(EXCLUDED_ITEM_SECTIONS)) continue;
      if (!/^Professional\s+Grader:?$/i.test(extractVisibleText(lbl))) continue;
      const val = lbl.nextElementSibling || (lbl.parentElement && lbl.parentElement.querySelector('.ux-labels-values__values, dd'));
      if (!val) continue;
      const parsed = parseProfessionalGrader(extractVisibleText(val));
      if (parsed) return parsed;
    }
    const jsonSources = html != null
      ? [html]
      : [...doc.querySelectorAll('script')].map((s) => s.textContent || '').filter((t) => t.includes('Professional Grader'));
    for (const src of jsonSources) {
      for (const m of src.matchAll(/"Professional Grader"[\s\S]{0,160}?"values"[\s\S]{0,120}?"(?:text|value)"\s*:\s*"([^"]{2,80})"/gi)) {
        const parsed = parseProfessionalGrader(m[1]);
        if (parsed) return parsed;
      }
    }
    return null;
  }

  function isExplicitlyUngraded(doc) {
    const specNodes = [...doc.querySelectorAll(ITEM_SPECIFICS_SEL)];
    if (!specNodes.length) return false;
    const specText = specNodes.map(extractVisibleText).join(' ');
    return /\bGraded\s*:?\s*No\b/i.test(specText) && !/\bGraded\s*-\s*(?:PSA|TAG|CGC|ACE)\b/i.test(specText);
  }

  function certsFromItemDoc(doc, html = null, allowed = settings.graders, specGrader = undefined) {
    const grader = specGrader === undefined ? graderFromItemDoc(doc, html) : specGrader;
    if (grader && grader.unsupported) return { g: null, c: [] };
    const explicit = grader && grader.known ? grader.known : null;
    const effectiveAllowed = explicit ? { [explicit]: true } : allowed;

    // 1. Structured Item Specifics only (avoids leaking certs from seller feedback or recommended carousels).
    const specNodes = [...doc.querySelectorAll(ITEM_SPECIFICS_SEL)];
    if (specNodes.length) {
      const specText = specNodes.map(extractVisibleText).join(' ');
      const fromSpecs = certsFromLabelledText(specText, effectiveAllowed, explicit);
      if (fromSpecs.c.length) return fromSpecs;
    }

    // 2. Item specifics JSON inside <script> (sometimes absent from initial SSR markup).
    const jsonSources = html != null
      ? [html]
      : [...doc.querySelectorAll('script')].map((s) => s.textContent || '').filter((t) => t.includes('Certification Number'));
    const jsonCerts = (re, upper = false) => {
      const certs = new Set();
      for (const src of jsonSources) {
        for (const m of src.matchAll(re)) certs.add(upper ? m[1].toUpperCase() : m[1]);
      }
      return [...certs];
    };
    if (effectiveAllowed.TAG) {
      const c = jsonCerts(/"Certification Number"[[\]{},\s":a-zA-Z_-]{0,120}?"([A-Z]\d{7})"/gi, true);
      if (c.length) return { g: 'TAG', c };
    }
    if (effectiveAllowed.CGC) {
      const re = explicit === 'CGC' || !effectiveAllowed.PSA
        ? /"Certification Number"[[\]{},\s":a-zA-Z_-]{0,120}?"(\d{8,12})"/gi
        : /"Certification Number"[[\]{},\s":a-zA-Z_-]{0,120}?"(\d{10,12})"/gi;
      const c = jsonCerts(re);
      if (c.length) return { g: 'CGC', c };
    }
    if (effectiveAllowed.ACE && (explicit === 'ACE' || (!effectiveAllowed.PSA && !effectiveAllowed.CGC))) {
      const c = jsonCerts(/"Certification Number"[[\]{},\s":a-zA-Z_-]{0,120}?"(\d{5,9})"/gi);
      if (c.length) return { g: 'ACE', c };
    }
    if (effectiveAllowed.PSA) {
      const re = explicit === 'PSA'
        ? /"Certification Number"[[\]{},\s":a-zA-Z_-]{0,120}?"(\d{7,10})"/gi
        : /"Certification Number"[[\]{},\s":a-zA-Z_-]{0,120}?"(\d{7,9})"/gi;
      const c = jsonCerts(re);
      if (c.length) return { g: 'PSA', c };
    }

    // 3. Fallback: listing's own title + seller description only (never feedback or merch widgets).
    const ownNodes = [...doc.querySelectorAll(ITEM_OWN_TEXT_SEL)];
    if (ownNodes.length) {
      const ownText = ownNodes.map(extractVisibleText).join(' ');
      const fromOwn = certsFromLabelledText(ownText, effectiveAllowed, explicit);
      if (fromOwn.c.length) return fromOwn;
    }
    return { g: null, c: [] };
  }

  /** Photo ids from the listing's own gallery only (never "similar items" further down the page). */
  function galleryImageIds(doc) {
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
    const res = await fetchWithTimeout(url, { credentials: 'include' }, ITEM_TIMEOUT_MS);
    const html = await res.text();
    if (looksLikeBotCheck(res, html)) {
      const e = new Error('eBay asked for a verification check');
      e.botCheck = true;
      throw e;
    }
    if (!res.ok) {
      const e = new Error(`listing page HTTP ${res.status}`);
      e.httpStatus = res.status;
      throw e;
    }
    return html;
  }

  async function deepScan(itemId, triedImgIds, hintGrader = null, allowed = settings.graders) {
    const html = await fetchItemPage(itemId);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const specGrader = graderFromItemDoc(doc, html);
    if (specGrader && specGrader.unsupported) return { g: null, c: [], s: null };
    const effectiveAllowed = specGrader && specGrader.known ? { [specGrader.known]: true } : allowed;
    const effectiveHint = (specGrader && specGrader.known) || hintGrader;
    const fromText = certsFromItemDoc(doc, html, effectiveAllowed, specGrader);
    if (fromText.c.length) return { g: fromText.g, c: fromText.c, s: 'listing details' };
    if (!effectiveHint && isExplicitlyUngraded(doc)) return { g: null, c: [], s: null };
    if (specGrader && specGrader.known && !allowed[specGrader.known]) return { g: null, c: [], s: null };
    const tried = new Set(triedImgIds || []);
    const photos = galleryImageIds(doc).filter((id) => !tried.has(id)).slice(0, MAX_DEEP_PHOTOS);
    for (const photoId of photos) {
      const res = await scanPhoto(photoId, effectiveHint, effectiveAllowed);
      if (res.c.length) return { g: res.g, c: res.c, s: 'another listing photo' };
    }
    return { g: null, c: [], s: null };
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
          .then(() => (gapMs > 0 ? sleep(gapMs) : undefined))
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
  let settings = { min: null, max: null, badgeScale: 1.5, borderPx: 4, englishOnly: false, dimViewed: false, graders: { ...DEFAULT_GRADERS } };
  let cache = {}; // itemId -> { c: certs[], s: source, i: imgId, t: time, d: deepDone }
  let viewed = {}; // itemId -> timestamp
  const recsById = new Map(); // itemId -> [rec]
  const elToRec = new WeakMap();
  const inflight = new Map(); // itemId -> 'scan' | 'deep'

  let saveTimer = null;
  function flushCache() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    const keys = Object.keys(cache);
    if (keys.length > CACHE_MAX) {
      keys
        .sort((a, b) => (cache[a].t || 0) - (cache[b].t || 0))
        .slice(0, keys.length - CACHE_MAX)
        .forEach((k) => delete cache[k]);
    }
    store.set('cache', cache);
  }

  function loadCleanViewed(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  }

  async function markViewed(itemId) {
    if (!itemId) return;
    const now = Date.now();
    viewed[itemId] = now;
    (recsById.get(itemId) || []).forEach(render);
    const latest = loadCleanViewed(await store.get('viewed', {}));
    Object.assign(viewed, latest, { [itemId]: now });
    const keys = Object.keys(viewed);
    if (keys.length > VIEWED_MAX) {
      keys
        .sort((a, b) => (viewed[a] || 0) - (viewed[b] || 0))
        .slice(0, keys.length - VIEWED_MAX)
        .forEach((k) => delete viewed[k]);
    }
    await store.set('viewed', viewed);
  }

  function saveCacheSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushCache, 1500);
  }

  function setResult(itemId, patch) {
    cache[itemId] = { ...(cache[itemId] || { c: [] }), ...patch, t: Date.now() };
    saveCacheSoon();
    (recsById.get(itemId) || []).forEach((rec) => { rec.view = 'result'; rec.msg = ''; render(rec); });
    updatePanel();
  }

  function setView(itemId, view, msg = '') {
    (recsById.get(itemId) || []).forEach((rec) => { rec.view = view; rec.msg = msg; render(rec); });
    updatePanel();
  }

  function inRange(cert) {
    const n = Number(cert);
    const { min, max } = settings;
    if (min == null && max == null) return null; // no range configured
    return (min == null || n >= min) && (max == null || n <= max);
  }

  // ---------------------------------------------------------------------------
  // Finding listing cards on the page (layout-agnostic: single /itm/ listing container)
  // ---------------------------------------------------------------------------
  const ITEM_RE = /\/itm\/(?:[^/?#]*\/)?(\d{9,15})(?:[/?#]|$)/;
  const CARD_MARKER_SEL = '.s-card, .s-item, .su-item-card, .s-item-card, .m-item-3';
  const TITLE_SEL = '.s-card__title, .s-item__title, .su-item-card__title, .m-item-3-col__title, [role="heading"]';
  const MEDIA_SEL = '.su-card-container__media, .s-card__media-wrapper, .su-media-container, .s-item__image-section, .s-item__image, .m-item-3-col__column--image, .m-item-3-col__column--imageResize';
  const ITEM_MEDIA_SEL = [
    '.ux-image-carousel-container',
    '.ux-image-grid-container',
    '.ux-image-carousel',
    '#PicturePanel',
    '.vi-image-gallery',
    '[class*="picture-panel"]',
    '[class*="image-carousel"]',
  ].join(',');

  function itemIdOf(a) {
    const m = (a.getAttribute('href') || '').match(ITEM_RE);
    return m ? m[1] : null;
  }

  function epidOfUrl(href) {
    const m = (href || '').match(/[?&]epid=(\d{5,15})(?:[&#]|$)/i);
    return m ? m[1] : null;
  }

  function singleItemId(elNode, itemId) {
    const ids = new Set();
    for (const a of elNode.querySelectorAll('a[href*="/itm/"]')) {
      const id = itemIdOf(a);
      if (id) {
        ids.add(id);
        if (ids.size > 1) return false;
      }
    }
    return ids.size === 1 && ids.has(itemId);
  }

  /** All eBay photo ids present on a card (img/source attributes + link `hash=...:g:<id>` fallback). */
  function cardImageIds(card) {
    const ids = [];
    const add = (id) => { if (id && !ids.includes(id)) ids.push(id); };
    for (const node of card.querySelectorAll('img, source')) {
      for (const attr of node.attributes) imageIdsIn(attr.value).forEach(add);
    }
    for (const a of card.querySelectorAll('a[href*="/itm/"]')) {
      const m = (a.getAttribute('href') || '').match(HASH_G_RE);
      if (m) add(m[1]);
    }
    return ids;
  }

  /** The whole listing card for a link: avoids picking an inner carousel photo slide <li>. */
  function cardFor(a, itemId) {
    const byId = a.closest('[data-listingid]');
    if (byId && singleItemId(byId, itemId)) return byId;
    const marked = a.closest(CARD_MARKER_SEL);
    if (marked && singleItemId(marked, itemId)) return marked;
    let best = null;
    for (let cur = a.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
      if (!singleItemId(cur, itemId)) break;
      if (cur.tagName === 'LI' || cur.matches('[data-listingid]')) best = cur;
    }
    return best;
  }

  function isNearViewport(node) {
    const r = node.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    return r.bottom >= -LOOKAHEAD_PX && r.top <= vh + LOOKAHEAD_PX && r.right >= 0 && r.left <= vw;
  }

  function scanVisibleIdle() {
    recsById.forEach((recs) => {
      for (const rec of recs) {
        if (!rec.el.isConnected) continue;
        if (rec.view === 'idle' && isNearViewport(rec.el)) {
          io.unobserve(rec.el);
          start(rec);
        } else if (rec.view === 'waitingImg' && cardImageIds(rec.el).length) {
          start(rec);
        }
      }
    });
  }

  function pruneDisconnected() {
    recsById.forEach((recs, id) => {
      for (let i = recs.length - 1; i >= 0; i--) {
        if (!recs[i].el.isConnected) {
          io.unobserve(recs[i].el);
          recs.splice(i, 1);
        }
      }
      if (!recs.length) recsById.delete(id);
    });
  }

  function findCards() {
    pruneDisconnected();
    // Re-attach badges that eBay wiped while hydrating/re-rendering a card.
    recsById.forEach((recs) => recs.forEach((rec) => {
      if (rec.el.isConnected && (!rec.badge || !rec.badge.isConnected)) mountBadge(rec);
    }));
    for (const a of document.querySelectorAll('a[href*="/itm/"]')) {
      const itemId = itemIdOf(a);
      if (!itemId || a.closest('[aria-hidden="true"], #psa-cf-panel, #psa-cf-mkt-pop')) continue;
      if (IS_WATCHLIST && a.closest('.carousel__container, .carousel__list, [class*="merch"], [data-testid*="merch"]')) continue;
      const card = cardFor(a, itemId);
      if (!card || elToRec.has(card)) continue;
      const titleEl = card.querySelector(TITLE_SEL);
      const rec = {
        el: card,
        itemId,
        epid: epidOfUrl(a.getAttribute('href')),
        title: (titleEl || a).textContent.trim(),
        view: 'idle',
        msg: '',
        noImgTries: 0,
      };
      elToRec.set(card, rec);
      if (!recsById.has(itemId)) recsById.set(itemId, []);
      recsById.get(itemId).push(rec);
      mountBadge(rec);
      io.observe(card);
    }
    scanVisibleIdle();
    updatePanel();
  }

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      const rec = elToRec.get(e.target);
      if (rec && rec.el.isConnected) start(rec);
    }
  }, { rootMargin: `${LOOKAHEAD_PX}px 0px` });

  // ---------------------------------------------------------------------------
  // Per-listing workflow
  // ---------------------------------------------------------------------------
  function isFresh(entry) {
    return entry && Array.isArray(entry.c) && (entry.c.length > 0 || Date.now() - (entry.t || 0) < NEG_TTL_MS);
  }

  const NON_ENGLISH_RE = /\b(chinese|dutch|french|german|indonesian|italian|japanese|jpn|jp|korean|polish|portuguese|russian|spanish|thai)\b/i;
  const UNSUPPORTED_GRADER_RE = /\b(BGS|BECKETT|SGC|CSG|ARS|HGA|PCG)\b/i;

  function nonEnglishLang(title) {
    const m = (title || '').match(NON_ENGLISH_RE);
    if (!m) return null;
    const w = m[1].toLowerCase();
    return w === 'jp' || w === 'jpn' ? 'Japanese' : w[0].toUpperCase() + w.slice(1);
  }

  function matchedKnownGraders(title) {
    if (!title) return [];
    return GRADERS.filter((g) => g.titleRe.test(title)).map((g) => g.id);
  }

  function allowedGradersFor(title) {
    const known = matchedKnownGraders(title);
    if (IS_WATCHLIST) {
      return known.length ? Object.fromEntries(known.map((id) => [id, true])) : ALL_GRADERS;
    }
    const matchedEnabled = known.filter((id) => settings.graders[id]);
    return matchedEnabled.length ? Object.fromEntries(matchedEnabled.map((id) => [id, true])) : settings.graders;
  }

  /** Returns the grader label if this listing is excluded by the current grader toggles, or null if allowed. */
  function excludedGrader(title) {
    const known = matchedKnownGraders(title);
    if (IS_WATCHLIST) {
      if (known.length) return null;
      const m = (title || '').match(UNSUPPORTED_GRADER_RE);
      return m ? m[1].toUpperCase() : null;
    }
    if (!GRADERS.some((g) => settings.graders[g.id])) return 'Off';
    if (known.length) {
      return known.some((id) => settings.graders[id]) ? null : known[0];
    }
    const m = (title || '').match(UNSUPPORTED_GRADER_RE);
    return m ? m[1].toUpperCase() : null;
  }

  /** Returns a preferred enabled grader id from the title (e.g. 'TAG' or 'PSA'), or null. */
  function hintGrader(title) {
    const allowed = allowedGradersFor(title);
    const known = matchedKnownGraders(title).filter((id) => allowed[id]);
    return known.length === 1 ? known[0] : null;
  }

  function start(rec) {
    const { itemId } = rec;
    const excl = excludedGrader(rec.title);
    if (excl) {
      rec.view = 'excluded';
      rec.msg = excl;
      render(rec);
      updatePanel();
      return;
    }
    const lang = !IS_WATCHLIST && settings.englishOnly ? nonEnglishLang(rec.title) : null;
    if (lang) {
      rec.view = 'nonEnglish';
      rec.msg = lang;
      render(rec);
      return;
    }
    const allowed = allowedGradersFor(rec.title);
    const imgIds = cardImageIds(rec.el);
    const imgId = imgIds[0] || null;
    const cached = cache[itemId];
    const cacheGraderMismatch = IS_WATCHLIST && cached && !cached.c.length && Object.keys(allowed).some((id) => allowed[id] && !settings.graders[id]);
    if (cached && isFresh(cached) && !cacheGraderMismatch && (!imgId || !cached.i || cached.i === imgId)) {
      rec.view = 'result';
      rec.msg = '';
      render(rec);
      if (!cached.c.length && !cached.d) enqueueDeep(itemId, imgIds, hintGrader(rec.title), allowed);
      return;
    }
    if (inflight.has(itemId)) {
      const active = (recsById.get(itemId) || []).find((r) => r !== rec && r.view !== 'idle');
      if (active) { rec.view = active.view; rec.msg = active.msg; render(rec); }
      return;
    }
    const fromTitle = certsFromLabelledText(rec.title, allowed);
    if (fromTitle.c.length) {
      setResult(itemId, { g: fromTitle.g, c: fromTitle.c, s: 'listing title', i: imgId });
      return;
    }
    inflight.set(itemId, 'scan');
    setView(itemId, 'queued');
    scanQueue.push(() => scanMain(rec));
  }

  async function scanMain(rec) {
    const { itemId } = rec;
    const allowed = allowedGradersFor(rec.title);
    const hint = hintGrader(rec.title);
    try {
      let imgIds = cardImageIds(rec.el);
      for (let i = 0; !imgIds.length && i < 3; i++) {
        await sleep(500);
        imgIds = cardImageIds(rec.el);
      }
      if (!imgIds.length) {
        inflight.delete(itemId);
        rec.noImgTries = (rec.noImgTries || 0) + 1;
        if (rec.noImgTries < MAX_NO_IMG_TRIES) {
          // Wait for a DOM mutation (e.g. lazy image load) instead of spinning IntersectionObserver.
          setView(itemId, 'waitingImg');
          return;
        }
        setResult(itemId, { g: null, c: [], s: null, i: null, d: false });
        enqueueDeep(itemId, [], hint, allowed);
        return;
      }

      setView(itemId, 'scanning');
      const tried = [];
      let found = { g: null, c: [] };
      let source = null;
      const toTry = imgIds.slice(0, MAX_DEEP_PHOTOS + 1);
      for (let i = 0; i < toTry.length; i++) {
        tried.push(toTry[i]);
        try {
          const res = await scanPhoto(toTry[i], hint, allowed);
          if (res.c.length) {
            found = res;
            source = i === 0 ? 'barcode in main photo' : 'another card photo';
            break;
          }
        } catch (e) {
          if (i === 0 && toTry.length === 1) throw e;
          log('card photo scan failed', itemId, toTry[i], e);
          if (i === toTry.length - 1 && !found.c.length) throw e;
        }
      }

      setResult(itemId, { g: found.g, c: found.c, s: source, i: imgIds[0], d: false });
      inflight.delete(itemId);
      if (!found.c.length) enqueueDeep(itemId, tried, hint, allowed);
    } catch (e) {
      inflight.delete(itemId);
      warn('scan failed', itemId, e);
      setView(itemId, 'error', e.message);
    }
  }

  function enqueueDeep(itemId, triedImgIds, hint = null, allowed = settings.graders) {
    if (inflight.has(itemId) || status.deepPaused) return;
    inflight.set(itemId, 'deep');
    setView(itemId, 'deepQueued');
    deepQueue.push(async () => {
      try {
        if (status.deepPaused) { setView(itemId, 'result'); return; }
        setView(itemId, 'deep');
        const tried = triedImgIds && triedImgIds.length
          ? triedImgIds
          : cache[itemId] && cache[itemId].i
            ? [cache[itemId].i]
            : [];
        const r = await deepScan(itemId, tried, hint, allowed);
        setResult(itemId, { g: r.g, c: r.c, s: r.s, d: true });
      } catch (e) {
        if (e && e.botCheck) {
          status.deepPaused = true;
          status.notice = 'eBay asked for a verification check, so listing checks are paused. Open any listing normally to clear it, then reload this page.';
          warn('deep scan paused (bot check)', itemId, e);
          setView(itemId, 'result');
        } else if (e && (e.httpStatus === 404 || e.httpStatus === 410)) {
          warn('deep scan failed', itemId, e);
          setResult(itemId, { c: [], s: null, d: true, e: e.message });
        } else {
          // Transient network/timeout/5xx error: keep tappable to retry without poisoning the cache.
          warn('deep scan failed (transient)', itemId, e);
          setView(itemId, 'error', e && e.message ? e.message : 'listing check failed');
        }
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
    width:auto!important;height:auto!important;z-index:10;max-width:calc(100% - 12px);box-sizing:border-box;
    font:600 calc(12px * var(--psa-cf-scale, 1.5))/1.25 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;
    padding:calc(4px * var(--psa-cf-scale, 1.5)) calc(7px * var(--psa-cf-scale, 1.5));border-radius:calc(6px * var(--psa-cf-scale, 1.5));
    color:#fff;background:rgba(0,0,0,.55);box-shadow:0 1px 3px rgba(0,0,0,.3);pointer-events:auto;cursor:default;
    white-space:normal;word-break:break-word;letter-spacing:.1px}
  .psa-cf-badge[hidden]{display:none!important}
  .psa-cf-badge a{color:inherit;text-decoration:underline;text-underline-offset:2px}
  .psa-cf-mkt-btn{display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;margin-left:5px;padding:0;
    width:1.35em;height:1.35em;border-radius:999px;border:1px solid rgba(255,255,255,.45);background:rgba(255,255,255,.16);
    color:inherit;cursor:pointer;line-height:1;flex-shrink:0;transition:background .12s ease,border-color .12s ease}
  .psa-cf-mkt-btn:hover,.psa-cf-mkt-btn[aria-expanded="true"]{background:rgba(255,255,255,.32);border-color:rgba(255,255,255,.85)}
  .psa-cf-mkt-btn svg{width:.85em;height:.85em;display:block}
  #psa-cf-mkt-pop{position:fixed;z-index:2147483647;width:min(368px,calc(100vw - 24px));max-height:min(80vh,540px);overflow-y:auto;box-sizing:border-box;
    background:#fff;color:#1f2328;border-radius:12px;border:1px solid #d0d7de;box-shadow:0 10px 30px rgba(0,0,0,.28);padding:12px 14px;
    font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}
  #psa-cf-mkt-pop[hidden]{display:none}
  #psa-cf-mkt-pop .psa-cf-mkt-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:8px}
  #psa-cf-mkt-pop .psa-cf-mkt-title{font-size:13.5px;font-weight:700;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  #psa-cf-mkt-pop .psa-cf-mkt-close{border:0;background:transparent;color:#59636e;font-size:18px;line-height:1;padding:0 2px;cursor:pointer;flex-shrink:0}
  #psa-cf-mkt-pop .psa-cf-mkt-close:hover{color:#1f2328}
  #psa-cf-mkt-pop .psa-cf-mkt-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:11.5px;color:#59636e;margin-bottom:9px}
  #psa-cf-mkt-pop .psa-cf-mkt-chip{background:#eef2f6;color:#1f2328;font-weight:600;padding:2px 7px;border-radius:999px}
  #psa-cf-mkt-pop .psa-cf-mkt-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin-bottom:9px}
  #psa-cf-mkt-pop .psa-cf-mkt-cell{background:#f6f8fa;border:1px solid #d8dee4;border-radius:8px;padding:6px 5px;text-align:center}
  #psa-cf-mkt-pop .psa-cf-mkt-cell.is-current{background:#eef6ff;border-color:#0969da}
  #psa-cf-mkt-pop .psa-cf-mkt-grade{font-size:11px;font-weight:700;color:#59636e;margin-bottom:2px}
  #psa-cf-mkt-pop .psa-cf-mkt-cell.is-current .psa-cf-mkt-grade{color:#0969da}
  #psa-cf-mkt-pop .psa-cf-mkt-val{font-size:14px;font-weight:700;color:#1f2328;line-height:1.2}
  #psa-cf-mkt-pop .psa-cf-mkt-sub{display:flex;flex-direction:column;gap:1px;font-size:10.5px;color:#59636e;margin-top:3px;line-height:1.3}
  #psa-cf-mkt-pop .psa-cf-mkt-sub-line{white-space:nowrap}
  #psa-cf-mkt-pop .psa-cf-mkt-others{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:9px}
  #psa-cf-mkt-pop .psa-cf-mkt-other{font-size:11px;background:#f6f8fa;border:1px solid #d8dee4;border-radius:6px;padding:2px 6px;color:#1f2328}
  #psa-cf-mkt-pop .psa-cf-mkt-other.is-current{background:#eef6ff;border-color:#0969da;font-weight:600}
  #psa-cf-mkt-pop .psa-cf-mkt-sec{font-size:11px;font-weight:700;color:#59636e;text-transform:uppercase;letter-spacing:.3px;margin:6px 0 4px}
  #psa-cf-mkt-pop .psa-cf-mkt-comps{display:flex;flex-direction:column;gap:4px;margin-bottom:9px}
  #psa-cf-mkt-pop .psa-cf-mkt-comp{display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:12px;padding:3px 0;border-bottom:1px solid #eef1f4}
  #psa-cf-mkt-pop .psa-cf-mkt-comp:last-child{border-bottom:0}
  #psa-cf-mkt-pop .psa-cf-mkt-comp a{color:#0969da;text-decoration:none;font-weight:600;white-space:nowrap}
  #psa-cf-mkt-pop .psa-cf-mkt-comp a:hover{text-decoration:underline}
  #psa-cf-mkt-pop .psa-cf-mkt-comp-meta{color:#59636e;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #psa-cf-mkt-pop .psa-cf-mkt-msg{font-size:12.5px;color:#59636e;padding:6px 0 8px}
  #psa-cf-mkt-pop .psa-cf-mkt-foot{display:flex;gap:6px;flex-wrap:wrap;padding-top:8px;border-top:1px solid #eef1f4}
  #psa-cf-mkt-pop .psa-cf-mkt-link{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:600;padding:5px 9px;border-radius:6px;
    border:1px solid #d0d7de;background:#f6f8fa;color:#1f2328;text-decoration:none;cursor:pointer}
  #psa-cf-mkt-pop .psa-cf-mkt-link:hover{background:#eaeef2}
  .psa-cf-badge.psa-cf-match{background:#1a7f37}
  .psa-cf-badge.psa-cf-nomatch{background:rgba(90,90,90,.7)}
  .psa-cf-badge.psa-cf-norange{background:#0969da}
  .psa-cf-badge.psa-cf-none{background:rgba(90,90,90,.7)}
  .psa-cf-badge.psa-cf-error{background:#9a6700}
  .psa-cf-badge.psa-cf-tap{cursor:pointer}
  @media (pointer: coarse), (max-width: 768px){
    .psa-cf-badge{position:static!important;top:auto!important;left:auto!important;margin:6px 0 0!important;max-width:100%!important;width:fit-content!important;z-index:auto}
    .psa-cf-badge.psa-cf-item-below{margin:6px 12px 10px!important}
    .m-item-3-col__column--image:has(> .psa-cf-badge),.m-item-3-col__column--imageResize:has(> .psa-cf-badge){height:auto!important}
  }
  .psa-cf-card-match{outline:var(--psa-cf-border, 4px) solid #1a7f37!important;outline-offset:calc(-1 * var(--psa-cf-border, 4px));border-radius:10px}
  .psa-cf-card-nomatch{opacity:.28;filter:grayscale(65%);transition:opacity .15s ease,filter .15s ease}
  @media (hover: hover) and (pointer: fine){.psa-cf-card-nomatch:hover{opacity:.75;filter:grayscale(15%)}}
  .psa-cf-card-nomatch.psa-cf-reveal{opacity:.75;filter:grayscale(15%)}
  .psa-cf-card-norange{outline:var(--psa-cf-border, 4px) solid #0969da!important;outline-offset:calc(-1 * var(--psa-cf-border, 4px));border-radius:10px}
  #psa-cf-fab{position:fixed;right:12px;bottom:calc(12px + env(safe-area-inset-bottom, 0px));z-index:2147483646;border:0;border-radius:20px;padding:9px 14px;
    font:700 14px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#fff;background:#1f2328;
    box-shadow:0 2px 8px rgba(0,0,0,.35);cursor:pointer}
  #psa-cf-panel{position:fixed;right:12px;bottom:calc(58px + env(safe-area-inset-bottom, 0px));z-index:2147483647;width:min(340px,calc(100vw - 24px));box-sizing:border-box;
    background:#fff;color:#1f2328;border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.3);padding:14px 16px;
    font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}
  #psa-cf-panel[hidden]{display:none}
  #psa-cf-panel h2{font-size:16px;margin:0 0 10px}
  #psa-cf-panel label{display:block;margin:8px 0 2px;font-weight:600}
  #psa-cf-panel .psa-cf-row{display:flex;gap:8px}
  #psa-cf-panel .psa-cf-row > div{flex:1}
  #psa-cf-panel input[type=text]{width:100%;box-sizing:border-box;font-size:16px;padding:6px 8px;border:1px solid #d0d7de;border-radius:6px}
  #psa-cf-panel input[type=range]{width:100%;margin:4px 0 0;cursor:pointer}
  #psa-cf-panel .psa-cf-scale-head{display:flex;justify-content:space-between;align-items:baseline}
  #psa-cf-panel .psa-cf-scale-val{font-size:13px;color:#59636e;font-weight:400}
  #psa-cf-panel .psa-cf-check{display:flex;gap:8px;align-items:center;font-weight:600;margin-top:10px;cursor:pointer}
  #psa-cf-panel .psa-cf-pills{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 4px}
  #psa-cf-panel .psa-cf-pill{font-size:13px;font-weight:600;padding:5px 12px;border-radius:999px;border:1px solid #d0d7de;background:#f6f8fa;color:#59636e;cursor:pointer}
  #psa-cf-panel .psa-cf-pill[aria-pressed="true"]{background:#1f2328;color:#fff;border-color:#1f2328}
  #psa-cf-panel .psa-cf-warn{color:#9a6700;font-size:12px;margin-top:4px}
  #psa-cf-panel .psa-cf-notice{margin-top:8px;font-size:13px;color:#9a6700}
  #psa-cf-panel .psa-cf-buttons{display:flex;gap:8px;margin-top:12px}
  #psa-cf-panel button{font-size:14px;padding:6px 10px;border-radius:6px;border:1px solid #d0d7de;background:#f6f8fa;cursor:pointer}
  `;

  function injectCss() {
    if (document.getElementById('psa-cf-style')) return;
    const style = document.createElement('style');
    style.id = 'psa-cf-style';
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function mountBadge(rec) {
    // Remove any stale badges left over from cloned cards or saved DOM snapshots.
    rec.el.querySelectorAll('psa-cf-badge').forEach((n) => { if (n !== rec.badge) n.remove(); });
    const media = rec.el.querySelector(MEDIA_SEL);
    const img = rec.el.querySelector('img');
    const link = img && img.closest('a');
    const host = media || (link && rec.el.contains(link) && link.parentElement ? link.parentElement : img ? img.parentElement : rec.el);
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    const badge = document.createElement('psa-cf-badge'); // custom tag: eBay styles `.su-image > div` to fill the photo
    badge.className = 'psa-cf-badge';
    badge.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.closest('a, .psa-cf-mkt-btn')) return; // cert link or market-insights button handles its own click
      e.preventDefault();
      const entry = cache[rec.itemId];
      if (rec.view === 'result' && entry && !entry.c.length && !entry.d && !inflight.has(rec.itemId)) {
        status.deepPaused = false;
        enqueueDeep(rec.itemId, cardImageIds(rec.el), hintGrader(rec.title), allowedGradersFor(rec.title));
      } else if (rec.view === 'error') {
        if (entry && !entry.c.length && !entry.d) {
          status.deepPaused = false;
          enqueueDeep(rec.itemId, cardImageIds(rec.el), hintGrader(rec.title), allowedGradersFor(rec.title));
        } else {
          rec.noImgTries = 0;
          start(rec);
        }
      }
    });
    host.appendChild(badge);
    rec.badge = badge;
    render(rec);
  }

  function appendCertLinks(nodes, certs, graderId) {
    const grader = GRADER_MAP[graderId] || GRADER_MAP.PSA;
    certs.forEach((c, idx) => {
      if (idx > 0) nodes.push(', ');
      const safeCert = String(c).replace(/[^A-Za-z0-9]/g, '');
      nodes.push(el('a', {
        href: grader.certUrl(safeCert),
        target: '_blank',
        rel: 'noopener noreferrer',
      }, safeCert));
    });
  }

  // ---------------------------------------------------------------------------
  // On-click Market Insights (eBay /wcs/get-market-data + /wcs/get-multi-grader-pop-report)
  // ---------------------------------------------------------------------------
  const marketCache = new Map(); // itemId -> { market, pop, authRequired, error }
  let marketPop = null;
  let marketAnchorBtn = null;
  let marketActiveId = null;

  function shortGraderName(name, id) {
    if (id === '275010' || /\bPSA\b|Professional\s+Sports\s+Authenticator/i.test(name || '')) return 'PSA';
    if (id === '275015' || /\bCGC\b|Certified\s+Guaranty\s+Company/i.test(name || '')) return 'CGC';
    if (id === '275013' || /\bBGS\b|Beckett/i.test(name || '')) return 'BGS';
    if (id === '275012' || /\bSGC\b|Sportscard\s+Guaranty/i.test(name || '')) return 'SGC';
    if (/\bTAG\b|Technical\s+Authentication/i.test(name || '')) return 'TAG';
    if (/\bACE\b/i.test(name || '')) return 'ACE';
    return (name || '').replace(/\s*\([^)]*\)/g, '').trim() || 'Graded';
  }

  function fmtMoney(amount, currency = 'USD') {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const cur = String(currency || 'USD').toUpperCase();
    const rounded = Math.round(n);
    try {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: cur,
        currencyDisplay: 'narrowSymbol',
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      }).format(rounded);
    } catch {
      return `$${rounded.toLocaleString('en-US')}`;
    }
  }

  function fmtSoldDate(iso) {
    if (!iso) return '';
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    const dt = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : new Date(iso);
    if (Number.isNaN(dt.getTime())) return String(iso);
    return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }

  function cleanCardQuery(rawTitle, grader, grade) {
    let q = String(rawTitle || '')
      .replace(/\b(?:PSA|CGC|BGS|SGC|TAG|ACE)\s*(?:10|[1-9](?:\.5)?)\b/gi, ' ')
      .replace(/\b(?:GEM\s*MINT|MINT|NM-?MT|EX-?MT|POP\s*\d+|CERT\s*#?\s*[A-Z]?\d+|ENGLISH|CARD|TCG|POK[EÉ]MON\s+TCG)\b/gi, ' ')
      .replace(/[^\w\s/-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (grader && grade) q = `${q} ${grader} ${grade}`.trim();
    return q || String(rawTitle || '').trim();
  }

  function parseMarketPayload(json) {
    const listing = json && json.data && json.data.listingV2ById && json.data.listingV2ById.listing;
    if (!listing) return null;
    const item0 = Array.isArray(listing.items) ? listing.items[0] : null;
    const epid = (listing.sellerProduct && listing.sellerProduct.epid && listing.sellerProduct.epid.id)
      || (item0 && item0.autoTagProduct && item0.autoTagProduct.id)
      || null;
    const categoryId = (listing.category && listing.category.primaryCategory && listing.category.primaryCategory.id) || '183454';
    const conditionId = (listing.itemCondition && listing.itemCondition.id) || '2750';
    const title = (listing.sellerProduct && listing.sellerProduct.title) || '';

    let ownGrader = null;
    let ownGrade = null;
    const descs = (listing.itemCondition && listing.itemCondition.itemConditionDescriptors) || [];
    for (const d of descs) {
      const cid = d && d.conditionDescriptor && d.conditionDescriptor.id;
      const val = Array.isArray(d && d.conditionDescriptorValues) ? d.conditionDescriptorValues[0] : null;
      if (!val) continue;
      if (cid === '27501') ownGrader = shortGraderName(val.displayName, val.id);
      if (cid === '27502') ownGrade = String(val.displayName || '').trim();
    }

    const tc = item0 && item0.itemCollectiblePriceGuidance && item0.itemCollectiblePriceGuidance.tradingCardsOnViewItem;
    const extractGuidance = (pg) => {
      if (!pg) return null;
      const rec = pg.recommendations || {};
      const sug = (rec.fixedPrice && rec.fixedPrice.suggestedPrice && rec.fixedPrice.suggestedPrice.original)
        || (rec.auction && rec.auction.suggestedPrice && rec.auction.suggestedPrice.original)
        || null;
      const rng = rec.soldPriceRange || {};
      const min = rng.minPrice && rng.minPrice.original;
      const max = rng.maxPrice && rng.maxPrice.original;
      const meta = pg.meta || {};
      const count = Number(meta.totalTransactions || meta.totalUnitSold || 0);
      if (!sug && !count) return null;
      return {
        amount: sug ? Number(sug.amount) : null,
        currency: (sug && sug.currency) || (min && min.currency) || 'USD',
        min: min ? Number(min.amount) : null,
        max: max ? Number(max.amount) : null,
        count,
        windowDays: Number(meta.dateWindowAppliedInDays || 90),
      };
    };

    const ownPg = tc && tc.priceGuidance;
    const ownGuidance = extractGuidance(ownPg);
    const recentSales = ((ownPg && ownPg.listings) || [])
      .map((row) => {
        const pp = row.proofPoint || {};
        const p = row.price && row.price.original;
        const sh = row.shippingCost && row.shippingCost.original;
        return {
          listingId: pp.listingId || null,
          title: pp.title || '',
          soldDate: row.soldDate || '',
          price: p ? Number(p.amount) : null,
          currency: (p && p.currency) || 'USD',
          shipping: sh ? Number(sh.amount) : 0,
          format: pp.listingFormat || '',
          bestOffer: !!pp.bestOffer,
          bidCount: Number(pp.bidCount || 0),
        };
      })
      .filter((s) => s.price != null || s.soldDate)
      .sort((a, b) => String(b.soldDate).localeCompare(String(a.soldDate)));

    const raw = extractGuidance(tc && tc.priceGuidanceByUngradedCondition);
    const byGrader = ((tc && tc.priceGuidanceByGradingCompany) || []).map((g) => ({
      grader: shortGraderName(g.grader && g.grader.displayName, g.grader && g.grader.id),
      grades: (g.grades || [])
        .map((gr) => {
          const stats = extractGuidance(gr.priceGuidance);
          if (!stats) return null;
          return { grade: String((gr.grade && gr.grade.displayName) || '').trim(), ...stats };
        })
        .filter(Boolean),
    })).filter((g) => g.grades.length);

    return { epid, categoryId, conditionId, title, ownGrader, ownGrade, ownGuidance, recentSales, raw, byGrader };
  }

  function parsePopPayload(json) {
    const entry = json && Array.isArray(json.input) ? json.input[0] : null;
    if (!entry) return null;
    const specTitle = (entry.specificationProperty && entry.specificationProperty.description) || '';
    const psa = (entry.populationReports || []).find((r) => r && r.professionalGrader === 'PSA');
    if (!psa) return specTitle ? { specTitle, byGrade: null, total: null, updatedAt: null } : null;
    const d = psa.populationReportDetail || {};
    const byGrade = {
      10: d.grade10, 9: d.grade9, 8: d.grade8, 7: d.grade7, 6: d.grade6,
      5: d.grade5, 4: d.grade4, 3: d.grade3, 2: d.grade2, 1.5: d.grade1pt5, 1: d.grade1, Auth: d.auth,
    };
    const total = psa.certifiedTradingCardPopulationStatistics && psa.certifiedTradingCardPopulationStatistics.populationOfAllGrades;
    return { specTitle, byGrade, total: typeof total === 'number' ? total : null, updatedAt: psa.lastUpdatedAt || null };
  }

  async function fetchJsonSameOrigin(url) {
    const res = await fetchWithTimeout(url, { credentials: 'include', headers: { accept: 'application/json' } }, ITEM_TIMEOUT_MS);
    if (res.status === 401 || res.status === 403 || /signin\.ebay\./i.test(res.url || '')) {
      return { authRequired: true };
    }
    if (!res.ok) throw httpError(res.status, url);
    const ct = (res.headers && res.headers.get('content-type')) || '';
    if (!ct.includes('json')) {
      const txt = await res.text();
      if (/signin|Sign in to your account/i.test(txt)) return { authRequired: true };
      try { return { json: JSON.parse(txt) }; } catch { return { authRequired: true }; }
    }
    return { json: await res.json() };
  }

  async function loadMarketData(itemId, knownEpid, onUpdate) {
    const cached = marketCache.get(itemId);
    if (cached && cached.done) return cached;
    const state = { done: false, market: null, pop: null, authRequired: false, error: null };
    marketCache.set(itemId, state);

    const fetchPop = async (epid, catId = '183454', condId = '2750') => {
      if (!epid) return;
      try {
        const popUrl = `https://www.ebay.com/wcs/get-multi-grader-pop-report?epid=${encodeURIComponent(epid)}&categoryId=${encodeURIComponent(catId)}&marketplaceId=EBAY-US&conditionId=${encodeURIComponent(condId)}`;
        const r = await fetchJsonSameOrigin(popUrl);
        if (r.json) {
          state.pop = parsePopPayload(r.json);
          if (onUpdate) onUpdate(state);
        }
      } catch (e) {
        log('pop report fetch failed', itemId, e);
      }
    };

    try {
      const mktUrl = `https://www.ebay.com/wcs/get-market-data/listing-id?listingid=${encodeURIComponent(itemId)}`;
      const popPromise = knownEpid ? fetchPop(knownEpid) : null;
      const mktRes = await fetchJsonSameOrigin(mktUrl);
      if (mktRes.authRequired) {
        state.authRequired = true;
      } else {
        state.market = parseMarketPayload(mktRes.json);
      }
      if (onUpdate) onUpdate(state);
      const discoveredEpid = state.market && state.market.epid;
      if (!popPromise && discoveredEpid) {
        await fetchPop(discoveredEpid, state.market.categoryId, state.market.conditionId);
      } else if (popPromise) {
        await popPromise;
      }
    } catch (e) {
      warn('market insights fetch failed', itemId, e);
      state.error = (e && e.message) || 'Failed to load market insights';
      marketCache.delete(itemId); // allow retrying transient failures
    } finally {
      state.done = !state.error;
      if (onUpdate) onUpdate(state);
    }
    return state;
  }

  function ensureMarketPopover() {
    if (marketPop && marketPop.isConnected) return marketPop;
    marketPop = el('div', { id: 'psa-cf-mkt-pop', hidden: true, role: 'dialog', 'aria-label': 'Card market insights' });
    document.body.appendChild(marketPop);
    document.addEventListener('pointerdown', (e) => {
      if (!marketPop || marketPop.hidden) return;
      if (marketPop.contains(e.target) || (e.target && e.target.closest && e.target.closest('.psa-cf-mkt-btn'))) return;
      closeMarketPopover();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && marketPop && !marketPop.hidden) closeMarketPopover();
    });
    window.addEventListener('resize', () => { if (marketPop && !marketPop.hidden) positionMarketPopover(); }, { passive: true });
    return marketPop;
  }

  function closeMarketPopover() {
    if (marketAnchorBtn) marketAnchorBtn.setAttribute('aria-expanded', 'false');
    marketAnchorBtn = null;
    marketActiveId = null;
    if (marketPop) marketPop.hidden = true;
  }

  function positionMarketPopover() {
    if (!marketPop || marketPop.hidden || !marketAnchorBtn || !marketAnchorBtn.isConnected) return;
    const rect = marketAnchorBtn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 12;
    const pw = marketPop.offsetWidth || 360;
    const ph = marketPop.offsetHeight || 240;
    let left = rect.left;
    if (left + pw > vw - pad) left = vw - pad - pw;
    if (left < pad) left = pad;
    let top = rect.bottom + 6;
    if (top + ph > vh - pad && rect.top - 6 - ph >= pad) {
      top = rect.top - 6 - ph;
    } else if (top + ph > vh - pad) {
      top = Math.max(pad, vh - pad - ph);
    }
    marketPop.style.left = `${Math.round(left)}px`;
    marketPop.style.top = `${Math.round(top)}px`;
  }

  function renderMarketPopover(ctx, state) {
    const pop = ensureMarketPopover();
    const mkt = state && state.market;
    const popData = state && state.pop;
    const displayTitle = (mkt && mkt.title) || (popData && popData.specTitle) || ctx.title || `Listing #${ctx.itemId}`;
    const graderLabel = (mkt && mkt.ownGrader) || ctx.grader || null;
    const gradeLabel = (mkt && mkt.ownGrade) || null;
    const closeBtn = el('button', { type: 'button', className: 'psa-cf-mkt-close', 'aria-label': 'Close market insights' }, '×');
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); closeMarketPopover(); });

    const body = [
      el('div', { className: 'psa-cf-mkt-head' }, el('div', { className: 'psa-cf-mkt-title' }, displayTitle), closeBtn),
    ];

    if (!state || (!state.done && !mkt && !state.authRequired && !state.error)) {
      body.push(el('div', { className: 'psa-cf-mkt-msg' }, 'Loading eBay market data…'));
    } else if (state.authRequired) {
      body.push(el('div', { className: 'psa-cf-mkt-msg' }, 'Sign in to eBay to view Price Guide values and recent comps.'));
    } else if (state.error) {
      body.push(el('div', { className: 'psa-cf-mkt-msg' }, `Couldn't load market data (${state.error}).`));
    } else {
      const metaParts = [];
      if (graderLabel) metaParts.push(el('span', { className: 'psa-cf-mkt-chip' }, gradeLabel ? `${graderLabel} ${gradeLabel}` : graderLabel));
      if (popData && popData.total != null) metaParts.push(el('span', null, `Total PSA Pop: ${popData.total.toLocaleString('en-US')}`));
      const windowDays = (mkt && mkt.ownGuidance && mkt.ownGuidance.windowDays) || 90;
      metaParts.push(el('span', null, `${windowDays}d eBay sales`));
      body.push(el('div', { className: 'psa-cf-mkt-meta' }, ...metaParts));

      const hasAnyPrices = !!(mkt && (mkt.ownGuidance || (mkt.byGrader && mkt.byGrader.length) || (mkt.recentSales && mkt.recentSales.length)));
      if (!hasAnyPrices) {
        body.push(el('div', { className: 'psa-cf-mkt-msg' }, 'No eBay Price Guide sales data found for this listing in the last 90 days.'));
      } else {
        // 1. PSA 10 / 9 / 8 grid
        const psaGroup = (mkt.byGrader || []).find((g) => g.grader === 'PSA');
        const psaMap = new Map((psaGroup ? psaGroup.grades : []).map((g) => [g.grade, g]));
        const gridCells = ['10', '9', '8'].map((gr) => {
          const d = psaMap.get(gr);
          const popCount = popData && popData.byGrade && typeof popData.byGrade[gr] === 'number' ? popData.byGrade[gr] : null;
          const isCur = graderLabel === 'PSA' && gradeLabel === gr;
          const subs = [];
          if (d) {
            if (d.min != null && d.max != null && d.min !== d.max) {
              subs.push(`${fmtMoney(d.min, d.currency)}–${fmtMoney(d.max, d.currency)}`);
            }
            subs.push(`${d.count} sold`);
          }
          if (popCount != null) subs.push(`Pop ${popCount.toLocaleString('en-US')}`);
          return el(
            'div',
            { className: `psa-cf-mkt-cell${isCur ? ' is-current' : ''}` },
            el('div', { className: 'psa-cf-mkt-grade' }, `PSA ${gr}`),
            el('div', { className: 'psa-cf-mkt-val' }, d ? fmtMoney(d.amount, d.currency) : '—'),
            subs.length ? el('div', { className: 'psa-cf-mkt-sub' }, ...subs.map((line) => el('div', { className: 'psa-cf-mkt-sub-line' }, line))) : null,
          );
        });
        body.push(el('div', { className: 'psa-cf-mkt-grid' }, ...gridCells));

        // 2. Other grades/graders strip (e.g. CGC 9/8.5, PSA 7, BGS 9)
        const others = [];
        for (const grp of mkt.byGrader || []) {
          for (const gr of grp.grades) {
            if (grp.grader === 'PSA' && (gr.grade === '10' || gr.grade === '9' || gr.grade === '8')) continue;
            const isCur = graderLabel === grp.grader && gradeLabel === gr.grade;
            others.push({ label: `${grp.grader} ${gr.grade}`, val: fmtMoney(gr.amount, gr.currency), count: gr.count, isCur });
          }
        }
        if (others.length) {
          others.sort((a, b) => Number(b.isCur) - Number(a.isCur));
          body.push(el(
            'div',
            { className: 'psa-cf-mkt-others' },
            ...others.slice(0, 6).map((o) => el(
              'span',
              { className: `psa-cf-mkt-other${o.isCur ? ' is-current' : ''}` },
              `${o.label}: ${o.val} (${o.count})`,
            )),
          ));
        }

        // 3. Recent sales list (up to 5)
        if (mkt.recentSales && mkt.recentSales.length) {
          body.push(el('div', { className: 'psa-cf-mkt-sec' }, `Recent sales${graderLabel && gradeLabel ? ` · ${graderLabel} ${gradeLabel}` : ''}`));
          const compRows = mkt.recentSales.slice(0, 5).map((s) => {
            const dt = fmtSoldDate(s.soldDate);
            const fmtTxt = s.format === 'AUCTION'
              ? (s.bidCount ? `Auction (${s.bidCount}b)` : 'Auction')
              : s.bestOffer ? 'Best Offer' : 'Buy It Now';
            const total = s.price != null ? s.price + (s.shipping > 0 ? s.shipping : 0) : null;
            const totalTxt = fmtMoney(total, s.currency);
            const right = s.listingId
              ? el('a', { href: `https://www.ebay.com/itm/${s.listingId}`, target: '_blank', rel: 'noopener noreferrer' }, totalTxt)
              : el('strong', null, totalTxt);
            return el(
              'div',
              { className: 'psa-cf-mkt-comp' },
              el('span', { className: 'psa-cf-mkt-comp-meta' }, `${dt || 'Sold'} · ${fmtTxt}`),
              right,
            );
          });
          body.push(el('div', { className: 'psa-cf-mkt-comps' }, ...compRows));
        } else if (graderLabel && gradeLabel) {
          body.push(el('div', { className: 'psa-cf-mkt-msg' }, `No ${graderLabel} ${gradeLabel} sales in the last ${windowDays} days.`));
        }
      }
    }

    // Footer action: Card Ladder (copies clean search query to clipboard)
    const clQuery = cleanCardQuery((popData && popData.specTitle) || displayTitle, graderLabel, gradeLabel);
    const clBtn = el('button', { type: 'button', className: 'psa-cf-mkt-link', title: `Opens Card Ladder and copies "${clQuery}"` }, 'Card Ladder ↗');
    clBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(clQuery).catch(() => {});
        clBtn.textContent = 'Copied query · Opening…';
        setTimeout(() => { clBtn.textContent = 'Card Ladder ↗'; }, 1800);
      }
      window.open('https://app.cardladder.com/sales-history', '_blank', 'noopener,noreferrer');
    });
    body.push(el('div', { className: 'psa-cf-mkt-foot' }, clBtn));

    pop.replaceChildren(...body);
    positionMarketPopover();
  }

  function makeMarketButton(ctx) {
    const isOpen = marketActiveId === ctx.itemId && marketPop && !marketPop.hidden;
    const btn = el(
      'button',
      {
        type: 'button',
        className: 'psa-cf-mkt-btn',
        title: 'View PSA 10/9/8 values, last sold & pop',
        'aria-label': 'View PSA 10/9/8 values, last sold & pop',
        'aria-expanded': String(isOpen),
      },
      makeDollarIcon(),
    );
    if (isOpen) marketAnchorBtn = btn;
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pop = ensureMarketPopover();
      if (marketActiveId === ctx.itemId && !pop.hidden) {
        closeMarketPopover();
        return;
      }
      if (marketAnchorBtn && marketAnchorBtn !== btn) marketAnchorBtn.setAttribute('aria-expanded', 'false');
      marketAnchorBtn = btn;
      marketActiveId = ctx.itemId;
      btn.setAttribute('aria-expanded', 'true');
      pop.hidden = false;
      const existing = marketCache.get(ctx.itemId);
      renderMarketPopover(ctx, existing || null);
      if (!existing || !existing.done) {
        loadMarketData(ctx.itemId, ctx.epid || null, (st) => {
          if (marketActiveId === ctx.itemId && marketPop && !marketPop.hidden) {
            renderMarketPopover(ctx, st);
          }
        });
      }
    });
    return btn;
  }

  function render(rec) {
    const b = rec.badge;
    if (!b) return;
    const entry = cache[rec.itemId];
    let cls = '';
    let title = '';
    const nodes = [];
    const entryGrader = (entry && entry.g) || 'PSA';
    const excl = excludedGrader(rec.title);
    const lang = !IS_WATCHLIST && settings.englishOnly ? nonEnglishLang(rec.title) : null;
    let hideBadge = false;
    if (excl && excl !== 'Off') {
      cls = 'psa-cf-none';
      nodes.push(excl);
      if (entry && entry.c.length) { nodes.push(': '); appendCertLinks(nodes, entry.c, entryGrader); }
      title = `Skipped: listing title indicates ${excl}.`;
    } else if (lang) {
      cls = 'psa-cf-none';
      nodes.push(lang);
      if (entry && entry.c.length) { nodes.push(': '); appendCertLinks(nodes, entry.c, entryGrader); }
      title = `Filtered out: listing title indicates ${lang}.`;
    } else if (!IS_WATCHLIST && settings.dimViewed && viewed[rec.itemId]) {
      cls = 'psa-cf-none';
      nodes.push('Viewed');
      if (entry && entry.c.length) { nodes.push(': '); appendCertLinks(nodes, entry.c, entryGrader); }
      title = 'Already viewed.';
    } else if (excl === 'Off') {
      hideBadge = true;
    } else switch (rec.view) {
      case 'idle':
      case 'queued':
      case 'waitingImg':
        nodes.push('Scanning…');
        break;
      case 'scanning':
        nodes.push('Reading cert…');
        break;
      case 'deepQueued':
        nodes.push('No cert in photo · checking listing soon…');
        break;
      case 'deep':
        nodes.push('Checking listing…');
        break;
      case 'error':
        cls = 'psa-cf-error psa-cf-tap';
        nodes.push('Error · tap to retry');
        title = rec.msg || '';
        break;
      default: {
        if (!entry) {
          nodes.push('Scanning…');
          break;
        }
        if (entry.c.length) {
          if (IS_WATCHLIST) {
            cls = 'psa-cf-norange';
            nodes.push(`${entryGrader}: `);
            appendCertLinks(nodes, entry.c, entryGrader);
            title = `Found via ${entry.s || 'scan'}. Tap the number to open the ${entryGrader} cert page.`;
          } else if (!settings.graders[entryGrader]) {
            cls = 'psa-cf-none';
            nodes.push(`${entryGrader}: `);
            appendCertLinks(nodes, entry.c, entryGrader);
            title = `${entryGrader} is turned off.`;
          } else if (entryGrader !== 'PSA') {
            const hasRange = settings.min != null || settings.max != null;
            cls = hasRange ? 'psa-cf-match' : 'psa-cf-norange';
            nodes.push(`${entryGrader}: `);
            appendCertLinks(nodes, entry.c, entryGrader);
            title = `Found via ${entry.s || 'scan'}. Tap the number to open the ${entryGrader} cert page.`;
          } else {
            const flags = entry.c.map(inRange);
            const anyMatch = flags.some((f) => f === true);
            cls = flags[0] === null ? 'psa-cf-norange' : anyMatch ? 'psa-cf-match' : 'psa-cf-nomatch';
            const prefix = flags[0] === null || anyMatch ? 'PSA: ' : 'Out of range: ';
            nodes.push(prefix);
            appendCertLinks(nodes, entry.c, 'PSA');
            title = `Found via ${entry.s || 'scan'}. Tap the number to verify on psacard.com.`;
          }
        } else if (entry.d) {
          cls = 'psa-cf-none';
          nodes.push('No cert found');
          title = 'No readable barcode/QR in the photos and no cert number in the listing details.';
        } else {
          cls = 'psa-cf-none psa-cf-tap';
          nodes.push(status.deepPaused ? 'No cert in photo (listing checks paused)' : 'No cert in photo · tap to check listing');
        }
      }
    }
    const canShowMkt = !hideBadge && rec.itemId && (
      (entry && entry.c.length > 0)
      || rec.view === 'result'
      || (excl && excl !== 'Off')
      || !!lang
      || (!IS_WATCHLIST && settings.dimViewed && !!viewed[rec.itemId])
    );
    if (canShowMkt) {
      nodes.push(makeMarketButton({
        itemId: rec.itemId,
        epid: rec.epid || null,
        title: rec.title,
        grader: entry && entry.c.length ? entryGrader : null,
      }));
    }
    b.className = cls ? `psa-cf-badge ${cls}` : 'psa-cf-badge';
    b.title = title;
    b.replaceChildren(...nodes.map((n) => (typeof n === 'string' ? document.createTextNode(n) : n)));
    if (IS_WATCHLIST) {
      b.hidden = !!(excl && !(entry && entry.c.length));
      rec.el.classList.remove('psa-cf-card-match', 'psa-cf-card-nomatch', 'psa-cf-reveal', 'psa-cf-card-norange');
    } else {
      b.hidden = hideBadge;
      const isNoMatch = !hideBadge && (b.classList.contains('psa-cf-nomatch') || b.classList.contains('psa-cf-none'));
      rec.el.classList.toggle('psa-cf-card-match', !hideBadge && b.classList.contains('psa-cf-match'));
      rec.el.classList.toggle('psa-cf-card-nomatch', isNoMatch);
      if (!isNoMatch) rec.el.classList.remove('psa-cf-reveal');
      rec.el.classList.toggle('psa-cf-card-norange', !hideBadge && b.classList.contains('psa-cf-norange'));
    }
  }

  let onRenderAllExtra = null;
  const renderAll = () => {
    recsById.forEach((recs) => recs.forEach(render));
    if (onRenderAllExtra) onRenderAllExtra();
  };

  // ---------------------------------------------------------------------------
  // UI: floating button + settings panel
  // ---------------------------------------------------------------------------
  let fab = null;
  let panel = null;
  let ui = null;

  function parseCert(v) {
    const d = String(v || '').replace(/[^\d]/g, '');
    return d ? Number(d) : null;
  }

  function applyAppearance() {
    const n = Number(settings.badgeScale);
    const scale = Number.isFinite(n) ? Math.min(2.5, Math.max(0.75, n)) : 1.5;
    settings.badgeScale = scale;
    document.documentElement.style.setProperty('--psa-cf-scale', String(scale));
    if (ui && ui.scaleVal) ui.scaleVal.textContent = `${scale.toFixed(2).replace(/\.?0+$/, '')}×`;

    const b = Number(settings.borderPx);
    const borderPx = Number.isFinite(b) ? Math.min(10, Math.max(0, Math.round(b))) : 4;
    settings.borderPx = borderPx;
    document.documentElement.style.setProperty('--psa-cf-border', `${borderPx}px`);
    if (ui && ui.borderVal) ui.borderVal.textContent = borderPx === 0 ? '0px (off)' : `${borderPx}px`;
  }

  function buildPanel() {
    fab = el('button', { id: 'psa-cf-fab', type: 'button' }, 'PSA Certs');
    const minInput = el('input', { id: 'psa-cf-min', type: 'text', inputmode: 'numeric', placeholder: 'no minimum', autocomplete: 'off' });
    const maxInput = el('input', { id: 'psa-cf-max', type: 'text', inputmode: 'numeric', placeholder: 'no maximum', autocomplete: 'off' });
    const rangeWarn = el('div', { className: 'psa-cf-warn', hidden: true });
    const scaleVal = el('span', { className: 'psa-cf-scale-val' });
    const scaleInput = el('input', { id: 'psa-cf-scale', type: 'range', min: '0.75', max: '2.5', step: '0.05' });
    const borderVal = el('span', { className: 'psa-cf-scale-val' });
    const borderInput = el('input', { id: 'psa-cf-border', type: 'range', min: '0', max: '10', step: '1' });
    const englishOnlyInput = el('input', { id: 'psa-cf-enonly', type: 'checkbox' });
    const dimViewedInput = el('input', { id: 'psa-cf-dimviewed', type: 'checkbox' });
    const noticeEl = el('div', { className: 'psa-cf-notice' });
    const closeBtn = el('button', { type: 'button', id: 'psa-cf-close' }, 'Close');

    const pillButtons = GRADERS.map((g) => {
      const btn = el('button', {
        type: 'button',
        className: 'psa-cf-pill',
        'aria-pressed': String(!!settings.graders[g.id]),
      }, g.label);
      btn.addEventListener('click', () => {
        const next = !settings.graders[g.id];
        settings.graders[g.id] = next;
        btn.setAttribute('aria-pressed', String(next));
        store.set('settings', settings);
        if (next) {
          recsById.forEach((recs) => recs.forEach((rec) => {
            if (rec.view === 'excluded' && !excludedGrader(rec.title)) {
              rec.view = 'idle';
              io.observe(rec.el);
            }
          }));
          scanVisibleIdle();
        }
        renderAll();
      });
      return btn;
    });

    panel = el(
      'div',
      { id: 'psa-cf-panel', hidden: true },
      el('h2', null, 'PSA Cert Finder'),
      el('label', null, 'Graders'),
      el('div', { className: 'psa-cf-pills' }, pillButtons),
      el(
        'div',
        { className: 'psa-cf-row' },
        el('div', null, el('label', { htmlFor: 'psa-cf-min' }, 'PSA from'), minInput),
        el('div', null, el('label', { htmlFor: 'psa-cf-max' }, 'PSA to'), maxInput),
      ),
      rangeWarn,
      el('label', { htmlFor: 'psa-cf-scale', className: 'psa-cf-scale-head' }, el('span', null, 'Badge size'), scaleVal),
      scaleInput,
      el('label', { htmlFor: 'psa-cf-border', className: 'psa-cf-scale-head' }, el('span', null, 'Border size'), borderVal),
      borderInput,
      el('label', { className: 'psa-cf-check' }, englishOnlyInput, el('span', null, 'English Only')),
      el('label', { className: 'psa-cf-check' }, dimViewedInput, el('span', null, 'Hide viewed')),
      noticeEl,
      el('div', { className: 'psa-cf-buttons' }, closeBtn),
    );
    document.body.append(panel, fab);
    ui = { minInput, maxInput, rangeWarn, scaleInput, scaleVal, borderInput, borderVal, englishOnlyInput, dimViewedInput, noticeEl };

    minInput.value = settings.min ?? '';
    maxInput.value = settings.max ?? '';
    applyAppearance();
    scaleInput.value = String(settings.badgeScale);
    borderInput.value = String(settings.borderPx);
    englishOnlyInput.checked = !!settings.englishOnly;
    dimViewedInput.checked = !!settings.dimViewed;

    fab.addEventListener('click', () => { panel.hidden = !panel.hidden; updatePanel(); });
    closeBtn.addEventListener('click', () => { panel.hidden = true; });
    document.addEventListener('pointerdown', (e) => {
      if (panel.hidden) return;
      if (panel.contains(e.target) || fab.contains(e.target)) return;
      panel.hidden = true;
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !panel.hidden) panel.hidden = true;
    });

    const onRange = () => {
      settings.min = parseCert(minInput.value);
      settings.max = parseCert(maxInput.value);
      store.set('settings', settings);
      renderAll();
      updatePanel();
    };
    minInput.addEventListener('input', onRange);
    maxInput.addEventListener('input', onRange);

    scaleInput.addEventListener('input', () => {
      settings.badgeScale = Number(scaleInput.value);
      applyAppearance();
      store.set('settings', settings);
    });

    borderInput.addEventListener('input', () => {
      settings.borderPx = Number(borderInput.value);
      applyAppearance();
      store.set('settings', settings);
    });

    englishOnlyInput.addEventListener('change', (e) => {
      settings.englishOnly = e.target.checked;
      store.set('settings', settings);
      if (!settings.englishOnly) {
        recsById.forEach((recs) => recs.forEach((rec) => {
          if (rec.view === 'nonEnglish') {
            rec.view = 'idle';
            io.observe(rec.el);
          }
        }));
        scanVisibleIdle();
      }
      renderAll();
    });

    dimViewedInput.addEventListener('change', (e) => {
      settings.dimViewed = e.target.checked;
      store.set('settings', settings);
      renderAll();
    });
  }

  function updatePanel() {
    if (!ui || !panel || panel.hidden) return;
    const inverted = settings.min != null && settings.max != null && settings.min > settings.max;
    ui.rangeWarn.hidden = !inverted;
    if (inverted) ui.rangeWarn.textContent = 'Note: "PSA from" is greater than "PSA to", so nothing can match.';
    ui.noticeEl.textContent = status.notice;
  }

  // ---------------------------------------------------------------------------
  // Observers & boot
  // ---------------------------------------------------------------------------
  function isOurNode(n) {
    return n && n.nodeType === 1 && (n.matches('.psa-cf-badge, #psa-cf-panel, #psa-cf-fab, #psa-cf-mkt-pop') || !!n.closest('.psa-cf-badge, #psa-cf-panel, #psa-cf-fab, #psa-cf-mkt-pop'));
  }

  function isOwnMutation(m) {
    if (isOurNode(m.target)) return true;
    // Ignore pure insertions of our own badge/panel, but never ignore removals (e.g. eBay wiping a badge).
    return m.type === 'childList' && m.addedNodes.length > 0 && m.removedNodes.length === 0 && [...m.addedNodes].every(isOurNode);
  }

  function loadCleanCache(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!v || typeof v !== 'object' || !Array.isArray(v.c)) continue;
      // Drop legacy misclassified 10-digit CGC certs that older versions cached as PSA.
      if ((v.g || 'PSA') === 'PSA' && v.c.some((c) => /^\d{10,}$/.test(c))) continue;
      out[k] = v;
    }
    return out;
  }

  function setupTouchReveal() {
    let timer = null;
    let revealed = null;
    let activeCard = null;
    let moved = false;
    let toggledByHold = false;
    let startX = 0;
    let startY = 0;
    const cancelTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const clearRevealed = () => {
      if (revealed) {
        revealed.classList.remove('psa-cf-reveal');
        revealed = null;
      }
    };
    const toggleCard = (card) => {
      if (revealed === card) {
        clearRevealed();
      } else {
        clearRevealed();
        card.classList.add('psa-cf-reveal');
        revealed = card;
      }
    };
    document.addEventListener('touchstart', (e) => {
      cancelTimer();
      activeCard = null;
      moved = false;
      toggledByHold = false;
      if (e.touches.length !== 1) return;
      if (e.target && e.target.closest && e.target.closest('.psa-cf-mkt-btn, #psa-cf-mkt-pop')) return;
      const card = e.target && e.target.closest && e.target.closest('.psa-cf-card-nomatch');
      if (revealed && revealed !== card) clearRevealed();
      if (!card) return;
      activeCard = card;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      timer = setTimeout(() => {
        timer = null;
        if (!moved && activeCard === card) {
          toggleCard(card);
          toggledByHold = true;
        }
      }, 400);
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
      if (!activeCard || e.touches.length !== 1) { moved = true; cancelTimer(); return; }
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (dx * dx + dy * dy > 100) { moved = true; cancelTimer(); } // >10px movement = scroll
    }, { passive: true });
    document.addEventListener('touchend', () => {
      cancelTimer();
      if (activeCard && !moved && !toggledByHold) toggleCard(activeCard);
      activeCard = null;
    }, { passive: true });
    document.addEventListener('touchcancel', () => {
      cancelTimer();
      activeCard = null;
      moved = true;
    }, { passive: true });
  }

  function setupViewedTracking() {
    const onNav = (e) => {
      if (e.type === 'auxclick' && e.button !== 1) return;
      const a = e.target && e.target.closest && e.target.closest('a[href*="/itm/"]');
      if (!a || a.closest('.psa-cf-badge, #psa-cf-panel, #psa-cf-mkt-pop')) return;
      const id = itemIdOf(a);
      if (id) markViewed(id);
    };
    document.addEventListener('click', onNav, true);
    document.addEventListener('auxclick', onNav, true);
    const syncViewed = async () => {
      const latest = loadCleanViewed(await store.get('viewed', {}));
      Object.assign(viewed, latest);
      if (settings.dimViewed) renderAll();
    };
    window.addEventListener('focus', syncViewed);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncViewed();
    });
  }

  async function loadSettings() {
    const savedSettings = await store.get('settings', {});
    if (savedSettings && typeof savedSettings === 'object') {
      settings = {
        ...settings,
        ...savedSettings,
        graders: { ...DEFAULT_GRADERS, ...(savedSettings.graders && typeof savedSettings.graders === 'object' ? savedSettings.graders : {}) },
      };
      if (savedSettings.englishOnly == null && savedSettings.hideJapanese != null) {
        settings.englishOnly = !!savedSettings.hideJapanese;
      }
    }
  }

  async function saveItemCacheEntry(itemId, entry) {
    const latest = loadCleanCache(await store.get('cache', {}));
    Object.assign(cache, latest, { [itemId]: entry });
    const keys = Object.keys(cache);
    if (keys.length > CACHE_MAX) {
      keys
        .sort((a, b) => (cache[a].t || 0) - (cache[b].t || 0))
        .slice(0, keys.length - CACHE_MAX)
        .forEach((k) => delete cache[k]);
    }
    await store.set('cache', cache);
  }

  function findItemMediaHost() {
    for (const sel of ITEM_MEDIA_SEL.split(',')) {
      const node = document.querySelector(sel.trim());
      if (node) return node;
    }
    const img = document.querySelector('img[src*="ebayimg.com/images/g/"]');
    return img && img.parentElement ? img.parentElement : null;
  }

  async function runItemPage(itemId) {
    const [, rawCache] = await Promise.all([
      itemId ? markViewed(itemId) : Promise.resolve(),
      store.get('cache', {}),
      loadSettings(),
    ]);
    if (!itemId) return;
    cache = loadCleanCache(rawCache);
    window.__psaCertFinder = {
      get cache() { return cache; },
      settings: () => settings,
      itemId,
    };

    const cached = cache[itemId];
    const titleEl = document.querySelector('h1.x-item-title__mainTitle, .x-item-title, h1');
    const pageTitle = ((titleEl && titleEl.textContent) || document.title || '').trim();
    const known = matchedKnownGraders(pageTitle);
    const specGrader = graderFromItemDoc(document);

    // Stay invisible on unrelated eBay listings (non-cards, unsupported graders) unless already cached or cert is in details.
    if (specGrader && specGrader.unsupported && !known.length && !cached) return;

    let allowed;
    let hint = null;
    if (specGrader && specGrader.known) {
      allowed = { [specGrader.known]: true };
      hint = specGrader.known;
    } else if (known.length) {
      allowed = Object.fromEntries(known.map((id) => [id, true]));
      hint = known.length === 1 ? known[0] : null;
    } else {
      allowed = GRADERS.some((g) => settings.graders[g.id]) ? settings.graders : ALL_GRADERS;
    }

    let docFound = null;
    if (!cached && !known.length && !(specGrader && specGrader.known)) {
      docFound = certsFromItemDoc(document, null, ALL_GRADERS, specGrader);
      if (!docFound.c.length) return;
    }

    injectCss();
    buildPanel();

    const badge = document.createElement('psa-cf-badge');
    badge.className = 'psa-cf-badge';
    const isItemBelow = () => MOBILE || window.innerWidth <= 768;
    const mountItemBadge = () => {
      const host = findItemMediaHost();
      if (!host) return false;
      if (isItemBelow()) {
        if (badge.previousElementSibling !== host) host.insertAdjacentElement('afterend', badge);
      } else {
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        if (badge.parentElement !== host) host.appendChild(badge);
      }
      return true;
    };
    mountItemBadge();

    // Re-attach if eBay hydrates/replaces the listing photo viewer.
    new MutationObserver((muts) => {
      if (muts.every(isOwnMutation)) return;
      if (!badge.isConnected) mountItemBadge();
    }).observe(document.body, { childList: true, subtree: true });

    let itemState = 'scanning';
    let currentEntry = null;
    let currentErr = '';
    let currentProgress = '';
    const renderItemBadge = (state = itemState, entry = currentEntry, errMsg = currentErr, progress = currentProgress) => {
      itemState = state;
      currentEntry = entry;
      currentErr = errMsg;
      currentProgress = progress;
      if (!badge.isConnected) mountItemBadge();
      let cls = '';
      let title = '';
      const nodes = [];
      if (state === 'scanning') {
        nodes.push(progress ? `Reading cert (${progress})…` : 'Reading cert…');
      } else if (state === 'error') {
        cls = 'psa-cf-error psa-cf-tap';
        nodes.push('Error · tap to retry');
        title = errMsg;
      } else if (entry && entry.c.length) {
        const entryGrader = entry.g || 'PSA';
        if (entryGrader !== 'PSA') {
          const hasRange = settings.min != null || settings.max != null;
          cls = hasRange ? 'psa-cf-match' : 'psa-cf-norange';
          nodes.push(`${entryGrader}: `);
          appendCertLinks(nodes, entry.c, entryGrader);
          title = `Found via ${entry.s || 'scan'}. Tap the number to open the ${entryGrader} cert page.`;
        } else {
          const flags = entry.c.map(inRange);
          const anyMatch = flags.some((f) => f === true);
          cls = flags[0] === null ? 'psa-cf-norange' : anyMatch ? 'psa-cf-match' : 'psa-cf-nomatch';
          const prefix = flags[0] === null || anyMatch ? 'PSA: ' : 'Out of range: ';
          nodes.push(prefix);
          appendCertLinks(nodes, entry.c, 'PSA');
          title = `Found via ${entry.s || 'scan'}. Tap the number to verify on psacard.com.`;
        }
      } else {
        cls = 'psa-cf-none';
        nodes.push('No cert found');
        title = 'No readable barcode/QR in the photos and no cert number in the listing details.';
      }
      if (state === 'result') {
        nodes.push(makeMarketButton({
          itemId,
          epid: epidOfUrl(location.href),
          title: pageTitle,
          grader: entry && entry.c.length ? (entry.g || 'PSA') : (specGrader && specGrader.known) || hint || null,
        }));
      }
      const belowCls = isItemBelow() ? ' psa-cf-item-below' : '';
      badge.className = cls ? `psa-cf-badge ${cls}${belowCls}` : `psa-cf-badge${belowCls}`;
      badge.title = title;
      badge.replaceChildren(...nodes.map((n) => (typeof n === 'string' ? document.createTextNode(n) : n)));
    };
    onRenderAllExtra = () => renderItemBadge();

    const runScan = async () => {
      renderItemBadge('scanning', null, '', '');
      try {
        // 1. Instant local checks (0 network requests): title and already-loaded listing DOM.
        const fromTitle = certsFromLabelledText(pageTitle, allowed);
        if (fromTitle.c.length) {
          const entry = { g: fromTitle.g, c: fromTitle.c, s: 'listing title', i: (cached && cached.i) || null, d: true, t: Date.now() };
          await saveItemCacheEntry(itemId, entry);
          renderItemBadge('result', entry, '', '');
          return;
        }
        const fromDoc = docFound || certsFromItemDoc(document, null, allowed, specGrader);
        docFound = null;
        if (fromDoc.c.length) {
          const entry = { g: fromDoc.g, c: fromDoc.c, s: 'listing details', i: (cached && cached.i) || null, d: true, t: Date.now() };
          await saveItemCacheEntry(itemId, entry);
          renderItemBadge('result', entry, '', '');
          return;
        }
        if (!known.length && !(specGrader && specGrader.known) && isExplicitlyUngraded(document)) {
          const entry = { g: null, c: [], s: null, i: (cached && cached.i) || null, d: true, t: Date.now() };
          await saveItemCacheEntry(itemId, entry);
          renderItemBadge('result', entry, '', '');
          return;
        }

        // 2. Scan the listing's own gallery photos.
        let galleryIds = galleryImageIds(document);
        if (!galleryIds.length) {
          await sleep(500);
          galleryIds = galleryImageIds(document);
        }
        const canSkipFirst = cached && isFresh(cached) && cached.i && (!known.length || known.every((id) => settings.graders[id]));
        const toScan = (canSkipFirst ? galleryIds.filter((id) => id !== cached.i) : galleryIds).slice(0, MAX_DEEP_PHOTOS + 1);
        let found = { g: null, c: [] };
        let source = null;
        let lastErr = null;
        for (let i = 0; i < toScan.length; i++) {
          if (toScan.length > 1) renderItemBadge('scanning', null, '', `${i + 1}/${toScan.length}`);
          try {
            const res = await scanPhoto(toScan[i], hint, allowed);
            if (res.c.length) {
              found = res;
              source = i === 0 && !canSkipFirst ? 'barcode in main photo' : 'another listing photo';
              break;
            }
          } catch (e) {
            lastErr = e;
            log('item photo scan failed', itemId, toScan[i], e);
          }
        }
        if (!found.c.length && lastErr && toScan.length === 1) throw lastErr;
        const entry = { g: found.g, c: found.c, s: source, i: galleryIds[0] || (cached && cached.i) || null, d: true, t: Date.now() };
        await saveItemCacheEntry(itemId, entry);
        renderItemBadge('result', entry, '', '');
      } catch (e) {
        warn('item page scan failed', itemId, e);
        renderItemBadge('error', null, e && e.message ? e.message : 'scan failed', '');
      }
    };

    badge.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.closest('a, .psa-cf-mkt-btn')) return;
      e.preventDefault();
      if (itemState === 'error') runScan();
    });

    const cacheGraderConflict = !!(specGrader && specGrader.known && cached && cached.c.length && (cached.g || 'PSA') !== specGrader.known);
    if (cached && isFresh(cached) && !cacheGraderConflict && (cached.c.length > 0 || cached.d)) {
      renderItemBadge('result', cached);
      return;
    }
    await runScan();
  }

  async function main() {
    if (/^\/itm\//.test(location.pathname)) {
      const m = location.pathname.match(ITEM_RE);
      await runItemPage(m ? m[1] : null);
      return;
    }
    await loadSettings();
    cache = loadCleanCache(await store.get('cache', {}));
    viewed = loadCleanViewed(await store.get('viewed', {}));
    injectCss();
    buildPanel();
    if (!IS_WATCHLIST) setupTouchReveal();
    setupViewedTracking();
    findCards();

    // Non-starving throttle: continuous DOM churn during scrolling won't delay card detection forever.
    let findTimer = null;
    const scheduleFindCards = () => {
      if (findTimer) return;
      findTimer = setTimeout(() => { findTimer = null; findCards(); }, 250);
    };

    new MutationObserver((muts) => {
      if (muts.every(isOwnMutation)) return;
      scheduleFindCards();
    }).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-hidden', 'src', 'srcset', 'data-src', 'data-defer-load'],
    });

    // Passive scroll fallback catches cards whose IntersectionObserver was bypassed by hydration/layout shifts.
    let scrollTimer = null;
    const onScroll = () => {
      if (scrollTimer) return;
      scrollTimer = setTimeout(() => { scrollTimer = null; scanVisibleIdle(); }, 250);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', flushCache);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushCache(); });

    getDecoder().catch(() => {}); // warm up the decoder while the first photos download
    window.__psaCertFinder = {
      get cache() { return cache; },
      settings: () => settings,
      status,
      recsById,
      _debug: { loadPhoto, findLabel, grab, getDecoder, certFromBarcode, cardImageIds, findCards },
    };
    log('started', { cards: recsById.size, mobile: MOBILE });
  }

  main().catch((e) => warn('failed to start', e));
})();
