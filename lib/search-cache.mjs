/**
 * dsh-novels — local search cache.
 *
 * Every cross-source search keeps its per-source results in
 * `<dataDir>/cache/search/<sha1(keyword)>.json`, so repeating a search can
 * paint cached rows immediately while the fresh query runs in the background.
 * Entries expire after seven days; the folder is host-internal state and no
 * route exposes it.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SEARCH_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

export function normalizeSearchKeyword(keyword) {
  return String(keyword ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

export function searchCacheDir(dataDir) {
  return join(dataDir, 'cache', 'search')
}

export function searchCacheFile(dataDir, keyword) {
  const digest = createHash('sha1').update(normalizeSearchKeyword(keyword)).digest('hex')
  return join(searchCacheDir(dataDir), `${digest}.json`)
}

function freshEntries(entries, now) {
  const kept = {}
  if (!entries || typeof entries !== 'object') return kept
  for (const [sourceId, entry] of Object.entries(entries)) {
    if (!entry || !Number.isFinite(entry.at) || now - entry.at >= SEARCH_CACHE_TTL_MS) continue
    if (!Array.isArray(entry.results)) continue
    kept[sourceId] = {
      at: entry.at,
      sourceName: typeof entry.sourceName === 'string' ? entry.sourceName : '',
      results: entry.results,
    }
  }
  return kept
}

export function loadSearchCache(dataDir, keyword, now = Date.now()) {
  const file = searchCacheFile(dataDir, keyword)
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return { file, entries: freshEntries(raw?.entries, now) }
  } catch {
    return { file, entries: {} }
  }
}

export function saveSearchCache(dataDir, keyword, entries, now = Date.now()) {
  const file = searchCacheFile(dataDir, keyword)
  const clean = freshEntries(entries, now)
  if (!Object.keys(clean).length) {
    removeFile(file)
    return false
  }
  try {
    mkdirSync(searchCacheDir(dataDir), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ version: 1, keyword: String(keyword ?? '').trim(), updatedAt: now, entries: clean }), 'utf8')
    renameSync(temp, file)
    return true
  } catch {
    return false
  }
}

function removeFile(file) {
  try {
    unlinkSync(file)
  } catch {
    /* already gone */
  }
}

/** Drop expired entries (and empty/corrupt cache files) under the cache dir. */
export function pruneSearchCaches(dataDir, now = Date.now()) {
  const dir = searchCacheDir(dataDir)
  let removedFiles = 0
  let kept = 0
  let files
  try {
    files = readdirSync(dir, { withFileTypes: true })
  } catch {
    return { removedFiles, kept }
  }
  for (const item of files) {
    if (!item.isFile()) continue
    const file = join(dir, item.name)
    if (item.name.endsWith('.tmp')) {
      removeFile(file)
      continue
    }
    if (!item.name.endsWith('.json')) continue
    let raw
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      removeFile(file)
      removedFiles += 1
      continue
    }
    const clean = freshEntries(raw?.entries, now)
    const count = Object.keys(clean).length
    if (!count) {
      removeFile(file)
      removedFiles += 1
      continue
    }
    kept += count
    if (count !== Object.keys(raw?.entries ?? {}).length) {
      try {
        const temp = `${file}.${process.pid}.tmp`
        writeFileSync(temp, JSON.stringify({ ...raw, entries: clean }), 'utf8')
        renameSync(temp, file)
      } catch {
        /* keep the unpruned file for a later sweep */
      }
    }
  }
  return { removedFiles, kept }
}
