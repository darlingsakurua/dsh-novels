/**
 * dsh-novels — Host half.
 *
 * Registers the plugin's HTTP surface under `/dsh-novels/api/v1` and hands the
 * actual bookkeeping to `lib/store.mjs`. Routes declare `auth: 'required'`;
 * the web server's `webserver/authorize` admission (Connection) checks origin
 * and credentials before the handler runs.
 *
 * Route table (all JSON unless noted):
 *   GET    /ping                 diagnostics
 *   GET    /library              index: books + prefs
 *   POST   /books                upload {name, text, encoding, chapters}
 *   GET    /books/{id}           book + chapter offsets
 *   GET    /books/{id}/text      full body as text/plain
 *   PATCH  /books/{id}           rename
 *   PATCH  /books/{id}/progress  reading position
 *   DELETE /books/{id}           remove book and its files
 *   PATCH  /prefs                reader prefs
 */
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

import { createStore, isBookId, sanitizePrefs, StoreError } from './store.mjs'
import {
  canonicalCategory,
  CATEGORY_OTHER,
  classifyBook,
  exploreCatalog,
  exploreChannels,
  exploreSource,
  importBookFromSource,
  parseSourcePayload,
  searchSource,
  SourceError,
} from './sources.mjs'
import { pickVoice, synthesize, TTS_VOICES, TtsError } from './tts.mjs'
import { loadSearchCache, pruneSearchCaches, saveSearchCache } from './search-cache.mjs'

const PLUGIN_NAME = 'dsh-novels'
const API_PREFIX = '/dsh-novels/api/v1'

/**
 * Version comes from package.json so the ready log and /ping can never drift
 * from what the marketplace installed. Reading it once at module load is safe:
 * the file ships inside the package the Host already resolved.
 */
const VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/** Uploads carry the whole body as JSON, so the ceiling is generous but hard. */
const LIMIT_UPLOAD = 24 * 1024 * 1024
const LIMIT_SMALL = 64 * 1024
/** A 5 000 chapter table is ~250 KB; hand edits must fit without touching books. */
const LIMIT_CHAPTERS = 2 * 1024 * 1024
/** Read-aloud requests are one chapter piece (the client chunks long chapters). */
const LIMIT_TTS = 24 * 1024

/** Cordis fiber metadata: the route handler needs the web server service. */
export const inject = ['webServer']

/**
 * Open a path in the OS file manager. Resolves with how it was opened; the
 * caller (route) turns a rejection into a JSON error, so a headless host that
 * has no `explorer`/`open`/`xdg-open` fails loudly instead of silently.
 */
function revealInFileManager(targetPath, { select = false } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let command
    let args
    if (process.platform === 'win32') {
      // One argument: explorer parses `/select,<path>` itself.
      command = 'explorer.exe'
      args = [select ? `/select,${targetPath}` : targetPath]
    } else if (process.platform === 'darwin') {
      command = 'open'
      args = select ? ['-R', targetPath] : [targetPath]
    } else {
      command = 'xdg-open'
      args = [select ? dirname(targetPath) : targetPath]
    }

    let settled = false
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      rejectPromise(error)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      // Linux file managers cannot select a single file reliably; we open the
      // containing directory there instead.
      resolvePromise(select && process.platform !== 'linux' ? 'select' : 'dir')
    })
  })
}

export function apply(ctx, config = {}) {
  const profile = resolveCurrentProfile(ctx)
  const dataDir = join(profile.profileDir, 'plugin-data', PLUGIN_NAME)
  /** Tests inject a stub so no real file manager window opens. */
  const reveal = typeof config?.reveal === 'function' ? config.reveal : revealInFileManager

  let dataDirError = null
  let store = null
  try {
    store = createStore(dataDir)
  } catch (error) {
    dataDirError = messageOf(error)
  }
  if (store) {
    try {
      const pruned = pruneSearchCaches(dataDir)
      if (pruned.removedFiles > 0) log(ctx, `search cache: removed ${pruned.removedFiles} expired file(s)`)
    } catch {
      /* stale cache cleanup is best effort */
    }
  }

  log(
    ctx,
    `v${VERSION} ready · profile=${profile.name} · data=${dataDir} · route=${API_PREFIX}/…` +
      (dataDirError ? ` (storage failed: ${dataDirError})` : ''),
  )

  ctx.effect(() => {
    // The prefix is registered WITHOUT a trailing slash: the web server matches
    // `pathname === prefix || pathname.startsWith(prefix + '/')`, so a trailing
    // slash would only ever match the bare prefix itself.
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler: (req, res) => {
        const state = { profile, dataDir, dataDirError, store, reveal }
        const settled = handleApi(ctx, req, res, state).catch((error) => {
          if (!respondError(res, error)) log(ctx, `unhandled ${describe(req)}: ${messageOf(error)}`)
        })
        // One line per request keeps later phases debuggable from the log alone.
        settled.then(() => log(ctx, `${describe(req)} -> ${res.statusCode}`))
      },
    })
    return () => {
      dispose()
    }
  }, 'dsh-novels: api routes')
}

