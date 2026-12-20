# 入口落地检测

把两份「入口 & 落地 检测」处理配置（`source/entrance-geo-test-http-meta*.json`）脚本化成一个 `script.js`：用 Sub-Store 官方脚本 API `ProxyUtils.process` 在脚本里跑完整条处理链，效果与导入 JSON 配置一致，但可以托管到 GitHub、在脚本操作里直接贴链接。

默认 `internal=auto`——**有本地 GeoIP 库就用本地库，缺库自动回退在线 ip-api**，不用手动选。

## 用途

一次跑完 11 步处理链，输出按「入口 ➮ 落地」改好名、排好序的节点：

| # | 步骤 | 作用 |
| --- | --- | --- |
| 1 | 快速设置 | `udp` / `tfo` / `skip-cert-verify` 置 `ENABLED` |
| 2 | 正则筛选 | 丢掉 `#` / `//` 开头的注释行 |
| 3 | 域名解析 | 解析 IPv4（默认 `Custom` 多厂商 DoH，可用 `#dns4` 换） |
| 4 | 域名解析 | 解析 IPv6，`filter=IPOnly` 只留已成 IP 的节点（可用 `#filter6=disabled` 改为不过滤） |
| 5 | 去重 | 按 `server+port+type` 去重，清掉 `_geo` / `_entrance` |
| 6 | 落地检测 | xream `http_meta_geo.js`，经 http-meta 查出口 IP 归属 → `_geo` |
| 7 | 入口检测 | xream `entrance.js`，查节点服务器 IP 归属 → `_entrance` |
| 8 | 脚本筛选 | 保留所有节点（解析失败或检测失败的也保留） |
| 9 | 重命名 | `🇺🇸 运营商 ➮ 🇯🇵 运营商 [类型]`，入口=落地时只留落地 |
| 10 | 排序 | 按名称升序 |
| 11 | 重名加角标 | 重名节点追加 `⁰¹²³⁴⁵⁶⁷⁸⁹` 上标 |

**入口** = 节点服务器本身的 IP 归属；**落地** = 经节点转发后出口 IP 的归属。两者不同说明有中转。

## 参数

配置在脚本顶部 `CONFIG`，用脚本链接 `#` 后的键值覆盖。

| 键 | 默认值 | 示例 | 说明 |
| --- | --- | --- | --- |
| `internal` | `auto` | `#internal` / `#internal=false` | 归属地数据源。`auto` 优先本地 GeoIP 库、缺库自动回退在线；`true` 强制本地；`false` 强制在线 IP 库（ip-api.com） |
| `dns4` | `Custom` | `#dns4=Google` | 步骤 3（IPv4 解析）的 DNS 提供方 |
| `dns6` | `Custom` | `#dns6=Cloudflare` | 步骤 4（IPv6 解析）的 DNS 提供方 |
| `dnsUrl` | 多厂商 DoH（国内源置前） | `#dnsUrl=https://dns.alidns.com/dns-query` | `provider=Custom` 时的 DNS 地址，多个用换行分隔（`%0A`） |
| `filter6` | `IPOnly` | `#filter6=disabled` | 步骤 4（IPv6 解析）的过滤模式：`IPOnly` 只留已成 IP 的节点（对齐源 JSON）；`disabled` 保留解析失败的域名节点 |
| `http_meta_host` | `127.0.0.1` | `#http_meta_host=192.168.1.100` | http-meta 服务地址 |
| `http_meta_port` | `9876` | `#http_meta_port=9999` | http-meta 服务端口 |
| `restore_domain` | `true` | `#restore_domain=false` | 输出前把 `server` 还原成原始域名（解析成功的节点 `server` 会被替换成 IP，原域名保存在 `_domain`） |
| `retries` | `1` | `#retries=2` | 每个检测请求的重试次数 |
| `timeout` | `1999` | `#timeout=3000` | 每个检测请求的超时（毫秒） |

可选 DNS 提供方：`Ali`（223.6.6.6）/ `Tencent`（119.28.28.28）/ `Google` / `Cloudflare` / `Custom` / `IP-API`。

> **DNS 默认值与源 JSON 不同，这是有意改动。** 源 JSON 用 `Google` + `Cloudflare` 且 `filter=IPOnly`，两者在国内可能不通；解析失败不会报错（只打日志），但步骤 4 的 `filter=IPOnly` 会把仍是域名的节点**静默丢掉**，表现为订阅里节点莫名减少。故默认改为 `Custom` + 多厂商 DoH（国内源置前）并发查询。要还原源 JSON 的 DNS 行为：`#dns4=Google&dns6=Cloudflare`；若既要源 DNS 又想保留解析失败的节点，再加 `#filter6=disabled`。
>
> 注意 `IP-API` 不支持解析 IPv6，设 `dns6=IP-API` 会被脚本提前拦下报错——Sub-Store 原生行为是直接抛错导致整链失败。

`internal` 会同时改变三处：落地/入口两个脚本的 `internal` 参数、以及重命名取的字段（在线库用 `country`/`isp`，GeoIP 库用 `countryCode`/`aso`）。

`auto` 的探测逻辑：代理 App 版有 `$utils.geoip`/`$utils.ipaso` 即认为可用；Node.js 版构造 `ProxyUtils.MMDB()` 并用 `8.8.8.8` / `114.114.114.114` / `223.5.5.5` 轮询试查 country + asn，任一命中两者才算可用（文件缺失会抛错，被 catch 后回退在线）。实际走了哪套数据源会打进日志：`归属地数据源 = 本地 GeoIP 库 / 在线 IP 库`。

## 匹配规则 / 行为

