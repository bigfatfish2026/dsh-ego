# Changelog

## [Unreleased]

### Added

- 夜票号自动回填：新增 `lib/ticket-backfill.js`，按「入队 `at` → 票 `createdAt`」15 分钟窗回读
  票台，窗口内取离 `at` 最近、且与次近差 ≥3 分钟（`MIN_MATCH_GAP_MS`）的那张，未被别的夜条目
  占用才写回 `nightTickets[].ticketId`；0 命中 / 太近的多命中都留空并打 `night_backfill:miss`。
  `lib/engines/round.js` 在每拍 `tick()` 开头和 drain 成功后各扫一次，命中复用
  `nightPool.attachTicket` 补工单；`lib/index.js` 注入与票台探针同源的读数（服务优先，
  退只读 sqlite）。新台账条目记 `createdAt`（取队列入队时刻）当窗口锚点。
  历史空票号补账：42 条一次性补 32 条；窗口放宽到 15 分钟后再补 state 里 #4/#26 两条。

### Changed

- state 保存改成锁内 read-modify-write：`lib/state.js` 新增 `createStateStore`，`save()` 先拿
  `<state>.lock`（O_EXCL；等锁 2 秒，锁文件 10 秒没动才当持有者崩了），再比盘上 mtime 与内存
  基线，不一致就重读盘做字段级三方合并——`nightJournal` / `nightTickets` / `ticketRequests` /
  两个 pending 队列按 key 合，`materialCooldowns` 按键合，其余字段只写自己改过的；落盘带
  `ownerPid`（最后写盘的 pid）与 `version`。多实例与热重载不再整文件互相覆盖。
  `lib/index.js` 的 setup 读盘与 `save()` 改走这个 store，各引擎的 `save` 调用点不变。
- 夜间计数自检：`lib/night.js` 新增 `countNightAsks`（按 `nightKeyOf` 数当夜 ask /
  ask-duplicate），`lib/engines/round.js` 的 `rollNightCounters` 每夜对账，
  `nightAskCount` 与 journal 当夜条数不符时打 `night_counter_mismatch｜…` 并按 journal 修正。
- 插件模板 `cordis.patch.yml` 的 `proposer.readEvidence` 从注释示例改成生效的 `strict`（与线上口径
  一致）：只凭 `memory_recall` 的提议认不出可核路径，按「证据不足」打回（`lib/gate.js:1252`）；
  代码侧默认仍是 `missing`（`lib/config.js:149`），新装的人照模板走就是 `strict`。

### Removed

- 删掉一次性画图脚本 `docs/figures/draw_ego_arch.py`（400 行）：全仓只有它自己的 docstring 与
  argparse 文案提到它，`README.md:5` 引的是已生成的 `docs/img/ego-arch.png`（1593×1047，
  即脚本 `--scale 0.88` 的产物），`package.json` 的 `files` 也只收 `docs/img/*`，脚本本就不进 npm 包。
  架构图以现有 png 为准，不再留重画入口。
- 删掉一次性画图脚本 `docs/figures/draw_ego_tick_trace.py`（275 行）：全仓只有它自己的 docstring
  提到它（`grep -rn draw_ego_tick_trace` 只剩 :16 / :17 两条跑法示例，argparse 文案只提产物
  `ego-tick-trace.png`），`README.md:41` 引的是已生成的 `docs/img/ego-tick-trace.png`
  （1560×1608，即脚本 `--scale 0.6` 的产物），`package.json` 的 `files` 只收 `docs/img/*`，
  脚本本就不进 npm 包。图 B 以现有 png 为准，不再留重画入口。

## [1.2.0] - 2026-12-08

### Added

- 票台闸新增僵尸豁免：未终态票从 `statusSince` 起超过 `ticketZombieHours`（默认 2，`0` = 关闭）
  就不算忙，单列 `zombie`，探针日志行尾带 `zombie=N`，另打一行被豁免的票号。
  `ticket-gate.js` 新增 `scanOpenFromService` / `scanOpenFromDb` 返回 `{count, zombieIds}`，
  `countOpenFrom*` 保持返回数字，收成前者的薄包装。
- 配置项 `ownerOpenId`（默认读 `QQBOT_OWNER_OPENID`）：用户私聊的 openid，会话 id 漂移时
  只认这条 c2c（`lib/config.js:295`、`lib/index.js:88`）。
- 投递闸抽出 `lib/delivery.js`：投递阻塞判定（不在活表、宿主 `waiting`/`blocked`）收成一处，
  round / night / force / route 统一调用；落点归类补 pending「排队待发」，drain 两道闸按它判。
