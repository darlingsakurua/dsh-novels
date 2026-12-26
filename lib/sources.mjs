/**
 * dsh-novels — Legado-style declarative book sources.
 *
 * A "book source" is a JSON object in the spirit of Legado (阅读): a search URL
 * template plus selector rules for the search list, the table of contents and
 * the chapter body. We deliberately support the *declarative* subset only:
 *
 *   - `searchUrl` templates with `{{key}}` / `{{searchKey}}` / `{{page}}`
 *   - HTML selectors: `class.x`, `id.x`, `tag.a`, `text.x`, `children`, indexes
 *     (`.0`), and the tail extractors `@text`, `@href`, `@src`, `@html`
 *   - JSONPath-lite on JSON responses: `$.data.list[*].name`
 *   - `&&` joins and `||` fallbacks
 *   - a plain `##regex##replacement` rule at the end
 *
 * JavaScript rules (`@js:`, `<js>`) are deliberately NOT executed. Running
 * arbitrary code from a downloaded source in the Harness host would be an
 * unconfined script engine; such rules simply produce no result.
 */
import { normalizeText } from './store.mjs'

export class SourceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SourceError'
    this.code = code
  }
}

export const SOURCE_IMPORT_MAX = 200
export const SEARCH_RESULT_MAX = 30
export const IMPORT_CHAPTER_MAX = 500

const FETCH_TIMEOUT = 9000
const MAX_PAGE_BYTES = 4 * 1024 * 1024

/* ---------------------------------------------------------------- http -- */

function absoluteUrl(base, href) {
  const raw = String(href ?? '').trim()
  if (!raw) return ''
  try {
    return new URL(raw, base).toString()
  } catch {
    return raw
  }
}

function sourceHeaders(source) {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  }
  if (source?.header && typeof source.header === 'object') {
    for (const [key, value] of Object.entries(source.header)) {
      if (typeof value === 'string' && key && key.length < 120) headers[key] = value
    }
  } else if (typeof source?.header === 'string') {
    try {
      const parsed = JSON.parse(source.header)
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string' && key && key.length < 120) headers[key] = value
        }
      }
    } catch {
      /* a non-JSON header field is ignored */
    }
  }
  return headers
}

function decodePage(buffer, contentType) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  let charset = ''
  const headerMatch = /charset\s*=\s*"?([\w-]+)/i.exec(contentType ?? '')
  if (headerMatch) charset = headerMatch[1].toLowerCase()
  if (!charset) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 4096)))
    const meta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head) ?? /charset\s*=\s*["']?([\w-]+)/i.exec(head)
    if (meta) charset = meta[1].toLowerCase()
  }
  if (charset === 'gb2312' || charset === 'gbk') charset = 'gb18030'
  const label = charset || 'utf-8'
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes)
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  }
}

