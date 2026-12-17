# eBay PSA Cert Finder (userscript)

Highlights eBay listings of PSA-graded cards whose **cert number** falls in a range you choose.

Most sellers never type the cert number into the listing, but it is printed as a barcode on the PSA label in the photo. This script downloads each listing's full-size photo, reads the barcode, and puts a badge on the listing:

| Badge | Meaning |
|---|---|
| **✓ 172444951** (green + green card border) | Cert is inside your range |
| **✗ Out of range: 105298234** (dimmed card) | Cert found, but outside your range |
| **Cert: 144635724** (blue + blue card border) | Cert found, no range set |
| **No cert in photo · tap to check listing** (dimmed card) | The main photo's barcode couldn't be read; tap to check the listing page |
| **No cert found** (dimmed card) | Not in the photos or the listing details either |

Tap the number on a badge to verify it on psacard.com.

## Install

The script lives at:
[ebay-psa-cert-finder.user.js](https://raw.githubusercontent.com/jdmoorman/ebay-psa-cert-userscript/main/ebay-psa-cert-finder.user.js)
(the GitHub repo must be **public** for this link to work).

### Desktop: Chrome + Tampermonkey (free)

1. Install [Tampermonkey](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo) from the Chrome Web Store.
2. Go to `chrome://extensions`, open **Details** for Tampermonkey, and turn on **Allow User Scripts**. (Older Chrome versions use the **Developer mode** switch in the top-right corner instead.)
3. Open the script link above. Tampermonkey shows an install page; click **Install**.

### iPhone: Safari + Userscripts (free)

1. Install **Userscripts** (by Justin Wasack) from the App Store and open it once. It asks you to pick a folder to keep scripts in; the default is fine.
2. Turn it on: **Settings → Apps → Safari → Extensions → Userscripts** → On, and set **www.ebay.com** (or All Websites) to **Allow**.
3. In Safari, open the script link above, tap the **puzzle-piece / aA** button in the address bar → **Userscripts**, and tap **Install**.
4. Browse eBay **in Safari**. The eBay app can't run userscripts.

## Use

1. Search eBay as usual (for example "pokemon psa 9").
2. Tap the dark **PSA** button in the bottom-right corner to set **Cert from / Cert to** (only "to" = below that number; only "from" = above it; both = between; leave both empty to just show certs).
3. Badges fill in as you scroll. When a listing's main photo has no readable barcode, the script automatically checks the listing page for a "Certification Number" field and tries up to 5 more photos. The button shows `PSA ✓matches · checked/total`.

Results are remembered, so revisiting a search doesn't download anything again. **Clear saved results** in the panel resets this.

## How it works and its limits

- Only listings near the screen are scanned, so data is used only for what you scroll past. Each full-size photo is about 200–500 KB; the search page's own thumbnails are too small to read.
- Barcodes are read with [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) (Code 128 for 9-digit certs, ITF for older 8-digit certs, and QR codes on newer slab backs). The ~1 MB decoder is downloaded once from jsDelivr, checked against a fingerprint (SHA-256), and saved on the device.
- In testing on 60 real "PSA 9" listings, the main photo alone gave the right cert for **55 of 60**, with no wrong numbers. Failures are photos that are blurry, taken from far away, or uploaded at low resolution.
- If eBay ever shows a verification check during listing checks, the script pauses them for that page. Open any listing normally, then reload.
- Only `www.ebay.com` search (`/sch/`) and browse (`/b/`) pages are supported for now.

## Development

`scratch/` (gitignored) holds the test harness: `node scratch/harness.mjs [--mobile] [--bot] [--reload] [--experiment]` loads a saved eBay results page in Chrome with every request served from local files, runs the userscript, and checks the badges against hand-verified cert numbers.
