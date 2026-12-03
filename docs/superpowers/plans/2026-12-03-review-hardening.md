# Sub-Store 复审整改 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复复审发现的命名冲突、缓存、退避、GeoIP 限流和跨节点线路污染问题，并补齐 mihomo 与入口落地检测的边界处理。

**Architecture:** 保持单文件、无依赖、可直接粘贴的 Sub-Store 脚本结构；入口版仍使用 `operator` + `ProxyUtils.process`/`ProxyUtils.doh`。新增逻辑只通过小函数封装，不拆项目、不加新依赖。

**Tech Stack:** 原生 JavaScript、Sub-Store Node/Docker 运行时、`node:vm` 离线测试台。

**Spec:** 用户 2026-12-03 复审要求，以及本次独立代码复审发现的问题。

## Global Constraints

- 所有脚本保持单文件，可直接粘贴/远程链接运行；不增加 npm 依赖。
- 脚本内部不抛错；参数错误和外部请求失败必须降级。
- 先写失败测试，再改实现；每个 Task 完成后运行 `node _tests/run.js`。
- 不破坏已有功能：裂变、同 IP 合并、DoH 失败保留、IP 节点改名、`seq`、`keepOriginal`、手动 IP、BGP 公司优先、9 条默认 EDNS。
- 缓存版本升级必须避免旧缓存污染：DNS 缓存升到 `doh:v3`，GeoIP 保持 `geo:v3`。
- 不提交 HK 凭据、订阅正文、测试输出中的节点密码。
- 远端部署仅在所有本地测试通过后进行，并验证 bitz 下载 200、节点数、重名数和 CORS。

---

### Task 1: 自动消除输出节点重名

**Files:**
- Modify: `scripts/节点多IP裂变-入口版/script.js`
- Test: `_tests/run.js`
- Docs: `scripts/节点多IP裂变-入口版/README.md`

**Interfaces:**
- Produces: `pushOutput(node)`；保证最终 `list` 中 `name` 唯一。
- Existing config `seq` 保持默认 `false`；自动后缀只在实际冲突时追加。

- [ ] **Step 1: 写失败测试**

```js
{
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
  check('入口版: 同前缀不同 IP 自动消除重名', new Set(out.map((n) => n.name)).size === out.length, JSON.stringify(out.map((n) => n.name)));
}
```

- [ ] **Step 2: 确认测试失败**

Run: `node _tests/run.js`
Expected: 新用例 FAIL，表现为两个 `电信116 - X`。

- [ ] **Step 3: 实现**

在 `operator` 内先 `const list = []`，随后增加：

```js
const usedNames = new Set();
const pushOutput = (node) => {
  const original = String(node && node.name != null ? node.name : '');
  let name = original;
  let suffix = 2;
  while (usedNames.has(name)) name = `${original} (${suffix++})`;
  usedNames.add(name);
  list.push(name === original ? node : { ...node, name });
};
```

把最终输出里所有 `list.push(...)` 改为 `pushOutput(...)`，包括裂变节点、无解析结果节点、IP 节点和 `keepOriginal` 节点。

- [ ] **Step 4: 跑测试**

Run: `node _tests/run.js`
Expected: PASS，且已有 `seq=true` 输出不变。

- [ ] **Step 5: 文档**

在 README 命名规则补一句：同前缀且同名时自动追加 ` (2)`、` (3)`；`seq=true` 仍按每节点序号命名，最终全局重名仍会被兜底消除。

- [ ] **Step 6: Commit**

```bash
git add scripts/节点多IP裂变-入口版/script.js scripts/节点多IP裂变-入口版/README.md _tests/run.js
git commit -m "fix(入口版): make output node names collision-safe"
```

---

### Task 2: DoH 缓存按解析源区分，并合并并发中的相同请求

**Files:**
- Modify: `scripts/节点多IP裂变-入口版/script.js`
- Test: `_tests/run.js`
- Docs: `scripts/节点多IP裂变-入口版/README.md`

