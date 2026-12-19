# 节点多IP裂变-入口版

把「域名类型」的节点，通过 DoH 解析成多个入口 IP，并把每个 IP 裂变成一个独立节点。命名前缀按入口 IP 的真实归属，而非 EDNS 线路名。server 本身就是 IP 的节点不裂变，但也会查归属后改名。

## 命名规则

- 用 ip-api.com 查询每个入口 IP 的归属，命名格式为「归属 + IP 第一段」：
  - **国内 BGP / 云厂商**：`org` / `as` / `asname` 命中公司 → `华为116 - 原名`、`腾讯119 - 原名`、`火山180 - 原名`
  - **国内普通单线/承载网**：未命中公司映射 → `电信119 - 原名`、`移动36 - 原名`、`联通58 - 原名`
  - **海外**（或国内未命中运营商）→ `新加坡119 - 原名`、`美国36 - 原名`
  - 开启 `seq` 后：`电信119 1 - 原名`
- 公司优先示例：`116.63.90.186` 的 `isp` 是 China Unicom，但 `org` 是 Huawei Cloud Service，因此命名 `华为116`，不会误标联通
- 公司英文映射：Tencent→腾讯、Alibaba→阿里、Huawei→华为、Volcano/ByteDance→火山、Dr. Peng→鹏博士…
- 同一 IP 去重（一个 IP 只生成一个节点）。
- 地理定位失败时，兜底用 EDNS 线路名（单线路全称，多线路首字，如 `移/电/联`）。
- **server 本身就是 IP 的节点**：不裂变，但同样会查归属并改名（如 `联通119 - 原名`，`server` 保持不变）；查不到归属时保留原名不动。
- 无解析结果的域名节点：原样保留。

## 配置

所有可调项集中在脚本**顶部 `CONFIG` 对象**，改配置只看开头即可。其中 `edns` / `wideedns` / `dohs` / `doh` / `httpecs` / `dohua` / `hosts` / `seq` / `resolveLimit` / `geoipLimit` / `resolveRetries` / `resolveBackoffAfter` / `resolveBackoffMs` / `resolveBackoffMaxMs` 支持在「脚本操作」参数里运行时覆盖（见下方「参数」），其余项需直接改 `CONFIG`：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `dohs` | 腾讯/阿里/Cloudflare/Google/Quad9 | DoH 服务器列表，多源轮询；失败自动换源（参数 `doh`/`dohs` 可覆盖，支持粘 `nameserver` 文本） |
| `httpEcs` | `false` | 兼容隐式 ECS 网关：不发送 DNS ECS，改用 HTTP 客户端 IP 头；运行时参数 key 为 `httpecs` |
| `dohUserAgent` | `mihomo/1.19.0` | `httpecs=true` 时发送的 User-Agent；运行时参数 key 为 `dohua` |
| `resolveRetries` | `3` | 单条解析最多尝试几个 DoH 源（换源重试上限） |
| `resolveBackoffAfter` | `2` | 连续失败达该次数后插入退避等待（0 = 关闭） |
| `resolveBackoffMs` | `800` | 退避基础毫秒，实际等待 = base × 已退避轮次（线性） |
| `resolveBackoffMaxMs` | `5000` | 单次退避等待上限 |
| `type` | `A` | 记录类型：`A` 解析 IPv4，`AAAA` 解析 IPv6 |
| `edns` | 三网各 1 个 | 默认 ECS 线路列表，`name` 为线路标签，`ip` 为对应运营商/地区客户端 IP |
| `wideEdns` | `false` | 启用扩展区域线路；运行时参数 key 为 `wideedns` |
| `wideEdnsLines` | 三网各 3 个 | `wideedns=true` 时替换默认 `edns` 的 9 条区域线路 |
| `httpEcsLines` | 三网各 2 个 | `httpecs=true` 且未自定义 `edns`/`wideedns` 时使用的 6 条南部+东部线路 |
| `seq` | `false` | 命名是否带序号 |
| `keepOriginal` | `false` | 是否额外保留一条原始域名节点 |
| `noDoh` | `false` | 跳过 DoH，只使用手动 IP；运行时参数 key 为 `nodoh` |
| `countryFilter` | `all` | 入口国家过滤；运行时参数 key 为 `country` |
| `hosts` | 空 | 解析前替换节点 server，运行时参数 key 同为 `hosts` |
| `manualIps` | 空 | 手动补充 IP；运行时参数 key 为 `ip` |
| `resolveLimit` | `3` | 全局同时进行的 DoH 请求数 |
| `geoipLimit` | `3` | 批量查询失败后的逐项补查并发 |
| `companyMap` | 腾讯/阿里/华为/火山/鹏博士… | BGP/云厂商识别表，优先匹配 `org` / `as` / `asname` |
| `ispMap` | 电信/移动/联通… | 普通承载网运营商映射表 |

