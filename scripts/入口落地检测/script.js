/**
 * 入口 & 落地 检测（http-meta 版）
 * ------------------------------------------------------------------
 * 把 Sub-Store「处理」配置 entrance-geo-test-http-meta.json 脚本化：
 * 用官方脚本 API ProxyUtils.process 在一个脚本里跑完整条 process[] 链，
 * 处理链结构与导入那份 JSON 一致（默认 DNS 改为多厂商 DoH 并发、步骤 4 的 filter 改为 IPOnly 对齐源 JSON，见 CONFIG 注释），
 * 但可以托管到 GitHub、贴脚本链接直接用。
 *
 * 处理链（11 步，顺序不能改）：
 *   1. 快速设置      udp/tfo/skip-cert-verify 置 ENABLED
 *   2. 正则筛选      丢掉 `#` / `//` 开头的注释行
 *   3. 域名解析      解析 IPv4，filter=disabled 保留解析失败的节点（provider 默认 Custom 多厂商 DoH，可用 #dns4 换）
 *   4. 域名解析      解析 IPv6，filter=IPOnly 只留已成 IP 的节点（对齐源 JSON；provider 默认 Custom，可用 #dns6 换，可用 #filter6=disabled 改为不过滤）
 *   5. 去重          按 server+port+type 去重，清掉 _geo/_entrance
 *   6. 落地检测      xream http_meta_geo.js（经 http-meta 查出口 IP 归属）
 *   7. 入口检测      xream entrance.js（查节点服务器 IP 归属）
 *   8. 脚本筛选      保留所有节点（解析失败或检测失败的也保留）
 *   9. 重命名        有检测信息就改名，没有就保持原名字
 *  10. 排序          按名称升序
 *  11. 重名加角标    重名节点追加 ⁰¹²³… 上标
 *
 * ⚠️ 运行前提：
 *   - 面向 Node.js / Docker 版 Sub-Store（第 6 步 http_meta_geo.js 会连本地 http-meta）
 *   - 需要本地跑 http-meta（https://github.com/xream/http-meta），默认 127.0.0.1:9876
 *     App 版（Surge/Loon）没有 http-meta，整条链会报错，请改用 xream 的 geo.js
 *   - Node.js 版 Sub-Store 需设置 SUB_STORE_FRONTEND_BACKEND_PATH（脚本操作的通用要求）
 *   - 脚本会自动把 AnyTLS 节点的 idle-session-check-interval / idle-session-timeout /
 *     min-idle-session 规范成整数秒（如 30s -> 30），避免 http-meta 的 mihomo 配置解析失败
 *
 * 用法：
 *   订阅 → 节点操作 → 脚本操作 → 填本脚本的 raw 链接，可带 `#` 参数覆盖 CONFIG
 *   默认 internal=auto：有本地 GeoIP 库就用本地库，缺库自动回退在线 ip-api
 *   例：https://raw.githubusercontent.com/nggezi/Sub-Store-Scripts/main/scripts/入口落地检测/script.js
 */