/* ------------------------------------------------------------------ routes -- */

async function handleApi(ctx, req, res, state) {
  const { method, path } = parseRequest(req)
  const rawUrl = req.url ?? '/'
  const queryAt = rawUrl.indexOf('?')
  const query = new URLSearchParams(queryAt === -1 ? '' : rawUrl.slice(queryAt + 1))

  if (method === 'GET' && oneOf(path, '/ping', '/ping/')) return sendPing(res, state)
  if (!state.store) {
    return sendError(res, 503, 'storage-unavailable', `数据目录不可用: ${state.dataDirError ?? '未知原因'}`)
  }
  if (method === 'GET' && oneOf(path, '/library', '/library/')) return sendLibrary(res, state)
  if (method === 'PATCH' && oneOf(path, '/prefs', '/prefs/')) return patchPrefs(req, res, state)
  if (method === 'POST' && oneOf(path, '/books', '/books/')) return createBook(req, res, state)
  if (method === 'POST' && oneOf(path, '/reveal', '/reveal/')) return revealDataDir(res, state)
  if (method === 'GET' && oneOf(path, '/sources', '/sources/')) return sendSources(res, state)
  if (method === 'POST' && oneOf(path, '/sources/import', '/sources/import/')) return importSources(req, res, state)
  if (method === 'GET' && oneOf(path, '/sources/search/stream', '/sources/search/stream/')) {
    return searchSourcesStream(req, res, state, query)
  }
  if (method === 'GET' && oneOf(path, '/sources/search', '/sources/search/')) return searchSources(res, state, query)
  if (method === 'GET' && oneOf(path, '/sources/explore/categories', '/sources/explore/categories/')) {
    return sendExploreCategories(res, state)
  }
  if (method === 'POST' && oneOf(path, '/sources/explore', '/sources/explore/')) {
    return exploreSources(req, res, state)
  }
  if (method === 'POST' && oneOf(path, '/sources/import-book', '/sources/import-book/')) {
    return importFromSource(req, res, state, query.get('stream') === '1')
  }
  if (method === 'GET' && oneOf(path, '/tts/voices', '/tts/voices/')) return sendJson(res, 200, { ok: true, voices: TTS_VOICES })
  if (method === 'POST' && oneOf(path, '/tts', '/tts/')) return readAloud(req, res, state, query)

  const sourceMatch = /^\/sources\/([^/]+)\/?$/.exec(path)
  if (sourceMatch) {
    const sourceId = decodeURIComponent(sourceMatch[1])
    if (method === 'PATCH') return patchSource(req, res, state, sourceId)
    if (method === 'DELETE') return deleteSource(res, state, sourceId)
  }

  const trailing = /^\/books\/([^/]+)\/(chapters|bookmarks)(?:\/([^/]+))?\/?$/.exec(path)
  if (trailing) {
    const [, rawId, kind, tail] = trailing
    if (!isBookId(rawId)) return sendError(res, 400, 'invalid-id', '非法的书籍 id')
    const book = state.store.getBook(rawId)
    if (kind === 'chapters' && method === 'PUT' && !tail) return putChapters(req, res, state, rawId, book)
    if (kind === 'bookmarks' && !tail && method === 'POST') return addBookmark(req, res, state, rawId, book)
    if (kind === 'bookmarks' && tail && method === 'DELETE') return deleteBookmark(res, state, rawId, book, tail)
    return sendError(res, 404, 'not-found', `未知接口: ${method} ${path}`)
  }

  const match = /^\/books\/([^/]+)(\/[a-z]+)?\/?$/.exec(path)
  if (match) {
    const [, rawId, sub] = match
    if (!isBookId(rawId)) return sendError(res, 400, 'invalid-id', '非法的书籍 id')
    const book = state.store ? state.store.getBook(rawId) : null

    if (!sub) {
      if (method === 'GET') return sendBook(res, state, rawId, book)
      if (method === 'PATCH') return patchBook(req, res, state, rawId, book)
      if (method === 'DELETE') return deleteBook(res, state, rawId, book)
    }
    if (sub === '/text' && method === 'GET') return sendText(res, state, rawId, book)
    if (sub === '/fetch' && method === 'POST') return fetchBook(res, state, rawId, book)
    if (sub === '/progress' && method === 'PATCH') return patchProgress(req, res, state, rawId, book)
    if (sub === '/reveal' && method === 'POST') return revealBook(res, state, rawId, book)
    if (sub === '/classify' && method === 'POST') return classifyBookApi(req, res, state, rawId, book)
  }

  return sendError(res, 404, 'not-found', `未知接口: ${method} ${path}`)
}