**Interfaces:**
- `resolve(domain, { name, ip })` 行为不变。
- 缓存 key：`doh:v3:<domain>:<type>:<line>:<ecs>:<dohs.join('|')>`。
- 并发单飞：`inflightDoH: Map<cacheKey, Promise<data>>`。

- [ ] **Step 1: 写两个失败测试**

```js
{
  const cache = new Map();
  let calls = 0;
  const makeDoh = (ip) => async () => { calls++; return { answers: [{ type: 'A', data: ip }] }; };
  const first = await runScript('scripts/节点多IP裂变-入口版/script.js', {
    proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
    args: { dohs: ['https://one.example/dns-query'], resolveLimit: 9 },
    utils: makeProxyUtils({ doh: makeDoh('1.1.1.1') }),
    substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
    cache,
  });
  const second = await runScript('scripts/节点多IP裂变-入口版/script.js', {
    proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
    args: { dohs: ['https://two.example/dns-query'], resolveLimit: 9 },
    utils: makeProxyUtils({ doh: makeDoh('2.2.2.2') }),
    substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
    cache,
  });
  check('入口版: 切换 DoH 源不复用旧缓存', first[0].server === '1.1.1.1' && second[0].server === '2.2.2.2', first[0].server + ' -> ' + second[0].server);
}
{
  let calls = 0;
  const utils = makeProxyUtils({ doh: async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return { answers: [{ type: 'A', data: '3.3.3.3' }] }; } });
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
  check('入口版: 相同域名并发解析只发一轮 DoH', calls === 9 && out.length === 2, 'calls=' + calls + ' out=' + out.length);
}
```

- [ ] **Step 2: 确认失败**

Run: `node _tests/run.js`
Expected: 两条新用例 FAIL；第二条通常 `calls=18`。

- [ ] **Step 3: 实现源感知缓存 key**

```js
const dohCacheTag = CONFIG.dohs.join('|');
const id = `doh:v3:${domain}:${CONFIG.type}:${name}:${ip}:${dohCacheTag}`;
```

更新所有测试和 README 中 `doh:v2` 的期望。

- [ ] **Step 4: 实现并发单飞**

在 `operator` 内定义：

```js
const inflightDoH = new Map();
```

把缓存未命中的解析主体包成 Promise，存入 `inflightDoH`；命中同一 key 时直接 `return await pending`，`finally` 删除。失败结果不写缓存，但仍结束单飞。

- [ ] **Step 5: 跑测试**

Run: `node _tests/run.js`
Expected: 两条新用例 PASS，已有用例全绿。

- [ ] **Step 6: 文档**

README 缓存说明改为：key 包含域名、类型、ECS 线路和当前 DoH 源集合；切换 `doh`/`dohs` 会重新解析。

- [ ] **Step 7: Commit**

```bash
git add scripts/节点多IP裂变-入口版/script.js scripts/节点多IP裂变-入口版/README.md _tests/run.js
git commit -m "fix(入口版): scope DoH cache by resolver and dedupe inflight requests"
```

---

### Task 3: 退避不阻塞换源，并设置等待上限

**Files:**
- Modify: `scripts/节点多IP裂变-入口版/script.js`
- Test: `_tests/run.js`

**Interfaces:**
- `onResolveFail(url)` 改为同步返回等待毫秒数，不再 `sleep`。
- 新增运行时覆盖：`resolveRetries`、`resolveBackoffAfter`、`resolveBackoffMs`、`resolveBackoffMaxMs`。
- `resolveRetries` / `resolveBackoffMaxMs` 使用正整数解析；`resolveBackoffAfter` / `resolveBackoffMs` 允许 `0`（关闭退避），使用新的 `toNonNegativeInt`。
- 默认 `resolveBackoffMaxMs: 5000`。

- [ ] **Step 1: 写失败测试**