async function operator(proxies = [], targetPlatform, context) {
  // ==================== 配置区（可用链接 `#参数` 覆盖） ====================
  const CONFIG = {
    // 'auto' = 自动探测：本地 GeoIP 库可用就用它，缺库则回退在线 IP 库（推荐）
    // true   = 强制内置 GeoIP 库（MMDB / $utils），离线查归属
    // false  = 强制在线 IP 库（ip-api.com）
    // 对应两份源 JSON：true ≈ -internal-geoip，false ≈ entrance-geo-test-http-meta
    internal: 'auto',
    // 域名解析的 DNS 服务提供方，可选 Ali / Tencent / Google / Cloudflare / Custom / IP-API
    // 默认 Custom + 多个 DoH 并发（避免单厂商被 ban）
    // 源 JSON 用的是 Google + Cloudflare，国内不通会让域名节点被 filter=IPOnly 静默丢掉，
    // 所以这里换了默认值；要还原源 JSON 行为用 #dns4=Google&dns6=Cloudflare
    dns4: 'Custom',
    dns6: 'Custom',
    // provider=Custom 时的 DoH 地址，多个用换行分隔，Sub-Store 会对整组并发查询。
    // 注：换源/限速退避由 Sub-Store 原生 Resolve Domain Operator 处理，脚本不介入；
    //     单源被 ban 时并发组里其它源仍能出结果，故这里放多家（国内源置前，排障时优先命中）。
    dnsUrl: [
      'https://dns.alidns.com/dns-query',
      'https://doh.pub/dns-query',
      'https://dns.google/dns-query',
      'https://cloudflare-dns.com/dns-query',
      'https://dns.quad9.net/dns-query',
    ].join('\n'),
    retries: '1',
    timeout: '1999',
    // 步骤 4（IPv6 解析）的过滤模式，对齐源 JSON（entrance-geo-test-http-meta.json）
    //   'IPOnly'   = 只保留已成 IP 的节点（源 JSON 行为，默认）
    //   'disabled' = 不过滤，解析失败的域名节点保留（旧脚本行为，用 #filter6=disabled 还原）
    filter6: 'IPOnly',
    // 是否在输出前把 server 还原成原始域名（默认 true）
    // 解析成功的节点 server 会被替换成 IP，原域名保存在 _domain；开启后还原
    restoreDomain: true,
  }
  // ========================================================================

  const args = typeof $arguments !== 'undefined' && $arguments ? $arguments : {}
  const normalizedProxies = normalizeDetectorProxies(proxies)
  proxies = normalizedProxies.proxies
  if (normalizedProxies.changed) console.log(`[SCOPE] INFO: 已规范化 ${normalizedProxies.changed} 个 AnyTLS 节点的时长字段`)
  const dnsUrl = args.dnsUrl === undefined ? CONFIG.dnsUrl : String(args.dnsUrl)
  const rawInternal = args.internal === undefined ? CONFIG.internal : args.internal

  // hasLocalGeoip 会读 MMDB 文件（~11MB），只调一次，结果复用
  const localGeoip = hasLocalGeoip(ProxyUtils)
  const internal = resolveInternal(rawInternal, localGeoip)
  const retries = args.retries === undefined ? CONFIG.retries : String(args.retries)
  const timeout = args.timeout === undefined ? CONFIG.timeout : String(args.timeout)
  const restoreDomain = args.restore_domain === undefined ? CONFIG.restoreDomain : toBool(args.restore_domain)
  const filter6 = resolveFilter6(args.filter6, CONFIG.filter6)

  // DNS provider 必须先校验：ResolveDomainOperator 的工厂函数会直接 throw，
  // 而那个 throw 发生在 process 循环里，会把整条链炸掉而不是跳过单步
  const dns4 = resolveDnsProvider(args.dns4, CONFIG.dns4, 'IPv4', dnsUrl)
  const dns6 = resolveDnsProvider(args.dns6, CONFIG.dns6, 'IPv6', dnsUrl)

  // 让用户在日志里确认这次实际走了哪套数据源
  console.log(`[SCOPE] INFO: 归属地数据源 = ${internal ? '本地 GeoIP 库' : '在线 IP 库'}（internal=${rawInternal}）`);
  // 强制 internal 但库其实不可用：下游 entrance.js 的 valid 校验会让所有节点缺 _entrance，
  // 步骤 8 全部筛掉，表现为「订阅变空」。这里先把原因喊出来，免得用户查半天。
  if (internal && rawInternal !== 'auto' && !localGeoip) {
    console.error('[SCOPE] ERROR: 已强制 internal 但本地 GeoIP 库不可用（MMDB 路径未配置或文件缺失），' +
      '入口检测将被跳过，节点只保留落地信息或原名；请配置 SUB_STORE_MMDB_COUNTRY_PATH / SUB_STORE_MMDB_ASN_PATH，或去掉 #internal 改用在线库');
  }

  // 落地检测前先探一下 http-meta：它连不上时 http_meta_geo.js 的 /start 会抛
  // ECONNREFUSED，而 Sub-Store 会把这个异常吞掉（回退 nodeFunc 静默返回原节点），
  // 结果就是 _geo 全空 → 步骤 8 把节点全筛掉 → 订阅变空，日志里只有一行 error。
  // 这里提前探明，后面才有依据决定降级。
  const metaHost = args.http_meta_host === undefined ? '127.0.0.1' : String(args.http_meta_host)
  const metaPort = args.http_meta_port === undefined ? '9876' : String(args.http_meta_port)
  const metaOk = await probeHttpMeta(metaHost, metaPort, timeout)
  const entranceOk = internal ? localGeoip : true
  if (!metaOk) {
    console.error(`[SCOPE] ERROR: http-meta 不可达（${metaHost}:${metaPort}），落地检测会全部失败。` +
      '请启动 http-meta（Docker 版需带 http-meta tag 的镜像），否则将降级为只用入口信息');
  }
  if (!entranceOk) {
    console.error('[SCOPE] ERROR: 本地 GeoIP 库不可用，入口检测会失败。' +
      '请配置 SUB_STORE_MMDB_COUNTRY_PATH / SUB_STORE_MMDB_ASN_PATH，或去掉 #internal 改用在线库');
  }

  // 落地检测：经 http-meta 起核心，用节点出口访问 IP 查询接口
  // internal 时响应视为纯文本 IP，改由本地 GeoIP 库解析（默认接口换为 checkip.amazonaws.com）
  // http_meta_host/port 可自定义 http-meta 地址（默认 127.0.0.1:9876）
  // disable_failed_cache：保留成功缓存，但失败节点每次重试，避免一次 http-meta 故障把落地检测永久锁死。
  const geoUrl =
    'https://raw.githubusercontent.com/xream/scripts/main/surge/modules/sub-store-scripts/' +
    `check/http_meta_geo.js#${internal ? 'internal&' : ''}geo&retries=${retries}&timeout=${timeout}&cache&disable_failed_cache` +
    `&http_meta_host=${metaHost}&http_meta_port=${metaPort}`

  // 入口检测：直接查节点服务器 IP 的归属，不经代理
  // internal 时用 GeoIP 库离线解析，省掉一次 HTTP 请求
  // ⚠️ 不加 remove_failed：加上它会把入口检测失败的节点直接删掉，
  //    与第 8 步「保留所有节点」和重命名的四分支兜底（缺哪边显示哪边）相矛盾，
  //    表现为订阅里节点莫名变少。保留节点，让 RENAME 按 _geo 单边命名。
  const entranceUrl =
    'https://raw.githubusercontent.com/xream/scripts/main/surge/modules/sub-store-scripts/' +
    `check/entrance.js#${internal ? 'internal&' : ''}entrance&cache&incompatible` +
    `&retries=${retries}&timeout=${timeout}`

  // 重命名取的字段两套接口不一样：ip-api 给 country/isp，GeoIP 库给 countryCode/aso
  const RENAME = internal ? RENAME_INTERNAL : RENAME_ONLINE

  // ===== 分三段跑，好在中间统计检测成功率 =====
  // 一条链跑到底的话，步骤 8 会把缺字段的节点全筛掉，最后只看到「订阅是空的」，
  // 无从判断是入口挂了、落地挂了、还是 http-meta 根本没起来。
  const PRE = [
    {
      type: 'Quick Setting Operator',
      args: {
        useless: 'DISABLED',
        udp: 'ENABLED',
        scert: 'ENABLED',
        tfo: 'ENABLED',
        'vmess aead': 'DEFAULT',
      },
    },
    // 丢掉注释行（`# xxx` / `// xxx`），它们不是节点
    { type: 'Regex Filter', args: { keep: false, regex: ['^(#|\\/\\/)'] } },
    // 域名节点先解析成 IP：入口检测要拿 IP 才能查归属
    // filter=disabled 不过滤，解析失败的域名节点保留（mihomo 连接时会自己解析）
    {
      type: 'Resolve Domain Operator',
      args: { provider: dns4, type: 'IPv4', filter: 'disabled', cache: 'enabled', url: dnsUrl },
    },
    // 再补一轮 IPv6；默认 filter=IPOnly 只保留已成 IP 的节点（对齐源 JSON），可用 #filter6=disabled 改为不过滤
    {
      type: 'Resolve Domain Operator',
      args: { provider: dns6, type: 'IPv6', filter: filter6, cache: 'enabled', url: dnsUrl },
    },
    // 同 server+port+type 视为重复节点，只留第一条
    { type: 'Script Operator', args: { mode: 'script', content: DEDUP_SCRIPT } },
  ]

  // 只把「有希望成功」的检测塞进去：明知会失败就不必再浪费一轮请求
  const DETECT = []
  if (metaOk) {
    DETECT.push({ type: 'Script Operator', args: { mode: 'link', content: geoUrl } })
  }
  if (entranceOk) {
    DETECT.push({ type: 'Script Operator', args: { mode: 'link', content: entranceUrl } })
  }

  // ProxyUtils.process 是 Sub-Store 官方脚本 API，等价于订阅里配置一整条处理链。
  // source / raw / $options 每段都原样透传，让链内脚本拿到和导入 JSON 时相同的上下文
  const source = context && context.source !== undefined ? context.source : undefined
  const raw = context && context.raw !== undefined ? context.raw : undefined
  const opts = typeof $options !== 'undefined' ? $options : undefined
  const run = (steps, list) => ProxyUtils.process(list, steps, targetPlatform, source, opts, raw, {})
  const safeRun = async (steps, list, phase) => {
    try {
      return await run(steps, list)
    } catch (e) {
      console.error(`[SCOPE] ERROR: ${phase} 处理阶段失败，保留当前节点：${e && e.message}`)
      return list
    }
  }

  let out = await safeRun(PRE, proxies, 'PRE')
  if (DETECT.length) out = await safeRun(DETECT, out, 'DETECT')

  const total = out.length
  const withGeo = out.filter((p) => p._geo).length
  const withEntrance = out.filter((p) => p._entrance).length
  console.log(`[SCOPE] INFO: 检测结果 —— 落地 ${withGeo}/${total}，入口 ${withEntrance}/${total}`)

  // 步骤 8 保留所有节点，重命名脚本根据 _geo/_entrance 决定改名策略
  // 这里只需要日志提示单边失败
  if (withGeo === 0 && total > 0) {
    console.error('[SCOPE] ERROR: 落地检测全部失败，节点将只显示入口信息或原名字')
  }
  if (withEntrance === 0 && total > 0) {
    console.error('[SCOPE] ERROR: 入口检测全部失败，节点将只显示落地信息或原名字')
  }

  const POST = [
    // 保留所有节点：解析失败或检测失败的节点也保留，重命名脚本会根据 _geo/_entrance 决定改名策略。
    // 注意 Script Filter 的 script 模式 content 必须是**完整的 filter 函数定义**
    // （Sub-Store 用 dh("filter", content) 拼成 new Function(..., content + " return filter")，
    //  只会把它当函数体求值），写成 `return true` 会得到非函数值并抛
    //  TypeError: dh(...) is not a function，整步被丢弃。
    {
      type: 'Script Filter',
      args: { mode: 'script', content: 'async function filter(input = [], targetPlatform, context) { return input }' },
    },
    // 重命名（RENAME 内部会判断 _geo/_entrance 谁缺失，缺哪边就只显示另一边，都没有就保持原名字）
    { type: 'Script Operator', args: { mode: 'script', content: RENAME } },
    // 按名称升序，让重名节点挨在一起
    { type: 'Sort Operator', args: 'asc' },
    // 重名的追加 ⁰¹²³ 上标；link 留空表示直接接在名字后面
    {
      type: 'Handle Duplicate Operator',
      args: { action: 'rename', position: 'back', template: '⁰ ¹ ² ³ ⁴ ⁵ ⁶ ⁷ ⁸ ⁹', link: '' },
    },
  ]

  // 还原域名（如果开启）：解析成功的节点 server 被替换成 IP，这里还原成原始域名
  if (restoreDomain) {
    POST.push({
      type: 'Script Operator',
      args: {
        mode: 'script',
        content: 'if ($server._domain) { $server.server = $server._domain; delete $server._domain }',
      },
    })
  }

  return await safeRun(POST, out, 'POST')
}