function sendPing(res, state) {
  sendJson(res, 200, {
    ok: true,
    pong: true,
    version: VERSION,
    plugin: PLUGIN_NAME,
    profile: state.profile.name,
    profileDir: state.profile.profileDir,
    dataDir: state.dataDir,
    dataDirReady: state.dataDirError === null,
    dataDirError: state.dataDirError,
    bookCount: state.store ? state.store.load().books.length : 0,
    pid: process.pid,
    now: new Date().toISOString(),
  })
}

function sendLibrary(res, state) {
  const library = state.store.load()
  // `filePath`/`dataDir` let the shelf show where a book lives; the client only
  // displays them, every write path still comes from the store.
  const books = library.books.map((book) => ({ ...book, filePath: state.store.textPath(book.id) }))
  sendJson(res, 200, { ok: true, books, prefs: library.prefs, version: library.version, dataDir: state.dataDir })
}

async function createBook(req, res, state) {
  const body = await readJson(req, LIMIT_UPLOAD)
  if (!body || typeof body !== 'object') return sendError(res, 400, 'invalid-body', '请求体必须是 JSON 对象')
  if (typeof body.text !== 'string') return sendError(res, 400, 'invalid-text', '缺少正文 text')
  if (!body.text.trim()) return sendError(res, 400, 'empty-text', '正文为空，无法导入')

  const explicitCategory = typeof body.category === 'string' ? body.category.trim() : ''
  const category = explicitCategory || classifyBook({
    title: typeof body.name === 'string' ? body.name.replace(/\.[^.\\/]+$/, '') : '',
    author: typeof body.author === 'string' ? body.author : '',
  }).category
  const book = state.store.createBook({
    name: typeof body.name === 'string' ? body.name : '',
    text: body.text,
    encoding: typeof body.encoding === 'string' ? body.encoding : 'UTF-8',
    chapters: body.chapters,
    author: typeof body.author === 'string' ? body.author : '',
    category,
    sourceId: typeof body.sourceId === 'string' ? body.sourceId : '',
  })
  sendJson(res, 200, { ok: true, book })
}

function sendBook(res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  let chapters = []
  try {
    chapters = state.store.readChapters(id)
  } catch {
    chapters = []
  }
  sendJson(res, 200, {
    ok: true,
    book,
    chapters,
    files: {
      dir: join(state.dataDir, 'books'),
      text: state.store.textPath(id),
      chapters: state.store.chaptersPath(id),
    },
  })
}

/** `POST /reveal` — open the folder that holds every uploaded book. */
async function revealDataDir(res, state) {
  const dir = join(state.dataDir, 'books')
  try {
    const opened = await state.reveal(dir, { select: false })
    sendJson(res, 200, { ok: true, opened, path: dir })
  } catch (error) {
    sendError(res, 500, 'cannot-open', `无法打开文件夹: ${messageOf(error)}`)
  }
}

/** `POST /books/{id}/reveal` — reveal (and select) one book's txt file. */
async function revealBook(res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  const file = state.store.textPath(id)
  try {
    const opened = await state.reveal(file, { select: true })
    sendJson(res, 200, { ok: true, opened, path: file })
  } catch (error) {
    sendError(res, 500, 'cannot-open', `无法打开文件位置: ${messageOf(error)}`)
  }
}

