# EchoHAR

**找出为什么一个接口请求了三次，再用第二份抓包核对修复效果。**

把浏览器导出的 HAR 或 Playwright 录制的 `.har.zip` 拖进离线网页，就能沿时间线查看重复请求和已记录的调用位置。修改代码后再录一次，即可对比同一操作的请求次数、重叠数和传输量。结果可以复制成隐藏网址的 Markdown，也可以交给 CI 自动检查。

[离线工具 HTML 文件](index.html) · [English](README.md) · [运行能复现问题的商城](examples/live/README.md)

**可以复核的真实案例。** 在 React 18 开发严格模式下，Refine 4.58.0 加载列表发出一次 GET，5.0.6 在同样的操作中发出两次，两边都显示了同一篇文章。在 **Compare** 点 **Replay Refine #7132**，再勾选 **Ignore traceparent**，即可查看带追踪头的实录里新增的那次重叠。[四份实录和上游修复](examples/refine-7132/README.md) · [从两个框架版本重新录制](examples/refine-7132/README.md#record-fresh-captures-with-refine)

![Refine 实录对比：同一次列表加载，4.58.0 发送一条请求，5.0.6 发送两条相互重叠的请求。](docs/comparison.png)

<details>
<summary>看九秒钟的实际操作</summary>

![选择 Refine 实录，忽略追踪头，打开受影响的接口查看原始的两次请求。](docs/refine-replay.gif)

</details>

## 半分钟看一次修复前后对比

双击仓库根目录的 `index.html`，点 **Compare**。在 GitHub 上可以进入该文件，点 **Download raw file** 下载后打开。内置的两份示例记录了同一商城操作。

| 商城示例 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 推荐接口调用 | 3 次 | 1 次 |
| 与此前请求重叠的调用 | 2 次 | 0 次 |
| 该接口重复调用的已知传输量 | 160 KiB | 0 B |

购物车接口仍有重叠，所以全页重叠数从 3 次降到 1 次。点对比表里的接口，可以查看原始请求时间线和已记录的调用位置，也可以在详情中切换修改前后的抓包。录制自己的操作时，保持前后步骤一致，分别载入 **Before** 和 **After**。某个有重复的接口只在一份抓包里出现时，表格会标明在哪一侧观察到了它。页面功能是否正常，需要核对实际操作结果。

仓库还附带一个可以自己抓包的小商城。运行 `node examples/live/server.mjs`，打开终端给出的本机地址，以两种策略各点一次 **Load product**。三个组件都会显示相同的商品名、价格和库存，共用进行中的请求后，商品接口从三次 GET 减到一次。[复现步骤](examples/live/README.md)

## 用自带示例试一次

1. 点 **Inspect**，可以看到已载入的模拟商城网络记录。
2. 点推荐接口 `/api/recommendations`。第一条请求持续 **450 毫秒**，另外两条分别在第 **25** 和 **75 毫秒**发出。两次重复请求共传输 **160 KiB**。查看发起位置，可以看到第一条调用来自 `product-grid.js:48`，后面两条都来自 `product-card.js:72`。
3. 点 `/api/config`。第二次读取发生在 **2.46 秒**后，命中内存缓存，传输 **0 B**。把 **Repeat window** 调到 **1 second**，这两次读取就会分到不同的时间段，该组随即消失。

