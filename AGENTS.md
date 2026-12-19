# 给改这个插件的 agent 看的规矩

纯 ESM，没有构建步骤，也没有 tsc / typecheck。

## 改完要跑

```bash
node --check lib/index.js
node --check lib/*.js
node --check lib/engines/*.js
node --check scripts/*.js
npm test                             # = node --test test/*.test.mjs
```

测试数报实际输出，别拿 README 里的旧数字充数。

推之前先比 ref，别扫目录猜方向：`git rev-parse HEAD` 与 `git rev-parse origin/main`
（没有简写 ref 就用 `git rev-parse refs/remotes/origin/main`）比 sha，相同就没东西可推，不推；
不同先跑 `git log --oneline origin/main..HEAD` 看有没有待推提交，再决定推什么。
ref 是指向提交对象的指针，比 sha 就是比 ref。
`.git/refs` 下的 loose 文件会覆盖 `.git/packed-refs` 里的同名旧值，别直接读 `packed-refs`，比对用 `git rev-parse`。

## 死代码检测

改完顺带跑一遍静态扫描（不在 `npm test` 里，也不卡提交）。现状：49 个 `.js` 源文件（`lib/` 48 + `scripts/` 1）、60 个 `test/*.test.mjs`。

- `npx knip`：查未用文件/导出/依赖，输出分 `Unused files (N)`、`Unused exports (N)` 组，每条「路径:行:列 符号 类型」。仓库没装也没配，直接跑报 `Unused files (61)`（`test/*` 60 个全在，外加 `scripts/replay.js`）、`Unused exports (328)`，属没配 entry 的误报；先配 `knip.json`（entry 含 `test/*.test.mjs`、`scripts/*.js`，project 限 `lib/**/*.js`）再判。
- `npx ts-prune`：只查未用导出，输出 `路径:行 - 符号`；本仓库没 `tsconfig.json`，实测直接 `FileNotFoundError: File not found: .../tsconfig.json`，要用得补带 `allowJs` 的 tsconfig。

怎么看：`Unused files` 先确认真没人引用；`Unused exports` 排除动态引用——宿主按名字调的导出、`lib/route.js` 给测试注入的函数、`import()` 加载都不算死；测试文件被报未用也是误报（`node --test` 按 glob 跑，没有静态 import）。判不准就留着。

新增导出/文件前先跑一遍，避免又攒死代码。

## 测试边界

测试不 import `lib/index.js`（它静态依赖宿主包，插件目录里通常没装，解析不到），
所以路由/开票申请这类执行体单独放在 `lib/route.js`，方便注入假实现。
所有模型 / 工具 / 聊天交互在测试里都是假的，一个字节都不往外发。

## 改路径与默认值

本机路径一律走 `os.homedir()` 或环境变量，不要写死某台机器的绝对路径：

- `DSH_EGO_ROOT`：工作区根（默认 `~/fatfish`）
- `DSH_EGO_REPO_ROOT`：相对路径回退基准
- `DSH_EGO_PLANS_PATH`：方案落盘文件
- `DSH_EGO_PRICE_CLOCK`：外部谷价时钟模块路径

## 票台两个开关

- `ticketZombieHours`：未终态票从 `statusSince` 起超过这么多小时就不算忙，单列 `zombie`。默认 `2`，`0` = 关闭僵尸豁免（退回「任一张未终态票都轮空」）。schema 在 config 的 `ticketZombieHours` 键（`lib/config.js`），`lib/index.js` 里乘 60 那处（搜 `zombieMinutes:`）传给 `lib/ticket-gate.js` 的 `createTicketProbe()`。
- `skipWhenTicketsBusy`：票台有未终态票就轮空这一拍。默认 `true`，`false` = 关闭票台闸（有票也照跑；布尔键没有 0 档）。schema 在 config 的 `skipWhenTicketsBusy` 键（`lib/config.js`）。
- qqbot profile 已显式钉住两键（`~/.dsh/profiles/qqbot/cordis.patch.yml`，按 `grep -n 'ticketZombieHours\|skipWhenTicketsBusy'` 现查，不记行号），不靠 schema 默认；改默认值先改 profile 再改代码，别让两处漂开。（2026-12-16 核）
- 验：`grep -n 'ticketZombieHours\|skipWhenTicketsBusy' ~/.dsh/profiles/qqbot/cordis.patch.yml` 各 1 命中；`grep '票台探针' ~/fatfish/logs/dsh-ego.log | tail -3` 每行带 `zombie=`。

## 闸类改动怎么验

票台闸、连败退避、安静时段这类「拍内闸」，验证只有两条路：

1. 等自然拍（周期起点 + `delayMaxMinutes` 随机延迟），看日志原文。手动催拍
   和 `ego_tick` 按设计不过拍内闸，拿它们验闸等于没验；
2. 时间等不起就用真探针跑引擎：`lib/ticket-gate.js` 的 `createTicketProbe()`（服务不在会
   readOnly 打开 `~/.dsh/dispatcher/tickets.db`）喂给 `createRoundEngine({ ... ticketProbe })`，
   `tick(nowMs)` 跑一遍看日志。这条只读、不碰线上 state。

**不许为了让闸好验去放宽代码**。

## 票台探针的两个坑

1. `new DatabaseSync(path, { readOnly: true })` **读得到未 checkpoint 的 WAL**：写连接一直开着、
   另起子进程只读，拿到的就是最新数。别加 `immutable=1`，那才会把 `-wal` 当不存在，读出一份
   过期甚至没有表的视图。复现这条必须用子进程——同一进程里看得到 WAL 不算数。
2. 探针的 busy 语义不是「读到 N > 0」：service 或 sqlite **任一源**报 > 0 就算忙；两个源都拿不到
   或都抛错也算忙；只有两源都确实读到 0 才放行。每拍日志都有一行
   `[ego] 票台探针 source=service|sqlite|none count=N busy=0|1（service=…／sqlite=…）`，
   问「那拍为什么放行」直接 grep 这行，两源的读数都在同一行里，别再靠印象。
