# dsh-novels

**English** | [简体中文](README.zh-CN.md)

Read `.txt` and `.epub` novels inside DeepSeek Harness: import a file, get
chapters split automatically, and read it in a full panel next to the
conversation — or as five quiet lines under the last message, in a fixed
reading font.

<img width="900" alt="Novel shelf inside DeepSeek Harness" src="docs/shelf.jpg">

Status: **0.7.0** — upload (`.txt` and `.epub`), shelf, reader, progress restore, rename, delete,
reader prefs (font size, line height, page width, inline line count), upload
progress, long-book
table-of-contents grouping, empty/error/loading states, **show or open the folder
that holds your uploaded files**, an **inline mode** that prints one to five
lines of
the current chapter at the bottom of the conversation instead of taking the whole
centre column, **bookmarks with a jump-back list**, and **chapter editing** (rename,
merge into the previous chapter, split at the cursor), plus **online book sources,
automatic genre classification and Edge TTS read-aloud**. The strip and the reader
keep their own reading font, so a workspace theme cannot recolour, squeeze or
re-font a book.

Features:

- Two ways to read the same book: the **full panel** (shelf + reader) or the
  **inline strip** (one to five lines above the composer, in a fixed reading font
  at your chosen size and line height).
- The sidebar 书架 icon opens the full shelf whenever no novel is on screen, and
  only closes the inline strip when one is — it never takes the centre column by
  surprise.
- The shelf header carries the **Inline mode** switch: with it on, clicking
  **阅读** on a book drops that book straight into the strip and hands the centre
  column back to the chat; with it off the same click opens the full reader.
  Double-clicking the strip (or its ⤢ button) brings the full reader back. The
  switch is a reader preference (`prefs.inlineMode`), so it survives reloads and
  restarts.

