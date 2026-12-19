/**
 * 节点多 IP 裂变（入口版）—— Sub-Store「脚本操作」
 * ------------------------------------------------------------------
 * 作用：
 *   把「域名类型」的节点，用 DoH（可带 EDNS Client Subnet）解析成多个入口 IP，
 *   再把每个 IP 裂变成一个独立节点；节点名前缀标注该入口 IP 的「运营商 + IP 第一段」。
 *
 * 命名规则：
 *   使用 IP 真实归属命名：
 *   国内 →「公司/运营商+IP首段」（如「华为116」「电信119 - 原名」），
 *   海外 →「国家/地区+IP首段」（如「新加坡119 - 原名」）。
 *   ip-api 的 org/as/asname 命中公司时优先按公司命名；否则按电信/移动/联通等承载网命名。
 *
 * 流程：
 *   1) 遍历节点，对域名节点发起 DoH 解析（每个 EDNS 线路一条），拿到各自的 IP；
 *   2) 汇总所有唯一 IP，用 ip-api.com 查运营商与国家/地区；
 *   3) 每个唯一 IP 复制成一个新节点，server 换成该 IP，name 换成「运营商/国家+IP首段」。
 *
 * 脚本参数（Sub-Store「键/值」中的 $arguments）：
 *   edns           JSON 数组。每条 EDNS 线路包含 name 和 ip，例如：
 *                  [{"name":"移动","ip":"111.47.229.151"}]
 *   dohs           JSON 数组。DoH 服务器列表，例如：
 *                  ["https://doh.pub/dns-query","https://dns.alidns.com/dns-query"]
 *   doh            字符串。单个 DoH 地址，也支持直接粘贴 nameserver: YAML 文本。
 *   httpecs        true / false。true 时不发送 DNS ECS，改用 CF-Connecting-IP、
 *                  True-Client-IP 和 UA 让 DoH 网关按客户端 IP 做隐式分流；默认 false。
 *                  未显式传 edns 时默认使用三网各两个（南部+东部）共 6 条地址。
 *   dohua          字符串。httpecs=true 时发送的 User-Agent，默认 mihomo/1.19.0。
 *   ip             字符串。手动补充未公开的入口 IP，一行一个域名，支持 * 通配符，多个 IP 用分号分隔：
 *                    google.com:1.1.1.1;2.2.2.2
 *                    *.google.com:3.3.3.3
 *                    example.com:3.3.3.3;4.4.4.4
 *                  命中的域名会把公开解析结果和手动 IP 合并、去重后一起裂变。
 *   seq            true / false。节点名称是否追加序号，默认 false。
 *   nodoh          true / false。true 时完全跳过 DoH，只用 ip 参数中的手动 IP。
 *   country        all / cn / nocn。按入口 IP 国家过滤结果，默认 all。
 *   wideedns       true / false。true 时启用每运营商 3 个区域的 9 条 EDNS；默认每运营商 1 条。
 *   hosts          字符串或对象。在 DoH 解析前按 hosts 映射替换节点 server，支持
 *                  文本 `old.example: new.example`（可多行）或 JSON 多键对象。
 *   resolveLimit   正整数。全局同时进行的 DoH 请求数，默认 3。
 *   geoipLimit     正整数。同时查询归属地的 IP 数，默认 3。
 *   resolveRetries / resolveBackoffAfter / resolveBackoffMs / resolveBackoffMaxMs
 *                  可选。覆盖 DoH 重试次数和线性退避参数。
 *   mode=link 时，$arguments 从脚本 URL 的 # 参数读取；只填写 UI 的 arguments 对象不会传入云端脚本。
 *
 * 注意：
 *   - 只对「域名」节点裂变；server 本身是 IP 的节点不裂变，但也会查归属后改名（查不到则保留原名）；
 *   - 解析失败不抛错，会回退保留原节点；地理定位失败则回退用 EDNS 线路名命名；
 *   - 解析用「多 DoH 源轮询 + 失败换源重试 + 连续失败线性退避」，缓解单源被限速；
 *   - 解析/地理定位都做了并发限制，避免一次性打爆 DoH 或 ip-api 被限速；
 *   - 未传参数时使用下方 CONFIG 的默认配置；
 *   - 缓存：解析结果与归属地都走 Sub-Store 的 scriptResourceCache（key 带版本号，沿用 Sub-Store 默认缓存策略）；
 *     若以 mode=link 方式引入本脚本，可在链接后加 #noCache 让 Sub-Store 每次都重新拉取脚本内容（不吃脚本下载缓存）。
 */
