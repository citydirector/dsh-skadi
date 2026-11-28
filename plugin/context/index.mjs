/**
 * skadi-context — one work-type card per request, chosen by code.
 *
 * Every genuine user message is classified again (keyword tables plus
 * workspace signals); the chosen card is a runtime context, so the agent loop
 * re-sends it only when the card changes and the cached system prompt is
 * untouched. Ties and unmatched messages get the short general card; the
 * model is never asked to classify itself. `/card <名字>` pins a card for the
 * session, `/card auto` unpins it.
 */

import { existsSync, readdirSync } from "node:fs"
import { extname, join } from "node:path"
import z from "@deepseek-ai/schemastery"

export const name = "skadi-context"
export const inject = ["systemPrompt"]

export const Config = z.object({
  enabled: z.boolean().default(true),
})

const CONTEXT_ORDER = 240

/** Five fields per card: tools, required checks, output, stop conditions, risk. */
export const CARDS = {
  qa: {
    title: "问答查询",
    tools: "检索、读文件、web_search / web_fetch；不改文件。",
    verify: "每个事实都有来源（本会话工具结果、检索命中、博士亲口说）；时效信息先联网核实。",
    output: "先给结论，再给依据；推断标「推断」；查不到就说查不到。",
    stop: "问题答完即停，不顺手改东西。",
    risk: "低。",
  },
  code: {
    title: "代码修改",
    tools: "读文件、grep、edit / apply_patch、shell 跑构建与测试。",
    verify: "修复：先查证现状、定位根因，再计划，再改。构建：直接产出，然后跑起来验证。改完必须跑相关测试或最小复现。",
    output: "改了什么、为什么、怎么验证的、还剩什么；未验证的不说成功。",
    stop: "同一错误三次无进展就停下汇报；超出要求的改动先问。",
    risk: "中。删除、迁移、改公共接口前先问。",
  },
  ops: {
    title: "运维系统",
    tools: "shell（带超时）、读配置、查进程与日志。",
    verify: "改动前记录现状，改动后复查；服务类改动要确认真的起来了。",
    output: "执行了哪些命令、结果、当前状态、如何回滚。",
    stop: "任何不可逆操作（删除、重启生产服务、改系统设置）先问；超时与非零退出如实报告。",
    risk: "高。",
  },
  ui: {
    title: "桌面网页",
    tools: "桌面与浏览器自动化工具、截图、无障碍树。",
    verify: "每次动作后重新取快照确认结果，不凭「点了应该就好了」汇报。",
    output: "做了哪些操作、最终界面状态、没做成的步骤。",
    stop: "要付款、发消息、提交表单、登录时先问；界面和预期不符就停。",
    risk: "中到高，会打断博士正在用的界面。",
  },
  doc: {
    title: "文档配置报告",
    tools: "读文件、检索、write / edit。",
    verify: "引用的路径、命令、版本、数字都核对过来源；配置改完用工具读回确认。",
    output: "成品本身；入库内容只写技术理由，不写本机私有信息和事情经过。",
    stop: "交付成品即停；结构性大改先给提纲请博士定。",
    risk: "低到中。",
  },
  chat: {
    title: "闲聊",
    tools: "通常不需要工具。",
    verify: "涉及事实时同样要有来源。",
    output: "简短自然。",
    stop: "博士转入具体任务时按新任务处理。",
    risk: "低。",
  },
  general: {
    title: "通用",
    tools: "按需。",
    verify: "事实要有来源；改动要验证。",
    output: "先结论后过程。",
    stop: "目标不清时先问一句再动手。",
    risk: "按操作判断；不可逆的先问。",
  },
}

const ALIASES = { 问答: "qa", 查询: "qa", 代码: "code", 运维: "ops", 系统: "ops", 桌面: "ui", 网页: "ui", 文档: "doc", 配置: "doc", 报告: "doc", 闲聊: "chat", 通用: "general" }

const TABLE = {
  code: /(修复|修一下|调试|重构|报错|出错|崩溃|bug|堆栈|traceback|编译|构建|测试|单测|函数|接口|模块|代码|写一个|实现|开发|脚本|插件|组件|PR\b|commit|diff|lint|类型错误|fix|debug|refactor|implement|build|compile|test)/gi,
  ops: /(安装|卸载|部署|重启|服务|进程|端口|日志|磁盘|权限|环境变量|注册表|防火墙|docker|wsl|ssh|nginx|systemd|计划任务|驱动|升级系统|winget|scoop|choco|apt\b|install|deploy|restart|service)/gi,
  ui: /(点击|点一下|打开.*(网页|网站|浏览器|应用|窗口)|截图|界面|窗口|浏览器|网页上|填表|表单|登录|下单|桌面|鼠标|click|browser|screenshot)/gi,
  doc: /(文档|README|说明|报告|总结|整理|翻译|润色|配置文件|yaml|yml|json|toml|markdown|写.*(文章|邮件|方案)|大纲|doc\b|report|config)/gi,
  qa: /(是什么|为什么|怎么回事|如何|怎么|哪个|多少|区别|对比|查一下|查查|搜一下|有没有|能不能|是否|\?|？|what|why|how|which)/gi,
  chat: /^(你好|早|晚安|在吗|哈+|嗯+|谢谢|辛苦了|好的|ok|hi|hello|thanks)[!！。.~～\s]*$/i,
}