```js
{
  let calls = 0;
  const started = Date.now();
  const utils = makeProxyUtils({
    doh: async ({ url }) => {
      calls++;
      if (url.includes('bad')) throw new Error('timeout');
      return { answers: [{ type: 'A', data: '4.4.4.4' }] };
    },
  });
  const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
    proxies: [{ name: 'X', type: 'vless', server: 'a.example', port: 443 }],
    args: {
      dohs: ['https://bad.example/dns-query', 'https://good.example/dns-query'],
      resolveRetries: 2,
      resolveBackoffAfter: 1,
      resolveBackoffMs: 1000,
      resolveBackoffMaxMs: 100,
      edns: [{ name: '移动', ip: '111.47.229.151' }],
    },
    utils,
    substore: { info: () => {}, http: { get: async () => ({ body: '{"status":"success","country":"美国","countryCode":"US"}' }) } },
    cache: new Map(),
  });
  check('入口版: 失败源不阻塞健康源回退', Date.now() - started < 500 && out[0].server === '4.4.4.4', 'elapsed=' + (Date.now() - started));
}
```

- [ ] **Step 2: 确认失败**

Run: `node _tests/run.js`
Expected: 新用例耗时 ≥1000ms 或超时。

- [ ] **Step 3: 实现**

把 `onResolveFail` 改为返回 `wait`，在源循环内累计 `maxWait = Math.max(maxWait, onResolveFail(url))`；只有所有目标源都失败后才 `await sleep(maxWait)`。

```js
const cap = CONFIG.resolveBackoffMaxMs || 5000;
return Math.min(cap, CONFIG.resolveBackoffMs * s.backoffRound);
```

在参数解析中加入上述四个覆盖：前两个用 `toPositiveInt`，后两个用 `toNonNegativeInt`；更新顶部参数说明。

- [ ] **Step 4: 跑测试**

Run: `node _tests/run.js`
Expected: 新用例 PASS，DoH 全失败用例仍保持节点并完成。

- [ ] **Step 5: Commit**

```bash
git add scripts/节点多IP裂变-入口版/script.js _tests/run.js
git commit -m "fix(入口版): bound backoff and try alternate resolvers first"
```

---

### Task 4: 线路线路按节点隔离

**Files:**
- Modify: `scripts/节点多IP裂变-入口版/script.js`
- Test: `_tests/run.js`

**Interfaces:**
- 删除全局 `ipLines`。
- 每个节点在构建阶段维护 `nodeLines: Map<ip, string[]>`。

- [ ] **Step 1: 写失败测试**

```js
{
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
  check('入口版: 不同节点的线路兜底互不污染', out[0].name === '移动 - A' && out[1].name === '联通 - B', JSON.stringify(out.map((n) => n.name)));
}
```

- [ ] **Step 2: 确认失败**

Run: `node _tests/run.js`
Expected: FAIL，两个节点都变成 `移/联` 前缀。

- [ ] **Step 3: 实现**

删除步骤 2 中全局 `ipLines` 的写入。步骤 4 每个节点先构建：

```js
const nodeLines = new Map();
ips.forEach(({ name, result }) => {
  (result || []).forEach((ip) => {
    if (!nodeLines.has(ip)) nodeLines.set(ip, []);
    const names = nodeLines.get(ip);
    if (!names.includes(name)) names.push(name);
  });
});
```

`buildPrefix(ip, geo, nodeLines.get(ip))`。

- [ ] **Step 4: 跑测试**

Run: `node _tests/run.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add scripts/节点多IP裂变-入口版/script.js _tests/run.js
git commit -m "fix(入口版): keep EDNS line fallback scoped per node"
```

---

### Task 5: GeoIP 批量查询与逐项降级

**Files:**
- Modify: `scripts/节点多IP裂变-入口版/script.js`
- Test: `_tests/run.js`
- Docs: `scripts/节点多IP裂变-入口版/README.md`

**Interfaces:**
- Produces: `geoipBatch(ips): Promise<Map<string, geo>>`。
- Node 版优先 `$substore.http.post` 调 `/batch`，每批最多 100；批次失败或缺字段时用现有 `geoip(ip)` 单查补齐。
- App 版无 `post` 时退化为现有单查。

