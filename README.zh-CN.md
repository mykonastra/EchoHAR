# EchoHAR

**页面只打开了一次，为什么同一个接口发了三次请求？**

把浏览器导出的 HAR 文件拖进 EchoHAR，就能沿着时间线看出哪些请求同时在途、哪些是稍后重试或再次读取。整个工具装在一个 HTML 文件里，双击即可在本机分析。检查结果可以复制成 Markdown，贴到 Issue 或 PR 里。

[打开离线工具](index.html) · [English](README.md) · [下载示例 HAR](examples/storefront.har)

![EchoHAR 的重复请求列表和推荐接口的三条重叠请求时间线](docs/inspector.png)

## 用自带示例试一次

1. 双击仓库根目录的 `index.html`。在 GitHub 上可以进入该文件，点 **Download raw file** 下载后打开。首次打开会自动加载模拟商城的网络记录。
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

# 输出 JSON，方便脚本读取
node bin/echohar.mjs capture.har --format json
```

退出码 **0** 表示分析成功，**1** 表示触发重叠检查，**2** 表示参数或输入有误。触发检查时仍会输出报告。文件名写作 `-` 时从标准输入读取数据，用 `--help` 查看完整选项。

## 怎样理解这些数字

| 指标 | 计算方式 |
| --- | --- |
| 重复组 | 请求的方法、完整 URL、可用的页面标识，以及记录中的请求头和 Cookie 均匹配，且相邻两条请求开始时间的差值在窗口内。默认窗口为 5 秒。 |
| 在途重叠 | 发出后一次请求时，同组至少一条更早请求仍在执行。每条后续请求最多计一次。缺少耗时的数据会影响可确认的重叠数。 |
| 重复传输量 | 只合计各组第二条及后续请求已知的 `response._transferSize`。明确记录的 0 B 会作为零处理，缺失的大小会单独计数。 |
| 缓存标记 | 来自内存或磁盘缓存标记，或 HTTP 304 重新验证。304 仍可能产生网络流量。 |

比较时会保留查询参数的顺序和值，忽略 URL 的片段。分析范围为 HTTP(S) 的 GET 和 HEAD。带请求体以及缺乏可用标识或开始时间的记录会跳过。默认优先展示已知重复传输量最大的组。

如果 HAR 包含 Chrome 的请求发起信息，详情会显示相关源码文件和行号。轮询、重试和缓存重新验证都可能产生合理的重复，可以结合发起位置判断原因。浏览器脱敏导出时可能省略凭据，每次变化的跟踪请求头也可能让相似调用被拆到不同组。

## 本机显示与分享

本机页面会显示主机名、路径和可用的调用位置。默认导出的 Markdown 和 JSON 只用组编号标识接口，保留次数和传输统计。JSON 还包含相对时间、状态码和缓存标记。报告会省略网址、文件名、源码位置、绝对时间、请求头、Cookie 和正文。命令行显式传入 `--include-endpoints` 会输出接口的主机名和路径，分享前请核对其中的内容。

## 开发

```sh
npm test
npm run build
```

浏览器和 CLI 复用[同一个分析函数](src/analyze.mjs)。修改 [web/](web/) 中的界面源码后，执行构建命令即可生成新的根目录 HTML。内置的[商城示例](examples/storefront.har)全部由模拟数据生成。

[MIT 许可证](LICENSE)