## 参数

在「脚本操作」的参数中填写 **键 / 值**，可运行时覆盖：`edns` / `wideedns` / `dohs` / `doh` / `httpecs` / `dohua` / `hosts` / `ip` / `nodoh` / `country` / `seq` / `resolveLimit` / `geoipLimit` / `resolveRetries` / `resolveBackoffAfter` / `resolveBackoffMs` / `resolveBackoffMaxMs`。其中 `doh`/`dohs` 的值可直接粘一段 `nameserver:` 文本，脚本会自动抽取 DoH 地址（见下方「自定义 DoH」）。

- 键 `edns`：JSON 数组，每个元素含 `name`（线路标签）和 `ip`（ECS 客户端 IP）；自定义数组优先于 `wideedns`
- 键 `wideedns`：`true` 时使用每运营商 3 个区域的 9 条扩展线路；默认 `false`，只用三网各 1 条

```json
[
  {"name":"移动","ip":"111.47.229.151"},
  {"name":"电信","ip":"116.207.181.162"},
  {"name":"联通","ip":"119.36.124.169"}
]
```

默认三网线路（各 1 条）：

- 移动：广州 `111.47.229.151`
- 电信：湖北 `116.207.181.162`
- 联通：湖北 `119.36.124.169`

设置 `wideedns=true` 后切换为：

- 移动：广州、杭州、北京
- 电信：湖北、广东、上海
- 联通：湖北、广东、北京

这些地址用于声明 ECS 客户端网段，不要求是当前在线设备。它们来自各运营商的公开公网地址段，并用 ASN/ISP 归属核对过；如果某些目标需要更精确的省份，可在 `edns` 参数中替换。

- 键 `dohs`：JSON 数组，DoH 服务器列表（优先），如 `["https://doh.pub/dns-query","https://dns.alidns.com/dns-query"]`
- 键 `doh`：单个 DoH 服务器地址（兼容旧写法，会转成单元素 `dohs`），如 `https://223.6.6.6/dns-query`
- 键 `httpecs`：`true` 时兼容“HTTP 头隐式 ECS”的 DoH 网关；默认 `false`，走标准 EDNS ECS
- 键 `dohua`：`httpecs=true` 时的 User-Agent，默认 `mihomo/1.19.0`
- 键 `hosts`：在 DoH 和 `ip` 匹配之前替换节点 `server`，支持 hosts 文本或 JSON 多键对象
- 键 `ip`：手动确认的入口 IP，格式为 `域名:IP1;IP2`，一行一个域名，支持 `*` 通配符；命中的域名会把公开解析结果和手动 IP 合并、去重后一起裂变
- 键 `nodoh`：`true` 时完全跳过 DoH，只使用 `ip` 参数中的手动地址；未命中手动映射的域名保持原节点。默认 `false`
- 键 `country`：`all` / `cn` / `nocn`，按入口 IP 的国家过滤；默认 `all`
- 键 `seq`：命名是否带序号，默认关闭（`false`）
- 键 `resolveLimit` / `geoipLimit`：正整数，分别限制 DoH 总并发和地理查询并发
- 键 `resolveRetries` / `resolveBackoffMaxMs`：正整数；`resolveBackoffAfter` / `resolveBackoffMs` 可为 `0`（关闭退避）