async function fetchPage(url, source, timeout = FETCH_TIMEOUT) {
  const host = (() => {
    try {
      return new URL(url).host
    } catch {
      return url
    }
  })()
  let response
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    response = await fetch(url, { headers: sourceHeaders(source), signal: controller.signal, redirect: 'follow' })
  } catch (error) {
    throw new SourceError('network', `请求 ${host} 失败: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) throw new SourceError('http', `请求 ${host} 返回 HTTP ${response.status}`)
  const length = Number(response.headers.get('content-length') ?? 0)
  if (length > MAX_PAGE_BYTES) throw new SourceError('too-large', `${host} 页面超过 4 MB，已跳过`)
  const buffer = await response.arrayBuffer()
  if (buffer.byteLength > MAX_PAGE_BYTES) throw new SourceError('too-large', `${host} 页面超过 4 MB，已跳过`)
  return decodePage(buffer, response.headers.get('content-type'))
}

/* ----------------------------------------------------------- html tree -- */

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const BLOCK_TAGS = new Set(['p', 'div', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'blockquote', 'pre'])

function decodeEntities(value) {
  return String(value ?? '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body) => {
    const lower = body.toLowerCase()
    if (lower === 'amp') return '&'
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos' || lower === 'nbsp') return lower === 'nbsp' ? ' ' : "'"
    if (lower[0] === '#') {
      const code = lower[1] === 'x' ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10)
      if (Number.isFinite(code) && code > 0 && code < 0x110000) {
        try {
          return String.fromCodePoint(code)
        } catch {
          return whole
        }
      }
    }
    return whole
  })
}

function parseAttributes(text) {
  const attrs = {}
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  let match
  while ((match = re.exec(text)) !== null) {
    const name = match[1].toLowerCase()
    attrs[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '')
  }
  return attrs
}

function findTagEnd(text, from) {
  let quote = ''
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '>') return i
  }
  return text.length - 1
}

function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [] }
  const stack = [root]
  const text = String(html ?? '')
  let i = 0
  const addText = (value) => {
    if (!value) return
    const top = stack[stack.length - 1]
    const last = top.children[top.children.length - 1]
    if (typeof last === 'string') top.children[top.children.length - 1] = last + value
    else top.children.push(value)
  }
  while (i < text.length) {
    const lt = text.indexOf('<', i)
    if (lt === -1) {
      addText(text.slice(i))
      break
    }
    if (lt > i) addText(text.slice(i, lt))
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt)
      i = end === -1 ? text.length : end + 3
      continue
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt)
      addText(text.slice(lt + 9, end === -1 ? text.length : end))
      i = end === -1 ? text.length : end + 3
      continue
    }
    if (text[lt + 1] === '!' || text[lt + 1] === '?') {
      const end = text.indexOf('>', lt)
      i = end === -1 ? text.length : end + 1
      continue
    }
    const gt = findTagEnd(text, lt + 1)
    const raw = text.slice(lt + 1, gt)
    i = gt + 1
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim().toLowerCase().split(/\s/)[0]
      for (let k = stack.length - 1; k > 0; k -= 1) {
        if (stack[k].tag === name) {
          stack.length = k
          break
        }
      }
      continue
    }
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(raw)
    if (!nameMatch) continue
    const tag = nameMatch[0].toLowerCase()
    const selfClosing = raw.trimEnd().endsWith('/')
    const node = { tag, attrs: parseAttributes(raw.slice(nameMatch[0].length).replace(/\/\s*$/, '')), children: [] }
    stack[stack.length - 1].children.push(node)
    if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(node)
  }
  return root
}

function nodeText(node) {
  if (typeof node === 'string') return node
  if (!node || !Array.isArray(node.children)) return ''
  let out = ''
  for (const child of node.children) {
    if (typeof child === 'string') out += child
    else {
      const inner = nodeText(child)
      out += BLOCK_TAGS.has(child.tag) ? `\n${inner}\n` : inner
    }
  }
  return out
}

function innerHtml(node) {
  if (typeof node === 'string') return node
  if (!node || !Array.isArray(node.children)) return ''
  return node.children
    .map((child) => {
      if (typeof child === 'string') return child
      const attrs = Object.entries(child.attrs ?? {})
        .map(([key, value]) => ` ${key}="${String(value).replace(/"/g, '&quot;')}"`)
        .join('')
      return `<${child.tag}${attrs}>${innerHtml(child)}</${child.tag}>`
    })
    .join('')
}