function hits(re, text) {
  re.lastIndex = 0
  return (String(text).match(re) ?? []).length
}

/** Workspace signals: a git repository with mostly source files leans to code. */
export function workspaceSignal(cwd) {
  if (!cwd || !existsSync(cwd)) return {}
  const git = existsSync(join(cwd, ".git"))
  let source = 0
  let docs = 0
  try {
    for (const entry of readdirSync(cwd).slice(0, 200)) {
      const ext = extname(entry).toLowerCase()
      if ([".js", ".mjs", ".ts", ".tsx", ".py", ".rs", ".go", ".java", ".cs", ".cpp", ".c", ".ps1", ".sh"].includes(ext)) source += 1
      if ([".md", ".txt", ".docx", ".yml", ".yaml", ".toml"].includes(ext)) docs += 1
    }
  } catch { /* unreadable directory */ }
  return { git, source, docs }
}

/**
 * Pick a card. Scores are keyword hits; workspace signals break near-ties
 * toward code or docs. A tie between the top two returns the general card.
 */
export function classify(text, signal = {}) {
  const t = String(text ?? "").trim()
  if (t === "") return "general"
  if (TABLE.chat.test(t)) return "chat"
  const score = {
    code: hits(TABLE.code, t) * 2,
    ops: hits(TABLE.ops, t) * 2,
    ui: hits(TABLE.ui, t) * 2,
    doc: hits(TABLE.doc, t) * 2,
    qa: hits(TABLE.qa, t),
  }
  if (signal.git && signal.source > signal.docs) score.code += 1
  else if (signal.docs > signal.source) score.doc += 1
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1])
  const [first, second] = ranked
  if (first[1] <= 1) return t.length < 20 ? "chat" : "general"
  if (first[1] === second[1]) return "general"
  return first[0]
}

export function renderCard(key, pinned) {
  const c = CARDS[key] ?? CARDS.general
  return [
    `当前工作类型：${c.title}${pinned ? "（博士已钉住）" : "（skadi-context 按最新一条消息判定，变化时会更新）"}`,
    `- 工具：${c.tools}`,
    `- 必做验证：${c.verify}`,
    `- 输出：${c.output}`,
    `- 停止条件：${c.stop}`,
    `- 风险：${c.risk}`,
  ].join("\n")
}

/** `/card 代码` → "code"; `/card auto` → null; anything else → undefined. */
export function parsePin(text) {
  const m = String(text ?? "").trim().match(/^\/card\s+(\S+)\s*$/i)
  if (!m) return undefined
  const v = m[1].toLowerCase()
  if (v === "auto" || v === "自动") return null
  if (CARDS[v]) return v
  if (ALIASES[m[1]]) return ALIASES[m[1]]
  const byTitle = Object.entries(CARDS).find(([, c]) => c.title === m[1])
  return byTitle ? byTitle[0] : undefined
}

export function apply(ctx, config) {
  if (!config.enabled) return
  const perSession = new Map()
  const keyOf = agent => String(agent?.session?.id ?? agent?.id ?? "default")
  const cwdOf = (agent) => {
    try { return ctx.get?.("workingDirectory")?.get(agent.session) } catch { return agent?.options?.cwd }
  }
  const isChild = agent => Boolean((agent?.options?.subagentDepth ?? 0) > 0 || agent?.options?.meta?.origin === "subagent")

  ctx.systemPrompt.context({
    name: "skadi-context:card",
    order: CONTEXT_ORDER,
    interpolate: false,
    text: (context) => {
      const s = context.agent ? perSession.get(keyOf(context.agent)) : undefined
      if (!s) return ""
      return renderCard(s.pinned ?? s.card, s.pinned != null)
    },
  })

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next()
    if (decision?.kind === "reject" || isChild(payload.agent)) return decision
    const users = (decision.messages ?? []).filter(m => m.role === "user" && m.source?.kind === "user")
    if (users.length === 0) return decision
    const text = users.map(m => (typeof m.content === "string" ? m.content : (m.content ?? []).map(b => b.text ?? "").join("\n"))).join("\n")
    const key = keyOf(payload.agent)
    const s = perSession.get(key) ?? { card: "general", pinned: undefined }
    const pin = parsePin(text)
    if (pin !== undefined) s.pinned = pin ?? undefined
    else {
      const card = classify(text, workspaceSignal(cwdOf(payload.agent)))
      if (card !== s.card) {
        s.card = card
        const track = ctx.get?.("skadiTrack")
        const root = cwdOf(payload.agent)
        if (track && root && track.load(root).task) track.logEvent(root, "card", { card })
      }
    }
    perSession.set(key, s)
    return decision
  }, { prepend: true })
}