function sendText(res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  let text = ''
  try {
    text = state.store.readText(id)
  } catch (error) {
    return sendError(res, 410, 'text-missing', `正文文件缺失: ${messageOf(error)}`)
  }
  if (res.writableEnded) return undefined
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function patchBook(req, res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  const body = await readJson(req, LIMIT_SMALL)
  const updated = state.store.updateBook(id, {
    title: typeof body?.title === 'string' ? body.title : undefined,
    author: typeof body?.author === 'string' ? body.author : undefined,
    category: typeof body?.category === 'string' ? body.category : undefined,
  })
  sendJson(res, 200, { ok: true, book: updated })
}

/* ---------------------------------------------------------------- sources -- */

function sendSources(res, state) {
  sendJson(res, 200, { ok: true, sources: state.store.listSources() })
}

async function importSources(req, res, state) {
  const body = await readJson(req, LIMIT_UPLOAD)
  const parsed = parseSourcePayload(body?.payload ?? body)
  if (!parsed.length) return sendError(res, 400, 'invalid-source', '没有可用的书源（需要 bookSourceUrl 与 bookSourceName）')
  const result = state.store.addSources(parsed)
  sendJson(res, 200, { ok: true, added: result.added, updated: result.updated, total: result.sources.length })
}

const SEARCH_SOURCES_PER_PAGE = 12

async function searchSources(res, state, query) {
  const keyword = (query.get('q') ?? '').trim()
  if (!keyword) return sendError(res, 400, 'invalid-query', '请输入要搜索的书名或作者')
  const only = query.get('sourceId')
  const sources = state.store.listSources().filter((source) => source.enabled !== false && (!only || source.id === only))
  if (!sources.length) return sendError(res, 400, 'no-sources', '还没有可用的书源，请先导入')
  const pages = Math.max(1, Math.ceil(sources.length / SEARCH_SOURCES_PER_PAGE))
  const rawPage = Number.parseInt(query.get('page') ?? '1', 10)
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1
  const batch = sources.slice((page - 1) * SEARCH_SOURCES_PER_PAGE, page * SEARCH_SOURCES_PER_PAGE)
  const settled = await Promise.allSettled(batch.map((source) => searchSource(source, keyword)))
  const groups = []
  const errors = []
  settled.forEach((result, i) => {
    const source = batch[i]
    if (result.status === 'fulfilled') groups.push({ sourceId: source.id, sourceName: source.name, results: result.value })
    else errors.push({ sourceId: source.id, sourceName: source.name, message: messageOf(result.reason) })
  })
  sendJson(res, 200, { ok: true, query: keyword, page, pages, total: sources.length, pageSize: SEARCH_SOURCES_PER_PAGE, groups, errors })
}

/** How many source searches may run at once on the streaming path. */
const SEARCH_CONCURRENCY = 24

function sendNdjson(res, event) {
  if (res.writableEnded || res.destroyed) return
  try {
    res.write(`${JSON.stringify(event)}\n`)
  } catch {
    /* the client went away; the close handler stops scheduling */
  }
}

/**
 * GET /sources/search/stream — NDJSON stream used by the discover tab.
 *
 * Order of events: `meta`, one `group` per cached source (`cached: true`),
 * then `group`/`error` per freshly searched source, then `done`. With
 * `refresh=0` (resume after an import paused the search) only sources without
 * a fresh cache entry are searched.
 */
async function searchSourcesStream(req, res, state, query) {
  const keyword = (query.get('q') ?? '').trim()
  if (!keyword) return sendError(res, 400, 'invalid-query', '请输入要搜索的书名或作者')
  const only = query.get('sourceId')
  const sources = state.store.listSources().filter((source) => source.enabled !== false && (!only || source.id === only))
  if (!sources.length) return sendError(res, 400, 'no-sources', '还没有可用的书源，请先导入')

  try {
    pruneSearchCaches(state.dataDir)
  } catch {
    /* cleanup is best effort */
  }
  const refresh = query.get('refresh') !== '0'
  const cached = loadSearchCache(state.dataDir, keyword).entries
  const pending = refresh ? sources : sources.filter((source) => !cached[source.id])
  const cachedCount = sources.filter((source) => Boolean(cached[source.id])).length

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  })
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  let closed = false
  const markClosed = () => {
    closed = true
  }
  if (typeof res.on === 'function') res.on('close', markClosed)
  const write = (event) => {
    if (!closed) sendNdjson(res, event)
  }

  write({ type: 'meta', query: keyword, total: sources.length, pending: pending.length, cached: cachedCount })
  for (const source of sources) {
    const entry = cached[source.id]
    if (!entry) continue
    write({ type: 'group', sourceId: source.id, sourceName: source.name, results: entry.results, cached: true })
  }

  const entries = { ...cached }
  let cursor = 0
  let done = 0
  let failed = 0
  let saveTimer = null
  let dirty = false
  const flush = () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    if (!dirty) return
    dirty = false
    try {
      saveSearchCache(state.dataDir, keyword, entries)
    } catch {
      /* cache persistence must never break a search */
    }
  }
  const scheduleSave = () => {
    dirty = true
    if (saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      flush()
    }, 800)
    saveTimer.unref?.()
  }

  const worker = async () => {
    for (;;) {
      if (closed) return
      const index = cursor
      cursor += 1
      if (index >= pending.length) return
      const source = pending[index]
      try {
        const results = await searchSource(source, keyword)
        entries[source.id] = { at: Date.now(), sourceName: source.name, results }
        scheduleSave()
        done += 1
        write({ type: 'group', sourceId: source.id, sourceName: source.name, results, cached: false, done, total: pending.length })
      } catch (error) {
        done += 1
        failed += 1
        write({ type: 'error', sourceId: source.id, sourceName: source.name, message: messageOf(error), done, total: pending.length })
      }
    }
  }

  try {
    const workers = Math.min(SEARCH_CONCURRENCY, pending.length)
    await Promise.all(Array.from({ length: workers }, () => worker()))
  } finally {
    flush()
    if (typeof res.off === 'function') res.off('close', markClosed)
    if (!closed && !res.writableEnded) {
      write({ type: 'done', total: pending.length, done, failed })
      res.end()
    }
  }
}