> `mode=link` 时，云端脚本的实际参数来自 URL `#` 后面的键值，而不是仅保存在 Sub-Store 的 `arguments` 对象中。冒号、分号和换行需要做 URL 编码，例如：
>
> ```text
> #noCache&ip=*.google.com%3A1.1.1.1
> ```

### 手动补充 IP

`hosts` 参数和独立脚本 `mihomo节点域名替换` 格式一致：

```text
old.example: new.example
other.example: alias.example
```

替换在 DoH 解析前完成；因此 `ip` 参数应填写替换后的域名（上例中为 `new.example`）。未命中的 server 保持原样。

有些链路存在没有公开在域名解析里的入口 IP，可以把它们写在 `ip` 参数中：

```text
google.com:1.1.1.1;2.2.2.2
*.google.com:3.3.3.3
example.com:3.3.3.3;4.4.4.4
```

处理规则：

- 存在有效精确项时优先使用；精确项没有合法 IP 时继续尝试通配项
- `*.google.com` 匹配 `a.google.com`、`a.b.google.com` 等多级子域，不匹配 `google.com` 本身
- 多条通配规则重叠时，使用“非通配字符更多”的模式；同长度规则合并
- 匹配忽略大小写和域名末尾的 `.`
- 公开 DoH 结果在前，手动 IP 在后；同一节点内按 IP 去重
- 手动 IP 与其他 IP 一样参与归属地查询和命名
- 非法 IP 会跳过；某个域名的一个坏 IP 不影响其他项
- 例如公开解析得到 `8.8.8.8`、`8.8.4.4`，参数写 `google.com:1.1.1.1;2.2.2.2`，最终会生成四个节点
- 需要同时避免同名时，配合 `seq=true`

### 只使用手动 IP

设置 `nodoh=true` 后不会调用任何 DoH。例如：

```text
ip: google.com:1.1.1.1
nodoh: true
```

- 默认 `nodoh=false`：公开解析出 `8.8.8.8`、`8.8.4.4`，加手动 `1.1.1.1`，共三个节点
- `nodoh=true`：跳过公开解析，只生成手动 `1.1.1.1` 一个节点
- `nodoh=true` 但某个域名不在 `ip` 参数里：保留原域名节点，不会回退查询 DoH
- server 本身是 IP 的节点仍按原逻辑查询归属并改名，不受 `nodoh` 影响

### 按入口国家过滤

```text
country: cn
```

- `all`：国内和海外入口都保留，默认行为
- `cn`：只保留 `countryCode=CN` 的入口 IP
- `nocn`：只保留已知且 `countryCode` 不是 `CN` 的入口 IP
- 归属查询失败或 `countryCode` 为空时，`cn` 和 `nocn` 都不会保留该 IP
- 同一节点同时有国内和海外 IP 时，只删除不匹配的 IP；全部不匹配时删除该节点
- 已经是 IP 的节点同样参与过滤
- 解析失败、无法确认归属的节点在 `cn`/`nocn` 模式下会被丢弃
- 开启 `cn`/`nocn` 时不会额外保留 `keepOriginal` 的原始域名节点，因为原始域名没有可确认的国家

### 自定义 DoH（支持直接粘 `nameserver` 文本）

有些节点必须用**特定 DoH** 才能解析出正确入口（例如自建/私有解析服务）。此时把参数键写 `doh`（或 `dohs`），值**直接粘一段 mihomo/Clash 风格的 `nameserver:` 文本即可**，脚本会自动抽取其中的 http(s) 地址当作 DoH 源：

```yaml
nameserver:
    - https://hydrogen1693.com:44443/dns-query/<id>
    - https://subprime7404.com:44443/dns-query/<id>
    - https://tribunal2944.com/dns-query/<id>
```

- 也可只填一行一个 URL 的纯文本，或 JSON 数组 `["https://a/dns-query","https://b/dns-query"]`；
- 抽取出的多个地址会按 `dohs` 的**多源轮询 + 失败换源**机制使用（顺序即粘贴顺序）；
- 非 URL 行（缩进、`nameserver:`、`#` 注释）会被自动忽略；
- 参数若是**纯文本**（非 JSON、非键/值对象），脚本会把它整段当作 DoH 配置文本处理。