- [ ] **Step 1: 写失败测试**

```js
{
  let batchCalls = 0;
  const utils = makeProxyUtils({ doh: async (o) => ({ answers: [{ type: 'A', data: o.domain === 'a.example' ? '8.8.8.8' : '9.9.9.9' }] }) });
  const out = await runScript('scripts/节点多IP裂变-入口版/script.js', {
    proxies: [
      { name: 'A', type: 'vless', server: 'a.example', port: 443 },
      { name: 'B', type: 'vless', server: 'b.example', port: 443 },
    ],
    args: {},
    utils,
    substore: { info: () => {}, http: {
      get: async () => { throw new Error('should use batch'); },
      post: async ({ body }) => {
        batchCalls++;
        const queries = JSON.parse(body).map((item) => item.query);
        return { body: JSON.stringify(queries.map((ip) => ({ query: ip, status: 'success', isp: 'Example', country: '美国', countryCode: 'US' }))) };
      },
    } },
    cache: new Map(),
  });
  check('入口版: GeoIP 使用批量接口', batchCalls === 1 && out.length === 2, 'batchCalls=' + batchCalls);
}
```

- [ ] **Step 2: 确认失败**

Run: `node _tests/run.js`
Expected: 新用例 FAIL，`batchCalls=0`。

- [ ] **Step 3: 实现批量解析**

