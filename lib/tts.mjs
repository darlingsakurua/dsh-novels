/**
 * dsh-novels — Edge read-aloud (TTS) helper.
 *
 * Edge's online speech service is reached over its WebSocket protocol with
 * the public Edge client token (the same one the Edge Read Aloud extension
 * uses). No account or API key is required. This module is Host-side only:
 * a browser page cannot set the custom headers/Origin the service wants.
 *
 * Three pieces live here:
 *   - `VOICES` / `pickVoice()`  the catalogue and the rule-based "适合的声音"
 *   - `splitSpeech()`           long chapters → ≤ 900 char requests
 *   - `synthesize()`            text → MP3 bytes (one WebSocket turn)
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'

export const EDGE_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
export const EDGE_VERSION_MS_GEC = '1-159.0.4402.55'
const CHROME_VERSION = '159.0.0.0'
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3'
const OUTPUT_FORMAT_HEADER = 'X-Microsoft-OutputFormat'

export class TtsError extends Error {
  constructor(code, message, detail = '') {
    super(message)
    this.name = 'TtsError'
    this.code = code
    this.detail = detail
  }
}

// Edge intermittently rate-limits the WebSocket handshake with HTTP 429
// ("Received network error or non-101 status code" in Node's WebSocket) and
// sometimes accepts the connection only after tens of seconds, or stops
// answering a reused socket. Retry transient failures (including a stalled
// turn) and keep only one synthesis in flight so the client's prefetch does
// not burst the endpoint into throttling. One slow attempt must not consume
// the whole budget: each attempt is capped so a fresh socket can be retried.
const TTS_MAX_ATTEMPTS = 4
const TTS_RETRY_DELAY_MS = 1200
const TTS_ATTEMPT_TIMEOUT_MS = 20000
const TTS_REUSE_TIMEOUT_MS = 8000
const TTS_TOTAL_TIMEOUT_MS = 60000
const DEFAULT_TTS_VOICE = 'zh-CN-XiaoxiaoNeural'
const TTS_VOICE_COOLDOWN_MS = 10 * 60 * 1000
const RETRYABLE_TTS_CODES = new Set(['network', 'closed', 'timeout', 'send-failed'])
const rejectedVoices = new Map()

let ttsChain = Promise.resolve()
let reusableSocket = null
let idleTimer = null
function serializeTts(task) {
  const result = ttsChain.then(task, task)
  ttsChain = result.then(() => undefined, () => undefined)
  return result
}

function closeSocket(ws) {
  if (reusableSocket === ws) {
    reusableSocket = null
    clearTimeout(idleTimer)
  }
  try {
    ws.close()
  } catch {
    /* already closed */
  }
}

export const VOICES = Object.freeze([
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', gender: '女', style: '温柔', genres: ['言情', '都市', '默认'] },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊', gender: '女', style: '活泼', genres: ['同人', '游戏', '青春'] },
  { id: 'zh-CN-YunxiNeural', name: '云希', gender: '男', style: '阳光少年', genres: ['玄幻', '仙侠', '科幻', '奇幻'] },
  { id: 'zh-CN-YunjianNeural', name: '云健', gender: '男', style: '热血', genres: ['武侠', '军事'] },
  { id: 'zh-CN-YunyangNeural', name: '云扬', gender: '男', style: '沉稳新闻', genres: ['历史', '体育'] },
  { id: 'zh-CN-YunxiaNeural', name: '云夏', gender: '男', style: '少年', genres: ['游戏'] },
  { id: 'zh-CN-YunzeNeural', name: '云泽', gender: '男', style: '低沉', genres: ['悬疑'] },
  { id: 'zh-CN-XiaomoNeural', name: '晓墨', gender: '女', style: '书卷', genres: ['古言', '历史'] },
  { id: 'zh-CN-XiaoruiNeural', name: '晓睿', gender: '女', style: '知性', genres: [] },
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', gender: '女', style: '温柔', genres: ['都市'] },
  { id: 'zh-CN-XiaoyanNeural', name: '晓颜', gender: '女', style: '清澈', genres: [] },
  { id: 'zh-CN-XiaozhenNeural', name: '晓甄', gender: '女', style: '干练', genres: [] },
  { id: 'zh-CN-XiaochenNeural', name: '晓辰', gender: '女', style: '轻松', genres: [] },
  { id: 'zh-CN-XiaohanNeural', name: '晓涵', gender: '女', style: '温柔', genres: [] },
  { id: 'zh-CN-XiaomengNeural', name: '晓梦', gender: '女', style: '软糯', genres: [] },
  { id: 'zh-CN-XiaoshuangNeural', name: '晓双', gender: '女', style: '童声', genres: [] },
  { id: 'zh-CN-XiaoyouNeural', name: '晓悠', gender: '女', style: '童声', genres: [] },
])

export function voiceById(id) {
  return VOICES.find((voice) => voice.id === id) ?? null
}

/**
 * Pick a voice. `explicit` is a concrete id chosen by the user; empty or
 * `'auto'` falls back to the genre/mood table. The returned object includes
 * `reason` so the UI can tell the reader why this voice was chosen.
 */
