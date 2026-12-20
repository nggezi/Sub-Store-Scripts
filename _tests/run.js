// 本地 mock 测试台：加载仓库里 3 个脚本，注入假的 Sub-Store 运行时，验证行为。
// 运行：node _tests/run.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { pass++; results.push('  OK   ' + name); }
  else { fail++; results.push('  FAIL ' + name + (extra ? '  -> ' + extra : '')); }
}

// 载入某个脚本的 operator 函数：在文件末尾追加 `this.__op = operator`，
// 不改变脚本自身的函数声明方式（改声明为表达式会破坏其返回行为）。
function loadOperator(rel) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  return src + '\n; this.__op = operator;';
}

function makeProxyUtils(over = {}) {
  const base = {
    isIP: (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(String(s || '')) || /^[0-9a-f:]+$/i.test(String(s || '')) && String(s || '').includes(':'),
    doh: async () => ({ answers: [] }),
    getFlag: (cc) => (cc ? '[flag:' + cc + ']' : ''),
    process: async (list) => list,
    MMDB: function MMDB() { return { geoip: () => ({}), ipaso: () => ({}) }; },
    Buffer,
  };
  return Object.assign(base, over);
}

function dnsWireName(name) {
  const labels = String(name).replace(/\.$/, '').split('.').filter(Boolean);
  return Buffer.concat([...labels.map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, 'ascii')])), Buffer.from([0])]);
}

function dnsAAnswer(name, ip) {
  const question = dnsWireName(name);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(1, 6);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(1, 0);
  tail.writeUInt16BE(1, 2);
  const answer = Buffer.concat([
    Buffer.from([0xc0, 0x0c]),
    Buffer.from([0, 1, 0, 1, 0, 0, 0, 60, 0, 4]),
    Buffer.from(ip.split('.').map(Number)),
  ]);
  return Buffer.concat([header, question, tail, answer]);
}

// 在沙箱里跑 operator(...)
async function runScript(rel, { proxies, args, utils, substore, cache, httpClient, options }) {
  const code = loadOperator(rel);
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    ProxyUtils: utils,
    $arguments: args,
    $substore: substore,
    $httpClient: httpClient,
    $utils: undefined,
    $options: options,
    scriptResourceCache: cache,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: rel });
  const opFn = sandbox.__op;
  return await opFn(proxies, 'ClashMeta', { source: undefined, raw: undefined });
}