async function operator(proxies = [], targetPlatform, context) {
  // ==================== 配置区（按需修改） ====================
  const CONFIG = {
    // DoH 服务器地址列表（多源轮询，避免单源被限速/超时后整批解析失败）。
    // 每次解析从列表里选一个，失败自动换下一个源重试。
    // 可放多个厂商，如腾讯/阿里/Google/Cloudflare/Quad9。
    dohs: [
      'https://doh.pub/dns-query',
      'https://dns.alidns.com/dns-query',
      'https://cloudflare-dns.com/dns-query',
      'https://dns.google/dns-query',
      'https://dns.quad9.net/dns-query',
    ],

    // true 时不带 ECS，使用 HTTP 头 CF-Connecting-IP / True-Client-IP + UA 兼容隐式 ECS 网关。
    httpEcs: false,
    dohUserAgent: 'mihomo/1.19.0',

    // 单条解析最多尝试几个 DoH 源（换源重试次数上限）。
    // 例：3 → 最多依次试 3 个不同的源，全失败才算这条解析失败。
    resolveRetries: 3,

    // 连续解析失败达到该次数后，插入一段退避等待（应对被限速）。
    // 设为 0 关闭退避。
    resolveBackoffAfter: 2,

    // 每次退避的基础毫秒数，实际等待 = base * 已退避轮次（简单线性退避）。
    resolveBackoffMs: 800,

    // 单次退避等待上限，避免源持续失败时无限增长。
    resolveBackoffMaxMs: 5000,

    // 查询记录类型：'A' 解析 IPv4，'AAAA' 解析 IPv6。
    type: 'A',

    // EDNS Client Subnet 列表（ECS）。
    // 原理：向 DoH 声明「请求方位于某个网段」，权威 DNS 会优先返回该网段就近的入口 IP，
    // 从而让同一域名解析出不同运营商/地区的多个入口。
    //   name：线路标签（解析失败时用于兜底命名，不参与最终入口命名）；
    //   ip：  ECS 用的客户端 IP（不同运营商/地区各填一个）。
    edns: [
      // 默认每运营商一条，降低 DoH 请求量。
      { name: '移动', ip: '111.47.229.151' },
      { name: '电信', ip: '116.207.181.162' },
      { name: '联通', ip: '119.36.124.169' },
    ],

    // wideedns=true 时使用的扩展线路：每运营商 3 个区域。
    wideEdns: false,
    wideEdnsLines: [
      { name: '移动-广州', ip: '111.47.229.151' },
      { name: '移动-杭州', ip: '112.17.0.1' },
      { name: '移动-北京', ip: '117.136.0.1' },
      { name: '电信-湖北', ip: '116.207.181.162' },
      { name: '电信-广东', ip: '113.108.0.1' },
      { name: '电信-上海', ip: '116.228.0.1' },
      { name: '联通-湖北', ip: '119.36.124.169' },
      { name: '联通-广东', ip: '221.4.0.1' },
      { name: '联通-北京', ip: '123.125.0.1' },
    ],

    // httpecs=true 且未显式传 edns / 未开 wideedns 时使用的线路：三网各两个（南部 + 东部）。
    httpEcsLines: [
      { name: '移动-广州', ip: '111.47.229.151' },
      { name: '移动-杭州', ip: '112.17.0.1' },
      { name: '电信-广东', ip: '113.108.0.1' },
      { name: '电信-上海', ip: '116.228.0.1' },
      { name: '联通-广东', ip: '221.4.0.1' },
      { name: '联通-上海', ip: '58.247.0.1' },
    ],

    // 命名是否带序号。false →「电信119 - 原名」；true →「电信119 1 - 原名」。
    seq: false,

    // 是否额外保留一条原始域名节点（未解析，直接用原 server）。
    keepOriginal: false,

    // true 时跳过 DoH，只裂变 ip 参数中手动提供的 IP；没有映射的域名保持原节点。
    noDoh: false,

    // 入口 IP 国家过滤：all / cn / nocn。countryCode 未知时 cn/nocn 都不保留。
    countryFilter: 'all',

    // 手动补充 IP（参数 key=ip）。格式：域名:IP1;IP2，可写多行。
    // 命中的域名会把这些 IP 追加到公开 DoH 解析结果之后，统一去重。
    manualIps: '',

    // hosts 映射（参数 key=hosts）：命中节点先替换 server，再进入 DoH 与 ip 匹配。
    hosts: '',

    // 并发限制：
    //   resolveLimit：全局同时最多几个 DoH 请求；默认 3。
    //   geoipLimit：  同时查询几个 IP 的归属地（ip-api 免费版约 45 次/分，别调太大）。
    resolveLimit: 3,
    geoipLimit: 3,

    // BGP/云厂商识别：优先匹配 ip-api 的 org / as / asname。
    // 例如 116.63.90.186 的 isp 是 Unicom，但 org 是 Huawei Cloud，应命名为「华为116」。
    companyMap: [
      [/tencent|腾讯/i, '腾讯'],
      [/alibaba|aliyun|阿里云|阿里/i, '阿里'],
      [/huawei|华为/i, '华为'],
      [/volcano|volcengine|bytedance|字节跳动|火山/i, '火山'],
      [/dr\.?peng|鹏博士/i, '鹏博士'],
      [/baidu|百度/i, '百度'],
      [/kingsoft|金山云/i, '金山'],
      [/ucloud|优刻得/i, 'UCloud'],
      [/sinnet|光环新网/i, '光环新网'],
      [/vnet|世纪互联/i, '世纪互联'],
      [/gds|万国数据/i, '万国数据'],
      [/qingcloud|青云/i, '青云'],
      [/china mobile cloud|移动云/i, '移动云'],
      [/ctyun|天翼云/i, '天翼云'],
      [/unicom cloud|联通云/i, '联通云'],
    ],

    // 普通单线/承载网 → 运营商中文名。公司映射未命中时才使用。
    ispMap: [
      [/telecom|chinanet|电信/i, '电信'],
      [/mobile|移动/i, '移动'],
      [/unicom|cnc|联通/i, '联通'],
      [/cernet|教育/i, '教育网'],
      [/broadcast|广电/i, '广电'],
    ],
  };
  // ============================================================

  // 日志：优先走 Sub-Store 的 info 通道，没有就忽略（不报错）。
  const log = (msg) => {
    try { if (typeof $substore !== 'undefined' && $substore && $substore.info) $substore.info(msg); } catch (e) {}
  };
  let customEdns = false;

  // 从一段文本里提取 DoH 地址：既认「一行一个 URL」，也认 mihomo/Clash 风格的
  // `nameserver:` YAML 块（含 `- https://...` 子项），还认 JSON 数组/对象。
  // 例（key=doh / key=dohs 的 value 可直接粘下面这段）：
  //   nameserver:
  //     - https://hydrogen1693.com:44443/dns-query/<id>
  //     - https://subprime7404.com:44443/dns-query/<id>
  // 只保留 http(s) 开头的 URL，其余行（缩进、`nameserver:`、注释、`#` 行）一律忽略。
  const extractDohUrls = (input) => {
    // 数组：逐个元素递归（元素可能是 URL 字符串）
    if (Array.isArray(input)) {
      return input.map((x) => extractDohUrls(x)).flat().filter(Boolean);
    }
    // 对象：把所有 value 递归进来（兼容 { nameserver: [...] } / { dohs: [...] }）
    if (input && typeof input === 'object') {
      return Object.values(input).map((x) => extractDohUrls(x)).flat().filter(Boolean);
    }
    const s = String(input == null ? '' : input).trim();
    if (!s) return [];
    // 字符串形式的 JSON（数组或对象）先解析
    if (s.startsWith('[') || s.startsWith('{')) {
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object') return extractDohUrls(parsed);
      } catch (e) { /* 不是 JSON，当普通文本处理 */ }
    }
    // 文本扫描：抓出所有 http(s):// 开头的地址（兼容一行一条 / YAML 列表项 / 行内多地址）。
    // 用宽松的贪婪匹配到空白/引号/行尾，允许端口与路径（如 :44443/dns-query/<id>）。
    const out = [];
    const re = /https?:\/\/[^\s"'`,]+/gi;
    let m;
    while ((m = re.exec(s))) {
      // 去掉粘贴时可能带上的行尾逗号
      const url = m[0].replace(/[;,]+$/, '');
      if (url && !out.includes(url)) out.push(url);
    }
    return out;
  };

  // 运行时参数（Sub-Store「键/值」）可覆盖 CONFIG 中的 edns / dohs / doh / seq / 并发数。
  // 支持多种格式：JSON 数组（只给 edns）、JSON 对象、Sub-Store 传的对象，
  // 以及 doh/dohs 直接粘贴的 `nameserver:` YAML 文本（自动抽取其中 DoH 地址）。
  try {
    if (typeof $arguments !== 'undefined' && $arguments) {
      let arg = $arguments;
      // 字符串形式的 JSON 先尝试解析
      if (typeof arg === 'string') {
        const s = arg.trim();
        if (s.startsWith('{') || s.startsWith('[')) { try { arg = JSON.parse(s); } catch (e) {} }
      }
      if (Array.isArray(arg)) {
        const edns = normalizeEdns(arg, ProxyUtils);
        if (edns.length) { CONFIG.edns = edns; customEdns = true; }
        else log('ignored invalid $arguments edns array');
      } else if (arg && typeof arg === 'object') {
        if (arg.edns != null) {
          const edns = normalizeEdns(arg.edns, ProxyUtils);
          if (edns.length) { CONFIG.edns = edns; customEdns = true; }
          else log('ignored invalid edns arguments; kept CONFIG.edns');
        }
        // dohs 优先（数组），其次 doh；
        // doh/dohs 的 value 也可以是文本（含 nameserver YAML 块），统一抽取其中 DoH 地址。
        if (arg.dohs != null) {
          const urls = extractDohUrls(arg.dohs);
          if (urls.length) CONFIG.dohs = urls;
        } else if (arg.doh != null) {
          const urls = extractDohUrls(arg.doh);
          if (urls.length) CONFIG.dohs = urls;
        }
        if (arg.httpecs != null) CONFIG.httpEcs = arg.httpecs === true || arg.httpecs === 'true' || arg.httpecs === 1 || arg.httpecs === '1';
        if (arg.dohua != null) {
          const ua = String(arg.dohua).trim();
          if (ua) CONFIG.dohUserAgent = ua;
        }
        // seq 兼容 true / 'true' / 1 / '1'
        if (arg.seq != null) CONFIG.seq = arg.seq === true || arg.seq === 'true' || arg.seq === 1 || arg.seq === '1';
        if (arg.nodoh != null) CONFIG.noDoh = arg.nodoh === true || arg.nodoh === 'true' || arg.nodoh === 1 || arg.nodoh === '1';
        if (arg.country != null) {
          const country = String(arg.country).trim().toLowerCase();
          if (country === 'all' || country === 'cn' || country === 'nocn') CONFIG.countryFilter = country;
          else log(`ignored invalid country=${arg.country}; expected all, cn or nocn`);
        }
        if (arg.wideedns != null) CONFIG.wideEdns = arg.wideedns === true || arg.wideedns === 'true' || arg.wideedns === 1 || arg.wideedns === '1';
        if (arg.ip != null) CONFIG.manualIps = arg.ip;
        if (arg.hosts != null) CONFIG.hosts = arg.hosts;
        if (arg.resolveLimit != null) CONFIG.resolveLimit = toPositiveInt(arg.resolveLimit, CONFIG.resolveLimit, 32);
        if (arg.geoipLimit != null) CONFIG.geoipLimit = toPositiveInt(arg.geoipLimit, CONFIG.geoipLimit, 32);
        if (arg.resolveRetries != null) CONFIG.resolveRetries = toPositiveInt(arg.resolveRetries, CONFIG.resolveRetries, 16);
        if (arg.resolveBackoffAfter != null) CONFIG.resolveBackoffAfter = toNonNegativeInt(arg.resolveBackoffAfter, CONFIG.resolveBackoffAfter, 100);
        if (arg.resolveBackoffMs != null) CONFIG.resolveBackoffMs = toNonNegativeInt(arg.resolveBackoffMs, CONFIG.resolveBackoffMs, 600000);
        if (arg.resolveBackoffMaxMs != null) CONFIG.resolveBackoffMaxMs = toPositiveInt(arg.resolveBackoffMaxMs, CONFIG.resolveBackoffMaxMs, 600000);
      } else if (typeof arg === 'string') {
        // 非 JSON 的纯文本参数：直接当作 DoH 配置文本抽取（方便只填一段 nameserver）。
        const urls = extractDohUrls(arg);
        if (urls.length) CONFIG.dohs = urls;
      }
    }
  } catch (e) {}
  if (!customEdns) {
    if (CONFIG.wideEdns) CONFIG.edns = CONFIG.wideEdnsLines.slice();
    else if (CONFIG.httpEcs) CONFIG.edns = CONFIG.httpEcsLines.slice();
  }

  const hostResult = applyHosts(proxies, CONFIG.hosts);
  proxies = hostResult.proxies;
  if (hostResult.count) log(`hosts replaced ${hostResult.count} mappings`);
  const manualIpMap = parseManualIpMap(CONFIG.manualIps, ProxyUtils);
  const dohCacheTag = `${CONFIG.httpEcs ? 'http' : 'ecs'}:${hashString(`${CONFIG.dohUserAgent}\n${(CONFIG.dohs || []).join('\n')}`)}`;
  const inflightDoH = new Map();

  // 按映射表匹配文本；未命中返回空串（外层会走兜底命名）。
  const matchName = (text, map) => {
    if (!text) return '';
    for (const [re, name] of map) { if (re.test(text)) return name; }
    return '';
  };

  // 公司（BGP/云厂商）优先，普通承载网再回退到运营商。
  const pickGeoOperator = (data) => {
    const companyText = [data.org, data.as, data.asname, data.isp].filter(Boolean).join(' ');
    // 承载网只看 ISP/AS；org 里的公司名可能含有 Telecom 等误导词。
    const lineText = [data.isp, data.asname, data.as].filter(Boolean).join(' ');
    return matchName(companyText, CONFIG.companyMap) || matchName(lineText, CONFIG.ispMap);
  };

  // 取 IP 第一段：IPv4 取第一段数字（119.36.x.x → 119）。
  // IPv6 不拼 16 进制首组，返回空串让前缀退化为运营商/国家。
  const firstSeg = (ip) => {
    const s = String(ip || '');
    if (s.includes(':')) return '';
    return s.split('.')[0] || '';
  };

  // 国家码 → 中文常用名。ip-api 的 lang=zh-CN 偶尔仍返回英文 country 名，
  // 命中此表时用中文兜底，避免命名中英混杂（如「United States119」）。
  const COUNTRY_CN = {
    CN: '中国', HK: '香港', TW: '台湾', MO: '澳门', JP: '日本', KR: '韩国', SG: '新加坡',
    US: '美国', GB: '英国', DE: '德国', FR: '法国', NL: '荷兰', RU: '俄罗斯', CA: '加拿大',
    AU: '澳大利亚', IN: '印度', TH: '泰国', VN: '越南', MY: '马来西亚', ID: '印度尼西亚',
    PH: '菲律宾', TR: '土耳其', BR: '巴西', IT: '意大利', ES: '西班牙', SE: '瑞典',
    CH: '瑞士', AE: '阿联酋', SA: '沙特', IL: '以色列', MX: '墨西哥',
  };
  const countryCN = (country, code) => {
    // 已经是中文（含非 ASCII）就原样返回
    if (country && /[^\x00-\x7F]/.test(country)) return country;
    return (code && COUNTRY_CN[code]) || country || '';
  };

  // 生成节点名前缀。优先级：
  //   1) 国内（countryCode=CN）且命中 ispMap → 运营商 + IP 首段（如 电信119）
  //   2) 有国家信息（含海外、国内未命中运营商）→ 国家/地区 + IP 首段（如 新加坡119、中国119）
  //   3) 地理定位失败 → EDNS 线路名（单线路全称，多线路各取首字去重，如 移/电/联）
  const buildPrefix = (ip, geo, lines) => {
    const seg = firstSeg(ip);
    if (geo && geo.operator && geo.countryCode === 'CN') return geo.operator + seg;
    const cn = countryCN(geo && geo.country, geo && geo.countryCode);
    if (cn) return cn + seg;
    if (!lines || lines.length === 0) return seg;
    if (lines.length === 1) return lines[0];
    // 多条线路取首字并去重（避免「移动/电信」这类同首字重复）
    return [...new Set(lines.map((n) => (n || '')[0]).filter(Boolean))].join('/');
  };

  // 去掉脚本内部字段，避免泄漏进输出节点（_domain / _resolved_ips）。
  const cleanNode = (p) => {
    if (!p || typeof p !== 'object') return p;
    const { _domain, _resolved_ips, ...rest } = p;
    return rest;
  };

  // scriptResourceCache 是 Sub-Store 提供的脚本级缓存，用于避免重复 DoH / 定位请求。
  // 某些环境可能没有该对象；缓存失败不影响主流程。
  const cache = typeof scriptResourceCache !== 'undefined' && scriptResourceCache ? scriptResourceCache : null;
  const cacheGet = (k) => { try { return cache && cache.get(k); } catch (e) { return undefined; } };
  const cacheSet = (k, v) => {
    if (!cache) return;
    try { cache.set(k, v); } catch (e) {}
  };

  // 并发限制器：最多 limit 个任务同时执行，避免一次性打爆接口。
  const mapLimit = async (items, limit, fn) => {
    const arr = [...items];
    const results = new Array(arr.length);
    let idx = 0;
    const run = async () => {
      while (idx < arr.length) {
        const i = idx++;
        results[i] = await fn(arr[i], i);
      }
    };
    const n = Math.max(1, Math.min(limit, arr.length || 1));
    await Promise.all(Array.from({ length: n }, run));
    return results;
  };

  // DoH 全局并发限制：resolveLimit 限制的是实际网络请求数，而不是同时处理的节点数。
  // 每个节点默认有 9 条 EDNS 线路，如果只在外层 mapLimit，单节点内部会同时发多个请求。
  const limitDoh = createLimiter(CONFIG.resolveLimit);

  // 退避等待：连续解析失败后插入一段 sleep，缓解被限速。
  // 计数**按 DoH 源**分桶：并发解析多个节点时，各源互不干扰，
  // 一个坏域名/坏源不会把其它源的成功计数清零、也不会误触退避。
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const srcState = new Map(); // url -> { failStreak, backoffRound }
  const srcOf = (url) => {
    let s = srcState.get(url);
    if (!s) { s = { failStreak: 0, backoffRound: 0 }; srcState.set(url, s); }
    return s;
  };
  const onResolveOk = (url) => {
    const s = srcOf(url);
    s.failStreak = 0;
    s.backoffRound = 0;
  };
  const onResolveFail = (url) => {
    const s = srcOf(url);
    s.failStreak += 1;
    if (!CONFIG.resolveBackoffMs || !CONFIG.resolveBackoffAfter) return 0;
    if (s.failStreak < CONFIG.resolveBackoffAfter) return 0;
    s.backoffRound += 1;
    const wait = Math.min(CONFIG.resolveBackoffMs * s.backoffRound, CONFIG.resolveBackoffMaxMs || 5000);
    log(`rate-limit backoff: sleep ${wait}ms @ ${url} (failStreak=${s.failStreak}, round=${s.backoffRound})`);
    return wait;
  };

  // 从 dohs 列表中选一个起始源，并按 rotate 顺序返回要尝试的源序列。
  // 用游标轮询，让同一次运行内的不同解析请求分散到不同源，降低单源压力。
  // 注意：游标是函数内局部变量，每次 operator 调用都从 0 开始（不跨次轮询）。
  let dohCursor = 0;
  const dohPlan = () => {
    const list = (CONFIG.dohs && CONFIG.dohs.length) ? CONFIG.dohs : ['https://doh.pub/dns-query'];
    const start = dohCursor++ % list.length;
    const tries = Math.max(1, Math.min(CONFIG.resolveRetries || 1, list.length));
    return Array.from({ length: tries }, (_, k) => list[(start + k) % list.length]);
  };

  // 单个域名解析：对某个 EDNS 线路发起 DoH，返回去重后的 IP 数组。
  // 多源轮询：一个源失败自动换下一个源重试；全失败才返回空结果（不抛错）。
  const resolve = async (domain, { name, ip }) => {
    // 缓存 key 包含当前 DoH 源集合：切换自定义解析器时必须重新查询。
    const id = `doh:v4:${domain}:${CONFIG.type}:${name}:${ip}:${dohCacheTag}`;
    const cached = cacheGet(id);
    if (cached) return cached;
    const pending = inflightDoH.get(id);
    if (pending) return await pending;

    const task = (async () => {
      const targets = dohPlan();
      let maxWait = 0;
      for (const url of targets) {
        try {
          const res = await limitDoh(() => (CONFIG.httpEcs
            ? implicitDohFetch(url, domain, CONFIG.type, ip)
            : ProxyUtils.doh({ url, domain, type: CONFIG.type, edns: ip })));
          const { answers } = res;
          if (!Array.isArray(answers) || answers.length === 0) throw new Error('No answers');
          let result = answers
            .filter((i) => i && i.type === CONFIG.type) // 只取目标记录类型（A/AAAA）
            .map((i) => i.data)
            .filter(Boolean);
          if (result.length === 0) throw new Error('No answers');
          // data 可能是字符串或数组，flat 展平后去重，再过滤非法值。
          result = [...new Set(result.flat())].filter((x) => ProxyUtils.isIP(x));
          if (result.length === 0) throw new Error('No valid IP');
          // 成功：清空该源的失败计数
          onResolveOk(url);
          const data = { ip, name, result };
          cacheSet(id, data);
          return data;
        } catch (e) {
          // 该源失败，按源累计并可能退避，再试下一个源
          log(`resolve ${domain} via ${name || '?'} @ ${url} failed: ${(e && e.message) || e}`);
          maxWait = Math.max(maxWait, onResolveFail(url));
        }
      }
      // 所有源都失败
      if (maxWait) await sleep(maxWait);
      return { ip, name, result: [] };
    })();

    inflightDoH.set(id, task);
    try {
      return await task;
    } finally {
      inflightDoH.delete(id);
    }
  };

  // 统一解析各种 Sub-Store HTTP 客户端返回结构。
  const parseHttpJson = (res) => {
    if (!res) return null;
    const value = res.body !== undefined ? res.body : res.data;
    if (typeof value === 'string') {
      try { return JSON.parse(value); } catch (e) { return null; }
    }
    return value === undefined ? null : value;
  };

  // 通用 JSON GET：兼容 $substore.http.get 与 $httpClient.get。
  const fetchJson = async (url) => {
    try {
      if (typeof $substore !== 'undefined' && $substore && $substore.http && $substore.http.get) {
        const res = await $substore.http.get({ url, timeout: 6000 });
        const data = parseHttpJson(res);
        if (data !== null) return data;
      }
    } catch (e) {}
    try {
      if (typeof $httpClient !== 'undefined' && $httpClient && $httpClient.get) {
        const res = await $httpClient.get(url, { timeout: 6000 });
        const data = parseHttpJson(res);
        if (data !== null) return data;
      }
    } catch (e) {}
    return null;
  };

  // 隐式 ECS 网关：不发送 DNS ECS，用 HTTP 客户端 IP 头和 UA 触发网关按运营商返回 A 记录。
  const implicitDohFetch = async (url, domain, type, clientIp) => {
    const query = buildDohQuery(domain, type, ProxyUtils);
    const dns = base64Url(query, ProxyUtils);
    const target = `${url}${String(url).includes('?') ? '&' : '?'}dns=${encodeURIComponent(dns)}`;
    const headers = {
      Accept: 'application/dns-message',
      'User-Agent': CONFIG.dohUserAgent,
      'CF-Connecting-IP': String(clientIp),
      'True-Client-IP': String(clientIp),
    };
    let res = null;
    try {
      if (typeof $substore !== 'undefined' && $substore && $substore.http && $substore.http.get) {
        res = await $substore.http.get({ url: target, headers, 'binary-mode': true, encoding: null, timeout: 8000 });
      }
    } catch (e) {}
    if (!res) {
      try {
        if (typeof $httpClient !== 'undefined' && $httpClient && $httpClient.get) {
          res = await $httpClient.get(target, { headers, 'binary-mode': true, encoding: null, timeout: 8000 });
        }
      } catch (e) {}
    }
    if (!res) throw new Error('implicit DoH request failed');
    const raw = res.bodyBytes !== undefined ? res.bodyBytes : (res.body !== undefined ? res.body : res.data);
    return decodeDohResponse(raw, type, ProxyUtils);
  };

  const GEO_FIELDS = 'status,message,isp,org,as,asname,country,countryCode';
  const GEO_BATCH_SIZE = 100;

  // 批量 GeoIP：Node 版每批最多 100 个 IP，避免逐项查询打满免费额度。
  const fetchGeoBatch = async (ips) => {
    const url = `http://ip-api.com/batch?lang=zh-CN&fields=${GEO_FIELDS}`;
    const body = JSON.stringify(ips.map((ip) => ({ query: ip })));
    try {
      if (typeof $substore !== 'undefined' && $substore && $substore.http && $substore.http.post) {
        const res = await $substore.http.post({
          url,
          headers: { 'Content-Type': 'application/json' },
          body,
          timeout: 10000,
        });
        const data = parseHttpJson(res);
        if (Array.isArray(data)) return data;
      }
    } catch (e) {}
    try {
      if (typeof $httpClient !== 'undefined' && $httpClient && $httpClient.post) {
        const res = await $httpClient.post(url, {
          headers: { 'Content-Type': 'application/json' },
          body,
          timeout: 10000,
        });
        const data = parseHttpJson(res);
        if (Array.isArray(data)) return data;
      }
    } catch (e) {}
    return null;
  };

  // IP 地理定位：用 ip-api.com 取运营商 + 国家（返回 { operator, country, countryCode }）。
  // 只缓存成功结果（失败不缓存，避免一次网络抖动把该 IP 永久钉死在空结果上）。
  //   operator：命中 companyMap / ispMap 的国内公司或运营商中文名（海外/未命中为空）；
  //   country/countryCode：国家中文名 + 二字母码（lang=zh-CN，如 新加坡/SG、美国/US）。
  // 缓存 key 带版本号（GEO_CACHE_VER）：旧版脚本写入的 geo 缓存（如只有 operator 字段的
  // 空壳）与新版结构不兼容，升版即可整体作废旧缓存，避免「旧坏缓存永远生效」。
  const GEO_CACHE_VER = 'geo:v3:';
  const cacheGeo = (ip, data) => {
    const key = GEO_CACHE_VER + ip;
    let operator = '';
    let country = '';
    let countryCode = '';
    let ok = false;
    if (data && data.status === 'success') {
      operator = pickGeoOperator(data);
      country = data.country || '';
      countryCode = (data.countryCode || '').toUpperCase();
      ok = true;
    }
    const geo = { operator, country, countryCode };
    log(`geoip ${ip} => operator=${operator || '?'}, country=${country || '?'}(${countryCode || '?'})`);
    if (ok && countryCode) cacheSet(key, geo);
    return geo;
  };
  const geoip = async (ip) => {
    const key = GEO_CACHE_VER + ip;
    const cached = cacheGet(key);
    // 命中且 countryCode 非空（能用于命名）才复用；否则视为无效缓存，重新查询并覆盖。
    // 注意空串 countryCode 也算无效：否则 ip-api 偶发返回 success 但国家为空时，
    // 会把空壳写进缓存并被永久命中，命名退化成线路名。
    if (cached && cached.countryCode) return cached;
    let data = null;
    try {
      data = await fetchJson(`http://ip-api.com/json/${ip}?lang=zh-CN&fields=${GEO_FIELDS}`);
    } catch (e) {}
    return cacheGeo(ip, data);
  };

  const geoipBatch = async (ips) => {
    const result = new Map();
    const missing = [];
    for (const ip of ips) {
      const cached = cacheGet(GEO_CACHE_VER + ip);
      if (cached && cached.countryCode) result.set(ip, cached);
      else missing.push(ip);
    }

    for (let start = 0; start < missing.length; start += GEO_BATCH_SIZE) {
      const chunk = missing.slice(start, start + GEO_BATCH_SIZE);
      const rows = await fetchGeoBatch(chunk);
      if (!Array.isArray(rows)) continue;
      chunk.forEach((ip, index) => {
        const geo = cacheGeo(ip, rows[index] || {});
        if (geo.countryCode) result.set(ip, geo);
      });
    }

    const unresolved = missing.filter((ip) => !result.has(ip));
    await mapLimit(unresolved, CONFIG.geoipLimit, async (ip) => {
      result.set(ip, await geoip(ip));
    });
    return result;
  };

  try {
    // 在副本上做解析和中间字段写入，避免污染调用方传入的节点对象。
    // 即使中途发生异常，也只返回清理后的副本。
    const nodes = (Array.isArray(proxies) ? proxies : []).map((p) => (
      p && typeof p === 'object' ? { ...p } : p
    ));

    log(`operator start, proxies=${(proxies || []).length}, edns lines=${CONFIG.edns.length}, dohs=${(CONFIG.dohs || []).length}, manual domains=${manualIpMap.exact.size + manualIpMap.patterns.length}, nodoh=${CONFIG.noDoh}, country=${CONFIG.countryFilter}, retries=${CONFIG.resolveRetries}`);

    // 本次运行真正解析过的节点集合：只有它们才允许走裂变分支。
    // 不能只看 p._resolved_ips 是否存在——上游脚本（或历史残留）可能把该字段
    // 留在一个 server 已是 IP 的节点上，盲信会把 IP 节点误当域名节点再裂变一次。
    const resolvedNow = new Set();

    // server 本身就是 IP 的节点：不裂变，但也要查归属后重命名（纯改名，server 不变）。
    const ipLiteralNow = new Set();

    // 1. 解析所有域名节点：外层按节点分批，内部每条 EDNS 线路也由 limitDoh 做全局请求限流。
    //    server 已是 IP 的节点跳过解析，但记下来，稍后统一查归属改名。
    await mapLimit(nodes, CONFIG.resolveLimit, async (p) => {
      if (!p || !p.server) return;
      if (ProxyUtils.isIP(p.server)) {
        ipLiteralNow.add(p);
        return;
      }
      p._domain = p.server; // 记下原始域名，供 keepOriginal 使用
      const manualIps = lookupManualIps(manualIpMap, p.server);
      if (CONFIG.noDoh) {
        if (manualIps && manualIps.length) {
          p._resolved_ips = [{ name: '手动', result: manualIps.slice() }];
          resolvedNow.add(p);
        }
        return;
      }
      p._resolved_ips = await Promise.all(
        CONFIG.edns.map(({ ip, name }) => resolve(p.server, { ip, name }))
      );
      if (manualIps && manualIps.length) {
        p._resolved_ips.push({ name: '手动', result: manualIps.slice() });
      }
      resolvedNow.add(p);
    });

    // 2. 汇总全局唯一 IP，供批量归属地查询。
    //    server 本身是 IP 的节点也把其 IP 纳入，供步骤 3 查归属。
    const allIps = new Set();
    nodes.forEach((p = {}) => {
      if (ipLiteralNow.has(p)) {
        allIps.add(String(p.server));
        return;
      }
      if (!resolvedNow.has(p)) return; // 只看本次真正解析过的节点
      const ips = p._resolved_ips;
      if (!Array.isArray(ips)) return;
      ips.forEach(({ result }) => {
        (result || []).forEach((ip) => {
          allIps.add(ip);
        });
      });
    });
    log(`resolved unique ips=${allIps.size}`);

    // 3. Node 版批量查归属地；缺项或批量不可用时按 geoipLimit 单查补齐。
    const geoMap = await geoipBatch([...allIps]);

    const countryAllowed = (geo) => {
      if (CONFIG.countryFilter === 'all') return true;
      const code = String(geo && geo.countryCode || '').toUpperCase();
      if (CONFIG.countryFilter === 'cn') return code === 'CN';
      return !!code && code !== 'CN';
    };

    // 4. 裂变命名：每个节点的每个唯一 IP 生成一条新节点。
    const list = [];
    const base = cleanNode; // 复制节点时先剥掉内部字段
    let droppedByCountry = 0;
    nodes.forEach((p = {}) => {
      const ips = p._resolved_ips;
      // 只有本次真正解析过的节点才裂变；其余（含 server 已是 IP 的）原样保留
      if (resolvedNow.has(p) && Array.isArray(ips) && ips.length > 0) {
        // 收集本节点的唯一 IP（保持首次出现顺序）
        const seen = new Set();
        const nodeIps = [];
        const nodeLines = new Map();
        ips.forEach(({ name, result }) => {
          (result || []).forEach((ip) => {
            if (!seen.has(ip)) { seen.add(ip); nodeIps.push(ip); }
            if (!nodeLines.has(ip)) nodeLines.set(ip, []);
            const lines = nodeLines.get(ip);
            if (!lines.includes(name)) lines.push(name);
          });
        });
        // 没有任何有效 IP：原样保留（剥内部字段）
        if (nodeIps.length === 0) {
          if (CONFIG.countryFilter === 'all') list.push(base(p));
          else droppedByCountry += 1;
          return;
        }
        const allowedIps = nodeIps.filter((ip) => countryAllowed(geoMap.get(ip) || {}));
        if (allowedIps.length === 0) { droppedByCountry += 1; return; }
        allowedIps.forEach((ip, i) => {
          const geo = geoMap.get(ip) || {};
          const prefix = buildPrefix(ip, geo, nodeLines.get(ip));
          // 复制原节点，仅替换 server 与 name，其余字段（端口/uuid/协议等）保持不变。
          const newName = CONFIG.seq ? `${prefix} ${i + 1} - ${p.name}` : `${prefix} - ${p.name}`;
          list.push({ ...base(p), name: newName, server: ip });
        });
        // 可选：额外保留一条原始域名节点（_domain 一定存在，这里再兜一层）
        if (CONFIG.keepOriginal && p._domain && CONFIG.countryFilter === 'all') list.push({ ...base(p), name: `原始 - ${p.name}`, server: p._domain });
      } else if (ipLiteralNow.has(p)) {
        // server 本身就是 IP：不裂变，但按归属改名（server 保持不变）。
        // 查不到国家/运营商时保留原名不动，避免输出无意义名字。
        const ip = String(p.server);
        const geo = geoMap.get(ip) || {};
        if (!countryAllowed(geo)) { droppedByCountry += 1; return; }
        const cn = countryCN(geo.country, geo.countryCode);
        const hasGeo = (geo.operator && geo.countryCode === 'CN') || cn;
        if (hasGeo) {
          const prefix = buildPrefix(ip, geo, undefined);
          list.push({ ...base(p), name: `${prefix} - ${p.name}` });
        } else {
          list.push(base(p));
        }
      } else {
        // 无解析结果 → 原样保留
        if (CONFIG.countryFilter === 'all') list.push(base(p));
        else droppedByCountry += 1;
      }
    });

    if (CONFIG.countryFilter !== 'all') log(`country filter=${CONFIG.countryFilter}, dropped nodes=${droppedByCountry}`);

    log(`operator done, output=${list.length}`);
    return list;
  } catch (e) {
    // 兜底：任何意外错误都不让订阅失败，记录日志并返回原始节点。
    log(`operator ERROR: ${(e && e.stack) || e}`);
    return (Array.isArray(proxies) ? proxies : []).map(cleanNode);
  }
}