async function importFromSource(req, res, state, stream) {
  const body = await readJson(req, LIMIT_SMALL)
  const source = state.store.getSource(typeof body?.sourceId === 'string' ? body.sourceId : '')
  if (!source) return sendError(res, 404, 'source-not-found', '书源不存在')
  const bookUrl = typeof body?.bookUrl === 'string' ? body.bookUrl.trim() : ''
  if (!bookUrl) return sendError(res, 400, 'invalid-book-url', '缺少书籍地址')
  if (stream) {
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
  }
  try {
    const result = await saveSourceBook(state, source, bookUrl, body, stream
      ? (done, total) => sendNdjson(res, { type: 'progress', done, total })
      : undefined)
    if (!stream) return sendJson(res, 200, result)
    sendNdjson(res, { type: 'done', result })
  } catch (error) {
    if (!stream) throw error
    sendNdjson(res, { type: 'error', error: error.code ?? 'import-failed', message: messageOf(error) })
  } finally {
    if (stream && !res.destroyed) res.end()
  }
}

async function saveSourceBook(state, source, bookUrl, body, onProgress) {
  const existing = state.store.findBookBySourceUrl(source.id, bookUrl)
  let previousChapters
  let existingResult
  if (existing && state.store.hasBody(existing.id)) {
    let chapters = []
    try {
      chapters = state.store.readChapters(existing.id)
    } catch {
      chapters = []
    }
    existingResult = {
      ok: true,
      book: existing,
      chapters,
      category: existing.category,
      existing: true,
      totalChapters: existing.chapterCount,
      importedChapters: existing.chapterCount,
      failedChapters: 0,
    }
    // Older online imports silently stopped after exactly 500 chapters.
    if (existing.chapterCount !== 500) return existingResult
    if (chapters.length !== existing.chapterCount) {
      throw new ApiError(409, 'chapter-list-changed', '本地目录不完整，未修改原书')
    }
    previousChapters = chapters
  }
  let imported
  try {
    imported = await importBookFromSource(source, bookUrl, { onProgress, previousChapters })
  } catch (error) {
    const code = error instanceof SourceError ? error.code : 'import-failed'
    throw new ApiError(502, code, `在线导入失败: ${messageOf(error)}`)
  }
  if (!imported) return existingResult
  if (previousChapters) {
    const current = state.store.getBook(existing.id)
    if (!current || !state.store.hasBody(existing.id)) throw new ApiError(404, 'book-not-found', '书不存在或已删除')
    const chapters = state.store.readChapters(existing.id)
    if (JSON.stringify(chapters) !== JSON.stringify(previousChapters)) {
      throw new ApiError(409, 'chapter-list-changed', '补齐期间本地目录已变化，未修改原书')
    }
    const text = state.store.readText(existing.id)
    const offset = text.length + 2
    const hydrated = state.store.hydrateBook(existing.id, {
      text: `${text}\n\n${imported.text}`,
      chapters: [...chapters, ...imported.chapters.map((chapter) => ({ ...chapter, start: chapter.start + offset }))],
      encoding: current.encoding,
    })
    return {
      ok: true,
      ...hydrated,
      category: hydrated.book.category,
      totalChapters: imported.totalChapters,
      importedChapters: hydrated.chapters.length,
      appendedChapters: imported.importedChapters,
      failedChapters: 0,
    }
  }
  let book
  let categoryName
  let chapters
  let totalChapters
  let importedChapters
  let failedChapters
  if (existing) {
    const hydrated = state.store.hydrateBook(existing.id, imported)
    book = hydrated.book
    chapters = hydrated.chapters
    categoryName = book.category
    totalChapters = imported.totalChapters
    importedChapters = imported.importedChapters
    failedChapters = imported.failedChapters
  } else {
    const classified = classifyBook({
      title: imported.name,
      author: imported.author,
      intro: imported.intro,
      kind: imported.kind,
    })
    const hint = typeof body?.category === 'string' ? canonicalCategory(body.category) : CATEGORY_OTHER
    const picked = hint === CATEGORY_OTHER ? classified.category : hint
    book = state.store.createBook({
      name: imported.name,
      text: imported.text,
      encoding: 'UTF-8',
      chapters: imported.chapters,
      author: imported.author,
      category: picked,
      sourceId: source.id,
      sourceName: source.name,
      bookUrl,
    })
    categoryName = picked
    chapters = state.store.readChapters(book.id)
    totalChapters = imported.totalChapters
    importedChapters = imported.importedChapters
    failedChapters = imported.failedChapters
  }
  return {
    ok: true,
    book,
    chapters,
    category: categoryName,
    totalChapters,
    importedChapters,
    failedChapters,
  }
}