- **存活条件**：**保留所有节点**（步骤 8 不过滤）。解析失败或两侧检测都失败的节点也保留，按单边信息或原名输出。
- **去重键**：`server` + `port` + `type` 三者全同视为重复，只留第一条。
- **`filter=IPOnly`**：步骤 4 之后仍不是 IP 的域名节点会被丢掉（解析失败、或标了 `_no-resolve`）。**解析失败不会报错**，所以 DNS 选不通的提供方会让域名节点静默消失——见上方 DNS 说明；需要保留这些节点时用 `#filter6=disabled`。
- **重名判定**：步骤 11 按**改名后**的 `name` 判重，追加上标且不加连接符（`link` 为空）。
- **未命中不改写**：解析不到、检测失败的节点保留原名（或按可得单边信息命名），不会被筛掉。
- **AnyTLS 字段规范化**：检测前自动把 AnyTLS 节点的 `idle-session-check-interval` / `idle-session-timeout` / `min-idle-session` 从带单位字符串（如 `30s`）转成整数秒；非法值会被删掉。避免 http-meta 内嵌的 mihomo 因配置解析失败而整体不启动，导致落地检测全部失败。只改副本，不改传入节点。
- **失败缓存**：落地检测请求带 `disable_failed_cache`，成功的检测结果仍会复用缓存，失败节点下次会重新探测，不会把一次失败永久锁死。

### 降级策略（重要）

脚本分三段执行（预处理 → 检测 → 后处理），中间统计检测成功率，**任何一边全失败都不会输出空订阅**：

| 场景 | 行为 | 日志 |
| --- | --- | --- |
| http-meta 不可达 | 跳过落地检测，只用入口信息改名 | `http-meta 不可达（127.0.0.1:9876）…` |
| 本地 GeoIP 库不可用 | 跳过入口检测，只用落地信息改名 | `MMDB 不可用（…），回退在线库` |
| 两边都失败 | 跳过改名，返回原节点 | `入口与落地检测全部失败…` |
| 单边部分失败 | 保留节点，按单边信息命名 | `检测结果 —— 落地 X/Y，入口 Z/W` |

降级时节点名只有单边信息（如 `🇺🇸 ISP-1 [ss]`，没有 `➮`），便于识别。

> **为什么需要降级**：Sub-Store 的 `ApplyOperator` 会捕获脚本异常并回退到 `nodeFunc`（快捷脚本形式），而本脚本的 `async function operator` 在那种包装下**只是被声明、从不被调用**，结果原样返回节点——日志里只有一行 error，输出看起来完全正常。所以检测失败不能靠抛错表达，只能靠计数 + 降级。

### 运行前提

1. **只适用于 Node.js / Docker 版**。步骤 6 的 `http_meta_geo.js` 会连本地 http-meta，而且它的 `/start` 调用没有 try/catch——App 版（Surge/Loon）没有 http-meta，整条链会直接报错。App 版请用 xream 的 [`geo.js`](https://zhetengsha.eu.org/blog/posts/1269)（经代理发请求，无需 http-meta），那是另一条链。
2. **需要本地跑 [http-meta](https://github.com/xream/http-meta)**，默认 `127.0.0.1:9876`。Docker 版用带 `http-meta` tag 的镜像（`xream/sub-store:http-meta`）即内置，端口默认无需配置。**如果日志出现 `http-meta 不可达`，说明它没在运行**——脚本会降级为只用入口信息，不会输出空订阅，但落地信息会缺失。
3. **用本地 GeoIP 库时**：Node.js 版设 `SUB_STORE_MMDB_COUNTRY_PATH` / `SUB_STORE_MMDB_ASN_PATH`（country 和 asn **两个都要**，否则重名改名会缺字段）；代理 App 版需 `$utils.geoip` / `$utils.ipaso`（Surge、Loon build ≥ 692）。
4. **Node.js 版需设置 `SUB_STORE_FRONTEND_BACKEND_PATH`**，否则脚本操作不生效（Sub-Store 通用要求）。
5. 两个检测脚本都会发外部请求，节点多时较慢；已开 `cache`，可在前端配缓存 TTL，或用定时同步（`SUB_STORE_BACKEND_SYNC_CRON`）预热缓存，避免白天手动拉取超时。

### 日志

脚本用 `[SCOPE]` 前缀输出日志，便于在 Sub-Store 日志页筛选：

```
[SCOPE] INFO: 归属地数据源 = 本地 GeoIP 库（internal=auto）
[SCOPE] INFO: 检测结果 —— 落地 12/12，入口 12/12
```

异常时会有 `[SCOPE] ERROR:` 说明原因和修复方向。

## 脚本位置

[script.js](./script.js)

用法：订阅 → **节点操作** → **脚本操作** → 填本文件的 raw 链接，可带 `#` 参数。

```
# 默认：优先本地 GeoIP 库（缺库自动回退），DNS 走 Custom 多厂商 DoH（国内源置前）
https://raw.githubusercontent.com/nggezi/Sub-Store-Scripts/main/scripts/入口落地检测/script.js

# 强制本地 GeoIP 库
https://raw.githubusercontent.com/nggezi/Sub-Store-Scripts/main/scripts/入口落地检测/script.js#internal

# 强制在线 IP 库（ip-api.com）
https://raw.githubusercontent.com/nggezi/Sub-Store-Scripts/main/scripts/入口落地检测/script.js#internal=false

# 换 DNS（例：还原源 JSON 的 Google + Cloudflare）
.../script.js#dns4=Google&dns6=Cloudflare

# 用自定义 DoH
.../script.js#dns4=Custom&dnsUrl=https://dns.alidns.com/dns-query
```

`source/` 目录下的 `entrance-geo-test-http-meta.json` 与 `entrance-geo-test-http-meta-internal-geoip.json` 是本脚本的源配置，需要导入式用法时仍可直接导入 Sub-Store。