// 探测 http-meta 是否可达。连不上（ECONNREFUSED）返回 false。
// 探不到结果时保守返回 true —— 真正兜底的是后面的检测计数，这里只是提前给个明确提示。
async function probeHttpMeta(host, port, timeout) {
  try {
    const $ = typeof $substore !== 'undefined' ? $substore : null
    if (!$ || !$.http || typeof $.http.get !== 'function') return true
    await $.http.get({
      url: `http://${host}:${port}/`,
      timeout: Math.min(parseFloat(timeout) || 2000, 3000),
    })
    return true
  } catch (e) {
    return false
  }
}

// `internal` 参数三态：
//   不传 / 'auto' -> 自动探测，本地库可用就用本地，否则回退在线
//   '#internal' 或 '#internal=true' -> 强制本地库
//   '#internal=false' -> 强制在线库
// localGeoip 由调用方传入，避免重复读 MMDB 文件
function resolveInternal(value, localGeoip) {
  if (value === undefined || value === null || value === '' || String(value).toLowerCase() === 'auto') {
    return localGeoip
  }
  return toBool(value)
}

// GeoIP 库探针：探针 IP 不能用 1.1.1.1 —— 它是 Cloudflare 任播地址，
// GeoLite2-Country 里只有 registeredCountry 没有 country，geoip() 返回 undefined，
// 会让「好库被误判为坏库」。轮询几个 host 段稳定、必然有 country 记录的 IP。
const PROBE_IPS = ['8.8.8.8', '114.114.114.114', '223.5.5.5'];

