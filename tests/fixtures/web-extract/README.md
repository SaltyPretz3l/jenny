# web-extract fixtures

Test pages for `fetch_url` main-content extraction (roadmap row 185). All pages are invented for this repository.

Each page is a pair: `<name>.html` (the page as a site would serve it) and `<name>.json`:

```json
{ "description": "...", "expect": "main", "article": true, "keep": ["..."], "drop": ["..."] }
```

- `expect`: `main` when the main content should be found, `full` when the right answer is the whole page, `any` when either is fine as long as every `keep` survives.
- `article`: true when the main text is an article-like body (counts toward the token-reduction gate).
- `keep`: 30 to 160 character plain-text runs from the main content that must survive (3 to 6 for `main` pages).
- `drop`: strings from navigation, banners, footers, related lists and similar clutter that must be gone (3 to 8 for `main` pages, empty otherwise).

Every `keep` and `drop` string appears verbatim in one text node of the HTML. `tests/sidecar/ai/tools/test_web_extract_fixtures.py` loads every pair.