// 正整数参数归一化：非法值保留默认值，并限制上限，避免过大的并发或缓存时间。
function toPositiveInt(value, fallback, max) {
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

// 非负整数参数：用于允许 0 关闭退避的场景。
function toNonNegativeInt(value, fallback, max) {
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, max);
}

// 校验 EDNS 线路数组。单个坏项只跳过，不让整个脚本进入异常回退路径。
function normalizeEdns(value, ProxyUtils) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name == null ? '' : item.name).trim();
    const ip = String(item.ip == null ? '' : item.ip).trim();
    if (!name || !ip) continue;
    let valid = false;
    try { valid = typeof ProxyUtils.isIP === 'function' && ProxyUtils.isIP(ip); } catch (e) {}
    if (!valid) continue;
    const key = `${name}\u0000${ip}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, ip });
  }
  return out;
}

// 统一域名匹配格式：去空白、去尾点、转小写。
function normalizeDomain(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/\.$/, '');
}

// 解析手动补充 IP。支持文本：
//   google.com:1.1.1.1;2.2.2.2
//   *.google.com:3.3.3.3
// 也兼容 JSON 对象和对象形式的 $arguments.ip。
function parseManualIpMap(value, ProxyUtils) {
  const result = { exact: new Map(), patterns: [] };
  const patternMap = new Map();
  const add = (domain, rawIps) => {
    const key = normalizeDomain(domain);
    if (!key) return;
    let list;
    if (key.includes('*')) {
      let pattern = patternMap.get(key);
      if (!pattern) {
        const regex = new RegExp('^' + key.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
        pattern = { domain: key, regex, score: key.replace(/\*/g, '').length, ips: [] };
        patternMap.set(key, pattern);
        result.patterns.push(pattern);
      }
      list = pattern.ips;
    } else {
      if (!result.exact.has(key)) result.exact.set(key, []);
      list = result.exact.get(key);
    }
    const values = Array.isArray(rawIps) ? rawIps : String(rawIps == null ? '' : rawIps).split(/[;,\s]+/);
    for (const raw of values) {
      const ip = String(raw == null ? '' : raw).trim().replace(/^["']|["']$/g, '');
      if (!ip) continue;
      let valid = false;
      try { valid = typeof ProxyUtils.isIP === 'function' && ProxyUtils.isIP(ip); } catch (e) {}
      if (!valid) continue;
      if (!list.includes(ip)) list.push(ip);
    }
  };

  let input = value;
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) return result;
    if (text.startsWith('{')) {
      try { input = JSON.parse(text); } catch (e) {}
    }
  }

  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const source = input.hosts && typeof input.hosts === 'object' ? input.hosts : input;
    for (const [domain, ips] of Object.entries(source)) add(domain, ips);
    return result;
  }

  const lines = Array.isArray(input) ? input : String(input == null ? '' : input).split(/\r?\n/);
  for (const originalLine of lines) {
    const line = String(originalLine == null ? '' : originalLine).trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const match = line.match(/^(?:[-*]\s+)?["']?([^"':]+?)["']?\s*:\s*(.+)$/);
    if (!match) continue;
    add(match[1], match[2]);
  }
  return result;
}

// 精确域名优先；否则选择最具体的通配规则，同精度规则合并。
function lookupManualIps(index, domain) {
  const key = normalizeDomain(domain);
  if (!key) return [];
  const exact = index.exact.get(key);
  if (exact && exact.length) return exact;

  let bestScore = -1;
  const best = [];
  for (const pattern of index.patterns) {
    if (!pattern.regex.test(key)) continue;
    if (pattern.score > bestScore) {
      bestScore = pattern.score;
      best.length = 0;
    }
    if (pattern.score === bestScore) {
      for (const ip of pattern.ips) if (!best.includes(ip)) best.push(ip);
    }
  }
  return best;
}

// 从字符串、JSON 字符串或对象中取出 hosts 文本。
function extractHostsText(arg) {
  if (Array.isArray(arg)) {
    return arg.map((item) => extractHostsText(item)).filter(Boolean).join('\n');
  }
  if (arg && typeof arg === 'object') {
    if (typeof arg.hosts === 'string') return arg.hosts;
    const source = arg.hosts && typeof arg.hosts === 'object' ? arg.hosts : arg;
    return Object.entries(source)
      .filter(([key, value]) => key !== 'hosts' && value != null && typeof value !== 'object')
      .map(([key, value]) => `${key}: ${String(value)}`)
      .join('\n');
  }
  let s = String(arg || '').trim();
  if (s.startsWith('{') || s.startsWith('[') || s.startsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object') return extractHostsText(parsed);
      return String(parsed == null ? '' : parsed);
    } catch (e) {}
  }
  return s;
}

// 解析 hosts 文本；使用无原型对象避免原型键误匹配。
function parseHosts(text) {
  const hosts = Object.create(null);
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const m = t.match(/^["']?([^"':]+?)["']?\s*:\s*(.+)$/);
    if (!m) continue;
    const key = m[1].trim();
    const val = m[2].trim().replace(/^["']|["']$/g, '');
    if (key && key !== 'hosts' && val) hosts[key] = val;
  }
  return hosts;
}

// 在保持节点其他字段不变的前提下，按 hosts 映射替换 server。
function applyHosts(proxies, value) {
  const map = parseHosts(extractHostsText(value));
  const count = Object.keys(map).length;
  const list = Array.isArray(proxies) ? proxies : [];
  if (!count) return { proxies: list, count: 0 };
  return {
    count,
    proxies: list.map((proxy) => {
      if (proxy && proxy.server && Object.prototype.hasOwnProperty.call(map, proxy.server)) {
        return { ...proxy, server: map[proxy.server] };
      }
      return proxy;
    }),
  };
}

function hashString(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const input = String(text || '');
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function getBufferImpl(ProxyUtils) {
  try {
    if (ProxyUtils && ProxyUtils.Buffer && typeof ProxyUtils.Buffer.from === 'function') return ProxyUtils.Buffer;
  } catch (e) {}
  try {
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') return Buffer;
  } catch (e) {}
  return null;
}

// 构造最小 RFC 8484 DNS 查询报文：不附加 OPT/ECS。
function buildDohQuery(domain, type, ProxyUtils) {
  const B = getBufferImpl(ProxyUtils);
  if (!B) throw new Error('Buffer unavailable');
  const labels = String(domain || '').replace(/\.$/, '').split('.').filter(Boolean);
  if (!labels.length) throw new Error('Empty DoH domain');
  const header = B.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const chunks = [header];
  for (const label of labels) {
    const bytes = B.from(label, 'ascii');
    if (!bytes.length || bytes.length > 63) throw new Error('Invalid DNS label');
    chunks.push(B.from([bytes.length]), bytes);
  }
  chunks.push(B.from([0]));
  const tail = B.alloc(4);
  tail.writeUInt16BE(type === 'AAAA' ? 28 : 1, 0);
  tail.writeUInt16BE(1, 2);
  chunks.push(tail);
  return B.concat(chunks);
}

function base64Url(buffer, ProxyUtils) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toBuffer(value, ProxyUtils) {
  const B = getBufferImpl(ProxyUtils);
  if (!B || value == null) return null;
  try {
    if (typeof B.isBuffer === 'function' && B.isBuffer(value)) return value;
    if (typeof value === 'string') return B.from(value, 'binary');
    if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return B.from(new Uint8Array(value));
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value)) return B.from(value.buffer, value.byteOffset, value.byteLength);
    if (value.type === 'Buffer' && Array.isArray(value.data)) return B.from(value.data);
    if (Array.isArray(value)) return B.from(value);
  } catch (e) {}
  return null;
}

function skipDnsName(buffer, offset) {
  let pos = offset;
  let guard = 0;
  while (pos < buffer.length && guard++ < 128) {
    const len = buffer[pos];
    if ((len & 0xc0) === 0xc0) return pos + 2;
    if (len === 0) return pos + 1;
    if (len & 0xc0) throw new Error('Invalid DNS name');
    pos += len + 1;
  }
  throw new Error('Truncated DNS name');
}

function formatIPv6(buffer, offset) {
  const groups = [];
  for (let i = 0; i < 8; i++) groups.push(buffer.readUInt16BE(offset + i * 2).toString(16));
  let bestStart = -1;
  let bestLen = 1;
  for (let i = 0; i < groups.length;) {
    if (groups[i] !== '0') { i++; continue; }
    let j = i;
    while (j < groups.length && groups[j] === '0') j++;
    if (j - i > bestLen) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  if (bestStart === -1) return groups.join(':');
  const left = groups.slice(0, bestStart).join(':');
  const right = groups.slice(bestStart + bestLen).join(':');
  if (!left && !right) return '::';
  if (!left) return `::${right}`;
  if (!right) return `${left}::`;
  return `${left}::${right}`;
}

function decodeDohResponse(value, type, ProxyUtils) {
  const buffer = toBuffer(value, ProxyUtils);
  if (!buffer || buffer.length < 12) throw new Error('Invalid DoH response');
  const flags = buffer.readUInt16BE(2);
  if ((flags & 0x8000) === 0) throw new Error('DoH response is not a reply');
  const rcode = flags & 0x0f;
  if (rcode !== 0) throw new Error(`DoH rcode=${rcode}`);
  const qd = buffer.readUInt16BE(4);
  const an = buffer.readUInt16BE(6);
  let offset = 12;
  for (let i = 0; i < qd; i++) {
    offset = skipDnsName(buffer, offset);
    if (offset + 4 > buffer.length) throw new Error('Truncated DNS question');
    offset += 4;
  }
  const want = type === 'AAAA' ? 28 : 1;
  const answers = [];
  for (let i = 0; i < an; i++) {
    offset = skipDnsName(buffer, offset);
    if (offset + 10 > buffer.length) throw new Error('Truncated DNS answer');
    const recordType = buffer.readUInt16BE(offset);
    const rdlength = buffer.readUInt16BE(offset + 8);
    const dataOffset = offset + 10;
    if (dataOffset + rdlength > buffer.length) throw new Error('Truncated DNS rdata');
    if (recordType === want && want === 1 && rdlength === 4) {
      answers.push({ type: 'A', data: `${buffer[dataOffset]}.${buffer[dataOffset + 1]}.${buffer[dataOffset + 2]}.${buffer[dataOffset + 3]}` });
    } else if (recordType === want && want === 28 && rdlength === 16) {
      answers.push({ type: 'AAAA', data: formatIPv6(buffer, dataOffset) });
    }
    offset = dataOffset + rdlength;
  }
  return { answers };
}

// 简单并发信号量：限制真正同时在飞的异步任务数量。
function createLimiter(limit) {
  const max = toPositiveInt(limit, 1, 32);
  let active = 0;
  const queue = [];
  const drain = () => {
    while (active < max && queue.length) {
      const task = queue.shift();
      active++;
      Promise.resolve()
        .then(task.fn)
        .then(
          (value) => { active--; task.resolve(value); drain(); },
          (error) => { active--; task.reject(error); drain(); }
        );
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    drain();
  });
}