function walk(node, visit) {
  if (!node || typeof node === 'string') return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function descendants(node) {
  const out = []
  for (const child of node?.children ?? []) {
    if (typeof child === 'string') continue
    out.push(child)
    out.push(...descendants(child))
  }
  return out
}

function hasClass(node, name) {
  const value = node?.attrs?.class
  if (!value) return false
  return value.split(/\s+/).includes(name)
}

/* ------------------------------------------------------------- selectors -- */

const TAIL_EXTRACTORS = new Set(['text', 'owntext', 'href', 'src', 'html', 'content', 'value', 'url', 'abs'])

function parseStep(step) {
  const bracket = /^(.*?)\[(\d+)\]$/.exec(step)
  if (bracket) return { kind: bracket[1], arg: '', index: Number(bracket[2]) }
  const m = /^(class|id|tag|text|children|descendant|all|children)(?:\.(.*))?$/.exec(step)
  if (!m) return null
  let arg = m[2] ?? ''
  let index = null
  const idx = /^(.*)\.(\d+)$/.exec(arg)
  if (idx && !['all', 'children', 'descendant'].includes(m[1])) {
    arg = idx[1]
    index = Number(idx[2])
  }
  return { kind: m[1], arg, index }
}

function selectNodes(step, nodes) {
  const parsed = parseStep(step)
  if (!parsed) return []
  let out = []
  if (parsed.kind === 'children') {
    for (const node of nodes) {
      if (node && typeof node === 'object') out.push(...(node.children ?? []).filter((c) => typeof c !== 'string'))
    }
  } else if (parsed.kind === 'descendant' || parsed.kind === 'all') {
    for (const node of nodes) out.push(...descendants(node))
  } else if (parsed.kind === 'class') {
    for (const node of nodes) out.push(...descendants(node).filter((el) => hasClass(el, parsed.arg)))
  } else if (parsed.kind === 'id') {
    for (const node of nodes) out.push(...descendants(node).filter((el) => el.attrs?.id === parsed.arg))
  } else if (parsed.kind === 'tag') {
    for (const node of nodes) {
      out.push(...descendants(node).filter((el) => el.tag === String(parsed.arg || '').toLowerCase()))
    }
  } else if (parsed.kind === 'text') {
    const needle = parsed.arg
    for (const node of nodes) {
      out.push(...descendants(node).filter((el) => !needle || nodeText(el).includes(needle)))
    }
  }
  if (parsed.index !== null && parsed.index !== undefined) out = out[parsed.index] === undefined ? [] : [out[parsed.index]]
  return out
}

function extractTail(extractor, nodes, base) {
  const name = extractor.toLowerCase()
  const out = []
  for (const node of nodes) {
    if (typeof node === 'string') {
      if (name === 'text' || name === 'owntext' || name === 'content' || name === 'value') out.push(decodeEntities(node).trim())
      continue
    }
    const attrs = node.attrs ?? {}
    if (name === 'href' || name === 'url') out.push(absoluteUrl(base, attrs.href ?? attrs['data-href'] ?? ''))
    else if (name === 'src') out.push(absoluteUrl(base, attrs.src ?? attrs['data-src'] ?? attrs['data-original'] ?? ''))
    else if (name === 'html' || name === 'content') out.push(innerHtml(node))
    else if (name === 'value') out.push(attrs.value ?? '')
    else if (name === 'ownText' || name === 'owntext') {
      out.push((node.children ?? []).filter((c) => typeof c === 'string').join('').trim())
    } else out.push(decodeEntities(nodeText(node)).trim())
  }
  return out.filter((value) => value !== undefined && value !== null)
}

/** Strip HTML to plain text with paragraph breaks. */
export function htmlToText(value) {
  if (typeof value !== 'string') return ''
  let text = value.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, '\n')
  text = text.replace(/<[^>]+>/g, '')
  text = decodeEntities(text)
  text = text.replace(/\r\n?/g, '\n')
  return text
    .split('\n')
    .map((line) => line.replace(/[\t \u00a0]+/g, ' ').trim())
    .filter((line, i, list) => line !== '' || (i > 0 && list[i - 1] !== ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function queryJson(rule, data) {
  if (!rule.startsWith('$')) return null
  const steps = []
  const re = /\.\.?([^.\[\]]+)|\[(?:(\*)|(\d+)|'([^']+)'|"([^"]+)")\]/g
  let match
  while ((match = re.exec(rule)) !== null) {
    if (match[1] !== undefined) steps.push({ key: match[1] })
    else if (match[2] !== undefined) steps.push({ any: true })
    else if (match[3] !== undefined) steps.push({ index: Number(match[3]) })
    else steps.push({ key: match[4] ?? match[5] })
  }
  let current = [data]
  for (const step of steps) {
    const next = []
    for (const item of current) {
      if (item === null || item === undefined) continue
      if (step.any) {
        if (Array.isArray(item)) next.push(...item)
        else if (typeof item === 'object') next.push(...Object.values(item))
      } else if (step.index !== undefined) {
        if (Array.isArray(item) && item[step.index] !== undefined) next.push(item[step.index])
      } else if (typeof item === 'object' && item[step.key] !== undefined) next.push(item[step.key])
    }
    current = next
  }
  return current
}

/**
 * Run a Legado-ish selector against an HTML string or parsed JSON.
 * Returns an array of *nodes* (objects) for list rules, or of strings/values
 * for extraction rules.
 */
export function selectLegado(rule, source, base = '') {
  const raw = String(rule ?? '').trim()
  if (!raw) return []
  // A rule can be a regex: `pattern##replacement` (no leading selector).
  const regexRule = /^(.+?)(?:##([\s\S]*?))?$/.exec(raw)
  if (raw.includes('##')) {
    const [pattern, replacement] = raw.split('##')
    try {
      const re = new RegExp(pattern, 'gm')
      return [String(source ?? '').replace(re, replacement ?? '')]
    } catch {
      return []
    }
  }
  if (raw.startsWith('/')) {
    const end = raw.lastIndexOf('/')
    if (end > 0) {
      try {
        const re = new RegExp(raw.slice(1, end), raw.slice(end + 1).replace(/[^gimsuy]/g, ''))
        const m = String(source ?? '').match(re)
        return m ?? []
      } catch {
        return []
      }
    }
  }
  const isObject = source !== null && typeof source === 'object'
  const isHtmlNode = isObject && typeof source.tag === 'string' && Array.isArray(source.children)
  const isJsonSource = isObject && !isHtmlNode
  if (isJsonSource) {
    if (raw.startsWith('$')) return queryJson(raw, source)
    // JSON rules with a selector prefix are not supported; fall through.
    return []
  }
  const html = String(source ?? '')
  const parts = raw.split('@').map((part) => part.trim()).filter(Boolean)
  if (!parts.length) return []
  let extractor = null
  if (parts.length > 1 && TAIL_EXTRACTORS.has(parts[parts.length - 1].toLowerCase())) {
    extractor = parts.pop()
  }
  let nodes = isHtmlNode ? [source] : [parseHtml(html)]
  for (const part of parts) nodes = selectNodes(part, nodes)
  if (!extractor) return nodes
  return extractTail(extractor, nodes, base)
}

/** One scalar field: tries `||` alternatives then joins `&&` pieces with \n. */
export function pickField(rule, source, base = '') {
  if (typeof rule !== 'string' || !rule.trim()) return ''
  const alternatives = rule.split('||')
  for (const alternative of alternatives) {
    const parts = alternative.split('&&')
    const values = []
    for (const part of parts) {
      const result = selectLegado(part.trim(), source, base)
      const text = result
        .map((item) => (item === null || item === undefined ? '' : typeof item === 'object' ? nodeText(item).trim() : String(item).trim()))
        .filter(Boolean)
      values.push(text[0] ?? '')
    }
    const joined = values.filter(Boolean).join('\n').trim()
    if (joined) return joined
  }
  return ''
}

/* ------------------------------------------------------------ templates -- */

export function fillTemplate(template, values) {
  return String(template ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, key) => {
    const value = values[key]
    return value === undefined || value === null ? whole : String(value)
  })
}

function searchUrlFor(source, keyword, page = 1) {
  const template = String(source?.searchUrl ?? '').trim()
  if (!template) throw new SourceError('invalid-source', '书源没有 searchUrl')
  let url = template
  // Legado allows a trailing `,{...}` JSON options block.
  let options = null
  const comma = url.indexOf(',{')
  if (comma > 0) {
    try {
      options = JSON.parse(url.slice(comma + 1))
      url = url.slice(0, comma)
    } catch {
      options = null
    }
  }
  url = fillTemplate(url, {
    key: encodeURIComponent(keyword),
    searchKey: encodeURIComponent(keyword),
    page,
    pageNo: page,
    searchPage: page,
  })
  if (!url.includes(encodeURIComponent(keyword)) && !url.includes(keyword)) {
    // Some sources expect `searchKey` to be inserted without a placeholder.
  }
  return { url, options }
}

/* ---------------------------------------------------------------- source -- */

export function normalizeRuleObject(raw) {
  if (!raw || typeof raw !== 'object') return {}
  const out = {}
  for (const key of Object.keys(raw)) {
    const value = raw[key]
    if (typeof value === 'string' || typeof value === 'number') out[key] = String(value)
  }
  return out
}

/**
 * Turn one imported JSON entry into the shape we store. Unknown fields are
 * dropped; identity is the legacy `bookSourceUrl` + `bookSourceName`.
 */
export function normalizeSource(raw, existingId = null) {
  if (!raw || typeof raw !== 'object') return null
  const url = String(raw.bookSourceUrl ?? raw.sourceUrl ?? raw.url ?? '').trim()
  const name = String(raw.bookSourceName ?? raw.name ?? raw.title ?? '').trim()
  if (!url || !name) return null
  if (!/^https?:\/\//i.test(url)) return null
  const type = Number(raw.bookSourceType ?? 0)
  if (type !== 0) return null
  const group = String(raw.bookSourceGroup ?? raw.group ?? '').trim().slice(0, 120)
  const header = typeof raw.header === 'string' ? raw.header : raw.header && typeof raw.header === 'object' ? JSON.stringify(raw.header) : ''
  return {
    id: existingId ?? '',
    name: name.slice(0, 120),
    url: url.slice(0, 500),
    group,
    type: 'text',
    searchUrl: String(raw.searchUrl ?? '').trim().slice(0, 2000),
    searchCharset: String(raw.searchCharset ?? '').trim().slice(0, 30),
    header: header.slice(0, 4000),
    enabled: raw.enabled !== false,
    ruleSearch: normalizeRuleObject(raw.ruleSearch),
    ruleBookInfo: normalizeRuleObject(raw.ruleBookInfo),
    ruleToc: normalizeRuleObject(raw.ruleToc),
    ruleContent: normalizeRuleObject(raw.ruleContent),
  }
}

/** Accept a Legado export: `{books:[...]}` or a bare array / single source. */
export function parseSourcePayload(input) {
  let data = input
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data)
    } catch {
      throw new SourceError('invalid-source', '不是合法的 JSON')
    }
  }
  if (data && typeof data === 'object' && Array.isArray(data.books) && !data.bookSourceName) data = data.books
  const list = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : null
  if (!list) throw new SourceError('invalid-source', '书源格式无法识别')
  const out = []
  for (const raw of list.slice(0, 500)) {
    const source = normalizeSource(raw)
    if (source) out.push(source)
  }
  if (!out.length) throw new SourceError('invalid-source', '没有可用的 Legado 文本书源（需要 bookSourceName 与 bookSourceUrl）')
  return out
}

/* ---------------------------------------------------------------- search -- */

function rule(source, section, field) {
  return String(source?.[`rule${section}`]?.[field] ?? '').trim()
}

export function parseSearchResults(source, page, keyword) {
  const listRule = rule(source, 'Search', 'bookList')
  if (!listRule) return []
  const base = source.url ?? ''
  const isJson = page.trimStart().startsWith('{') || page.trimStart().startsWith('[')
  let data = page
  if (isJson) {
    try {
      data = JSON.parse(page)
    } catch {
      data = page
    }
  }
  let items = selectLegado(listRule, data, base)
  if (!Array.isArray(items)) items = []
  if (!items.length) return []
  const out = []
  for (const item of items.slice(0, SEARCH_RESULT_MAX)) {
    const name = pickField(rule(source, 'Search', 'name'), item, base).replace(/\s+/g, ' ').trim()
    const bookUrl = pickField(rule(source, 'Search', 'bookUrl'), item, base)
    if (!name || !bookUrl) continue
    out.push({
      sourceId: source.id,
      sourceName: source.name,
      name: name.slice(0, 200),
      author: pickField(rule(source, 'Search', 'author'), item, base).slice(0, 80),
      bookUrl: absoluteUrl(base, bookUrl),
      intro: pickField(rule(source, 'Search', 'intro'), item, base).slice(0, 400),
      kind: pickField(rule(source, 'Search', 'kind'), item, base).slice(0, 80),
      coverUrl: absoluteUrl(base, pickField(rule(source, 'Search', 'coverUrl'), item, base)),
      keyword,
    })
  }
  return out
}

export async function searchSource(source, keyword) {
  const word = String(keyword ?? '').trim()
  if (!word) throw new SourceError('invalid-query', '请输入要搜索的书名或作者')
  const { url: templateUrl } = searchUrlFor(source, word, 1)
  const url = absoluteUrl(source.url, templateUrl)
  const page = await fetchPage(url, source)
  return parseSearchResults(source, page, word)
}

/* ------------------------------------------------------------- chapters -- */

export function parseChapters(source, page, tocUrl) {
  const listRule = rule(source, 'Toc', 'chapterList')
  const nameRule = rule(source, 'Toc', 'chapterName')
  const urlRule = rule(source, 'Toc', 'chapterUrl')
  if (!listRule) return []
  const base = tocUrl || source.url || ''
  const isJson = page.trimStart().startsWith('{') || page.trimStart().startsWith('[')
  let data = page
  if (isJson) {
    try {
      data = JSON.parse(page)
    } catch {
      data = page
    }
  }
  let items = selectLegado(listRule, data, base)
  if (!Array.isArray(items)) items = []
  const out = []
  for (const item of items) {
    const title = pickField(nameRule, item, base).replace(/\s+/g, ' ').trim()
    const url = pickField(urlRule, item, base)
    if (!title || !url) continue
    out.push({ title: title.slice(0, 120), url: absoluteUrl(base, url) })
  }
  return out
}

export function parseChapterContent(source, page, pageUrl) {
  const contentRule = rule(source, 'Content', 'content')
  if (!contentRule) return ''
  const value = pickField(contentRule, page, pageUrl || source.url || '')
  const text = htmlToText(value)
  return normalizeText(text)
}

export async function fetchChapterList(source, bookUrl) {
  const page = await fetchPage(bookUrl, source)
  const infoName = pickField(rule(source, 'BookInfo', 'name'), page, bookUrl)
  const author = pickField(rule(source, 'BookInfo', 'author'), page, bookUrl)
  const intro = pickField(rule(source, 'BookInfo', 'intro'), page, bookUrl)
  const kind = pickField(rule(source, 'BookInfo', 'kind'), page, bookUrl)
  const tocRule = rule(source, 'BookInfo', 'tocUrl')
  let tocUrl = bookUrl
  let tocPage = page
  if (tocRule) {
    const candidate = pickField(tocRule, page, bookUrl)
    if (candidate) {
      tocUrl = absoluteUrl(bookUrl, candidate)
      if (tocUrl !== bookUrl) tocPage = await fetchPage(tocUrl, source)
    }
  }
  const chapters = parseChapters(source, tocPage, tocUrl)
  return { name: infoName, author, intro, kind, tocUrl, chapters }
}

/* ------------------------------------------------------------ classify -- */

/**
 * Keyword genres. The first matching group with the highest weighted score
 * wins; ties go to the earlier group. `kind`/tags (from the source) outweigh
 * the intro, and the title outweighs the intro too.
 */
export const GENRE_RULES = [
  { name: '玄幻', words: ['玄幻', '东方玄幻', '异界', '异世', '异域', '斗气', '武魂', '神域', '位面', '升级流', '灵气复苏'] },
  { name: '仙侠', words: ['仙侠', '修仙', '修真', '飞升', '剑仙', '道门', '洪荒', '封神', '求道'] },
  { name: '武侠', words: ['武侠', '江湖', '侠客', '剑侠', '国术', '低武'] },
  { name: '都市', words: ['都市', '现代言情', '现言', '总裁', '豪门', '校园', '职场', '神豪', '娱乐圈', '兵王', '鉴宝', '赘婿'] },
  { name: '历史', words: ['历史', '架空历史', '穿越', '三国', '大唐', '明朝', '宋朝', '清末', '争霸', '权臣', '种田文'] },
  { name: '军事', words: ['军事', '战争', '谍战', '特种兵', '抗战', '军旅'] },
  { name: '科幻', words: ['科幻', '星际', '末世', '末日', '废土', '赛博', '机械', '智械', '时空', '外星', '进化'] },
  { name: '悬疑', words: ['悬疑', '推理', '灵异', '惊悚', '恐怖', '诡异', '无限流', '规则怪谈', '盗墓', '刑侦'] },
  { name: '游戏', words: ['游戏', '网游', '竞技', '电竞', '虚拟现实', '全息'] },
  { name: '奇幻', words: ['奇幻', '魔法', '西幻', '剑与魔法', '魔导', '骑士', '精灵', '矮人', '巫师'] },
  { name: '言情', words: ['言情', '女频', '古言', '甜宠', '虐恋', '宫斗', '宅斗', '婚恋', '暗恋', '破镜重圆', '先婚后爱', '重生之'] },
  { name: '同人', words: ['同人', '二次元', '轻小说', '动漫', '综漫', '漫威', '火影', '海贼', '哈利波特'] },
  { name: '体育', words: ['体育', '足球', '篮球', '网球', '围棋'] },
]

export const CATEGORY_OTHER = '其他'

/** Confidence is just the winning score; callers may show it or ignore it. */
export function classifyBook({ title = '', author = '', intro = '', kind = '', tags = '' } = {}) {
  const fields = [
    ['title', String(title ?? ''), 5],
    ['kind', `${kind ?? ''} ${tags ?? ''}`, 6],
    ['intro', String(intro ?? ''), 1],
  ]
  let best = { category: CATEGORY_OTHER, score: 0 }
  const scores = {}
  for (const rule of GENRE_RULES) {
    let score = 0
    for (const [field, value, weight] of fields) {
      if (!value) continue
      for (const word of rule.words) {
        if (value.includes(word)) {
          score += weight
          // A keyword in a field can only count once per field.
          break
        }
      }
    }
    scores[rule.name] = score
    if (score > best.score) best = { category: rule.name, score }
  }
  // A title or kind hit is meaningful; an intro-only hit counts as well when
  // no stronger signal exists (score 1 would beat zero).
  return { category: best.score > 0 ? best.category : CATEGORY_OTHER, score: best.score, scores }
}

/* ----------------------------------------------------------------- import -- */

function joinedBookText(chapters) {
  // Chapters are joined with the heading line so the reader's layoutChapters
  // can trim it; the stored body therefore stays a plain readable txt.
  let text = ''
  const offsets = []
  for (const chapter of chapters) {
    const title = normalizeText(`\n\n${chapter.title}\n`).replace(/^\n+/, '\n\n')
    const body = chapter.text.trim()
    const start = text.length + (text.length ? 2 : 0)
    text += (text.length ? '\n\n' : '') + chapter.title + '\n' + body
    offsets.push({ title: chapter.title, start })
  }
  return { text, offsets }
}

export async function importBookFromSource(source, bookUrl, { onProgress } = {}) {
  const info = await fetchChapterList(source, bookUrl)
  if (!info.chapters.length) throw new SourceError('no-chapters', '书源没有解析出目录')
  const chapters = info.chapters.slice(0, IMPORT_CHAPTER_MAX)
  const collected = []
  let failed = 0
  for (let i = 0; i < chapters.length; i += 1) {
    const chapter = chapters[i]
    try {
      const page = await fetchPage(chapter.url, source)
      const text = parseChapterContent(source, page, chapter.url)
      if (!text.trim()) {
        failed += 1
        collected.push({ title: chapter.title, text: '（本章正文为空或需要登录）' })
      } else {
        collected.push({ title: chapter.title, text })
      }
    } catch {
      failed += 1
      collected.push({ title: chapter.title, text: '（本章加载失败）' })
    }
    if (typeof onProgress === 'function') onProgress(i + 1, chapters.length)
  }
  const { text, offsets } = joinedBookText(collected)
  return {
    name: info.name || chapterFallbackName(chapters),
    author: info.author || '',
    intro: info.intro || '',
    kind: info.kind || '',
    text: normalizeText(text),
    chapters: offsets,
    totalChapters: info.chapters.length,
    importedChapters: chapters.length,
    failedChapters: failed,
  }
}

function chapterFallbackName(chapters) {
  return chapters[0]?.title?.replace(/^\s+|\s+$/g, '').slice(0, 60) || '在线书籍'
}
