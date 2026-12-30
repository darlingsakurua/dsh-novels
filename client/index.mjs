/**
 * dsh-novels — Client half (web platform), Phase 1.
 *
 * Two views behind one sidebar entry: a shelf that lists imported books and
 * takes `.txt` uploads, and a reader that shows one chapter at a time with a
 * table of contents, previous/next chapter, and font size / line height.
 *
 * The bundle is loaded through `window.__ModuleLoader__`, which only hands out
 * a few pre-registered modules (React and friends) — relative ESM imports are
 * not available at runtime. The text decoding and chapter splitting therefore
 * live in this file as pure functions, and are exported through `testHooks` so
 * Node can exercise them without a browser.
 *
 * The page is served from the shell origin (`dsh-app://app/` in the desktop
 * app), so API paths are resolved against `document.baseURI`, not a host.
 */
window.__ModuleLoader__.load({
  id: 'dsh-novels',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-novels'
    const SLOT_ID = 'novels'
    /** Relative to `document.baseURI`, so the request stays same-origin. */
    const API_BASE = 'dsh-novels/api/v1'
    /** Product limit for one book (the Host allows a little more on the wire). */
    const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
    /** Files are read in slices so the UI can show progress instead of freezing. */
    const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024
    /** Above this many chapters the table of contents collapses into groups. */
    const TOC_GROUP_THRESHOLD = 300
    const TOC_GROUP_SIZE = 100
    /** Sources listed per page in the source manager. */
    const SOURCE_PAGE_SIZE = 20
    /** Readable measure (the text column) bounds, in CSS pixels. */
    const MIN_MEASURE = 480
    const MAX_MEASURE = 1200
    const MEASURE_STEP = 40
    /** Chapter headings shorter than this many characters merge into the one before. */
    const MIN_CHAPTER_CHARS = 200
    /** Books with no recognizable heading are split into blocks of this size. */
    const FALLBACK_BLOCK_CHARS = 4000
    /** Floor for the measured reader height, so a broken host layout stays usable. */
    const MIN_READER_HEIGHT = 240
    /** Two identical headings this close together are one chapter printed twice. */
    const DUPLICATE_HEADING_WINDOW = 300
    /** Accepted book containers. EPUB is unpacked in the client, see `parseEpub`. */
    const TEXT_EXT = /\.txt$/i
    const EPUB_EXT = /\.epub$/i
    /** A chapter heading longer than this is a paragraph, not a title. */
    const EPUB_HEADING_CHARS = 120
    /** `epub:type` values that describe packaging, not the story. */
    const FRONT_MATTER_TYPES =
      /(^|[\s])(titlepage|halftitlepage|frontispiece|imprint|copyright|copyright-page|colophon|alsoby)([\s]|$)/
    /**
     * The strip is a real scroll window: the whole chapter sits in the DOM and
     * keys move the scroll position by whole lines. Slicing the text at
     * character offsets used to cut sentences in half and skip ~200 characters
     * per step, so the reader lost their place.
     *
     * One press moves exactly one window (see `pageLines`): with a two-line
     * window that is two lines, so the bottom line of the previous view is never
     * shown again; moving by a fixed three lines left the window's last lines
     * repeated every time. The old constant also advanced three lines in a
     * one-line window, which is what read as "skipping" lines.
     */
    /** Assumed line box, used when the host cannot measure the real line height. */
    const INLINE_LINE_FALLBACK = 22
    /**
     * Ceiling on how much chapter text enters the strip's DOM. A normal chapter
     * is a few thousand characters; this only guards against pathological files.
     */
    const INLINE_DOM_CHARS = 40000
    /** The strip can be squeezed to one line or opened up to five. */
    const INLINE_MIN_LINES = 1
    const INLINE_MAX_LINES = 5
    /**
     * One line box, as a CSS length, from the reader's own type: font size times
     * line height ratio. Never from the page around it.
     */
    function inlineLineBox(type) {
      const size = Number(type?.fontSize)
      const ratio = Number(type?.lineHeight)
      const px =
        Number.isFinite(size) && size > 0 && Number.isFinite(ratio) && ratio > 0
          ? Math.round(size * ratio)
          : INLINE_LINE_FALLBACK
      return `${px}px`
    }
    /**
     * Height for `count` lines: a fixed box, never re-measured from the content.
     * Keeping it constant is what stops the strip (and the composer dock) from
     * resizing while the prose scrolls or the chapter changes.
     */
    function inlineStripHeight(count, type) {
      const lines = Math.max(INLINE_MIN_LINES, Math.min(INLINE_MAX_LINES, Math.round(Number(count) || INLINE_MAX_LINES)))
      const px = Number.parseFloat(inlineLineBox(type))
      return `${Math.round(px * lines)}px`
    }
    /**
     * Top offsets, relative to the scroller, where a line of prose starts.
     *
     * Paragraphs have no vertical margin, so the lines follow each other without
     * gaps: every paragraph occupies whole line boxes and the next one begins
     * where the previous ended. Heights are therefore summed rather than read
     * from `offsetTop`, which keeps a scroll position on a line boundary and
     * stops a short paragraph from leaving a blank line inside the window.
     */
    function lineTops(boxes, line) {
      const tops = []
      const step = Number(line)
      if (!(step > 0)) return tops
      let base = 0
      for (const box of boxes ?? []) {
        const height = Number(box?.offsetHeight ?? 0)
        if (!(height > 0)) continue
        const count = Math.max(1, Math.round(height / step))
        for (let index = 0; index < count; index += 1) tops.push(Math.round(base + index * step))
        base += count * step
      }
      return tops
    }
    /** The last line top at or above `target`; 0 when nothing was measured. */
    function snapTop(tops, target) {
      const list = tops ?? []
      const wanted = Number(target) || 0
      if (list.length === 0) return Math.max(0, Math.round(wanted))
      let best = list[0]
      for (const top of list) {
        if (top <= wanted + 1) best = top
        else break
      }
      return best
    }
    /**
     * Scroll position `count` whole lines away from `target`, by line index so a
     * paragraph margin is crossed without skipping the paragraph's first line.
     * `null` when no geometry was measured (the caller steps by pixels).
     */
    function stepTarget(tops, target, count) {
      const list = tops ?? []
      if (list.length === 0) return null
      const start = snapTop(list, target)
      const index = list.indexOf(start)
      const next = Math.max(0, Math.min(list.length - 1, index + Math.trunc(Number(count) || 0)))
      return list[next]
    }
    /**
     * Whole lines that fit in a window of `height` px, at least one.
     *
     * The window is exactly `lines × line box` tall, but sub-pixel layout can
     * report a hair less (51.98 instead of 52). A plain floor — let alone
     * `floor((height - 1) / line)` — then reported one line for a two-line
     * window, so every key press advanced a single line and the window's bottom
     * line was shown twice. The 5 % slack absorbs that rounding without ever
     * inventing a line that the box cannot hold.
     */
    function windowLines(height, line) {
      const step = Number(line) > 0 ? Number(line) : 1
      const box = Number(height)
      if (!Number.isFinite(box)) return 1
      return Math.max(1, Math.floor((box + step * 0.05) / step))
    }
    /**
     * How many lines one key press may move: never more than the window shows,
     * otherwise the lines in between are never read. Sign is preserved.
     */
    function stepLines(requested, visible) {
      const count = Math.trunc(Number(requested) || 0)
      const limit = Math.max(1, Math.trunc(Number(visible) || 1))
      const size = Math.max(1, Math.min(Math.abs(count) || 1, limit))
      return count < 0 ? -size : size
    }
    /**
     * The strip's size lives on the element itself, not only in the injected
     * stylesheet. A stale or blocked sheet must never let one chapter's text
     * stretch the composer area over the conversation.
     *
     * Width and font are fixed here as well: the strip keeps the reader's own
     * type (see `novelType`) instead of borrowing the surrounding transcript's,
     * so a themed workspace cannot recolour it or squeeze it into a one-letter
     * column.
     */
    const INLINE_BOX_STYLE = {
      position: 'relative',
      width: '100%',
      overflowY: 'auto',
      overflowX: 'hidden',
      scrollbarWidth: 'none',
      overscrollBehavior: 'contain',
    }
    /**
     * Sit exactly on the chat column's left edge. The strip is a child of the
     * composer stack, which spans the whole centre column; the transcript
     * instead pads by (composer clearance + 16px) and centres a column capped
     * at `--dsh-chat-content-width`. Copy that geometry so the first glyph of
     * a novel line starts where the message text above it starts.
     */
    const INLINE_WRAP_STYLE = {
      position: 'relative',
      width: '100%',
      maxWidth: 'calc(var(--dsh-chat-content-width, 880px) + 2 * var(--dsh-composer-side-clearance, 16px) + 32px)',
      margin: '0 auto',
      paddingInline: 'calc(var(--dsh-composer-side-clearance, 16px) + 16px)',
      boxSizing: 'border-box',
    }
    /** Inner box that owns the hover controls, so they never scroll with the prose. */
    const INLINE_CORE_STYLE = { position: 'relative', width: '100%' }
    const INLINE_TEXT_STYLE = {
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
    }
    /**
     * Paragraph rhythm: no vertical margin at all, just a two-character indent
     * on the first line.
     *
     * A gap between paragraphs used to push the next paragraph down by a fixed
     * number of pixels that was not a multiple of the line height: the window
     * could show one line plus a blank gap, and the last line of a paragraph was
     * easy to read twice. With zero margins every line of every paragraph sits
     * on the same grid, so a window of N lines shows exactly N lines of prose.
     */
    function inlineParagraphStyle() {
      return { margin: 0, textIndent: '2em' }
    }
    const INLINE_PICK_STYLE = {
      maxWidth: '720px',
      maxHeight: '190px',
      margin: '0 auto',
      padding: '4px 16px 6px',
      overflowY: 'auto',
      display: 'flex',
      flexDirection: 'column',
      gap: '1px',
    }
    /** Dock entry id of the inline strip (the composer row above the input). */
    const INLINE_SLOT_ID = 'reader'
    /**
     * Main-panel key of the full shelf view. The sidebar button keeps `SLOT_ID`
     * so the shipped icon stays where it is; that panel only toggles the strip.
     */
    const FULL_PANEL_KEY = 'novels-full'
    /**
     * Conversation-view id of the shelf and reader. A view renders inside the
     * conversation body, next to the shipped 对话/轨迹/上下文 views, so the
     * composer stays where it is and the text fills the area above it without
     * any layout patching of the shell's own DOM.
     */
    const CONVERSATION_VIEW_ID = 'novels-view'
    /** Genres the Host emits from `classifyBook`; the shelf lets the reader override. */
    const BOOK_CATEGORIES = [
      '玄幻', '仙侠', '武侠', '都市', '历史', '军事', '科幻', '悬疑', '游戏', '奇幻', '言情', '同人', '体育', '其他',
    ]

    /**
     * Height to pin on the reader root: from its own top edge to the bottom of
     * the nearest clipping ancestor, never past the viewport, never below the
     * floor. Pure so the layout rule can be tested without a browser.
     */
    function fittedReaderHeight(ownTop, boxBottom, viewportHeight, min = MIN_READER_HEIGHT) {
      const limit = Number.isFinite(boxBottom) ? Math.min(boxBottom, viewportHeight) : viewportHeight
      return Math.max(min, Math.round(limit - ownTop))
    }

    /**
     * Rule-based voice choice, the client-side twin of Host `pickVoice`.
     * Precedence: explicit voice chosen by the reader → the genre table from
     * `classifyBook` → sentence punctuation (hot prose vs. tense prose) →
     * 晓晓 as the safe default.
     */
    function pickVoiceFor({ category = '', explicit = '', voices = [], text = '' } = {}) {
      const list = Array.isArray(voices) ? voices : []
      const explicitHit = list.find((voice) => voice.id === explicit)
      if (explicitHit) {
        return { voice: explicitHit.id, name: explicitHit.name, style: explicitHit.style, reason: 'manual' }
      }
      const genre = String(category || '').trim()
      let best = list.find((voice) => Array.isArray(voice.genres) && voice.genres.includes(genre)) ?? null
      if (!best && text) {
        const exclaim = (text.match(/[！!]/g) ?? []).length
        const question = (text.match(/[？?]/g) ?? []).length
        if (exclaim > Math.max(3, text.length / 300)) best = list.find((voice) => voice.id === 'zh-CN-YunjianNeural') ?? null
        else if (question > Math.max(3, text.length / 400)) best = list.find((voice) => voice.id === 'zh-CN-YunzeNeural') ?? null
      }
      if (!best) best = list.find((voice) => voice.id === 'zh-CN-XiaoxiaoNeural') ?? list[0] ?? null
      if (!best) return null
      return { voice: best.id, name: best.name, style: best.style, reason: genre ? `genre:${genre}` : 'default' }
    }

    /**
     * Split a chapter into Edge-TTS requests, one sentence per request. The
     * floating card shows the piece being spoken, so a piece has to be a
     * single sentence; an overlong sentence is cut at commas/clauses to keep
     * requests under `limit` characters.
     */
    function splitSpeech(text, limit = 160) {
      const body = String(text ?? '').replace(/\s+/g, ' ').trim()
      if (!body) return []
      const max = Math.max(20, Number(limit) || 160)
      const marks = '。！？!?…'
      const closers = '”’」』）)》】"'
      const sentences = []
      let sentence = ''
      for (let at = 0; at < body.length; at += 1) {
        const ch = body[at]
        sentence += ch
        const dot =
          ch === '.' && (at + 1 === body.length || /[\s”’」』）)》】"']/.test(body[at + 1]))
        if (!marks.includes(ch) && !dot) continue
        while (at + 1 < body.length && (marks.includes(body[at + 1]) || closers.includes(body[at + 1]))) {
          at += 1
          sentence += body[at]
        }
        sentences.push(sentence)
        sentence = ''
      }
      if (sentence) sentences.push(sentence)
      const pieces = []
      for (const raw of sentences) {
        let rest = raw.trim()
        while (rest.length > max) {
          const window = rest.slice(0, max)
          let cut = -1
          for (const mark of ['，', ',', '、', '；', ';', '：', ':', ' ', '—']) {
            const spot = window.lastIndexOf(mark)
            if (spot > cut) cut = spot
          }
          if (cut < max * 0.35) cut = max - 1
          pieces.push(rest.slice(0, cut + 1).trim())
          rest = rest.slice(cut + 1).trim()
        }
        if (rest) pieces.push(rest)
      }
      return pieces.filter(Boolean)
    }

    /**
     * Same pieces as `splitSpeech`, each tagged with where it starts in the
     * original text. Read-aloud progress is stored as a character offset, so
     * the engine has to know where the spoken sentence lives in the chapter.
     */
    function speechPieces(text, limit = 160) {
      const raw = String(text ?? '')
      const pieces = splitSpeech(raw, limit)
      if (!pieces.length) return []
      let body = ''
      const origin = []
      let space = -1
      for (let at = 0; at < raw.length; at += 1) {
        const ch = raw[at]
        if (/\s/.test(ch)) {
          if (body.length && space < 0) space = at
          continue
        }
        if (space >= 0) {
          body += ' '
          origin.push(space)
          space = -1
        }
        body += ch
        origin.push(at)
      }
      let cursor = 0
      return pieces.map((piece) => {
        const found = body.indexOf(piece, cursor)
        if (found < 0) return { text: piece, offset: origin[cursor] ?? raw.length }
        cursor = found + piece.length
        return { text: piece, offset: origin[found] ?? 0 }
      })
    }

    /** Bounds for the draggable read-aloud card: inside the viewport and below the caption strip. */
    function clampFloatPosition(x, y, width, height, viewportWidth, viewportHeight, margin = 8, topInset = 0) {
      const maxX = Math.max(margin, Math.round(viewportWidth - width - margin))
      const maxY = Math.max(margin, Math.round(viewportHeight - height - margin))
      const minY = Math.min(Math.max(margin, Math.round(topInset)), maxY)
      return {
        x: Math.min(Math.max(margin, Math.round(x)), maxX),
        y: Math.min(Math.max(minY, Math.round(y)), maxY),
      }
    }

    /**
     * Top of the area that belongs to the window caption (the Windows title
     * bar is a dragging region and swallows pointer input). Read the same
     * custom property DSH itself uses, so the card never sits in that strip.
     */
    function floatTopInset() {
      if (typeof document === 'undefined') return 0
      const root = document.documentElement
      if (!root || typeof root.hasAttribute !== 'function') return 0
      try {
        if (root.hasAttribute('data-fullscreen')) return 20
        if (root.hasAttribute('data-windows-titlebar')) {
          const caption = Number.parseFloat(root.style?.getPropertyValue?.('--dsh-windows-titlebar-height') || '')
          return (Number.isFinite(caption) ? caption : 40) + 20
        }
        if (typeof root.getAttribute === 'function' && root.getAttribute('data-platform') === 'darwin') return 68
        return 0
      } catch {
        return 0
      }
    }

    const zh = {
      nav: '书架',
      panelTitle: '书架',
      upload: '导入书籍',
      uploading: '正在导入…',
      empty: '书架还是空的',
      emptyHint:
        '把 .txt 或 .epub 文件拖到这里，或点上面的「导入书籍」。TXT 支持 UTF-8 / GB18030 / UTF-16，单个文件最大 20 MB。',
      dropHere: '松开即可导入',
      books: '本',
      chapters: '章',
      chars: '字',
      open: '阅读',
      rename: '改名',
      renameSave: '保存',
      renameCancel: '取消',
      renamePlaceholder: '书名',
      remove: '删除',
      back: '返回书架',
      toc: '目录',
      closeToc: '收起目录',
      tocGroup: '共 {count} 章',
      bookmarks: '书签',
      bookmarkAdd: '在当前位置加书签',
      bookmarkNone: '还没有书签',
      bookmarkHere: '当前位置',
      bookmarkHint: '点一行跳回去，× 删除',
      markChapter: '第 {n} 章',
      chaptersEdit: '编辑章节',
      chaptersDone: '完成编辑',
      chapterRename: '改名',
      chapterSave: '保存',
      chapterMerge: '并入上一章',
      chapterSplit: '从这里拆成新章',
      chapterSplitTitle: '新章节 {n}',
      chapterEditHint: '改名、并章、拆章只改分章表，不改正文',
      chaptersFailed: '章节保存失败',
      prev: '上一章',
      next: '下一章',
      fontSize: '字号',
      lineHeight: '行距',
      measure: '宽度',
      loading: '正在读取…',
      loadFailed: '加载失败',
      importFailed: '导入失败',
      decodeFailed: '无法识别文件编码',
      emptyFile: '文件是空的',
      tooLarge: '文件超过 20 MB，暂不支持',
      notText: '只支持 .txt 或 .epub 文件',
      epubDrm: '这本书有 DRM 版权保护，无法导入',
      epubInvalid: '无法解析这个 EPUB 文件',
      epubEmpty: '这个 EPUB 里没有可读的正文',
      epubUnsupported: '当前环境不支持解压 EPUB',
      epubParsing: '正在解析 EPUB…',
      uploadingPercent: '正在导入… {percent}%',
      encodingLabel: '编码',
      sourceLabel: '来源',
      firstChapter: '已经是第一章',
      lastChapter: '已经是最后一章',
      readerHint: '←/PageUp 上一章 · →/PageDown 下一章 · j/k 滚屏 · Esc 返回 · Ctrl± 字号',
      retry: '重试',
      deleteConfirm: '确定删除《{title}》？正文与章节记录都会移除。',
      unread: '未读',
      progressAt: '读到第 {chapter} 章',
      reveal: '位置',
      revealDir: '打开文件夹',
      revealHint: '在文件管理器中显示这本书的 txt',
      storageAt: '存储位置',
      storageHint: '已上传的 txt 与章节索引都存在这里',
      revealFailed: '无法打开文件管理器',
      inlineOpen: '展开完整阅读',
      inlineMode: '隐身模式',
      inlineModeHint: '打开这本书时直接进入对话区底部的隐身模式',
      inlineLines: '显示行数',
      inlineLinesHint: '显示 {n} 行',
      inlineEmpty: '书架还是空的',
      sources: '书源',
      sourcesTitle: '书源与在线搜索',
      sourcesBack: '返回书架',
      sourcesImport: '导入书源',
      sourcesImportFile: '从文件导入',
      sourcesPlaceholder: '把 Legado 书源 JSON 粘贴到这里（支持单个、数组或 { sources: [...] }）',
      sourcesHint: '支持 Legado 声明式规则（CSS / XPath / JSONPath 子集）。@js 规则不会执行。',
      sourcesNone: '还没有书源',
      sourcesCount: '{n} 个书源',
      sourcesImportOk: '书源已导入：新增 {added} 个，更新 {updated} 个',
      sourcesImportFail: '书源导入失败',
      sourcesDelete: '删除',
      sourcesEnable: '启用',
      sourcesSearchPlaceholder: '输入书名或作者，在所有书源中搜索',
      sourcesSearch: '搜索',
      sourcesSearching: '正在搜索…',
      sourcesSearchProgress: '已搜索 {done}/{total} 个书源…',
      sourcesExact: '精确匹配',
      sourcesFuzzy: '模糊匹配',
      sourcesNoResult: '没有搜到“{q}”的结果，可以换个关键词再试',
      sourcesImportBook: '导入本书',
      sourcesImportPreparing: '正在读取《{title}》的目录…',
      sourcesImporting: '正在导入 {done}/{total} 章…',
      sourcesImported: '已导入《{title}》· {category}',
      sourcesAppended: '已为《{title}》补齐 {n} 章',
      sourcesImportPartial: '（{n} 章未能下载）',
      sourcesImportInterrupted: '导入未返回结果，请先检查书架，再重试或换一个书源。',
      sourcesErrors: '有 {n} 个书源搜索失败',
      sourcesAlready: '该书已在导入中或导入完成',
      pagerPrev: '上一页',
      pagerNext: '下一页',
      pagerInfo: '第 {page} / {pages} 页',
      tabShelf: '书架',
      tabExplore: '书源发现',
      tabSources: '书源',
      exploreHint: '选一个分类，从已启用的书源里找书。书籍只在这里展示，点开一本时才会加入书架。',
      exploreLoading: '正在读取分类…',
      exploreEmpty: '还没有支持分类浏览的已启用书源',
      exploreBusy: '正在浏览「{category}」…',
      exploreFound: '「{category}」· 共 {total} 本',
      exploreOpening: '正在加入书架并获取正文…',
      exploreOpenFailed: '打开失败',
      exploreAdded: '已将 {added} 本书加入书架 · {category}',
      exploreNothing: '「{category}」没有找到书',
      exploreErrors: '有 {n} 个书源浏览失败',
      exploreFailed: '浏览失败',
      exploreGo: '去书架看看',
      filterAll: '全部',
      batchDelete: '批量删除',
      batchDone: '完成',
      batchDeleteGo: '删除所选',
      batchSelectAll: '全选',
      batchSelectNone: '取消全选',
      batchSelected: '已选 {n} 本',
      batchDeleting: '正在删除…',
      batchDeleteConfirm: '确定删除选中的 {n} 本书？正文与章节记录都会移除。',
      batchDeleted: '已删除 {n} 本书',
      batchDeleteFailed: '有 {n} 本删除失败',
      batchSelectBook: '选择这本书',
      remoteTag: '在线',
      category: '分类',
      tts: '朗读',
      ttsStop: '停止',
      ttsLoading: '正在准备朗读…',
      ttsVoice: '声音',
      ttsVoiceAuto: '自动选音色',
      ttsFailed: '朗读失败',
      ttsReading: '正在听：{name}（{style}）',
      ttsHint: '听书：按题材与正文语气自动选音色（Edge TTS，需联网）',
      ttsPause: '暂停',
      ttsResume: '继续',
      ttsPaused: '已暂停',
      ttsInterrupted: '朗读已中断，请重连',
      ttsReconnect: '重连',
      ttsPrevious: '上一句',
      ttsNext: '下一句',
      ttsSpeaking: '正在朗读',
      ttsFloat: '朗读浮窗',
      ttsDragHint: '按住顶栏拖动',
      ttsShelf: '回到书架',
      ttsExit: '退出',
      ttsMin: '最小化',
      ttsExpand: '展开',
    }

    const en = {
      nav: 'Novel shelf',
      panelTitle: 'Novel shelf',
      upload: 'Import book',
      uploading: 'Importing…',
      empty: 'The shelf is empty',
      emptyHint:
        'Drop a .txt or .epub here, or use “Import book”. TXT accepts UTF-8 / GB18030 / UTF-16, up to 20 MB.',
      dropHere: 'Release to import',
      books: 'books',
      chapters: 'chapters',
      chars: 'chars',
      open: 'Read',
      rename: 'Rename',
      renameSave: 'Save',
      renameCancel: 'Cancel',
      renamePlaceholder: 'Title',
      remove: 'Delete',
      back: 'Back to shelf',
      toc: 'Contents',
      closeToc: 'Hide contents',
      tocGroup: '{count} chapters',
      bookmarks: 'Bookmarks',
      bookmarkAdd: 'Bookmark this spot',
      bookmarkNone: 'No bookmarks yet',
      bookmarkHere: 'Current spot',
      bookmarkHint: 'Click a row to jump back, × to remove',
      markChapter: 'Chapter {n}',
      chaptersEdit: 'Edit chapters',
      chaptersDone: 'Done editing',
      chapterRename: 'Rename',
      chapterSave: 'Save',
      chapterMerge: 'Merge into previous',
      chapterSplit: 'Split here as a new chapter',
      chapterSplitTitle: 'New chapter {n}',
      chapterEditHint: 'Titles, merges and splits change only the chapter table, never the text',
      chaptersFailed: 'Could not save the chapter table',
      prev: 'Previous',
      next: 'Next',
      fontSize: 'Size',
      lineHeight: 'Leading',
      measure: 'Width',
      loading: 'Loading…',
      loadFailed: 'Load failed',
      importFailed: 'Import failed',
      decodeFailed: 'Unrecognized file encoding',
      emptyFile: 'The file is empty',
      tooLarge: 'Files above 20 MB are not supported yet',
      notText: 'Only .txt and .epub files are supported',
      epubDrm: 'This book is DRM-protected and cannot be imported',
      epubInvalid: 'This EPUB could not be parsed',
      epubEmpty: 'This EPUB has no readable text',
      epubUnsupported: 'This environment cannot unpack EPUB files',
      epubParsing: 'Parsing EPUB…',
      uploadingPercent: 'Importing… {percent}%',
      encodingLabel: 'Encoding',
      sourceLabel: 'Source',
      firstChapter: 'Already at the first chapter',
      lastChapter: 'Already at the last chapter',
      readerHint: '←/PageUp previous · →/PageDown next · j/k scroll · Esc shelf · Ctrl± size',
      retry: 'Retry',
      deleteConfirm: 'Delete “{title}”? Its text and chapter map will be removed.',
      unread: 'Unread',
      progressAt: 'Chapter {chapter}',
      reveal: 'Location',
      revealDir: 'Open folder',
      revealHint: 'Show this book’s txt in the file manager',
      storageAt: 'Stored in',
      storageHint: 'Uploaded txt files and chapter maps live here',
      revealFailed: 'Could not open the file manager',
      inlineOpen: 'Open the full reader',
      inlineMode: 'Inline mode',
      inlineModeHint: 'Open this book straight into the inline strip',
      inlineLines: 'Visible lines',
      inlineLinesHint: 'Show {n} line(s)',
      inlineEmpty: 'The shelf is empty',
      sources: 'Sources',
      sourcesTitle: 'Book sources & online search',
      sourcesBack: 'Back to shelf',
      sourcesImport: 'Import sources',
      sourcesImportFile: 'From file',
      sourcesPlaceholder: 'Paste Legado source JSON here (single, array or { sources: [...] })',
      sourcesHint: 'Supports declarative Legado rules (CSS / XPath / JSONPath subset). @js rules are not executed.',
      sourcesNone: 'No sources yet',
      sourcesCount: '{n} sources',
      sourcesImportOk: 'Sources imported: {added} new, {updated} updated',
      sourcesImportFail: 'Source import failed',
      sourcesDelete: 'Delete',
      sourcesEnable: 'Enabled',
      sourcesSearchPlaceholder: 'Type a title or author to search all sources',
      sourcesSearch: 'Search',
      sourcesSearching: 'Searching…',
      sourcesSearchProgress: 'Searched {done}/{total} sources…',
      sourcesExact: 'Exact matches',
      sourcesFuzzy: 'Similar results',
      sourcesNoResult: 'No results for “{q}” — try another keyword',
      sourcesImportBook: 'Import book',
      sourcesImportPreparing: 'Loading the chapter list for “{title}”…',
      sourcesImporting: 'Importing {done}/{total} chapters…',
      sourcesImported: 'Imported “{title}” · {category}',
      sourcesAppended: 'Added {n} missing chapters to “{title}”',
      sourcesImportPartial: ' ({n} chapters could not be downloaded)',
      sourcesImportInterrupted: 'Import did not return a result. Check your shelf before retrying or switching sources.',
      sourcesErrors: '{n} sources failed to search',
      sourcesAlready: 'This book is already importing or imported',
      pagerPrev: 'Previous',
      pagerNext: 'Next',
      pagerInfo: 'Page {page} / {pages}',
      tabShelf: 'Shelf',
      tabExplore: 'Discover',
      tabSources: 'Sources',
      exploreHint: 'Pick a category to browse enabled sources. Books are listed here only; opening one adds it to your shelf.',
      exploreLoading: 'Loading categories…',
      exploreEmpty: 'No enabled source supports category browsing yet',
      exploreBusy: 'Browsing “{category}”…',
      exploreFound: '{category} · {total} book(s) found',
      exploreOpening: 'Adding to shelf and downloading the text…',
      exploreOpenFailed: 'Could not open the book',
      exploreAdded: '{added} book(s) added to the shelf · {category}',
      exploreNothing: 'No books found · {category}',
      exploreErrors: '{n} sources failed to browse',
      exploreFailed: 'Browse failed',
      exploreGo: 'Open shelf',
      filterAll: 'All',
      batchDelete: 'Batch delete',
      batchDone: 'Done',
      batchDeleteGo: 'Delete selected',
      batchSelectAll: 'Select all',
      batchSelectNone: 'Clear selection',
      batchSelected: '{n} selected',
      batchDeleting: 'Deleting…',
      batchDeleteConfirm: 'Delete {n} selected books? Their text and chapter maps will be removed.',
      batchDeleted: 'Deleted {n} book(s)',
      batchDeleteFailed: '{n} book(s) could not be deleted',
      batchSelectBook: 'Select this book',
      remoteTag: 'Online',
      category: 'Genre',
      tts: 'Read aloud',
      ttsStop: 'Stop',
      ttsLoading: 'Preparing speech…',
      ttsVoice: 'Voice',
      ttsVoiceAuto: 'Auto voice',
      ttsFailed: 'Speech failed',
      ttsReading: 'Listening: {name} ({style})',
      ttsHint: 'Read aloud: picks a voice by genre and prose mood (Edge TTS, online)',
      ttsPause: 'Pause',
      ttsResume: 'Resume',
      ttsPaused: 'Paused',
      ttsInterrupted: 'Playback interrupted. Reconnect to continue.',
      ttsReconnect: 'Reconnect',
      ttsPrevious: 'Previous sentence',
      ttsNext: 'Next sentence',
      ttsSpeaking: 'Reading aloud',
      ttsFloat: 'Read-aloud window',
      ttsDragHint: 'Drag the top bar to move',
      ttsShelf: 'Back to shelf',
      ttsExit: 'Exit',
      ttsMin: 'Minimize',
      ttsExpand: 'Expand',
    }

    /* ------------------------------------------------------- text pipeline -- */

    /**
     * Decode raw bytes into a string. Order matters: a BOM wins, then strict
     * UTF-8, then the Chinese legacy encodings that novel `.txt` files use.
     * Returns the encoding label that was used, for display and bookkeeping.
     */
    function decodeBytes(input) {
      const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
      if (!bytes.length) return { text: '', encoding: 'UTF-8' }

      const startsWith = (...marks) => marks.every((value, i) => bytes[i] === value)

      if (startsWith(0xef, 0xbb, 0xbf)) {
        return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'UTF-8 (BOM)' }
      }
      if (startsWith(0xff, 0xfe)) {
        return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'UTF-16LE' }
      }
      if (startsWith(0xfe, 0xff)) {
        try {
          return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'UTF-16BE' }
        } catch {
          /* no utf-16be decoder: fall through to the byte-oriented decoders */
        }
      }

      try {
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'UTF-8' }
      } catch {
        /* not valid UTF-8, try the Chinese code pages below */
      }

      for (const label of ['gb18030', 'gbk', 'big5']) {
        try {
          const text = new TextDecoder(label, { fatal: true }).decode(bytes)
          return { text, encoding: label.toUpperCase() }
        } catch {
          /* keep trying */
        }
      }

      return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'UTF-8 (lossy)' }
    }

    /** One line ending, no BOM, no NUL padding — offsets depend on this. */
    function normalizeText(text) {
      return String(text ?? '')
        .replace(/\uFEFF/g, '')
        .replace(/\r\n?/g, '\n')
        .replace(/\u0000/g, '')
    }

    const HEADING_PATTERNS = [
      // 第一章 / 第 12 回 / 第三卷 … up to 40 trailing characters of title.
      /^[ \t\u3000]*(第[0-9零一二三四五六七八九十百千万两〇]{1,8}[章节回卷篇部集][^\n]{0,40})$/gm,
      // Chapter 12 / Part IV / Book 3 …
      /^[ \t]*(chapter|part|book)\s+(?:[0-9]{1,4}|[ivxlcdm]{1,8})\b[^\n]{0,60}$/gim,
    ]

    /**
     * Split normalized text into chapters as `{title, start}` pairs. `start`
     * is a character offset into the text, so a chapter always reads as
     * `text.slice(start, nextStart)`. Returns at least one entry at offset 0.
     */
    function splitChapters(text) {
      const body = typeof text === 'string' ? text : ''
      if (!body.length) return [{ title: '全文', start: 0 }]

      const found = []
      for (const pattern of HEADING_PATTERNS) {
        pattern.lastIndex = 0
        let match
        while ((match = pattern.exec(body)) !== null) {
          const title = match[0].trim().replace(/\s+/g, ' ')
          if (title) found.push({ title, start: match.index })
          // A zero-width match would spin forever; the patterns cannot match
          // empty strings, but advance defensively anyway.
          if (match.index === pattern.lastIndex) pattern.lastIndex += 1
        }
      }
      found.sort((a, b) => a.start - b.start)

      const unique = []
      for (const chapter of found) {
        if (unique.length && chapter.start <= unique[unique.length - 1].start) continue
        unique.push(chapter)
      }

      // Many TXT files print the heading twice in a row ("第1章 X" on one line,
      // then the same line again). The second copy is not a chapter; keeping it
      // would either drop the real chapter as "too short" or leave the heading
      // text inside the body.
      const deduped = []
      for (const chapter of unique) {
        const previous = deduped[deduped.length - 1]
        if (
          previous &&
          previous.title === chapter.title &&
          chapter.start - previous.start <= DUPLICATE_HEADING_WINDOW
        ) {
          continue
        }
        deduped.push(chapter)
      }

      if (!deduped.length) return splitByLength(body)
      if (deduped[0].start > 0) deduped.unshift({ title: '开篇', start: 0 })

      // A heading followed by almost nothing is usually a false positive (a
      // table of contents, a stray subtitle). Dropping it lets the previous
      // chapter absorb those characters. The final chapter is always kept so a
      // short ending ("尾声") never loses its title.
      const kept = [deduped[0]]
      for (let i = 1; i < deduped.length; i += 1) {
        const current = deduped[i]
        const next = deduped[i + 1]
        if (next && next.start - current.start < MIN_CHAPTER_CHARS) continue
        kept.push(current)
      }
      return kept
    }

    /**
     * Body bounds for each chapter. The heading line is metadata — the reader
     * paints it as the page title — so the body starts after it. Files often
     * repeat that line (occasionally twice, or without the 第N章 prefix), and a
     * stored table may point at the second copy; both cases are normalised here
     * so a chapter never renders its own title twice nor the next one's at the
     * bottom.
     */
    function layoutChapters(text, chapters) {
      const body = typeof text === 'string' ? text : ''
      const list = Array.isArray(chapters) ? chapters : []
      const out = []

      const clamp = (value) => Math.min(Math.max(0, Number(value) || 0), body.length)
      const skipBlank = (at) => {
        let cursor = at
        while (cursor < body.length && (body[cursor] === ' ' || body[cursor] === '\t' || body[cursor] === '\u3000')) {
          cursor += 1
        }
        if (body[cursor] === '\n') return cursor + 1
        return at
      }

      for (const chapter of list) {
        const title = String(chapter?.title ?? '')
        let start = clamp(chapter?.start)

        // A duplicate heading right before `start` means the stored offset is
        // the second copy: pull the boundary back so the previous chapter stops
        // in front of the title instead of swallowing it.
        const copy = body.lastIndexOf(title, start - 1)
        if (copy > 0 && body[copy - 1] === '\n') {
          const gap = body.slice(copy + title.length, start)
          if (gap.length > 0 && gap.length <= DUPLICATE_HEADING_WINDOW && /^[ \t\u3000\n]*$/.test(gap) && gap.includes('\n')) {
            start = copy
          }
        }

        let from = skipBlank(start)
        const rest = titleRemainder(title)
        for (let guard = 0; guard < 8; guard += 1) {
          const nextBlank = skipBlank(from)
          if (nextBlank !== from) {
            from = nextBlank
            continue
          }
          const newline = body.indexOf('\n', from)
          const lineEnd = newline === -1 ? body.length : newline
          const line = body.slice(from, lineEnd).trim()
          if (line !== '' && (line === title || (rest !== '' && line === rest))) {
            from = lineEnd < body.length ? lineEnd + 1 : lineEnd
            continue
          }
          break
        }

        out.push({ title, start, bodyStart: Math.min(from, body.length) })
      }
      return out
    }

    /** `第1章 初见` → `初见`; empty when the title carries no such prefix. */
    function titleRemainder(title) {
      const match = /^第[0-9零一二三四五六七八九十百千万两〇]{1,8}[章节回卷篇部集][ \t\u3000]*(.+)$/.exec(title)
      const rest = match ? match[1].trim() : ''
      return rest.length >= 2 && rest !== title ? rest : ''
    }

    function splitByLength(body) {
      const chapters = []
      for (let start = 0; start < body.length; start += FALLBACK_BLOCK_CHARS) {
        chapters.push({ title: `第 ${chapters.length + 1} 节`, start })
      }
      return chapters.length ? chapters : [{ title: '全文', start: 0 }]
    }

    /* ------------------------------------------------------- epub pipeline -- */

    /** Errors carry a code so the UI can translate them without parsing prose. */
    function epubFailure(code) {
      const error = new Error(`epub:${code}`)
      error.code = code
      return error
    }

    function xmlAttribute(tag, name) {
      const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag ?? '')
      return match ? (match[2] ?? match[3] ?? '') : ''
    }

    const NAMED_ENTITIES = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      nbsp: ' ',
      mdash: '—',
      ndash: '–',
      hellip: '…',
      ldquo: '“',
      rdquo: '”',
      lsquo: '‘',
      rsquo: '’',
      middot: '·',
      bull: '•',
    }

    /** XHTML is full of entities; the few named ones that matter are listed. */
    function decodeEntities(value) {
      return String(value ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
        if (body[0] === '#') {
          const code =
            body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
          return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
        }
        const named = NAMED_ENTITIES[body.toLowerCase()]
        return named ?? whole
      })
    }

    const HTML_BLOCKS =
      /<\/?(p|div|h[1-6]|li|ul|ol|tr|td|th|table|blockquote|section|article|header|footer|figure|figcaption|dd|dt|pre|hr)\b[^>]*>/gi

    /**
     * An XHTML chapter as plain prose: scripts and styles dropped, block tags
     * turned into paragraph breaks, entities decoded, runs of blank lines folded.
     */
    function htmlToText(value) {
      let text = String(value ?? '')
      text = text.replace(/<!--[\s\S]*?-->/g, ' ')
      text = text.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, ' ')
      text = text.replace(/<br\s*\/?>/gi, '\n')
      text = text.replace(HTML_BLOCKS, '\n\n')
      text = text.replace(/<[^>]+>/g, '')
      text = decodeEntities(text)
      text = text.replace(/\u00a0/g, ' ')
      text = text.replace(/[ \t\u3000]+/g, ' ')
      text = text.replace(/ *\n */g, '\n')
      text = text.replace(/\n{3,}/g, '\n\n')
      return text.trim()
    }

    function findZipEnd(bytes) {
      const floor = Math.max(0, bytes.length - 0x10000 - 22)
      for (let at = bytes.length - 22; at >= floor; at -= 1) {
        if (bytes[at] === 0x50 && bytes[at + 1] === 0x4b && bytes[at + 2] === 0x05 && bytes[at + 3] === 0x06) return at
      }
      return -1
    }

    /**
     * Read the zip central directory (EPUB is a zip). Returns a map of path →
     * `{method, compressedSize, localOffset}`; zip64 archives are not supported,
     * which is fine for books.
     */
    function zipDirectory(input) {
      const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
      const entries = new Map()
      const end = findZipEnd(bytes)
      if (end < 0) return entries
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const count = view.getUint16(end + 10, true)
      let at = view.getUint32(end + 16, true)
      const decoder = new TextDecoder('utf-8')
      for (let index = 0; index < count && at + 46 <= bytes.length; index += 1) {
        if (view.getUint32(at, true) !== 0x02014b50) break
        const method = view.getUint16(at + 10, true)
        const compressedSize = view.getUint32(at + 20, true)
        const localOffset = view.getUint32(at + 42, true)
        const nameLength = view.getUint16(at + 28, true)
        const extraLength = view.getUint16(at + 30, true)
        const commentLength = view.getUint16(at + 32, true)
        const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)).replace(/^\.\//, '')
        entries.set(name, { method, compressedSize, localOffset })
        at += 46 + nameLength + extraLength + commentLength
      }
      return entries
    }

    async function unzipEntry(input, entry) {
      const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const at = entry.localOffset
      if (view.getUint32(at, true) !== 0x04034b50) throw epubFailure('invalid')
      const nameLength = view.getUint16(at + 26, true)
      const extraLength = view.getUint16(at + 28, true)
      const start = at + 30 + nameLength + extraLength
      const data = bytes.subarray(start, start + entry.compressedSize)
      if (entry.method === 0) return data
      if (entry.method !== 8) throw epubFailure('invalid')
      if (typeof DecompressionStream !== 'function') throw epubFailure('unsupported')
      // Method 8 is raw deflate, which the platform inflates without a wrapper.
      const stream = new DecompressionStream('deflate-raw')
      const writer = stream.writable.getWriter()
      const fed = (async () => {
        await writer.write(data)
        await writer.close()
      })()
      const buffer = await new Response(stream.readable).arrayBuffer()
      await fed
      return new Uint8Array(buffer)
    }

    /** `OEBPS/` + `Text/ch1.xhtml` → `OEBPS/Text/ch1.xhtml`, `../` resolved. */
    function resolveHref(base, href) {
      const clean = String(href ?? '').split('#')[0].split('?')[0]
      if (!clean) return ''
      let decoded = clean
      try {
        decoded = decodeURIComponent(clean)
      } catch {
        decoded = clean
      }
      const parts = `${base}${decoded.replace(/^\.\//, '')}`.split('/')
      const out = []
      for (const part of parts) {
        if (!part || part === '.') continue
        if (part === '..') out.pop()
        else out.push(part)
      }
      return out.join('/')
    }

    async function readZipText(input, entries, path) {
      const entry = entries.get(path)
      if (!entry) return ''
      return decodeBytes(await unzipEntry(input, entry)).text
    }

    /**
     * Chapter labels from the NCX or the EPUB 3 nav document, keyed by the
     * resolved href. Books often ship meaningless `<h1>`s ("Chapter 1" or a
     * scanned page number) while the TOC carries the real title.
     */
    async function readTocTitles(input, entries, base) {
      const titles = new Map()
      const paths = [...entries.keys()].filter(
        (path) => /\.ncx$/i.test(path) || /(^|\/)nav\.x?html?$/i.test(path) || /(^|\/)toc\.x?html?$/i.test(path),
      )
      for (const path of paths) {
        const xml = await readZipText(input, entries, path)
        if (!xml) continue
        for (const point of xml.matchAll(/<navPoint\b[\s\S]*?<\/navPoint>/gi)) {
          const block = point[0]
          const src = xmlAttribute(/<content\b[^>]*>/i.exec(block)?.[0] ?? '', 'src')
          const label = decodeEntities(/<text\b[^>]*>([\s\S]*?)<\/text>/i.exec(block)?.[1] ?? '').trim()
          if (!src || !label) continue
          titles.set(resolveHref(base, src), label.replace(/\s+/g, ' '))
        }
        for (const anchor of xml.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)) {
          const block = anchor[0]
          const href = xmlAttribute(/^<a\b[^>]*>/i.exec(block)?.[0] ?? '', 'href')
          const label = htmlToText(block.replace(/^<a\b[^>]*>/i, '').replace(/<\/a>$/i, ''))
          if (!href || !label) continue
          titles.set(resolveHref(base, href), label.replace(/\s+/g, ' '))
        }
      }
      return titles
    }

    /**
     * Unpack an EPUB into `{title, author, language, chapters}`. Chapters come
     * from the spine, in reading order — no heading regex is involved, so a book
     * whose chapters are "1", "2", "3" (or have no headings at all) still works.
     */
    async function parseEpub(input) {
      const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
      const entries = zipDirectory(bytes)
      if (!entries.size) throw epubFailure('invalid')

      const container = await readZipText(bytes, entries, 'META-INF/container.xml')
      const rootTag = /<rootfile\b[^>]*>/i.exec(container)?.[0]
      const opfPath = rootTag ? xmlAttribute(rootTag, 'full-path').replace(/^\/+/, '') : ''
      if (!opfPath) throw epubFailure('invalid')
      const opf = await readZipText(bytes, entries, opfPath)
      if (!opf) throw epubFailure('invalid')

      // Content encryption means DRM; a font-only encryption.xml is harmless.
      const encryption = await readZipText(bytes, entries, 'META-INF/encryption.xml')
      if (/EncryptedData/i.test(encryption)) {
        const targets = [...encryption.matchAll(/<CipherReference\b[^>]*>/gi)].map((m) => xmlAttribute(m[0], 'URI'))
        const locksContent =
          !targets.length || targets.some((uri) => /\.(x?html?|opf)$/i.test(uri) || /\/(text|oebps)\//i.test(uri))
        if (locksContent) throw epubFailure('drm')
      }

      const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
      const meta = (tag) =>
        decodeEntities(
          new RegExp(`<dc:${tag}\\b[^>]*>([\\s\\S]*?)</dc:${tag}>`, 'i').exec(opf)?.[1] ?? '',
        )
          .replace(/\s+/g, ' ')
          .trim()

      const manifest = new Map()
      for (const item of opf.matchAll(/<item\b[^>]*>/gi)) {
        const id = xmlAttribute(item[0], 'id')
        const href = xmlAttribute(item[0], 'href')
        if (!id || !href) continue
        manifest.set(id, { href: resolveHref(base, href), type: xmlAttribute(item[0], 'media-type') })
      }
      const spine = [...opf.matchAll(/<itemref\b[^>]*>/gi)].map((tag) => xmlAttribute(tag[0], 'idref')).filter(Boolean)
      if (!spine.length) throw epubFailure('invalid')

      const tocTitles = await readTocTitles(bytes, entries, base)

      const chapters = []
      for (const idref of spine) {
        const item = manifest.get(idref)
        if (!item) continue
        if (!/x?htm/i.test(item.type) && !/\.x?html?$/i.test(item.href)) continue
        const raw = await readZipText(bytes, entries, item.href)
        if (!raw) continue
        // Publishers mark the imprint, title page and colophon so a reader can
        // tell them from the book itself; keeping them would open every book on
        // its copyright page. They are only skipped when the markup says so:
        // guessing from length would swallow real short chapters.
        const types = [...raw.matchAll(/epub:type="([^"]+)"/g)].map((match) => match[1].toLowerCase())
        if (types.some((value) => FRONT_MATTER_TYPES.test(value))) continue
        const heading = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(raw)
        const fromHeading = heading ? htmlToText(heading[1]).replace(/\s+/g, ' ').trim() : ''
        // The heading becomes the chapter title, so it must not stay in the
        // prose: the reader paints the title itself, and a second copy inside
        // the body would show up as a duplicated first line.
        const prose = htmlToText(heading && fromHeading ? raw.replace(heading[0], ' ') : raw)
        if (!prose) continue
        const basename = item.href.split('/').pop() ?? ''
        const title = [fromHeading, tocTitles.get(item.href), tocTitles.get(basename)]
          .find((value) => value && value.length <= EPUB_HEADING_CHARS)
          ?.trim()
        chapters.push({ title: title || `第 ${chapters.length + 1} 章`, text: prose })
      }
      if (!chapters.length) throw epubFailure('empty')
      return { title: meta('title'), author: meta('creator'), language: meta('language'), chapters }
    }

    /**
     * Flatten parsed EPUB chapters into the same `{text, chapters}` shape a TXT
     * upload produces, so storing, progress, the shelf and the reader all stay
     * unchanged. Each heading becomes a chapter start inside the body.
     */
    function epubToBook(parsed) {
      let text = ''
      const chapters = []
      for (const chapter of parsed?.chapters ?? []) {
        const title = String(chapter?.title ?? '').trim() || `第 ${chapters.length + 1} 章`
        chapters.push({ title, start: text.length })
        text += `${title}\n\n${chapter.text}\n\n`
      }
      return { text, chapters }
    }

    function formatCount(value) {
      const number = Number(value) || 0
      if (number >= 10000) return `${(number / 10000).toFixed(number >= 100000 ? 0 : 1)} 万`
      return String(number)
    }

    /**
     * Split a long table of contents into fixed blocks. Grouping by the first
     * character of the title is useless for novels (almost every heading starts
     * with 第), so chapters are bucketed by position instead: 1–100, 101–200…
     */
    function groupChapters(chapters, size = TOC_GROUP_SIZE) {
      const list = chapters ?? []
      const step = Math.max(1, Math.trunc(size) || TOC_GROUP_SIZE)
      const groups = []
      for (let start = 0; start < list.length; start += step) {
        const end = Math.min(list.length, start + step)
        const items = []
        for (let index = start; index < end; index += 1) {
          items.push({ index, title: String(list[index]?.title ?? '') })
        }
        groups.push({ label: `${start + 1}–${end}`, start, end, items })
      }
      return groups
    }

    /** Replace `{name}` placeholders in a dictionary string. */
    function fill(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) =>
        values[key] === undefined ? match : String(values[key]),
      )
    }

    /**
     * The novel's own type: one fixed stack plus the saved preferences.
     *
     * The strip used to copy the computed font, colour and text column of a
     * transcript paragraph at mount. That made the prose follow whatever theme
     * the current workspace had: a themed workspace recoloured it blue, a
     * narrow element elsewhere on the page became the sampled column so the
     * text wrapped one character per line, and switching workspaces changed the
     * font mid-book. Typography is now a property of the reader, not of the
     * page around it.
     */
    const NOVEL_FONT =
      'system-ui,-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif'

    function novelType(prefs) {
      const size = Number(prefs?.fontSize)
      const ratio = Number(prefs?.lineHeight)
      const fontSize = Number.isFinite(size) && size > 0 ? Math.round(size) : 18
      const lineHeight = Number.isFinite(ratio) && ratio > 0 ? ratio : 1.9
      return { fontSize, lineHeight, fontFamily: NOVEL_FONT }
    }

    /* The last preferences the host confirmed. Workspace switches remount the
       panel (and the dock) but not this module, so remembering them here is what
       keeps the first frame after a switch at the reader's own size instead of
       the default one, which then jumps. */
    let confirmedPrefs = null

    function rememberPrefs(prefs) {
      if (prefs && typeof prefs === 'object') confirmedPrefs = prefs
      return confirmedPrefs
    }

    function recallPrefs() {
      return confirmedPrefs
    }

    /* ----------------------------------------------------------------- API -- */

    function apiPath(suffix) {
      const url = new URL(`${API_BASE}/${suffix}`, document.baseURI)
      return `${url.pathname}${url.search}`
    }

    async function fetchJson(suffix, init) {
      const response = await fetch(apiPath(suffix), {
        ...init,
        headers: { accept: 'application/json', ...(init && init.headers) },
        credentials: 'same-origin',
        cache: 'no-store',
      })
      let body = null
      try {
        body = await response.json()
      } catch {
        body = null
      }
      return { status: response.status, ok: response.ok, body }
    }

    async function readNdjson(response, onEvent, unavailable) {
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error(errorText({ status: response.status, body }))
      }
      if (!response.body?.getReader) throw new Error(unavailable)
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          buffer += decoder.decode(chunk.value, { stream: true })
          let newline
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline).trim()
            buffer = buffer.slice(newline + 1)
            if (line) onEvent(JSON.parse(line))
          }
        }
        buffer += decoder.decode()
        if (buffer.trim()) onEvent(JSON.parse(buffer.trim()))
      } finally {
        reader.releaseLock?.()
      }
    }

    async function fetchText(suffix) {
      const response = await fetch(apiPath(suffix), { credentials: 'same-origin', cache: 'no-store' })
      const text = await response.text()
      if (!response.ok) {
        let message = `HTTP ${response.status}`
        try {
          const body = JSON.parse(text)
          if (body && typeof body.message === 'string') message = body.message
        } catch {
          /* plain text error body */
        }
        throw new Error(message)
      }
      return text
    }

    function errorText(result) {
      if (result && result.body && typeof result.body.message === 'string') return result.body.message
      return result ? `HTTP ${result.status}` : 'network error'
    }

    /* -------------------------------------------------------- inline strip -- */

    /**
     * State of the composer strip. It lives outside React because the toggle is
     * the sidebar icon (another slot and another renderer) while the strip is a
     * dock entry.
     *
     * `hidden` → nothing; `picker` → a short book list; `reading` → five lines
     * of prose for `selectedId`.
     */
    const inlineStrip = (() => {
      let mode = 'hidden'
      let selectedId = null
      const listeners = new Set()
      const announce = () => {
        for (const listener of [...listeners]) listener(mode)
      }
      const api = {
        mode: () => mode,
        selectedId: () => selectedId,
        setMode(next) {
          const value = next === 'reading' ? 'reading' : next === 'picker' ? 'picker' : 'hidden'
          if (value === mode) return
          mode = value
          announce()
        },
        isVisible: () => mode !== 'hidden',
        read(bookId) {
          selectedId = typeof bookId === 'string' && bookId ? bookId : null
          mode = 'reading'
          announce()
        },
        showPicker() {
          api.setMode('picker')
        },
        hide() {
          api.setMode('hidden')
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
      return api
    })()

    /** Assigned in `apply`; the toggle panel hands the centre back to the chat. */
    let navigateToPanel = () => {}

    /**
     * Mounted novels panels on the shelf request. The read-aloud card lives in
     * the shell overlay, outside the panel, so it asks the open panel to leave
     * its reader before selecting the full shelf.
     */
    const shelfRequests = new Set()
    function requestShelf() {
      for (const show of [...shelfRequests]) show()
    }

    /**
     * Document-level reading keys. They are captured before the composer sees
     * them and never move focus, so they work anywhere in the window.
     *
     * `Ctrl+Shift+B` toggles the strip at any time. The four arrows only drive
     * the strip while it is reading (and never while the caret sits in a text
     * field, where they must keep moving the caret): ↑/↓ move one line, ←/→
     * change chapter, exactly like the strip does once it has focus.
     *
     * `hotkeys.command` is filled in by the strip while it is on screen.
     */
    const hotkeys = { command: null }

    function hotkeyCommand(event) {
      if (!event || event.defaultPrevented || event.isComposing === true) return null
      const code = typeof event.code === 'string' ? event.code : ''
      const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
      if (event.ctrlKey === true && event.shiftKey === true && event.altKey !== true && event.metaKey !== true) {
        return code === 'KeyB' || key === 'b' ? 'toggle' : null
      }
      if (event.ctrlKey === true || event.shiftKey === true || event.altKey === true || event.metaKey === true) return null
      if (code === 'ArrowUp' || key === 'arrowup') return 'lineUp'
      if (code === 'ArrowDown' || key === 'arrowdown') return 'lineDown'
      if (code === 'ArrowLeft' || key === 'arrowleft') return 'chapterPrev'
      if (code === 'ArrowRight' || key === 'arrowright') return 'chapterNext'
      return null
    }

    /** Text fields keep their arrows: moving the caret is not scrolling. */
    function isTypingTarget(target) {
      if (!target) return false
      const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : ''
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true
    }

    /** Text fetched for the strip is kept for the page's lifetime. */
    const bookCache = new Map()

    /** The book the reader most likely wants: started ones first, then newest. */
    function pickCurrentBook(books) {
      if (!Array.isArray(books) || books.length === 0) return null
      const rank = (book) => {
        const progress = book?.progress ?? {}
        const started = Number(progress.percent) > 0 || Number(progress.chapterIndex) > 0 ? 1 : 0
        return [started, Number(book?.updatedAt ?? 0)]
      }
      return [...books].sort((a, b) => {
        const [startedA, updatedA] = rank(a)
        const [startedB, updatedB] = rank(b)
        return startedB - startedA || updatedB - updatedA
      })[0]
    }

    function clampIndex(index, length) {
      if (!Number.isFinite(index) || length <= 0) return 0
      return Math.min(Math.max(0, Math.trunc(index)), length - 1)
    }

    /**
     * Five anonymous lines of the current book, above the composer. It has no
     * chrome: no title, no buttons, no chapter label — only the prose, so it
     * reads like part of the transcript.
     */
    function InlineStrip(props) {
      const t = props.t ?? ((key) => key)
      const [loaded, setLoaded] = React.useState({ book: null, chapters: [], text: null, error: null })
      const [index, setIndex] = React.useState(0)
      const [offset, setOffset] = React.useState(0)
      const saveTimer = React.useRef(null)
      const latest = React.useRef({ book: null, chapters: [], text: null, index: 0, offset: 0 })
      /* Watch the strip's real height: if the host ever stretches the dock
         entry, this line lands in the renderer console and therefore in the
         host log, which is the only ground truth available without a browser. */
      const tall = React.useRef(null)
      /* Offset (in characters) to restore when the next chapter body renders. */
      const restoreRef = React.useRef(0)
      /* `inlineLines` is a profile preference: read it from the library instead
         of duplicating it in the panel's state, so both views agree. It starts
         from the last confirmed values so a remount paints at the right size. */
      const [prefs, setPrefs] = React.useState(() => recallPrefs())
      React.useEffect(() => {
        let cancelled = false
        fetchJson('library')
          .then((result) => {
            if (cancelled) return
            if (result.ok && result.body?.ok) setPrefs(rememberPrefs(result.body.prefs ?? null))
          })
          .catch(() => {})
        return () => {
          cancelled = true
        }
      }, [])
      React.useEffect(() => {
        const node = tall.current
        if (!node) return
        try {
          const height = Number(node.offsetHeight ?? 0)
          if (height > 200) {
            console.error(
              '[dsh-novels] inline strip is too tall:',
              height,
              'parent=',
              node.parentElement ? node.parentElement.className || node.parentElement.tagName : 'none',
            )
          }
        } catch {
          /* measuring is optional */
        }
      })

      React.useEffect(() => {
        let cancelled = false
        const load = async () => {
          const wanted = props.bookId ?? inlineStrip.selectedId()
          if (!wanted) {
            setLoaded({ book: null, chapters: [], text: null, error: null })
            return
          }
          let entry = bookCache.get(wanted)
          if (!entry) {
            const meta = await fetchJson(`books/${wanted}`)
            if (cancelled) return
            if (!meta.ok || !meta.body?.ok) {
              setLoaded({ book: null, chapters: [], text: null, error: errorText(meta) })
              return
            }
            let fresh = meta.body.book ?? null
            let chapters = meta.body.chapters ?? []
            if (fresh?.remote === true) {
              const fetched = await fetchJson(`books/${wanted}/fetch`, { method: 'POST' })
              if (cancelled) return
              if (!fetched.ok || !fetched.body?.ok) {
                setLoaded({ book: null, chapters: [], text: null, error: errorText(fetched) })
                return
              }
              fresh = fetched.body.book ?? fresh
              chapters = fetched.body.chapters ?? chapters
            }
            const text = await fetchText(`books/${wanted}/text`)
            if (cancelled) return
            entry = { book: fresh, chapters, text }
            bookCache.set(wanted, entry)
          }
          const progress = entry.book?.progress ?? {}
          setLoaded({ book: entry.book, chapters: entry.chapters, text: entry.text, error: null })
          setIndex(clampIndex(Number(progress.chapterIndex) || 0, entry.chapters.length))
          const resumeAt = Math.max(0, Math.trunc(Number(progress.offsetChars) || 0))
          restoreRef.current = resumeAt
          setOffset(resumeAt)
        }
        load().catch((error) => {
          if (!cancelled) setLoaded({ book: null, chapters: [], text: null, error: String(error) })
        })
        return () => {
          cancelled = true
        }
      }, [props.bookId])

      const laid = React.useMemo(
        () => layoutChapters(loaded.text ?? '', loaded.chapters),
        [loaded.text, loaded.chapters],
      )
      const current = laid[index] ?? null
      const bodyText = React.useMemo(() => {
        if (!current) return ''
        const next = laid[index + 1]
        const end = next ? next.start : (loaded.text ?? '').length
        return (loaded.text ?? '').slice(current.bodyStart, end).replace(/^\s+/, '')
      }, [laid, index, loaded.text])

      latest.current = { book: loaded.book, chapters: loaded.chapters, text: loaded.text, index, offset }

      const persist = React.useCallback((nextIndex, nextOffset, immediate) => {
        const now = latest.current
        if (!now.book || !now.text) return
        const write = () => {
          const chapterStart = now.chapters[nextIndex]?.start ?? 0
          const percent = Math.max(0, Math.min(1, (chapterStart + nextOffset) / Math.max(1, now.text.length)))
          /* Keep the cached copy in step, so hiding and reopening the strip
             resumes where the reader stopped instead of at the old position. */
          const cached = bookCache.get(now.book.id)
          if (cached && cached.book) {
            cached.book = {
              ...cached.book,
              progress: { chapterIndex: nextIndex, offsetChars: nextOffset, percent },
            }
          }
          fetchJson(`books/${now.book.id}/progress`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chapterIndex: nextIndex, offsetChars: nextOffset, percent }),
          }).catch(() => {})
        }
        if (saveTimer.current) clearTimeout(saveTimer.current)
        if (immediate) write()
        else saveTimer.current = setTimeout(write, 600)
      }, [])

      React.useEffect(
        () => () => {
          if (saveTimer.current) clearTimeout(saveTimer.current)
        },
        [],
      )

      /**
       * Real line box, in px: the reader's own font size times its line height,
       * then whatever the host reports. Rounded exactly like `inlineLineBox()`
       * rounds it, so `windowLines(clientHeight, measureLine())` divides the
       * fixed window height by the very same number the height was built from.
       */
      const measureLine = (node = tall.current) => {
        const own = Math.round(Number(type.fontSize) * Number(type.lineHeight))
        if (Number.isFinite(own) && own > 0) return own
        try {
          if (typeof getComputedStyle === 'function' && node) {
            const measured = Number.parseFloat(getComputedStyle(node).lineHeight)
            if (Number.isFinite(measured) && measured > 0) return measured
          }
        } catch {
          /* fall back to the constant */
        }
        return INLINE_LINE_FALLBACK
      }

      /**
       * Pulls the scroll position back onto a real line top. The window height
       * itself is fixed by the line count, so this never resizes the strip; it
       * only makes sure a programmatic jump does not start half way through a
       * line. Wheel scrolling is not touched afterwards.
       */
      const snapWindow = () => {
        const node = tall.current
        if (!node) return
        let tops = []
        try {
          if (typeof node.querySelectorAll === 'function') tops = lineTops(node.querySelectorAll('p'), measureLine(node))
        } catch {
          tops = []
        }
        if (tops.length === 0) return
        const start = Number(node.scrollTop ?? 0)
        const wanted = snapTop(tops, start)
        if (Math.abs(wanted - start) > 0.5) node.scrollTop = wanted
      }

      /** Turns the current scroll position back into a chapter-relative offset. */
      const syncOffset = (node) => {
        if (!node) return
        const max = Math.max(0, Number(node.scrollHeight ?? 0) - Number(node.clientHeight ?? 0))
        const fraction = max > 0 ? Math.max(0, Math.min(1, Number(node.scrollTop ?? 0) / max)) : 0
        const next = Math.round(fraction * bodyText.length)
        setOffset(next)
        persist(index, next, false)
      }

      /** Lines that fit in the window; at least one, never more than it shows. */
      const pageLines = (node) => windowLines(Number(node?.clientHeight ?? 0), measureLine(node))

      /**
       * Steps whole lines by index, never by pixels: paragraph margins mean a
       * fixed pixel step would jump over the first line of the next paragraph.
       * The step is capped at the visible line count, so a one-line window
       * advances one line instead of skipping two.
       */
      const moveLines = (requested) => {
        const node = tall.current
        if (!node || !bodyText) return
        const count = stepLines(requested, pageLines(node))
        const max = Math.max(0, Number(node.scrollHeight ?? 0) - Number(node.clientHeight ?? 0))
        const line = measureLine(node)
        let tops = []
        try {
          if (typeof node.querySelectorAll === 'function') tops = lineTops(node.querySelectorAll('p'), line)
        } catch {
          tops = []
        }
        const current = Number(node.scrollTop ?? 0)
        const target = stepTarget(tops, current, count)
        node.scrollTop = Math.max(0, Math.min(max, target === null ? current + count * line : target))
        syncOffset(node)
      }

      const jump = (delta) => {
        if (laid.length === 0) return
        const next = clampIndex(index + delta, laid.length)
        if (next === index) return
        setIndex(next)
        setOffset(0)
        restoreRef.current = 0
        if (tall.current) tall.current.scrollTop = 0
        persist(next, 0, true)
      }

      /* Document-level keys drive the same gestures: ↑/↓ one line, ←/→ one
         chapter. Registered after every render so the handler closes over the
         current chapter. */
      React.useEffect(() => {
        const handler = (command) => {
          const node = tall.current
          if (!node || !bodyText) return
          if (command === 'lineUp') moveLines(-1)
          else if (command === 'lineDown') moveLines(1)
          else if (command === 'chapterPrev') jump(-1)
          else if (command === 'chapterNext') jump(1)
        }
        hotkeys.command = handler
        return () => {
          if (hotkeys.command === handler) hotkeys.command = null
        }
      })

      const onKeyDown = (event) => {
        const name = event.key
        const node = tall.current
        /* Arrows move one line, matching what the document-level handler does
           from anywhere in the window; the paging keys still jump a window. */
        if (name === 'ArrowDown' || name === 'j' || name === 'PageDown' || name === ' ') {
          event.preventDefault()
          moveLines(name === 'ArrowDown' ? 1 : Math.max(1, pageLines(node)))
        } else if (name === 'ArrowUp' || name === 'k' || name === 'PageUp') {
          event.preventDefault()
          moveLines(name === 'ArrowUp' ? -1 : -Math.max(1, pageLines(node)))
        } else if (name === 'ArrowRight') {
          event.preventDefault()
          jump(1)
        } else if (name === 'ArrowLeft') {
          event.preventDefault()
          jump(-1)
        } else if (name === 'Escape') {
          event.preventDefault()
          inlineStrip.hide()
        }
      }

      /* Restore the saved position once the chapter's text is actually in the
         element, and after every chapter change. Deliberately keyed on the
         chapter, not on the offset, so scrolling never fights this effect. */
      React.useEffect(() => {
        const node = tall.current
        if (!node || !bodyText) return
        const max = Math.max(0, Number(node.scrollHeight ?? 0) - Number(node.clientHeight ?? 0))
        const wanted = restoreRef.current
        const fraction = wanted > 0 ? Math.max(0, Math.min(1, wanted / Math.max(1, bodyText.length))) : 0
        node.scrollTop = Math.round(max * fraction)
        /* A restored fraction lands anywhere, including inside a paragraph
           margin; pull it back onto a real line so no half line shows. */
        snapWindow()
      }, [index, bodyText])

      const chapterText = bodyText.slice(0, INLINE_DOM_CHARS)
      /* Read-aloud works from the strip too; it reads the whole chapter, not
         just the part painted in the window. */
      const tts = useReadAloud({
        text: bodyText,
        book: loaded.book,
        prefs,
        t,
        sourceKey: loaded.book?.id ? `${loaded.book.id}#${index}` : '',
        chapterTitle: current?.title ?? '',
      })

      const lines = Math.max(
        INLINE_MIN_LINES,
        Math.min(INLINE_MAX_LINES, Math.round(Number(prefs?.inlineLines) || INLINE_MAX_LINES)),
      )
      /* The strip's type comes from the reader's own preferences: same font and
         metrics as the full reader, and independent of the workspace theme. */
      const type = novelType(prefs)
      const boxHeight = inlineStripHeight(lines, type)
      const boxStyle = {
        ...INLINE_BOX_STYLE,
        height: boxHeight,
        maxHeight: boxHeight,
      }
      const textStyle = {
        ...INLINE_TEXT_STYLE,
        fontFamily: type.fontFamily,
        fontSize: `${type.fontSize}px`,
        /* The line box must be exactly the integer the window height and the
           stepping arithmetic use. A ratio (1.9 × 18 = 34.2px) makes every
           paragraph half a pixel taller than the lines summed from it, and the
           error accumulates until a one-line window shows two half lines. */
        lineHeight: inlineLineBox(type),
        writingMode: 'horizontal-tb',
        textOrientation: 'mixed',
      }

      /* Line count, borrowed type or chapter changed: start on a line. */
      React.useEffect(() => {
        snapWindow()
      }, [lines, type.fontSize, type.lineHeight, chapterText])

      /* Changing the height applies locally at once; the PATCH only confirms
         the preference for the next window and for the reader tab. */
      const changeLines = (next) => {
        const wanted = Math.max(INLINE_MIN_LINES, Math.min(INLINE_MAX_LINES, next))
        setPrefs((current) => rememberPrefs({ ...(current ?? {}), inlineLines: wanted }))
        fetchJson('prefs', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ inlineLines: wanted }),
        })
          .then((result) => {
            if (result.ok && result.body?.ok) setPrefs(rememberPrefs(result.body.prefs ?? null))
          })
          .catch(() => {})
      }

      /* Read-aloud is no longer hidden inside the hover-only line group: it
         always stays reachable in the strip, next to the expand button. */
      const listenLabel = t(tts.canReconnect ? 'ttsReconnect' : tts.state === 'idle' ? 'tts' : 'ttsStop')
      const listenButton = h(
        'button',
        {
          type: 'button',
          className: tts.state === 'idle' || tts.state === 'error' ? 'dnv-inlineListen' : 'dnv-inlineListen dnv-inlineListen-on',
          title: tts.error ? `${listenLabel} · ${tts.error}` : listenLabel,
          'aria-label': listenLabel,
          'aria-pressed': tts.state !== 'idle' && tts.state !== 'error' ? 'true' : 'false',
          onClick: (event) => {
            event.stopPropagation()
            tts.toggle()
          },
        },
        tts.canReconnect ? '↻' : tts.state === 'idle' ? '♪' : '■',
      )

      const lineButtons = h(
        'div',
        { key: 'lines', className: 'dnv-inlineLines', role: 'group', 'aria-label': t('inlineLines') },
        [
          ...Array.from({ length: INLINE_MAX_LINES }, (_, step) => INLINE_MIN_LINES + step).map((value) =>
            h(
              'button',
              {
                key: `line${value}`,
                type: 'button',
                className: value === lines ? 'dnv-lineBtn dnv-lineBtn-on' : 'dnv-lineBtn',
                title: fill(t('inlineLinesHint'), { n: value }),
                'aria-pressed': value === lines ? 'true' : 'false',
                onClick: (event) => {
                  event.stopPropagation()
                  changeLines(value)
                },
              },
              String(value),
            ),
          ),
        ],
      )

      if (!current) return null

      /* Until the host has answered with the reader's preferences the type is
         unknown; painting with the defaults first is the flash that showed a
         larger font for a frame after every workspace switch. */
      if (prefs === null) return null

      if (!chapterText) {
        return h(
          'div',
          { className: 'dnv-inlineWrap', style: INLINE_WRAP_STYLE },
          h(
            'div',
            { className: 'dnv-inlineCore', style: INLINE_CORE_STYLE },
            h(
              'div',
              { className: 'dnv-inline', style: boxStyle, ref: tall },
              h('div', { className: 'dnv-inlineText', style: textStyle }, loaded.error ?? t('inlineEmpty')),
            ),
            lineButtons,
            listenButton,
          ),
        )
      }
      const paragraphs = chapterText
        .split(/\n+/)
        .map((line) => line.trim())
        .filter(Boolean)
      return h(
        'div',
        { className: 'dnv-inlineWrap', style: INLINE_WRAP_STYLE },
        h(
          'div',
          { className: 'dnv-inlineCore', style: INLINE_CORE_STYLE },
          h(
            'div',
            {
              className: 'dnv-inline',
              style: boxStyle,
              ref: tall,
              tabIndex: 0,
              onKeyDown,
              /* Wheel and touch scrolling are left completely alone: realigning
                 after they stop made the page visibly jump a line. */
              onScroll: (event) => syncOffset(event.currentTarget),
              onDoubleClick: () => navigateToPanel(FULL_PANEL_KEY),
            },
            h(
              'div',
              { className: 'dnv-inlineText', style: textStyle, key: 'text' },
              paragraphs.length > 0
                ? paragraphs.map((line, position) =>
                    h(
                      'p',
                      { key: `p${position}`, style: inlineParagraphStyle() },
                      line,
                    ),
                  )
                : chapterText,
            ),
          ),
          lineButtons,
          listenButton,
          h(
            'button',
            {
              key: 'expand',
              type: 'button',
              className: 'dnv-inlineExpand',
              title: t('inlineOpen'),
              onClick: (event) => {
                event.stopPropagation()
                navigateToPanel(FULL_PANEL_KEY)
              },
            },
            '⤢',
          ),
        ),
      )
    }

    /**
     * Page-wide read-aloud engine. It lives for the whole module, not for one
     * view: leaving the reader (or opening another conversation view) unmounts
     * its controls, and the audio has to keep going. Only `stop()` or starting
     * another run interrupts what is playing.
     */
    function createReadAloudEngine() {
      let snapshot = {
        status: 'idle',
        error: '',
        voices: [],
        chosen: null,
        index: 0,
        count: 0,
        sentence: '',
        /** Where the current (or first) piece begins in the text passed to `start`. */
        offset: 0,
        sourceKey: '',
        bookId: '',
        bookTitle: '',
        chapterTitle: '',
      }
      const listeners = new Set()
      let run = 0
      let audio = null
      let abortPlayback = null
      let resumePlayback = null
      let pauseWatchdog = null
      let requestRun = null
      let voicesPromise = null
      let cache = new Map()
      let session = null

      const emit = (patch) => {
        snapshot = { ...snapshot, ...patch }
        for (const listener of Array.from(listeners)) {
          try {
            listener(snapshot)
          } catch {
            /* a broken view must not stop speech */
          }
        }
      }

      const subscribe = (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }

      const getSnapshot = () => snapshot

      const failMessage = async (response, t) => {
        let message = t('ttsFailed')
        try {
          const body = await response.json()
          if (body?.message) message = body.message
        } catch {
          /* non-JSON failure body */
        }
        return new Error(message)
      }

      const requestPiece = (index, part, picked, t, signal) => {
        if (cache.has(index)) return cache.get(index)
        const promise = (async () => {
          // Leave room for the host's synthesis retries; also bound a stalled HTTP body.
          const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(75000)])
          const response = await fetch(apiPath('tts'), {
            method: 'POST',
            signal: requestSignal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text: part.text,
              voice: picked?.voice ?? 'zh-CN-XiaoxiaoNeural',
              rate: '+0%',
              pitch: '+0Hz',
            }),
          })
          requestSignal.throwIfAborted()
          if (!response.ok) throw await failMessage(response, t)
          return response.blob()
        })()
        promise.catch(() => {})
        cache.set(index, promise)
        return promise
      }

      const releaseAudio = () => {
        const abort = abortPlayback
        abortPlayback = null
        resumePlayback = null
        pauseWatchdog = null
        const current = audio
        audio = null
        if (current) {
          try {
            current.onended = null
            current.onerror = null
            current.ontimeupdate = null
            current.pause()
          } catch {
            /* the element may already be gone */
          }
        }
        if (abort) abort()
      }

      const cancelRun = () => {
        run += 1
        requestRun?.abort()
        requestRun = null
        releaseAudio()
        cache = new Map()
      }

      const stop = () => {
        cancelRun()
        session = null
        emit({ status: 'idle', error: '', sentence: '', index: 0, count: 0, offset: 0 })
      }

      const ensureVoices = () => {
        if (!voicesPromise) {
          voicesPromise = fetchJson('tts/voices', { signal: AbortSignal.timeout(10000) })
            .then((result) => {
              if (result.ok && result.body?.ok && Array.isArray(result.body.voices)) {
                emit({ voices: result.body.voices })
                return result.body.voices
              }
              return []
            })
            .catch(() => [])
            .then((voices) => {
              if (!voices.length) voicesPromise = null
              return voices
            })
        }
        return voicesPromise
      }

      const playBlob = (blob, t) =>
        new Promise((resolve, reject) => {
          const url = URL.createObjectURL(blob)
          let element
          let timer = null
          let progress = 0
          let attempt = 0
          let settled = false
          const clearWatchdog = () => {
            if (timer !== null) clearTimeout(timer)
            timer = null
          }
          const finish = (isError, failure) => {
            if (settled) return
            settled = true
            clearWatchdog()
            if (abortPlayback === abort) {
              abortPlayback = null
              resumePlayback = null
              pauseWatchdog = null
            }
            if (element) {
              element.onended = null
              element.onerror = null
              element.ontimeupdate = null
            }
            URL.revokeObjectURL(url)
            if (isError) reject(failure)
            else resolve()
          }
          const abort = () => finish(false)
          abortPlayback = abort
          const watchdog = () => {
            clearWatchdog()
            timer = setTimeout(() => {
              if (Number(element.currentTime) > progress) {
                progress = Number(element.currentTime)
                watchdog()
              } else finish(true, new Error(t('ttsInterrupted')))
            }, 12000)
          }
          try {
            element = new Audio(url)
          } catch (failure) {
            finish(true, failure)
            return
          }
          audio = element
          element.onended = () => {
            if (audio === element) audio = null
            finish(false)
          }
          element.onerror = () => finish(true, new Error(t('ttsInterrupted')))
          element.ontimeupdate = () => {
            if (!settled && snapshot.status !== 'paused' && Number(element.currentTime) > progress) {
              progress = Number(element.currentTime)
              watchdog()
            }
          }
          pauseWatchdog = () => {
            attempt += 1
            clearWatchdog()
          }
          resumePlayback = () => {
            const mine = ++attempt
            watchdog()
            try {
              Promise.resolve(element.play()).then(
                () => {
                  if (!settled && mine === attempt) emit({ status: 'playing' })
                },
                (failure) => {
                  if (!settled && mine === attempt) finish(true, failure)
                },
              )
            } catch (failure) {
              finish(true, failure)
            }
          }
          resumePlayback()
        })

      const selectPiece = (parts, index) => ({ index, sentence: parts[index].text, offset: parts[index].offset })

      const playFrom = async (begin) => {
        const { text, book, prefs, t, sourceKey, chapterTitle, parts } = session
        cancelRun()
        const mine = run
        requestRun = new AbortController()
        const { signal } = requestRun
        emit({
          ...selectPiece(parts, begin),
          status: 'loading',
          error: '',
          count: parts.length,
          sourceKey,
          bookId: book?.id ?? '',
          bookTitle: book?.title ?? '',
          chapterTitle,
          chosen: null,
        })
        try {
          const voices = snapshot.voices.length ? snapshot.voices : await ensureVoices()
          if (mine !== run) return
          const picked = pickVoiceFor({
            category: book?.category ?? '',
            explicit: prefs?.ttsVoice && prefs.ttsVoice !== 'auto' ? prefs.ttsVoice : '',
            voices,
            text: String(text ?? '').slice(0, 4000),
          })
          emit({ chosen: picked })
          for (let index = begin; index < parts.length; index += 1) {
            if (mine !== run) return
            if (index !== begin) emit({ ...selectPiece(parts, index), status: 'loading' })
            const blob = await requestPiece(index, parts[index], picked, t, signal)
            if (mine !== run) return
            cache.delete(index)
            // Prefetch only the next piece while this one plays.
            if (index + 1 < parts.length) requestPiece(index + 1, parts[index + 1], picked, t, signal)
            await playBlob(blob, t)
          }
          if (mine === run) stop()
        } catch (failure) {
          if (mine === run) {
            cancelRun()
            emit({
              status: 'error',
              error: failure?.name === 'TimeoutError'
                ? t('ttsInterrupted')
                : failure instanceof Error ? failure.message : String(failure),
            })
          }
        }
      }

      const start = ({ text, book, prefs, t, sourceKey = '', chapterTitle = '', startOffset = 0 }) => {
        const parts = speechPieces(text)
        if (!parts.length) return
        const resumeAt = Number.isFinite(Number(startOffset)) ? Math.max(0, Number(startOffset)) : 0
        const found = parts.findIndex((part) => part.offset + part.text.length > resumeAt)
        session = { text, book, prefs, t, sourceKey, chapterTitle, parts }
        return playFrom(found < 0 ? 0 : found)
      }

      const reconnect = () => {
        if (session && snapshot.status === 'error') return playFrom(snapshot.index)
      }

      const moveSentence = (direction) => {
        if (!session || snapshot.status === 'idle') return
        const index = snapshot.index + direction
        if (index < 0 || index >= session.parts.length) return
        if (snapshot.status === 'playing' || snapshot.status === 'loading') return playFrom(index)
        cancelRun()
        emit(selectPiece(session.parts, index))
      }

      const togglePause = () => {
        if (snapshot.status === 'playing' && audio) {
          pauseWatchdog?.()
          try {
            audio.pause()
          } catch {
            resumePlayback?.()
            return
          }
          emit({ status: 'paused' })
        } else if (snapshot.status === 'paused') {
          if (!resumePlayback) return playFrom(snapshot.index)
          emit({ status: 'loading' })
          resumePlayback()
        }
      }

      return { subscribe, getSnapshot, ensureVoices, start, stop, togglePause, reconnect, moveSentence }
    }

    const readAloudEngine = createReadAloudEngine()

    /**
     * View binding of the shared engine. Unmounting a view does not stop the
     * audio; only switching chapters inside the same mounted view does.
     */
    function useReadAloud({ text, book, prefs, t, sourceKey = '', chapterTitle = '', getStartOffset }) {
      const [snap, setSnap] = React.useState(() => readAloudEngine.getSnapshot())

      React.useEffect(() => {
        setSnap(readAloudEngine.getSnapshot())
        return readAloudEngine.subscribe(setSnap)
      }, [])

      React.useEffect(() => {
        readAloudEngine.ensureVoices()
      }, [])

      const keyRef = React.useRef(sourceKey)
      React.useEffect(() => {
        const before = keyRef.current
        keyRef.current = sourceKey
        if (before && before !== sourceKey && readAloudEngine.getSnapshot().sourceKey === before) {
          readAloudEngine.stop()
        }
      }, [sourceKey])

      const toggle = React.useCallback(() => {
        const current = readAloudEngine.getSnapshot()
        if (current.status === 'error' && current.sourceKey === sourceKey) return readAloudEngine.reconnect()
        if (current.status !== 'idle') {
          readAloudEngine.stop()
          return
        }
        const startOffset = typeof getStartOffset === 'function' ? getStartOffset() : 0
        return readAloudEngine.start({ text, book, prefs, t, sourceKey, chapterTitle, startOffset })
      }, [text, book, prefs, t, sourceKey, chapterTitle, getStartOffset])

      return {
        voices: snap.voices,
        state: snap.status,
        canReconnect: snap.status === 'error' && snap.sourceKey === sourceKey,
        chosen: snap.chosen,
        error: snap.error,
        stop: readAloudEngine.stop,
        toggle,
        snapshot: snap,
      }
    }

    const TTS_FLOAT_KEY = 'dsh-novels.tts-float'

    function readFloatPosition() {
      try {
        if (typeof localStorage === 'undefined') return null
        const raw = localStorage.getItem(TTS_FLOAT_KEY)
        if (!raw) return null
        const parsed = JSON.parse(raw)
        if (!parsed || !Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) return null
        return { x: Math.round(parsed.x), y: Math.round(parsed.y) }
      } catch {
        return null
      }
    }

    function saveFloatPosition(position) {
      try {
        if (typeof localStorage === 'undefined') return
        localStorage.setItem(TTS_FLOAT_KEY, JSON.stringify({ x: Math.round(position.x), y: Math.round(position.y) }))
      } catch {
        /* the position is a convenience, never required for playback */
      }
    }

    /**
     * Draggable card in the shell overlay showing the sentence being spoken.
     * It belongs to the engine, not to the reader, so the reading stays
     * controllable after switching away from the reader view.
     */
    function TtsFloat({ t }) {
      const [snap, setSnap] = React.useState(() => readAloudEngine.getSnapshot())
      const [position, setPosition] = React.useState(() => readFloatPosition())
      const [minimized, setMinimized] = React.useState(false)
      const positionRef = React.useRef(position)

      React.useEffect(() => {
        setSnap(readAloudEngine.getSnapshot())
        return readAloudEngine.subscribe(setSnap)
      }, [])

      React.useEffect(() => {
        if (snap.status === 'idle' || snap.status === 'error') setMinimized(false)
      }, [snap.status])

      if (snap.status === 'idle') return null

      const width = minimized ? 250 : 320
      const height = minimized ? 34 : snap.status === 'error' ? 162 : 132
      const viewportW = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? Number(window.innerWidth) : 1280
      const viewportH = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? Number(window.innerHeight) : 800
      const topInset = floatTopInset()
      const spot = position ? clampFloatPosition(position.x, position.y, width, height, viewportW, viewportH, 8, topInset) : null

      const startDrag = (event) => {
        event.stopPropagation?.()
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
        if (event.button !== undefined && event.button !== 0) return
        if (event.target && typeof event.target.closest === 'function' && event.target.closest('button')) return
        const startX = Number(event.clientX) || 0
        const startY = Number(event.clientY) || 0
        let origin = positionRef.current
        if (!origin) {
          let rect = { left: viewportW - width - 20, top: viewportH - height - 104 }
          try {
            const measured = event.currentTarget?.getBoundingClientRect?.()
            if (measured) rect = measured
          } catch {
            /* fall back to the default corner */
          }
          origin = { x: rect.left, y: rect.top }
        }
        origin = clampFloatPosition(origin.x, origin.y, width, height, viewportW, viewportH, 8, topInset)
        positionRef.current = origin
        const move = (ev) => {
          const next = clampFloatPosition(
            origin.x + (Number(ev.clientX) - startX),
            origin.y + (Number(ev.clientY) - startY),
            width,
            height,
            viewportW,
            viewportH,
            8,
            topInset,
          )
          positionRef.current = next
          setPosition(next)
        }
        const finish = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
          if (positionRef.current) saveFloatPosition(positionRef.current)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
        if (typeof event.preventDefault === 'function') event.preventDefault()
      }

      const openShelf = () => {
        requestShelf()
        navigateToPanel(FULL_PANEL_KEY)
      }

      const paused = snap.status === 'paused'
      const interrupted = snap.status === 'error'
      const loading = snap.status === 'loading'
      const stateText = paused
        ? t('ttsPaused')
        : snap.status === 'loading'
          ? t('ttsLoading')
          : snap.status === 'error'
            ? t('ttsFailed')
            : t('ttsSpeaking')
      const style = spot ? { left: `${spot.x}px`, top: `${spot.y}px`, right: 'auto', bottom: 'auto' } : undefined

      const shelfButton = h(
        'button',
        { type: 'button', className: 'dnv-btn dnv-btn-ghost dnv-ttsFloatShelf', onClick: openShelf },
        t('ttsShelf'),
      )
      const pauseLabel = t(loading ? 'ttsLoading' : paused ? 'ttsResume' : 'ttsPause')
      const pauseButton = interrupted ? h(
        'button',
        { type: 'button', className: 'dnv-btn dnv-ttsFloatReconnect', onClick: readAloudEngine.reconnect },
        t('ttsReconnect'),
      ) : h(
        'button',
        {
          type: 'button',
          className: 'dnv-btn dnv-ttsFloatPause',
          disabled: loading,
          title: pauseLabel,
          onClick: readAloudEngine.togglePause,
        },
        pauseLabel,
      )
      const sentenceButton = (direction, key, icon, disabled) => h(
        'button',
        {
          type: 'button', className: 'dnv-btn dnv-btn-ghost', title: t(key), 'aria-label': t(key), disabled,
          onClick: () => readAloudEngine.moveSentence(direction),
        },
        `${icon} ${t(key)}`,
      )
      const exitButton = h(
        'button',
        { type: 'button', className: 'dnv-btn dnv-ttsFloatExit', onClick: readAloudEngine.stop },
        t('ttsExit'),
      )

      if (minimized) {
        return h(
          'div',
          {
            className: spot ? 'dnv-ttsFloat dnv-ttsFloat-min dnv-ttsFloat-moved' : 'dnv-ttsFloat dnv-ttsFloat-min',
            style,
            role: 'dialog',
            'aria-label': t('ttsFloat'),
            onPointerDown: startDrag,
          },
          h(
            'button',
            {
              type: 'button',
              className: 'dnv-btn dnv-btn-ghost dnv-ttsFloatExpand',
              title: t('ttsExpand'),
              onClick: () => setMinimized(false),
            },
            '⤢',
          ),
          shelfButton,
          pauseButton,
          exitButton,
        )
      }

      return h(
        'div',
        {
          className: spot ? 'dnv-ttsFloat dnv-ttsFloat-moved' : 'dnv-ttsFloat',
          style,
          role: 'dialog',
          'aria-label': t('ttsFloat'),
        },
        h(
          'div',
          { className: 'dnv-ttsFloatHead', onPointerDown: startDrag, title: t('ttsDragHint') },
          h('span', { className: 'dnv-ttsFloatGrip' }, '⠿'),
          h(
            'button',
            {
              type: 'button',
              className: 'dnv-btn dnv-btn-ghost dnv-ttsFloatMin',
              title: t('ttsMin'),
              'aria-label': t('ttsMin'),
              onClick: () => setMinimized(true),
            },
            '—',
          ),
        ),
        h(
          'div',
          { className: 'dnv-ttsFloatText' },
          snap.sentence || stateText,
        ),
        interrupted ? h('div', { className: 'dnv-ttsFloatText dnv-ttsFloatErr', role: 'status' }, `${t('ttsFailed')}: ${snap.error}`) : null,
        h('div', { className: 'dnv-ttsFloatFoot' },
          shelfButton,
          sentenceButton(-1, 'ttsPrevious', '‹', snap.index === 0),
          sentenceButton(1, 'ttsNext', '›', snap.index >= snap.count - 1),
          pauseButton,
          exitButton,
        ),
      )
    }

    /**
     * The compact book list shown the first time the icon is clicked: short
     * rows, its own scroll area, never taller than a few lines.
     */
    function InlinePicker(props) {
      const t = props.t ?? ((key) => key)
      const [state, setState] = React.useState({ loading: true, books: [], error: null })

      React.useEffect(() => {
        let cancelled = false
        fetchJson('library')
          .then((result) => {
            if (cancelled) return
            if (!result.ok || !result.body?.ok) {
              setState({ loading: false, books: [], error: errorText(result) })
              return
            }
            setState({ loading: false, books: result.body.books ?? [], error: null })
          })
          .catch((error) => {
            if (!cancelled) setState({ loading: false, books: [], error: String(error) })
          })
        return () => {
          cancelled = true
        }
      }, [])

      const choose = (book) => {
        inlineStrip.read(book.id)
      }

      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          inlineStrip.hide()
        }
      }

      const current = inlineStrip.selectedId()
      return h(
        'div',
        { className: 'dnv-pick', style: INLINE_PICK_STYLE, onKeyDown, tabIndex: 0 },
        state.loading ? h('div', { className: 'dnv-pickHint' }, t('loading')) : null,
        !state.loading && state.error ? h('div', { className: 'dnv-pickHint' }, state.error) : null,
        !state.loading && !state.error && state.books.length === 0
          ? h('div', { className: 'dnv-pickHint' }, t('inlineEmpty'))
          : null,
        state.books.map((book) =>
          h(
            'button',
            {
              key: book.id,
              type: 'button',
              className: `dnv-pickRow${book.id === current ? ' dnv-pickRow-on' : ''}`,
              onClick: () => choose(book),
            },
            h('span', { className: 'dnv-pickTitle' }, book.title),
            h(
              'span',
              { className: 'dnv-pickMeta' },
              Number(book.progress?.chapterIndex) > 0 || Number(book.progress?.percent) > 0
                ? fill(t('progressAt'), { chapter: Number(book.progress?.chapterIndex ?? 0) + 1 })
                : t('unread'),
            ),
          ),
        ),
      )
    }

    /** The dock entry: picker, or prose, or nothing. */
    function InlineDock(props) {
      const [mode, setMode] = React.useState(() => inlineStrip.mode())
      React.useEffect(() => inlineStrip.subscribe(setMode), [])
      if (mode === 'picker') return h(InlinePicker, { t: props.t })
      if (mode === 'reading') {
        return inlineStrip.selectedId() ? h(InlineStrip, { t: props.t }) : h(InlinePicker, { t: props.t })
      }
      return null
    }

    /**
     * What the sidebar button mounts, but only as a safety net: the icon itself
     * stops the click before the shell selects a panel. If the key is ever
     * selected anyway (keyboard activation), hide the strip when it is open,
     * otherwise open the full shelf, and hand the centre column back.
     */
    function InlineToggle() {
      const done = React.useRef(false)
      React.useEffect(() => {
        if (done.current) return
        done.current = true
        if (inlineStrip.isVisible()) {
          inlineStrip.hide()
          navigateToPanel(null)
          return
        }
        navigateToPanel(FULL_PANEL_KEY)
      }, [])
      return null
    }

    /* ---------------------------------------------------------------- icons -- */

    /** Open-book glyph; inherits `currentColor` from the sidebar button. */
    function NovelsIcon({ size = 16, active = false }) {
      const strokeWidth = active ? 1.9 : 1.6
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true', focusable: 'false', display: 'block' },
        h('path', {
          d: 'M12 6.6C10.5 5.2 8.4 4.5 5.9 4.5H4.5v13.6h1.9c2.4 0 4.4.6 5.6 1.7',
          stroke: 'currentColor',
          strokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M12 6.6c1.5-1.4 3.6-2.1 6.1-2.1h1.4v13.6h-1.9c-2.4 0-4.4.6-5.6 1.7',
          stroke: 'currentColor',
          strokeWidth,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M12 6.6v13.2', stroke: 'currentColor', strokeWidth, strokeLinecap: 'round' }),
      )
    }

    /* ----------------------------------------------------------------- CSS -- */

    const CSS = `
.dnv-root{height:100%;min-height:0;flex:1 1 auto;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.dnv-head{display:flex;align-items:center;gap:10px;padding:14px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);min-height:28px}
.dnv-title{font-size:15px;font-weight:600;letter-spacing:.01em}
.dnv-sub{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dnv-grow{flex:1;min-width:0}
.dnv-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:7px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer;line-height:1.5;white-space:nowrap}
.dnv-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dnv-btn:disabled{opacity:.55;cursor:default}
.dnv-btn-ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary)}
.dnv-btn-ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dnv-body{flex:1;min-height:0;overflow:auto;padding:18px 20px 28px}
.dnv-body-drop{outline:2px dashed var(--dsw-alias-border-l2);outline-offset:-10px;background:var(--dsw-alias-bg-layer-1)}
.dnv-empty{max-width:640px;margin:8vh auto 0;text-align:center;border:1px dashed var(--dsw-alias-border-l2);border-radius:14px;padding:34px 28px;background:var(--dsw-alias-bg-layer-1)}
.dnv-emptyTitle{font-size:15px;font-weight:600;margin:0 0 8px}
.dnv-emptyHint{font-size:12.5px;line-height:1.75;color:var(--dsw-alias-label-secondary);margin:0 0 18px}
.dnv-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px;max-width:1180px}
.dnv-book{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:13px 14px;min-width:0}
.dnv-book:hover{border-color:var(--dsw-alias-border-l2)}
.dnv-bookTitle{font-size:13.5px;font-weight:600;line-height:1.45;margin:0;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.dnv-meta{display:flex;flex-wrap:wrap;gap:6px 10px;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.dnv-tag{border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:0 7px;line-height:1.7}
.dnv-bookFoot{display:flex;align-items:center;gap:8px;margin-top:auto}
.dnv-storage{display:flex;align-items:center;gap:8px;padding:8px 20px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:11.5px;color:var(--dsw-alias-label-tertiary);min-height:30px}
.dnv-storageLabel{flex:none;color:var(--dsw-alias-label-tertiary)}
.dnv-storagePath{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-alias-font-mono,ui-monospace,monospace);font-size:11px;color:var(--dsw-alias-label-secondary);direction:rtl;text-align:left}
.dnv-storageBtn{flex:none}
.dnv-link{appearance:none;border:0;background:none;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;padding:2px 0;text-decoration:underline;text-underline-offset:3px}
.dnv-status{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);padding:6px 0}
.dnv-err{color:var(--dsw-alias-state-error-primary)}
.dnv-ok{color:var(--dsw-alias-state-success-primary)}
.dnv-reader{flex:1;min-height:0;display:flex;flex-direction:column}
.dnv-readerHead{display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);min-height:30px}
.dnv-readerTitle{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnv-readerSub{font-size:11.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dnv-readerBody{flex:1;min-height:0;overflow:auto;outline:none;padding:26px 20px 48px;scroll-behavior:auto;scrollbar-gutter:stable;overscroll-behavior:contain}
.dnv-page{max-width:var(--dnv-measure,720px);margin:0 auto}
.dnv-chapterTitle{font-size:1.28em;font-weight:400;margin:0 0 .9em;line-height:1.5}
.dnv-text{white-space:pre-wrap;word-break:break-word;margin:0;font-family:inherit;font-weight:400}
.dnv-readerFoot{display:flex;align-items:center;gap:8px;padding:10px 16px;border-top:1px solid var(--dsw-alias-border-l1)}
.dnv-footHint{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnv-progressLine{flex:none;height:2px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.dnv-progressLineFill{height:100%;background:var(--dsw-alias-label-tertiary)}
.dnv-toc{border-bottom:1px solid var(--dsw-alias-border-l1);max-height:38%;overflow:auto;padding:8px 12px;background:var(--dsw-alias-bg-layer-1)}
.dnv-tocItem{appearance:none;display:block;width:100%;text-align:left;border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;line-height:1.5;padding:5px 8px;border-radius:6px;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnv-tocItem:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dnv-tocItem[data-active="true"]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dnv-toolbar{display:flex;align-items:center;gap:4px}
.dnv-size{font-size:11.5px;color:var(--dsw-alias-label-tertiary);min-width:34px;text-align:center}
.dnv-bookTitleRow{display:flex;align-items:center;gap:6px;min-width:0}
.dnv-bookTitleRow .dnv-bookTitle{flex:1;min-width:0}
.dnv-renameBtn{flex:none;visibility:hidden}
.dnv-book:hover .dnv-renameBtn,.dnv-renameBtn:focus-visible{visibility:visible}
.dnv-input{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border-radius:6px;padding:3px 7px;font:inherit;font-size:12.5px;min-width:0;flex:1}
.dnv-input:focus{outline:1px solid var(--dsw-alias-border-l2);outline-offset:0}
.dnv-bookProgress{display:flex;align-items:center;gap:8px;min-width:0}
.dnv-progress{flex:1;height:3px;min-width:40px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.dnv-progressFill{height:100%;background:var(--dsw-alias-label-tertiary);border-radius:999px}
.dnv-progressLabel{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dnv-tocGrouped{display:flex;flex-direction:column;gap:2px}
.dnv-tocSection{display:flex;flex-direction:column;gap:1px}
.dnv-tocGroupHead{appearance:none;display:flex;width:100%;text-align:left;border:0;background:none;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11.5px;line-height:1.5;padding:5px 8px;border-radius:6px;cursor:pointer;letter-spacing:.02em}
.dnv-tocGroupHead:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dnv-tocGroupHead[data-active="true"]{color:var(--dsw-alias-label-secondary)}
.dnv-tocSection .dnv-tocItem{padding-left:18px}
.dnv-marks{border-bottom:1px solid var(--dsw-alias-border-l1);max-height:38%;overflow:auto;padding:6px 12px 8px;background:var(--dsw-alias-bg-layer-1)}
.dnv-markHead{display:flex;align-items:center;gap:8px;padding:2px 4px 6px}
.dnv-markHint{flex:1;min-width:0;font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnv-markEmpty{font-size:12px;color:var(--dsw-alias-label-tertiary);padding:6px 8px}
.dnv-markRow{display:flex;align-items:center;gap:2px}
.dnv-markItem{appearance:none;display:flex;align-items:baseline;gap:8px;flex:1;min-width:0;text-align:left;border:0;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;line-height:1.5;padding:4px 8px;border-radius:6px;cursor:pointer}
.dnv-markItem:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dnv-markChapter{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dnv-markText{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnv-tocHead{display:flex;align-items:center;gap:6px;padding:2px 4px 6px}
.dnv-tocHint{flex:1;min-width:0;font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnv-tocRow{display:flex;align-items:center;gap:2px}
.dnv-tocRow .dnv-tocItem{flex:1;min-width:0}
.dnv-tocTools{display:flex;flex:none;gap:1px}
.dnv-tocEdit{flex:1;min-width:0;font-size:12.5px;padding:3px 6px}
.dnv-iconBtn{appearance:none;border:0;background:none;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:1;padding:3px 5px;border-radius:4px;cursor:pointer}
.dnv-iconBtn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dnv-markBtn[aria-pressed="true"]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
        .dnv-inlineToggle[aria-pressed="true"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover)}
.dnv-iconHit{display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
.dnv-inlineWrap{position:relative;width:100%}
.dnv-inlineCore{position:relative;width:100%}
.dnv-inline{position:relative;font:inherit;line-height:1.7;color:var(--dsw-alias-label-primary);cursor:text;outline:none;user-select:text;overflow-y:auto;overflow-x:hidden;scrollbar-width:none;overscroll-behavior:contain}
.dnv-inline::-webkit-scrollbar{width:0;height:0;display:none}
.dnv-inlineText{white-space:pre-wrap;word-break:break-word;font-family:inherit;font-weight:400}
.dnv-inlineExpand{position:absolute;top:0;right:4px;appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1;padding:3px 4px;border-radius:4px;cursor:pointer;opacity:0}
.dnv-inlineWrap:hover .dnv-inlineExpand,.dnv-inlineExpand:focus-visible{opacity:.65}
.dnv-inline:focus{outline:none}
.dnv-inlineLines{position:absolute;top:0;right:48px;display:flex;gap:1px;padding:1px 2px;border:1px solid var(--dsw-alias-border-l1);border-radius:5px;background:var(--dsw-alias-bg-layer-2);opacity:0;pointer-events:none;transition:opacity .12s ease;z-index:2}
.dnv-inlineWrap:hover .dnv-inlineLines{opacity:1;pointer-events:auto}
.dnv-lineBtn{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:10.5px;line-height:1;min-width:14px;height:15px;padding:0 2px;border-radius:3px;cursor:pointer}
.dnv-lineBtn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dnv-lineBtn-on{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dnv-inlineListen{position:absolute;top:0;right:26px;appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;line-height:1;min-width:16px;height:16px;padding:0 3px;border-radius:4px;cursor:pointer;opacity:.55;z-index:1}
.dnv-inlineListen:hover,.dnv-inlineListen:focus-visible{opacity:1;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dnv-inlineListen-on{color:var(--dsw-alias-label-primary);opacity:1}
.dnv-ttsFloat{position:fixed;right:20px;bottom:104px;z-index:30;width:320px;max-width:calc(100vw - 16px);box-sizing:border-box;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;box-shadow:0 6px 22px rgba(0,0,0,.16);color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.5;pointer-events:auto;user-select:none;-webkit-app-region:no-drag;app-region:no-drag}
.dnv-ttsFloatHead{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px 0 10px;cursor:grab;touch-action:none}
.dnv-ttsFloatHead:active{cursor:grabbing}
.dnv-ttsFloatGrip{flex:none;font-size:13px;line-height:1;color:var(--dsw-alias-label-tertiary);opacity:.7}
.dnv-ttsFloatHead .dnv-btn{padding:0 6px;line-height:18px;font-size:12px}
.dnv-ttsFloatText{padding:2px 10px 6px;white-space:pre-wrap;word-break:break-word;user-select:text}
.dnv-ttsFloatErr{color:var(--dsw-alias-label-error,var(--dsw-alias-label-primary))}
.dnv-ttsFloatFoot{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:4px 10px 8px}
.dnv-ttsFloatFoot .dnv-btn{padding:2px 8px}
.dnv-ttsFloat-min{display:flex;align-items:center;gap:4px;width:auto;padding:4px 6px;border-radius:999px;cursor:grab;touch-action:none}
.dnv-ttsFloat-min .dnv-btn{padding:2px 8px}
.dnv-pick{max-width:720px;max-height:190px;margin:0 auto;padding:4px 16px 6px;overflow-y:auto;display:flex;flex-direction:column;gap:1px;outline:none}
.dnv-pickRow{appearance:none;display:flex;align-items:baseline;gap:10px;width:100%;text-align:left;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;line-height:1.6;padding:4px 8px;border-radius:5px;cursor:pointer}
.dnv-pickRow:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dnv-pickRow-on{color:var(--dsw-alias-label-primary)}
.dnv-pickTitle{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnv-pickMeta{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dnv-pickHint{font-size:12px;color:var(--dsw-alias-label-tertiary);padding:4px 8px}
.dnv-categorySelect{flex:none;max-width:96px;font-size:11.5px;padding:1px 4px}
.dnv-voiceSelect{flex:none;max-width:140px;font-size:11.5px;padding:2px 4px}
.dnv-ttsBtn{flex:none}
.dnv-sourceBox{display:flex;flex-direction:column;gap:8px;margin-bottom:14px;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px}
.dnv-sourceTextarea{min-height:96px;resize:vertical;font-family:var(--dsw-alias-font-mono,ui-monospace,monospace);font-size:11.5px;line-height:1.5}
.dnv-sourceActions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.dnv-sourceList{display:flex;flex-direction:column;gap:4px;margin-bottom:14px}
.dnv-sourceRow{display:flex;align-items:center;gap:8px;min-width:0;padding:4px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12.5px}
.dnv-sourceName{flex:none;max-width:38%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dnv-sourceUrl{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-alias-font-mono,ui-monospace,monospace)}
.dnv-pager{display:flex;align-items:center;justify-content:center;gap:10px;margin:4px 0 14px;font-size:12.5px}
.dnv-pagerInfo{color:var(--dsw-alias-label-secondary)}
.dnv-sourceSearch{display:flex;gap:8px;margin:14px 0 8px}
.dnv-resultGroup{display:flex;flex-direction:column;gap:2px;margin-bottom:12px}
.dnv-resultGroupHead{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);padding:4px 0}
.dnv-result{display:flex;align-items:flex-start;gap:10px;padding:5px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dnv-resultInfo{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.dnv-resultTitle{font-size:13px;color:var(--dsw-alias-label-primary)}
.dnv-resultMeta{font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.dnv-resultIntro{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dnv-status.dnv-err{color:var(--dsw-alias-label-error,var(--dsw-alias-label-primary))}
.dnv-tabs{display:flex;align-items:center;gap:2px;padding:6px 14px 0;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.dnv-tab{appearance:none;border:0;border-bottom:2px solid transparent;background:none;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12.5px;padding:6px 10px 7px;cursor:pointer;margin-bottom:-1px}
.dnv-tab:hover{color:var(--dsw-alias-label-primary)}
.dnv-tab-on{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-label-primary);font-weight:600}
.dnv-view{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}
.dnv-view>.dnv-root{flex:1 1 auto;height:auto;min-height:0}
.dnv-filters{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
.dnv-filterBtn{font-size:11.5px;padding:2px 9px}
.dnv-filterOn{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dnv-exploreHint{font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary);margin:0 0 14px}
.dnv-exploreCats{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}
.dnv-exploreCat{font-size:12.5px;padding:6px 16px}
.dnv-exploreSummary{font-size:12.5px;color:var(--dsw-alias-label-secondary);margin-bottom:10px}
.dnv-exploreResults{display:flex;flex-direction:column;gap:10px}
.dnv-exploreBook{appearance:none;display:flex;flex-direction:column;gap:2px;width:100%;text-align:left;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;padding:6px 10px;cursor:pointer}
.dnv-exploreBook:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2)}
.dnv-exploreBook:disabled{opacity:.6;cursor:default}
.dnv-exploreBookName{font-size:13px;font-weight:500}
.dnv-exploreBookMeta{font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.dnv-batchBar{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.dnv-batchCount{flex:none}
.dnv-selectWrap{display:inline-flex;align-items:center;gap:4px;flex:none;cursor:pointer}
.dnv-selectBox{margin:0;cursor:pointer}
.dnv-book-selected{border-color:var(--dsw-alias-border-l2);outline:1px solid var(--dsw-alias-border-l2)}
@media (prefers-reduced-motion: reduce){
  .dnv-root *{transition:none !important;animation:none !important}
}
`

    const CSS_TAG = 'dsh-novels/panel.css'

    /**
     * Install the stylesheet once, in the document head.
     *
     * It used to be a <style> element rendered inside the shelf's own tree,
     * which meant every rule disappeared the moment the shelf unmounted for the
     * reader: no flex column, no bounded height, no overflow, no scrolling.
     * Keeping it in the head makes it independent of whichever view is mounted.
     */
    function ensureStyles() {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false
      const head = document.head
      if (!head || typeof head.appendChild !== 'function') return false
      const selector = `style[data-plugin-css="${CSS_TAG}"]`
      if (typeof document.querySelector === 'function') {
        const existing = document.querySelector(selector)
        if (existing) {
          /* A style tag left over from an older bundle would otherwise keep
             the sheet's first version forever: every later rule would be
             silently missing. Rewrite it whenever the text differs. */
          if (existing.textContent !== CSS) existing.textContent = CSS
          return true
        }
      }
      const tag = document.createElement('style')
      tag.setAttribute('data-plugin-css', CSS_TAG)
      tag.textContent = CSS
      head.appendChild(tag)
      return true
    }

    /* --------------------------------------------------------------- shelf -- */

    function BookCard({ book, t, onOpen, onDelete, onRename, onReveal, onCategory, busy, selectable, selected, onSelect }) {
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const progress = book.progress ?? null
      const percent = progress && Number(progress.percent) > 0 ? Math.min(100, Math.round(progress.percent * 100)) : 0
      const chapterNumber = progress ? Math.trunc(Number(progress.chapterIndex) || 0) + 1 : 0
      const started = percent > 0 || chapterNumber > 1

      const commitRename = () => {
        const next = draft.trim()
        setEditing(false)
        if (!next || next === (book.title ?? '')) return
        onRename(book, next)
      }

      return h(
        'article',
        { className: `dnv-book${selected ? ' dnv-book-selected' : ''}` },
        selectable
          ? h(
              'label',
              { className: 'dnv-selectWrap', title: t('batchSelectBook') },
              h('input', {
                type: 'checkbox',
                className: 'dnv-selectBox',
                checked: selected === true,
                'aria-label': t('batchSelectBook'),
                onChange: () => onSelect(book),
              }),
            )
          : null,
        editing
          ? h(
              'div',
              { className: 'dnv-bookTitleRow' },
              h('input', {
                className: 'dnv-input',
                value: draft,
                placeholder: t('renamePlaceholder'),
                onChange: (event) => setDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitRename()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    if (typeof event.stopPropagation === 'function') event.stopPropagation()
                    setEditing(false)
                  }
                },
              }),
              h('button', { type: 'button', className: 'dnv-btn', onClick: commitRename }, t('renameSave')),
              h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: () => setEditing(false) }, t('renameCancel')),
            )
          : h(
              'div',
              { className: 'dnv-bookTitleRow' },
              h('h3', { className: 'dnv-bookTitle', title: book.title }, book.title || '未命名'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dnv-btn dnv-btn-ghost dnv-renameBtn',
                  disabled: busy,
                  onClick: () => {
                    setDraft(book.title ?? '')
                    setEditing(true)
                  },
                },
                t('rename'),
              ),
            ),
        h(
          'div',
          { className: 'dnv-meta' },
          book.remote
            ? h('span', { className: 'dnv-tag dnv-remoteTag' }, t('remoteTag'))
            : h('span', null, `${formatCount(book.chapters ?? book.chapterCount)} ${t('chapters')}`),
          book.remote ? null : h('span', null, `${formatCount(book.chars)} ${t('chars')}`),
          book.encoding && !book.remote ? h('span', { className: 'dnv-tag' }, book.encoding) : null,
          percent > 0 ? h('span', { className: 'dnv-tag' }, `${percent}%`) : null,
          h(
            'select',
            {
              className: 'dnv-input dnv-categorySelect',
              value: book.category ?? '',
              title: t('category'),
              'aria-label': t('category'),
              onChange: (event) => {
                if (typeof onCategory === 'function') onCategory(book, event.target.value)
              },
            },
            [
              h('option', { key: '', value: '' }, t('category')),
              ...BOOK_CATEGORIES.map((name) => h('option', { key: name, value: name }, name)),
            ],
          ),
        ),
        h(
          'div',
          { className: 'dnv-bookProgress' },
          h(
            'div',
            { className: 'dnv-progress' },
            h('div', { className: 'dnv-progressFill', style: { width: `${percent}%` } }),
          ),
          h(
            'span',
            { className: 'dnv-progressLabel' },
            started ? fill(t('progressAt'), { chapter: chapterNumber }) : t('unread'),
          ),
        ),
        h(
          'div',
          { className: 'dnv-bookFoot' },
          h('button', { type: 'button', className: 'dnv-link', onClick: () => onOpen(book) }, t('open')),
          h('span', { className: 'dnv-grow' }),
          book.remote
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  className: 'dnv-btn dnv-btn-ghost dnv-revealBtn',
                  title: book.filePath ? `${t('revealHint')}: ${book.filePath}` : t('revealHint'),
                  disabled: busy,
                  onClick: () => onReveal(book),
                },
                t('reveal'),
              ),
          h(
            'button',
            { type: 'button', className: 'dnv-btn dnv-btn-ghost', disabled: busy, onClick: () => onDelete(book) },
            t('remove'),
          ),
        ),
      )
    }

    function Shelf({ t, state, onUpload, onOpen, onDelete, onRename, onReveal, onRevealDir, onRefresh, onInlineMode, onSources, onCategory, onDeleteMany, busyBookId }) {
      const [dragDepth, setDragDepth] = React.useState(0)
      const [filter, setFilter] = React.useState('')
      const [selecting, setSelecting] = React.useState(false)
      const [selected, setSelected] = React.useState([])
      const [deleting, setDeleting] = React.useState(false)
      const inputRef = React.useRef(null)

      const pick = () => inputRef.current?.click()
      const onPicked = (event) => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file) onUpload(file)
      }

      const dropHandlers = {
        onDragEnter: (event) => {
          event.preventDefault()
          setDragDepth((depth) => depth + 1)
        },
        onDragOver: (event) => {
          event.preventDefault()
        },
        onDragLeave: (event) => {
          event.preventDefault()
          setDragDepth((depth) => Math.max(0, depth - 1))
        },
        onDrop: (event) => {
          event.preventDefault()
          setDragDepth(0)
          const file = event.dataTransfer?.files?.[0]
          if (file) onUpload(file)
        },
      }

      const books = state.books ?? []
      const categories = BOOK_CATEGORIES.filter((name) => books.some((book) => book.category === name))
      const activeCategory = categories.includes(filter) ? filter : ''
      const visibleBooks = activeCategory ? books.filter((book) => book.category === activeCategory) : books
      const dropping = dragDepth > 0
      const inlineMode = state.prefs?.inlineMode === true
      const selectedIds = selected.filter((id) => books.some((book) => book.id === id))
      const selectedSet = new Set(selectedIds)
      const allVisibleSelected = visibleBooks.length > 0 && visibleBooks.every((book) => selectedSet.has(book.id))
      const toggleSelect = (book) =>
        setSelected((ids) => (ids.includes(book.id) ? ids.filter((id) => id !== book.id) : [...ids, book.id]))
      const toggleAllVisible = () =>
        setSelected((ids) =>
          allVisibleSelected
            ? ids.filter((id) => !visibleBooks.some((book) => book.id === id))
            : [...new Set([...ids, ...visibleBooks.map((book) => book.id)])],
        )
      const exitSelect = () => {
        setSelecting(false)
        setSelected([])
      }
      const removeSelected = async () => {
        if (deleting || typeof onDeleteMany !== 'function') return
        const targets = books.filter((book) => selectedSet.has(book.id))
        if (!targets.length) return
        setDeleting(true)
        try {
          const outcome = await onDeleteMany(targets)
          if (!outcome || outcome.cancelled) return
          if (outcome.failedIds.length === 0) {
            setSelecting(false)
            setSelected([])
          } else setSelected(outcome.failedIds)
        } finally {
          setDeleting(false)
        }
      }

      return h(
        'div',
        { className: 'dnv-root' },
        h(
          'header',
          { className: 'dnv-head' },
          h('span', { className: 'dnv-title' }, t('panelTitle')),
          h('span', { className: 'dnv-sub' }, `${books.length} ${t('books')}`),
          h('span', { className: 'dnv-grow' }),
          h(
            'button',
            {
              type: 'button',
              className: 'dnv-btn dnv-btn-ghost dnv-inlineToggle',
              title: t('inlineModeHint'),
              'aria-pressed': inlineMode ? 'true' : 'false',
              onClick: () => onInlineMode(!inlineMode),
            },
            `${inlineMode ? '◉' : '○'} ${t('inlineMode')}`,
          ),
          h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost dnv-sourcesBtn', onClick: onSources }, `⛁ ${t('sources')}`),
          h(
            'button',
            {
              type: 'button',
              className: 'dnv-btn dnv-btn-ghost dnv-batchToggle',
              'aria-pressed': selecting ? 'true' : 'false',
              onClick: selecting ? exitSelect : () => setSelecting(true),
            },
            selecting ? t('batchDone') : t('batchDelete'),
          ),
          state.busy === 'upload' || state.busy === 'parse'
            ? h(
                'span',
                { className: 'dnv-status' },
                state.busy === 'parse'
                  ? t('epubParsing')
                  : state.uploadPercent === null || state.uploadPercent === undefined
                    ? t('uploading')
                    : fill(t('uploadingPercent'), { percent: state.uploadPercent }),
              )
            : h('button', { type: 'button', className: 'dnv-btn', onClick: pick }, t('upload')),
          h('input', {
            key: 'file',
            ref: inputRef,
            type: 'file',
            accept: '.txt,.epub,text/plain,application/epub+zip',
            style: { display: 'none' },
            onChange: onPicked,
          }),
        ),
        h(
          'div',
          { className: 'dnv-storage' },
          h('span', { className: 'dnv-storageLabel' }, t('storageAt')),
          h('code', { className: 'dnv-storagePath', title: state.dataDir ?? '' }, state.dataDir ?? '—'),
          h(
            'button',
            {
              type: 'button',
              className: 'dnv-btn dnv-btn-ghost dnv-storageBtn',
              title: t('storageHint'),
              onClick: onRevealDir,
            },
            t('revealDir'),
          ),
        ),
        h(
          'div',
          { className: `dnv-body${dropping ? ' dnv-body-drop' : ''}`, ...dropHandlers },
          state.error
            ? h(
                'div',
                { className: 'dnv-status dnv-err' },
                `${t('importFailed')}: ${state.error} `,
                h('button', { type: 'button', className: 'dnv-link', onClick: onRefresh }, t('retry')),
              )
            : null,
          dropping ? h('div', { className: 'dnv-status dnv-ok' }, t('dropHere')) : null,
          categories.length
            ? h(
                'div',
                { className: 'dnv-filters' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: `dnv-btn dnv-filterBtn${activeCategory === '' ? ' dnv-filterOn' : ''}`,
                    onClick: () => setFilter(''),
                  },
                  t('filterAll'),
                ),
                categories.map((name) =>
                  h(
                    'button',
                    {
                      key: name,
                      type: 'button',
                      className: `dnv-btn dnv-filterBtn${activeCategory === name ? ' dnv-filterOn' : ''}`,
                      onClick: () => setFilter(name),
                    },
                    name,
                  ),
                ),
              )
            : null,
          selecting
            ? h(
                'div',
                { className: 'dnv-batchBar' },
                h('span', { className: 'dnv-batchCount' }, fill(t('batchSelected'), { n: selectedIds.length })),
                h(
                  'button',
                  { type: 'button', className: 'dnv-btn dnv-batchAll', onClick: toggleAllVisible },
                  allVisibleSelected ? t('batchSelectNone') : t('batchSelectAll'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dnv-btn dnv-batchDeleteBtn',
                    disabled: selectedIds.length === 0 || deleting,
                    onClick: removeSelected,
                  },
                  deleting ? t('batchDeleting') : t('batchDeleteGo'),
                ),
              )
            : null,
          state.loading && !books.length
            ? h('div', { className: 'dnv-status' }, t('loading'))
            : !books.length
              ? h(
                  'div',
                  { className: 'dnv-empty' },
                  h('p', { className: 'dnv-emptyTitle' }, t('empty')),
                  h('p', { className: 'dnv-emptyHint' }, t('emptyHint')),
                  h('button', { type: 'button', className: 'dnv-btn', onClick: pick }, t('upload')),
                )
              : h(
                  'div',
                  { className: 'dnv-grid' },
                  visibleBooks.map((book) =>
                    h(BookCard, {
                      key: book.id,
                      book,
                      t,
                      busy: busyBookId === book.id,
                      onOpen,
                      onDelete,
                      onRename,
                      onReveal,
                      onCategory,
                      selectable: selecting,
                      selected: selectedSet.has(book.id),
                      onSelect: toggleSelect,
                    }),
                  ),
                ),
          state.notice ? h('div', { className: 'dnv-status dnv-ok' }, state.notice) : null,
        ),
      )
    }

    /* -------------------------------------------------------------- reader -- */

    function Reader({
      t,
      book,
      chapters,
      text,
      loading,
      error,
      prefs,
      onBack,
      onRetry,
      onProgress,
      onPrefsChange,
      onAddBookmark,
      onDeleteBookmark,
      onChaptersChange,
    }) {
      // Do not clamp against `chapters` here: the panel mounts the reader before
      // its fetches resolve, so the table is still empty on the first render.
      const initial = Math.max(0, book?.progress?.chapterIndex ?? 0)
      const [index, setIndex] = React.useState(initial)
      const [tocOpen, setTocOpen] = React.useState(false)
      /* Last confirmed values, not the defaults: after a workspace switch the
         panel remounts before the host answers, and starting at 18px made the
         page flash larger for a frame. */
      const knownPrefs = prefs ?? recallPrefs()
      const knownType = novelType(knownPrefs)
      const [fontSize, setFontSize] = React.useState(knownType.fontSize)
      const [lineHeight, setLineHeight] = React.useState(knownType.lineHeight)
      const [measure, setMeasure] = React.useState(Math.min(MAX_MEASURE, Math.max(MIN_MEASURE, knownPrefs?.measure ?? 720)))
      /** Fraction of the whole book read so far, for the strip under the footer. */
      const [readPercent, setReadPercent] = React.useState(0)
      const [marksOpen, setMarksOpen] = React.useState(false)
      const [editToc, setEditToc] = React.useState(false)
      /** `{index, title}` while one chapter title is being typed. */
      const [editing, setEditing] = React.useState(null)
      const marks = Array.isArray(book?.bookmarks) ? book.bookmarks : []
      const bodyRef = React.useRef(null)
      const rootRef = React.useRef(null)
      const restoredRef = React.useRef(false)
      const previousIndex = React.useRef(initial)
      const savedPrefs = React.useRef({
        fontSize: knownType.fontSize,
        lineHeight: knownType.lineHeight,
        measure: knownPrefs?.measure ?? 720,
      })
      const progressTimer = React.useRef(null)
      const latest = React.useRef({ index: initial, fraction: 0 })
      /** True while the saved position came from speech (not from scrolling). */
      const listening = React.useRef(false)
      /** `{chapter, fraction}` waiting for its chapter body to be rendered. */
      const pendingRestore = React.useRef(null)

      const rangeOf = (chapter) => {
        const start = chapters[chapter]?.start ?? 0
        const end = chapter + 1 < chapters.length ? chapters[chapter + 1].start : typeof text === 'string' ? text.length : start
        return [start, Math.max(start + 1, end)]
      }

      // Reading position travels as (chapter, fraction inside it): the fraction
      // survives different font sizes, the offsetChars field is only for display.
      const emitProgress = (chapter, fraction) => {
        if (typeof onProgress !== 'function') return
        const clamped = Math.min(Math.max(fraction, 0), 1)
        latest.current = { index: chapter, fraction: clamped }
        const [start, end] = rangeOf(chapter)
        const offsetChars = Math.round(start + clamped * (end - start))
        const percent = chapters.length ? Math.min(1, (chapter + clamped) / chapters.length) : 0
        onProgress({ chapterIndex: chapter, offsetChars, percent })
      }

      const currentFraction = () => {
        const node = bodyRef.current
        if (!node) return 0
        const span = node.scrollHeight - node.clientHeight
        return span > 0 ? Math.min(1, Math.max(0, node.scrollTop / span)) : 0
      }

      const flushProgress = () => {
        const fraction = listening.current ? latest.current.fraction : currentFraction()
        if (chapters.length > 0) {
          setReadPercent(Math.min(1, (latest.current.index + fraction) / chapters.length))
        }
        emitProgress(latest.current.index, fraction)
      }

      // A saved position is restored once, but only when both the chapter table
      // and the body are here. Applying it earlier would clamp the chapter to
      // the empty table (i.e. to the first chapter) and leave it there.
      React.useEffect(() => {
        if (restoredRef.current) return
        if (!chapters.length || typeof text !== 'string') return
        restoredRef.current = true
        const saved = book?.progress ?? {}
        const chapter = Math.min(Math.max(saved.chapterIndex ?? 0, 0), chapters.length - 1)
        const [start, end] = rangeOf(chapter)
        const offset = Math.min(Math.max(saved.offsetChars ?? start, start), end)
        const fraction = Math.min(1, Math.max(0, (offset - start) / Math.max(1, end - start)))
        pendingRestore.current = { chapter, fraction }
        latest.current = { index: chapter, fraction }
        listening.current = false
        setIndex(chapter)
      }, [text, chapters, book])

      // Only an actual chapter change jumps back to the top; a restore already
      // knows where it wants to be, so it must not be reported as a turn.
      React.useEffect(() => {
        if (previousIndex.current === index) return
        previousIndex.current = index
        if (pendingRestore.current !== null) return
        restoredRef.current = true
        if (bodyRef.current) bodyRef.current.scrollTop = 0
        latest.current = { index, fraction: 0 }
        listening.current = false
        if (chapters.length > 0) setReadPercent(Math.min(1, index / chapters.length))
        emitProgress(index, 0)
      }, [index])

      // Reader prefs persist per profile, not per book.
      React.useEffect(() => {
        const previous = savedPrefs.current
        if (previous.fontSize === fontSize && previous.lineHeight === lineHeight && previous.measure === measure) return
        savedPrefs.current = { fontSize, lineHeight, measure }
        if (typeof onPrefsChange === 'function') onPrefsChange({ fontSize, lineHeight, measure })
      }, [fontSize, lineHeight, measure])

      React.useEffect(
        () => () => {
          if (progressTimer.current) clearTimeout(progressTimer.current)
          flushProgress()
        },
        [],
      )

      const onScroll = () => {
        listening.current = false
        if (progressTimer.current) clearTimeout(progressTimer.current)
        progressTimer.current = setTimeout(() => {
          progressTimer.current = null
          flushProgress()
        }, 700)
      }

      const total = chapters.length
      // Heading lines are painted as the page title, so the body starts after
      // them (and after any repeated copy of one). Stored tables from older
      // versions only carry `start`; both shapes go through this.
      const laid = React.useMemo(() => layoutChapters(text, chapters), [text, chapters])
      const current = laid[index] ?? { title: '', start: 0, bodyStart: 0 }
      const chapterText = React.useMemo(() => {
        if (typeof text !== 'string') return ''
        const start = Math.max(0, current.bodyStart ?? current.start ?? 0)
        const end = index + 1 < total ? Math.max(start, laid[index + 1].start) : text.length
        return text.slice(start, end).replace(/\s+$/, '')
      }, [text, laid, index, total, current.bodyStart, current.start])

      /* -------------------------------------------------------------- listen -- */

      // Where the chapter body starts inside the stored chapter range.
      const chapterStart = Math.max(0, current.bodyStart ?? current.start ?? 0)
      const ttsStartOffset = () => {
        const [start, end] = rangeOf(index)
        const fraction = listening.current ? latest.current.fraction : currentFraction()
        const absolute = start + Math.min(1, Math.max(0, fraction)) * (end - start)
        return Math.max(0, Math.min(chapterText.length, Math.round(absolute - chapterStart)))
      }

      // Same read-aloud controls in both places; the hook is called after
      // chapterText so it always sees the chapter currently on screen.
      const tts = useReadAloud({
        text: chapterText,
        book,
        prefs,
        t,
        sourceKey: book?.id ? `${book.id}#${index}` : '',
        chapterTitle: current.title ?? '',
        getStartOffset: ttsStartOffset,
      })
      const { voices: ttsVoices, state: ttsState, chosen: ttsChosen, error: ttsError } = tts

      // Listening is reading too: each spoken sentence becomes the saved
      // position, so stopping and pressing 朗读 again resumes from that sentence.
      React.useEffect(() => {
        const snap = tts.snapshot
        if (!snap || !book?.id) return
        if (snap.sourceKey !== `${book.id}#${index}`) return
        if (snap.status === 'idle' || !snap.count) return
        const [start, end] = rangeOf(index)
        const at = Math.min(end, Math.max(start, chapterStart + (snap.offset ?? 0)))
        const fraction = Math.min(1, Math.max(0, (at - start) / Math.max(1, end - start)))
        listening.current = true
        if (total > 0) setReadPercent(Math.min(1, (index + fraction) / total))
        emitProgress(index, fraction)
      }, [tts.snapshot])

      /* ---------------------------------------------------- marks and edits -- */

      const currentOffset = () => {
        const [start, end] = rangeOf(index)
        return Math.round(start + currentFraction() * (end - start))
      }

      const addMark = () => {
        if (typeof onAddBookmark !== 'function') return
        const fraction = currentFraction()
        const [start, end] = rangeOf(index)
        const offsetChars = Math.round(start + fraction * (end - start))
        // The snippet comes from the page on screen, so the list can be read
        // without reopening the chapter.
        const at = Math.floor(fraction * chapterText.length)
        const excerpt = chapterText.slice(at, at + 40).replace(/\s+/g, ' ').trim()
        const percent = total ? Math.min(1, (index + fraction) / total) : 0
        onAddBookmark({ chapterIndex: index, offsetChars, percent, excerpt })
        setMarksOpen(true)
        setTocOpen(false)
      }

      const gotoMark = (mark) => {
        if (!total) return
        const chapter = Math.min(Math.max(mark.chapterIndex ?? 0, 0), total - 1)
        const [start, end] = rangeOf(chapter)
        const offset = Math.min(Math.max(mark.offsetChars ?? start, start), end)
        const fraction = Math.min(1, Math.max(0, (offset - start) / Math.max(1, end - start)))
        pendingRestore.current = { chapter, fraction }
        latest.current = { index: chapter, fraction }
        listening.current = false
        setIndex(chapter)
        setMarksOpen(false)
      }

      const applyChapters = (next) => {
        if (typeof onChaptersChange === 'function') onChaptersChange(next)
      }

      const renameChapter = (i, title) => {
        const trimmed = String(title ?? '').trim()
        setEditing(null)
        if (!trimmed || trimmed === chapters[i]?.title) return
        applyChapters(chapters.map((chapter, k) => (k === i ? { ...chapter, title: trimmed } : chapter)))
      }

      const mergeChapter = (i) => {
        if (i <= 0) return
        setEditing(null)
        applyChapters(chapters.filter((_, k) => k !== i))
      }

      const splitHere = () => {
        const offset = currentOffset()
        const start = chapters[index]?.start ?? 0
        // Splitting at the very start of a chapter would only add an empty one.
        if (offset <= start + 1) return
        applyChapters([
          ...chapters.slice(0, index + 1),
          { title: fill(t('chapterSplitTitle'), { n: index + 2 }), start: offset },
          ...chapters.slice(index + 1),
        ])
      }

      const tocRow = (i, title) =>
        h(
          'div',
          { key: `${i}-${title}`, className: 'dnv-tocRow' },
          editing && editing.index === i
            ? h('input', {
                className: 'dnv-input dnv-tocEdit',
                value: editing.title,
                autoFocus: true,
                onChange: (event) => setEditing({ index: i, title: event.target.value }),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    renameChapter(i, editing.title)
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setEditing(null)
                  }
                },
              })
            : h(
                'button',
                {
                  type: 'button',
                  className: 'dnv-tocItem',
                  'data-active': i === index ? 'true' : 'false',
                  onClick: () => {
                    setIndex(i)
                    setTocOpen(false)
                  },
                },
                title,
              ),
          editToc
            ? h(
                'span',
                { className: 'dnv-tocTools' },
                h('button', { type: 'button', className: 'dnv-iconBtn', title: t('chapterRename'), onClick: () => setEditing({ index: i, title }) }, '✎'),
                i > 0
                  ? h('button', { type: 'button', className: 'dnv-iconBtn', title: t('chapterMerge'), onClick: () => mergeChapter(i) }, '⤒')
                  : null,
              )
            : null,
        )

      // The restore above only picks the chapter; the scroll offset can be set
      // once that chapter's body is actually in the DOM (a remount scrolls to
      // the top on its own, and a frame may be needed for the layout to settle).
      React.useEffect(() => {
        const pending = pendingRestore.current
        if (pending === null || pending.chapter !== index) return
        const node = bodyRef.current
        if (!node) return
        pendingRestore.current = null
        const apply = () => {
          const span = Math.max(0, node.scrollHeight - node.clientHeight)
          node.scrollTop = Math.round(pending.fraction * span)
        }
        apply()
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(apply)
        }
      }, [index, text, chapters])

      const go = React.useCallback(
        (delta) => {
          setIndex((value) => Math.min(Math.max(value + delta, 0), total - 1))
        },
        [total],
      )

      const scrollPage = (direction) => {
        const node = bodyRef.current
        if (!node) return
        node.scrollTop += direction * Math.max(120, node.clientHeight * 0.86)
      }

      const onKeyDown = (event) => {
        const meta = event.ctrlKey || event.metaKey
        if (meta && (event.key === '=' || event.key === '+')) {
          event.preventDefault()
          setFontSize((size) => Math.min(34, size + 1))
          return
        }
        if (meta && event.key === '-') {
          event.preventDefault()
          setFontSize((size) => Math.max(12, size - 1))
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          onBack()
          return
        }
        if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
          event.preventDefault()
          go(-1)
          return
        }
        if (event.key === 'ArrowRight' || event.key === 'PageDown') {
          event.preventDefault()
          go(1)
          return
        }
        if (event.key === 'j' || event.key === 'k') {
          event.preventDefault()
          scrollPage(event.key === 'j' ? 1 : -1)
          return
        }
        if (event.key === ' ') {
          event.preventDefault()
          scrollPage(1)
        }
      }

      // The stylesheet sizes the panel as a bounded flex column, so normally
      // nothing here has to run. If a host layout ever hands this slot an
      // auto-height box the percentage height collapses to the content height
      // and the body stops scrolling; only in that case pin a measured pixel
      // height, so the footer cannot be pushed out of the visible panel.
      const layoutEffect = React.useLayoutEffect ?? React.useEffect
      const fittedRef = React.useRef(-1)
      layoutEffect(() => {
        const node = rootRef.current
        if (!node || typeof window === 'undefined' || typeof node.getBoundingClientRect !== 'function') return undefined

        const clippingAncestor = () => {
          let el = node.parentElement
          while (el !== null && el !== document.documentElement) {
            const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null
            const clips =
              style !== null &&
              (style.overflowY === 'hidden' || style.overflowY === 'auto' || style.overflowY === 'scroll')
            if (clips && el.clientHeight > 0) return el
            el = el.parentElement
          }
          return null
        }

        const fit = (force = false) => {
          // Already bounded by the stylesheet (or pinned by an earlier pass).
          if (!force && node.style.height !== '') return
          if (!force && node.getBoundingClientRect().height >= MIN_READER_HEIGHT) return
          const own = node.getBoundingClientRect()
          const box = clippingAncestor()
          const bottom = box === null ? window.innerHeight : box.getBoundingClientRect().bottom
          const height = fittedReaderHeight(own.top, bottom, window.innerHeight)
          fittedRef.current = height
          node.style.height = `${height}px`
        }

        fit()

        // Self-heal: if the sheet is missing (stripped from head, blocked by a
        // policy, or a future refactor drops it) the reader would lose its
        // bounded column again. Detect it once per mount and apply the minimum
        // inline, then pin a measured height.
        try {
          const body = bodyRef.current
          if (body !== null && body !== undefined && typeof window.getComputedStyle === 'function') {
            if (window.getComputedStyle(body).overflowY !== 'auto') {
              ensureStyles()
              node.style.display = 'flex'
              node.style.flexDirection = 'column'
              node.style.minHeight = '0'
              body.style.flex = '1 1 auto'
              body.style.minHeight = '0'
              body.style.overflowY = 'auto'
              fit(true)
            }
          }
        } catch {
          /* the stylesheet path is primary; the fallback must never throw */
        }

        let observer = null
        if (typeof window.ResizeObserver === 'function') {
          observer = new window.ResizeObserver(() => fit())
          observer.observe(document.body)
        }
        window.addEventListener('resize', fit)
        return () => {
          if (observer !== null) observer.disconnect()
          window.removeEventListener('resize', fit)
        }
      }, [])

      const pageStyle = {
        fontSize: `${fontSize}px`,
        lineHeight: String(lineHeight),
        fontFamily: NOVEL_FONT,
        writingMode: 'horizontal-tb',
        textOrientation: 'mixed',
        '--dnv-measure': `${measure}px`,
      }

      // Long novels get a bucketed table of contents: only the bucket that
      // holds the current chapter is expanded, so a thousands-of-chapters book
      // still renders quickly.
      const tocGroups = total > TOC_GROUP_THRESHOLD ? groupChapters(chapters) : null
      const activeGroupLabel =
        tocGroups === null
          ? null
          : (tocGroups.find((group) => group.items.some((item) => item.index === index))?.label ??
            tocGroups[0]?.label ??
            null)
      const [openGroup, setOpenGroup] = React.useState(null)
      const shownGroup = openGroup === null ? activeGroupLabel : openGroup === '' ? null : openGroup

      return h(
        'div',
        { className: 'dnv-root dnv-reader', onKeyDown, tabIndex: -1, ref: rootRef },
        h(
          'header',
          { className: 'dnv-readerHead' },
          h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: onBack }, `← ${t('back')}`),
          h('span', { className: 'dnv-readerTitle', title: book?.title }, book?.title ?? ''),
          h('span', { className: 'dnv-readerSub' }, `${index + 1}/${total || 1}`),
          h('span', { className: 'dnv-grow' }),
          h(
            'div',
            { className: 'dnv-toolbar' },
            h('span', { className: 'dnv-size' }, 'A'),
            h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: () => setFontSize((s) => Math.max(12, s - 1)) }, '−'),
            h('span', { className: 'dnv-size' }, `${fontSize}`),
            h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: () => setFontSize((s) => Math.min(34, s + 1)) }, '+'),
          ),
          h(
            'div',
            { className: 'dnv-toolbar' },
            h('span', { className: 'dnv-size' }, '↕'),
            h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: () => setLineHeight((v) => Math.max(1.2, Number((v - 0.1).toFixed(1)))) }, '−'),
            h('span', { className: 'dnv-size' }, lineHeight.toFixed(1)),
            h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: () => setLineHeight((v) => Math.min(2.6, Number((v + 0.1).toFixed(1)))) }, '+'),
          ),
          h(
            'div',
            { className: 'dnv-toolbar', title: t('measure') },
            h('span', { className: 'dnv-size' }, '↔'),
            h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost dnv-measureBtn', 'data-step': '-1', onClick: () => setMeasure((v) => Math.max(MIN_MEASURE, v - MEASURE_STEP)) }, '−'),
            h('span', { className: 'dnv-size dnv-measureValue' }, `${measure}`),
            h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost dnv-measureBtn', 'data-step': '1', onClick: () => setMeasure((v) => Math.min(MAX_MEASURE, v + MEASURE_STEP)) }, '+'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dnv-btn dnv-markBtn',
              title: t('bookmarks'),
              'aria-pressed': marksOpen ? 'true' : 'false',
              onClick: () => {
                setMarksOpen((open) => !open)
                setTocOpen(false)
              },
            },
            marks.length ? `⚑ ${marks.length}` : '⚑',
          ),
          h('button', { type: 'button', className: 'dnv-btn', onClick: () => setTocOpen((open) => !open) }, tocOpen ? t('closeToc') : t('toc')),
          h(
            'select',
            {
              className: 'dnv-input dnv-voiceSelect',
              title: t('ttsHint'),
              value: prefs?.ttsVoice ?? 'auto',
              onChange: (event) => {
                if (typeof onPrefsChange === 'function') onPrefsChange({ ttsVoice: event.target.value })
              },
            },
            [
              h('option', { key: 'auto', value: 'auto' }, t('ttsVoiceAuto')),
              ...ttsVoices.map((voice) => h('option', { key: voice.id, value: voice.id }, `${voice.name} · ${voice.style}`)),
            ],
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dnv-btn dnv-ttsBtn',
              disabled: loading || !!error || !chapterText,
              title: t('ttsHint'),
              onClick: tts.toggle,
            },
            tts.canReconnect
              ? `↻ ${t('ttsReconnect')}`
              : ttsState === 'idle' ? `♪ ${t('tts')}` : `■ ${t('ttsStop')}`,
          ),
        ),
        marksOpen
          ? h(
              'nav',
              { className: 'dnv-marks' },
              h(
                'div',
                { className: 'dnv-markHead' },
                h('span', { className: 'dnv-markHint' }, t('bookmarkHint')),
                h('button', { type: 'button', className: 'dnv-btn dnv-markAdd', onClick: addMark }, t('bookmarkAdd')),
              ),
              marks.length === 0
                ? h('div', { className: 'dnv-markEmpty' }, t('bookmarkNone'))
                : marks.map((mark) =>
                    h(
                      'div',
                      { key: mark.id, className: 'dnv-markRow' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dnv-markItem',
                          title: mark.excerpt || t('bookmarkHere'),
                          onClick: () => gotoMark(mark),
                        },
                        h('span', { className: 'dnv-markChapter' }, fill(t('markChapter'), { n: (mark.chapterIndex ?? 0) + 1 })),
                        h('span', { className: 'dnv-markText' }, mark.excerpt || t('bookmarkHere')),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dnv-iconBtn',
                          title: t('remove'),
                          onClick: () => {
                            if (typeof onDeleteBookmark === 'function') onDeleteBookmark(mark.id)
                          },
                        },
                        '×',
                      ),
                    ),
                  ),
            )
          : null,
        tocOpen
          ? h(
              'nav',
              { className: tocGroups === null ? 'dnv-toc' : 'dnv-toc dnv-tocGrouped' },
              h(
                'div',
                { className: 'dnv-tocHead' },
                h('span', { className: 'dnv-tocHint' }, editToc ? t('chapterEditHint') : ''),
                editToc
                  ? h('button', { type: 'button', className: 'dnv-btn dnv-chapterSplit', onClick: splitHere, title: t('chapterSplit') }, t('chapterSplit'))
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dnv-btn dnv-chaptersEdit',
                    onClick: () => {
                      setEditToc((open) => !open)
                      setEditing(null)
                    },
                  },
                  editToc ? t('chaptersDone') : t('chaptersEdit'),
                ),
              ),
              tocGroups === null
                ? chapters.map((chapter, i) => tocRow(i, chapter.title))
                : tocGroups.map((group) =>
                    h(
                      'div',
                      { className: 'dnv-tocSection', key: group.label },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dnv-tocGroupHead',
                          'data-active': group.label === activeGroupLabel ? 'true' : 'false',
                          'data-group': group.label,
                          onClick: () => setOpenGroup((open) => (open === group.label ? '' : group.label)),
                        },
                        `${group.label} · ${fill(t('tocGroup'), { count: group.items.length })}`,
                      ),
                      group.label === shownGroup ? group.items.map((item) => tocRow(item.index, item.title)) : null,
                    ),
                  ),
            )
          : null,
        h(
          'div',
          { className: 'dnv-readerBody', ref: bodyRef, tabIndex: 0, onScroll },
          loading
            ? h('div', { className: 'dnv-status' }, t('loading'))
            : error
              ? h(
                  'div',
                  { className: 'dnv-status dnv-err' },
                  `${t('loadFailed')}: ${error} `,
                  h('button', { type: 'button', className: 'dnv-link', onClick: onRetry }, t('retry')),
                )
              : h(
                  'div',
                  { className: 'dnv-page', style: pageStyle },
                  h('h2', { className: 'dnv-chapterTitle' }, current.title),
                  h('div', { className: 'dnv-text' }, chapterText),
                ),
        ),
        h(
          'footer',
          { className: 'dnv-readerFoot' },
          h('button', { type: 'button', className: 'dnv-btn', disabled: index <= 0, onClick: () => go(-1), title: t('firstChapter') }, `← ${t('prev')}`),
          h('button', { type: 'button', className: 'dnv-btn', disabled: index >= total - 1, onClick: () => go(1), title: t('lastChapter') }, `${t('next')} →`),
          ttsError
            ? h('span', { className: 'dnv-footHint dnv-err' }, `${t('ttsFailed')}: ${ttsError}`)
            : ttsState === 'loading'
              ? h('span', { className: 'dnv-footHint' }, t('ttsLoading'))
              : ttsState === 'playing' && ttsChosen
                ? h('span', { className: 'dnv-footHint' }, fill(t('ttsReading'), { name: ttsChosen.name, style: ttsChosen.style }))
                : h('span', { className: 'dnv-footHint' }, t('readerHint')),
        ),
        // Thin book-level progress strip pinned to the bottom edge.
        h(
          'div',
          { className: 'dnv-progressLine' },
          h('div', { className: 'dnv-progressLineFill', style: { width: `${Math.round(readPercent * 100)}%` } }),
        ),
      )
    }

    /* --------------------------------------------------------------- panel -- */

    /**
     * Book sources: import Legado JSON, enable/disable entries, search them
     * and import a found book. All network calls stay on the Host (see
     * lib/sources.mjs); this view only renders results.
     */
    function SourcesPanel({ t, onBack }) {
      const [state, setState] = React.useState({ loading: true, sources: [], error: null, notice: null })
      const [text, setText] = React.useState('')
      const [page, setPage] = React.useState(1)
      const fileRef = React.useRef(null)

      const load = React.useCallback(async () => {
        setState((old) => ({ ...old, loading: true }))
        const result = await fetchJson('sources')
        if (result.ok && result.body?.ok) {
          const sources = result.body.sources ?? []
          setState({ loading: false, sources, error: null, notice: null })
          const pages = Math.max(1, Math.ceil(sources.length / SOURCE_PAGE_SIZE))
          setPage((old) => Math.min(Math.max(1, old), pages))
        } else {
          setState((old) => ({ ...old, loading: false, error: errorText(result) }))
        }
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      const importSources = async (payload) => {
        setState((old) => ({ ...old, error: null, notice: null }))
        try {
          const result = await fetchJson('sources/import', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ payload }),
          })
          if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
          setState((old) => ({
            ...old,
            notice: fill(t('sourcesImportOk'), { added: result.body.added, updated: result.body.updated }),
          }))
          setText('')
          await load()
        } catch (error) {
          setState((old) => ({ ...old, error: `${t('sourcesImportFail')}: ${error instanceof Error ? error.message : String(error)}` }))
        }
      }

      const onFile = async (event) => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (!file) return
        try {
          await importSources(await file.text())
        } catch (error) {
          setState((old) => ({ ...old, error: error instanceof Error ? error.message : String(error) }))
        }
      }

      const toggle = async (source) => {
        try {
          const result = await fetchJson(`sources/${source.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: source.enabled === false }),
          })
          if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
          await load()
        } catch (error) {
          setState((old) => ({ ...old, error: error instanceof Error ? error.message : String(error) }))
        }
      }

      const remove = async (source) => {
        try {
          const result = await fetchJson(`sources/${source.id}`, { method: 'DELETE' })
          if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
          await load()
        } catch (error) {
          setState((old) => ({ ...old, error: error instanceof Error ? error.message : String(error) }))
        }
      }

      const pageCount = Math.max(1, Math.ceil(state.sources.length / SOURCE_PAGE_SIZE))
      const currentPage = Math.min(Math.max(1, page), pageCount)
      const visibleSources = state.sources.slice((currentPage - 1) * SOURCE_PAGE_SIZE, currentPage * SOURCE_PAGE_SIZE)
      return h(
        'div',
        { className: 'dnv-root' },
        h(
          'header',
          { className: 'dnv-head' },
          h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: onBack }, `← ${t('sourcesBack')}`),
          h('span', { className: 'dnv-title' }, t('sourcesTitle')),
          h('span', { className: 'dnv-sub' }, fill(t('sourcesCount'), { n: state.sources.length })),
        ),
        h(
          'div',
          { className: 'dnv-body' },
          state.error ? h('div', { className: 'dnv-status dnv-err' }, state.error) : null,
          state.notice ? h('div', { className: 'dnv-status dnv-ok' }, state.notice) : null,
          h(
            'div',
            { className: 'dnv-sourceBox' },
            h('textarea', {
              className: 'dnv-input dnv-sourceTextarea',
              value: text,
              placeholder: t('sourcesPlaceholder'),
              onChange: (event) => setText(event.target.value),
            }),
            h(
              'div',
              { className: 'dnv-sourceActions' },
              h('button', { type: 'button', className: 'dnv-btn', onClick: () => importSources(text) }, t('sourcesImport')),
              h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: () => fileRef.current?.click() }, t('sourcesImportFile')),
              h('input', {
                type: 'file',
                accept: '.json,.txt,application/json',
                style: { display: 'none' },
                ref: fileRef,
                onChange: onFile,
              }),
              h('span', { className: 'dnv-footHint' }, t('sourcesHint')),
            ),
          ),
          h(
            'div',
            { className: 'dnv-sourceList' },
            state.loading && !state.sources.length
              ? h('div', { className: 'dnv-status' }, t('loading'))
              : state.sources.length === 0
                ? h('div', { className: 'dnv-status' }, t('sourcesNone'))
                : visibleSources.map((source) =>
                    h(
                      'div',
                      { key: source.id, className: 'dnv-sourceRow' },
                      h('input', {
                        type: 'checkbox',
                        checked: source.enabled !== false,
                        title: t('sourcesEnable'),
                        onChange: () => toggle(source),
                      }),
                      h('span', { className: 'dnv-sourceName', title: source.url }, source.name),
                      h('span', { className: 'dnv-sourceUrl' }, source.url),
                      h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost', onClick: () => remove(source) }, t('sourcesDelete')),
                    ),
                  ),
          ),
          pageCount > 1
            ? h(
                'div',
                { className: 'dnv-pager dnv-sourcePager' },
                h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost dnv-pagerPrev', disabled: currentPage <= 1, onClick: () => setPage(currentPage - 1) }, t('pagerPrev')),
                h('span', { className: 'dnv-pagerInfo' }, fill(t('pagerInfo'), { page: currentPage, pages: pageCount })),
                h('button', { type: 'button', className: 'dnv-btn dnv-btn-ghost dnv-pagerNext', disabled: currentPage >= pageCount, onClick: () => setPage(currentPage + 1) }, t('pagerNext')),
              )
            : null,
        ),
      )
    }

    /** Normalized title used to split exact-title hits from fuzzy ones. */
    function titleMatchKey(value) {
      return String(value ?? '')
        .normalize('NFKC')
        .replace(/\s+/g, '')
        .toLowerCase()
    }

    function isExactTitle(name, keyword) {
      const key = titleMatchKey(keyword)
      return key !== '' && titleMatchKey(name) === key
    }

    /**
     * 书源发现: browse the category pages of every enabled source and list the
     * books here. Nothing is written to the library until one is opened: the
     * host then imports just that book. The list itself stays out of storage.
     */
    function ExplorePanel({ t, onOpen }) {
      const [state, setState] = React.useState({ loading: true, categories: [], error: null })
      const [busy, setBusy] = React.useState('')
      const [result, setResult] = React.useState(null)
      const [opening, setOpening] = React.useState('')
      const [openError, setOpenError] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [searching, setSearching] = React.useState(false)
      const [groups, setGroups] = React.useState(null)
      const [searchErrors, setSearchErrors] = React.useState([])
      const [searched, setSearched] = React.useState('')
      const [searchProgress, setSearchProgress] = React.useState(null)
      const [importing, setImporting] = React.useState(null)
      const [importProgress, setImportProgress] = React.useState(null)
      const [searchError, setSearchError] = React.useState('')
      const [searchNotice, setSearchNotice] = React.useState('')
      const [importError, setImportError] = React.useState('')
      const searchAbort = React.useRef(null)
      const searchRun = React.useRef(0)
      const aliveRef = React.useRef(true)

      const load = React.useCallback(async () => {
        setState((old) => ({ ...old, loading: true, error: null }))
        try {
          const response = await fetchJson('sources/explore/categories')
          if (!response.ok || !response.body?.ok) throw new Error(errorText(response))
          setState({ loading: false, categories: response.body.categories ?? [], error: null })
        } catch (error) {
          setState({ loading: false, categories: [], error: error instanceof Error ? error.message : String(error) })
        }
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      React.useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
          searchRun.current += 1
          const controller = searchAbort.current
          searchAbort.current = null
          if (controller) {
            try {
              controller.abort()
            } catch {
              /* already closed */
            }
          }
        }
      }, [])

      const cancelSearch = () => {
        searchRun.current += 1
        const controller = searchAbort.current
        searchAbort.current = null
        if (controller) {
          try {
            controller.abort()
          } catch {
            /* already closed */
          }
        }
        setSearching(false)
        setSearchProgress(null)
      }

      const browse = async (category) => {
        if (busy || importing !== null) return
        if (searching) cancelSearch()
        setBusy(category)
        setOpenError('')
        setGroups(null)
        setSearchErrors([])
        setSearched('')
        setSearchProgress(null)
        setSearchError('')
        setSearchNotice('')
        setImportError('')
        try {
          const response = await fetchJson('sources/explore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ category }),
          })
          if (!response.ok || !response.body?.ok) throw new Error(errorText(response))
          setResult({
            category,
            groups: Array.isArray(response.body.groups) ? response.body.groups : [],
            errors: Array.isArray(response.body.errors) ? response.body.errors : [],
          })
        } catch (error) {
          setState((old) => ({
            ...old,
            error: `${t('exploreFailed')}: ${error instanceof Error ? error.message : String(error)}`,
          }))
        } finally {
          setBusy('')
        }
      }

      const openFound = async (item) => {
        if (opening || typeof onOpen !== 'function') return
        setOpening(item.bookUrl)
        setOpenError('')
        try {
          await onOpen(item)
        } catch (error) {
          setOpenError(`${t('exploreOpenFailed')}: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
          setOpening('')
        }
      }

      const runSearch = async (word, refresh) => {
        searchRun.current += 1
        const run = searchRun.current
        const previous = searchAbort.current
        searchAbort.current = null
        if (previous) {
          try {
            previous.abort()
          } catch {
            /* already closed */
          }
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        searchAbort.current = controller
        setSearchError('')
        if (refresh) {
          setSearchNotice('')
          setImportError('')
          setGroups([])
        }
        setSearching(true)
        setSearchErrors([])
        setSearched(word)
        setSearchProgress(null)
        setResult(null)
        setOpenError('')

        const groupMap = new Map(refresh ? [] : (groups ?? []).map((group) => [group.sourceId, group]))
        const errorList = []
        const applyEvent = (event) => {
          if (searchRun.current !== run || !event || typeof event !== 'object') return
          if (event.type === 'meta') {
            setSearchProgress({ done: 0, total: Number(event.pending) || 0 })
            return
          }
          if (event.type === 'group') {
            groupMap.set(event.sourceId, {
              sourceId: event.sourceId,
              sourceName: event.sourceName,
              results: Array.isArray(event.results) ? event.results : [],
              cached: event.cached === true,
            })
            setGroups(Array.from(groupMap.values()))
            if (event.cached !== true && Number.isFinite(event.total)) {
              setSearchProgress({ done: Number(event.done) || 0, total: event.total })
            }
            return
          }
          if (event.type === 'error') {
            errorList.push({ sourceId: event.sourceId, sourceName: event.sourceName, message: event.message })
            setSearchErrors(errorList.slice())
            if (Number.isFinite(event.total)) {
              setSearchProgress({ done: Number(event.done) || 0, total: event.total })
            }
            return
          }
          if (event.type === 'done') setSearchProgress(null)
        }
        try {
          const response = await fetch(
            apiPath(`sources/search/stream?q=${encodeURIComponent(word)}${refresh ? '' : '&refresh=0'}`),
            {
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { accept: 'application/x-ndjson' },
              signal: controller ? controller.signal : undefined,
            },
          )
          await readNdjson(response, applyEvent, '搜索流不可用')
        } catch (error) {
          if (searchRun.current === run && !(controller && controller.signal.aborted)) {
            setSearchError(error instanceof Error ? error.message : String(error))
          }
        } finally {
          if (searchRun.current === run) {
            setSearching(false)
            setSearchProgress(null)
            searchAbort.current = null
          }
        }
      }

      const search = async () => {
        const word = query.trim()
        if (!word || searching || importing !== null) return
        await runSearch(word, true)
      }

      const importBook = async (sourceId, item) => {
        const key = `${sourceId}|${item.bookUrl}`
        if (importing !== null) return
        const wasSearching = searching
        const word = searched || query.trim()
        let pausedRun = searchRun.current
        if (wasSearching) {
          /* Pause the remaining source searches: give the import the network,
             then pick the rest up from the cache once it finishes. */
          searchRun.current += 1
          pausedRun = searchRun.current
          const controller = searchAbort.current
          searchAbort.current = null
          if (controller) {
            try {
              controller.abort()
            } catch {
              /* already closed */
            }
          }
          setSearchProgress(null)
        }
        setImporting(key)
        setImportProgress(null)
        setImportError('')
        setSearchNotice(fill(t('sourcesImportPreparing'), { title: item.name }))
        const controller = new AbortController()
        let timer
        const resetTimeout = () => {
          clearTimeout(timer)
          timer = setTimeout(() => controller.abort(), 195_000)
        }
        resetTimeout()
        const signal = controller.signal
        try {
          const response = await fetch(apiPath('sources/import-book?stream=1'), {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { accept: 'application/x-ndjson', 'content-type': 'application/json' },
            body: JSON.stringify({ sourceId, bookUrl: item.bookUrl }),
            signal,
          })
          let result
          await readNdjson(response, (event) => {
            if (event.type === 'error') throw new Error(event.message || t('sourcesImportInterrupted'))
            if (event.type === 'done') result = event.result
            if (event.type === 'progress') resetTimeout()
            if (event.type === 'progress' && searchRun.current === pausedRun && aliveRef.current) {
              const progress = { done: event.done, total: event.total }
              setImportProgress(progress)
              setSearchNotice(fill(t('sourcesImporting'), progress))
            }
          }, t('sourcesImportInterrupted'))
          if (!result?.ok) throw new Error(t('sourcesImportInterrupted'))
          if (searchRun.current === pausedRun && aliveRef.current) {
            const partial = result.failedChapters > 0 ? fill(t('sourcesImportPartial'), { n: result.failedChapters }) : ''
            const title = result.book?.title ?? item.name
            setSearchNotice(result.appendedChapters > 0
              ? fill(t('sourcesAppended'), { title, n: result.appendedChapters })
              : fill(t('sourcesImported'), { title, category: result.category ?? '' }) + partial)
          }
        } catch (error) {
          if (searchRun.current === pausedRun && aliveRef.current) {
            setSearchNotice('')
            setImportError(signal.aborted ? t('sourcesImportInterrupted') : error instanceof Error ? error.message : String(error))
          }
        } finally {
          clearTimeout(timer)
          if (aliveRef.current) {
            setImporting(null)
            setImportProgress(null)
            if (wasSearching && searchRun.current === pausedRun) await runSearch(word, false)
          }
        }
      }

      const categories = state.categories ?? []
      const total = result ? result.groups.reduce((sum, group) => sum + (group.results ?? []).length, 0) : 0
      const totalSearch = (groups ?? []).reduce((sum, group) => sum + (group.results?.length ?? 0), 0)
      const activeWord = searched || query.trim()
      const exactMatches = []
      const fuzzyGroups = []
      for (const group of groups ?? []) {
        const fuzzy = []
        for (const item of group.results ?? []) {
          if (isExactTitle(item.name, activeWord)) exactMatches.push({ group, item })
          else fuzzy.push(item)
        }
        if (fuzzy.length) fuzzyGroups.push({ sourceId: group.sourceId, sourceName: group.sourceName, results: fuzzy })
      }
      const resultRow = (group, item, exact) =>
        h(
          'div',
          {
            key: `${exact ? 'x' : 'f'}|${group.sourceId}|${item.bookUrl}`,
            className: exact ? 'dnv-result dnv-exactResult' : 'dnv-result',
          },
          h(
            'div',
            { className: 'dnv-resultInfo' },
            h('span', { className: 'dnv-resultTitle' }, item.name),
            h('span', { className: 'dnv-resultMeta' }, [group.sourceName, item.author, item.kind].filter(Boolean).join(' · ')),
            item.intro ? h('div', { className: 'dnv-resultIntro' }, item.intro) : null,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dnv-btn',
              disabled: importing !== null,
              onClick: () => importBook(group.sourceId, item),
            },
            importing === `${group.sourceId}|${item.bookUrl}`
              ? importProgress ? fill(t('sourcesImporting'), importProgress) : fill(t('sourcesImportPreparing'), { title: item.name })
              : t('sourcesImportBook'),
          ),
        )
      return h(
        'div',
        { className: 'dnv-root' },
        h(
          'header',
          { className: 'dnv-head' },
          h('span', { className: 'dnv-title' }, t('tabExplore')),
          h('span', { className: 'dnv-grow' }),
        ),
        h(
          'div',
          { className: 'dnv-body' },
          h('p', { className: 'dnv-exploreHint' }, t('exploreHint')),
          h(
            'div',
            { className: 'dnv-sourceSearch dnv-exploreSearch' },
            h('input', {
              className: 'dnv-input',
              value: query,
              placeholder: t('sourcesSearchPlaceholder'),
              onChange: (event) => setQuery(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') search()
              },
            }),
            h('button', { type: 'button', className: 'dnv-btn', disabled: searching || importing !== null, onClick: search }, searching ? t('sourcesSearching') : t('sourcesSearch')),
          ),
          searchError ? h('div', { className: 'dnv-status dnv-err' }, searchError) : null,
          importError ? h('div', { className: 'dnv-status dnv-err' }, importError) : null,
          searchNotice ? h('div', { className: 'dnv-status dnv-ok' }, searchNotice) : null,
          searchErrors.length
            ? h('div', { className: 'dnv-status dnv-err' }, fill(t('sourcesErrors'), { n: searchErrors.length }))
            : null,
          searching && searchProgress
            ? h('div', { className: 'dnv-status dnv-searchProgress' }, fill(t('sourcesSearchProgress'), searchProgress))
            : null,
          !searching && groups !== null && totalSearch === 0 && (groups.length > 0 || searchErrors.length === 0)
            ? h('div', { className: 'dnv-status dnv-noResult' }, fill(t('sourcesNoResult'), { q: searched }))
            : null,
          groups !== null && totalSearch > 0
            ? h(
                'div',
                { className: 'dnv-searchResults' },
                exactMatches.length
                  ? h(
                      'div',
                      { className: 'dnv-resultGroup dnv-exactGroup' },
                      h('div', { className: 'dnv-resultGroupHead' }, `${t('sourcesExact')} · ${exactMatches.length}`),
                      exactMatches.map(({ group, item }) => resultRow(group, item, true)),
                    )
                  : null,
                fuzzyGroups.length
                  ? h(
                      'div',
                      { className: 'dnv-fuzzyResults' },
                      h('div', { className: 'dnv-resultGroupHead' }, t('sourcesFuzzy')),
                      fuzzyGroups.map((group) =>
                        h(
                          'div',
                          { key: group.sourceId, className: 'dnv-resultGroup' },
                          h('div', { className: 'dnv-resultGroupHead' }, `${group.sourceName} · ${group.results.length}`),
                          group.results.map((item) => resultRow(group, item, false)),
                        ),
                      ),
                    )
                  : null,
              )
            : null,
          state.error ? h('div', { className: 'dnv-status dnv-err' }, state.error) : null,
          state.loading && !categories.length
            ? h('div', { className: 'dnv-status' }, t('exploreLoading'))
            : !categories.length
              ? h('div', { className: 'dnv-status' }, t('exploreEmpty'))
              : h(
                  'div',
                  { className: 'dnv-exploreCats' },
                  categories.map((entry) =>
                    h(
                      'button',
                      {
                        key: entry.category,
                        type: 'button',
                        className: 'dnv-btn dnv-exploreCat',
                        disabled: Boolean(busy) || importing !== null,
                        title: `${(entry.sources ?? []).length} ${t('sources')}`,
                        onClick: () => browse(entry.category),
                      },
                      entry.category,
                    ),
                  ),
                ),
          busy ? h('div', { className: 'dnv-status' }, fill(t('exploreBusy'), { category: busy })) : null,
          openError ? h('div', { className: 'dnv-status dnv-err' }, openError) : null,
          result
            ? h(
                'div',
                { className: 'dnv-exploreResults' },
                h(
                  'div',
                  { className: 'dnv-exploreSummary' },
                  total > 0
                    ? fill(t('exploreFound'), { category: result.category, total })
                    : fill(t('exploreNothing'), { category: result.category }),
                ),
                result.errors.length > 0
                  ? h('div', { className: 'dnv-status dnv-err' }, fill(t('exploreErrors'), { n: result.errors.length }))
                  : null,
                result.groups
                  .filter((group) => (group.results ?? []).length > 0)
                  .map((group) =>
                    h(
                      'div',
                      { className: 'dnv-resultGroup', key: group.sourceId },
                      h('div', { className: 'dnv-resultGroupHead' }, `${group.sourceName} · ${(group.results ?? []).length}`),
                      (group.results ?? []).map((item) =>
                        h(
                          'button',
                          {
                            key: item.bookUrl,
                            type: 'button',
                            className: 'dnv-exploreBook',
                            disabled: Boolean(opening),
                            onClick: () => openFound(item),
                          },
                          h('span', { className: 'dnv-exploreBookName' }, item.name),
                          h(
                            'span',
                            { className: 'dnv-exploreBookMeta' },
                            opening === item.bookUrl
                              ? t('exploreOpening')
                              : [item.author, item.kind || item.category].filter(Boolean).join(' · '),
                          ),
                        ),
                      ),
                    ),
                  ),
              )
            : null,
        ),
      )
    }

    function NovelsPanel(props) {
      const t = props.t ?? ((key) => key)
      const [library, setLibrary] = React.useState({
        loading: true,
        books: [],
        /* Seeded from the last confirmed answer: a remount (workspace switch)
           then opens at the reader's own type instead of the defaults. */
        prefs: recallPrefs(),
        error: null,
        notice: null,
      })
      const [view, setView] = React.useState({ name: 'shelf' })
      const [reader, setReader] = React.useState({ loading: false, text: null, chapters: [], error: null })
      const [busyBookId, setBusyBookId] = React.useState(null)
      /** Progress writes still in flight, so a reopen never reads older data. */
      const pendingSaves = React.useRef(new Set())

      const loadLibrary = React.useCallback(async (notice) => {
        setLibrary((state) => ({ ...state, loading: true }))
        const result = await fetchJson('library')
        if (result.ok && result.body?.ok) {
          setLibrary({
            loading: false,
            books: result.body.books ?? [],
            prefs: rememberPrefs(result.body.prefs ?? null),
            dataDir: result.body.dataDir ?? null,
            error: null,
            notice: notice ?? null,
          })
        } else {
          setLibrary((state) => ({ ...state, loading: false, error: errorText(result) }))
        }
      }, [])

      React.useEffect(() => {
        loadLibrary()
      }, [loadLibrary])

      /** Leaves the reader (if any) for the shelf list, then refreshes it. */
      const backToShelf = React.useCallback(() => {
        setView((state) => (state.name === 'shelf' ? state : { name: 'shelf' }))
        setReader({ loading: false, text: null, chapters: [], error: null })
        loadLibrary()
      }, [loadLibrary])

      // The read-aloud card's shelf button can be clicked while this panel is
      // showing the reader, so it asks the mounted panel to go back first.
      React.useEffect(() => {
        shelfRequests.add(backToShelf)
        return () => {
          shelfRequests.delete(backToShelf)
        }
      }, [backToShelf])

      const openBook = React.useCallback(async (book) => {
        // The shelf's stealth switch decides where a book opens: the inline strip
        // takes the centre column back to the conversation, the reader keeps it.
        if (library.prefs?.inlineMode === true) {
          inlineStrip.read(book.id)
          navigateToPanel(null)
          return
        }
        setView({ name: 'reader', book })
        setReader({ loading: true, text: null, chapters: [], error: null })
        try {
          // Let in-flight progress writes land first: the metadata read below
          // must not be older than the page the user just left.
          const saves = [...pendingSaves.current]
          if (saves.length > 0) await Promise.allSettled(saves)
          const meta = await fetchJson(`books/${book.id}`)
          if (!meta.ok || !meta.body?.ok) throw new Error(errorText(meta))
          let chapters = meta.body.chapters ?? []
          let fresh = meta.body.book ?? book
          if (fresh.remote === true) {
            const fetched = await fetchJson(`books/${book.id}/fetch`, { method: 'POST' })
            if (!fetched.ok || !fetched.body?.ok) throw new Error(errorText(fetched))
            chapters = fetched.body.chapters ?? chapters
            fresh = fetched.body.book ?? fresh
            setLibrary((state) => ({
              ...state,
              books: state.books.map((item) => (item.id === fresh.id ? { ...item, ...fresh } : item)),
            }))
          }
          const text = await fetchText(`books/${book.id}/text`)
          setView((state) =>
            state.name === 'reader' && state.book?.id === book.id ? { ...state, book: fresh } : state,
          )
          setReader({ loading: false, text, chapters, error: null })
        } catch (error) {
          setReader({ loading: false, text: null, chapters: [], error: error instanceof Error ? error.message : String(error) })
        }
      }, [library.prefs?.inlineMode])

      const uploadFile = React.useCallback(
        async (file) => {
          const name = file?.name ?? ''
          const isEpub = EPUB_EXT.test(name)
          if (!isEpub && !TEXT_EXT.test(name)) {
            setLibrary((state) => ({ ...state, error: t('notText') }))
            return
          }
          if (file.size > MAX_UPLOAD_BYTES) {
            setLibrary((state) => ({ ...state, error: t('tooLarge') }))
            return
          }
          setLibrary((state) => ({ ...state, busy: 'upload', uploadPercent: 0, error: null, notice: null }))
          try {
            // Read the file in slices so the header can show real progress and
            // a 20 MB book does not allocate twice its size in one go.
            const bytes = new Uint8Array(file.size)
            let offset = 0
            while (offset < file.size) {
              const slice = file.slice(offset, Math.min(file.size, offset + UPLOAD_CHUNK_BYTES))
              const chunk = new Uint8Array(await slice.arrayBuffer())
              bytes.set(chunk, offset)
              offset += chunk.length
              const percent = file.size === 0 ? 100 : Math.min(100, Math.round((offset / file.size) * 100))
              setLibrary((state) => ({ ...state, uploadPercent: percent }))
            }
            if (file.size === 0) throw new Error(t('emptyFile'))

            let bookName = name
            let encoding
            let chapters
            let normalized
            if (isEpub) {
              // EPUB is unpacked here rather than on the Host: the container is
              // a zip, and the platform already inflates deflate-raw. Chapters
              // then come from the spine, so no heading detection is involved.
              setLibrary((state) => ({ ...state, busy: 'parse', uploadPercent: null }))
              const parsed = await parseEpub(bytes)
              const book = epubToBook(parsed)
              normalized = normalizeText(book.text)
              encoding = 'EPUB'
              chapters = book.chapters
              const title = (parsed.title || name.replace(EPUB_EXT, '')).trim()
              bookName = `${title || name.replace(EPUB_EXT, '')}.txt`
            } else {
              const decoded = decodeBytes(bytes)
              normalized = normalizeText(decoded.text)
              encoding = decoded.encoding
              chapters = splitChapters(normalized)
            }
            if (!normalized.trim()) throw new Error(t('emptyFile'))

            const result = await fetchJson('books', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: bookName, text: normalized, encoding, chapters }),
            })
            if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
            await loadLibrary(`${bookName} · ${encoding} · ${chapters.length} ${t('chapters')}`)
            setLibrary((state) => ({ ...state, busy: null, uploadPercent: null }))
          } catch (error) {
            const code = error?.code
            const known = { drm: 'epubDrm', invalid: 'epubInvalid', empty: 'epubEmpty', unsupported: 'epubUnsupported' }
            const message = known[code] ? t(known[code]) : error instanceof Error ? error.message : String(error)
            setLibrary((state) => ({
              ...state,
              busy: null,
              uploadPercent: null,
              error: message,
            }))
          }
        },
        [loadLibrary, t],
      )

      const renameBook = React.useCallback(
        async (book, title) => {
          const next = String(title ?? '').trim()
          if (!next || next === book.title) return
          setBusyBookId(book.id)
          try {
            const result = await fetchJson(`books/${book.id}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ title: next }),
            })
            if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
            const saved = result.body.book?.title ?? next
            setLibrary((state) => ({
              ...state,
              books: state.books.map((item) => (item.id === book.id ? { ...item, title: saved } : item)),
            }))
            setView((state) =>
              state.name === 'reader' && state.book?.id === book.id ? { ...state, book: { ...state.book, title: saved } } : state,
            )
          } catch (error) {
            setLibrary((state) => ({ ...state, error: error instanceof Error ? error.message : String(error) }))
          } finally {
            setBusyBookId(null)
          }
        },
        [],
      )

      const deleteBook = React.useCallback(
        async (book) => {
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
            const ok = window.confirm(t('deleteConfirm').replace('{title}', book.title ?? ''))
            if (!ok) return
          }
          setBusyBookId(book.id)
          try {
            const result = await fetchJson(`books/${book.id}`, { method: 'DELETE' })
            if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
            await loadLibrary()
          } catch (error) {
            setLibrary((state) => ({ ...state, error: error instanceof Error ? error.message : String(error) }))
          } finally {
            setBusyBookId(null)
          }
        },
        [loadLibrary, t],
      )

      /** A book picked in 书源发现 only reaches the library once it is opened. */
      const openSourceBook = React.useCallback(
        async (item) => {
          const result = await fetchJson('sources/import-book', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sourceId: item.sourceId, bookUrl: item.bookUrl, category: item.category }),
          })
          if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
          const imported = result.body.book
          if (!imported?.id) throw new Error(errorText(result))
          await loadLibrary()
          await openBook(imported)
        },
        [loadLibrary, openBook],
      )

      const deleteBooks = React.useCallback(
        async (books) => {
          const list = Array.isArray(books) ? books.filter(Boolean) : []
          if (!list.length) return { removed: 0, failedIds: [], cancelled: false }
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
            const ok = window.confirm(fill(t('batchDeleteConfirm'), { n: list.length }))
            if (!ok) return { removed: 0, failedIds: [], cancelled: true }
          }
          const failedIds = []
          let removed = 0
          for (const book of list) {
            try {
              const result = await fetchJson(`books/${book.id}`, { method: 'DELETE' })
              if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
              removed += 1
            } catch {
              failedIds.push(book.id)
            }
          }
          await loadLibrary(removed > 0 ? fill(t('batchDeleted'), { n: removed }) : undefined)
          if (failedIds.length) {
            setLibrary((state) => ({ ...state, error: fill(t('batchDeleteFailed'), { n: failedIds.length }) }))
          }
          return { removed, failedIds, cancelled: false }
        },
        [loadLibrary, t],
      )

      const saveProgress = React.useCallback(async (bookId, progress) => {
        const task = (async () => {
          try {
            const result = await fetchJson(`books/${bookId}/progress`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(progress),
            })
            if (!result.ok || !result.body?.ok) return
            setLibrary((state) => ({
              ...state,
              books: state.books.map((item) =>
                item.id === bookId ? { ...item, progress: result.body.progress } : item,
              ),
            }))
            setView((state) =>
              state.name === 'reader' && state.book?.id === bookId
                ? { ...state, book: { ...state.book, progress: result.body.progress } }
                : state,
            )
          } catch {
            /* reading position is best effort; never interrupt the reader */
          }
        })()
        pendingSaves.current.add(task)
        task.finally(() => pendingSaves.current.delete(task))
        return task
      }, [])

      /**
       * Ask the Host to reveal a file in the OS file manager. The browser cannot
       * do this itself, and the Host derives the path from the book id, so the
       * client never sends a path.
       */
      const revealBook = React.useCallback(
        async (book) => {
          try {
            const result = await fetchJson(`books/${book.id}/reveal`, { method: 'POST' })
            if (!result.ok || !result.body?.ok) throw new Error(result.body?.message ?? t('revealFailed'))
          } catch (error) {
            setLibrary((state) => ({ ...state, error: error instanceof Error ? error.message : t('revealFailed') }))
          }
        },
        [t],
      )

      const revealStorage = React.useCallback(async () => {
        try {
          const result = await fetchJson('reveal', { method: 'POST' })
          if (!result.ok || !result.body?.ok) throw new Error(result.body?.message ?? t('revealFailed'))
        } catch (error) {
          setLibrary((state) => ({ ...state, error: error instanceof Error ? error.message : t('revealFailed') }))
        }
      }, [t])

      const changePrefs = React.useCallback(async (patch) => {
        setLibrary((state) => ({ ...state, prefs: rememberPrefs({ ...(state.prefs ?? {}), ...patch }) }))
        try {
          const result = await fetchJson('prefs', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          if (result.ok && result.body?.ok)
            setLibrary((state) => ({ ...state, prefs: rememberPrefs(result.body.prefs) }))
        } catch {
          /* the local value already applies; persistence can retry next change */
        }
      }, [])

      /**
       * Bookmarks and chapter corrections both answer with the fresh book, so
       * the reader updates in place instead of refetching the whole shelf.
       */
      const applyBook = (saved) => {
        if (!saved?.id) return
        setLibrary((state) => ({
          ...state,
          books: state.books.map((item) => (item.id === saved.id ? { ...item, ...saved } : item)),
        }))
        setView((state) =>
          state.name === 'reader' && state.book?.id === saved.id ? { ...state, book: saved } : state,
        )
      }

      const setCategory = async (book, category) => {
        try {
          const result = await fetchJson(`books/${book.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ category }),
          })
          if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
          applyBook(result.body.book)
        } catch (error) {
          setLibrary((state) => ({ ...state, error: error instanceof Error ? error.message : String(error) }))
        }
      }

      const addBookmark = React.useCallback(
        async (bookId, mark) => {
          try {
            const result = await fetchJson(`books/${bookId}/bookmarks`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(mark),
            })
            if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
            const saved = result.body.bookmark
            const withMark = (list) => [...(list ?? []).filter((bm) => bm.id !== saved.id), saved]
            setView((state) =>
              state.name === 'reader' && state.book?.id === bookId
                ? { ...state, book: { ...state.book, bookmarks: withMark(state.book.bookmarks) } }
                : state,
            )
            setLibrary((state) => ({
              ...state,
              books: state.books.map((item) => (item.id === bookId ? { ...item, bookmarks: withMark(item.bookmarks) } : item)),
            }))
          } catch (error) {
            setLibrary((state) => ({ ...state, error: error instanceof Error ? error.message : String(error) }))
          }
        },
        [],
      )

      const removeBookmark = React.useCallback(async (bookId, bookmarkId) => {
        try {
          const result = await fetchJson(`books/${bookId}/bookmarks/${bookmarkId}`, { method: 'DELETE' })
          if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
          const without = (list) => (list ?? []).filter((bm) => bm.id !== bookmarkId)
          setView((state) =>
            state.name === 'reader' && state.book?.id === bookId
              ? { ...state, book: { ...state.book, bookmarks: without(state.book.bookmarks) } }
              : state,
          )
          setLibrary((state) => ({
            ...state,
            books: state.books.map((item) => (item.id === bookId ? { ...item, bookmarks: without(item.bookmarks) } : item)),
          }))
        } catch (error) {
          setLibrary((state) => ({ ...state, error: error instanceof Error ? error.message : String(error) }))
        }
      }, [])

      const saveChapters = React.useCallback(
        async (bookId, chapters) => {
          try {
            const result = await fetchJson(`books/${bookId}/chapters`, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ chapters }),
            })
            if (!result.ok || !result.body?.ok) throw new Error(errorText(result))
            setReader((state) => ({ ...state, chapters: result.body.chapters ?? chapters }))
            applyBook(result.body.book)
          } catch (error) {
            setLibrary((state) => ({
              ...state,
              error: `${t('chaptersFailed')}: ${error instanceof Error ? error.message : String(error)}`,
            }))
          }
        },
        [t],
      )

      if (view.name === 'reader') {
        return h(Reader, {
          t,
          book: view.book,
          chapters: reader.chapters,
          text: reader.text,
          loading: reader.loading,
          error: reader.error,
          prefs: library.prefs,
          onProgress: (progress) => saveProgress(view.book.id, progress),
          onPrefsChange: changePrefs,
          onAddBookmark: (mark) => addBookmark(view.book.id, mark),
          onDeleteBookmark: (id) => removeBookmark(view.book.id, id),
          onChaptersChange: (next) => saveChapters(view.book.id, next),
          onBack: backToShelf,
          onRetry: () => openBook(view.book),
        })
      }

      let content
      if (view.name === 'explore') {
        content = h(ExplorePanel, {
          t,
          onOpen: openSourceBook,
        })
      } else if (view.name === 'sources') {
        content = h(SourcesPanel, {
          t,
          onBack: backToShelf,
        })
      } else {
        content = h(Shelf, {
          t,
          state: { ...library, ...(library.notice ? { notice: library.notice } : {}) },
          onUpload: uploadFile,
          onOpen: openBook,
          onDelete: deleteBook,
          onRename: renameBook,
          onReveal: revealBook,
          onRevealDir: revealStorage,
          onRefresh: () => loadLibrary(),
          onInlineMode: (next) => changePrefs({ inlineMode: next }),
          onSources: () => setView({ name: 'sources' }),
          onCategory: setCategory,
          onDeleteMany: deleteBooks,
          busyBookId,
        })
      }

      return h(
        'div',
        { className: 'dnv-root' },
        h(
          'nav',
          { className: 'dnv-tabs', role: 'tablist' },
          [
            ['shelf', 'tabShelf'],
            ['explore', 'tabExplore'],
            ['sources', 'tabSources'],
          ].map(([name, key]) =>
            h(
              'button',
              {
                key: name,
                type: 'button',
                role: 'tab',
                className: `dnv-tab${view.name === name ? ' dnv-tab-on' : ''}`,
                'aria-selected': view.name === name ? 'true' : 'false',
                onClick: () => {
                  if (view.name === name) return
                  setView({ name })
                  if (name === 'shelf') loadLibrary()
                },
              },
              t(key),
            ),
          ),
        ),
        h('div', { className: 'dnv-view' }, content),
      )
    }

    return {
      name: 'dsh-novels',
      inject: ['slots', 'locale'],
      /** Node-side tests reach the pure text pipeline through this. */
      testHooks: {
        decodeBytes,
        normalizeText,
        splitChapters,
        layoutChapters,
        groupChapters,
        decodeEntities,
        htmlToText,
        zipDirectory,
        unzipEntry,
        parseEpub,
        epubToBook,
        resolveHref,
        fittedReaderHeight,
        novelType,
        novelFont: NOVEL_FONT,
        rememberPrefs,
        recallPrefs,
        pickCurrentBook,
        inlineStrip,
        hotkeyCommand,
        isTypingTarget,
        inlineStripHeight,
        lineTops,
        snapTop,
        stepTarget,
        windowLines,
        stepLines,
        inlineLineBox,
        inlineParagraphStyle,
        pickVoiceFor,
        splitSpeech,
        speechPieces,
        isExactTitle,
        clampFloatPosition,
        floatTopInset,
        readAloudEngine,
        BOOK_CATEGORIES,
        css: CSS,
      },
      apply(ctx) {
        // The panel must be styled even before its slot is first rendered:
        // install the sheet as soon as the plugin activates.
        ensureStyles()

        navigateToPanel = (id) => {
          try {
            ctx.get('layout')?.selectPanel?.(id)
          } catch {
            /* the layout service may be absent in tests */
          }
        }

        ctx.effect(
          () => ctx.locale.register(NS, { zh, en }),
          'dsh-novels: locale',
        )

        const bind = ctx.locale.bind(NS)
        /** Locale text with the bundled dictionary as the last resort. */
        const tr = (key) => {
          try {
            const text = bind(key)
            if (text && text !== key) return text
          } catch {
            /* the locale service may not be bound yet */
          }
          return zh[key] ?? en[key] ?? key
        }
        const makeT = (slotT) => (key) => {
          if (typeof slotT === 'function') {
            const text = slotT(key)
            if (text && text !== key) return text
          }
          return tr(key)
        }

        // Sidebar entry + main panel are two cells of the same id: the sidebar
        // owns the button, `main` renders the panel for that id.
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: SLOT_ID,
              order: 20,
              label: () => tr('nav'),
              locale: NS,
            },
            (owner) =>
              h(
                'span',
                {
                  className: 'dnv-iconHit',
                  // The shell's row selects a main panel on click. Stop it here:
                  // no strip → open the full shelf; strip open → just close it,
                  // so the chat never moves on its own.
                  onClick: (event) => {
                    event.stopPropagation()
                    if (inlineStrip.isVisible()) {
                      inlineStrip.hide()
                      return
                    }
                    navigateToPanel(FULL_PANEL_KEY)
                  },
                },
                h(NovelsIcon, { size: owner?.size ?? 16, active: owner?.active === true }),
              ),
          ),
        )

        // The sidebar button's panel: flip the strip and give the centre column
        // back to the conversation, so clicking the icon never opens a page.
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: SLOT_ID, locale: NS }, () => h(InlineToggle)),
        )

        // The full shelf/reader, opened by double-clicking the strip.
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            { name: 'main', key: FULL_PANEL_KEY, locale: NS },
            (slotProps) => h(NovelsPanel, { t: makeT(slotProps?.t) }),
          ),
        )

        // The same shelf as a Conversation view: it takes the body area, the
        // composer keeps its place right below, and the novel reads as if it
        // were the conversation itself. No shell class names are touched: the
        // slot is the shell's own contract for "one view at a time".
        ctx.slots.inject('conversation.view', () =>
          ctx.slots.register(
            {
              name: 'conversation.view',
              id: CONVERSATION_VIEW_ID,
              order: 40,
              label: () => tr('nav'),
              locale: NS,
            },
            (slotProps) => h(NovelsPanel, { t: makeT(slotProps?.t) }),
          ),
        )

        // Five anonymous lines (or the book picker) between the transcript and
        // the composer.
        ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register(
            { name: 'conversation.input.dock', id: INLINE_SLOT_ID, order: 30, locale: NS },
            (slotProps) => h(InlineDock, { t: makeT(slotProps?.t) }),
          ),
        )

        // The floating read-aloud card lives in the shell overlay so it keeps
        // showing the current sentence after the reader or conversation view
        // has been unmounted.
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-novels-tts-float', order: 90, locale: NS },
            (slotProps) => h(TtsFloat, { t: makeT(slotProps?.t) }),
          ),
        )

        // Ctrl+Shift+B shows or hides the strip anywhere in the window. The
        // arrows drive the strip only while it is reading, and never while the
        // caret sits in a text field — there they must move the caret. Captured
        // on the document, and they only `preventDefault`: focus never moves.
        ctx.effect(() => {
          if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return () => {}
          const onKeyDown = (event) => {
            const command = hotkeyCommand(event)
            if (command === null) return
            if (command === 'toggle') {
              event.preventDefault()
              event.stopPropagation()
              if (inlineStrip.isVisible()) inlineStrip.hide()
              else if (inlineStrip.selectedId()) inlineStrip.read(inlineStrip.selectedId())
              else inlineStrip.showPicker()
              return
            }
            if (inlineStrip.mode() !== 'reading') return
            if (isTypingTarget(event.target)) return
            if (typeof hotkeys.command !== 'function') return
            event.preventDefault()
            event.stopPropagation()
            hotkeys.command(command)
          }
          document.addEventListener('keydown', onKeyDown, true)
          return () => document.removeEventListener('keydown', onKeyDown, true)
        }, 'dsh-novels: reading hotkeys')

        // One load-time probe: the Host log records it, so a broken build shows
        // up there before the panel is ever opened.
        ctx.effect(() => {
          fetchJson('ping')
            .then((result) => {
              console.debug(
                `[dsh-novels] host probe: HTTP ${result.status}` +
                  (result.ok && result.body ? ` dataDir=${result.body.dataDir ?? '—'}` : ` ${result.body?.message ?? ''}`),
              )
            })
            .catch((error) => console.debug('[dsh-novels] host probe failed:', error))
        }, 'dsh-novels: host probe')

        // If the plugin is unloaded while its panel is open, fall back to the
        // conversation panel instead of leaving a dangling key selected.
        ctx.effect(
          () => () => {
            try {
              const layout = ctx.get('layout')
              const active = layout?.panelInfo?.getSnapshot?.().activePanelId
              if (active === SLOT_ID || active === FULL_PANEL_KEY) layout.selectPanel(null)
            } catch {
              /* layout may be gone during teardown */
            }
          },
          'dsh-novels: panel teardown',
        )
      },
    }
  },
})