function sendExploreCategories(res, state) {
  sendJson(res, 200, { ok: true, categories: exploreCatalog(state.store.listSources()) })
}

/**
 * POST /sources/explore — read the category pages of every enabled source and
 * return the books found. Nothing is written to the library: a book is only
 * imported (by POST /sources/import-book) when the user opens it.
 */
async function exploreSources(req, res, state) {
  const body = await readJson(req, LIMIT_SMALL)
  const category = typeof body?.category === 'string' ? body.category.trim() : ''
  if (!category) return sendError(res, 400, 'invalid-category', '缺少分类')
  const sources = state.store
    .listSources()
    .filter((source) => source.enabled !== false && exploreChannels(source).some((channel) => channel.category === category))
  if (!sources.length) return sendError(res, 404, 'no-sources', '没有支持该分类的已启用书源')
  const settled = await Promise.allSettled(sources.map((source) => exploreSource(source, category)))
  const groups = []
  const errors = []
  settled.forEach((result, i) => {
    const source = sources[i]
    if (result.status === 'fulfilled') groups.push({ sourceId: source.id, sourceName: source.name, results: result.value })
    else errors.push({ sourceId: source.id, sourceName: source.name, message: messageOf(result.reason) })
  })
  let total = 0
  for (const group of groups) {
    group.results = (group.results ?? []).map((item) => ({ ...item, category: item.category || category }))
    total += group.results.length
  }
  sendJson(res, 200, {
    ok: true,
    category,
    groups,
    errors,
    total,
  })
}

/** POST /books/{id}/fetch — download the body of a remote shelf row once. */
async function fetchBook(res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  if (state.store.hasBody(id)) {
    let chapters = []
    try {
      chapters = state.store.readChapters(id)
    } catch {
      chapters = []
    }
    return sendJson(res, 200, { ok: true, book, chapters, alreadyDownloaded: true })
  }
  if (!book.remote || !book.bookUrl) return sendError(res, 410, 'text-missing', '正文文件缺失')
  const source = state.store.getSource(book.sourceId)
  if (!source) return sendError(res, 404, 'source-not-found', '书源不存在或已删除')
  let imported
  try {
    imported = await importBookFromSource(source, book.bookUrl)
  } catch (error) {
    const code = error instanceof SourceError ? error.code : 'import-failed'
    return sendError(res, 502, code, `在线获取正文失败: ${messageOf(error)}`)
  }
  const hydrated = state.store.hydrateBook(id, imported)
  if (!hydrated) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  sendJson(res, 200, {
    ok: true,
    book: hydrated.book,
    chapters: hydrated.chapters,
    totalChapters: imported.totalChapters,
    importedChapters: imported.importedChapters,
    failedChapters: imported.failedChapters,
  })
}