- 素材两层冷却窗口配置：`materialCooldownMinutes`（同一条素材按正文认）与
  `selfCooldownMinutes`（「优化插件自己」这一档），默认各 720 分钟，`0` = 关掉该层；
  越界或非数字回落默认并打日志，不整块拒加载。
- **Scale-aware replay weights.** `lib/change-scale.js` buckets each pair's replayed plans
  by change size — small (`files ≤1` and `writes ≤1`), medium, large (`files ≥3` or a step
  touching delete / service / outbound) — and only the bucket of the pair's most recent plan
  feeds the weight: down-weight when the same-bucket worse rate reaches 35% (small/medium) or
  50% (large), with floors 0.4 / 0.6 / 0.8. `lib/replay.js` exports the pure `judgeChange`
  comparison and `loadScaleHistory` (mtime+size cached; 283 rows ≈143 ms cold, 0 ms warm).
  Grid multiplies combo × scale and clamps the result to 0.3–2.0; the deterministic sort path
  is unchanged.
- **Lessons: fold recurring rejections into the stage2 prompt.** `lib/lessons.js` counts the
  rejection reasons already stored in `plans.jsonl` (gate reject/downgrade, veto hits, judge
  reasons) over a 14-day window, folds them into at most 5 rule sentences (at most 2 per
  primitive) kept in `~/.dsh-ego/lessons.json` (pruned after 14 days without a hit), and
  `buildStage2Prompt` carries them as a ≤520-char block after the candidate table, before the
  combo digest. Recomputation runs at most once per 24 hours and only when the window gained
  ≥20 rejections; the log line is `lessons: N 条｜新增 M｜<ms>ms`.
- **GA21 justify gate + combo-history routing (stage2).** A stage2 plan now has to answer
  three questions — `justify.gain` / `surface` / `fallback`; missing, vague (under 8 chars
  or pure filler), unanchored (`gain` with no number and no object/file/evidence), or
  self-contradicting answers downgrade with `GA21` / code `GA21` and fall back to `silent`
  after rewrites. Separately, `lib/combo-history.js` summarises `plans.jsonl` per `comboKey`
  (win/loss, last 3 rejection reasons); grid multiplies the random pick weight by
  `clamp((win+1)/(loss+1), 0.4, 1.5)` and the stage2 prompt carries a ≤300-char digest.
  `justifyRequired` only governs the missing-field case, so replaying old records is unchanged.
- 夜间汇总多一段「另有 … 撞到每夜上限」：被 `nightMaxDo` / `nightMaxAsk` 拦下的条目
  以前只写一行日志就消失，早上那条汇总里一个字都没有（11-24 夜丢了 3 张 do，汇总
  只说「还有 2 张」）。现在跳过的每一条都记进当夜账本（`do-skipped` / `ask-skipped`）
  并进汇总。
- `lib/night.js` 导出 `findNightTicketByContent` / `trimJournal`：前者按 goal+brief 在
  夜间队列里找同一条活，后者统一「超上限丢最旧并报数」。

### Fixed

- lessons 段头标题的条数改按实际渲染行数算：`renderLessonLines` 先按预算挑正文、
  再用 `body.length` 出标题，正文被截断或一条都放不下时不再按候选总数虚报条数。
- 开机自报改进程实例指纹（pid + 进程启动秒）并落 `state.announceOwner`：同一进程里的
  hmr 热加载不再重复发「刚重启完」，只有真重启（pid 或启动时刻变）才重报；
  12-04 21:41:09 与 21:42:34 连报两遍的问题由此修掉。
- 会话 id 漂移兜底：qqbot 重启 warmup 会把会话 id 换成新铸的，`state.targetSession` 还停在旧 id
  时按会话 key 末段 openid 认主私聊——只认 `cfg.ownerOpenId` 那条 c2c，凑不出唯一一条就不猜，
  学到新 id 落盘，日志「目标会话 id 漂移：…」（`lib/engines/round.js:98`）。`lib/helpers.js`
  的 scope 解析扩成 `makeSessionResolver`，同时给 `scopeOf` / `keyOf`（`lib/helpers.js:113`）。
- 夜间票入队当拍就递：`canDrainNight` 去掉 `windowOk` 参数，只看主会话在不在活表 / 阻塞态，
  安静时段不再挡；窗口只留给早上汇总 `sendNightDigest`（`lib/night.js:164`、
  `lib/engines/round.js:352`）。
- 同一份活在夜间队列里重复入队：`ticketCallId` 只查白天队列与 `ticketRequests`，
  查不到就发新序号，于是夜里重判一次就在 `nightTicket` 里排成两条、各吃一张每夜额度，
  早上还连着推两遍。现在先查夜间队列并沿用原 callId，重复时记 `night_do_duplicate`。
