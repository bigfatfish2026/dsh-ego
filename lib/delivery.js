/**
 * 投递闸：判断「已经批过的事」现在能不能递出去。
 *
 * 为什么要单独一层：ego 里有两类动作——
 *   1. 生成新念头（propose → gate → judge），花钱、看时段，峰价/安静时段该拦；
 *   2. 执行已经批过的事（pending 补发、开票申请、夜间队列 drain、早上汇总），
 *      只是 followup 一句话/一份申请，不该再被「省钱」或「主会话正在跑」挡住。
 * 两条路以前共用一套判据，结果已批的活被 status / 峰价卡住。这里把「投递能不能成」
 * 收成一处，谁要递东西就调它，别再各写一份 status 判断。
 *
 * 宿主 AgentStatus 的真实枚举只有两个值：`'idle' | 'running'`
 * （~/.nvm/.../node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:136）。
 * running 会话的 followup 会在下一轮取（dsh-subagent/src/index.ts:364
 * 「A running target receives it at its next step」），不用等它 idle。
 * 所以：
 *   · 只有「不在活表」必须拦（没有 agent 可投）；
 *   · waiting / blocked 这类「收了也排不进去」的阻塞态先列着，宿主真加了照拦；
 *   · 认不出的新状态一律放行——宁可让它排队，也别让一个没见过的枚举值把已批的事卡死。
 */

/** 宿主以后真加了这些状态时，投递才继续拦（当前枚举里没有，见文件头） */
export const DELIVERY_BLOCKED_STATUSES = Object.freeze(['waiting', 'blocked']);

/**
 * @param {object|undefined|null} agent 活表里的 agent
 * @returns {'' | 'missing' | string} '' = 可投；'missing' = 不在活表；其余是阻塞态的原文
 */
export function deliveryBlock(agent) {
  if (!agent) return 'missing';
  const status = agent.status;
  if (status === undefined || status === null) return '';
  const one = String(status).trim().toLowerCase();
  if (!one) return '';
  return DELIVERY_BLOCKED_STATUSES.includes(one) ? one : '';
}

/**
 * 目标会话是不是用户显式选定的：配置写死的 targetSession，或监听到私聊后学到的。
 * 私聊限制（privateOnly）对它是豁免的——学目标会话那一步已经按私聊筛过
 * （engines/lifecycle.js:201），后面 scopeOf 一时读不到（偏好文件缺、缓存过期）
 * 不能反过来把已批的投递判成群聊丢掉。
 *
 * @param {string} id 目标会话 id
 * @param {{pinned?: string, learned?: string}} [chosen] 配置写死的 / 学到的目标会话
 * @returns {boolean}
 */
export function isPinnedTarget(id, { pinned = '', learned = '' } = {}) {
  const one = String(id ?? '').trim();
  if (!one) return false;
  return one === String(pinned ?? '').trim() || one === String(learned ?? '').trim();
}
