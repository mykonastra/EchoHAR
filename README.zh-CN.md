# EchoHAR

**找出为什么一个接口请求了三次，再用第二份抓包核对修复效果。**

把浏览器导出的 HAR 文件拖进 EchoHAR，沿时间线查看重复请求和代码调用位置。修改代码后再录一次，就可以对比同一操作的请求次数、重叠数和传输量。工具装在一个 HTML 文件里，双击即可在本机分析，结果可以复制为隐藏网址的 Markdown。

[打开离线工具](index.html) · [English](README.md) · [运行能复现问题的商城](examples/live/README.md)

**可以复核的真实案例。** 在 React 18 开发严格模式下，Refine 4.58.0 加载列表发出一次 GET，5.0.6 在同样的操作中发出两次，两边都显示了同一篇文章。仓库附有独立录制的四份抓包，包含普通请求和带追踪头的请求。[Refine #7132 复现记录和抓包](examples/refine-7132/README.md)

![修复前后的商城抓包对比。推荐接口从三次调用减为一次，购物车和配置接口的统计保持一致。](docs/comparison.png)

## 半分钟看一次修复前后对比

双击仓库根目录的 `index.html`，点 **Compare**。在 GitHub 上可以进入该文件，点 **Download raw file** 下载后打开。内置的两份示例记录了同一商城操作。

| 商城示例 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 推荐接口调用 | 3 次 | 1 次 |
| 与此前请求重叠的调用 | 2 次 | 0 次 |
| 该接口重复调用的已知传输量 | 160 KiB | 0 B |

购物车接口仍有重叠，所以全页重叠数从 3 次降到 1 次。录制自己的操作时，保持前后步骤一致，分别载入 **Before** 和 **After**。某个有重复的接口只在一份抓包里出现时，表格会标明只在哪一侧观察到了它。页面功能是否正常，需要核对实际操作结果。

仓库还附带一个可以自己抓包的小商城。运行 `node examples/live/server.mjs`，打开终端给出的本机地址，以两种策略各点一次 **Load product**。三个组件都会显示相同的商品名、价格和库存，共用进行中的请求后，商品接口从三次 GET 减到一次。[复现步骤](examples/live/README.md)

## 用自带示例试一次

1. 点 **Inspect**，可以看到已载入的模拟商城网络记录。
2. 点推荐接口 `/api/recommendations`。第一条请求持续 **450 毫秒**，另外两条分别在第 **25** 和 **75 毫秒**发出。两次重复请求共传输 **160 KiB**。查看发起位置，可以看到第一条调用来自 `product-grid.js:48`，后面两条都来自 `product-card.js:72`。
3. 点 `/api/config`。第二次读取发生在 **2.46 秒**后，命中内存缓存，传输 **0 B**。把 **Repeat window** 调到 **1 second**，这两次读取就会分到不同的时间段，该组随即消失。

分析自己的页面时，在浏览器开发者工具的 Network 面板录下一个操作，导出 HAR 后拖入页面。**Copy report** 可以复制整份分析，以组编号代替网址。[Chrome 官方 HAR 导出说明](https://developer.chrome.com/docs/devtools/network/reference#save-as-har)

## 命令行和 CI

使用 Node.js 22 或更高版本，在仓库目录运行。所有命令均可直接执行，无需安装第三方包。

```sh
# 运行内置示例
node bin/echohar.mjs --demo

# 把分析结果保存为 Markdown
node bin/echohar.mjs examples/storefront.har > report.md

# 在受控的测试流程中，发现重叠请求时返回退出码 1
node bin/echohar.mjs capture.har --window-ms 1000 --fail-on-overlap

# 检查同一个接口在两份记录中的重复或重叠次数是否上升
node bin/echohar.mjs --compare examples/storefront.har examples/storefront.after.har --fail-on-regression

# 输出 JSON，方便脚本读取
node bin/echohar.mjs capture.har --format json
```

退出码 **0** 表示命令成功，**2** 表示输入或参数有误。启用检查后，单份记录中观察到重叠，或双份记录中可对比接口的重复或重叠增加，均返回 **1**。**3** 表示证据不足，例如追踪头导致分组存在歧义、两边缺少共同接口，或有重复的接口前后覆盖情况不同。明确观察到的问题优先返回 **1**。两种检查都会输出报告。[GitHub Actions 用法](.github/workflows/ci.yml)

## 怎样理解这些数字

| 指标 | 计算方式 |
| --- | --- |
| 重复组 | 请求的方法、完整 URL、可用的页面标识，以及记录中的请求头和 Cookie 均匹配，且相邻两条请求开始时间的差值在窗口内。默认窗口为 5 秒。 |
| 在途重叠 | 发出后一次请求时，同组至少一条更早请求仍在执行。每条后续请求最多计一次。缺少耗时的数据会影响可确认的重叠数。 |
| 重复传输量 | 只合计各组第二条及后续请求已知的 `response._transferSize`。明确记录的 0 B 会作为零处理，缺失的大小会单独计数。 |
| 缓存标记 | 来自内存或磁盘缓存标记，或 HTTP 304 重新验证。304 仍可能产生网络流量。 |

比较时会保留查询参数的顺序和值，忽略 URL 的片段。分析范围为 HTTP(S) 的 GET 和 HEAD。带请求体以及缺乏可用标识或开始时间的记录会跳过。默认优先展示已知重复传输量最大的组。

跨抓包对比时，先在每份记录内部确认重复，再按请求方法、来源和路径汇总。有重复的接口只有在前后访问的完整 URL 集合一致、每个 URL 获得成功响应（HTTP 2xx 或 304）的情况也一致时，才计算差值。查询参数从英文变成法文，或原来成功的请求只剩一次 500 响应，都会标为 **Coverage changed**。报告中会隐藏查询值。页面功能仍要单独验证。

如果 HAR 包含 Chrome 的请求发起信息，详情会显示源码文件和行号。轮询、重试和缓存重新验证都可能产生合理的重复，可以结合发起位置判断原因。如果相邻请求仅因 `traceparent` 不同而分开，严格模式会提示复查。勾选 **Ignore traceparent** 或使用 CLI 的 `--ignore-traceparent` 可以合并比较，遇到 `Vary: traceparent` 或 `Vary: *` 时仍保留差异。认证信息、Cookie 和其他请求头仍参与匹配。

## 本机显示与分享

本机页面会显示主机名、路径和可用的调用位置。默认导出的 Markdown 和 JSON 只用组编号标识接口，保留次数和传输统计。JSON 还包含相对时间、状态码和缓存标记。报告会省略网址、文件名、源码位置、绝对时间、请求头、Cookie 和正文。命令行显式传入 `--include-endpoints` 会输出接口的主机名和路径，分享前请核对其中的内容。

## 开发

```sh
npm test
npm run build
```

浏览器和 CLI 复用[同一个分析函数](src/analyze.mjs)。修改 [web/](web/) 中的界面源码后，执行构建命令即可生成新的根目录 HTML。内置的[商城示例](examples/storefront.har)全部由模拟数据生成。

可选的 [Chromium 验收脚本](qa/browser/run.mjs)会启动本机商城、录制两份 HAR，再核对页面商品信息、服务端请求次数、CLI 退出码和离线对比界面。在 `qa/browser` 目录依次运行 `npm ci`、`npx --no-install playwright-core install chromium` 和 `npm run check` 即可复现。已有 Chrome 时可以设置环境变量 `ECHOHAR_CHROME` 指向其可执行文件。

[MIT 许可证](LICENSE)