async function patchSource(req, res, state, sourceId) {
  const body = await readJson(req, LIMIT_SMALL)
  if (typeof body?.enabled !== 'boolean') return sendError(res, 400, 'invalid-body', '需要 enabled 布尔值')
  const source = state.store.setSourceEnabled(sourceId, body.enabled)
  if (!source) return sendError(res, 404, 'source-not-found', '书源不存在')
  sendJson(res, 200, { ok: true, source })
}

function deleteSource(res, state, sourceId) {
  if (!state.store.removeSource(sourceId)) return sendError(res, 404, 'source-not-found', '书源不存在')
  sendJson(res, 200, { ok: true, removed: sourceId })
}

/* ------------------------------------------------------------- classify/tts -- */

async function classifyBookApi(req, res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  const body = (await readJson(req, LIMIT_SMALL)) ?? {}
  const result = classifyBook({
    title: typeof body.title === 'string' ? body.title : book.title,
    author: typeof body.author === 'string' ? body.author : book.author,
    intro: typeof body.intro === 'string' ? body.intro : '',
    kind: typeof body.kind === 'string' ? body.kind : '',
    tags: typeof body.tags === 'string' ? body.tags : '',
  })
  const updated = state.store.updateBook(id, { category: result.category })
  sendJson(res, 200, { ok: true, book: updated, category: result.category, scores: result.scores })
}

async function readAloud(req, res, state, query) {
  const body = await readJson(req, LIMIT_TTS)
  const text = typeof body?.text === 'string' ? body.text : ''
  if (!text.trim()) return sendError(res, 400, 'empty-text', '没有可朗读的文字')
  if (text.length > 5000) return sendError(res, 400, 'too-long', '朗读文本过长，请分段发送')
  const requested = (typeof body?.voice === 'string' && body.voice ? body.voice : query.get('voice') ?? '') || 'auto'
  const chosen = pickVoice({
    explicit: requested === 'auto' ? '' : requested,
    category: typeof body?.category === 'string' ? body.category : '',
    text,
  })
  let actualVoice = chosen.voice
  try {
    const audio = await synthesize(text, {
      voice: chosen.voice,
      onVoice: (voice) => { actualVoice = voice },
      rate: typeof body?.rate === 'string' ? body.rate : '+0%',
      pitch: typeof body?.pitch === 'string' ? body.pitch : '+0Hz',
    })
    if (res.writableEnded) return undefined
    const actual = pickVoice({ explicit: actualVoice })
    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'cache-control': 'no-store',
      'content-length': audio.length,
      'x-dsh-voice': actualVoice,
      'x-dsh-voice-name': encodeURIComponent(actual.name),
      'x-dsh-voice-style': encodeURIComponent(actual.style),
    })
    res.end(audio)
  } catch (error) {
    if (error instanceof TtsError) return sendError(res, error.code === 'timeout' ? 504 : 502, error.code, error.message)
    throw error
  }
}

async function patchProgress(req, res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  const body = await readJson(req, LIMIT_SMALL)
  const updated = state.store.updateProgress(id, {
    chapterIndex: body?.chapterIndex,
    offsetChars: body?.offsetChars,
    percent: body?.percent,
  })
  sendJson(res, 200, { ok: true, progress: updated.progress })
}

function deleteBook(res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  state.store.deleteBook(id)
  sendJson(res, 200, { ok: true, id })
}

async function putChapters(req, res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  const body = await readJson(req, LIMIT_CHAPTERS)
  if (!body || typeof body !== 'object' || !Array.isArray(body.chapters)) {
    return sendError(res, 400, 'invalid-chapters', '需要 chapters 数组')
  }
  // The store sorts, dedupes and pins the first chapter to offset 0; a client
  // that sends a broken table gets a repaired one instead of a write failure.
  const saved = state.store.writeChapters(id, body.chapters)
  if (!saved) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  sendJson(res, 200, { ok: true, book: saved.book, chapters: saved.chapters })
}

async function addBookmark(req, res, state, id, book) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  const body = await readJson(req, LIMIT_SMALL)
  if (!body || typeof body !== 'object') return sendError(res, 400, 'invalid-body', '请求体必须是 JSON 对象')
  const saved = state.store.addBookmark(id, body)
  if (!saved) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  sendJson(res, saved.created ? 201 : 200, { ok: true, bookmark: saved.bookmark, created: saved.created })
}