export function pickVoice({ explicit = '', category = '', text = '' } = {}) {
  const chosen = voiceById(explicit)
  if (chosen) return { voice: chosen.id, name: chosen.name, style: chosen.style, reason: 'manual' }
  const genre = String(category || '').trim()
  let best = null
  for (const voice of VOICES) {
    if (voice.genres.includes(genre)) {
      best = voice
      break
    }
  }
  if (!best && text) {
    const exclaim = (text.match(/[！!]/g) ?? []).length
    const question = (text.match(/[？?]/g) ?? []).length
    if (exclaim > Math.max(3, text.length / 300)) best = voiceById('zh-CN-YunjianNeural')
    else if (question > Math.max(3, text.length / 400)) best = voiceById('zh-CN-YunzeNeural')
  }
  if (!best) best = voiceById('zh-CN-XiaoxiaoNeural')
  return {
    voice: best.id,
    name: best.name,
    style: best.style,
    reason: genre ? `genre:${genre}` : 'default',
  }
}

/** Split a chapter into speech-sized pieces on sentence boundaries. */
export function splitSpeech(text, limit = 900) {
  const body = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!body) return []
  const max = Math.max(100, Number(limit) || 900)
  const pieces = []
  let rest = body
  while (rest.length > max) {
    let cut = -1
    const window = rest.slice(0, max)
    for (const mark of ['。', '！', '？', '.', '!', '?', '；', ';', '…', '\n']) {
      const at = window.lastIndexOf(mark)
      if (at > cut) cut = at
    }
    if (cut < max * 0.4) cut = max - 1
    pieces.push(rest.slice(0, cut + 1).trim())
    rest = rest.slice(cut + 1).trim()
  }
  if (rest) pieces.push(rest)
  return pieces.filter(Boolean)
}

function secMsGec(now = Date.now()) {
  const seconds = Math.floor(now / 1000) + 11644473600
  const rounded = seconds - (seconds % 300)
  return createHash('sha256').update(`${rounded * 10000000}${EDGE_TOKEN}`).digest('hex').toUpperCase()
}

export function buildTtsUrl({ now = Date.now() } = {}) {
  return (
    'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1' +
    `?Ocp-Apim-Subscription-Key=${EDGE_TOKEN}` +
    `&Sec-MS-GEC=${secMsGec(now)}` +
    `&Sec-MS-GEC-Version=${EDGE_VERSION_MS_GEC}` +
    `&ConnectionId=${randomUUID()}`
  )
}

function ttsHeaders() {
  const hex = randomBytes(16).toString('hex').toUpperCase()
  return {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION} Safari/537.36 Edg/${CHROME_VERSION}`,
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Accept-Language': 'en-US,en;q=0.9',
    Cookie: `MUID=${hex}`,
  }
}

function escapeSsml(text) {
  return String(text ?? '')
    .replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function parseTextFrame(payload) {
  const at = payload.indexOf('\r\n\r\n')
  const header = at === -1 ? payload : payload.slice(0, at)
  const pathMatch = /Path:([^\r\n]+)/.exec(header)
  return { path: pathMatch ? pathMatch[1].trim() : '', body: at === -1 ? '' : payload.slice(at + 4) }
}

/** One turn: synthesize one short piece and resolve with MP3 bytes. */
function synthesizePieceOnce(text, { voice = 'zh-CN-XiaoxiaoNeural', rate = '+0%', pitch = '+0Hz', volume = '+0%', timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') {
      reject(new TtsError('unsupported', '当前 Node 环境不支持 WebSocket'))
      return
    }
    clearTimeout(idleTimer)
    const reuse = reusableSocket?.readyState === 1
    if (!reuse && reusableSocket) closeSocket(reusableSocket)
    const ws = reuse ? reusableSocket : new WebSocket(buildTtsUrl(), { headers: ttsHeaders() })
    let settled = false
    const audio = []
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.removeEventListener('open', sendTurn)
      ws.removeEventListener('message', onMessage)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
      if (!error && ws.readyState === 1) {
        reusableSocket = ws
        idleTimer = setTimeout(() => closeSocket(ws), 10000)
        idleTimer.unref?.()
      } else closeSocket(ws)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(
      () => finish(new TtsError('timeout', '朗读服务响应超时')),
      reuse ? Math.min(timeoutMs, TTS_REUSE_TIMEOUT_MS) : timeoutMs,
    )
    ws.binaryType = 'arraybuffer'

    function sendTurn() {
      try {
        const stamp = new Date().toUTCString()
        if (!reuse) ws.send(
          `X-Timestamp:${stamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
            JSON.stringify({
              context: {
                synthesis: {
                  audio: {
                    metadataoptions: { sentenceBoundaryEnabled: false, wordBoundaryEnabled: false },
                    outputFormat: OUTPUT_FORMAT,
                  },
                },
              },
            }),
        )
        const id = randomUUID()
        const ssml =
          `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">` +
          `<voice name="${voice}"><prosody pitch="${pitch}" rate="${rate}" volume="${volume}">${escapeSsml(text)}</prosody></voice></speak>`
        ws.send(`X-RequestId:${id}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${stamp}\r\nPath:ssml\r\n\r\n${ssml}`)
      } catch (error) {
        finish(new TtsError('send-failed', error instanceof Error ? error.message : String(error)))
      }
    }

    function onMessage(event) {
      const data = event.data
      if (typeof data === 'string') {
        const frame = parseTextFrame(data)
        if (frame.path === 'turn.end') {
          const merged = Buffer.concat(audio)
          if (!merged.length) finish(new TtsError('empty-audio', '朗读服务没有返回音频'))
          else finish(null, merged)
        }
        return
      }
      try {
        const buf = Buffer.from(data)
        if (buf.length < 2) return
        const headerLength = buf.readUInt16BE(0)
        const header = buf.subarray(2, 2 + headerLength).toString('utf8')
        if (header.includes('Path:audio')) audio.push(buf.subarray(2 + headerLength))
      } catch (error) {
        finish(new TtsError('bad-frame', error instanceof Error ? error.message : String(error)))
      }
    }

    const onError = (event) => finish(new TtsError('network', '无法连接 Edge 朗读服务', event?.error?.message || event?.message || ''))
    const onClose = (event) => {
      if (!settled) {
        if (event.code === 1000 || event.code === 1005) {
          const merged = Buffer.concat(audio)
          if (merged.length) finish(null, merged)
          else finish(new TtsError('closed', '朗读连接提前关闭'))
        } else if (event.code === 1007) {
          finish(new TtsError('request-rejected', 'Edge 朗读服务拒绝了当前请求 (1007)'))
        } else {
          finish(new TtsError('closed', `朗读连接已关闭 (${event.code})`))
        }
      }
    }
    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
    if (reuse) sendTurn()
    else ws.addEventListener('open', sendTurn)
  })
}