- 重复入队不再错加 `nightDoCount`、不再在账本里记一笔并不存在的新 do。
- 夜间队列 / `state.nightTickets` 台账 / `state.nightJournal` 满 50（账本 200）条挤掉
  最旧时留一行 `night_ledger_trim`，以前是静默 `shift()`。
- gate 列宽口径抽出 `charWidth`：零宽字符（bidi 控制符 / BOM / 变体选择符 / 组合标记）
  算 0 列，emoji（含 U+1FA70 起）与汉字算 2 列，`columns` / `truncateColumns` 统一走它。
- gemini-decision 的决策请求统一走 magpie 的 `/v1/systemone`（3425）：`baseUrl` 默认值
  从 3427 改到 3425，桥换了监听端口后不再打到空端口上。
- `plans-log` 写日志时保留顶层 `callId`：mask 前先取出引擎生成的 UUID v4 拍号、落盘时写回，
  不再被「≥20 字符连续 ASCII」规则抹成 `***`，回放还能按 callId 区分同一轮的不同版本；
  嵌套键和正文里的 UUID 照洗。
- `agent-run` 的平衡点解析：解析不了就继续往后扫，不再卡在第一个候选；字面量失败时
  漏转义引号的问题一并修掉。

### Changed

- **夜间 do 不再限额**：`nightMaxDo` 的插件默认值先与 2026-11-23 起现网 profile 的口径对齐、
  从 0 收到 2（之前只有 profile 是 2，插件自带默认与注释放着「0 = 不限」，读代码的人会看错），
  之后又放开回 0 = 不限（后半夜的小活成批落 `night_do_skipped`，11-25 夜就丢了 4 张）。
  `limitReached` 本来就按 `max <= 0` 放行，这次只动默认值、注释和 profile；
  `nightMaxAsk` 不动（仍是 2，只管夜里 ask 落工单池的条数，与早上推几张无关）。
- `createRoundEngine` 新增可选依赖 `openNightStore`：夜间 ask 落池用的存储层可注入。
  以前单测不注入，`nightAsk` 走真库 `~/.dsh/backlog/backlog.db`，跑一轮测试就往用户的
  工单池里塞一条假「[夜] 不限的一条」（bl-mwvg2ujd-f42c）。现在 `test/night.test.mjs`
  统一注入内存假存储，线上不传、行为不变。
- 文档补记票台两个开关的默认值与语义（`AGENTS.md`）：`ticketZombieHours` 默认 2、
  `0` = 关闭僵尸豁免；`skipWhenTicketsBusy` 默认 `true`、`false` = 关闭票台闸
  （布尔键没有 0 档）。
- glob 不写 `path` 时，read-guard 按 pattern 的静态目录前缀取搜索根（`fatfish/plans/**\/*.md`
  → `<cwd>/fatfish/plans`），带前缀的 glob 不再被当成从 cwd 整根搜而误拦（`lib/read-guard.js:89`）。
- 素材池扩写：status 素材写清判据（温度 ≥78℃、内存/磁盘/swap/CPU >85%、每核负载 >1.5，日志
  只翻 `service-watch.log` / `presence.log` 尾部）；self 自指方案必须带外部 https 资料与本仓
  「文件:行号」；sync 素材路径写成本仓 `.git`。`readEvidence` 注释改成「建议开 strict」。
- 文档图只留 png：`docs/figures/draw_*.py` 不再写 svg 母版，删掉 `docs/img/*.svg`，README 引 `.png`。
- stage2 提示词：`pick` 键每拍必须出现，值只能是 C 编号或空串（`lib/proposer.js:916`）。
- GA17 测试口径钉死：`~/fatfish/plugins/dsh-ego/.git` 这类 `~` 开头的裸路径不算锚点，sync 素材只认
  `.git/refs/heads/main` / `.git/refs/remotes/origin/main` / `.git/logs/refs/heads/main` 三条
  （`test/ga17-anchor.test.mjs:75`，只改断言，行为不变）。
- `arbiterCtxOf` 收成 `lib/rewrite.js` 单一实现：`lib/replay.js` 转调薄适配，两份重复实现合并。
- sync 素材锚点改用文件：内联 `.git/refs/heads/main` 与 `.git/refs/remotes/origin/main`
  两个锚点，同步方向改读文件比 sha，不再扫目录猜；再补 `.git/logs/refs/heads/main`
  reflog 锚点（只记 main，不受 checkout 干扰）；gate 的锚点判据同时认无后缀目录段路径
  （如 `fatfish/plugins/dsh-ego`）。