// 从 MMDB 实例探测库是否可用：任一探针 IP 同时查到 country 和 asn 即算可用。
// 单独抽出来是为了能脱离 Sub-Store 运行时做纯函数测试。
function pickGeoipProbe(mmdb) {
  let country;
  let asn;
  for (const ip of PROBE_IPS) {
    if (!country && mmdb && mmdb.geoip) country = mmdb.geoip(ip);
    if (!asn && mmdb && mmdb.ipaso) asn = mmdb.ipaso(ip);
    if (country && asn) break;
  }
  return { country, asn };
}

// 本地 GeoIP 库是否真的可用。三处都会用到它，必须和下游脚本的判断保持一致：
//   - 代理 App 版：entrance.js 靠 $utils.geoip / $utils.ipaso
//   - Node.js 版：靠 ProxyUtils.MMDB（读 SUB_STORE_MMDB_COUNTRY_PATH / ASN_PATH）
// 构造 MMDB 时文件不存在会直接抛错（见 backend/src/utils/geo.js:796、806），所以要用 try 包住
// ProxyUtils 必须由调用方传入：脚本沙箱里的 ProxyUtils 是注入的，
// 直接用闭包里的全局 ProxyUtils 会让「注入假 MMDB」这类测试失效
function hasLocalGeoip(ProxyUtils) {
  // 代理 App 版（Surge / Loon build >= 692）自带 $utils
  try {
    if (
      typeof $utils !== 'undefined' &&
      $utils &&
      typeof $utils.geoip === 'function' &&
      typeof $utils.ipaso === 'function'
    ) {
      return true;
    }
  } catch (e) {
    /* $utils 未定义时 typeof 不会抛，这里兜个底 */
  }
  // Node.js 版：country 和 asn 两个库都得在，否则重名改名时会缺字段
  try {
    const mmdb = new ProxyUtils.MMDB();
    const { country, asn } = pickGeoipProbe(mmdb);
    if (!country || !asn) {
      console.error(`[SCOPE] ERROR: MMDB 文件存在但查询失败（geoip=${country}, ipaso=${asn}），回退在线库`);
    }
    return !!(country && asn);
  } catch (e) {
    console.error(`[SCOPE] ERROR: MMDB 不可用（${e && e.message}），回退在线库。` +
      '请检查 SUB_STORE_MMDB_COUNTRY_PATH / SUB_STORE_MMDB_ASN_PATH 是否指向存在的 .mmdb 文件');
    return false;
  }
}

