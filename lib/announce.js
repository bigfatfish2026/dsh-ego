/**
 * 开机自报：每次宿主重启、插件起来后，往主会话 followup 一句「醒了」。
 *
 * 规矩：
 *   · 只在这个进程上线时发一次（`announceOnStart`，默认开）；
 *   · 走跟终审 ask 完全同一条路（index 里传 `send = (text) => ask(text, now)`），
 *     所以 dryRun、privateOnly、目标会话不在活表就先存着这些行为全都继承下来；
 *   · 文本不是死模板：写的是「事实 + 给主会话的指令」，让主会话自己生成一句话，
 *     免得每次重启都是同一句；整句也可以由配置项 `announceTemplate` 换掉
 *     （只换人称、改语气都行），默认值见 DEFAULT_ANNOUNCE_TEMPLATE；
 *   · 还没有目标会话就先不发，记一行日志；什么时候再试由 index 里的闸门
 *     （announce-gate.js）决定：等 agents 就绪信号，等不到再由兜底补一次。
 */

/**
 * 兜底等待上限，默认 10 秒。
 *
 * 名字里的 Delay 是历史包袱：早先这是「猜多久后发」，抖 20% 到 8~12 秒；
 * 现在开机自报等 `internal/service` 的 agents 就绪（见 announce-gate.js），
 * 这个值只用来当「等不到就按老路发一次」的上限，不再抖动。
 */
export const DEFAULT_ANNOUNCE_DELAY_MS = 10_000;

/** 兜底上限（毫秒）：非有限值或负数退回默认 10 秒，0 表示立刻兜底。 */
export function announceWaitMs(baseMs = DEFAULT_ANNOUNCE_DELAY_MS) {
  const base = Number(baseMs);
  if (!Number.isFinite(base) || base < 0) return DEFAULT_ANNOUNCE_DELAY_MS;
  return base;
}

/**
 * 进程实例指纹：pid + 进程启动时刻（秒），用来区分「真重启」和「插件热加载」。
 *
 * 为什么要有它：dsh 的 hmr 重载会重新 import 本模块、重建 announcer，模块里的
 * `sent` 跟着清零，于是热加载一次就重发一次「刚重启完」——2026-12-04 21:41:09
 * 与 21:42:34 只隔 85 秒报了两遍。把指纹落进 state，同一个进程里热加载再多次
 * 指纹都不变，只有进程真重启（pid 或启动时刻变）才换指纹、才重报。
 *
 * 用 `now - uptime` 反推启动时刻，不依赖 /proc；参数可注入，测试里能固定。
 * @param {{pid?: number, now?: number, uptimeSeconds?: number}} [parts]
 * @returns {string}
 */
export function processInstanceFingerprint({
  pid = process.pid,
  now = Date.now(),
  uptimeSeconds = process.uptime(),
} = {}) {
  const startedAtSec = Math.round(((Number(now) || 0) - (Number(uptimeSeconds) || 0) * 1000) / 1000);
  return `${pid}:${startedAtSec}`;
}

/** 给主会话的短指令：只一句，说清「醒了，先看有没有该验的，没有就打个招呼」。 */
export const ANNOUNCE_INSTRUCTION = '刚重启完，先看有没有该验的事，有就去做，没有就跟用户打句招呼，短。';

/**
 * 整句自报模板的默认值：版本号 + 一句醒来的短指令。
 *
 * 配置项 `announceTemplate` 可以整句换掉（不只是换人称）；`{version}` 会被换成
 * 插件版本号，版本读不到时就地去掉（多余空格会压成一个）。
 *
 * **默认值不许写「下一拍」**：那个时间是插件加载那一刻算出来的旧值，
 * 排期一变它就成了假话。要报排期就等下一次真排完再说，别在自报里写死。
 */
export const DEFAULT_ANNOUNCE_TEMPLATE = `dsh-ego {version} ${ANNOUNCE_INSTRUCTION}`;

/** 只认 `{version}` 一个占位符；别的 `{xxx}` 原样留着，看得见就知道没支持。 */
const VERSION_SLOT = '{version}';

/**
 * 按模板拼自报文本：`{version}` 换版本号，空格归一，前后 trim。
 *
 * 模板不合法（不是字符串 / 全是空白）时退回默认模板，绝不发一句空话出去。
 * @param {{version?: string}} facts
 * @param {string} [template]
 */
