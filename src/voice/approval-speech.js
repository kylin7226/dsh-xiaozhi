/**
 * 语音审批的听写判定与播报（2026-12-08）。
 *
 * 改动原因：旧判定是「句子里出现 允许/好/行/对/嗯/ok 之一就放行」，于是
 * 「行，让我想想」「token 失败了」（ok 出现在单词里）都会批准一次工具调用。
 * 现在改成：
 *   - **先判拒绝**，再看允许；拒绝词出现在短句里就算拒绝（拒绝是安全的一侧）；
 *   - 允许必须是**整句**就是许可用语，不做子串匹配；
 *   - **敏感操作**（执行命令、删除类工具、命令里带高危片段）只认完整的
 *     「允许 / 同意 / 批准 / 确认」，「好」「行」「可以」这类随口的应答不算数；
 *   - 说不清就返回空串，由调用方交回桌面的审批卡。
 */

/** 去掉空白、标点和口头填充词，只留下要比较的字。 */
export function normalizeSpoken(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s，,。.！!？?、；;：:"'“”‘’～~…\-—–]/g, '')
    .replace(/^(嗯+|呃+|那个|这个|就是说|我是说)+/, '')
}

const DENY_CN = /(拒绝|不同意|不允许|不准许|不批准|不行|不要|不能|不可以|不了|不用|不对|不好|别|否决|取消|停止|先不|暂不)/
const DENY_EN = /\b(no|nope|deny|reject|cancel|stop|don'?t|do\s*not)\b/

const TAIL = '(?:吧|呀|啊|的|了|哦)?'
/** 敏感操作只认这些完整的许可用语。 */
const ALLOW_STRICT = new RegExp(`^(?:请)?(?:允许|同意|批准|确认|准许|放行|执行|执行吧|可以执行|同意执行|批准执行|yes|allow|approve|confirm|goahead)${TAIL}$`)
/** 普通操作还接受随口的应答（「好」「行」「可以」），同样必须是整句。 */
const ALLOW_LOOSE = new RegExp(`^(?:请)?(?:可以|好的?|行|行的?|没问题|是的?|ok|okay|sure|goahead|允许|同意|批准|确认|准许|放行|执行|执行吧|可以执行|同意执行|批准执行|yes|allow|approve|confirm)${TAIL}$`)
/**
 * @param {string} text ASR 整句
 * @param {{ strict?: boolean }} [options] `strict`：敏感操作，只认明确的许可用语
 * @returns {'allowed-once' | 'rejected' | ''}
 */
export function classifyApprovalAnswer(text, { strict = false } = {}) {
  const raw = String(text ?? '')
  if (!raw.trim()) return ''
  // 拒绝先判，而且对整句做子串判断：拒绝是安全的一侧，宁可多拒绝。
  const value = normalizeSpoken(raw)
  if (!value) return ''
  if (DENY_CN.test(value) || DENY_EN.test(value)) return 'rejected'
  // 允许按小句判断：「可以，没问题」每一小句都是许可才算；有一小句不是就不算。
  const clauses = raw.split(/[，,。！!？?；;]/).map(normalizeSpoken).filter(Boolean)
  if (clauses.length === 0) return ''
  const isAllow = (clause) => ALLOW_STRICT.test(clause) || (!strict && ALLOW_LOOSE.test(clause))
  return clauses.every(isAllow) ? 'allowed-once' : ''
}

/** 高危命令片段：出现任何一个都按敏感操作处理（要求明确说「允许」）。 */
const DANGEROUS_COMMAND =
  /(\brm\s+(-[a-z]*r[a-z]*|-r)|\bsudo\b|\bmkfs\b|\bdd\s+if=|\bshutdown\b|\breboot\b|\bchmod\s+[0-7]*77|\bgit\s+push\b[^&|;]*--force|\bcurl\b[^|]*\|\s*(ba|z)?sh|\bwget\b[^|]*\|\s*(ba|z)?sh|>\s*\/dev\/(sd|nvme|disk|mmc))/i
const SHELL_TOOL = /(bash|shell|pwsh|powershell|terminal|command|cmd)/i
const DESTRUCTIVE_TOOL = /(delete|remove|destroy|wipe|uninstall|drop|truncate)/i

/**
 * 这次审批是不是敏感操作。只看工具名与参数字符串，不依赖任何宿主内部对象。
 * @param {string} name 工具名
 * @param {string} argumentsText 工具参数（`tool/call` 事件的 `arguments`，JSON 字符串）
 */
export function isSensitiveTool(name, argumentsText = '') {
  const tool = String(name ?? '')
  if (SHELL_TOOL.test(tool)) {
    return true
  }
  if (DESTRUCTIVE_TOOL.test(tool)) return true
  return DANGEROUS_COMMAND.test(String(argumentsText ?? ''))
}

const clip = (value, max = 90) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 把工具调用念成一句用户听得懂的话。
 * 认识的字段用中文说法，其余给「工具名 + 前几个参数」；参数坏了就只念工具名。
 */
export function describeToolCall(name, argumentsText = '') {
  const tool = String(name ?? '')
  let args = {}
  try {
    const parsed = JSON.parse(String(argumentsText ?? ''))
    args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    args = {}
  }
  const first = (keys) => keys.map((key) => args[key]).find((value) => typeof value === 'string' && value.trim())
  const command = first(['command', 'cmd', 'script'])
  if (command) return `运行命令：${clip(command)}`
  const path = first(['path', 'file_path', 'filePath', 'fileName', 'target'])
  if (path) return `${/read|list|search|glob|grep|find/i.test(tool) ? '访问' : '修改'}文件：${clip(path)}`
  const url = first(['url', 'uri', 'link'])
  if (url) return `访问网址：${clip(url)}`
  const query = first(['query', 'pattern', 'keyword', 'keywords', 'q'])
  if (query) return `搜索：${clip(query)}`
  const entries = Object.entries(args).filter(([, value]) => value !== null && value !== undefined)
  if (entries.length === 0) return `调用工具 ${tool}`
  const text = entries.map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join('，')
  return `调用工具 ${tool}：${clip(text)}`
}