- Import `.txt` or `.epub` by button or drag & drop; 20 MB cap, UTF-8/BOM/GB18030/GBK/Big5/UTF-16.
- EPUB is unpacked in the client (the browser's own `DecompressionStream`), so
  the Host keeps one contract: the spine order *is* the chapter order, headings
  become chapter titles, embedded HTML/CSS/scripts are dropped, DRM-protected
  books are refused with a clear message, and only `dc:title`/`dc:creator` are
  read from the package metadata. The stored body is still plain text, so a book
  imported as EPUB behaves exactly like one imported as TXT.
- Automatic chapter split with a 4000-character block fallback (TXT only — an EPUB
  never needs guessing).
- Shelf cards show chapter/character counts, encoding, reading progress bar and
  "读到第 N 章"; rename in place; delete with confirmation.
- Storage row above the shelf shows the absolute data folder and opens it; each
  card has a **Location** button that reveals (and selects) that book's `.txt` in
  the OS file manager. The browser cannot do this itself, so the Host spawns
  `explorer.exe /select,…` (Windows), `open -R` (macOS) or `xdg-open` (Linux). The
  client only posts the book id — never a path.
- Uploaded bodies keep the book's name: `books/<title>.txt` (+ `.chapters.json`).
  Renaming a book renames both files, a second book with the same title becomes
  `<title> (2).txt`, and characters Windows forbids (`\ / : * ? " < > |`) are
  replaced before the name touches the disk. Older `<id>.txt` layouts migrate on
  the next start.
- Reader: table of contents, previous/next chapter, font size, line height, page
  width, bookmarks, chapter editing, keyboard (← → PageUp PageDown Space j k Esc Ctrl±),
  chapter counter and a bottom progress line.
- Inline strip: one to five lines of prose (default five), no title, no buttons, no chapter counter;
  ↑/↓ scroll one line, ←/→ change chapter, PageUp/PageDown/Space/j/k page by one
  window, Esc hides it.
  Those four arrows work from anywhere in the window while the strip is open, and
  `Ctrl+Shift+B` shows or hides it; arrows keep their normal meaning while the
  caret sits in a text field.
  One key press moves exactly one window (a two-line window advances two lines, a
  one-line window one line) and the position always lands on a line boundary: the
  strip sums the rendered paragraph heights and steps by line index, so a
  paragraph boundary is crossed exactly and no line is shown twice.
  The window itself is a fixed box of exactly N line heights (never measured from
  the prose), and paragraphs carry no vertical margin — only a first-line indent —
  so every line of every paragraph sits on one uniform grid: a short paragraph can
  never leave a blank line inside the window, and scrolling or changing chapters
  cannot resize the strip. It scrolls (the whole chapter stays in the DOM) instead
  of cutting the text, and it reads with a fixed font stack
  (`prefs.fontSize` / `prefs.lineHeight`), so no workspace theme can change the book.
- Bookmarks: the ⚑ button in the reader toolbar drops a mark at the current
  place (chapter, character offset, percentage, the first ~40 characters as a
  label) and opens the list; a row jumps the reader back there. The panel shows
  the chapter for every mark, and the same hint opens an empty list instead of a
  blank panel. Marks live in `library.json`, are capped at 100, and a second mark
  within 60 characters of an existing one in the same chapter is deduplicated.
- Chapter editing: **目录 → 编辑章节** turns every contents row into an inline
  rename field and exposes two tools per row — merge into the previous chapter
  and split at the current reading position. Editing only rewrites the chapter
  map (`chapters.json`), never the text: a merge walks the surviving chapter
  start back to the earlier heading, a split cuts at the character offset the
  reader is scrolled to (refused at the very start of a chapter). Reading
  position and every bookmark are re-anchored through their character offset, so
  a merge or split never moves the reader to a different paragraph.
- Reading position (chapter + scroll offset) and reader prefs persist on the Host,
  so they survive a reload and a restart. `/api` ports change every launch, so the
  client keeps no state of its own.
- Long books (>300 chapters) get a grouped table of contents (100-chapter blocks,
  only the active block expanded).
- **Online book sources**: the 书源 button in the shelf header opens the source
  panel. Paste or import Legado `bookSource` JSON (`bookSourceName` /
  `bookSourceUrl` required; the declarative subset `searchUrl`, `ruleSearch`,
  `ruleBookInfo`, `ruleToc`, `ruleContent` is read; fields using `@js` are not
  executed) without a count limit; imported sources are enabled by default and
  the source list is paged at 20 per page. The 书源发现 (Discover) tab holds the
  cross-source search: a query streams results from up to 24 enabled sources at
  once, showing each source as soon as it answers. Titles that exactly equal
  the keyword are listed first under 精确匹配, with the remaining fuzzy matches
  below under 模糊匹配 (still grouped by source). Results are cached per keyword
  under `<data dir>/cache/search/` (not exposed in the UI) for 7 days, so
  repeating a search shows the cached rows immediately and refreshes in the
  background; clicking 导入 during a search pauses the remaining sources and
  resumes them after the import. 导入 fetches the chapters through the Host and
  turns them into a normal shelf book (failed chapters are skipped and counted).
  Sources live in `sources.json`.
- **Auto classification**: every book has a `category` (玄幻 / 仙侠 / 都市 / 言情 /
  科幻 / 悬疑 / 历史 / 武侠 / 游戏 / 其他). A deterministic offline keyword score
  over title and author classifies new and imported books; the category select on
  each shelf card corrects it by hand, and `POST /books/{id}/classify` rescores
  from title, author, intro, kind and tags.
- **Read-aloud (Edge TTS)**: no personal token or API key is required, and
  listening does not use your DeepSeek token quota. Read-aloud needs an internet
  connection: the plugin sends passages to Microsoft's Edge speech service to
  generate audio. If playback is interrupted, select **Reconnect** in the
  floating player to resume from the start of the current sentence. If the
  first attempt fails, wait a few seconds and try again a few times.
  The reader toolbar offers 17 Chinese voices and an automatic mode. Auto picks a voice by genre
  (玄幻→云希, 武侠→云健, 悬疑→云泽, 言情→晓晓, …), then by punctuation density when
  the genre is unknown, and finally falls back to 晓晓; a manual choice is kept
  in `prefs.ttsVoice`. `POST /tts` needs a network and reports the voice it
  actually used in the `x-dsh-voice` header.

## Screenshots

**Reader** — table of contents, font size / line height / page width controls,
chapter counter, keyboard navigation.

<img width="900" alt="Reader panel" src="docs/reader.jpg">

**Grouped table of contents** — books over 300 chapters are split into blocks of
100, with only the current block expanded.

<img width="900" alt="Grouped table of contents" src="docs/toc.jpg">

## Two ways to read

| | Full panel | Inline strip |
| --- | --- | --- |
| Where | centre column, `main` slot | above the composer, `conversation.input.dock` |
| Size | whole panel | one to five lines (default five), scrollable |
| Enter | 书架 icon, or ⤢ in the strip | **Inline mode** switch on in the shelf, then 阅读 on a book |
| Leave | ← 返回书架 | 书架 icon, Esc, or ⤢ back to the panel |

The strip has no chrome: no title, no toolbar, no chapter number. Its typography is
its own: a fixed horizontal font stack (system UI fonts, then Microsoft YaHei /
PingFang SC), the size and line height from `prefs`, and the theme's body colour. It
deliberately does **not** sample the chat's computed style — 0.3.0 did that, and a
workspace whose markdown pane had a narrow measure and a link-blue colour squeezed
the strip into a one-character column of blue vertical text.

Hovering the strip reveals five small buttons on its top-right corner: **1–5** set
how many lines are shown. They are shown only while the pointer is over the strip;
focusing it for the keyboard does not pin them over the text. The choice is stored
as `inlineLines` in the reader prefs (`PATCH /prefs`, clamped to 1–5 by the Host),
so it survives a reload and is shared with the reader tab.

The window is a **fixed box**: `inlineStripHeight()` returns exactly
`lines × line box`. Paragraphs have no vertical margin and only a 2em first-line
indent, so a paragraph occupies whole line boxes and the next one starts right
where the previous ended — a one-line paragraph inside a two-line window shows one
line of itself plus one line of the next paragraph, never a blank gap. The height
never depends on what is inside the window, which is why scrolling and chapter
changes no longer resize the strip or shake the page.

`windowLines()` divides that height by the same line box and allows a 5 % slack:
sub-pixel layout used to report one line for an exact two-line box, which made
every key press advance a single line and showed the bottom line twice.

Mouse-wheel scrolling is never realigned: it used to be pulled onto a line top
after the wheel stopped, which read as the page jumping a line.

Both modes share the same Host state: chapter, scroll offset and reader prefs are
written through `PATCH /books/{id}/progress` and `PATCH /prefs`, and the strip
updates its cached book before hiding, so reopening it lands where you left off.
When the strip is opened it picks the book you were last reading (started books
first, then the most recently updated).

## Panel styling

The stylesheet is installed **once into `document.head`** when the plugin
activates (`ensureStyles()`, tag `style[data-plugin-css="dsh-novels/panel.css"]`).

It used to be a `<style>` element rendered inside the shelf's own tree. Every
rule lives in the same string, so the shelf looked right — but opening a book
unmounted the shelf, the style element went with it, and the reader lost the
whole sheet: no `height:100%`, no flex column, no `overflow:auto`. The symptom
was a reader that could not scroll and a chapter footer pushed out of the panel.
Keeping the sheet in `head` makes it independent of whichever view is mounted.
`render.test.mjs` asserts both halves of that contract (sheet in `head`, no
`<style>` inside the panel tree).

The inline strip does not rely on the sheet for its size: `INLINE_BOX_STYLE`
carries the measured `max-height` (one to five line boxes) and `overflow-y: auto`
on the element itself, and the
paragraph spacing is applied as inline styles, so a stale or missing stylesheet
can never let a whole chapter flood the composer area. A runtime probe logs
(`console.error`) if the strip ever measures taller than 200 px.

## Install

```powershell
# clone once, then install from the DSH profile that should carry the plugin
git clone https://github.com/darlingsakurua/dsh-novels.git
plugin_manager install_bundle target="<path-to-your-clone>"
```

The bundle is linked (not copied), so edits under `client/` and `lib/` apply
after the plugin is reloaded (`plugin_manager set_plugin target="include:dsh-novels" enabled=false` then `true`).

## Layout

```
dsh-novels/
  package.json         dsh.bundle.patch + dsh.client (platform: web)
  cordis.patch.yml     inserts the bundle into the profile
  icon.svg             sidebar glyph (currentColor)
  locale/{zh,en}.json  panel title for the sidebar tooltip
  lib/index.mjs        Host half: HTTP routes under /dsh-novels/api/v1
  lib/store.mjs        Host half: library index, atomic writes, path checks
  client/index.mjs     Web half: shelf + reader, plus the text pipeline
```

Data lives in `<profileDir>/plugin-data/dsh-novels/`:

```
library.json            {version, prefs, books[]}
books/<id>.txt          normalized UTF-8 body
books/<id>.chapters.json  [{i, title, start}]
```

## API

Every route registers with `auth: 'required'`: the web server resolves
`webserver/authorize` (origin and credentials, with Connection supplying the
decision) before the handler runs; the plugin no longer checks the Connection
service itself.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/ping` | diagnostics (`dataDir`, `bookCount`, version) |
| GET | `/library` | books + reader prefs |
| POST | `/books` | `{name, text, encoding, chapters}` → book |
| GET | `/books/{id}` | book + chapter offsets |
| GET | `/books/{id}/text` | full body as `text/plain` |
| PATCH | `/books/{id}` | rename (`{title, author}`) |
| PATCH | `/books/{id}/progress` | `{chapterIndex, offsetChars, percent}` |
| DELETE | `/books/{id}` | remove book and its files |
| POST | `/reveal` | open the `books/` folder in the OS file manager |
| POST | `/books/{id}/reveal` | reveal + select that book's `.txt` |
| POST | `/books/{id}/bookmarks` | `{chapterIndex, offsetChars, percent, excerpt}` → bookmark |
| DELETE | `/books/{id}/bookmarks/{bookmarkId}` | drop one bookmark |
| PUT | `/books/{id}/chapters` | replace the chapter map (`{chapters: [{title, start}]}`) |
| PATCH | `/prefs` | `{fontSize, lineHeight, measure, fontFamily, inlineLines, inlineMode, ttsVoice}` |
| GET | `/sources` | book source list |
| POST | `/sources/import` | `{payload: [...bookSource]}` → import all sources without a count limit (enabled by default) |
| PATCH | `/sources/{id}` | `{enabled}` → enable / disable |
| DELETE | `/sources/{id}` | remove a source |
| GET | `/sources/search?q=&page=` | search enabled sources in pages of 12 (`page` from 1) → `{page, pages, total, pageSize, groups, errors}` |
| GET | `/sources/search/stream?q=&refresh=` | NDJSON streaming search over enabled sources (up to 24 at once); events are `meta` / `group` / `error` / `done`; cached groups are sent first unless `refresh=0` (which only searches sources without a cache entry) |
| POST | `/sources/import-book` | `{sourceId, bookUrl}` → fetch chapters and create a book |
| POST | `/books/{id}/classify` | `{title?, author?, intro?, kind?, tags?}` → reclassify |
| GET | `/tts/voices` | voice list (with `genres`) |
| POST | `/tts` | `{text, voice?, category?, rate?, pitch?}` → `audio/mpeg` (`text` ≤ 5000, `voice: 'auto'` picks one) |

Envelopes are `{ok: true, ...}` or `{ok: false, error, message}`; request bodies
are capped at 24 MB for uploads and 64 KB for everything else. The client rejects
files over 20 MB before reading them; the Host cap leaves room for the JSON
envelope (body + chapter offsets).

## Text pipeline

`client/index.mjs` decodes bytes in this order: BOM (UTF-8/UTF-16) → strict
UTF-8 → GB18030 → GBK → Big5. Line endings are normalized to `\n` before
chapter offsets are computed, because every offset is a character index into
that normalized text.

Chapter headings are matched with `^第…[章节回卷篇部集]` and
`^Chapter/Part/Book N`. A heading with less than 200 characters before the next
one is treated as a false positive and dropped (the previous chapter absorbs
it); the final chapter is always kept. Files with no heading at all are split
into 4000-character blocks.

Manual chapter edits (`PUT /books/{id}/chapters`) only rewrite `chapters.json`.
The Host normalizes the incoming list (sorted, deduplicated, first start forced
to 0, out-of-range entries dropped), recomputes `chapterCount`, and re-anchors
the reading position and every bookmark by their character offset, so a merge or
split never changes which paragraph the reader is on.

Tables of contents above 300 chapters are rendered in blocks of 100 (`1–100`,
`101–200`, …) with only the block holding the current chapter expanded. Grouping
by the first character of the title was tried first and abandoned: nearly every
Chinese chapter heading starts with 第, so it produced a single bucket.

## Tests

No test runner needed — plain Node scripts, each printing `ok`/`FAIL` lines:

```powershell
node _test/store.test.mjs        # Host store: index, atomic writes, clamping
node _test/client-parse.test.mjs # decode/normalize/split (bundled client code)
node _test/host-api.test.mjs     # routes, envelopes, 401/403 gate, limits
node _test/perf.test.mjs         # 5 MB GB18030 sample end to end
node _test/render.test.mjs       # shelf → upload → read → delete → inline strip → epub, headless React
node _test/epub.test.mjs         # epub unzip, spine order, html→text, DRM/empty refusals
node _test/sources.test.mjs      # source parsing, search, chapter fetch, classification (mocked network)
node _test/tts.test.mjs          # Edge TTS voice table, auto pick, sentence split, request URL
```

`render.test.mjs` loads the real client bundle with a miniature React (hooks +
static tree) and points `fetch` at a server wired to the plugin's own Host
routes, so the browser flow is exercised without a browser. `_test/tmp/`
holds its throwaway profiles. Its last section covers the hybrid behaviour: the
icon opens the full shelf, the reader's inline button moves the same book into the
strip, the icon then only closes the strip.

`_test/make-sample.mjs` regenerates the GB18030 samples in `samples/`
(the 5 MB one is handy for checking upload time by hand).

## Manual acceptance

These cannot be automated from here (the sandbox cannot start a browser):

1. Import `samples/sample-gb18030-small.txt` and `samples/sample-gb18030-5mb.txt`.
2. Read past chapter 10 of the 5 MB book, scroll mid-chapter, go back to the shelf
   — the card should read "读到第 N 章" with a filled bar.
3. Reopen it: same chapter, same scroll offset, same font size/line height/width.
4. Import any `.epub` (e.g. from Project Gutenberg): the card shows the book's
   `dc:title`, the chapter list follows the spine, and a chapter's heading is
   printed once, never inside the prose.
5. Rename a book on the shelf; the reader header follows the new title.
6. Turn on **Inline mode** in the shelf header, then click 阅读 on a book: no panel
   opens, the chosen number of lines (five by default) appears under the last
   message in the reading font, ← → change chapters, ↓ scrolls, Esc hides.
   Hover the strip and click **1–5** to change the height; reload the window and
   both the height and the switch stay. Turn the switch off and the same click
   opens the full reader again. The 书架 icon only closes the strip while one is
   open; with the strip closed it opens the full shelf.
7. Bookmark a spot mid-chapter (⚑ → 加书签), scroll somewhere else, then jump back
   from the list: the reader lands on the same paragraph. Edit chapters (目录 →
   编辑章节), rename one, merge one into its predecessor, split at the cursor and
   check that the position and your bookmarks still point at the same text.
8. Toggle the app theme (light/dark): all panel surfaces and text follow the
   `--dsw-alias-*` tokens.
9. Disable the plugin (`set_plugin target="include:dsh-novels" enabled=false`):
   the 书架 icon disappears and `/dsh-novels/api/v1/ping` returns 404; re-enable
   and refresh to get it back with the same books.


## Rules this plugin follows

- Never require `@deepseek-ai/dsh-client-*`; only `react` and the builtins.
- Never poke `document.body` or use an iframe; the panel is a React tree in a slot.
  (The stylesheet is a `<style>` in `head`, installed imperatively — like the
  shell's own style service does — not DOM inside the panel.)
- Styles use `--dsw-alias-*` tokens only — no literal colors.
- Reader navigation keys live on the reader container. While the strip is open,
  the four plain arrows and `Ctrl+Shift+B` are captured on the document so they
  work anywhere in the window; they skip text fields, never call `focus()` and
  never select text. Nothing is ever bound on `window`.
- The API prefix is `/dsh-novels/api/v1`; `/api` belongs to the connection channel.

## Change log

Every release is summarised here; the README is part of the change, not an
afterthought.

**0.7.0**

- **Reconnect interrupted read-aloud from the selected sentence.** The floating player keeps the current sentence on interruption and offers Reconnect. Previous/Next stay within the chapter and only select a sentence while paused or disconnected. The reader and floating player share the same playback state.
- **Read-aloud remembers the sentence where you stopped.** The spoken sentence's character offset is saved as reading progress: pressing 朗读 again continues from that sentence, and leaving the reader or reopening the book resumes from the last spoken position. Manual scrolling still records the scroll position.
- **Recover from Edge read-aloud close code 1007.** A rejected non-default voice is retried with Xiaoxiao; a successful fallback is remembered for ten minutes. Invalid speech parameters are normalized before sending.
- **Online imports show chapter progress and report failures.** Discover streams
  progress during downloads and keeps the outcome when search resumes. Chapters
  download four at a time with no chapter cap, a timeout covering each page body,
  and a three-minute timeout only when no new chapter text is downloaded.
  Re-import the same source result to append chapters after the old 500-chapter
  cap. The original book is left unchanged if the existing chapter list no
  longer matches the source or an appended chapter fails to download.
- **Streaming source search, exact matches first, and a local search cache.** The
  书源发现 search now uses `GET /sources/search/stream` (NDJSON): up to 24 enabled
  sources are searched concurrently and each group is shown as soon as it
  answers instead of waiting page by page. Titles that exactly equal the keyword
  (ignoring surrounding whitespace, case and full/half width differences) are
  listed first under 精确匹配, with the rest below under 模糊匹配, both grouped by
  source. Clicking 导入 during a search aborts the unfinished sources and resumes
  them from the cache after the import. Every search caches its results per
  keyword under `<data dir>/cache/search/` (not shown in the UI); entries expire
  after 7 days, and expired or broken files are pruned at startup and on each
  search. Repeating a search shows cached rows first and refreshes in the
  background.
- **Paged source manager; cross-source search moves to Discover.** The 书源 tab
  lists sources 20 per page with Previous / Next and a page indicator (hidden
  when there is only one page). The search box, grouped results, import button,
  search progress and empty message moved from 书源 to 书源发现; searching still
  walks all enabled sources 12 per page on the API and merges the results.
  Starting a search clears the previous category result, and browsing a category
  clears the previous search result.
- **Book-source search works again and reports empty results.** The shared API
  helper kept only `pathname`, dropping the `?q=` query, so a search reached the
  Host without a keyword and was rejected; the error message was rendered at the
  top of the panel, away from the search box. Query strings are now preserved,
  so matches come back as before. When every successful source returns zero hits,
  the panel now shows “没有搜到“关键词”的结果，可以换个关键词再试” (and the
  English equivalent) instead of a list of empty `source · 0` groups; sources
  that only failed keep the separate failure notice.
- **Unlimited source import, enabled by default, and paged search.** Imports are
  no longer capped at 200 (JSON parsing no longer silently truncates at 500
  entries, and saving no longer truncates at 200), and imported sources start
  enabled. The search API handles 12 enabled sources per page (`page`, returning
  `page`/`pages`/`total`/`pageSize`); the panel walks page by page, merges all
  results and shows how many sources have been searched so far.

**0.6.0**

- **Read-aloud handles transient Edge connection failures and stalled turns.** The host
  queues synthesis and reuses the connection between pieces. Each synthesis makes up to
  four attempts (20 s per attempt, 60 s total, only 8 s on a reused connection); a
  timed-out or stalled socket is dropped and the next attempt opens a fresh one, with the
  backoff starting at 1.2 s. The player requests the first piece first and prefetches only
  the next one during playback.
- **The inline strip lines up with the transcript column.** The strip is a child
  of the composer stack, which spans the whole centre column, so its old
  `width:100%` started at the far left edge. Its wrapper now copies the
  transcript geometry: max width `--dsh-chat-content-width`, centred, with the
  same `--dsh-composer-side-clearance + 16px` side padding. The hover controls
  moved into an inner `.dnv-inlineCore`, so they stay anchored to the prose.
- **Read-aloud works in inline (stealth) mode.** The reader's Edge TTS state and
  playback moved into one `useReadAloud` hook shared by the reader and the
  strip. The strip's always-visible ♪ button (■ while reading; errors show in
  its tooltip) sits beside the hover-only line-count group; the voice follows
  the book's category and `prefs.ttsVoice` as in the reader. Changing chapter in
  the same view stops playback. Inline playback reads the whole chapter, not
  just the lines painted in the window.
- **Read-aloud keeps playing across views and has a draggable card.** The TTS
  engine now lives in the plugin module rather than in a view component, so
  unmounting the reader or the inline strip does not stop playback. The chapter
  is split into single sentences (an overlong sentence is cut into ≤160-character
  pieces at commas or clauses) and the next pieces are prefetched while the
  current one plays, so speech starts as soon as the first piece is synthesized.
  A small floating card (`shell.overlay`, id `dsh-novels-tts-float`) shows only
  the sentence being spoken — no book title, chapter name, counter or status
  text — and can be dragged anywhere inside the viewport, remembering its
  position in `localStorage`. Its buttons are back-to-shelf, pause/resume, exit
  and minimize: back-to-shelf opens the full shelf (leaving an open reader to the
  shelf list first) without interrupting speech, exit stops reading and hides
  the card, and minimize turns it into a draggable pill showing only the buttons
  (expand, back-to-shelf, pause/resume, exit) until expanded again or speech
  ends. It only appears while a reading session is active and updates with the
  engine state. The card and its buttons declare `app-region: no-drag`, so the
  host title bar's drag region no longer swallows clicks; its position is kept
  below the caption strip (Windows: title-bar height + 20 px, macOS: 68 px,
  fullscreen: 20 px), so dragging and buttons always work.
- **More Legado book-source rules are supported.** Selector steps accept
  attribute filters (`[property="og:novel:author"]@content`) and index
  exclusions (`!0:-1`); `textNodes` and single-part tails (`href`, `text`, …)
  work on parsed nodes, `@content` reads a node's `content` attribute (falling
  back to inner HTML), and `##regex##replacement` post-processing now applies
  to the extracted value instead of the raw page source. Sources such as
  夜天连看, 快眼看书 and 平凡文学 validate with clean author/kind fields.
- **Book-source discovery: browse categories in place, import only what you open.**
  The shelf panel now has three tabs (书架 / 书源发现 / 书源) and a category
  filter strip (全部 + existing categories). The discover tab lists the categories
  that enabled sources can browse: 夜天连看, 快眼看书, 玄幻阁, 溜达小说, 悠久小说
  and 平凡文学 ship built-in category entries, and imported sources that declare
  `exploreUrl` / `ruleExplore` are included too. Clicking a category fetches
  that category from every source concurrently and lists the books in place
  (grouped by source, with title, author and category) without touching the
  shelf. Only opening one of those books downloads its table of contents and
  text (up to 500 chapters) and adds it to the shelf under the category it was
  found in. The shelf also supports batch deleting: select multiple books (or
  select all in the current filter) after 批量删除, confirm, and each selected
  book with its chapter records is removed. New routes:
  `GET /sources/explore/categories`, `POST /sources/explore`,
  `POST /sources/import-book`.

**0.5.0**

- **Online book sources (Legado declarative subset).** A new 书源 button in the
  shelf header opens the source panel: paste or import Legado `bookSource` JSON
  (`bookSourceName` and `bookSourceUrl` required; `searchUrl`, `ruleSearch`,
  `ruleBookInfo`, `ruleToc`, `ruleContent` are read, fields containing `@js` are
  not executed), up to 200, with enable / disable / delete. Searching a title
  or author queries at most 12 enabled sources concurrently and groups the hits
  by source; 导入 lets the Host fetch chapters and body and creates a readable
  book directly (failed chapters are skipped and counted). Sources live in
  `sources.json`.
- **Auto classification.** Every book carries a `category` (玄幻 / 仙侠 / 都市 /
  言情 / 科幻 / 悬疑 / 历史 / 武侠 / 游戏 / 其他). New and imported books are
  classified by title and author keywords; the category select on a shelf card
  corrects it by hand, and `POST /books/{id}/classify` rescores from title,
  author, intro, kind, tags.
- **Read-aloud (Edge TTS).** The reader toolbar has a voice select (17 Chinese
  voices + auto) and a ♪ 听书 button: the chapter is split at sentence
  boundaries into ≤900-character pieces, the Host synthesises each piece to
  MP3 through Edge online speech (`wss://api.msedgeservices.com`), and the
  browser plays them in order; a second click (■) stops, and changing chapter
  stops too. Auto picks a voice by genre (玄幻→云希, 武侠→云健, 悬疑→云泽,
  言情→晓晓, …), then by punctuation density, then falls back to 晓晓; a manual
  choice is kept in `prefs.ttsVoice`. `POST /tts` accepts
  `{text, voice, category, rate, pitch}` (`text` ≤5000), and `x-dsh-voice`
  reports the voice actually used.
- New tests: `sources.test.mjs` (source parsing, search, chapter fetch,
  classification, mocked network) and `tts.test.mjs` (voices, picking,
  sentence split, request URL); host-api / client-parse / render gained matching
  assertions. Real Edge speech was smoke-tested by hand with a short sentence
  (about 2 s, 19 KB MP3).

**0.4.2**

- **License switched from MIT to MITNC-1.0 (MIT + NO CLAUDE License).**
  `LICENSE` now carries the MITNC-1.0 text with the project's own copyright
  line; `package.json` declares `SEE LICENSE IN LICENSE` and both READMEs link
  to the new license. Versions published before this one stay under MIT.
- Also ships the 0.4.0 and 0.4.1 changes listed below (conversation view; auth
  aligned with the new DSH surface).

**0.4.1**

- **Auth aligned with the new DSH surface.** The web server now declares `auth`
  on routes (default `required`) and resolves origin and credentials through
  `webserver/authorize` before invoking the handler. Connection no longer
  exposes `requestRejection`, so the old manual check made every call return
  503 ("connection service not ready"). Routes now declare `auth: 'required'`
  explicitly and rely on host admission.
- Nothing else changed: no new endpoints, no data migration, no settings.

**0.4.0**

- **The novel can be one of the conversation's own views.** Next to the shipped
  对话 / 轨迹 / 上下文 views there is now a 小说 view: pick it and the shelf and
  reader fill the whole conversation body, with the composer staying exactly
  where it is at the bottom — reading looks like one very long conversation. It
  registers through the host's own view slot, so no shell class name or DOM
  structure is touched and a host layout change cannot break it.
- The full panel and the bottom inline strip are unchanged; all three entries
  read the same book and stay out of each other's way.
- Nothing else moved: no new endpoints, no data migration, no new settings.

**0.3.2**

- **The inline strip now lines up with itself.** Its line box was set as a ratio
  (`1.9 × 18 = 34.2px`) while the window height and the keyboard stepping worked
  in whole pixels, so every paragraph came out slightly taller than the lines
  summed from it. The error piled up down the chapter until a one-line window cut
  through the middle of two lines. The strip now pins its line height in whole
  pixels — the same number its window and its stepping use.
- **Switching workspaces no longer flashes a larger font.** A workspace switch
  remounts the panel before the host has answered with your preferences, so the
  strip used to paint one frame at the default size and then jump to yours. The
  last confirmed preferences are now remembered by the module, so a remount paints
  at your size on its first frame; on the very first load the text waits for the
  host's answer instead of painting at the wrong size.
- Nothing else changed: no new endpoints, no data migration, no settings.

**0.3.1**

- **Reading no longer borrows the chat's typography.** 0.3.0 sampled the rendered
  chat markdown (font family, size, colour, column width, left indent) and copied it
  onto the strip. In a workspace whose markdown pane had a narrow measure and a
  link-blue colour, that squeezed the strip into a one-character column of blue
  vertical text; and every workspace switch silently re-fonted the book. The strip
  and the full reader now use their own fixed stack (`system-ui`,
  `Microsoft YaHei`, `PingFang SC`, …), their own size from
  `prefs.fontSize`/`prefs.lineHeight`, the theme's body colour, and an explicit
  horizontal writing mode.
- The strip's line box is derived from the same preferences
  (`round(fontSize × lineHeight)`), so one arrow key is one line in every workspace,
  and a workspace's font no longer changes how many characters fit on a line.
- Tests: the render harness no longer needs a markdown sample to compute metrics,
  and the checks assert a horizontal, workspace-independent font.

**0.3.0**

- **Bookmarks.** The reader toolbar's ⚑ button records the current chapter,
  character offset, percentage and a short excerpt, then opens the list; clicking
  a row jumps back. Marks live in `library.json` (max 100), are deduplicated
  within 60 characters in the same chapter, and each row prints its chapter.
- **Chapter editing.** 目录 → 编辑章节 renames a chapter inline, merges it into
  the previous one, or splits it at the current reading position. Only
  `chapters.json` changes — the body is untouched — and the Host re-anchors the
  reading position plus every bookmark by character offset, so editing never
  moves the reader to another paragraph. Splitting at the very start of a chapter
  is refused (it would create an empty chapter).
- New routes: `POST /books/{id}/bookmarks`,
  `DELETE /books/{id}/bookmarks/{bookmarkId}`,
  `PUT /books/{id}/chapters`; `chapterCount` and `updatedAt` follow edits.
- **The stealth switch moved into the shelf.** An **Inline mode** toggle in the
  shelf header decides where 阅读 opens a book: on → straight into the strip with
  the centre column handed back, off → the full reader. It is stored as
  `prefs.inlineMode`, so it survives a reload; the reader toolbar no longer
  carries the old button.
- **Reading keys that never take focus.** While the strip is open, the four
  arrow keys drive it from anywhere in the window: ↑/↓ scroll one line, ←/→ change
  chapter — the same gestures as when the strip itself has focus. `Ctrl+Shift+B`
  shows or hides the strip (a picker when nothing is remembered, the last book
  otherwise). Keys are captured on the document, so they also work with the
  composer focused, and the handler only calls `preventDefault` — no `focus()`, no
  selection change. Arrows inside a text field keep moving the caret, IME
  composition and modified chords are ignored, and with the strip closed the
  arrows belong to the shell again.
- Tests cover the store (dedupe, clamp, re-anchoring through merge and split),
  the routes (status codes, re-anchoring, invalid bodies) and the reader (add,
  jump, delete, rename, merge, split).

**0.2.0**

- **EPUB import.** The shelf now takes `.epub` next to `.txt` (button, drag &
  drop, same 20 MB cap). The client unzips the file with the platform's own
  `DecompressionStream('deflate-raw')`, reads `META-INF/container.xml` to find the
  package document, and turns every spine item into one chapter — no regex
  guessing. Chapter titles come from the document's first `h1`–`h6`, else from
  `toc.ncx`/nav heading text, else `第 N 章`; the heading is removed from the prose
  so it is painted exactly once. `dc:title` and `dc:creator` fill the book name and
  author. HTML, CSS and scripts are stripped; only extracted text is stored, so
  progress, rename, delete, the reader and the inline strip needed no change.
- DRM-protected EPUBs (an `EncryptedData` entry that covers content rather than
  fonts only) are refused with "这本书有 DRM 保护" instead of importing garbage.
- Pages the publisher marks as packaging — `epub:type` of `titlepage`,
  `imprint`, `copyright-page`, `colophon`, `frontispiece`, `alsoby` — are skipped,
  so a book opens on chapter one instead of its copyright page. A short real
  chapter is never dropped: the decision comes from the markup, not the length.

**0.1.8**

- Inline strip line count (1–5) is set from five small buttons on the strip's
  top-right corner. They appear only while the pointer is over the strip: focusing
  it for the keyboard used to pin them over the prose, where they hid the text.
- The strip is a **fixed box** of exactly `lines × line box`. Paragraphs dropped
  their vertical margin (they keep a 2em first-line indent), so every paragraph
  occupies whole line boxes and the next one starts right below: a one-line
  paragraph inside a two-line window shows one line of itself plus one line of the
  next paragraph instead of a blank gap, and scrolling or switching chapters no
  longer resizes the strip or shakes the page.
- One key press moves exactly one window: a two-line window advances two lines
  (it used to advance one, so the previous bottom line was shown again), a
  five-line window advances five. The fixed three-line step is gone.
- `windowLines()` allows a 5 % slack when dividing the height by the line box, so
  an exact two-line window is no longer rounded down to one line.

**0.1.7**

- Inline window height follows the chosen line count instead of a fixed 8.4em.
- Stepping goes by line index, so paragraph boundaries are crossed exactly; the
  mouse wheel is never realigned after it stops.

**0.1.6**

- Full panel and inline strip side by side: the sidebar icon opens the shelf when
  nothing is displayed and only closes the strip when something is; the reader has
  an **Inline mode** button.

**0.1.5**

- Inline strip inside `conversation.input.dock`: five quiet lines, typography
  copied from the newest assistant message, progress written back with the reader.

**0.1.4**

- Stored files are named after the book (`books/<title>.txt`), renaming renames
  both files, duplicates become `<title> (2).txt`, and old `<id>.txt` layouts
  migrate on start.

**0.1.3**

- Storage row and **Location** button: show the data folder, open it, and reveal a
  book's `.txt` in the OS file manager (Host-side, id only from the client).

**0.1.2**

- `/ping` and the startup log report the installed version from `package.json`
  instead of a hard-coded string.

**0.1.1**

- System font for the prose, no bold body text, and chapters whose title line was
  printed twice no longer show it twice.

**0.1.0**

- First release: import, chapter split, shelf, reader, progress restore, rename,
  delete, reader prefs (font size, line height, page width).

## License

[MITNC-1.0 (MIT + NO CLAUDE License)](LICENSE) © 2026 darlingsakurua

Switched from MIT to MITNC-1.0 on 2026-12-22. Versions published before that
stay under the MIT license they shipped with.
