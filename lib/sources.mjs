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
import { BOOK_CATEGORIES, normalizeText } from './store.mjs'

export class SourceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SourceError'
    this.code = code
  }
}

export const SEARCH_RESULT_MAX = 30

const FETCH_TIMEOUT = 9000
const IMPORT_IDLE_TIMEOUT = 180_000
const IMPORT_CONCURRENCY = 4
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

async function fetchPage(url, source, timeout = FETCH_TIMEOUT, signal) {
  const host = (() => {
    try {
      return new URL(url).host
    } catch {
      return url
    }
  })()
  let response
  const controller = new AbortController()
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    response = await fetch(url, { headers: sourceHeaders(source), signal: requestSignal, redirect: 'follow' })
    if (!response.ok) throw new SourceError('http', `请求 ${host} 返回 HTTP ${response.status}`)
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > MAX_PAGE_BYTES) throw new SourceError('too-large', `${host} 页面超过 4 MB，已跳过`)
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > MAX_PAGE_BYTES) throw new SourceError('too-large', `${host} 页面超过 4 MB，已跳过`)
    return decodePage(buffer, response.headers.get('content-type'))
  } catch (error) {
    if (error instanceof SourceError) throw error
    if (controller.signal.aborted) throw new SourceError('timeout', `读取 ${host} 页面超时`)
    throw new SourceError('network', `请求 ${host} 失败: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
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

const TAIL_EXTRACTORS = new Set(['text', 'textnodes', 'owntext', 'href', 'src', 'html', 'content', 'value', 'url', 'abs'])

function parseStep(step) {
  const bracket = /^(.*?)\[(\d+)\]$/.exec(step)
  if (bracket) return { kind: bracket[1], arg: '', index: Number(bracket[2]) }
  const attr = /^\[([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]$/.exec(step)
  if (attr) return { kind: 'attr', arg: attr[1].toLowerCase(), value: attr[2] ?? attr[3] ?? attr[4] ?? null, index: null }
  const m = /^(class|id|tag|text|children|descendant|all|children)(?:\.(.*))?$/.exec(step)
  if (!m) return null
  let arg = m[2] ?? ''
  let index = null
  let exclude = null
  const bang = arg.indexOf('!')
  if (bang >= 0) {
    exclude = arg.slice(bang + 1).split(':').map((n) => Number(n)).filter((n) => Number.isInteger(n))
    arg = arg.slice(0, bang)
  }
  const idx = /^(.*)\.(\d+)$/.exec(arg)
  if (idx && !['all', 'children', 'descendant'].includes(m[1])) {
    arg = idx[1]
    index = Number(idx[2])
  }
  return { kind: m[1], arg, index, exclude }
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
  } else if (parsed.kind === 'attr') {
    for (const node of nodes) {
      out.push(...descendants(node).filter((el) => {
        const value = el.attrs?.[parsed.arg]
        return value !== undefined && (parsed.value === null || value === parsed.value)
      }))
    }
  }
  if (parsed.exclude?.length) {
    const size = out.length
    const skip = new Set(parsed.exclude.map((n) => (n < 0 ? size + n : n)))
    out = out.filter((_, i) => !skip.has(i))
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
    else if (name === 'html') out.push(innerHtml(node))
    else if (name === 'content') out.push(attrs.content !== undefined ? attrs.content : innerHtml(node))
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
  // Legado post-processing: `selector@extract##regex##replacement`.
  const hash = raw.indexOf('##')
  if (hash >= 0) {
    const selector = raw.slice(0, hash).trim()
    const [pattern, replacement = ''] = raw.slice(hash + 2).split('##')
    if (!pattern) return []
    try {
      const values = selector
        ? selectLegado(selector, source, base)
        : [source !== null && typeof source === 'object' ? nodeText(source) : String(source ?? '')]
      const re = new RegExp(pattern, 'gm')
      return values.map((value) => String(value ?? '').replace(re, replacement))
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
  if (parts.length === 1 && TAIL_EXTRACTORS.has(parts[0].toLowerCase())) {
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
    enabled: true,
    ruleSearch: normalizeRuleObject(raw.ruleSearch),
    ...(raw.ruleExplore && typeof raw.ruleExplore === 'object' ? { ruleExplore: normalizeRuleObject(raw.ruleExplore) } : {}),
    ruleBookInfo: normalizeRuleObject(raw.ruleBookInfo),
    ruleToc: normalizeRuleObject(raw.ruleToc),
    ruleContent: normalizeRuleObject(raw.ruleContent),
    ...(String(raw.exploreUrl ?? '').trim() ? { exploreUrl: String(raw.exploreUrl).trim().slice(0, 4000) } : {}),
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
  for (const raw of list) {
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

function collectResults(source, ruleSet, page, base, extra) {
  const listRule = String(ruleSet?.bookList ?? '').trim()
  if (!listRule) return []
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
    const name = pickField(String(ruleSet?.name ?? '').trim(), item, base).replace(/\s+/g, ' ').trim()
    const bookUrl = pickField(String(ruleSet?.bookUrl ?? '').trim(), item, base)
    if (!name || !bookUrl) continue
    out.push({
      sourceId: source.id,
      sourceName: source.name,
      name: name.slice(0, 200),
      author: pickField(String(ruleSet?.author ?? '').trim(), item, base).slice(0, 80),
      bookUrl: absoluteUrl(base, bookUrl),
      intro: pickField(String(ruleSet?.intro ?? '').trim(), item, base).slice(0, 400),
      kind: pickField(String(ruleSet?.kind ?? '').trim(), item, base).slice(0, 80),
      coverUrl: absoluteUrl(base, pickField(String(ruleSet?.coverUrl ?? '').trim(), item, base)),
      ...extra,
    })
  }
  return out
}

export function parseSearchResults(source, page, keyword) {
  return collectResults(source, source?.ruleSearch, page, source.url ?? '', { keyword })
}

export async function searchSource(source, keyword) {
  const word = String(keyword ?? '').trim()
  if (!word) throw new SourceError('invalid-query', '请输入要搜索的书名或作者')
  const { url: templateUrl } = searchUrlFor(source, word, 1)
  const url = absoluteUrl(source.url, templateUrl)
  const page = await fetchPage(url, source)
  return parseSearchResults(source, page, word)
}

/* ---------------------------------------------------------------- explore -- */

/**
 * The imported demo sources came without explore rules. These presets are kept
 * here (not written into the user's sources.json) so a re-import of the same
 * site still gets category browsing. `exploreUrl` uses Legado's one-per-line
 * `label::url` form; `{{page}}` is filled with 1 for the first page.
 */
const EXPLORE_PRESETS = {
  'pfwx.com': {
    exploreUrl: [
      '武侠仙侠::http://www.pksge.la/wuxia/',
      '玄幻魔法::http://www.pksge.la/xuanhuan/',
      '历史军事::http://www.pksge.la/lishi/',
      '都市言情::http://www.pksge.la/doushi/',
      '科幻灵异::http://www.pksge.la/kehuan/',
      '网游竞技::http://www.pksge.la/wangyou/',
      '其他小说::http://www.pksge.la/qita/',
    ].join('\n'),
    ruleExplore: {
      bookList: 'class.sf-grid@tag.tr',
      name: 'tag.td.1@tag.a.0@text',
      bookUrl: 'tag.td.1@tag.a.0@href',
      author: 'tag.td.3@text',
      kind: 'tag.td.0@text',
    },
  },
  'yetianlian.com': {
    exploreUrl: [
      '玄幻小说::/fenlei/1/1.html',
      '仙侠小说::/fenlei/2/1.html',
      '都市小说::/fenlei/3/1.html',
      '军史小说::/fenlei/4/1.html',
      '网游小说::/fenlei/5/1.html',
      '科幻小说::/fenlei/6/1.html',
      '恐怖小说::/fenlei/7/1.html',
    ].join('\n'),
    ruleExplore: {
      bookList: 'class.item',
      name: 'tag.dt@tag.a@text',
      bookUrl: 'tag.dt@tag.a@href',
      author: 'tag.dt@tag.span@text',
      intro: 'tag.dd@text',
      coverUrl: 'tag.img@src',
    },
  },
  'xuanhuange.info': {
    exploreUrl: [
      '玄幻::/sort1/1/',
      '武侠::/sort2/1/',
      '都市::/sort3/1/',
      '历史::/sort4/1/',
      '言情::/sort5/1/',
      '科幻::/sort7/1/',
      '恐怖::/sort8/1/',
    ].join('\n'),
    ruleExplore: {
      bookList: 'id.sitebox@tag.dl',
      name: 'tag.dd@tag.h3@tag.a@text',
      bookUrl: 'tag.dd@tag.h3@tag.a@href',
      author: 'class.book_other@tag.span.0@text',
      intro: 'class.book_des@text',
      coverUrl: 'tag.img@src',
    },
  },
  'txtshuku.org': {
    exploreUrl: [
      '玄幻奇幻::/mulu/1.html',
      '武侠仙侠::/mulu/2.html',
      '都市言情::/mulu/3.html',
      '历史军事::/mulu/4.html',
      '科幻灵异::/mulu/5.html',
      '网游竞技::/mulu/6.html',
      '女频频道::/mulu/7.html',
    ].join('\n'),
    ruleExplore: {
      bookList: 'id.sitebox@tag.dl',
      name: 'tag.a.1@text',
      bookUrl: 'tag.a.1@href',
      author: 'class.book_other.0@tag.span.0@text',
      intro: 'class.book_des@text',
      kind: 'class.book_other.0@tag.span.1@text&&class.book_other.0@tag.span.2@text',
    },
  },
  'booksky.cc': {
    exploreUrl: [
      '玄幻::/category/xuanhuan/',
      '奇幻::/category/qihuan/',
      '武侠::/category/wuxia/',
      '仙侠::/category/xianxia/',
      '都市::/category/dushi/',
      '历史::/category/lishi/',
      '军事::/category/junshi/',
      '游戏::/category/youxi/',
      '竞技::/category/jingji/',
      '科幻::/category/kehuan/',
      '灵异::/category/lingyi/',
      '同人::/category/tongren/',
      '女生::/category/nvsheng/',
      '其他::/category/qita/',
    ].join('\n'),
    ruleExplore: {
      bookList: 'class.librarylist@tag.li',
      name: 'class.info@tag.span.0@tag.a@text',
      bookUrl: 'class.info@tag.span.0@tag.a@href',
      author: 'class.info@tag.span.1@text##作者：',
      intro: 'class.intro@text',
      coverUrl: 'class.pt-ll-l@tag.a@tag.img@src',
    },
  },
  'ujxs.com': {
    exploreUrl: [
      '玄幻奇幻::/xuanhuan/',
      '仙侠修真::/wuxia/',
      '都市青春::/dushi/',
      '历史军事::/lishi/',
      '游戏动漫::/youxi/',
      '科幻灵异::/kehuan/',
      '女生言情::/yanqing/',
    ].join('\n'),
    ruleExplore: {
      bookList: 'id.sitembox@tag.dl',
      name: 'tag.a.1@text',
      bookUrl: 'tag.a.1@href',
      author: 'class.book_other.0@tag.span.0@text',
      intro: 'class.book_des@text',
      coverUrl: 'tag.img@src',
    },
  },
}

function sourceHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase()
  } catch {
    return ''
  }
}

/** Imported/manual explore rules win; otherwise the bundled site preset applies. */
export function exploreRulesFor(source) {
  const own = source?.ruleExplore
  if (own && typeof own === 'object' && String(own.bookList ?? '').trim()) return own
  return EXPLORE_PRESETS[sourceHost(source?.url)]?.ruleExplore ?? null
}

export function exploreUrlFor(source) {
  const own = String(source?.exploreUrl ?? '').trim()
  if (own) return own
  return EXPLORE_PRESETS[sourceHost(source?.url)]?.exploreUrl ?? ''
}

/** Map a site's category label (e.g. 都市言情) onto one of BOOK_CATEGORIES. */
export function canonicalCategory(label) {
  const text = String(label ?? '').trim()
  if (!text) return CATEGORY_OTHER
  if (/军史/.test(text)) return '军事'
  if (/女生/.test(text) && !/都市/.test(text)) return '言情'
  const guess = classifyBook({ kind: text })
  if (guess.score > 0) return guess.category
  return BOOK_CATEGORIES.find((name) => text.includes(name)) ?? CATEGORY_OTHER
}

/** All category channels of one source: [{ label, category, url }]. */
export function exploreChannels(source) {
  if (!exploreRulesFor(source)) return []
  const text = exploreUrlFor(source)
  if (!text) return []
  const out = []
  const seen = new Set()
  for (const line of text.split(/\r?\n|&&/)) {
    const value = line.trim()
    if (!value || value.startsWith('#') || value.startsWith('//')) continue
    const sep = value.lastIndexOf('::')
    if (sep <= 0) continue
    const label = value.slice(0, sep).trim()
    const template = value.slice(sep + 2).trim()
    if (!label || !template) continue
    const url = absoluteUrl(source.url ?? '', fillTemplate(template, { page: 1, pageNo: 1 }))
    if (!/^https?:\/\//i.test(url)) continue
    const key = `${label}\n${url}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ label, category: canonicalCategory(label), url })
  }
  return out
}

export function parseExploreResults(source, page, channel) {
  const rules = exploreRulesFor(source)
  if (!rules) return []
  const category = channel?.category ?? canonicalCategory(channel?.label)
  return collectResults(source, rules, page, channel?.url || source.url || '', {
    keyword: '',
    label: channel?.label ?? '',
    category,
  })
}

/** Fetch every channel of one canonical category for one source. */
export async function exploreSource(source, category) {
  const wanted = String(category ?? '').trim()
  if (!wanted) throw new SourceError('invalid-category', '缺少分类')
  if (!exploreRulesFor(source)) return []
  const channels = exploreChannels(source).filter((channel) => channel.category === wanted)
  const out = []
  const seen = new Set()
  let firstError = null
  for (const channel of channels) {
    try {
      const page = await fetchPage(channel.url, source)
      for (const item of parseExploreResults(source, page, channel)) {
        if (seen.has(item.bookUrl)) continue
        seen.add(item.bookUrl)
        out.push(item)
        if (out.length >= SEARCH_RESULT_MAX) return out
      }
    } catch (error) {
      if (!firstError) firstError = error
    }
  }
  if (!out.length && firstError) throw firstError
  return out
}

/** Categories available across the enabled sources (ordered like BOOK_CATEGORIES). */
export function exploreCatalog(sources) {
  const byCategory = new Map()
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || source.enabled === false) continue
    const labels = new Map()
    for (const channel of exploreChannels(source)) {
      if (!labels.has(channel.category)) labels.set(channel.category, new Map())
      labels.get(channel.category).set(channel.label, true)
    }
    for (const [category, labelMap] of labels) {
      if (!byCategory.has(category)) byCategory.set(category, [])
      byCategory.get(category).push({ sourceId: source.id, sourceName: source.name, labels: [...labelMap.keys()] })
    }
  }
  const order = [...BOOK_CATEGORIES, ...byCategory.keys()]
  return order
    .filter((name, index) => order.indexOf(name) === index)
    .filter((name) => byCategory.has(name))
    .map((category) => ({ category, sources: byCategory.get(category) }))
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

export async function fetchChapterList(source, bookUrl, signal) {
  const page = await fetchPage(bookUrl, source, FETCH_TIMEOUT, signal)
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
      if (tocUrl !== bookUrl) tocPage = await fetchPage(tocUrl, source, FETCH_TIMEOUT, signal)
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

export async function importBookFromSource(source, bookUrl, { onProgress, previousChapters } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), IMPORT_IDLE_TIMEOUT)
  try {
    return await downloadSourceBook(source, bookUrl, { onProgress, previousChapters, signal: controller.signal, advance: () => timer.refresh() })
  } finally {
    clearTimeout(timer)
  }
}

async function downloadSourceBook(source, bookUrl, { onProgress, previousChapters, signal, advance }) {
  const timeoutError = () => new SourceError('import-timeout', '连续 3 分钟未下载到新正文，请重试或切换书源')
  let info
  try {
    info = await fetchChapterList(source, bookUrl, signal)
  } catch (error) {
    if (signal.aborted) throw timeoutError()
    throw error
  }
  if (!info.chapters.length) throw new SourceError('no-chapters', '书源没有解析出目录')
  let chapters = info.chapters
  if (previousChapters) {
    if (chapters.length === previousChapters.length && previousChapters.every((chapter, i) => chapter.title === chapters[i].title)) return null
    if (chapters.length < previousChapters.length || previousChapters.some((chapter, i) => chapter.title !== chapters[i].title)) {
      throw new SourceError('chapter-list-changed', '书源目录与本地章节不一致，为避免重复或错序，未修改原书')
    }
    chapters = chapters.slice(previousChapters.length)
  }
  const collected = new Array(chapters.length)
  let cursor = 0
  let done = 0
  let failed = 0
  onProgress?.(0, chapters.length)
  const worker = async () => {
    while (!signal.aborted && cursor < chapters.length) {
      const i = cursor++
      const chapter = chapters[i]
      try {
        const page = await fetchPage(chapter.url, source, FETCH_TIMEOUT, signal)
        const text = parseChapterContent(source, page, chapter.url)
        if (!text.trim()) failed += 1
        else if (!signal.aborted) advance()
        collected[i] = { title: chapter.title, text: text.trim() ? text : '（本章正文为空或需要登录）' }
      } catch {
        failed += 1
        collected[i] = { title: chapter.title, text: '（本章加载失败）' }
      }
      if (!signal.aborted) onProgress?.(++done, chapters.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(IMPORT_CONCURRENCY, chapters.length) }, () => worker()))
  if (signal.aborted) throw timeoutError()
  if (failed === chapters.length) throw new SourceError('no-content', '所有章节均未读到正文，请切换书源')
  if (previousChapters && failed > 0) throw new SourceError('incomplete-update', `有 ${failed} 章未能下载，原书未修改，请重试`)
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
