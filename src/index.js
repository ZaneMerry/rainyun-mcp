#!/usr/bin/env node
/**
 * 雨云（RainYun）开放 API 的 MCP 服务 —— Code Mode。
 *
 * 设计取舍：不把 400 多个接口逐个暴露成工具（那会撑爆上下文），
 * 只给四个工具：搜索 → 看定义 → 调用；外加一个按分组浏览。
 * 所有参数校验都对着 openapi.json 做，调用前就能报出缺哪个必填参数，
 * 而不是等雨云返回一句"输入参数无效"。
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SPEC_PATH = path.join(HERE, '..', 'openapi.json')
const spec = JSON.parse(fs.readFileSync(SPEC_PATH, 'utf8'))

const BASE = 'https://' + (spec.host || 'api.v2.rainyun.com')
const KEY = process.env.RAINYUN_API_KEY || ''
const METHODS = ['get', 'post', 'put', 'patch', 'delete']
const MAX_BODY_CHARS = 12000

// ---------- 词表 ----------
const SYNONYMS = [
  ['服务器', 'rcs'], ['云服务器', 'rcs'], ['小鸡', 'rcs'], ['vps', 'rcs'],
  ['游戏云', 'rgs'], ['游戏服务器', 'rgs'], ['mcs', 'rgs'], ['我的世界', 'rgs'],
  ['对象存储', 'ros'], ['存储', 'ros'], ['oss', 'ros'],
  ['域名', 'domain'], ['dns', 'domain'], ['解析', 'domain'],
  ['防火墙', 'firewall'], ['端口', 'firewall'], ['安全组', 'security_group'],
  ['续费', 'renew'], ['到期', 'expire'], ['账单', 'expense'], ['发票', 'invoice'],
  ['余额', 'balance'], ['券', 'coupon'], ['优惠', 'coupon'],
  ['重启', 'reboot'], ['开机', 'start'], ['关机', 'stop'], ['重装', 'changeos'],
  ['快照', 'snapshot'], ['备份', 'backup'], ['镜像', 'image'], ['备份', 'rbs'],
  ['cdn', 'rcdn'], ['ssl', 'ssl'], ['证书', 'ssl'], ['工单', 'workorder'],
  ['密钥', 'key_pair'], ['api key', 'api_key'], ['监控', 'monitor'],
  ['cdn', 'rcdn'], ['虚拟主机', 'rvh'], ['主机', 'rvh'],
]

// ---------- 索引 ----------
function resolveRef(ref) {
  if (!ref || typeof ref !== 'string' || !ref.startsWith('#/')) return null
  const parts = ref.slice(2).split('/')
  let cur = spec
  for (const part of parts) {
    if (!cur) return null
    cur = cur[part]
  }
  return cur
}

function deref(obj) {
  if (!obj) return obj
  return obj.$ref ? resolveRef(obj.$ref) || obj : obj
}

function modelName(ref) {
  return typeof ref === 'string' && ref.includes('/') ? ref.split('/').pop() : ''
}

function normalizeParams(op, pathKey) {
  const out = []
  for (const raw of op.parameters || []) {
    const p = deref(raw)
    if (!p) continue
    const schema = deref(p.schema) || {}
    out.push({
      in: p.in,
      name: p.name,
      required: !!p.required || p.in === 'path',
      type: p.type || schema.type || (p.schema && p.schema.$ref ? modelName(p.schema.$ref) : ''),
      description: (p.description || '').replace(/\s+/g, ' ').trim(),
      schema: p.schema || null,
      items: p.items || null,
    })
  }
  // path 里的 {id} 即使没写进 parameters 也算必填
  const inPath = new Set(out.filter((x) => x.in === 'path').map((x) => x.name))
  for (const m of pathKey.matchAll(/\{([^}]+)\}/g)) {
    if (!inPath.has(m[1])) {
      out.push({ in: 'path', name: m[1], required: true, type: 'string', description: '', schema: null, items: null })
    }
  }
  return out
}

const OPS = []
const TAGS = new Map()
for (const [p, item] of Object.entries(spec.paths)) {
  for (const m of METHODS) {
    const op = item[m]
    if (!op) continue
    const params = normalizeParams(op, p)
    const bodyParam = params.find((x) => x.in === 'body')
    const bodyModel = bodyParam ? deref(bodyParam.schema) : null
    const tags = op.tags || []
    for (const t of tags) TAGS.set(t, (TAGS.get(t) || 0) + 1)
    OPS.push({
      method: m.toUpperCase(),
      path: p,
      summary: (op.summary || '').replace(/\s+/g, ' ').trim(),
      description: (op.description || '').replace(/\s+/g, ' ').trim(),
      tags,
      params,
      bodyModel,
      apiKey: op['x-api-key-enabled'] !== false,
      raw: op,
      haystack: (p + ' ' + (op.summary || '') + ' ' + (op.description || '') + ' ' + tags.join(' ')).toLowerCase(),
    })
  }
}

const TAG_LIST = [...TAGS.entries()].sort((a, b) => b[1] - a[1])
const TAG_LINE = TAG_LIST.slice(0, 24).map(([t, n]) => `${t}(${n})`).join(' ')

// ---------- 检索 ----------
function scoreOp(op, needles) {
  let score = 0
  for (const n of needles) {
    if (!n) continue
    if (op.path.toLowerCase().includes(n)) score += 5
    if (op.summary.toLowerCase().includes(n)) score += 4
    if (op.tags.join(' ').toLowerCase().includes(n)) score += 3
    if (op.haystack.includes(n)) score += 1
    if (op.path.toLowerCase() === n) score += 10
  }
  return score
}

function paramBrief(op) {
  const parts = []
  for (const p of op.params) {
    if (p.in === 'body') {
      const req = op.bodyModel && op.bodyModel.required ? op.bodyModel.required : []
      const props = op.bodyModel && op.bodyModel.properties ? Object.keys(op.bodyModel.properties) : []
      const shown = props.slice(0, 10).join(',') + (props.length > 10 ? ',…' : '')
      parts.push(`body{${shown}}${req.length ? ' 必填:' + req.join(',') : ''}`)
    } else {
      parts.push(`${p.in}:${p.name}${p.required ? '*' : ''}`)
    }
  }
  return parts.join(' ')
}

function missingRequired(op, { pathParams = {}, query = {}, body = null }) {
  const miss = []
  for (const p of op.params) {
    if (!p.required) continue
    if (p.in === 'path' && pathParams[p.name] === undefined) miss.push(`path:${p.name}`)
    if (p.in === 'query' && (query[p.name] === undefined || query[p.name] === '')) miss.push(`query:${p.name}`)
  }
  if (op.bodyModel && op.bodyModel.required && op.bodyModel.required.length && body && typeof body === 'object') {
    for (const k of op.bodyModel.required) if (body[k] === undefined) miss.push(`body:${k}`)
  }
  if (op.bodyModel && op.bodyModel.required && op.bodyModel.required.length && !body) {
    // 需要 body 却没给
    const anyBody = op.params.some((p) => p.in === 'body')
    if (anyBody) miss.push('body')
  }
  return miss
}

function suggestPath(p) {
  const norm = p.replace(/\d+/g, '{id}')
  const same = OPS.filter((o) => o.path === norm || o.path === p).map((o) => `${o.method} ${o.path}`)
  if (same.length) return same.slice(0, 6)
  const loose = OPS.filter((o) => o.path.toLowerCase().includes(norm.toLowerCase().slice(0, 12)))
  return [...new Set(loose.map((o) => `${o.method} ${o.path}`))].slice(0, 6)
}

// ---------- 调用 ----------
function coerce(value, type) {
  if (value === null || value === undefined) return value
  if (type === 'integer' || type === 'number') {
    const n = Number(value)
    return Number.isFinite(n) ? n : value
  }
  if (type === 'boolean') {
    if (value === true || value === 'true' || value === 1 || value === '1') return true
    if (value === false || value === 'false' || value === 0 || value === '0') return false
  }
  return value
}

function httpRequest({ method, url, headers, payload, timeout }) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        headers,
        servername: url.hostname,
        // 这条链路会被中间设备重置 TLS 1.3 握手，钉死 1.2 才连得上
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        timeout,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ error: e && e.message ? e.message : String(e) }))
    if (payload) req.write(payload)
    req.end()
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function callWithRetry(opts, attempts = 3) {
  let last = null
  for (let i = 0; i < attempts; i++) {
    const res = await httpRequest(opts)
    last = res
    const retryable = res.error || res.status === 429 || (res.status >= 500 && res.status < 600)
    if (!retryable) return res
    if (i < attempts - 1) await sleep(400 * (i + 1))
  }
  return last
}

// ---------- 列表摘要 ----------
const ROW_FIELDS = {
  id: (r) => r.ID ?? r.id ?? r.Id ?? r.uid ?? r.UID,
  name: (r) => r.Name ?? r.name ?? r.HostName ?? r.host_name ?? r.Node?.chineseName ?? r.Node?.ChineseName,
  status: (r) => r.Status ?? r.status ?? r.StatusName ?? r.status_name ?? r.State ?? r.state,
  ip: (r) => r.MainIPv4 ?? r.main_ipv4 ?? r.ip ?? r.IP ?? r.Ip ?? r.host,
  expires: (r) => r.ExpDate ?? r.expire_time ?? r.ExpireDate ?? r.expireTime ?? r.DueDate,
  price: (r) => r.Plan?.price ?? r.price ?? r.Price,
}

function fmtDate(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n < 1e9) return String(v ?? '')
  return new Date(n * 1000).toISOString().slice(0, 10)
}

function summarizeList(parsed) {
  const data = parsed && parsed.data
  let rows = null
  let total = null
  if (Array.isArray(data)) rows = data
  else if (data && Array.isArray(data.Records)) { rows = data.Records; total = data.TotalRecords ?? rows.length }
  else if (data && Array.isArray(data.List)) { rows = data.List; total = data.Total ?? rows.length }
  if (!rows || !rows.length) return null

  const MAX = 20
  const lines = []
  for (const r of rows.slice(0, MAX)) {
    if (!r || typeof r !== 'object') continue
    const parts = []
    const id = ROW_FIELDS.id(r)
    if (id !== undefined && id !== null) parts.push('#' + id)
    const name = ROW_FIELDS.name(r)
    if (name) parts.push(String(name))
    const status = ROW_FIELDS.status(r)
    if (status) parts.push(String(status))
    const ip = ROW_FIELDS.ip(r)
    if (ip) parts.push(String(ip))
    const exp = ROW_FIELDS.expires(r)
    if (exp !== undefined && exp !== null && exp !== '') parts.push('到期 ' + fmtDate(exp))
    const price = ROW_FIELDS.price(r)
    if (price !== undefined && price !== null && price !== '') {
      parts.push(Number.isFinite(Number(price)) ? '¥' + price : String(price))
    }
    lines.push('  ' + parts.join(' · '))
  }
  if (!lines.length) return null
  const totalText = total !== null ? `${total}` : `${rows.length}`
  const more = rows.length > MAX ? `\n  …还有 ${rows.length - MAX} 条，缩小筛选条件或加 limit` : ''
  return `共 ${totalText} 条：\n${lines.join('\n')}${more}`
}

function ok(text) {
  return { content: [{ type: 'text', text }] }
}
function fail(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

// ---------- 工具 ----------
const TOOLS = [
  {
    name: 'search_endpoints',
    description:
      `搜索雨云开放 API，共 ${OPS.length} 个接口。按路径、中文摘要、分组标签匹配，支持"服务器/防火墙/续费/余额"这类中文词，也可以只按 tag 过滤。返回 method、path、摘要和参数概览（带 * 的是必填）。拿到结果后用 describe_endpoint 看细节，再 call_api 执行。\n可用分组：${TAG_LINE}`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词，中英文都行，空格分隔多个词；留空并给 tag 时按分组浏览' },
        tag: { type: 'string', description: '只在这个分组里找，例如 rcs / rgs / domain / ros' },
        limit: { type: 'number', description: '返回条数上限，默认 15，最大 60' },
      },
      required: [],
    },
  },
  {
    name: 'describe_endpoint',
    description:
      '查看一个接口的完整定义：每个参数的必填性、类型和说明，body 模型的字段（含二级嵌套），响应模型，以及一条可以直接复制执行的 call_api 示例。',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'GET / POST / PUT / PATCH / DELETE' },
        path: { type: 'string', description: '接口路径，如 /product/rcs/' },
      },
      required: ['method', 'path'],
    },
  },
  {
    name: 'call_api',
    description:
      '执行雨云 API 请求，自动带上 API Key。调用前会对着接口定义检查必填参数，缺哪个直接告诉你，不会把请求发出去。' +
      'path 里的 {id} 用 path_params 传，别自己拼进路径。失败会自动重试 2 次（429 / 5xx / 网络错误）。' +
      '不确定会改什么时，先给 dry_run: true 看它准备发什么。' +
      '注意：约 88 个接口未对 API Key 开放（x-api-key-enabled: false），搜索里会标出来，这类会被直接拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'HTTP 方法，默认 GET' },
        path: { type: 'string', description: '接口路径，含占位符，如 /product/rcs/{id}/' },
        path_params: { type: 'object', description: '路径占位符的取值，如 {"id": 288267}' },
        query: { type: 'object', description: '查询参数对象，如 {"options": "{\\"page\\":1}","is_rgpu":0}' },
        body: { type: 'object', description: '请求体对象（POST/PUT/PATCH/DELETE 用），会被 JSON 序列化' },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 20000，范围 3000-60000' },
        dry_run: { type: 'boolean', description: '只校验并返回将要发送的请求，不真的发出' },
        raw: { type: 'boolean', description: '返回完整 JSON。默认对列表类响应做摘要（只列 id/名称/状态/IP/到期/价格）' },
      },
      required: ['path'],
    },
  },
]

function handleSearch(args) {
  const raw = String(args.query || '').trim().toLowerCase()
  const tag = args.tag ? String(args.tag).trim().toLowerCase() : ''
  const limit = Math.max(1, Math.min(60, Number(args.limit) || 15))

  let pool = OPS
  if (tag) pool = pool.filter((o) => o.tags.some((t) => t.toLowerCase() === tag || t.toLowerCase().startsWith(tag)))
  if (!raw && !tag) return ok(`给个关键词，或者用 tag 指定分组。\n可用分组：${TAG_LINE}`)

  const needles = raw ? [...new Set([raw, ...raw.split(/\s+/).filter(Boolean)])] : []
  for (const [cn, en] of SYNONYMS) if (raw.includes(cn)) needles.push(en)

  let scored
  if (needles.length) {
    scored = pool
      .map((op) => ({ op, s: scoreOp(op, needles) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
  } else {
    scored = pool.map((op) => ({ op, s: 1 }))
  }

  const top = scored.slice(0, limit)
  if (!top.length) {
    return ok(`没匹配到。共 ${OPS.length} 个接口，分组：${TAG_LINE}\n换个更短的关键词试试，比如「服务器」「域名」「发票」。`)
  }

  const lines = top.map(({ op }) => {
    const ps = paramBrief(op)
    const apiMark = op.apiKey ? '' : '  [API Key 不可用]'
    return `${op.method} ${op.path}\n    ${op.summary || '(无摘要)'}${op.tags.length ? '  [' + op.tags.join('/') + ']' : ''}${apiMark}${ps ? '\n    参数: ' + ps : ''}`
  })
  const head = tag
    ? `分组 ${tag} 下共 ${pool.length} 个，显示 ${top.length} 个：`
    : `匹配 ${scored.length} 个，显示 ${top.length} 个：`
  return ok(head + '\n\n' + lines.join('\n\n'))
}

function renderBody(out, model) {
  if (!model) return
  const req = new Set(model.required || [])
  const props = model.properties || {}
  out.push('  请求体字段:')
  for (const [k, v0] of Object.entries(props)) {
    const v = deref(v0) || {}
    const type = v.type || (v0.$ref ? modelName(v0.$ref) : '?')
    const desc = (v.description || '').replace(/\s+/g, ' ').slice(0, 100)
    out.push(`    ${k}${req.has(k) ? '*' : ''}: ${type}${desc ? ' — ' + desc : ''}`)
    if (v.type === 'array' && v.items) {
      const it = deref(v.items)
      if (it && it.properties) {
        const sub = Object.keys(it.properties).slice(0, 8).join(',')
        out.push(`        元素: ${sub}${Object.keys(it.properties).length > 8 ? ',…' : ''}`)
      }
    }
    if (v.properties) {
      const sub = Object.keys(v.properties).slice(0, 8).join(',')
      out.push(`        字段: ${sub}${Object.keys(v.properties).length > 8 ? ',…' : ''}`)
    }
  }
}

function handleDescribe(args) {
  const method = String(args.method || 'GET').toUpperCase()
  const p = String(args.path || '').trim()
  const op = OPS.find((o) => o.method === method && o.path === p)
  if (!op) {
    const near = OPS.filter((o) => o.path === p).map((o) => o.method)
    if (near.length) return fail(`${p} 只有 ${near.join(', ')}，没有 ${method}。`)
    const cands = suggestPath(p)
    return fail(`找不到 ${method} ${p}` + (cands.length ? `\n相近的：\n  ` + cands.join('\n  ') : ''))
  }

  const out = [`${op.method} ${op.path}`]
  if (op.summary) out.push('摘要: ' + op.summary)
  if (op.tags.length) out.push('分组: ' + op.tags.join(', '))
  if (op.description && op.description !== op.summary) out.push('说明: ' + op.description.slice(0, 300))
  if (!op.apiKey) out.push('⚠ 该接口未对 API Key 开放，call_api 会直接拒绝，需要去官网操作。')

  const nonBody = op.params.filter((x) => x.in !== 'body')
  const bodyParam = op.params.find((x) => x.in === 'body')
  if (nonBody.length) {
    out.push('', '参数:')
    for (const p2 of nonBody) {
      const t = p2.type || '?'
      out.push(`  ${p2.in}${p2.required ? '*' : ' '} ${p2.name} (${t}) ${p2.description.slice(0, 100)}`)
    }
  }
  if (bodyParam) {
    out.push('', '请求体: ' + (bodyParam.required ? '必填' : '可选'))
    renderBody(out, op.bodyModel)
  }
  if (!nonBody.length && !bodyParam) out.push('', '无参数。')

  const res = op.raw.responses || {}
  const codes = Object.keys(res)
  if (codes.length) out.push('', '响应码: ' + codes.join(', '))

  // 可执行示例
  const example = { method: op.method, path: op.path }
  const pp = {}
  for (const m of op.path.matchAll(/\{([^}]+)\}/g)) pp[m[1]] = `<${m[1]}>`
  if (Object.keys(pp).length) example.path_params = pp
  const q = {}
  for (const p3 of nonBody) if (p3.in === 'query' && p3.required) q[p3.name] = `<${p3.name}>`
  if (Object.keys(q).length) example.query = q
  out.push('', '调用示例: call_api ' + JSON.stringify(example))
  return ok(out.filter(Boolean).join('\n'))
}

async function handleCall(args) {
  if (!KEY) return fail('缺少环境变量 RAINYUN_API_KEY，无法调用。')

  const method = String(args.method || 'GET').toUpperCase()
  const rawPath = String(args.path || '').trim()
  if (!rawPath.startsWith('/')) return fail('path 必须以 / 开头，例如 /product/rcs/')

  const pathParams = args.path_params && typeof args.path_params === 'object' ? args.path_params : {}
  const queryIn = args.query && typeof args.query === 'object' ? { ...args.query } : {}
  const body = args.body && typeof args.body === 'object' ? args.body : null
  const timeout = Math.max(3000, Math.min(60000, Number(args.timeout_ms) || 20000))

  // 覆盖路径占位符
  let p = rawPath
  for (const [k, v] of Object.entries(pathParams)) {
    p = p.replaceAll(`{${k}}`, encodeURIComponent(String(v)))
  }
  if (/\{[^}]+\}/.test(p)) {
    const left = [...p.matchAll(/\{([^}]+)\}/g)].map((m) => m[1])
    return fail(`路径里还有没填的占位符：${left.join(', ')}。用 path_params 传，例如 {"${left[0]}": 123}`)
  }

  // 对照定义校验
  const op = OPS.find((o) => o.method === method && o.path === rawPath) ||
    OPS.find((o) => o.method === method && o.path === rawPath.replace(/\/\d+\//g, '/{id}/'))

  if (op && !op.apiKey) {
    return fail(`${op.method} ${op.path} 未对 API Key 开放（x-api-key-enabled: false），调用只会拿到 403。需要的话去官网操作。`)
  }

  if (op) {
    // 按定义转换 query 类型
    for (const def of op.params) {
      if (def.in !== 'query') continue
      if (queryIn[def.name] !== undefined) queryIn[def.name] = coerce(queryIn[def.name], def.type)
    }
    const miss = missingRequired(op, { pathParams, query: queryIn, body })
    if (miss.length) {
      const detail = op.params
        .filter((x) => x.required)
        .map((x) => `${x.in}:${x.name}${x.description ? '（' + x.description.slice(0, 60) + '）' : ''}`)
      return fail(
        `缺少必填参数：${miss.join(', ')}\n` +
          `${op.method} ${op.path} 的必填项：\n  ` +
          (detail.length ? detail.join('\n  ') : '(无)') +
          `\n\n提示：query 参数原样拼进 URL，多个过滤条件常用 options 传 JSON 字符串。`
      )
    }
  }

  const url = new URL(BASE + p.split('?')[0])
  for (const [k, v] of Object.entries(queryIn)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }

  let payload = null
  if (body && method !== 'GET') payload = Buffer.from(JSON.stringify(body), 'utf8')

  const headers = {
    'x-api-key': KEY,
    accept: 'application/json',
    'user-agent': 'dsh-rainyun-mcp/1.1',
  }
  if (payload) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = String(payload.length)
  }

  const target = `${method} ${url.pathname}${url.search}`

  if (args.dry_run) {
    return ok(
      `dry_run，没有发送。\n${target}\n` +
        (payload ? `body: ${JSON.stringify(body)}` : 'body: (无)') +
        (op ? '\n校验: 通过' : '\n校验: 该路径不在定义里，实际发送可能 404')
    )
  }

  const started = Date.now()
  const result = await callWithRetry({ method, url, headers, payload, timeout })
  const ms = Date.now() - started
  if (result.error) return fail(`${target} 请求失败：${result.error}`)

  let pretty = result.body
  let parsed = null
  try {
    parsed = JSON.parse(result.body)
    pretty = JSON.stringify(parsed, null, 2)
  } catch {}

  const head = `${target} → ${result.status} (${ms}ms)`

  if (!args.raw) {
    const summary = summarizeList(parsed)
    if (summary) return ok(head + '\n\n' + summary + '\n\n（完整 JSON 用 raw: true）')
  }
  let tail = ''
  if (parsed && parsed.code && parsed.code !== 200) {
    const hint = parsed.code === 10002 ? '（参数无效：对照 describe_endpoint 看必填项和类型，options 这类字段要传 JSON 字符串）' : ''
    tail = `\n\n错误码 ${parsed.code}：${parsed.message || ''}${hint}`
  }
  if (pretty.length > MAX_BODY_CHARS) {
    pretty = pretty.slice(0, MAX_BODY_CHARS) + `\n…已截断（共 ${pretty.length} 字符）。缩小查询范围或加 limit 参数重试。`
  }
  return ok(head + '\n\n' + pretty + tail)
}

// ---------- 启动 ----------
const server = new Server({ name: 'rainyun', version: '1.1.0' }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params
  try {
    if (name === 'search_endpoints') return handleSearch(args)
    if (name === 'describe_endpoint') return handleDescribe(args)
    if (name === 'call_api') return handleCall(args)
    return fail('未知工具: ' + name)
  } catch (e) {
    return fail(e && e.message ? e.message : String(e))
  }
})

await server.connect(new StdioServerTransport())
console.error(`[rainyun] ready — ${OPS.length} ops / ${Object.keys(spec.paths).length} paths / ${TAGS.size} tags, base ${BASE}`)