// 校验并归一化 DNS provider，非法值回退到 Ali。
//
// 这里绝对不能 throw：Sub-Store 的 ApplyOperator 捕获 operator 的任何异常后会回退到
// nodeFunc（backend/src/core/proxy-utils/processors/index.js:1675-1716），而 nodeFunc
// 把脚本包进 `for await (let $server of proxies) { <脚本> list.push($server) }`——
// 本脚本的 async function operator 只是被声明、从不被调用，结果原样返回节点：
// 日志里有一行 error，但输出看起来完全正常，等于整条链静默不执行。
// 所以参数写错只能记日志 + 回退，让处理链继续跑。
function resolveDnsProvider(value, dft, type, url) {
  const provider = String(value === undefined ? dft : value).trim()
  const known = ['Custom', 'Google', 'IP-API', 'Cloudflare', 'Ali', 'Tencent']
  const fallback = (why) => {
    console.error(`[SCOPE] ERROR: ${why}，已回退到 Ali`)
    return 'Ali'
  }
  if (!known.includes(provider)) {
    return fallback(`无效的 DNS 提供方 "${provider}"，可选：${known.join(' / ')}`)
  }
  if (provider === 'IP-API' && type === 'IPv6') {
    return fallback('DNS 提供方 IP-API 不支持解析 IPv6')
  }
  if (provider === 'Custom' && !String(url || '').trim()) {
    return fallback('provider 为 Custom 时必须提供 dnsUrl（#dnsUrl=https://dns.alidns.com/dns-query）')
  }
  return provider
}