- 转 public 前清掉工作树里的家目录绝对路径；素材池第 11 条的 3 处家目录路径改 `~` 口径。

## [1.1.0] - 2026-11-24

### Added

- 第八档动机 `solution`「取已定方案并落地」：每拍只读 `~/.dsh/backlog/backlog.db` 取
  `status=已定方案` 的条目，stage2 只挑其中一条、只做方案的第一步（改文件 / 改配置），
  开票 goal 按「执行已定方案 <bl-id>：…；只做第一步：…；完成后把该条目改已完成」拼。
  池空时这条素材整条不进候选，不会拿空池硬出方案。
- gate 新增 GA18（来源可核）/ GA19（执行面收敛）/ GA20（单步），只对 solution 动机生效；
  三道都进 `REWRITE_GATE_ACTIONS` 落 `ask`，命中先打回重写、改不好再问人。
- 配置项 `backlogPath`（默认 `~/.dsh/backlog/backlog.db`，只读，读不到按空池处理）。

### Changed

- 动机定义收成单一来源 `lib/motivations.js`（id / 权重 / 原语 / 素材关键词 / 是否允许单段读）；
  `proposer.js` 白名单、`grid.js` 的权重与原语表、`grid.js` 与 `gate.js` 两份单段读白名单
  全部从这张表派生，加一档动机不再要改五处。
- stage2 的动机专属闸改成注册表 `STAGE2_MOTIVATION_RULES`（code / 适用动机 / 判断函数 / 降级动作），
  GA18~GA20 由表驱动；GA1~GA17 这类按字段判、全动机通用的关仍留在原位。
- 「已定方案」探针收成 provider：`engines/proposer.js` 不直接碰 sqlite，
  `buildGrid` 只收池数组，保持纯函数；读不到库只记日志、回空池，不打崩整拍。

## 1.0.1

### Added

- P9「写方案」原语与第九类对象 `plan`（计划大纲）：`draft × plan` 产出 `plans/*.md` 这类文档，
  解决 backlog 类素材配不到「先读工单、再写方案」这一格的问题。

### Changed

- 配对矩阵改由「操作 → 允许的对象类」约束表（`PAIR_CONSTRAINTS`）在运行时枚举，取代手写的稀疏矩阵；
  格号按原语序 × 对象序稳定编号，后加原语/对象只许追加末尾，已有格号不会漂。
- stage1 候选抽改加权随机（无放回），seed 写进日志、state 与 `plans.jsonl`；
  拿 seed 重跑 `buildGrid` 能复现抽到哪一格。不传 seed 仍是确定性排序，供单测与回放。
- 素材正文出现「方案文档 / plans/ / 工单」这类词时，抽取权重向对应格子倾斜（倍数 1 / 2.5 / 0.4），
  修「写方案的素材被配成读服务」这类错配。

### Removed

- 提议器默认工具面去掉 `sbi_search`、`sbi_status`：`DEFAULT_PROPOSER_ALLOW` 与插件自带的
  `cordis.patch.yml` 同步删掉这两条。理由：提议器只负责想一个具体点子，不查语料库，
  这两个工具在提议阶段用不上。影响：插件默认清单 13 → 11 项；沿用自带默认值的配置会少这两个工具，
  需要时显式写回 `allow`。下游若在 profile 里手写 allow（常见做法），那份清单要从 15 → 13 项，其余工具面不变。
- `IDEA_OBJECT_HINTS` 默认名词表（`objectHints` 配置项仍可按需传词表）。

## 1.0.0

首个开源版本。

- 主动念头两段式：提议器 agent 想点子，终审 agent 四选一（silent / ask / do / rewrite）。
- 裁决器四步：gate → veto → arbiter → judge；票台闸、连败退避、安静时段、峰价时段都可配。
- 路径全部改成 `os.homedir()` / `DSH_EGO_*` 环境变量优先，去掉本机绝对路径：
  `DSH_EGO_ROOT`、`DSH_EGO_REPO_ROOT`、`DSH_EGO_PLANS_PATH`、`DSH_EGO_PRICE_CLOCK`。
- 谷价时钟改为外部 `dsh-price-clock` 可选依赖，缺失时用内置峰价规则兜底（不含节假日表）。

### 迁移

`plansPath` 默认值变更：

- 旧：工作区同级的 `dsh-ego.plans.jsonl`（如 `/home/<user>/fatfish/dsh-ego.plans.jsonl`）
- 新：`~/.dsh-ego/plans.jsonl`

从旧版本升级时，设 `DSH_EGO_PLANS_PATH=/home/<user>/fatfish/dsh-ego.plans.jsonl`
或在配置里写 `plansPath`，否则重放读不到旧计划文件。
