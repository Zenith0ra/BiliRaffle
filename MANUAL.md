# BiliRaffle 完全说明书

> 运行环境：Node.js 18+（推荐 20+；原生 ESM + 内置 `fetch`，仅依赖 `qrcode` 一个轻量包）

> 核心定位：专为个人闲置 B 站小号设计的**全自动抽奖工具**，支持一键发现、官方核验、重点官方号优先（默认内置明日方舟 / 明日方舟：终末地官方矩阵）、预约抽奖、防风控拟人执行、中奖检测与过期清理。

---

## 一、项目结构与模块分工

| 文件 / 目录 | 作用 |
| :--- | :--- |
| [start.bat](start.bat) | Windows 一键启动脚本：检查 Node 与依赖、启动本地服务；由服务在监听成功后打开浏览器 |
| [src/server.js](src/server.js) | 本地 HTTP 服务（端口 `3789`，仅监听 `127.0.0.1`），提供全部 `/api/*` 接口与后台任务调度；就绪后才打开浏览器，重复启动时复用已有服务 |
| [public/index.html](public/index.html) | 单页暗色系 Web 可视化控制面板（抽奖池、记录与中奖、配置与定时、日志、扫码弹窗） |
| [src/cli.js](src/cli.js) | 命令行入口，支持终端扫码登录、一键扫描/参与、查中奖、清理过期动态 |
| [src/bili-api.js](src/bili-api.js) | B 站协议与 API 客户端：指纹初始化、WBI 签名请求、扫码/Cookie 鉴权、互动写入与风控检测 |
| [src/wbi.js](src/wbi.js) | B 站 Web 端 WBI 签名算法（`MIXIN_KEY_ENC_TAB` + MD5 生成 `w_rid` 和 `wts`） |
| [src/discovery.js](src/discovery.js) | 多渠道抽奖发现、官方核验、预约卡片识别、关键词屏蔽与重点优先排序引擎 |
| [src/runner.js](src/runner.js) | 抽奖执行器（关注/分组/点赞/转发/评论/预约）、中奖核验器、已开奖清理器 |
| [src/scheduler.js](src/scheduler.js) | 内置每日定时调度器（服务运行期间每 30 秒检查一次是否到达设定时间） |
| [src/notify.js](src/notify.js) | Webhook 推送模块（Server酱、企业微信、钉钉、飞书、Bark、自定义 JSON） |
| [src/store.js](src/store.js) | 默认配置中心与本地 JSON 原子化存储（数据保存在 `data/` 目录） |
| [tests/core.test.js](tests/core.test.js) | 基础自动化测试（WBI 签名、Cookie 解析、链接提取、优先规则、Web 服务） |
| [tests/regression.test.js](tests/regression.test.js) | 回归测试（扫码 Cookie、定时调度、HTTP 安全校验与请求体限制、配置清洗） |
| [tests/runner.test.js](tests/runner.test.js) | 执行器测试（关注/评论/清理边界、风控与停止信号、登录失效传播） |
| [tests/startup.test.js](tests/startup.test.js) | 启动体验测试（监听成功后才开浏览器、复用已有实例、端口冲突不弹空白页） |

### 本地数据文件（`data/` 目录，已加入 `.gitignore`，不会上传到 GitHub）

| 文件 | 存储内容 |
| :--- | :--- |
| `data/auth.json` | 扫码或手动粘贴的 B 站登录 Cookie（`SESSDATA`、`bili_jct`、`DedeUserID`、`buvid3`、`buvid4`）与账号信息 |
| `data/config.json` | 在 Web 面板修改并保存的自定义策略（未保存前直接使用 `src/store.js` 中的默认配置） |
| `data/discovered.json` | 最近一次全渠道扫描并核验通过的抽奖池快照 |
| `data/history.json` | 历史参与记录（去重依据、保存转发产生的 `repostDynId` 用于清理）、每日计数统计、中奖记录 |
| `data/logs.json` | 最近 300 条运行日志（含时间戳与日志级别） |
| `data/scheduler.json` | 每日定时任务最近一次运行的日期，用于重启后去重 |

---

## 二、整体架构与运行全流程

```mermaid
flowchart TD
    A["启动方式: start.bat (Web面板) 或 npm run once (CLI)"] --> B["鉴权层: 扫码/Cookie + buvid3/4 指纹 + WBI 签名"]
    B --> C["多渠道发现引擎 (discovery.js)"]
    C --> C1["① 优先直连监控重点官方号空间\n(明日方舟 / 终末地 / 朝陇山 / 山团团 / 鹰角 / 森空岛)"]
    C --> C2["② 抽奖合集专栏检索\n(明日方舟/终末地/每日互动抽奖)"]
    C --> C3["③ 抽奖话题广场扫描\n(互动抽奖 / 抽奖 / 福利抽奖)"]
    C --> C4["④ 当前账号已关注动态流 + 手动粘贴链接"]
    C1 & C2 & C3 & C4 --> D["逐条官方核验 (lottery_notice + 预约卡片)"]
    D --> E["过滤与智能排序\n未参与 > ⭐重点优先 > 官方预约 > 官方互动 > 最近开奖"]
    E --> F["拟人安全执行 (runner.js)"]
    F --> F1{"类型判断"}
    F1 -- "官方预约" --> G1["调用 /x/space/reserve\n(不发动态、零污染)"]
    F1 -- "动态抽奖" --> G2["关注+归入抽奖分组 -> 点赞 -> 随机文案/留空转发 -> 按需评论"]
    G1 & G2 --> H["随机延时 + 写入 history.json 去重"]
    H --> I{"是否触发风控?"}
    I -- "是 (-352/-412/v_voucher)" --> J["🛑 立即熔断停止，保护账号"]
    I -- "否" --> K["继续下一条，直到完成或达到每日上限"]
    K --> L["中奖检测 (比对开奖名单 + @/私信扫描) & Webhook 推送"]
    L --> M["已开奖清理 (删过期转发动态 + 保护官方号 + 只取关工具新关注的UP)"]
```