export function buildAnnounceText({ version = '' } = {}, template = DEFAULT_ANNOUNCE_TEMPLATE) {
  const body = typeof template === 'string' && template.trim() ? template : DEFAULT_ANNOUNCE_TEMPLATE;
  const ver = String(version ?? '').trim();
  const filled = body.split(VERSION_SLOT).join(ver);
  // 版本为空时 `dsh-ego {version} 刚重启完` 会留两个空格，归一成一个（换行不动）
  return filled.replace(/[ \t]+/g, ' ').trim();
}

/**
 * 日志里把「配置的模板」和「实际文本」分成两条，别混成一句。
 * @param {string} text
 * @param {string} [template]
 * @returns {string[]}
 */
export function buildAnnounceLog(text, template = DEFAULT_ANNOUNCE_TEMPLATE) {
  return [
    `开机自报：给主会话的指令 = ${String(template ?? '')}`,
    `开机自报：实际文本 = ${String(text ?? '')}`,
  ];
}

/**
 * 造一个「每进程实例最多成功报一次」的自报器。
 *
 * 「进程实例」靠 owner 指纹认（见 processInstanceFingerprint）：`lastOwner` 跟当前
 * `owner` 一样就跳过——热加载会重建 announcer，内存里的 sent 挡不住，只能靠落盘的指纹；
 * 指纹变了（pid 或启动时刻变，即真重启）才重发。发成功后用 `onSent` 把指纹交回去落盘。
 *
 * 不传 owner 时退回老行为（只靠内存 sent 挡同一次 apply 里的重复调用）。
 * @param {{
 *   enabled?: boolean,
 *   send: (text: string) => Promise<{ok: boolean, pending?: boolean, detail?: string}>,
 *   targetId?: () => string,
 *   log?: (line: string) => void,
 *   facts?: () => {version?: string},
 *   template?: string,
 *   owner?: string | (() => string),
 *   lastOwner?: string,
 *   onSent?: (owner: string) => void,
 * }} options
 */
export function createAnnouncer(options = {}) {
  const {
    enabled = true,
    send,
    targetId = () => '',
    log = () => {},
    facts = () => ({}),
    template = DEFAULT_ANNOUNCE_TEMPLATE,
    owner = '',
    lastOwner = '',
    onSent = () => {},
  } = options;

  let sent = false;

  /** 当前进程实例指纹；owner 允许传函数，每次求值，测试里能换。 */
  function currentOwner() {
    const raw = typeof owner === 'function' ? owner() : owner;
    return String(raw ?? '').trim();
  }

  async function announce() {
    if (!enabled) {
      log('开机自报：announceOnStart = false，这次不报');
      return { ok: false, skipped: true, reason: 'announceOnStart = false' };
    }
    if (sent) return { ok: false, skipped: true, reason: '这个进程已经报过一次' };
    const instance = currentOwner();
    const reported = String(lastOwner ?? '').trim();
    if (instance && reported && instance === reported) {
      log(`开机自报：同一进程实例（${instance}）已经报过，热加载不重发`);
      return { ok: false, skipped: true, reason: '同一进程实例已经报过（热加载不重发）' };
    }
    const target = String(targetId?.() || '').trim();
    if (!target) {
      log('开机自报：还没有目标会话，这次不发（等用户在私聊里说一句，等不到就一直不发）');
      return { ok: false, skipped: false, reason: '没有目标会话' };
    }
    const text = buildAnnounceText(facts(), template);
    let result;
    try {
      result = await send(text);
    } catch (error) {
      const detail = `开机自报抛错：${String(error?.message ?? error)}`;
      log(detail);
      return { ok: false, reason: detail };
    }
    if (result?.ok) {
      sent = true;
      // 指纹落盘：热加载会重建 announcer，下次靠 state 里的这个值挡住重复自报。
      // 写失败只记一行，不影响这次发送的结果。
      if (instance) {
        try {
          onSent(instance);
        } catch (error) {
          log(`开机自报：记录进程实例指纹失败：${String(error?.message ?? error)}`);
        }
      }
      for (const line of buildAnnounceLog(text, template)) log(line);
      log(`开机自报已发出（${target.slice(-8)}）`);
      return { ok: true, target, text };
    }
    const reason = result?.detail ?? result?.reason ?? '未知';
    // ask 把话排进了 pendingSayQueue：带上 queued，闸门据此在兜底那条路上开补发盯梢。
    // 注意 sent 仍然是 false——这句还没真发出去，不能算「已报」。
    if (result?.pending) {
      log(`开机自报没发出去：${reason}（已排进待发队列，等会话就绪补发）`);
      return { ok: false, queued: true, pending: true, text, reason };
    }
    log(`开机自报没发出去：${reason}`);
    return { ok: false, reason };
  }

  return {
    announce,
    get sent() {
      return sent;
    },
  };
}
