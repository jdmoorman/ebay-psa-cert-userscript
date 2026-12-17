# Feature Ideas & Notes

## Separate Userscript: eBay Viewed Listing Tracker

- **Goal:** Make it immediately obvious on eBay search/browse results when a listing has already been viewed, even across different searches or sessions, so you don't waste time opening the same listing twice.
- **Core behavior:**
  - Record listing IDs (`/itm/<id>`) when clicked from search results or opened on `/itm/*` pages (persist via `GM.getValue`/`GM.setValue` with LRU cap, similar to the cert cache).
  - Visually mark previously viewed listing cards on `/sch/*` and `/b/*` (e.g. dimmed card, "Viewed" badge/tag, or subtle border/overlay).
  - Optional: button/shortcut to unmark a listing or clear viewed history.

## PSA Cert Finder UI Enhancements

- [x] **More obvious card-level visual indicator:** Added a 4 px colored outline (`outline-offset: -4px`, zero layout shift) around the entire listing card (green for in-range, red for out-of-range / no cert found, blue when no range is set).