---

## 三、核心逻辑说明

### 1. 登录、指纹与 WBI 签名
- **指纹初始化**：自动调用 `/x/frontend/finger/spi` 获取 `buvid3` / `buvid4` 并本地持久化。
- **扫码登录**：调用 `/x/passport-login/web/qrcode/generate` 与 `/qrcode/poll`，手机扫码确认后自动保存完整登录 Cookie。
- **WBI 签名**：自动缓存 30 分钟的 `img_key` / `sub_key`，按 B 站规范生成 `w_rid` 与 `wts`。
- **风控熔断**：遇到 HTTP `412`、`v_voucher` 或错误码 `-352` / `-412` / `-509` / `4126021` 立即中止当轮任务；`22014`（已关注）、`12051`（重复评论）、`75086`（已预约）按正常业务处理，不触发熔断。

### 2. 全渠道发现与重点优先
- 每次扫描按顺序收集：**手动链接 → 重点官方号空间 → 抽奖合集专栏 → 抽奖话题广场 → 已关注动态流**。
- 逐条调用 `lottery_notice` 核验官方互动抽奖状态与奖品，并识别未过期的预约抽奖卡片。
- 命中 `priorityUids` 或 `priorityKeywords` 的抽奖会标记为 **⭐ 重点优先**：最先扫描、金色置顶最先参与、免屏蔽词误杀、清理时不取关。

### 3. 拟人执行、中奖检测与过期清理
- **预约抽奖**：仅调用预约接口，零动态污染，默认每日上限 80。
- **互动抽奖**：关注并归入「抽奖自动关注」分组 → 点赞 → 随机自然文案（含 `(留空)` 纯转发）转发 → 仅在要求评论时评论，默认每日上限 35，间隔 6~14 秒。
- **@好友要求**：工具没有可用的好友列表，要求 `@N` 人的抽奖会在发现列表展示提醒，但批量参与时明确跳过并记录日志，不会执行关注/转发/评论。
- **中奖检测**：比对已开奖官方抽奖获奖名单 + 扫描 `@我的` 和私信中的中奖关键词，支持 6 种 Webhook 推送。
- **过期清理**：自动删除已开奖超过 1 小时且未中奖的转发动态，并**只取关由本工具新关注成功**的普通 UP（记录中带 `followedByTool: true`）。原本就已关注的 UP、仍在等待开奖的 UP、重点官方号，以及升级前的历史旧记录都不会被自动取关；取关失败时不会误标为已清理。
- **登录与风控**：登录态失效（`AuthError`）会中止当前扫描/任务并提示重新登录；触发风控（`RiskControlError`）时立即熔断。已完成的转发/中奖结果会在抛错前落盘，避免重复操作或丢失记录。

---

## 四、使用方式

### 首次安装（克隆仓库后）
```bash
npm install
```

### 方式一：Web 可视化面板（推荐）
- Windows 直接双击 [start.bat](start.bat)，或在终端运行 `npm start`。服务成功监听 `http://127.0.0.1:3789` 后会自动打开浏览器；若 BiliRaffle 已在运行则直接打开已有地址，端口被其他程序占用时只给出提示、不会弹出无法访问的页面。
- 可选参数：`npm start -- --no-open` 或环境变量 `BILIRAFFLE_OPEN_BROWSER=0` 可禁用自动打开浏览器；`PORT=3790` 可更换端口；`BILIRAFFLE_DATA_DIR` 可指定数据目录。
- 右上角扫码登录后，直接点 **「🚀 一键发现并参与所有抽奖」** 即可。

### 方式二：命令行
```bash
npm run login   # 终端扫码登录
npm run scan    # 仅扫描并核验今日可参与抽奖
npm run once    # 一键扫描并参与所有未参与抽奖
npm run check   # 检测中奖记录与疑似中奖私信
npm run clean   # 清理已开奖的过期转发动态，并取关工具新关注的 UP 主
npm test        # 运行全部自动化测试（Node.js 内置测试运行器）
```

### 本地服务与安全
- 服务仅绑定 `127.0.0.1`，并校验 `Host` 与 `Origin`，拒绝跨站请求和路径穿越；JSON 请求体限制为 1 MB。
- 配置文件写入前会清洗非法数值、时间、数组与 Webhook 类型；数据文件采用原子写入，遇到损坏的 JSON 会先备份为 `*.corrupt-*` 再恢复默认值。
- 浏览器自动打开逻辑位于服务端：只有 `listening` 事件触发后才打开页面；重复启动和端口冲突均不会打开错误地址。