// 步骤 4 的过滤模式只接受两种值，非法值回退到对齐源 JSON 的 IPOnly。
function resolveFilter6(value, fallback) {
  const normalized = String(value === undefined ? fallback : value).trim()
  if (normalized === 'IPOnly' || normalized === 'disabled') return normalized
  console.error(`[SCOPE] ERROR: 无效的 filter6 "${normalized}"，已回退到 IPOnly`)
  return 'IPOnly'
}

// 把 AnyTLS 的时长字段规范成 mihomo 需要的整数秒，避免 http-meta 整体启动失败。
function normalizeDetectorProxies(proxies) {
  let changed = 0
  const fields = ['idle-session-check-interval', 'idle-session-timeout', 'min-idle-session']
  const list = (Array.isArray(proxies) ? proxies : []).map((proxy) => {
    if (!proxy || typeof proxy !== 'object') return proxy
    const hasField = fields.some((field) => proxy[field] !== undefined)
    if (!hasField) return proxy
    const copy = { ...proxy }
    let localChanged = false
    for (const field of fields) {
      if (copy[field] === undefined) continue
      const seconds = parseDurationSeconds(copy[field])
      if (seconds === undefined) {
        delete copy[field]
        localChanged = true
      } else if (copy[field] !== seconds) {
        copy[field] = seconds
        localChanged = true
      }
    }
    if (!localChanged) return proxy
    changed += 1
    return copy
  })
  return { proxies: list, changed }
}

function parseDurationSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value))
  const match = String(value == null ? '' : value).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i)
  if (!match) return undefined
  const number = Number(match[1])
  const unit = String(match[2] || 's').toLowerCase()
  const seconds = unit === 'ms' ? number / 1000 : unit === 'm' ? number * 60 : unit === 'h' ? number * 3600 : number
  return Math.max(0, Math.round(seconds))
}

// `#internal` 解析出来是 true，`#internal=false` 是字符串，统一成布尔值
function toBool(value) {
  if (typeof value === 'boolean') return value
  if (value === undefined || value === null) return false
  const s = String(value).toLowerCase()
  return !(s === '' || s === 'false' || s === '0' || s === 'off' || s === 'disabled')
}

// 按 server+port+type 去重，并清掉上一轮检测留下的字段
const DEDUP_SCRIPT = `function operator(proxies = []) {
    function removeDuplicates(arr, fields) {
        const map = new Map()
        return arr.filter(item => {
            const key = fields.map(field => item[field]).join('-')
            if (map.has(key)) {
                return false
            } else {
                map.set(key, true)
                return true
            }
        })
    }
    return removeDuplicates(proxies, ['server', 'port', 'type']).map(i => {
      delete i._geo
      delete i._entrance
      return i
    })
}
`

// 在线 IP 库（ip-api.com）：country 为国家名，isp 为运营商
// 四分支兜底：两边都有 → 正常「入口 ➮ 落地」；只有一边 → 只显示有的那边；都没有 → 保持原名字
const RENAME_ONLINE = `
const { _entrance, _geo } = $server
if (!_geo && !_entrance) {
  // 没有检测信息，保持原名字
} else {
  const flag = (s) => ProxyUtils.getFlag(s || '').replace(/🇹🇼/g, '🇼🇸')
  let name
  if (_geo && _entrance) {
    const both =
      _entrance.isp !== _geo.isp || _entrance.country !== _geo.country
    name = both
      ? \`\${flag(_entrance.country)} \${_entrance.isp} ➮ \${flag(_geo.country)} \${_geo.isp} [\${$server.type}]\`
      : \`\${flag(_geo.country)} \${_geo.isp} [\${$server.type}]\`
  } else if (_geo) {
    name = \`\${flag(_geo.country)} \${_geo.isp} [\${$server.type}]\`
  } else {
    name = \`\${flag(_entrance.country)} \${_entrance.isp} [\${$server.type}]\`
  }
  $server.name = name
}
delete $server._entrance
delete $server._geo
`

// 内置 GeoIP 库：countryCode 为国家码，aso 为运营商/ASN 名
const RENAME_INTERNAL = `
const { _entrance, _geo } = $server
if (!_geo && !_entrance) {
  // 没有检测信息，保持原名字
} else {
  const flag = (s) => ProxyUtils.getFlag(s || '').replace(/🇹🇼/g, '🇼🇸')
  let name
  if (_geo && _entrance) {
    const both =
      _entrance.aso !== _geo.aso || _entrance.countryCode !== _geo.countryCode
    name = both
      ? \`\${flag(_entrance.countryCode)} \${_entrance.aso} ➮ \${flag(_geo.countryCode)} \${_geo.aso} [\${$server.type}]\`
      : \`\${flag(_geo.countryCode)} \${_geo.aso} [\${$server.type}]\`
  } else if (_geo) {
    name = \`\${flag(_geo.countryCode)} \${_geo.aso} [\${$server.type}]\`
  } else {
    name = \`\${flag(_entrance.countryCode)} \${_entrance.aso} [\${$server.type}]\`
  }
  $server.name = name
}
delete $server._entrance
delete $server._geo
`