### HTTP 隐式 ECS 网关（`httpecs=true`）

有些私有 DoH 网关不使用标准 EDNS ECS，而是根据 HTTP 来源判断运营商；显式 ECS 反而会落回公共 CNAME/GeoDNS。设置 `httpecs=true` 后：

- DNS 查询不附带 ECS/OPT
- 把每条 `edns` 线路的 `ip` 分别写入 `CF-Connecting-IP` 和 `True-Client-IP`
- 使用 `dohua` 指定的 User-Agent，默认 `mihomo/1.19.0`
- `doh`/`dohs` 应只填写支持该模式的网关地址
- 网关 URL 中的 token/query 不会明文进入缓存键，只参与摘要
- 未显式传 `edns` 且未开 `wideedns` 时，默认使用 6 条线路：
  - 移动：广州 `111.47.229.151`、杭州 `112.17.0.1`
  - 电信：广东 `113.108.0.1`、上海 `116.228.0.1`
  - 联通：广东 `221.4.0.1`、上海 `58.247.0.1`
- 优先级：自定义 `edns` > `wideedns=true` 的 9 条 > `httpecs` 的 6 条 > 标准模式默认 3 条

示例：

```text
doh: https://gateway.example/api-query/<token>
httpecs: true
dohua: mihomo/1.19.0
```

link 模式需要把参数放在 `#` 后并 URL 编码，例如：

```text
#noCache&httpecs=true&doh=https%3A%2F%2Fgateway.example%2Fapi-query%2Ftoken
```

**默认值**：不填时用 `CONFIG` 里的默认值。

> 若日志出现 `HTTP/2: headers timeout`，说明 DoH 服务器超时/被限速。脚本会自动换 `dohs` 里的下一个源重试；若经常出现，可多配几个源、或调大 `resolveBackoffMs`。

## 使用方法

1. 打开 Sub-Store → 订阅 → 添加「脚本操作」；
2. 将 `script.js` 内容整体粘贴到脚本框；
3. 按需修改顶部 `CONFIG` 或填写参数；
4. 保存并刷新订阅。

## 可选：保留原始域名节点

把 `CONFIG` 里的 `keepOriginal` 设为 `true`，即可在裂变节点之外额外保留一条原域名节点。

## 注意事项

- 只对**域名**节点裂变；`server` 本身是 IP 的节点不裂变，但会查归属后改名（查不到则保留原名）。
- 地理定位用 ip-api.com（免费，有速率限制）。Node 版优先每批最多 100 个 IP 调 `/batch`，批量失败或缺项时按 `geoipLimit` 逐项补查；结果按 IP 缓存（key 带版本号 `geo:v3:`）。
- ip-api 免费接口使用明文 HTTP；涉及隐私或不可信网络时，可改用自建代理或本地 MMDB。
- ip-api 用 `lang=zh-CN`，查询 `isp` / `org` / `as` / `asname`。国内 IP（`CN`）先按公司表识别 BGP/云厂商，再按承载网识别电信/移动/联通；海外或国内未命中时显示国家/地区名；地理定位完全失败才回退到 EDNS 线路名。
- 解析用「多 DoH 源轮询 + 失败换源重试 + 连续失败线性退避」，缓解单源被限速；解析结果按「域名+类型+线路+模式+UA+DoH 源摘要」缓存（key 带版本号 `doh:v4:`），切换 `doh`/`dohs`、`httpecs` 或 `dohua` 会重新解析。
- 输入节点不会被原地修改；异常路径也会剥离 `_domain` / `_resolved_ips`，不会把内部字段带进订阅。
- 解析和地理定位都做了并发限制，避免一次性打爆接口。
- 若以 `mode=link`（远程链接）方式引入本脚本，可在链接末尾加 `#noCache`，让 Sub-Store 每次都重新拉取脚本内容、不吃脚本下载缓存。
- 裂变会让节点数量成倍增长，注意控制订阅体积。
