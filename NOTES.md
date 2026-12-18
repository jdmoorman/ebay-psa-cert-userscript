# Feature Ideas & Notes

## Separate Userscript: eBay Viewed Listing Tracker

- [x] Added directly into `ebay-psa-cert-finder.user.js` (`v0.3.0`) as the **Hide viewed** toggle (tracks clicks on `/itm/` links plus direct `/itm/*` visits, syncs across tabs, and persists up to 10,000 viewed listing IDs).

## PSA Cert Finder UI Enhancements

- [x] **More obvious card-level visual indicator:** Added a 4 px colored outline (`outline-offset: -4px`, zero layout shift) around the entire listing card (green for in-range, red for out-of-range / no cert found, blue when no range is set).