/**
 * Synthesize one short piece with retries. Calls are queued so a prefetching
 * client never opens several Edge WebSocket connections at the same time.
 */
export function synthesizePiece(text, options = {}) {
  const attempts = Math.max(1, Math.min(5, Math.trunc(Number(options.attempts)) || TTS_MAX_ATTEMPTS))
  const baseDelay = Number.isFinite(options.retryDelayMs) ? Math.max(0, options.retryDelayMs) : TTS_RETRY_DELAY_MS
  const totalTimeout =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : TTS_TOTAL_TIMEOUT_MS
  const attemptTimeout =
    Number.isFinite(options.attemptTimeoutMs) && options.attemptTimeoutMs > 0
      ? options.attemptTimeoutMs
      : TTS_ATTEMPT_TIMEOUT_MS
  return serializeTts(async () => {
    const deadline = performance.now() + totalTimeout
    const requested = voiceById(options.voice)?.id ?? DEFAULT_TTS_VOICE
    let voice = (rejectedVoices.get(requested) ?? 0) > Date.now() ? DEFAULT_TTS_VOICE : requested
    let fallback = false
    const percent = (value) => /^[+-]?\d{1,3}%$/.test(value) ? value : '+0%'
    const pitch = /^[+-]?\d{1,3}Hz$/.test(options.pitch) ? options.pitch : '+0Hz'
    for (let attempt = 1; ; attempt += 1) {
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw new TtsError('timeout', '朗读服务响应超时')
      try {
        const audio = await synthesizePieceOnce(text, {
          voice,
          rate: percent(options.rate),
          pitch,
          volume: percent(options.volume),
          timeoutMs: Math.max(1, Math.min(attemptTimeout, remaining)),
        })
        if (fallback) rejectedVoices.set(requested, Date.now() + TTS_VOICE_COOLDOWN_MS)
        options.onVoice?.(voice)
        return audio
      } catch (error) {
        if (error instanceof TtsError && error.code === 'request-rejected' && voice !== DEFAULT_TTS_VOICE && attempt < attempts) {
          voice = DEFAULT_TTS_VOICE
          fallback = true
          continue
        }
        const retryable = error instanceof TtsError && RETRYABLE_TTS_CODES.has(error.code)
        const delay = baseDelay * 2 ** (attempt - 1)
        if (!retryable || attempt === attempts || performance.now() + delay >= deadline) throw error
        await new Promise((resolve) => setTimeout(resolve, delay))
        if (performance.now() >= deadline) throw error
      }
    }
  })
}

/** Synthesize a chapter (split into pieces, concat the MP3 frames). */
export async function synthesize(text, options = {}) {
  const pieces = splitSpeech(text, options.limit ?? 900)
  if (!pieces.length) throw new TtsError('empty-text', '没有可朗读的正文')
  const buffers = []
  for (const piece of pieces) {
    buffers.push(await synthesizePiece(piece, options))
  }
  return Buffer.concat(buffers)
}

export const TTS_VOICES = VOICES.map((voice) => ({
  id: voice.id,
  name: voice.name,
  gender: voice.gender,
  style: voice.style,
  genres: [...voice.genres],
}))
