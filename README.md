# Stillpoint

简体中文 · [English](https://github.com/Lubin-Github/stillpoint/blob/main/README.en.md)

[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/lubin-github/stillpoint)

![Stillpoint — 面向 DeepSeek Harness 的活动感知工作区锁屏与托管插件加密隔离封面](assets/cover.png)

**Stillpoint**（npm 包名：`stillpoint`）是面向 **DeepSeek Harness（DSH）** Desktop 与 Web 的**活动感知工作区锁屏与托管插件加密卸载插件**。它支持按周预设或五段式 Cron 定时锁屏与手动锁屏：计划时间到达时先等待界面空闲（90 秒无点击、键入或滚动，或窗口切入后台），并在锁屏期间让 DSH 跟踪的活动 Agent 和后台作业平稳跑完，任务全部结束后再自动卸载托管的 Host 插件；支持从符合下述限制的本机 JavaScript 插件目录导入，或导入自包含 `.cjs` 文件。插件名称、打包源码、配置与 SMTP 授权码使用 **Argon2id + AES-256-GCM** 加密存储，解锁需同时通过**主密码 + 六位邮箱动态验证码（Email OTP）**双重校验。

## 适用场景与方案对比

当你需要在离开工位、下班后或共享终端环境中保护 DeepSeek Harness 工作区，同时不希望粗暴中断正在执行的长耗时 Agent 任务时，Stillpoint 填补了系统锁屏与普通前端密码遮罩之间的空白：

| 对比维度 | 操作系统锁屏 | 普通 Web 登录网关 / 前端遮罩 | Stillpoint（本插件） |
| --- | --- | --- | --- |
| **适用层次** | 整机桌面会话 | 浏览器 HTTP / WebSocket 入口 | DSH 应用内锁屏（`shell.overlay`）+ Cordis 托管插件生命周期 |
| **前台活动感知** | 按整机键鼠空闲计时 | 通常无活动感知 | 仅在 DSH 切入后台或连续 90 秒无交互后触发定时锁屏 |
| **长耗时 Agent / 后台任务** | 休眠可能中断任务 | 拦截请求但插件常驻内存 | **平稳收尾**：锁屏先挡住界面，等已登记的 Agent 与后台作业跑完再卸载托管插件 |
| **托管插件生命周期** | 磁盘文件保持原样 | 插件源码与状态常驻加载 | 导入的 Host 代码和配置加密入库，解锁后内存编译运行；手动锁定立即卸载，定时锁定等待任务收尾后卸载 |
| **解锁认证因素** | 系统口令 / 生物识别 | 单一口令或会话 Cookie | 主密码（≥12 字符）+ 一次性六位邮件验证码（支持 QQ 邮箱预设与自定义 SMTP） |

## 核心能力与技术规格

| 模块 | 实际实现规格 |
| --- | --- |
| **包名与运行环境** | npm：`stillpoint`（`v1.0.15`）· Node.js `>=22` · DSH Desktop / Web `^0.2.2-rc.5`、`^0.3.0-rc.1` 或 `^0.4.0-rc.1` |
| **触发方式** | 手动立即锁定、按周预设（默认周一至周五 `18:00` `Asia/Shanghai`，初始关闭）、五段式 Cron 表达式、Host 重启默认锁定及停机到期补锁 |
| **活动与任务检测** | 25 秒前端活动租约、90 秒前台交互缓冲、5 秒轮询检查；自动识别运行中的 DSH Agent 与 `running` / `stopping` 后台作业 |
| **密钥派生与加密** | 独立 Worker 执行 Argon2id（`64 MiB` 内存、3 次迭代、并行度 1）；AES-256-GCM 分离派生密钥加密托管插件名称、源码、配置与 SMTP 授权码 |
| **邮件验证码（OTP）** | 6 位数字验证码（HMAC-SHA256 校验，10 分钟有效，单次有效）；连续 5 次输错冷却 5 分钟；发信限流最短间隔 60 秒、每小时最多 5 封 |
| **托管插件规格** | Host 本机目录的已构建 JavaScript/JSON、相对导入及目录内已准备好的纯 JavaScript 依赖，内存打包；兼容自包含 `.cjs`。代码上限 `8 MiB`，含配置和元数据的加密前 source 封装上限 `10 MiB`，JSON 配置上限 `256 KiB`；库内总密文上限 `32 MiB`，最多 128 条 |
| **导入与运行限制** | 导入最多读取 4096 个文件 / `32 MiB`；不执行 bundle patch、不安装依赖、不执行包脚本、不修改原包。运行时不写明文临时文件，托管模块不入 `require.cache`；仅支持 Host，详见下文 |
| **锁定审计日志** | 独立 `dsh_lock_gate_audit` 存储域，记录最近 15 天 / 最多 500 条锁定、卸载、解锁与异常事件（不含口令、授权码或验证码） |

## 安装

DSH `0.3.0-rc.1` 与 `0.4.0-rc.1` 请使用 Stillpoint `1.0.15` 或更新版本。升级时沿用原有加密数据，无需重设主密码或重新配置邮箱。重新加载后如出现锁屏，请用原主密码和新邮件验证码解锁。

### 通过命令行或 npm 安装

```sh
dsh plugin --profile web add stillpoint
```

Desktop 配置可将 `--profile web` 替换为 `--profile desktop`。若新发布的 npm 版本处于 24 小时冷却窗口或尚未同步，可直接从 GitHub Release 安装预打包包：

```sh
dsh plugin --profile web add https://github.com/Lubin-Github/stillpoint/releases/download/v1.0.15/stillpoint-1.0.15.tgz
```

安装应用后刷新界面，打开 **设置 → Stillpoint**，或从首次启动提示进入配置。SMTP 测试通过前，手动锁定与定时锁定均不可用。

### 通过 DSH「发现」安装

1. 打开 **插件 → 实验性插件**，启用 **自定义插件索引**。
2. 在 **发现 → 添加索引源** 中粘贴 `https://raw.githubusercontent.com/Lubin-Github/stillpoint/main/plugin-index.json`。
3. 搜索 **Stillpoint**，确认来源是 `Lubin-Github/stillpoint` 后安装。索引将每个版本固定到对应的 Git 提交。

### 从源码打包安装

需要 Node.js 22 或更新版本及 npm。

```sh
git clone https://github.com/Lubin-Github/stillpoint.git
cd stillpoint
npm ci --ignore-scripts
npm pack --ignore-scripts
```

通过当前 DSH 配置的插件管理器安装生成的 `stillpoint-1.0.15.tgz`（填写本地绝对路径），应用后刷新界面。打开 **设置 → Stillpoint**，或从首次启动提示进入配置。SMTP 测试通过前，手动锁定与定时锁定均不可用。

## 配置 SMTP 与解锁流程

1. 首次配置默认选择 **QQ 邮箱**。填写完整的 `@qq.com` 邮箱地址和 QQ 邮箱生成的 SMTP 授权码。服务器、端口和加密方式自动填写，发件地址与收件地址均使用这个邮箱。其他服务商可选择 **自定义 SMTP**，按服务商说明填写。Web 页面可通过本机回环 HTTP（`localhost` / `127.0.0.1` / `[::1]`）或 DSH 直连 HTTPS 使用此功能。
2. 设置至少 12 个字符的主密码并保存。点击 **发送测试邮件**，确认实际收到测试邮件后再锁定。SMTP 服务器接受邮件与邮箱实际收到邮件是两个步骤。若已有验证通过的 SMTP，修改邮件设置后，旧配置继续负责解锁，直至新配置通过测试。
3. 在同一设置页可手动锁定，或开启 **自动锁定**。直接选择星期和时间，默认时区是北京时间（`Asia/Shanghai`），默认时段为周一至周五 18:00。自动锁定默认关闭。可在 **高级规则（Cron）** 中查看和修改更复杂的五段式计划。SMTP 测试完成后，每次 Host 重启都会从锁定态开始。Host 启动时也会检查停机期间到期的锁定计划。
4. 解锁时先输入主密码申请验证码，再用主密码和邮件中的六位验证码完成解锁。验证码有效期 10 分钟，仅使用一次。连续 5 次失败暂停 5 分钟。发信间隔至少 60 秒，每小时最多 5 次，含测试邮件。

## 自动锁定的活动检测

计划时间到达后，如果 DSH 窗口仍在前台且最近 90 秒有点击、键入或滚动，就等界面空闲。界面切到后台或操作超时后，下一次检查会显示验证码锁屏。正常检查间隔为 5 秒。

如果还有 DSH Agent 或已登记的后台作业在运行，锁屏会提示任务正在收尾，托管插件会继续运行。任务全部结束后自动卸载插件。此时也可以用主密码和邮件验证码解锁，解锁成功会取消本轮待卸载。手动锁定仍立即卸载插件，Host 重启仍从锁定状态开始。

任务检测覆盖 DSH 能识别的 Agent 和后台作业。系统里的其他程序和插件自行启动且未登记的工作无法用于判断空闲。

## 锁定日志

在「设置 → Stillpoint」中展开「锁定日志」。记录启动锁定、手动锁定、定时界面锁定、定时插件卸载、验证码解锁和常见异常。定时记录同时显示原计划时间和实际执行时间。日志保留最近 15 天，最多 500 条。DSH 运行时自动清理，停机期间到期的记录会在下次启动时清理。

日志只保存事件类型和时间。日志存储不可用时，界面会提示记录暂存在内存，锁定和解锁流程仍可运行。

## 托管插件

### 从 Host 本机插件目录导入

1. 在已解锁的「设置 → Stillpoint」中选择 **Host 本机插件目录**，填写运行 DSH Host 的机器上的目录**绝对路径**。目录需包含 `package.json`、已构建的 `.js` / `.cjs` / `.mjs` / `.json` 文件及预先准备好的依赖。浏览器不会上传这个目录；远程 Web 访问时也应填写服务器上的路径。
2. 填写插件配置 **JSON 对象**，无配置时使用 `{}`，并输入主密码。Stillpoint 读取包根 `exports["."]`（按声明顺序匹配 `node` / `import` / `default` 条件），没有 `exports` 时使用 `main` 或 `./index.js`。它不会执行 `cordis.patch.yml`，也不会安装依赖、执行包脚本或修改原包。
3. 包含 `dsh.client` 的包必须明确勾选 **仅导入 Host 部分** 才能导入。该选择只运行 Host 入口，不提供原插件的 Client/UI；需要完整界面时请保留普通 DSH 安装方式。Agent 预设、多个 patch/profile 条目和其他入口不会自动迁移，无法确定支持的 Host 入口时会报错。
4. 导入会尝试启动托管条目，成功后保存加密数据。先验证工具、路由、配置和锁定/解锁后的重启行为。Stillpoint 不更改现有 profile；仍启用的普通插件会继续加载。若出现同名工具或路由冲突，例如仍启用的普通 ima 条目，请通过 DSH 插件管理停用冲突条目后重试。

导入使用 esbuild `write: false` 在内存中打包，支持多文件、相对导入及插件目录内可解析的纯 JavaScript 依赖。路径越界和指向目录外的依赖符号链接会被拒绝。原生模块、TypeScript 源文件、需要包内磁盘资源的入口、`import.meta`、`__dirname` / `__filename`、无法打包的动态或非内置模块加载均不受支持；字面量 Node 内置模块的 `require` 和动态 `import` 可用。这些检查用于确定能否内存托管，并不构成权限沙箱。

当前导入材料为目录；发布包需先由用户自行准备或解包，Stillpoint 不下载或解包 tarball。为保持模块隔离，也会拒绝 `createRequire`、`require.resolve/cache` 和 `exports` 数组回退入口。插件声明的 `engines.node` / `engines.dsh` 在导入和重新挂载时都会检查，版本不匹配会报错。

仍可选择 **可独立运行的 .cjs 文件** 导入旧格式，文件上限为 `8 MiB`。它可以导出 `module.exports = (ctx, config) => { … }` 或含 `apply(ctx, config)` 的对象。目录导入也支持常见的 ESM `apply` / 默认导出及 Cordis Service 类。`inject`（如 `inject: ['tools', 'connection']`）、`Config` 和 `provide` 会传给 Cordis；服务未就绪、配置校验失败或资源冲突会提示错误。

### 配置、卸载与后续范围

导入的插件名称、打包代码、配置和元数据一起进入加密库。可在托管列表点击 **配置**，输入**完整替换**的 JSON 配置及主密码并保存。界面不回显已保存配置值；保存会卸载并重启该条目，启动或保存失败时尝试恢复原配置。清理或恢复失败会提示重启 DSH，并保留原加密数据。

托管条目不创建普通 Loader/profile 条目。依赖 `ctx.fiber.entry` / `configEditor.edit` 的插件自带配置保存接口暂不能写回加密库；例如 ima 的 `saveSettings` 会返回不支持的错误。请使用 Stillpoint 的 **配置** 入口完整替换配置；修改普通 profile 的 `config` 不会修改托管副本。

解锁会重新编译托管代码，创建新的模块闭包，不复用上一次托管模块实例；托管模块不进入 `require.cache`，Node 内置模块的缓存仍由 Node 管理。锁定会卸载通过 Stillpoint 启动的 Cordis 子插件。卸载前后会等待在插件入口、`ctx.effect` 及其继承异步上下文的定时器中追踪到的 Promise 工作结束，单次等待上限为 30 秒；超时会报错，无法确认清理完成。请将定时器、监听器、服务及异步工作登记在传入的 Cordis 上下文，使用 `ctx.effect` 并返回、正确等待清理函数。Stillpoint 会监测这些清理路径中的异常，但无法承诺回收插件自行启动且未登记、未正确等待或脱离所追踪上下文的异步资源。仅导入信任的代码，任意 Host 代码仍拥有 DSH Host 进程权限。

当前为 **Host 托管 MVP**，支持范围以上述入口和生命周期为准，不保证所有普通 DSH 插件可直接托管。Client/UI、Agent 预设、多 patch 组合、原生依赖、磁盘资源迁移和跨插件完整依赖编排属于后续范围；遇到不支持的情况应使用普通 DSH 安装方式。

生命周期的启动、effect setup 和清理等待也各有 30 秒上限。长期后台任务在预等待超时后仍会获得执行清理函数的机会；清理后任务确实结束则正常卸载。异步生成器形式的入口/effect 必须在自身迭代中显式 `await` 初始化，并返回/产出清理函数；其内部另行启动但未等待的工作不在通用 Promise 追踪保证内。嵌套子插件仍由 Cordis 管理；子插件及服务内部未经过传入代理的清理异常不保证能被 Stillpoint 观测。

## 存储、恢复与安全边界

主密码由独立 Worker 通过 Argon2id 派生密钥，参数为 64 MiB、3 次迭代、并行度 1。托管插件名称、源码、配置及 SMTP 授权码使用 AES-256-GCM 加密，密钥用途分离，邮件配置与授权码密文做关联校验。主密码通过后仅在发信或显式更新收发地址时读取所需的 SMTP 授权码。主密码、授权码和验证码不会作为日志字段。同步 AES 操作在 Host 上对有限大小的数据执行。内存中的 JavaScript 字符串由运行时回收，无法保证安全擦除；卸载与重新编译不等于彻底清除进程内存。

加密覆盖 Stillpoint 保存的托管副本，Stillpoint 自身的导入与编译过程不生成明文临时文件。用户原始插件目录、原有配置或凭据文件，以及插件自行写入的缓存、索引、日志或其他数据，不会被 Stillpoint 加密或删除。磁盘读取与写入能力也不会因托管而被限制。

请保留主密码和密文存储备份。存储读取失败时，主界面会显示恢复提示，托管插件保持停用，原有数据会保留。若锁屏只显示服务连接异常，可重新检查连接。已确认锁定时，锁屏会保留主密码和验证码输入。邮箱失联或授权码失效时，需要恢复原邮箱的访问权限或使用有效的配置备份。解密托管内容仍需要原主密码。

当前 DSH 提供的是应用内插件生命周期。SafeMode 可以跳过包括本 bundle 在内的第三方插件，因此该模式可能不显示锁页，已加密的托管内容仍需要密钥。既有 `cordis.patch.yml`、普通插件、已打开的会话和其他 DSH API 仍按宿主规则运行。Web 锁页适用于正常界面操作，具有本机文件权限或 Host 管理权限的人仍可管理 DSH profile。完整启动门禁、SafeMode 独立信任根、现有明文批量迁移及安全删除需要相应的宿主能力。

## 常见问题（FAQ）

### Stillpoint 锁屏时会打断正在运行的 DSH Agent 或后台任务吗？
定时自动锁屏**不会**打断。到达计划时间且界面空闲后，Stillpoint 会先显示锁屏遮罩保护界面，同时保持托管插件继续运行，直到 DSH 跟踪的所有运行中 Agent 与后台作业全部完成后才自动卸载托管插件。若执行“手动锁定”，则会立即卸载托管插件。

### 忘记主密码或邮箱无法接收验证码怎么办？
解密托管插件源码与 SMTP 授权码依赖主密码通过 Argon2id 派生的密钥，**没有后门或重置通道**。若邮箱暂时失联或授权码过期，需恢复原邮箱访问权限或恢复有效的配置备份，且解密托管内容始终需要原主密码。

### 远程局域网 HTTP 访问 DSH Web 时能使用 Stillpoint 吗？
为防止跨站与明文凭据泄露，Stillpoint 服务端路由校验受信来源：浏览器通过本机回环地址（`localhost`、`127.0.0.1`、`[::1]`）的 HTTP 或 DSH 直接提供的 HTTPS 访问时可用；非回环的明文远程 HTTP 请求会被拒绝。

### SafeMode（安全模式）下加密的托管插件会泄露吗？
SafeMode 不会自动解密托管库。DSH SafeMode 会跳过包括 Stillpoint 在内的第三方插件，此时界面不会加载锁屏，但托管插件名称、源码、配置和 SMTP 授权码仍以 Argon2id + AES-256-GCM 密文形式保存在 `dsh_lock_gate` 存储域中，解密加载仍需要主密码。原始文件和插件自行写入的数据不属于这个保证范围。

## 本地验证

```sh
npm ci --ignore-scripts
npm test
npm run test:runtime
npm pack --ignore-scripts
```

`test:runtime` 需从提供 `DSH_NODE_EXECUTABLE` 和 `DSH_INSTALL_DIR` 的 DSH Host 终端运行。它启动独立测试 Context，不读取或重载 desktop profile；使用相邻未修改的 ima 目录，也可通过 `STILLPOINT_IMA_PACKAGE` 指定目录。IMA 上游与 COS 请求使用本地测试响应，验证插件功能时不访问真实账号或网络。

## 社区收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