(async () => {
  // ---------------- 入口版：核心 bug 场景 ----------------
  {
    // DoH 全失败（限速）时：应保留原名、且不泄漏 _domain/_resolved_ips
    const utils = makeProxyUtils({ doh: async () => { throw new Error('HTTP/2: headers timeout'); } });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: '香港 A01', type: 'vless', server: 'hk01.alilago.org', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Prime Security Corp.","country":"香港","countryCode":"HK"}' }) } },
      cache: new Map(),
    });
    const n = out[0];
    check('入口版: DoH全失败仍输出1条', out.length === 1, JSON.stringify(out));
    check('入口版: DoH全失败保留原名', n && n.name === '香港 A01', n && n.name);
    check('入口版: 不泄漏 _domain', n && !('_domain' in n), Object.keys(n || {}).join(','));
    check('入口版: 不泄漏 _resolved_ips', n && !('_resolved_ips' in n), Object.keys(n || {}).join(','));
  }

  {
    // DoH 解析出 1 个海外 IP，geoip 成功 -> 命名「香港119」之类；且字段不泄漏
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '27.44.143.211' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: '香港 A01', type: 'vless', server: 'hk01.alilago.org', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Prime Security Corp.","country":"香港","countryCode":"HK"}' }) } },
      cache: new Map(),
    });
    const n = out[0];
    check('入口版: 海外按 国家+IP首段 命名', n && /^香港27/.test(n.name), n && n.name);
    check('入口版: server 换成 IP', n && n.server === '27.44.143.211', n && n.server);
    check('入口版: 输出不泄漏内部字段', n && !('_domain' in n) && !('_resolved_ips' in n), Object.keys(n || {}).join(','));
  }

  {
    // 旧版脚本可能在缓存里写入「只有 operator 字段的空壳」geo（无 countryCode）。
    // 新版 geoip 必须识别为无效缓存并重新查询，否则命名会永远回退成线路名。
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '27.44.143.211' }] }) });
    const dirtyCache = new Map();
    dirtyCache.set('geo:27.44.143.211', { operator: '' }); // 旧格式脏缓存
    dirtyCache.set('geo:v2:27.44.143.211', { operator: '', country: '', countryCode: '' });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: '香港 A01', type: 'vless', server: 'hk01.alilago.org', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Prime Security Corp.","country":"香港","countryCode":"HK"}' }) } },
      cache: dirtyCache,
    });
    const n = out[0];
    check('入口版: 旧格式脏geo缓存不被复用(仍按真实查询命名)', n && /^香港27/.test(n.name), n && n.name);
    check('入口版: 新版geo缓存key带v3前缀', [...dirtyCache.keys()].some((k) => k === 'geo:v3:27.44.143.211'), [...dirtyCache.keys()].join(','));
  }

  {
    // 国内 IP + 命中 ispMap -> 运营商+IP首段
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '119.36.124.169' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'trojan', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"China Unicom","country":"中国","countryCode":"CN"}' }) } },
      cache: new Map(),
    });
    check('入口版: 国内命中运营商 -> 联通119', out[0] && out[0].name === '联通119 - X', out[0] && out[0].name);
  }
  {
    // BGP/云厂商 IP：org/as 比承载线路更能说明实际公司，必须优先于 isp 里的运营商名。
    const ipToDomain = {
      '116.63.90.186': 'huawei.example',
      '119.29.29.29': 'tencent.example',
      '180.184.1.1': 'volcano.example',
      '58.60.0.1': 'peng.example',
      '202.96.128.86': 'telecom.example',
    };
    const domainToIp = Object.fromEntries(Object.entries(ipToDomain).map(([ip, domain]) => [domain, ip]));
    const geoData = {
      '116.63.90.186': { isp: 'China Unicom Guangdong IP network', org: 'Huawei Cloud Service', as: 'AS136958 China Unicom Guangdong IP network', asname: 'UNICOM-GuangZhou-IDC' },
      '119.29.29.29': { isp: 'China Unicom', org: 'Shenzhen Tencent Computer Systems Company Limited', as: 'AS45090 Shenzhen Tencent Computer Systems Company Limited', asname: 'TENCENT-NET-AP' },
      '180.184.1.1': { isp: 'China Mobile', org: 'Beijing Volcano Engine Technology Co., Ltd.', as: 'AS138699 Beijing Volcano Engine Technology Co., Ltd.', asname: 'VOLCENGINE' },
      '58.60.0.1': { isp: 'China Unicom', org: 'Dr. Peng Telecom & Media Group', as: 'AS17964 Dr. Peng Telecom & Media Group', asname: 'DRPENG' },
      '202.96.128.86': { isp: 'China Telecom', org: 'CHINANET Guangdong province network', as: 'AS4134 CHINANET-BACKBONE', asname: 'CHINANET-BACKBONE' },
    };
    const utils = makeProxyUtils({ doh: async (o) => ({ answers: [{ type: 'A', data: domainToIp[o.domain] }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: Object.values(ipToDomain).map((server, index) => ({ name: 'X' + index, type: 'vless', server, port: 443 })),
      args: {},
      utils,
      substore: {
        info: () => {},
        http: {
          get: async ({ url }) => {
            const ip = String(url).split('/').pop().split('?')[0];
            return { body: JSON.stringify({ status: 'success', country: '中国', countryCode: 'CN', ...geoData[ip] }) };
          },
        },
      },
      cache: new Map(),
    });
    check('入口版: BGP 华为按公司命名', out[0] && out[0].name === '华为116 - X0', out[0] && out[0].name);
    check('入口版: BGP 腾讯按公司命名', out[1] && out[1].name === '腾讯119 - X1', out[1] && out[1].name);
    check('入口版: BGP 火山按公司命名', out[2] && out[2].name === '火山180 - X2', out[2] && out[2].name);
    check('入口版: BGP 鹏博士按公司命名', out[3] && out[3].name === '鹏博士58 - X3', out[3] && out[3].name);
    check('入口版: 单线电信仍按运营商命名', out[4] && out[4].name === '电信202 - X4', out[4] && out[4].name);
  }
  {
    // 未命中公司表时，承载网判断只使用 ISP/AS 字段；不能因 org 名称里的 Telecom 误判为电信。
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '116.242.224.7' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'Teletron', type: 'vless', server: 'teletron.example', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"CNC Group Guangdong province network","org":"Beijing Teletron Telecom Engineering Co., Ltd.","as":"AS4808 China Unicom Beijing Province Network","asname":"CHINA169-BJ","country":"中国","countryCode":"CN"}' }) } },
      cache: new Map(),
    });
    check('入口版: 未命中公司时不由 org 的 Telecom 误判电信', out[0] && out[0].name === '联通116 - Teletron', out[0] && out[0].name);
  }

  {
    // ip-api 返回 success 但 countryCode 为空 -> 不能写进 geo 缓存（否则空壳被永久命中）
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '203.0.113.9' }] }) });
    const cache = new Map();
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Unknown","country":"","countryCode":""}' }) } },
      cache,
    });
    check('入口版: 空countryCode不写geo缓存', ![...cache.keys()].some((k) => k === 'geo:v3:203.0.113.9'), [...cache.keys()].join(','));
    check('入口版: 空countryCode回退线路名命名', out[0] && /^移\/电\/联 - X/.test(out[0].name), out[0] && out[0].name);
  }

  {
    // 多线路同 IP -> 合并一条，不重复
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '1.2.3.4' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vmess', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"China Mobile","country":"中国","countryCode":"CN"}' }) } },
      cache: new Map(),
    });
    check('入口版: 三线路同IP合并为1条', out.length === 1, 'len=' + out.length);
  }

  {
    // server 已是 IP：不误裂变、server 不变；查不到归属时保留原名（此 mock 无 http.get）
    const utils = makeProxyUtils();
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'orig', type: 'ss', server: '27.44.143.211', port: 443, _domain: 'hk01.alilago.org', _resolved_ips: [{ name: '移动', result: ['9.9.9.9'] }] }],
      args: {},
      utils,
      substore: { info: () => {} },
      cache: new Map(),
    });
    const n = out[0];
    check('入口版: server已是IP不误裂变', out.length === 1 && n.server === '27.44.143.211', 'len=' + out.length + ' server=' + (n && n.server));
    check('入口版: IP节点查不到归属保留原名', out.length === 1 && n.name === 'orig', 'len=' + out.length + ' name=' + (n && n.name));
    check('入口版: IP节点剥离stale内部字段', n && !('_domain' in n) && !('_resolved_ips' in n), Object.keys(n || {}).join(','));
  }

  {
    // server 已是 IP + 查得到归属 -> 按「归属+IP首段 - 原名」改名，server 不变、不裂变
    const utils = makeProxyUtils();
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'orig', type: 'ss', server: '119.36.124.169', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"China Unicom","country":"中国","countryCode":"CN"}' }) } },
      cache: new Map(),
    });
    check('入口版: IP节点按归属改名(联通119 - orig)', out.length === 1 && out[0].name === '联通119 - orig', 'len=' + out.length + ' name=' + (out[0] && out[0].name));
    check('入口版: IP节点改名不改server', out.length === 1 && out[0].server === '119.36.124.169', out[0] && out[0].server);
  }

  {
    // 海外 IP，但 ip-api 返回英文 country（"United States"）+ countryCode US
    // -> 应用中文兜底表，命名「美国8」而不是「United States8」
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '8.8.8.8' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Google LLC","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: 英文国家名兜底成中文(美国8)', out[0] && out[0].name === '美国8 - X', out[0] && out[0].name);
  }
  {
    // 国内未命中运营商 + 有国家 -> 中国+首段（不因 operator 为空而丢国家）
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '111.13.1.1' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Some ISP","country":"中国","countryCode":"CN"}' }) } },
      cache: new Map(),
    });
    check('入口版: 国内未命中运营商 -> 中国111', out[0] && out[0].name === '中国111 - X', out[0] && out[0].name);
  }
  // ---------------- 入口版：输入不可变与参数边界 ----------------
  {
    // 成功解析后也不能把 _domain / _resolved_ips 写回调用方传入的节点。
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '27.44.143.211' }] }) });
    const input = [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }];
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: input,
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Prime Security Corp.","country":"香港","countryCode":"HK"}' }) } },
      cache: new Map(),
    });
    check('入口版: 成功解析不修改输入节点', !('_domain' in input[0]) && !('_resolved_ips' in input[0]), Object.keys(input[0]).join(','));
    check('入口版: 成功解析输出不含内部字段', out[0] && !('_domain' in out[0]) && !('_resolved_ips' in out[0]), Object.keys(out[0] || {}).join(','));
  }
  {
    // 非法 edns 不能触发外层 catch 后把已经写入节点的内部字段原样吐回去。
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '27.44.143.211' }] }) });
    let out, err = '';
    try {
      out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
        proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
        args: { edns: [null] },
        utils,
        substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Prime Security Corp.","country":"香港","countryCode":"HK"}' }) } },
        cache: new Map(),
      });
    } catch (e) { err = e && e.stack; }
    check('入口版: 非法 edns 不报错', !err, err);
    check('入口版: 非法 edns 不泄漏内部字段', Array.isArray(out) && out[0] && !('_domain' in out[0]) && !('_resolved_ips' in out[0]), err || Object.keys(out && out[0] || {}).join(','));
  }
  {
    // 缓存策略保持原版：沿用 Sub-Store 的默认 TTL。
    const writes = [];
    const cache = new Map();
    const rawSet = cache.set.bind(cache);
    cache.set = (key, value, ttl) => {
      writes.push({ key, ttl });
      return rawSet(key, value, ttl);
    };
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '27.44.143.211' }] }) });
    await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Prime Security Corp.","country":"香港","countryCode":"HK"}' }) } },
      cache,
    });
    const dohTtl = writes.find((w) => w.key.startsWith('doh:v4:'));
    const geoTtl = writes.find((w) => w.key.startsWith('geo:v3:'));
    check('入口版: DNS 缓存沿用默认 TTL', !!dohTtl && dohTtl.ttl === undefined, JSON.stringify(dohTtl));
    check('入口版: GeoIP 缓存沿用默认 TTL', !!geoTtl && geoTtl.ttl === undefined, JSON.stringify(geoTtl));
  }
  {
    // 默认使用三路 DoH 并发，避免冷缓存下全部串行过慢。
    let active = 0, maxActive = 0;
    const utils = makeProxyUtils({
      doh: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return { answers: [{ type: 'A', data: '1.1.1.1' }] };
      },
    });
    await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Google LLC","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: 默认 DoH 并发为 3', maxActive === 3, 'maxActive=' + maxActive);
  }
  {
    // 默认每运营商只使用一个入口网段。
    const seen = new Set();
    const utils = makeProxyUtils({
      doh: async (o) => { seen.add(o.edns); return { answers: [] }; },
    });
    await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {} },
      cache: new Map(),
    });
    const expected = [
      '111.47.229.151', '116.207.181.162', '119.36.124.169',
    ];
    check('入口版: 默认 EDNS 为三网各一个', seen.size === 3 && expected.every((ip) => seen.has(ip)), [...seen].join(','));
  }
  {
    // wideedns=true 才启用每运营商三个区域的 9 条线路。
    const seen = new Set();
    const utils = makeProxyUtils({
      doh: async (o) => { seen.add(o.edns); return { answers: [] }; },
    });
    await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: { wideedns: true },
      utils,
      substore: { info: () => {} },
      cache: new Map(),
    });
    check('入口版: wideedns=true 使用 9 条 EDNS', seen.size === 9, [...seen].join(','));
  }
  {
    // 自定义 edns 数组优先于 wideedns 预设。
    const seen = new Set();
    const utils = makeProxyUtils({ doh: async (o) => { seen.add(o.edns); return { answers: [] }; } });
    await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: { wideedns: true, edns: [{ name: '自定义', ip: '8.8.4.4' }] },
      utils,
      substore: { info: () => {} },
      cache: new Map(),
    });
    check('入口版: 自定义 edns 优先于 wideedns', seen.size === 1 && seen.has('8.8.4.4'), [...seen].join(','));
  }
  {
    // resolveLimit 必须限制实际 DoH 请求总数，而不是只限制同时处理的节点数。
    let active = 0, maxActive = 0;
    const utils = makeProxyUtils({
      doh: async (o) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return { answers: [{ type: 'A', data: o.edns === '111.47.229.151' ? '1.1.1.1' : '2.2.2.2' }] };
      },
    });
    await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [
        { name: 'A', type: 'vless', server: 'a.example.com', port: 443 },
        { name: 'B', type: 'vless', server: 'b.example.com', port: 443 },
      ],
      args: { resolveLimit: 2 },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Google LLC","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: resolveLimit 限制实际 DoH 总并发', maxActive === 2, 'maxActive=' + maxActive);
  }
  {
    // 从基础版迁移的核心正向覆盖：不同 IP 必须分别输出。
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: o.edns === '111.47.229.151' ? '1.1.1.1' : '2.2.2.2' }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example.com', port: 443 }],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Google LLC","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: 两个不同 IP 裂变为两条', out.length === 2, 'len=' + out.length);
  }
  {
    // nodoh=true：完全跳过 DoH，只使用 ip 参数提供的手动 IP。
    let dohCalls = 0;
    const utils = makeProxyUtils({
      doh: async () => {
        dohCalls++;
        return { answers: [{ type: 'A', data: '8.8.8.8' }, { type: 'A', data: '8.8.4.4' }] };
      },
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'Google', type: 'vless', server: 'google.com', port: 443 }],
      args: { ip: 'google.com:1.1.1.1', nodoh: true },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Example","country":"美国","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: nodoh=true 不调用 DoH', dohCalls === 0, 'dohCalls=' + dohCalls);
    check('入口版: nodoh=true 只输出手动 IP', out.length === 1 && out[0].server === '1.1.1.1', JSON.stringify(out.map((node) => node.server)));
  }
  {
    // nodoh=true 且没有手动映射时保留原域名节点，不降级去查 DoH。
    let dohCalls = 0;
    const utils = makeProxyUtils({ doh: async () => { dohCalls++; throw new Error('should not call DoH'); } });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'NoManual', type: 'vless', server: 'no-map.example', port: 443 }],
      args: { nodoh: true },
      utils,
      substore: { info: () => {} },
      cache: new Map(),
    });
    check('入口版: nodoh=true 无手动映射保留原名', dohCalls === 0 && out.length === 1 && out[0].server === 'no-map.example' && out[0].name === 'NoManual', JSON.stringify(out));
  }
  {
    // nodoh=false 或未设置时保持公开 DoH 与手动 IP 合并。
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '8.8.8.8' }, { type: 'A', data: '8.8.4.4' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'Google', type: 'vless', server: 'google.com', port: 443 }],
      args: { ip: 'google.com:1.1.1.1', nodoh: false },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Example","country":"美国","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: nodoh=false 保持公开和手动合并', out.length === 3 && out.some((node) => node.server === '1.1.1.1'), JSON.stringify(out.map((node) => node.server)));
  }
  {
    // hosts 替换必须在 DoH 解析前执行。
    const seenDomains = [];
    const utils = makeProxyUtils({
      doh: async (o) => {
        seenDomains.push(o.domain);
        return { answers: [{ type: 'A', data: '8.8.8.8' }] };
      },
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'Old', type: 'vless', server: 'old.example', port: 443 }],
      args: { hosts: 'old.example: new.example' },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: hosts 替换在 DoH 前执行', seenDomains.length === 3 && seenDomains.every((domain) => domain === 'new.example'), seenDomains.join(','));
    check('入口版: hosts 替换保留原节点名', out[0] && out[0].name === '美国8 - Old', out[0] && out[0].name);
  }
  {
    // hosts 替换后，ip 参数按替换后的域名匹配；JSON 多键同样生效。
    const utils = makeProxyUtils();
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'Old', type: 'vless', server: 'old.example', port: 443 }],
      args: { hosts: { 'old.example': 'new.example' }, ip: 'new.example:1.1.1.1', nodoh: true },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: hosts 替换后手动 IP 按新域名匹配', out.length === 1 && out[0].server === '1.1.1.1', JSON.stringify(out.map((node) => node.server)));
  }
  {
    // httpecs=true：不调用 ProxyUtils.doh，改用无 ECS 的 DoH HTTP GET + 客户端 IP 头。
    const requests = [];
    const cache = new Map();
    const token = 'gateway-secret-token';
    let builtinDohCalls = 0;
    const utils = makeProxyUtils({
      doh: async () => { builtinDohCalls++; throw new Error('builtin doh should not run'); },
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'httpecs.example', port: 443 }],
      args: {
        dohs: [`https://gateway.example/api-query/${token}`],
        httpecs: true,
        dohua: 'mihomo/1.19.0',
        edns: [{ name: '移动-广州', ip: '117.136.0.1' }],
      },
      utils,
      substore: {
        info: () => {},
        http: {
          get: async (opts) => {
            const url = typeof opts === 'string' ? opts : opts.url;
            if (String(url).includes('gateway.example')) {
              requests.push(opts);
              return { body: dnsAAnswer('httpecs.example', '9.9.9.9') };
            }
            return { body: '{"status":"success","isp":"Example","country":"美国","countryCode":"US"}' };
          },
        },
      },
      cache,
    });
    const req = requests[0] || {};
    const reqUrl = new URL(req.url || 'https://invalid/');
    const b64 = reqUrl.searchParams.get('dns') || '';
    const wire = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const noOptLength = 12 + dnsWireName('httpecs.example').length + 4;
    check('入口版: httpecs 使用自定义 HTTP DoH 路径', builtinDohCalls === 0 && requests.length === 1, 'builtin=' + builtinDohCalls + ' custom=' + requests.length);
    check(
      '入口版: httpecs 发送客户端 IP 与 UA 请求头',
      req.headers && req.headers['CF-Connecting-IP'] === '117.136.0.1' && req.headers['True-Client-IP'] === '117.136.0.1' && req.headers['User-Agent'] === 'mihomo/1.19.0',
      JSON.stringify(req.headers)
    );
    check('入口版: httpecs 的 DNS 报文不含 ECS/OPT', wire.length === noOptLength, 'len=' + wire.length + ' expected=' + noOptLength);
    check('入口版: httpecs DoH 响应可解析', out.length === 1 && out[0].server === '9.9.9.9', JSON.stringify(out));
    check('入口版: DoH 缓存键不泄漏网关 token', ![...cache.keys()].some((key) => String(key).includes(token)), [...cache.keys()].join(','));
  }
  {
    // httpecs=true 且未显式传 edns 时，使用三网各两个（南部 + 东部）的 6 条默认头。
    const pairs = [];
    const utils = makeProxyUtils({
      doh: async () => { throw new Error('httpecs preset should not call ProxyUtils.doh'); },
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'preset.example', port: 443 }],
      args: { dohs: ['https://gateway.example/api-query/token'], httpecs: true },
      utils,
      substore: {
        info: () => {},
        http: {
          get: async (opts) => {
            const url = typeof opts === 'string' ? opts : opts.url;
            if (String(url).includes('gateway.example')) {
              pairs.push([opts.headers['CF-Connecting-IP'], opts.headers['True-Client-IP']]);
              return { body: dnsAAnswer('preset.example', '9.9.9.9') };
            }
            return { body: '{"status":"success","isp":"Example","country":"中国","countryCode":"CN"}' };
          },
        },
      },
      cache: new Map(),
    });
    const expected = [
      ['111.47.229.151', '111.47.229.151'],
      ['112.17.0.1', '112.17.0.1'],
      ['113.108.0.1', '113.108.0.1'],
      ['116.228.0.1', '116.228.0.1'],
      ['221.4.0.1', '221.4.0.1'],
      ['58.247.0.1', '58.247.0.1'],
    ];
    check('入口版: httpecs 默认使用三网各两个地址', pairs.length === 6 && expected.every((pair) => pairs.some((item) => item[0] === pair[0] && item[1] === pair[1])), JSON.stringify(pairs));
    check('入口版: httpecs 默认 6 条地址可解析', out.length === 1 && out[0].server === '9.9.9.9', JSON.stringify(out));
  }
  {
    // country=cn：同一节点只保留 countryCode=CN 的入口 IP。
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: o.edns === '111.47.229.151' ? '1.1.1.1' : '2.2.2.2' }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
      args: { country: 'cn' },
      utils,
      substore: {
        info: () => {},
        http: {
          get: async ({ url }) => {
            const ip = String(url).split('/').pop().split('?')[0];
            return { body: JSON.stringify({ status: 'success', isp: 'Example', country: ip === '1.1.1.1' ? '中国' : '美国', countryCode: ip === '1.1.1.1' ? 'CN' : 'US' }) };
          },
        },
      },
      cache: new Map(),
    });
    check('入口版: country=cn 只保留国内入口', out.length === 1 && out[0].server === '1.1.1.1', JSON.stringify(out.map((node) => node.server)));
  }
  {
    // country=nocn：只保留已知非 CN 的入口 IP。
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: o.edns === '111.47.229.151' ? '1.1.1.1' : '2.2.2.2' }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
      args: { country: 'nocn' },
      utils,
      substore: {
        info: () => {},
        http: {
          get: async ({ url }) => {
            const ip = String(url).split('/').pop().split('?')[0];
            return { body: JSON.stringify({ status: 'success', isp: 'Example', country: ip === '1.1.1.1' ? '中国' : '美国', countryCode: ip === '1.1.1.1' ? 'CN' : 'US' }) };
          },
        },
      },
      cache: new Map(),
    });
    check('入口版: country=nocn 只保留海外入口', out.length === 1 && out[0].server === '2.2.2.2', JSON.stringify(out.map((node) => node.server)));
  }
  {
    // country=cn 时，全部为海外入口的域名节点不输出。
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '2.2.2.2' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'Oversea', type: 'vless', server: 'us.example', port: 443 }],
      args: { country: 'cn' },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Example","country":"美国","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: country=cn 丢弃全海外节点', out.length === 0, 'len=' + out.length);
  }
  {
    // country=all 或未设置时国内和海外入口都保留。
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: o.edns === '111.47.229.151' ? '1.1.1.1' : '2.2.2.2' }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
      args: { country: 'all' },
      utils,
      substore: {
        info: () => {},
        http: {
          get: async ({ url }) => {
            const ip = String(url).split('/').pop().split('?')[0];
            return { body: JSON.stringify({ status: 'success', isp: 'Example', country: ip === '1.1.1.1' ? '中国' : '美国', countryCode: ip === '1.1.1.1' ? 'CN' : 'US' }) };
          },
        },
      },
      cache: new Map(),
    });
    check('入口版: country=all 保留国内和海外', out.length === 2, JSON.stringify(out.map((node) => node.server)));
  }
  {
    // country 过滤对已经是 IP 的节点同样生效。
    const utils = makeProxyUtils();
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [
        { name: 'CN', type: 'ss', server: '119.36.124.169', port: 443 },
        { name: 'US', type: 'ss', server: '8.8.8.8', port: 443 },
      ],
      args: { country: 'cn' },
      utils,
      substore: {
        info: () => {},
        http: {
          get: async ({ url }) => {
            const ip = String(url).split('/').pop().split('?')[0];
            return { body: JSON.stringify({ status: 'success', isp: 'Example', country: ip === '119.36.124.169' ? '中国' : '美国', countryCode: ip === '119.36.124.169' ? 'CN' : 'US' }) };
          },
        },
      },
      cache: new Map(),
    });
    check('入口版: country=cn 过滤海外 IP 节点', out.length === 1 && out[0].server === '119.36.124.169', JSON.stringify(out.map((node) => node.server)));
  }
  {
    // ip 参数命中域名时，手动确认的 IP 与公开解析结果合并成节点。
    const utils = makeProxyUtils({
      doh: async () => ({ answers: [
        { type: 'A', data: '8.8.8.8' },
        { type: 'A', data: '8.8.4.4' },
      ] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'Google', type: 'vless', server: 'google.com', port: 443 }],
      args: { ip: 'google.com:1.1.1.1;2.2.2.2' },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Google LLC","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: ip 参数合并公开结果与手动 IP', out.length === 4, 'len=' + out.length);
    check(
      '入口版: ip 参数输出四个指定 IP',
      JSON.stringify(out.map((node) => node.server)) === JSON.stringify(['8.8.8.8', '8.8.4.4', '1.1.1.1', '2.2.2.2']),
      JSON.stringify(out.map((node) => node.server))
    );
  }
  {
    // 手动 IP 与公开结果重复时只保留一个；支持多个域名映射和非法 IP 过滤。
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: o.domain === 'google.com' ? '8.8.8.8' : '9.9.9.9' }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [
        { name: 'Google', type: 'vless', server: 'google.com', port: 443 },
        { name: 'Other', type: 'vless', server: 'other.example', port: 443 },
      ],
      args: { ip: 'google.com:8.8.8.8;1.1.1.1\nother.example:3.3.3.3;bad-ip' },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Example","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check(
      '入口版: ip 参数去重并支持多域名',
      JSON.stringify(out.map((node) => node.server)) === JSON.stringify(['8.8.8.8', '1.1.1.1', '9.9.9.9', '3.3.3.3']),
      JSON.stringify(out.map((node) => node.server))
    );
    check('入口版: ip 参数过滤非法地址', out.length === 4, 'len=' + out.length);
  }
  {
    // 通配符匹配该域下的多级子域，不误伤同后缀但不是子域的域名。
    const domains = ['a.google.com', 'b.google.com', 'a.b.google.com', 'google.com', 'notgoogle.com'];
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: '9.9.9.' + (domains.indexOf(o.domain) + 1) }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: domains.map((server, index) => ({ name: 'X' + index, type: 'vless', server, port: 443 })),
      args: { ip: '*.google.com:1.1.1.1' },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Example","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    const manual = out.filter((node) => node.server === '1.1.1.1');
    check('入口版: ip 通配符匹配三级子域', manual.length === 3, 'manual=' + manual.length);
    check(
      '入口版: ip 通配符只匹配子域',
      !manual.some((node) => / - X3$/.test(node.name) || / - X4$/.test(node.name)),
      JSON.stringify(manual.map((node) => node.name))
    );
  }
  {
    // 精确域名优先于通配符，重叠时只使用精确项。
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '9.9.9.9' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'API', type: 'vless', server: 'api.google.com', port: 443 }],
      args: { ip: '*.google.com:1.1.1.1\napi.google.com:2.2.2.2' },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Example","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check(
      '入口版: ip 精确域名优先于通配符',
      JSON.stringify(out.map((node) => node.server)) === JSON.stringify(['9.9.9.9', '2.2.2.2']),
      JSON.stringify(out.map((node) => node.server))
    );
  }
  {
    // 多个通配符重叠时，使用后缀更具体的那一条。
    const utils = makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '9.9.9.9' }] }) });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'API', type: 'vless', server: 'x.apis.google.com', port: 443 }],
      args: { ip: '*.google.com:1.1.1.1\n*.apis.google.com:2.2.2.2' },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Example","country":"United States","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check(
      '入口版: ip 通配符使用最具体匹配',
      JSON.stringify(out.map((node) => node.server)) === JSON.stringify(['9.9.9.9', '2.2.2.2']),
      JSON.stringify(out.map((node) => node.server))
    );
  }
  {
    // 同运营商、同 IP 首段的不同地址会产生相同前缀，最终节点名必须自动唯一。
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: o.domain === 'a.example' ? '116.207.1.1' : '116.228.2.2' }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [
        { name: 'X', type: 'vless', server: 'a.example', port: 443 },
        { name: 'X', type: 'vless', server: 'b.example', port: 443 },
      ],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"China Telecom","country":"中国","countryCode":"CN"}' }) } },
      cache: new Map(),
    });
    check('入口版: 同前缀不同 IP 保留原名', out.length === 2 && out.every((node) => node.name === '电信116 - X'), JSON.stringify(out.map((node) => node.name)));
  }
  {
    // 同一份缓存下切换 DoH 源时必须重新解析。
    const cache = new Map();
    const first = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
      args: { dohs: ['https://one.example/dns-query'], resolveLimit: 9 },
      utils: makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '1.1.1.1' }] }) }),
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
      cache,
    });
    const second = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
      args: { dohs: ['https://two.example/dns-query'], resolveLimit: 9 },
      utils: makeProxyUtils({ doh: async () => ({ answers: [{ type: 'A', data: '2.2.2.2' }] }) }),
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
      cache,
    });
    check('入口版: 切换 DoH 源不复用旧缓存', first[0].server === '1.1.1.1' && second[0].server === '2.2.2.2', first[0].server + ' -> ' + second[0].server);
  }
  {
    // 两个节点共享同一域名时，相同的 DoH 请求应合并。
    let calls = 0;
    const utils = makeProxyUtils({
      doh: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 5));
        return { answers: [{ type: 'A', data: '3.3.3.3' }] };
      },
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [
        { name: 'A', type: 'vless', server: 'same.example', port: 443 },
        { name: 'B', type: 'vless', server: 'same.example', port: 443 },
      ],
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: 相同域名并发解析只发一轮 DoH', calls === 3 && out.length === 2, 'calls=' + calls + ' out=' + out.length);
  }
  {
    // 失败源触发退避时，不能先等待再尝试下一个健康源。
    const started = Date.now();
    const utils = makeProxyUtils({
      doh: async ({ url }) => {
        if (url.includes('bad')) throw new Error('timeout');
        return { answers: [{ type: 'A', data: '4.4.4.4' }] };
      },
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [
        { name: 'A', type: 'vless', server: 'a.example', port: 443 },
        { name: 'B', type: 'vless', server: 'b.example', port: 443 },
        { name: 'C', type: 'vless', server: 'c.example', port: 443 },
      ],
      args: {
        dohs: ['https://bad.example/dns-query', 'https://good.example/dns-query'],
        edns: [{ name: '移动', ip: '111.47.229.151' }],
      },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: 失败源不阻塞健康源回退', Date.now() - started < 700 && out.length === 3 && out.every((node) => node.server === '4.4.4.4'), 'elapsed=' + (Date.now() - started));
  }
  {
    // 全失败后的退避必须受上限约束，且运行时参数可覆盖。
    const started = Date.now();
    const utils = makeProxyUtils({ doh: async () => { throw new Error('timeout'); } });
    await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
      args: {
        dohs: ['https://bad.example/dns-query'],
        edns: [{ name: '移动', ip: '111.47.229.151' }],
        resolveRetries: 1,
        resolveBackoffAfter: 1,
        resolveBackoffMs: 1000,
        resolveBackoffMaxMs: 100,
      },
      utils,
      substore: { info: () => {} },
      cache: new Map(),
    });
    check('入口版: 全失败退避受上限约束', Date.now() - started < 500, 'elapsed=' + (Date.now() - started));
  }
  {
    // 同一 IP 从不同节点的不同线路出现时，GeoIP 失败后的兜底线路不能串到别的节点。
    const utils = makeProxyUtils({
      doh: async (o) => ({
        answers: (o.domain === 'a.example' && o.edns === '111.47.229.151') || (o.domain === 'b.example' && o.edns === '119.36.124.169')
          ? [{ type: 'A', data: '5.5.5.5' }] : [],
      }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [
        { name: 'A', type: 'vless', server: 'a.example', port: 443 },
        { name: 'B', type: 'vless', server: 'b.example', port: 443 },
      ],
      args: { edns: [
        { name: '移动', ip: '111.47.229.151' },
        { name: '联通', ip: '119.36.124.169' },
      ] },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"fail"}' }) } },
      cache: new Map(),
    });
    check('入口版: 不同节点的线路兜底互不污染', out[0].name === '移动 - A' && out[1].name === '联通 - B', JSON.stringify(out.map((node) => node.name)));
  }
  {
    // Node 环境优先批量查询 GeoIP，减少免费接口的请求次数。
    let batchCalls = 0;
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: o.domain === 'a.example' ? '8.8.8.8' : '9.9.9.9' }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [
        { name: 'A', type: 'vless', server: 'a.example', port: 443 },
        { name: 'B', type: 'vless', server: 'b.example', port: 443 },
      ],
      args: {},
      utils,
      substore: {
        info: () => {},
        http: {
          get: async () => { throw new Error('should use batch'); },
          post: async ({ body }) => {
            batchCalls++;
            const queries = JSON.parse(body).map((item) => item.query);
            return {
              body: JSON.stringify(queries.map((ip) => ({
                query: ip,
                status: 'success',
                isp: 'Example',
                country: '美国',
                countryCode: 'US',
              }))),
            };
          },
        },
      },
      cache: new Map(),
    });
    check('入口版: GeoIP 使用批量接口', batchCalls === 1 && out.length === 2, 'batchCalls=' + batchCalls + ' out=' + out.length);
  }

  // ---------------- mihomo 域名替换 ----------------
  {
    const utils = makeProxyUtils();
    const txt = '# comment\nexample.com: node1.example.net\nfoo.bar :   baz.qux\nhosts:\n\n"quoted.com": "q.net"\n';
    const out = await runScript('scripts/mihomo节点域名替换/script.js', {
      proxies: [
        { name: 'a', server: 'example.com', port: 1 },
        { name: 'b', server: 'foo.bar', port: 2 },
        { name: 'c', server: 'quoted.com', port: 3 },
        { name: 'd', server: 'untouched.com', port: 4 },
      ],
      args: txt,
      utils,
      substore: {},
      cache: new Map(),
    });
    check('mihomo: 命中替换', Array.isArray(out) && out[0] && out[0].server === 'node1.example.net' && out[1].server === 'baz.qux', JSON.stringify(out));
    check('mihomo: 引号键替换', Array.isArray(out) && out[2] && out[2].server === 'q.net', JSON.stringify(out));
    check('mihomo: 未命中原样', Array.isArray(out) && out[3] && out[3].server === 'untouched.com', JSON.stringify(out));
  }
  {
    const utils = makeProxyUtils();
    let out, err = '';
    try {
      out = await runScript('scripts/mihomo节点域名替换/script.js', {
        proxies: [{ name: 'a', server: 'example.com', port: 1 }],
        args: '',
        utils,
        substore: {},
        cache: new Map(),
      });
    } catch (e) { err = e && e.stack; }
    check('mihomo: 空参数原样返回', Array.isArray(out) && out[0] && out[0].server === 'example.com', err || JSON.stringify(out));
  }
  {
    // 原型污染防护：server 恰为 __proto__ / constructor 时不应被原型链命中
    const utils = makeProxyUtils();
    const out = await runScript('scripts/mihomo节点域名替换/script.js', {
      proxies: [
        { name: 'a', server: '__proto__', port: 1 },
        { name: 'b', server: 'constructor', port: 2 },
        { name: 'c', server: 'toString', port: 3 },
      ],
      args: 'normal.com: node1.net',
      utils,
      substore: {},
      cache: new Map(),
    });
    check('mihomo: 原型键不被误改', Array.isArray(out) && out[0].server === '__proto__' && out[1].server === 'constructor' && out[2].server === 'toString', JSON.stringify(out));
  }
  {
    // 不可变：命中替换时返回新对象，不原地改输入
    const utils = makeProxyUtils();
    const input = [{ name: 'a', server: 'example.com', port: 1 }];
    const out = await runScript('scripts/mihomo节点域名替换/script.js', {
      proxies: input,
      args: 'example.com: node1.example.net',
      utils,
      substore: {},
      cache: new Map(),
    });
    check('mihomo: 命中替换不原地改输入', input[0].server === 'example.com' && out[0].server === 'node1.example.net' && out[0] !== input[0], 'in=' + input[0].server + ' out=' + out[0].server);
  }
  {
    // 对象形式的 JSON 多键映射不能只应用第一个键。
    const utils = makeProxyUtils();
    const out = await runScript('scripts/mihomo节点域名替换/script.js', {
      proxies: [
        { name: 'a', server: 'a.example', port: 1 },
        { name: 'b', server: 'b.example', port: 2 },
      ],
      args: '{"a.example":"x.example","b.example":"y.example"}',
      utils,
      substore: {},
      cache: new Map(),
    });
    check('mihomo: JSON 多键映射全部生效', out[0].server === 'x.example' && out[1].server === 'y.example', JSON.stringify(out));
  }

  {
    // seq=true 的序号命名保持原行为。
    const utils = makeProxyUtils({
      doh: async (o) => ({ answers: [{ type: 'A', data: o.edns === '111.47.229.151' ? '1.1.1.1' : '2.2.2.2' }] }),
    });
    const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
      args: { seq: true },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","isp":"Example","country":"美国","countryCode":"US"}' }) } },
      cache: new Map(),
    });
    check('入口版: seq=true 保持序号命名', out[0] && out[1] && / 1 - X$/.test(out[0].name) && / 2 - X$/.test(out[1].name), JSON.stringify(out.map((node) => node.name)));
  }

  // ---------------- 入口落地检测: smoke + 关键逻辑回归 ----------------
  {
    const utils = makeProxyUtils({ process: async (list) => list });
    let ok = true, err = '';
    try {
      await runScript('scripts/入口落地检测/script.js', {
        proxies: [{ name: '香港 A01', type: 'vless', server: 'hk01.alilago.org', port: 443 }],
        args: {},
        utils,
        substore: { info: () => {}, http: { get: async () => ({ body: 'ok' }) } },
        cache: new Map(),
        options: {},
      });
    } catch (e) { ok = false; err = e && e.message; }
    check('入口落地检测: smoke 不抛错', ok, err);
  }
  {
    // 非法 filter6 必须回退 IPOnly。
    const filters = [];
    const utils = makeProxyUtils({
      process: async (list, steps) => {
        for (const step of steps || []) {
          if (step.type === 'Resolve Domain Operator' && step.args && step.args.type === 'IPv6') filters.push(step.args.filter);
        }
        return list;
      },
    });
    await runScript('scripts/入口落地检测/script.js', {
      proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
      args: { filter6: 'broken-value' },
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: 'ok' }) } },
      cache: new Map(),
      options: {},
    });
    check('入口落地检测: 非法 filter6 回退 IPOnly', filters.includes('IPOnly') && !filters.includes('broken-value'), filters.join(','));
  }
  {
    // ProxyUtils.process 抛错时不能把异常抛回 Sub-Store。
    let calls = 0;
    let error = '';
    const utils = makeProxyUtils({
      process: async () => { calls++; throw new Error('process failed'); },
    });
    try {
      await runScript('scripts/入口落地检测/script.js', {
        proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
        args: {},
        utils,
        substore: { info: () => {}, http: { get: async () => ({ body: 'ok' }) } },
        cache: new Map(),
        options: {},
      });
    } catch (e) { error = e && e.message; }
    check('入口落地检测: process 抛错时不向外抛出', !error && calls > 0, error || ('calls=' + calls));
  }
  {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/入口落地检测/script.js'), 'utf8');
    check('入口落地检测: 落地检测忽略失败缓存', /http_meta_geo\.js#[\s\S]*?disable_failed_cache/.test(src), 'missing disable_failed_cache');
  }
  {
    // AnyTLS 的时长字段需要是整数秒，否则 http-meta 的 mihomo 核心会整体启动失败。
    // 只处理 AnyTLS 节点三个已知字段的 "数字+s" 写法，其它值和非 AnyTLS 节点不动。
    const seen = [];
    const utils = makeProxyUtils({
      process: async (list) => { seen.push(...list.map((node) => ({ ...node }))); return list; },
    });
    const input = [
      {
        name: 'AnyTLS', type: 'anytls', server: 'a.example', port: 443,
        'idle-session-check-interval': '30s',
        'idle-session-timeout': '30s',
        'min-idle-session': 5,
      },
      {
        name: 'AnyTLS-Other', type: 'anytls', server: 'b.example', port: 443,
        'idle-session-timeout': '30m',
        'min-idle-session': 'abc',
        'other-field': '30s',
      },
      { name: 'Not-AnyTLS', type: 'vless', server: 'c.example', port: 443, 'idle-session-timeout': '30s' },
    ];
    await runScript('scripts/入口落地检测/script.js', {
      proxies: input,
      args: {},
      utils,
      substore: { info: () => {}, http: { get: async () => ({ body: 'ok' }) } },
      cache: new Map(),
      options: {},
    });
    const byName = Object.fromEntries(seen.map((node) => [node.name, node]));
    const anytls = byName['AnyTLS'] || {};
    const other = byName['AnyTLS-Other'] || {};
    const plain = byName['Not-AnyTLS'] || {};
    check('入口落地检测: AnyTLS 时长 30s 转为整数秒', anytls['idle-session-check-interval'] === 30 && anytls['idle-session-timeout'] === 30 && anytls['min-idle-session'] === 5, JSON.stringify(anytls));
    check('入口落地检测: AnyTLS 其它格式与字段不被误改', other['idle-session-timeout'] === '30m' && other['min-idle-session'] === 'abc' && other['other-field'] === '30s', JSON.stringify(other));
    check('入口落地检测: 非 AnyTLS 节点不被修改', plain['idle-session-timeout'] === '30s', JSON.stringify(plain));
    check('入口落地检测: 规范化不修改输入节点', input[0]['idle-session-timeout'] === '30s', JSON.stringify(input[0]));
  }

  // ---------------- 回归：Script Filter/Operator 的 content 必须是完整函数定义 ----------------
  // Sub-Store 用 dh(name, content) 拼成 new Function(..., content + " return name")，
  // 因此 content 必须是 `function filter(...){...}` / `async function operator(...){...}` 源码；
  // 写成 `return true` 之类的裸语句会提前 return 出非函数值并抛
  // `TypeError: dh(...) is not a function`，导致整步被丢弃。
  {
    function dh(name, script) {
      const params = ['$arguments', '$options', '$substore', 'lodash', 'ProxyUtils', 'yaml', 'Buffer', 'b64d', 'b64e', 'DOMAIN_RESOLVERS', 'scriptResourceCache', 'flowUtils', 'produceArtifact', 'require'];
      return new Function(...params, `${script}\n return ${name}`)({}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, undefined);
    }
    const src = fs.readFileSync(path.join(ROOT, 'scripts/入口落地检测/script.js'), 'utf8');
    const m = src.match(/type:\s*'Script Filter'[\s\S]*?content:\s*'([^']*(?:\\'[^']*)*)'/);
    check('入口落地检测: 找到 Script Filter step', !!m, 'regex miss');
    if (m) {
      const content = m[1].replace(/\\'/g, "'");
      let fn, err = '';
      try { fn = dh('filter', content); } catch (e) { err = e.message; }
      check('入口落地检测: Script Filter content 编译为函数', typeof fn === 'function', err || ('typeof=' + typeof fn));
      if (typeof fn === 'function') {
        const input = [{ name: 'a' }, { name: 'b' }];
        let kept;
        try { kept = await fn(input, 'ClashMeta', {}); } catch (e) { err = e.message; }
        check('入口落地检测: Script Filter 保留全部节点', Array.isArray(kept) && kept.length === 2, err || ('len=' + (kept && kept.length)));
      }
    }
    check('入口落地检测: 不再含裸 return true 过滤器', !/content:\s*'return true'/.test(src), 'still has return true');
    check('入口落地检测: entranceUrl 不含 remove_failed', !/entrance\.js#[^']*remove_failed/.test(src), 'still remove_failed');
    // 探针 IP 不能用 1.1.1.1：Cloudflare 任播地址在 GeoLite2-Country 里只有
    // registeredCountry 没 country，geoip() 返回 undefined，会让好库被误判为坏库。
    check('入口落地检测: GeoIP 探针不用 1.1.1.1', !/geoip\(\s*'1\.1\.1\.1'\s*\)/.test(src), 'still probes 1.1.1.1');
    // RENAME 脚本是内联字符串。直接从沙箱求值取真实常量值（正则截原始文本会拿到未反转义的
    // \` 与 \${），再经 new Function 编译执行，确保多行重排后行为不变。
    {
      const sb = {
        console,
        setTimeout,
        clearTimeout,
        ProxyUtils: makeProxyUtils(),
        $arguments: {},
        $substore: { info: () => {}, http: { get: async () => ({ body: 'ok' }) } },
        $options: {},
        scriptResourceCache: new Map(),
      };
      sb.globalThis = sb;
      vm.createContext(sb);
      vm.runInContext(src + '\n; this.__rn = RENAME_ONLINE; this.__ri = RENAME_INTERNAL;', sb);
      const rn = sb.__rn;
      const ri = sb.__ri;
      check('入口落地检测: 取到 RENAME_ONLINE 源码', typeof rn === 'string' && rn.length > 0, typeof rn);
      check('入口落地检测: 取到 RENAME_INTERNAL 源码', typeof ri === 'string' && ri.length > 0, typeof ri);
      const runRename = (srcText, proxy) => {
        // eslint-disable-next-line no-new-func
        const nodeFn = new Function('$server', 'ProxyUtils', srcText);
        nodeFn(proxy, makeProxyUtils());
        return proxy;
      };
      const pBoth = runRename(rn, {
        type: 'vless',
        _entrance: { country: 'HK', isp: 'EntISP' },
        _geo: { country: 'JP', isp: 'GeoLanded' },
      });
      check(
        '入口落地检测: RENAME 双边命名',
        pBoth.name === '[flag:HK] EntISP ➮ [flag:JP] GeoLanded [vless]',
        pBoth.name
      );
      check('入口落地检测: RENAME 清掉 _geo/_entrance', !('_geo' in pBoth) && !('_entrance' in pBoth), Object.keys(pBoth).join(','));
      const pGeoOnly = runRename(rn, { type: 'trojan', _geo: { country: 'US', isp: 'OnlyGeo' } });
      check('入口落地检测: RENAME 仅落地侧命名', pGeoOnly.name === '[flag:US] OnlyGeo [trojan]', pGeoOnly.name);
      const pNone = runRename(rn, { type: 'ss', name: '原名' });
      check('入口落地检测: RENAME 无检测信息保持原名', pNone.name === '原名', pNone.name);
      const pInt = runRename(ri, { type: 'vless', _geo: { countryCode: 'sg', aso: 'FooNet' } });
      check('入口落地检测: RENAME_INTERNAL 按 countryCode/aso 命名', pInt.name === '[flag:sg] FooNet [vless]', pInt.name);
    }
    // 模拟「好库」：8.8.8.8 有记录，1.1.1.1 无记录。探针修复后应判定库可用（internal=true）。
    {
      const goodUtils = makeProxyUtils({
        process: async (list) => list,
        MMDB: function MMDB() {
          return {
            geoip: (ip) => (ip === '1.1.1.1' ? undefined : 'US'),
            ipaso: (ip) => (ip === '1.1.1.1' ? undefined : 'Google LLC'),
          };
        },
      });
      let sawLocal = '';
      const origLog = console.log;
      const origErr = console.error;
      console.log = (...a) => { sawLocal += a.join(' '); };
      console.error = () => {};
      try {
        await runScript('scripts/入口落地检测/script.js', {
          proxies: [{ name: 'x', type: 'vless', server: '1.2.3.4', port: 443 }],
          args: {},
          utils: goodUtils,
          substore: { info: () => {}, http: { get: async () => ({ body: 'ok' }) } },
          cache: new Map(),
          options: {},
        });
      } catch (e) { /* smoke */ }
      console.log = origLog;
      console.error = origErr;
      check('入口落地检测: 好库(仅非任播IP有记录)判定为可用', /本地 GeoIP 库/.test(sawLocal), sawLocal.slice(0, 160));
    }
    // 步骤 4（IPv6 解析）的 filter 应默认对齐源 JSON = IPOnly，并可用 #filter6 覆盖
    check('入口落地检测: 第4步 filter 默认 IPOnly', /type:\s*'IPv6'[\s\S]*?filter:\s*filter6/.test(src) && /const filter6\s*=\s*resolveFilter6\(args\.filter6,\s*CONFIG\.filter6\)/.test(src), 'filter6 未接入');
    // 默认 DoH 源集合：至少 5 个 https，且含国内源（alidns/doh.pub）
    const dnsBlock = (src.match(/dnsUrl:\s*\[([\s\S]*?)\]/) || [])[1] || '';
    const dnsUrls = (dnsBlock.match(/https:\/\/[^']+/g) || []);
    check('入口落地检测: 默认 DoH >= 5 个', dnsUrls.length >= 5, 'count=' + dnsUrls.length);
    check('入口落地检测: 默认 DoH 含国内源(alidns/doh.pub)', /alidns\.com|doh\.pub/.test(dnsBlock), dnsBlock || 'no dnsUrl');
  }

  console.log(results.join('\n'));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