```js
const GEO_FIELDS = 'status,message,isp,org,as,asname,country,countryCode';
const batchUrl = `http://ip-api.com/batch?lang=zh-CN&fields=${GEO_FIELDS}`;
```

新增 `parseHttpJson(response)` 兼容字符串/对象 body；`geoipBatch` 先读缓存，再按 100 条分块 POST：

```js
const res = await $substore.http.post({
  url: batchUrl,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(chunk.map((ip) => ({ query: ip }))),
  timeout: 10000,
});
const rows = parseHttpJson(res);
```

成功项解析并写 `geo:v3:` 缓存；失败/缺失项逐项调用 `geoip(ip)` 补齐。若 `$substore.http.post` 不存在，则直接走单查降级。

把步骤 3 的 `mapLimit + geoip` 替换为：

```js
const geoMap = await geoipBatch([...allIps]);
```

- [ ] **Step 4: 跑测试**

Run: `node _tests/run.js`
Expected: 新用例 PASS；原有仅 mock `get` 的测试仍能通过单查降级。

- [ ] **Step 5: 文档**

README 写明：Node 版优先 100 条/批的批量查询，失败时逐项降级；`geoipLimit` 仅控制降级单查并发。

- [ ] **Step 6: Commit**

```bash
git add scripts/节点多IP裂变-入口版/script.js scripts/节点多IP裂变-入口版/README.md _tests/run.js
git commit -m "perf(入口版): batch GeoIP lookups with per-IP fallback"
```

---

### Task 6: mihomo 脚本支持多键 JSON 映射

**Files:**
- Modify: `scripts/mihomo节点域名替换/script.js`
- Test: `_tests/run.js`
- Docs: `scripts/mihomo节点域名替换/README.md`

**Interfaces:**
- `extractHostsText(arg)` 对对象返回所有字符串映射，不再只取第一个值。

- [ ] **Step 1: 写失败测试**

```js
{
  const out = await runScript('scripts/mihomo节点域名替换/script.js', {
    proxies: [
      { name: 'a', server: 'a.example', port: 1 },
      { name: 'b', server: 'b.example', port: 2 },
    ],
    args: '{"a.example":"x.example","b.example":"y.example"}',
    utils: makeProxyUtils(),
    substore: {},
    cache: new Map(),
  });
  check('mihomo: JSON 多键映射全部生效', out[0].server === 'x.example' && out[1].server === 'y.example', JSON.stringify(out));
}
```

- [ ] **Step 2: 确认失败**

Run: `node _tests/run.js`
Expected: FAIL，只有第一项替换。

- [ ] **Step 3: 实现**

对象分支优先返回字符串 `hosts`；若 `hosts` 是对象或直接传入多键对象，则按 `Object.entries` 生成 `key: value` 多行文本；数组则逐项转文本后拼接。

- [ ] **Step 4: 跑测试**

Run: `node _tests/run.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add scripts/mihomo节点域名替换/script.js scripts/mihomo节点域名替换/README.md _tests/run.js
git commit -m "fix(mihomo): honor all JSON host mappings"
```

---

### Task 7: 入口落地检测参数校验与安全降级

**Files:**
- Modify: `scripts/入口落地检测/script.js`
- Test: `_tests/run.js`

**Interfaces:**
- Produces: `resolveFilter6(value)`；仅允许 `IPOnly` / `disabled`，非法值回退 `IPOnly`。
- Produces: `safeRun(steps, list, phase)`；`ProxyUtils.process` 抛错时记录并返回当前列表。

- [ ] **Step 1: 写失败测试**

```js
{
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
```

- [ ] **Step 2: 确认失败**

Run: `node _tests/run.js`
Expected: 两条 FAIL。

- [ ] **Step 3: 实现 filter6 校验**

```js
function resolveFilter6(value, fallback) {
  const normalized = String(value === undefined ? fallback : value).trim()
  if (normalized === 'IPOnly' || normalized === 'disabled') return normalized
  console.error(`[SCOPE] ERROR: 无效的 filter6 "${normalized}"，已回退到 IPOnly`)
  return 'IPOnly'
}
```

`const filter6 = resolveFilter6(args.filter6, CONFIG.filter6)`。

- [ ] **Step 4: 实现 safeRun**

```js
const safeRun = async (steps, list, phase) => {
  try {
    return await run(steps, list)
  } catch (e) {
    console.error(`[SCOPE] ERROR: ${phase} 处理阶段失败，保留当前节点：${e && e.message}`)
    return list
  }
}
```

把 `run(PRE)`、`run(DETECT)`、`run(POST)` 替换为 `safeRun(..., 'PRE'/'DETECT'/'POST')`。

- [ ] **Step 5: 修正错误提示**

把“入口检测将全部失败导致输出为空”改为“入口检测将被跳过，节点只保留落地信息或原名”。

- [ ] **Step 6: 跑测试**

Run: `node _tests/run.js`
Expected: PASS。

- [ ] **Step 7: Commit**

```bash
git add scripts/入口落地检测/script.js _tests/run.js
git commit -m "fix(入口落地检测): validate filter6 and degrade process failures"
```

---

### Task 8: 文档收口与全量验证

**Files:**
- Modify: `README.md`
- Modify: `scripts/节点多IP裂变-入口版/README.md`
- Test: `_tests/run.js`

- [ ] **Step 1: 文档对齐**

- 根 README 加旧版 `节点多IP裂变` raw URL 的迁移提示。
- 通配符说明改成“非通配字符更多者优先”，并注明精确项只有存在有效 IP 时才阻止通配回退。
- 补 ip-api 明文 HTTP 的隐私提示。
- 补自动重名 ` (2)` 规则和 link 模式 URL 参数说明。

- [ ] **Step 2: 全量测试**

Run:

```bash
node --check scripts/mihomo节点域名替换/script.js
node --check scripts/节点多IP裂变-入口版/script.js
node --check scripts/入口落地检测/script.js
node _tests/run.js
git diff --check
```

Expected: 全部 syntax exit 0，测试全绿，无 whitespace error。

- [ ] **Step 3: 核心行为对比**

Run: `node compare-original.js`
Expected: 原有 5 个核心场景仍 `sameOutput: true`。注意 compare 脚本在任务工作目录 `substore-fission-optimization/`。

- [ ] **Step 4: 提交并推送**

```bash
git add README.md scripts/节点多IP裂变-入口版/README.md docs/superpowers/plans/2026-12-03-review-hardening.md
git commit -m "docs: document hardened split script behavior and migration"
git push origin main
```

- [ ] **Step 5: HK 实机验证**

使用 Netcatty `Akile_hk` 会话：

1. 确认 bitz 第 3 步仍是 `mode=link`，保留 `<code>#noCache&ip=dd26...%3A1.1.1.1</code>`。
2. 下载 bitz：

```bash
curl -sS -L --max-time 240 -o /root/bitz-final.yaml -w 'http=%{http_code} bytes=%{size_download} time=%{time_total}\n' 'http://127.0.0.1:3001/rutenten/download/bitz?target=ClashMeta'
```

3. 要求：HTTP 200、`new Set(names).size === names.length`、`1.1.1.1` 仍存在、日志无未处理异常。
4. 检查 CORS：

```bash
curl -sS -D - -o /dev/null -X OPTIONS \
  -H 'Origin: https://sub.kimma.org' \
  -H 'Access-Control-Request-Method: GET' \
  http://127.0.0.1:3001/rutenten/api/subs | grep -i access-control
```

Expected: 200 和 `access-control-allow-origin: https://sub.kimma.org`。

---

## Self-Review

- 覆盖复审 Critical：Task 1。
- 覆盖 Important：Task 2（DoH 缓存/单飞）、Task 3（退避）、Task 4（线路隔离）、Task 5（GeoIP 限流）。
- 覆盖其他脚本问题：Task 6（mihomo）、Task 7（入口落地检测）。
- 覆盖文档/测试：Task 8 与各 Task 的测试步骤。
- 未加入不明确的“鹏博士/Teletron”公司映射；只保留承载网回退修复。
- 所有缓存升级均明确版本号；不会复用旧 key。

## Plan Review Record

**Verdict:** APPROVE after revisions.

Review checklist and changes made during review:

- Fixed plan ambiguity: `pushOutput` is defined after `const list = []`.
- Added `resolveRetries` runtime override required by the backoff test.
- Distinguished positive and non-negative integer parsing so `0` still disables backoff.
- Replaced static entrance-detection checks with behavioral tests that capture process steps and simulate thrown process failures.
- Added exact batch POST shape, content type, response parsing, and per-IP fallback.
- Remote verification now explicitly asserts unique node names, not only HTTP 200 and `1.1.1.1` presence.
- Spec coverage confirmed: Task 1 covers naming; Tasks 2-5 cover DoH/cache/backoff/GeoIP/line scoping; Tasks 6-7 cover other scripts; Task 8 covers docs and end-to-end validation.
- Placeholder scan: no TBD/TODO or unspecified implementation steps remain.
- Interface consistency: `pushOutput`, `inflightDoH`, `geoipBatch`, `resolveFilter6`, `safeRun`, and `toNonNegativeInt` are named consistently across tasks.
- Known external dependency: final HK verification requires the Netcatty session/tool to be available; if unavailable, local verification remains required and remote deployment must be reported as incomplete.

## Completion Status

All tasks implemented and verified.

- Task 1: superseded by 2026-12-04 change request; duplicate names are intentionally preserved
- Task 2: resolver-scoped `doh:v3` cache + inflight request deduplication
- Task 3: healthy-source-first fallback, bounded backoff, runtime overrides
- Task 4: EDNS line fallback scoped per node
- Task 5: GeoIP batch API with per-IP fallback
- Task 6: all JSON host mappings honored
- Task 7: `filter6` validation + safe process failures
- Task 8: docs, migration note, local and public remote verification

Final local result: `79 passed, 0 failed`; all three scripts pass `node --check`.

Public bitz verification:

- HTTP 200, 131,077 bytes, about 30.2 seconds
- 445 nodes; duplicate names are allowed by the latest product decision
- manual `1.1.1.1` node remains present
- CORS preflight 200 with `access-control-allow-origin: https://sub.kimma.org` and `vary: Origin`