分析自己的页面时，在浏览器开发者工具的 Network 面板录下一个操作，导出 HAR 后拖入页面。**Copy report** 可以复制整份分析，以组编号代替网址。[Chrome 官方 HAR 导出说明](https://developer.chrome.com/docs/devtools/network/reference#save-as-har)

## 命令行和 CI

仓库根目录带有可复用的 [GitHub Action](action.yml)。使用相同的测试数据，在基线与待审版本分别运行同一个浏览器测试，核对两次页面结果。默认按完整站点来源匹配。使用 Playwright 时，给两次浏览器上下文设置不同的 `recordHar.path`，关闭上下文后文件才会写完。[可运行的录制示例](qa/browser/run.mjs)

如果测试已经录出了 Playwright 的 `.har.zip`，直接将两份压缩包传给 CLI、离线网页或 Action 即可。工具只展开其中唯一的 `.har` 文件，响应附件保留在压缩包中。支持普通 ZIP 里直接存储或使用 Deflate 压缩的 HAR，单个 HAR 解压上限为 128 MiB。其他格式可手动解压所需的 HAR 后打开。[Playwright 录制说明](https://playwright.dev/docs/mock#recording-a-har-file)

```sh
node bin/echohar.mjs --compare before.har.zip after.har.zip --fail-on-regression
```

以下写法适用于已检出 EchoHAR 的工作目录。如果在应用仓库的 `.ci/echohar` 内放了一份工具，可写成 `uses: ./.ci/echohar`。工具公开发布后，也可直接引用其仓库与具体提交。

```yaml
- name: Check repeated network calls
  id: echohar
  uses: ./
  with:
    before: captures/before.har
    after: captures/after.har
    window_ms: '5000'
    ignore_traceparent: 'false'
```

步骤会输出 `verdict` 和 `exit_code`。只有 `clear` 会通过，`regression`、`inconclusive` 和 `error` 会让这一步失败。无需安装项目依赖，也不需要仓库写权限。希望分享交互演示时，可将根目录 HTML 作为静态页面，在站点地址后加上 `#refine` 直达实录。[GitHub Pages 配置说明](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

### 两次本地测试分配到了不同端口

售票示例的两个服务器分别使用系统分配的端口，两次页面都显示 **2 balcony tickets**。在 **Compare** 中载入[修改前 ZIP](examples/local-ports/before.har.zip) 和[修改后 ZIP](examples/local-ports/after.har.zip)。默认比较会提示没有重合资源。确认这是同一服务的两次运行后，勾选 **Pair local ports**，点开余票接口，可以看到 GET 从 1 次增至 3 次，多出了两次重叠。[服务端收据](examples/local-ports/receipts.json)

```sh
node bin/echohar.mjs --compare examples/local-ports/before.har.zip examples/local-ports/after.har.zip --pair-local-ports --fail-on-regression
```

这条命令预期返回 **1**。在 Action 中使用 `pair_local_ports: 'true'` 有相同效果。只有每份抓包各含一个 HTTP(S) 回环来源、协议和主机名一致、端口不同时，才可启用。浏览器随端口变化的 Host、authority、Origin 和 Referer 字段可参与配对。响应通过 `Vary` 指明依赖这些字段时，对应路径保留原端口。凭证、查询值、自定义请求头及第三方请求均保留原有匹配规则。安装下文的浏览器测试依赖后，运行 `node qa/browser/local-ports.mjs` 可自行重录。[录制脚本](qa/browser/local-ports.mjs)

### 命令行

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

退出码 **0** 表示命令成功，**2** 表示输入或参数有误。启用检查后，单份记录中观察到重叠，或双份记录中可对比的资源出现更多重复或重叠，均返回 **1**。**3** 表示证据不足，例如缺少有效观测、耗时缺失、追踪头导致分组存在歧义或前后覆盖情况不同。明确观察到的问题优先返回 **1**。两种检查都会输出报告。[工作流示例](.github/workflows/ci.yml)

## 怎样理解这些数字

| 指标 | 计算方式 |
| --- | --- |
| 重复组 | 请求的方法、完整 URL、可用的页面标识，以及记录中的请求头和 Cookie 均匹配，且相邻两条请求开始时间的差值在窗口内。默认窗口为 5 秒。 |
| 在途重叠 | 发出后一次请求时，同组至少一条更早请求仍在执行。每条后续请求最多计一次。缺少耗时的数据会影响可确认的重叠数。 |
| 重复传输量 | 只合计各组第二条及后续请求已知的 `response._transferSize`。明确记录的 0 B 会作为零处理，缺失的大小会单独计数。 |
| 缓存标记 | 来自内存或磁盘缓存标记，或 HTTP 304 重新验证。304 仍可能产生网络流量。 |

比较时会保留查询参数的顺序和值，忽略 URL 的片段。分析范围为 HTTP(S) 的 GET 和 HEAD。带请求体以及缺乏可用标识或开始时间的记录会跳过。默认优先展示已知重复传输量最大的组。

跨抓包对比时，先在每份记录内部确认重复，再按方法、来源和路径展示。每条路径下还会核对完整 URL、已记录的 Cookie、请求头与响应 `Vary`。对于同一个请求签名，工具汇总所有响应通过 `Vary` 声明的字段。仅改变声明出现的先后顺序，比较结果相同。跨抓包匹配资源时会排除未受 `Vary` 保护的 `traceparent`。轮换自定义 API 密钥、改变签名 URL 或更换浏览器，都可能使覆盖不同。若某项资源只在其中一次获得 HTTP 2xx 或 304，也会标为覆盖变化。不同资源的增减相互抵消时仍会显示混合变化。若共同资源已有明确增加，同一路径下其他资源的覆盖变化也不会掩盖它。

缺失耗时可能导致重叠次数只能给出范围；如果上界仍足以排除增加，会标为 **No increase**。只有重复请求的大小都已知时才计算字节差值。两份记录只有相同路径、完全没有可比资源时，检查返回证据不足。私有匹配值会从默认报告中省略。页面功能仍要单独验证。

有些录制器会给多个请求记下完全相同的开始时间。如果它们的先后顺序影响重叠数，报告会给出范围。若几个请求都可能是首条、传输量又不同，报告会标明重复传输量的下界。仅改变追踪配置也可能让严格模式下的前后关系无法确定。**Incomplete input** 表示漏读的记录足以解释表面上的变化，可以查看已读请求或重新录制。启用回归检查时，请提供两次录制各自的文件，即便两份内容恰好逐字节一致。

如果 HAR 包含 Chrome 的请求发起信息，详情会显示源码文件和行号。轮询、重试和缓存重新验证都可能产生合理的重复，可以结合发起位置判断原因。如果相邻请求仅因 `traceparent` 不同而分开，严格模式会提示复查。勾选 **Ignore traceparent** 或使用 CLI 的 `--ignore-traceparent` 可以合并比较，遇到 `Vary: traceparent` 或 `Vary: *` 时仍保留差异。认证信息、Cookie 和其他请求头仍参与匹配。

## 本机显示与分享

请求头值两端的 HTTP 空格和制表符不影响匹配。每份导出文件可以独立命名页面。如果部分请求记录了页面标识，或抓包声明了多个页面，缺少页面标识的请求仍计入总流量，但无法据此确认重复。报告会提示哪些比较受到影响，其他资源上证据完整的增加仍能触发回归检查。如果所有请求均无页面标识，且抓包也没有声明多个页面，工具按一个可观察范围处理。响应状态缺失时，也可能无法确认该资源是否获得过成功响应。

本机页面会显示主机名、路径和可用的调用位置。默认导出的 Markdown 和 JSON 只用组编号标识接口，保留次数和传输统计。JSON 还包含相对时间、状态码和缓存标记。报告会省略网址、文件名、源码位置、绝对时间、请求头、Cookie 和正文。命令行显式传入 `--include-endpoints` 会输出接口的主机名和路径，分享前请核对其中的内容。

## 开发

```sh
npm test
npm run build
```

浏览器和 CLI 复用[同一个分析函数](src/analyze.mjs)。修改 [web/](web/) 中的界面源码后，执行构建命令即可生成新的根目录 HTML。内置的[商城示例](examples/storefront.har)全部由模拟数据生成。

可选的 [Chromium 验收脚本](qa/browser/run.mjs)会启动本机商城、录制两份 HAR，再核对页面商品信息、服务端请求次数、CLI 退出码和离线对比界面。在 `qa/browser` 目录依次运行 `npm ci`、`npx --no-install playwright-core install chromium` 和 `npm run check` 即可复现。已有 Chrome 时可以设置环境变量 `ECHOHAR_CHROME` 指向其可执行文件。

[MIT 许可证](LICENSE)