function deleteBookmark(res, state, id, book, bookmarkId) {
  if (!book) return sendError(res, 404, 'book-not-found', '书不存在或已删除')
  if (!state.store.removeBookmark(id, bookmarkId)) {
    return sendError(res, 404, 'bookmark-not-found', '书签不存在或已删除')
  }
  sendJson(res, 200, { ok: true, removed: bookmarkId })
}

async function patchPrefs(req, res, state) {
  const body = await readJson(req, LIMIT_SMALL)
  const prefs = state.store.updatePrefs(sanitizePrefs({ ...state.store.prefs(), ...(body ?? {}) }))
  sendJson(res, 200, { ok: true, prefs })
}

/* ----------------------------------------------------------------- helpers -- */

/**
 * Prefix routes may or may not strip the mount path before invoking the
 * handler. Tolerate both so routing never depends on that detail.
 */
function parseRequest(req) {
  const raw = req.url ?? '/'
  const queryAt = raw.indexOf('?')
  let pathname = queryAt === -1 ? raw : raw.slice(0, queryAt)
  if (pathname.startsWith(API_PREFIX)) pathname = pathname.slice(API_PREFIX.length) || '/'
  return { method: (req.method ?? 'GET').toUpperCase(), path: pathname || '/' }
}

/** Bounded JSON body reader: `content-length` first, then a running total. */
async function readJson(req, limit) {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) throw new ApiError(413, 'too-large', '请求体过大')

  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new ApiError(413, 'too-large', '请求体过大')
    chunks.push(chunk)
  }
  if (!total) return null
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError(400, 'invalid-json', '请求体不是合法 JSON')
  }
}

class ApiError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function oneOf(value, ...candidates) {
  return candidates.includes(value)
}

/**
 * Map a thrown error onto the documented envelope. Returns false when the
 * error was not ours, so the caller can log it as an unhandled failure.
 */
function respondError(res, error) {
  if (res.writableEnded) return true
  if (error instanceof ApiError) {
    sendError(res, error.status, error.code, error.message)
    return true
  }
  if (error instanceof StoreError) {
    const clientFault = error.code === 'invalid-id' || error.code === 'invalid-text' || error.code === 'empty-text'
    sendError(res, clientFault ? 400 : 500, error.code, error.message)
    return true
  }
  if (error instanceof SourceError) {
    sendError(res, 400, error.code, error.message)
    return true
  }
  sendError(res, 500, 'internal-error', messageOf(error))
  return false
}

function sendJson(res, status, body) {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function sendError(res, status, error, message) {
  sendJson(res, status, { ok: false, error, message })
}

function describe(req) {
  return `${req.method ?? 'GET'} ${req.url ?? '/'}`
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function log(ctx, message) {
  try {
    ctx?.logger?.info?.(`[${PLUGIN_NAME}] ${message}`)
  } catch {
    /* logging must never break the plugin */
  }
}

/**
 * Resolve the profile that is actually running, in the same order the shipped
 * clients use: profileContext service → DSH_PROFILE_DIR → --profile → DSH_PROFILE
 * → 'web'. The data directory hangs off the resulting profile directory.
 */
function resolveCurrentProfile(ctx) {
  const homeDir = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME : join(homedir(), '.dsh')

  const launched = ctx.get('profileContext')
  const launchedName = typeof launched?.name === 'string' && launched.name.trim() ? launched.name.trim() : null
  const launchedDir = typeof launched?.dir === 'string' && isAbsolute(launched.dir) ? launched.dir : null

  const dirFromEnv = isAbsolute(process.env.DSH_PROFILE_DIR ?? '') ? process.env.DSH_PROFILE_DIR : null
  const nameFromArgv = readProfileArg(process.argv)
  const nameFromEnv = process.env.DSH_PROFILE && process.env.DSH_PROFILE.trim() ? process.env.DSH_PROFILE.trim() : null

  const profileDir = launchedDir ?? dirFromEnv ?? join(homeDir, 'profiles', launchedName ?? nameFromArgv ?? nameFromEnv ?? 'web')
  return { name: launchedName ?? nameFromArgv ?? nameFromEnv ?? basename(profileDir) ?? 'web', profileDir: resolve(profileDir) }
}

function readProfileArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--profile' && typeof argv[i + 1] === 'string' && argv[i + 1].trim() && !argv[i + 1].startsWith('-')) {
      return argv[i + 1].trim()
    }
    if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length).trim()
      if (value) return value
    }
  }
  return null
}
