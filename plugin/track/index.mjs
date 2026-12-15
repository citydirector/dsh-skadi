/**
 * skadi-track — the task frame, the ledger, the inbox and the debts that
 * keep them filled.
 *
 * The model's duty is to empty a queue, not to remember: hooks observe
 * events, register what is owed, remind once before the next step, and steer
 * back once if the turn tries to end with something still owed.
 *
 * Tools: `frame_update`, `ledger_update` (flat arguments, one action each).
 * Service: `skadiTrack` (read state, add board items, add facts) for
 * skadi-council and other plugins; read it with `ctx.get`.
 */

import { randomUUID } from "node:crypto"
import { basename } from "node:path"
import z from "@deepseek-ai/schemastery"
import * as store from "./store.mjs"

export const name = "skadi-track"
export const inject = ["tools"]

export const Config = z.object({
  enabled: z.boolean().default(true),
  minTodos: z.number().default(3).description("todo 至少几项时自动开始记录。"),
  repeatFailures: z.number().default(3).description("同一命令连续失败几次记一次坑。"),
  windowTokens: z.number().default(200000).description("模型上下文窗口 W。"),
  outputReserve: z.number().default(8192).description("输出预留 O。"),
  thresholdRatio: z.number().default(0.8).description("与 weave 一致的触发比例。"),
  headroomTokens: z.number().default(33000).description("与 weave 一致的余量 H。"),
  marginTokens: z.number().default(12000).description("预警线 = 触发线 T 减去这个值。"),
  steerOnStop: z.boolean().default(true).description("结束前仍欠账时拉回一次。"),
  quietReminders: z.boolean().default(true).description("安静模式：同样的提醒不重复推送，只推新增或内容变了的条目；压缩后锚点必推一次。关闭则每次变化都整组重推。"),
})

const SOURCE = { kind: "skadi-track" }
const SHELLS = { bash: "command", pwsh: "command", pwsh_run: "script" }
const OWN_TOOLS = new Set(["frame_update", "ledger_update"])
const READ_ONLY_TOOLS = new Set(["read", "glob", "grep", "get_goal", "list_agents"])
/** The remedy (compaction) and the ways to ask for help or wait: never gated. */
const RESCUE_TOOLS = new Set(["context_compact", "ask_user_question", "wait_agent"])
/**
 * Gateway tools run programs that call other tools, including frame_update and
 * ledger_update. In a harness where the model can only call these directly
 * (PTC), denying them locks the ledger tools out and the debt can never be
 * paid. They pass with a notice instead of being denied.
 */
const GATEWAY_TOOLS = new Set(["run_code", "cua_run_code"])
/** Consecutive denials per session after which one call is let through. */
const GATE_FAIL_OPEN_AFTER = 3

const DEBT_TEXT = {
  status: "当前状态（ledger_update action=set_status）",
  next: "下一步（ledger_update action=set_next）",
  frame: "博士插话的分类（frame_update，带 interjection）",
  decision: "计划改动的决定与原因（ledger_update action=add_decision）",
  pitfall: "反复失败的坑（ledger_update action=add_pitfall）",
  subagent: "子代理回报的抽查与冲突检查（ledger_update action=add_fact，或 action=checked_subagent）",
}

/**
 * Error and warning words in tool output. FAIL is not here: as a bare word it
 * shows up in test names ("ok 3 - a real FAIL does"); test failures are read
 * from the frameworks' own status and summary lines in TEST_FAILURE instead.
 */
const SIGNAL_OUTPUT = /\b(Error|Traceback|Exception|panic|warning|WARN)\b|\b\d+\s+(skipped|pending)\b|(^|\s)(SKIP|skipped)\b/
/**
 * Test-framework failure lines: TAP "not ok" (not "# TODO") and "# fail N",
 * node:test "ℹ fail N", jest/vitest "FAIL <file>" and "Tests: N failed",
 * pytest "FAILED <id>" and "== N failed ... ==", go "--- FAIL:" and "FAIL <pkg>",
 * mocha "N failing", cargo "test result: FAILED", unittest "FAILED (failures=N)",
 * and counters such as "PASS 40 FAIL 2" or "failures: 3". Zero counters are
 * stripped by ZERO_COUNT before this runs.
 */
const TEST_FAILURE = [
  // status lines, upper case as the frameworks print them
  new RegExp([
    "^\\s*(✖|×|❌)?\\s*FAIL(ED)?\\b",
    "^\\s*--- FAIL\\b",
    "\\btest result: FAILED\\b",
    "\\bBUILD FAILED\\b",
  ].join("|")),
  // TAP status and counters, any case
  new RegExp([
    "^\\s*not ok\\b(?!.*#\\s*TODO\\b)",
    "^\\s*(#|ℹ)?\\s*fail(ed|ures?)?\\s*[:=]?\\s*0*[1-9]\\d*\\b",
    "\\bFAIL(ED|URES?|S)?\\s*[:=]?\\s*\\(?\\s*(failures=)?0*[1-9]\\d*\\b",
    "\\b0*[1-9]\\d*\\s+(failed|failures?|failing)\\b",
  ].join("|"), "i"),
]
/** Lines that are never findings: passing TAP / node:test lines (test names), subtest headers, git line-ending notices. */
const OUTPUT_NOISE = new RegExp([
  "^\\s*ok\\s+\\d+\\b",
  "^\\s*✔",
  "^\\s*#\\s*Subtest:",
  "\\b(LF will be replaced by CRLF|CRLF will be replaced by LF)\\b",
  "^\\s*The file will have its original line endings in your working directory",
].join("|"), "i")
/**
 * Zero counters in test summaries ("PASS 42 FAIL 0", "0 failed", "errors: 0")
 * report the absence of a problem; they are removed before the signals run.
 */
const ZERO_WORD = "(?:FAIL(?:ED|URES?|S|ING)?|ERRORS?|WARN(?:INGS?|S)?|SKIP(?:PED|S)?|PENDING|EXCEPTIONS?)"
const ZERO_COUNT = new RegExp(`\\b${ZERO_WORD}\\b\\s*[:=]?\\s*0+(?![\\d.])|\\b0+\\s+${ZERO_WORD}\\b`, "gi")
export function outputSignal(line) {
  const text = String(line)
  if (OUTPUT_NOISE.test(text)) return false
  const rest = text.replace(ZERO_COUNT, " ")
  return SIGNAL_OUTPUT.test(rest) || TEST_FAILURE.some(re => re.test(rest))
}
const SIGNAL_DIFF = /\|\|\s*true\b|catch\s*(\([^)]*\))?\s*\{\s*\}|--force\b|\bTODO\b|\bFIXME\b|\bXXX\b/
/**
 * Assistant prose that reports a workaround taken, something left for later,
 * or a side issue found. Explanatory prose that merely contains 绕过 / 顺带 /
 * 暂时 / workaround ("这个参数用来绕过代理", "顺带一提") is not a finding: the
 * phrase has to describe something done or left behind.
 */
const SIGNAL_SPEECH = new RegExp([
  // a workaround that was actually taken
  "(先|暂时|临时|暂且|只好|姑且)(先)?(绕过|跳过|屏蔽|注释掉|关掉|禁用|写死|硬编码|忽略|吞掉|打桩|mock)",
  "(已经?|我)?绕过(了|去了)",
  "绕过去(了)?|绕开了",
  // something left behind
  "回头再(修|改|处理|看|补|弄|查|说)|留到(以后|后面|下次|之后)|以后再(修|改|处理|补)|先不(修|管|处理)|暂不(修|处理)|没(来得及|顾上)(修|改|处理)",
  // a side issue found or touched
  "(另外|顺便|顺带|顺手)(还)?发现|(顺便|顺带|顺手)(把\\S{1,20})?(修|改|处理|删|加)(了|掉)",
  // English
  "\\b(used|added|applied|put in|went with|took) (a |the )?(temporary |quick )?(workaround|hack)\\b|\\bworked around\\b",
  "\\b(skipped|disabled|stubbed|mocked|hard-?coded|commented out|ignored|bypassed|silenced)\\b.*\\b(for now|temporarily)\\b",
  "\\b(for now|temporarily),? (i |we )?(skipped|disabled|stubbed|mocked|hard-?coded|commented out|ignored|bypassed|silenced)\\b",
  "\\b(left|leaving|deferred)\\b.*\\b(for later|as a follow-?up|for another time)\\b|\\b(also|incidentally) (found|noticed)\\b",
].join("|"), "i")
export function speechSignal(line) { return SIGNAL_SPEECH.test(String(line)) }
/**
 * A claim that the whole task is finished or delivered. Bare "完成" / "做完" /
 * "done" about one small step is not one; see doneClaim() for the milestone case.
 */
const DONE_CLAIM = new RegExp([
  "(全部|全都|都已?经?|所有\\S{0,6}都已?经?|已经?全部|整体|整个任务都?已?经?|(?<!子)任务(已经?|都)?)(完成|做完|搞定|结束)",
  "(已经?|均已|都已)?(完成|做完)(了)?(全部|所有)",
  "已经?(交付|交差)|交付(完成|完毕|了)|可以交付|大功告成|收工了?",
  "\\b(all|everything)( (tasks?|milestones?|work|items?|steps?|of (it|them)))?( (is|are|has been|have been))? (now )?(done|complete|completed|finished)\\b",
  "\\b(the |this )?(whole |entire )?(task|job|work) (is|has been) (now )?(fully )?(done|complete|completed|finished)\\b",
  "\\b(fully|all) delivered\\b|\\bready to (ship|deliver)\\b|\\b(all|everything) wrapped up\\b",
].join("|"), "i")
/** A completion word, for a sentence that also names an open milestone. */
const DONE_WORD = /完成|做完|搞定|弄好|修好|\b(done|complete|completed|finished|fixed)\b/i
/** Negated or partial completion: "还没完成", "未完成", "not done yet", "部分完成". */
const NOT_DONE = /(没有?|未|尚未|还没有?|不|没能|无法|部分|一半|基本)(全部|都|能)?(完成|做完|搞定|弄好|修好|交付)|\b(not|never|isn't|aren't|wasn't|hasn't|haven't)( (yet|been|fully|quite|all|entirely|everything|is|are))* (done|complete|completed|finished|delivered|fixed)\b|\b(incomplete|unfinished|partially)\b/i

/**
 * Whether the reply claims completion in a way the open milestones contradict:
 * an explicit whole-task or delivery claim, or a completion word in the same
 * sentence as an open milestone's id or title. Negated sentences never count.
 */
export function doneClaim(text, open = []) {
  const sentences = String(text ?? "").split(/[\r\n]+|[。！？!?；;]|\.(?:\s|$)/).map(x => x.trim()).filter(Boolean)
  const names = open.flatMap(m => [m.id, m.title]).filter(n => typeof n === "string" && n.trim().length >= 2).map(n => n.trim().toLowerCase())
  return sentences.some((line) => {
    // Negation is judged per clause: "M-001 做完了，M-002 还没完成" still claims M-001.
    const clauses = line.split(/[，,、]/).filter(c => c.trim() && !NOT_DONE.test(c))
    if (clauses.some(c => DONE_CLAIM.test(c))) return true
    if (!clauses.some(c => DONE_WORD.test(c))) return false
    // The open milestone must be named outside a negated clause.
    const kept = clauses.join(" ").toLowerCase()
    return names.some(n => kept.includes(n))
  })
}

function textOf(content) {
  if (typeof content === "string") return content
  return (content ?? []).map(b => (b.type === "text" ? b.text : "")).join("\n")
}

function excerpt(text, lines = 3) {
  return String(text).split(/\r?\n/).map(s => s.trimEnd()).filter(Boolean).slice(0, lines).join("\n").slice(0, 400)
}

/**
 * The doctor's own new messages in a pre-step batch: source.kind "user"
 * (typed in a client or sent through the SDK), no producer-declared context
 * form, and some non-blank text. Plugin notices, compaction checkpoints,
 * relays and blank or image-only messages are not interjections.
 */
export function doctorMessages(messages) {
  return (messages ?? [])
    .filter(m => m?.role === "user" && m.source?.kind === "user" && !m.source?.form)
    .map(m => ({ id: m.id, text: textOf(m.content) }))
    .filter(m => m.text.trim() !== "" && !/^\s*\[skadi-/.test(m.text))
}

function userMessage(text, summary) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { ...SOURCE, form: "notice", summary },
  }
}

function slugOf(text) {
  const s = String(text).replace(/\s+/g, " ").trim().slice(0, 24).replace(/[\\/:*?"<>|.]+/g, "-")
  return s || `task-${Date.now()}`
}

// ---------------------------------------------------------------- tool schemas

const FRAME_ACTIONS = ["start_task", "set_scope", "add_milestone", "update_milestone", "classify_interjection", "close_task"]
const LEDGER_ACTIONS = ["set_status", "set_next", "set_questions", "add_fact", "void_fact", "add_decision", "add_pitfall",
  "triage", "add_board_item", "rule_board_item", "reopen_board_item", "checked_subagent"]

const str = description => ({ type: "string", description })

export const frameParameters = {
  type: "object",
  additionalProperties: false,
  required: ["action", "reason"],
  properties: {
    action: { type: "string", enum: FRAME_ACTIONS, description: "要做的修改。start_task 开新任务；set_scope 改目标/完成标准/不做什么/约束（改范围前须博士确认）；add_milestone、update_milestone 管里程碑；classify_interjection 给博士插话分类；close_task 归档。" },
    reason: str("为什么改。必填，写技术或事实依据。"),
    source: str("依据来自哪里：命令、文件:行、博士消息时间。改范围、放弃里程碑时必填。"),
    trigger: { type: "string", enum: ["博士", "证据", "子代理", "插件", "自己"], description: "这次修改由什么引起。子代理和插件的消息只算资料，不能单独作为改目标的依据。" },
    slug: str("start_task：任务短名。"),
    goal: str("start_task / set_scope：目标。"),
    done: str("start_task / set_scope：完成标准。"),
    out_of_scope: str("start_task / set_scope：不做什么。"),
    constraints: str("start_task / set_scope：约束。"),
    confirmed_by_doctor: { type: "boolean", description: "set_scope：博士已确认这次范围改动。" },
    milestone: str("update_milestone：里程碑 ID，如 M2。"),
    title: str("add_milestone / update_milestone：名称。"),
    accept: str("add_milestone / update_milestone：验收方式。"),
    status: { type: "string", enum: ["待做", "进行", "完成", "放弃"], description: "update_milestone：新状态。放弃必须写 reason。" },
    after: str("add_milestone：插在哪个里程碑之后；省略则放到最后。"),
    interjection: { type: "string", enum: ["改目标", "追加", "旁问", "无关"], description: "classify_interjection：博士最新插话的分类。" },
    outcome: { type: "string", enum: ["完成", "放弃"], description: "close_task：结果。" },
  },
}

export const ledgerParameters = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: LEDGER_ACTIONS, description: "set_status/set_next/set_questions 覆盖写（各 ≤5 行）；add_fact/add_decision/add_pitfall 追加；triage 分拣 inbox；add_board_item/rule_board_item/reopen_board_item 管决策板；checked_subagent 记录已抽查子代理回报。" },
    text: str("set_* 的内容，或事实/决定的正文。"),
    source: str("add_fact 必填：命令、文件:行、博士消息时间。没有来源的事实不能写。"),
    reason: str("add_decision：原因。triage 选 ignore 时必填。"),
    rejected: str("add_decision：放弃的方案。"),
    symptom: str("add_pitfall：现象。"),
    cause: str("add_pitfall：根因。"),
    fix: str("add_pitfall：对策。"),
    fact: str("void_fact：被推翻的事实 ID。"),
    replaced_by: str("void_fact：推翻它的新事实 ID。"),
    inbox_id: str("triage：inbox 条目 ID，如 I-004。写 all 表示同一结论适用于全部。"),
    as: { type: "string", enum: ["pitfall", "milestone", "board", "ignore"], description: "triage：分拣为坑、新里程碑、决策项或忽略。" },
    question: str("add_board_item：一句话问题（白话，术语附半句解释）。"),
    why: str("add_board_item：为什么要博士定，≤2 行。"),
    options: { type: "array", items: { type: "string" }, description: "add_board_item：选项，每项一行写代价，如「A：……代价……」。" },
    recommend: str("add_board_item：我的推荐和理由（必填）。"),
    fallback: str("add_board_item：不回复时的默认。"),
    blocking: { type: "boolean", description: "add_board_item：是否阻塞。" },
    affects: str("add_board_item：影响哪些里程碑。"),
    board_id: str("rule_board_item / reopen_board_item：决策项 ID，如 Q-003。"),
    ruling: str("rule_board_item：博士原话。"),
    evidence: str("reopen_board_item：复议的证据与来源。"),
    milestone: str("关联的里程碑 ID。"),
  },
}

const OUTPUT = {
  schema: { type: "object", additionalProperties: false, properties: { text: { type: "string" } }, required: ["text"] },
  render: (_args, value) => [{ type: "text", text: value.text }],
}

// ---------------------------------------------------------------- core logic (pure over state)

export function createTracker(config, io) {
  /** Per-session volatile state: what was already reminded and steered. */
  const sessions = new Map()
  const vol = key => {
    let v = sessions.get(key)
    if (!v) { v = { remindedDebts: "", steeredTurn: -1, lastAssistantSeq: -1, failures: new Map(), seenCompactions: 0, sawFirstStep: false, gateDenies: 0, gateNoticeSig: "", remindedFindings: new Map(), anchorSig: "", anchorForce: false }; sessions.set(key, v) }
    return v
  }

  function withState(root, fn) {
    const state = store.load(root)
    const result = fn(state) ?? {}
    const { dirty, ...rest } = result
    if (dirty !== false) store.save(root, state)
    return rest
  }

  function addDebt(task, kind, why) {
    task.debts ??= []
    if (!task.debts.some(d => d.kind === kind)) task.debts.push({ kind, why, time: store.stamp() })
  }

  function clearDebt(task, ...kinds) {
    task.debts = (task.debts ?? []).filter(d => !kinds.includes(d.kind))
  }

  function addInbox(state, signal, where, text) {
    const task = state.task
    const ex = excerpt(text)
    if (task.inbox.some(i => i.signal === signal && i.where === where && i.excerpt === ex)) return
    const current = task.milestones.find(m => m.status === "进行")?.id
    task.inbox.push({ id: store.nextId(state, "I"), signal, where, excerpt: ex, time: store.stamp(), milestone: current })
  }

  function ensureTask(state, originText, why) {
    if (state.task) return false
    state.task = store.emptyTask(slugOf(originText))
    if (originText) state.task.origin.push({ time: store.stamp(), text: originText })
    state.task.changes.push({ time: store.stamp(), what: "开始记录", reason: why, trigger: "插件" })
    addDebt(state.task, "status", why)
    addDebt(state.task, "next", why)
    return true
  }

  // ---- tool bodies

  function frameUpdate(root, args) {
    return withState(root, (state) => {
      const a = args
      const reject = text => ({ text: `未修改：${text}`, dirty: false })
      if (a.action !== "start_task" && !state.task) return reject("当前没有活动任务，先用 action=start_task。")
      const task = state.task
      const change = (what, trigger = a.trigger ?? "自己") => task.changes.push({ time: store.stamp(), what, reason: a.reason, trigger })
      switch (a.action) {
        case "start_task": {
          if (state.task && state.task.status === "active" && state.task.milestones.length > 0) {
            return reject(`已有活动任务「${state.task.slug}」。先 close_task，或继续它。`)
          }
          const origin = state.task?.origin ?? []
          state.task = { ...store.emptyTask(a.slug || slugOf(a.goal)), origin }
          Object.assign(state.task, { goal: a.goal ?? "", done: a.done ?? "", outOfScope: a.out_of_scope ?? "", constraints: a.constraints ?? "" })
          state.task.changes.push({ time: store.stamp(), what: "立项", reason: a.reason, trigger: a.trigger ?? "博士" })
          addDebt(state.task, "status", "新任务")
          addDebt(state.task, "next", "新任务")
          return { text: `已立项「${state.task.slug}」。接下来用 add_milestone 写计划，再用 ledger_update 写当前状态和下一步。` }
        }
        case "set_scope": {
          if (task.goal && !a.confirmed_by_doctor) return reject("改范围需要博士确认。先把改动写成决策项（ledger_update action=add_board_item），拍板后再改，并带 confirmed_by_doctor=true。")
          if (!a.source) return reject("改范围必须写 source。")
          for (const [k, f] of [["goal", "goal"], ["done", "done"], ["out_of_scope", "outOfScope"], ["constraints", "constraints"]]) {
            if (a[k] !== undefined) task[f] = a[k]
          }
          change("改范围")
          return { text: "范围已更新。" }
        }
        case "add_milestone": {
          if (!a.title) return reject("缺 title。")
          const m = { id: store.nextId(state, "M"), title: a.title, accept: a.accept ?? "", status: "待做", note: "" }
          const at = a.after ? task.milestones.findIndex(x => x.id === a.after) : -1
          if (at >= 0) task.milestones.splice(at + 1, 0, m)
          else task.milestones.push(m)
          change(`新增 ${m.id} ${m.title}`)
          return { text: `已新增 ${m.id}。` }
        }
        case "update_milestone": {
          const m = task.milestones.find(x => x.id === a.milestone)
          if (!m) return reject(`没有里程碑 ${a.milestone}。`)
          if (a.status === "放弃" && !a.reason) return reject("放弃里程碑必须写原因。")
          const before = m.status
          if (a.title) m.title = a.title
          if (a.accept) m.accept = a.accept
          if (a.status) m.status = a.status
          if (a.status === "放弃") m.note = a.reason
          change(`${m.id} ${before}→${m.status}`)
          if (a.status && a.status !== before) { addDebt(task, "status", `${m.id} ${before}→${m.status}`); addDebt(task, "next", `${m.id} ${before}→${m.status}`) }
          return { text: `${m.id} 已更新为「${m.status}」。` }
        }
        case "classify_interjection": {
          if (!a.interjection) return reject("缺 interjection。")
          change(`插话分类：${a.interjection}`, "博士")
          clearDebt(task, "frame")
          const hint = { 改目标: "需要改范围就先开决策项请博士确认。", 追加: "用 add_milestone 或 ledger_update set_questions 记下。", 旁问: "答完回到当前里程碑。", 无关: "已记录，回到当前里程碑。" }[a.interjection]
          return { text: `已记为「${a.interjection}」。${hint}` }
        }
        case "close_task": {
          const open = task.milestones.filter(m => m.status === "待做" || m.status === "进行")
          if (a.outcome === "完成" && open.length > 0) return reject(`还有未完成的里程碑：${open.map(m => m.id).join("、")}。完成它们，或标为放弃并写原因。`)
          change(`结束：${a.outcome ?? "完成"}`)
          const slug = task.slug
          store.archive(root, state, a.outcome ?? "完成")
          return { text: `任务「${slug}」已归档。记得清理 _skadi_temp/。` }
        }
        default: return reject(`未知 action ${a.action}`)
      }
    })
  }

  function ledgerUpdate(root, args) {
    return withState(root, (state) => {
      const a = args
      const reject = text => ({ text: `未写入：${text}`, dirty: false })
      if (!state.task) return reject("当前没有活动任务。先 frame_update action=start_task。")
      const task = state.task
      const l = task.ledger
      const fiveLines = t => String(t ?? "").split(/\r?\n/).length <= 5
      switch (a.action) {
        case "set_status":
        case "set_next":
        case "set_questions": {
          if (!a.text) return reject("缺 text。")
          if (!fiveLines(a.text)) return reject("最多 5 行。")
          const field = { set_status: "status", set_next: "next", set_questions: "questions" }[a.action]
          l[field] = a.text
          if (field !== "questions") clearDebt(task, field)
          return { text: "已更新。" }
        }
        case "add_fact": {
          if (!a.text) return reject("缺 text。")
          if (!a.source || !a.source.trim()) return reject("事实必须写 source（命令、文件:行、博士消息时间）。无源即空。")
          const f = { id: store.nextId(state, "F"), text: a.text, source: a.source, time: store.stamp(), milestone: a.milestone }
          l.facts.push(f)
          clearDebt(task, "subagent")
          return { text: `已记 ${f.id}。` }
        }
        case "void_fact": {
          const f = l.facts.find(x => x.id === a.fact)
          if (!f) return reject(`没有 ${a.fact}。`)
          f.void = a.replaced_by ?? "（未给出）"
          return { text: `${f.id} 已标作废。` }
        }
        case "add_decision": {
          if (!a.text || !a.reason) return reject("决定需要 text 和 reason。")
          const d = { id: store.nextId(state, "D"), text: a.text, reason: a.reason, rejected: a.rejected, milestone: a.milestone }
          l.decisions.push(d)
          clearDebt(task, "decision")
          return { text: `已记 ${d.id}。` }
        }
        case "add_pitfall": {
          if (!a.symptom || !a.cause || !a.fix) return reject("坑需要 symptom、cause、fix。")
          const p = { id: store.nextId(state, "P"), symptom: a.symptom, cause: a.cause, fix: a.fix }
          l.pitfalls.push(p)
          clearDebt(task, "pitfall")
          return { text: `已记 ${p.id}。` }
        }
        case "triage": {
          if (!a.inbox_id || !a.as) return reject("triage 需要 inbox_id 和 as。")
          if (a.as === "ignore" && !a.reason) return reject("忽略必须写原因。")
          const targets = a.inbox_id === "all" ? [...task.inbox] : task.inbox.filter(i => i.id === a.inbox_id)
          if (targets.length === 0) return reject(`inbox 里没有 ${a.inbox_id}。`)
          for (const item of targets) {
            if (a.as === "pitfall") l.pitfalls.push({ id: store.nextId(state, "P"), symptom: a.symptom ?? item.excerpt, cause: a.cause ?? "待查", fix: a.fix ?? "待定" })
            if (a.as === "milestone") task.milestones.push({ id: store.nextId(state, "M"), title: a.text ?? item.excerpt.split("\n")[0], accept: "", status: "待做", note: `来自 ${item.id}` })
            if (a.as === "board") task.board.push(boardItem(state, { question: a.question ?? item.excerpt, why: a.why ?? "", options: a.options ?? [], recommend: a.recommend ?? "（待补）", fallback: a.fallback ?? "", blocking: !!a.blocking, affects: a.affects, source: item.id }))
            if (a.as === "ignore") task.changes.push({ time: store.stamp(), what: `忽略 ${item.id}`, reason: a.reason, trigger: "自己" })
          }
          const ids = new Set(targets.map(i => i.id))
          task.inbox = task.inbox.filter(i => !ids.has(i.id))
          return { text: `已分拣 ${targets.length} 条，inbox 还剩 ${task.inbox.length} 条。当前里程碑以外的问题只记不修。` }
        }
        case "add_board_item": {
          if (!a.question || !a.recommend) return reject("决策项需要 question 和 recommend（我的推荐 + 理由）。")
          const q = boardItem(state, a)
          task.board.push(q)
          return { text: `已登记 ${q.id}。攒齐后一条消息问博士，阻塞项排前面，最多 3 个。` }
        }
        case "rule_board_item": {
          const q = task.board.find(x => x.id === a.board_id)
          if (!q) return reject(`没有 ${a.board_id}。`)
          if (!a.ruling) return reject("需要博士原话 ruling。")
          q.state = "已拍板"; q.ruling = a.ruling; q.rulingTime = store.stamp()
          return { text: `${q.id} 已拍板并冻结。` }
        }
        case "reopen_board_item": {
          const q = task.board.find(x => x.id === a.board_id)
          if (!q) return reject(`没有 ${a.board_id}。`)
          if (!a.evidence) return reject("复议必须附 evidence。")
          const r = boardItem(state, { question: `复议 ${q.id}：${q.question}`, why: a.evidence, options: a.options ?? [], recommend: a.recommend ?? "（待补）", fallback: `维持 ${q.id} 的原决定`, blocking: !!a.blocking, affects: a.affects, source: a.evidence })
          r.state = "复议中"; r.reopens = q.id
          task.board.push(r)
          return { text: `已开复议 ${r.id}。在博士拍板前，按 ${q.id} 的原决定执行。` }
        }
        case "checked_subagent": {
          if (!a.text) return reject("写一句抽查结论。")
          clearDebt(task, "subagent")
          task.changes.push({ time: store.stamp(), what: "抽查子代理回报", reason: a.text, trigger: "子代理" })
          return { text: "已记录。" }
        }
        default: return reject(`未知 action ${a.action}`)
      }
    })
  }

  function boardItem(state, a) {
    return {
      id: store.nextId(state, "Q"),
      question: a.question, why: a.why ?? "", options: a.options ?? [], recommend: a.recommend,
      fallback: a.fallback ?? "", blocking: !!a.blocking, affects: a.affects ?? a.milestone ?? "", source: a.source ?? "",
      state: "待拍板", time: store.stamp(),
    }
  }

  // ---- observations

  function onUserMessages(root, key, texts, isFirstStepOfTurn) {
    const msgs = (texts ?? []).map(m => (typeof m === "string" ? { text: m } : m)).filter(m => String(m.text ?? "").trim() !== "")
    if (msgs.length === 0) return
    withState(root, (state) => {
      const task = state.task
      if (!task || task.status !== "active") return { dirty: false }
      // A message already recorded (same id) is never counted twice.
      const fresh = msgs.filter(m => !m.id || !task.origin.some(o => o.id === m.id))
      if (fresh.length === 0) return { dirty: false }
      for (const m of fresh) task.origin.push({ time: store.stamp(), text: String(m.text).slice(0, 2000), ...(m.id ? { id: m.id } : {}) })
      const started = task.milestones.length > 0
      if (started) {
        const last = fresh[fresh.length - 1]
        const why = `博士插话「${excerpt(last.text, 1).slice(0, 40)}」`
        const ref = last.id ?? `${task.origin.length}`
        const d = (task.debts ?? []).find(x => x.kind === "frame")
        if (d) { d.why = why; d.ref = ref }
        else { addDebt(task, "frame", why); task.debts.find(x => x.kind === "frame").ref = ref }
        vol(key).anchorPending = true
        // Read by the next beforeStep only (the resume notice must not swallow it).
        vol(key).freshInterjection = last.text
      }
      return { dirty: true, isFirstStepOfTurn }
    })
  }

  function onTodo(root, todos, previous) {
    withState(root, (state) => {
      const count = todos.length
      if (!state.task && count >= config.minTodos) ensureTask(state, previous?.originHint ?? "", `todo ${count} 项`)
      const task = state.task
      if (!task) return { dirty: false }
      const prev = previous?.todos ?? []
      const done = t => t.filter(x => x.status === "completed").length
      if (done(todos) > done(prev)) { addDebt(task, "status", "todo 项完成"); addDebt(task, "next", "todo 项完成") }
      const prevSet = new Set(prev.map(x => x.content))
      const removed = prev.filter(x => !todos.some(t => t.content === x.content))
      const changed = todos.filter(t => !prevSet.has(t.content)).length
      if (prev.length > 0 && (removed.length > 0 || changed >= 2)) addDebt(task, "decision", "计划改写")
      return { dirty: true }
    })
  }

  function onPhase(root, why, originHint) {
    withState(root, (state) => {
      if (!state.task) ensureTask(state, originHint ?? "", why)
      addDebt(state.task, "status", why)
      addDebt(state.task, "next", why)
      return { dirty: true }
    })
  }

  function onShell(root, key, tool, command, result) {
    const v = vol(key)
    const value = result.value ?? {}
    const out = [value.stdout?.text, value.stderr?.text, value.text, textOf(result.content)].filter(Boolean).join("\n")
    // Denials by the skadi plugins themselves are not findings about the work.
    if (result.isError && /^(Error: )?skadi-(track|guard) /.test(out.trim())) return
    const failed = result.isError || (typeof value.exitCode === "number" && value.exitCode !== 0)
    const sig = String(command).trim().replace(/\s+/g, " ").slice(0, 200)
    if (failed) v.failures.set(sig, (v.failures.get(sig) ?? 0) + 1)
    else v.failures.delete(sig)
    withState(root, (state) => {
      const task = state.task
      if (!task || task.status !== "active") return { dirty: false }
      let dirty = false
      if (failed && v.failures.get(sig) === config.repeatFailures) { addDebt(task, "pitfall", `连续 ${config.repeatFailures} 次失败：${sig.slice(0, 80)}`); dirty = true }
      if (failed) { addInbox(state, "非零退出", `${tool}: ${sig.slice(0, 120)}`, out || "(无输出)"); dirty = true }
      else {
        const hit = out.split(/\r?\n/).filter(outputSignal)
        if (hit.length > 0) { addInbox(state, "输出含错误或警告", `${tool}: ${sig.slice(0, 120)}`, hit.join("\n")); dirty = true }
      }
      return { dirty }
    })
  }

  function onWrite(root, tool, args) {
    const added = []
    if (tool === "write") added.push(...String(args.content ?? "").split(/\r?\n/))
    else if (tool === "edit") added.push(...String(args.new_string ?? "").split(/\r?\n/))
    else if (tool === "apply_patch") added.push(...String(args.input ?? "").split(/\r?\n/).filter(l => l.startsWith("+")).map(l => l.slice(1)))
    const hits = added.filter(l => SIGNAL_DIFF.test(l))
    if (hits.length === 0) return
    withState(root, (state) => {
      if (!state.task) return { dirty: false }
      addInbox(state, "新增可疑代码", `${tool}: ${basename(String(args.file_path ?? "patch"))}`, hits.join("\n"))
      return { dirty: true }
    })
  }

  function onAssistantText(root, text) {
    const hits = String(text).split(/\r?\n/).filter(speechSignal)
    if (hits.length === 0) return
    withState(root, (state) => {
      if (!state.task) return { dirty: false }
      addInbox(state, "正文提到绕过或顺带问题", "assistant", hits.join("\n"))
      return { dirty: true }
    })
  }

  function onSubagentEnd(root, key, summary) {
    withState(root, (state) => {
      if (!state.task) return { dirty: false }
      addDebt(state.task, "subagent", summary)
      return { dirty: true }
    })
    vol(key).anchorPending = true
  }

  /**
   * After compaction the model no longer sees earlier reminders, so the
   * quiet-mode memory of what was already pushed is dropped and the anchor is
   * forced out once.
   */
  function onCompaction(key) {
    const v = vol(key)
    v.anchorPending = true
    v.anchorForce = true
    v.remindedFindings = new Map()
  }

  // ---- what the model sees

  function anchorText(task) {
    // The latest doctor message; the full history stays in task.origin and frame.md.
    const latest = task.origin.at(-1)?.text || task.goal || ""
    const current = task.milestones.find(m => m.status === "进行") ?? task.milestones.find(m => m.status === "待做")
    const open = task.board.filter(q => q.state === "待拍板" || q.state === "复议中")
    return [
      "[skadi-track 锚点]",
      ...(task.goal ? [`目标：${excerpt(task.goal, 1).slice(0, 120)}`] : []),
      `博士最近一条：${excerpt(latest, 1).slice(0, 120) || "（无）"}`,
      `当前：${current ? `${current.id} ${current.title}` : "（无进行中的里程碑）"}`,
      `下一步：${excerpt(task.ledger.next || "（未填）", 1)}`,
      `待拍板 ${open.length} 项（阻塞 ${open.filter(q => q.blocking).length}）`,
    ].join("\n")
  }

  /** Rendered lines for the debts that are really owed; malformed entries are skipped. */
  function debtLines(task) {
    return (task.debts ?? []).filter(d => d && DEBT_TEXT[d.kind]).map(d => `- ${DEBT_TEXT[d.kind]}（原因：${d.why || "未记录"}）`)
  }

  /** Signature of the debts really owed: kind plus the message it is for, so a new interjection re-notifies. */
  function debtSig(task) {
    return (task.debts ?? []).filter(d => d && DEBT_TEXT[d.kind]).map(d => `${d.kind}:${d.ref ?? ""}`).sort()
  }

  function debtText(task) {
    const owed = debtLines(task)
    const lines = []
    if (owed.length > 0 || task.inbox.length > 0) lines.push("[skadi-track] 刚发生的事需要补记：")
    lines.push(...owed)
    if (task.inbox.length > 0) lines.push(`- inbox 有 ${task.inbox.length} 条待分拣（ledger_update action=triage），见 .skadi/inbox.md 或下面：`, ...task.inbox.slice(0, 5).map(i => `  ${i.id} ${i.signal}：${i.excerpt.split("\n")[0].slice(0, 100)}`))
    return lines.join("\n")
  }

  /**
   * The reminder as keyed findings: owed:<kind> per debt and inbox:<id> per
   * inbox item. `content` is what a repeat is compared on; `line` is what the
   * model is shown.
   */
  function findings(task) {
    const out = new Map()
    for (const d of task.debts ?? []) {
      if (!d || !DEBT_TEXT[d.kind]) continue
      out.set(`owed:${d.kind}`, { content: `${d.ref ?? ""}|${d.why ?? ""}`, line: `- ${DEBT_TEXT[d.kind]}（原因：${d.why || "未记录"}）` })
    }
    for (const i of task.inbox ?? []) {
      out.set(`inbox:${i.id}`, { content: `${i.signal}|${i.where}|${i.excerpt}`, line: `  ${i.id} ${i.signal}：${i.excerpt.split("\n")[0].slice(0, 100)}` })
    }
    return out
  }

  /**
   * Quiet mode: the text for findings that are new or changed since the last
   * push, or "" when there is none. Findings that disappeared never notify.
   * Updates the remembered set to the current one either way.
   */
  function quietDebtText(task, v) {
    const cur = findings(task)
    const prev = v.remindedFindings
    v.remindedFindings = new Map([...cur].map(([k, f]) => [k, f.content]))
    const changed = [...cur].filter(([k, f]) => prev.get(k) !== f.content)
    if (changed.length === 0) return ""
    const owed = changed.filter(([k]) => k.startsWith("owed:")).map(([, f]) => f.line)
    const inbox = changed.filter(([k]) => k.startsWith("inbox:")).map(([, f]) => f.line)
    const lines = ["[skadi-track] 刚发生的事需要补记：", ...owed]
    if (inbox.length > 0) lines.push(`- inbox 有 ${task.inbox.length} 条待分拣，其中 ${inbox.length} 条是新的（ledger_update action=triage），见 .skadi/inbox.md 或下面：`, ...inbox.slice(0, 5))
    return lines.join("\n")
  }

  /** Messages to append before a step, or []. Reminds once per distinct debt set (quiet mode: once per finding content). */
  function beforeStep(root, key, step) {
    const v = vol(key)
    const state = store.load(root)
    const task = state.task
    if (!task || task.status !== "active") return []
    const out = []
    const fresh = v.freshInterjection
    v.freshInterjection = undefined
    if (!v.sawFirstStep) {
      v.sawFirstStep = true
      if (step === 1 && task.milestones.length > 0 && !v.resumeAsked) {
        // A resumed session (or a fresh process on a workspace with an open
        // task). The doctor's first new message was registered by
        // onUserMessages like any other; the resume notice must not replace
        // its reminder, so fall through to the debt reminder below.
        v.resumeAsked = true
        v.anchorPending = false
        v.anchorSig = anchorText(task)
        v.anchorForce = false
        const ask = fresh
          ? `博士刚发来新消息「${excerpt(fresh, 1).slice(0, 60)}」。先给它分类（frame_update action=classify_interjection）；它已经说明继续或不继续就照做，没说明再问博士。继续就从「下一步」接着做，不继续就 frame_update action=close_task outcome=放弃。`
          : "先问博士是否继续；继续就从「下一步」接着做，不继续就 frame_update action=close_task outcome=放弃。"
        out.push(userMessage(`${anchorText(task)}\n\n这个工作区有未结束的任务「${task.slug}」。${ask}`, "未结束任务"))
      }
    }
    if (v.anchorPending) {
      v.anchorPending = false
      const text = anchorText(task)
      // Quiet: an unchanged anchor is not pushed again, except once after compaction.
      if (!config.quietReminders || v.anchorForce || text !== v.anchorSig) out.push(userMessage(text, "锚点"))
      v.anchorSig = text
      v.anchorForce = false
    }
    if (config.quietReminders) {
      const text = quietDebtText(task, v)
      if (text) out.push(userMessage(text, "补记提醒"))
      return out
    }
    const sig = JSON.stringify([debtSig(task), task.inbox.map(i => i.id)])
    if (sig !== v.remindedDebts) {
      v.remindedDebts = sig
      const text = debtText(task)
      if (text) out.push(userMessage(text, "补记提醒"))
    }
    return out
  }

  /** Steering text when the turn tries to end with debts, or undefined. */
  function atStop(root, key, turn, lastAssistant) {
    if (!config.steerOnStop) return undefined
    const v = vol(key)
    if (v.steeredTurn === turn) return undefined
    const state = store.load(root)
    const task = state.task
    if (!task || task.status !== "active") return undefined
    const reasons = []
    const debtLines = debtText(task)
    if (debtLines) reasons.push(debtLines)
    const open = task.milestones.filter(m => m.status === "待做" || m.status === "进行")
    if (open.length > 0 && doneClaim(lastAssistant, open)) {
      reasons.push(`- 你说完成了，但里程碑 ${open.map(m => m.id).join("、")} 还没完成也没放弃。完成它们、标为放弃并写原因，或改口说明进度。`)
    }
    if (reasons.length === 0) return undefined
    v.steeredTurn = turn
    return `[skadi-track] 结束前还欠这些（只拉回这一次）：\n${reasons.join("\n").replace(/^\[skadi-track\] 刚发生的事需要补记：\n/, "")}\n补完再结束；确实不需要补的，写明原因。`
  }

  /**
   * Compaction line T and the active task when near it with debts, or undefined.
   * `windowTokens` is the routed model's real context window when the token
   * meter reports one; the configured W is only the fallback.
   */
  function gateState(root, totalTokens, windowTokens) {
    const W = Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : config.windowTokens
    const M = W - config.outputReserve
    let H = config.headroomTokens
    if (H >= M) H = Math.floor(M * 0.25)
    const T = Math.floor(Math.min(W * config.thresholdRatio, M - H))
    const warn = T - config.marginTokens
    if (totalTokens < warn) return undefined
    const state = store.load(root)
    const task = state.task
    if (!task || task.status !== "active") return undefined
    const owed = debtLines(task)
    if (owed.length === 0) return undefined
    return { T, task, owed: owed.join("\n"), line: totalTokens >= T ? `已超过压缩线 ${T}` : `接近压缩线 ${T}` }
  }

  /** Whether a tool call should be held back to protect the record before compaction. */
  function compactionGate(root, totalTokens, windowTokens) {
    const g = gateState(root, totalTokens, windowTokens)
    if (!g) return undefined
    return `skadi-track 暂停了这次调用：上下文约 ${totalTokens} tokens，${g.line}，而台账还欠：\n${g.owed}\n先用 ledger_update / frame_update 补完（只能调 run_code 时就在程序里转调），再继续；也可以直接 context_compact。`
  }

  /**
   * Gate decision for one tool call:
   * - { kind: "allow" }                 not gated, or nothing owed / below the line;
   * - { kind: "notice", text }          gateway tool: passes, the reminder is injected;
   * - { kind: "deny", reason }          ordinary tool held back;
   * - { kind: "fail-open", text }       denied GATE_FAIL_OPEN_AFTER times in a row with
   *                                     debts still open: this one passes, with a warning.
   * The denial counter lives in the session's vol state; it resets when the gate
   * clears and after each fail-open, so at most one in every N+1 ordinary calls
   * slips through while debts stay open.
   */
  function gate(root, key, toolName, totalTokens, windowTokens) {
    if (OWN_TOOLS.has(toolName) || READ_ONLY_TOOLS.has(toolName) || RESCUE_TOOLS.has(toolName)) return { kind: "allow" }
    const v = vol(key)
    const g = gateState(root, totalTokens, windowTokens)
    if (!g) {
      v.gateDenies = 0
      v.gateNoticeSig = ""
      return { kind: "allow" }
    }
    const owed = g.owed
    if (GATEWAY_TOOLS.has(toolName)) {
      const sig = JSON.stringify([debtSig(g.task), g.T])
      if (sig === v.gateNoticeSig) return { kind: "allow" }
      v.gateNoticeSig = sig
      return { kind: "notice", text: `[skadi-track] 上下文约 ${totalTokens} tokens，${g.line}，台账还欠：\n${owed}\n这次 ${toolName} 已放行；请在程序里先调 ledger_update / frame_update 补完，或直接 context_compact。` }
    }
    if (v.gateDenies >= GATE_FAIL_OPEN_AFTER) {
      const denied = v.gateDenies
      v.gateDenies = 0
      safelyLog(root, "gate/fail-open", { tool: toolName, totalTokens, line: g.T, denied, debts: (g.task.debts ?? []).map(d => d.kind) })
      return { kind: "fail-open", text: `[skadi-track] 警告：连续 ${denied} 次拦截后台账仍欠账，为避免自锁已放行这次 ${toolName}（上下文约 ${totalTokens} tokens，压缩线 ${g.T}）。还欠：\n${owed}` }
    }
    v.gateDenies += 1
    return { kind: "deny", reason: compactionGate(root, totalTokens, windowTokens) }
  }

  function safelyLog(root, type, data) {
    try { store.logEvent(root, type, data) } catch { /* logging must not block the call */ }
  }

  return { frameUpdate, ledgerUpdate, onUserMessages, onTodo, onPhase, onShell, onWrite, onAssistantText, onSubagentEnd, onCompaction, beforeStep, atStop, compactionGate, gate, vol, anchorText, withState, boardItem }
}

// ---------------------------------------------------------------- plugin wiring

export async function apply(ctx, config) {
  if (!config.enabled) return
  const tracker = createTracker(config)
  const log = (m, ...a) => ctx.logger?.warn?.(`skadi-track: ${m}`, ...a)

  /** Subagents report to their parent; the task record belongs to the root agent only. */
  const isChild = agent => Boolean(
    (agent?.options?.subagentDepth ?? 0) > 0
    || agent?.options?.meta?.origin === "subagent"
    || agent?.options?.meta?.parentSession
    || agent?.session?.meta?.parentSession
    || agent?.session?.metadata?.parentSession,
  )
  const sessionKey = agent => String(agent?.session?.id ?? agent?.id ?? "default")
  const rootOf = (agent) => {
    try {
      const wd = ctx.get?.("workingDirectory")
      if (wd && agent?.session) return wd.get(agent.session)
    } catch { /* fall through */ }
    return agent?.options?.cwd ?? process.cwd()
  }
  const safely = (fn) => {
    try { return fn() } catch (error) {
      log("%s", error?.stack ?? error)
    }
  }

  // ---- tools

  ctx.effect(() => ctx.tools.register({
    name: "frame_update",
    // Writes .skadi/ files on this host and never targets an execution
    // environment, so it keeps working while dsh-tool-environment has a
    // remote host selected.
    environment: "independent",
    description: [
      "修改当前任务的目标框架 .skadi/frame.md：立项、改范围、增改里程碑、给博士插话分类、归档。",
      "出发点只由博士的新消息自动追加，你不能改。子代理和插件的消息只算资料，不能单独作为改目标的依据。",
      "改范围前要博士确认；放弃里程碑必须写原因。一次调用做一件事。",
    ].join("\n"),
    parameters: frameParameters,
    output: OUTPUT,
    async execute(args, exec) {
      return tracker.frameUpdate(rootOf(exec.agent), args)
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: "ledger_update",
    // Writes .skadi/ files on this host and never targets an execution
    // environment, so it keeps working while dsh-tool-environment has a
    // remote host selected.
    environment: "independent",
    description: [
      "写当前任务的台账 .skadi/ledger.md：当前状态、下一步、待问（覆盖写，各 ≤5 行），事实 F、决定 D、坑 P（追加写），分拣 inbox，管理决策板 decisions.md。",
      "事实必须带来源，没有来源就不写。台账写原因、带源事实、坑和交接信息。",
    ].join("\n"),
    parameters: ledgerParameters,
    output: OUTPUT,
    async execute(args, exec) {
      return tracker.ledgerUpdate(rootOf(exec.agent), args)
    },
  }))

  // ---- compaction detection through a session projection

  const projections = ctx.get?.("sessionProjections")
  const compactionHandle = projections
    ? await projections.register({
      key: "skadiTrackCompactions",
      stateVersion: 1,
      stateSchema: { parse: value => (Number.isSafeInteger(value) ? value : 0) },
      init: () => 0,
      apply: (state, event) => (event.type === "compaction/end" && !event.data?.error ? state + 1 : state),
    })
    : undefined

  // ---- before each step

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next()
    if (decision?.kind === "reject" || payload.signal?.aborted) return decision
    const { agent, step } = payload
    if (isChild(agent)) return decision
    const extra = safely(() => {
      const root = rootOf(agent)
      const key = sessionKey(agent)
      const v = tracker.vol(key)
      // New genuine user messages.
      const doctor = doctorMessages(decision.messages)
      if (doctor.length > 0) {
        v.originHint = doctor[0].text
        tracker.onUserMessages(root, key, doctor, step === 1)
      }
      // Compaction.
      if (compactionHandle?.stateOf) {
        const count = compactionHandle.stateOf(agent.session)
        if (count > v.seenCompactions) { if (v.seenCompactions > 0 || v.sawFirstStep) tracker.onCompaction(key); v.seenCompactions = count }
      }
      // Latest assistant text since the last step.
      scanAssistant(agent, v, root)
      return tracker.beforeStep(root, key, step)
    }) ?? []
    if (extra.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...extra] }
  }, { prepend: true })

  function scanAssistant(agent, v, root) {
    const session = agent?.session
    if (!session || typeof session.eventAt !== "function") return
    const end = Number(session.seq) - 1
    if (v.lastAssistantSeq < 0 && !v.sawFirstStep) {
      // First look at this session in this process: whatever the assistant
      // said before (a resumed or restored session's history) was already
      // scanned when it was said. Baseline here instead of re-raising it.
      v.lastAssistantSeq = end
      return
    }
    let text
    for (let seq = end; seq > v.lastAssistantSeq && seq >= 0 && seq > end - 200; seq -= 1) {
      const event = session.eventAt(seq)
      if (event?.type === "assistant/message") { text = textOf(event.data?.message?.content ?? event.data?.content); break }
    }
    v.lastAssistantSeq = end
    if (text !== undefined) v.lastAssistant = text
    if (text) tracker.onAssistantText(root, text)
  }

  // ---- tool observations

  const todoBefore = new Map()
  ctx.on("tools/result", (exec, result) => {
    if (isChild(exec.agent)) return
    safely(() => {
      const agent = exec.agent
      const root = rootOf(agent)
      const key = sessionKey(agent)
      if (exec.name === "todo_write" && !result.isError) {
        const todos = exec.arguments?.todos ?? []
        tracker.onTodo(root, todos, { todos: todoBefore.get(key), originHint: tracker.vol(key).originHint })
        todoBefore.set(key, todos)
      } else if ((exec.name === "create_goal" || exec.name === "update_goal") && !result.isError) {
        tracker.onPhase(root, exec.name === "create_goal" ? "开了 goal" : "goal 更新", tracker.vol(key).originHint)
      } else if (exec.name === "plan" && !result.isError && /exit|approve/i.test(JSON.stringify(exec.arguments ?? {}))) {
        tracker.onPhase(root, "退出计划模式", tracker.vol(key).originHint)
      } else if (exec.name in SHELLS) {
        tracker.onShell(root, key, exec.name, exec.arguments?.[SHELLS[exec.name]] ?? "", result)
      } else if (["write", "edit", "apply_patch"].includes(exec.name) && !result.isError) {
        tracker.onWrite(root, exec.name, exec.arguments ?? {})
      }
    })
  })

  // ---- subagents

  ctx.on("subagent/end", (info) => {
    safely(() => {
      const parent = ctx.get?.("agents")?.get?.(info.parentSessionId)
      if (!parent) return
      tracker.onSubagentEnd(rootOf(parent), sessionKey(parent), `子代理 ${String(info.id).slice(0, 8)} 结束（${info.stopReason}）`)
    })
  })

  // ---- compaction backstop

  ctx.on("tools/pre-execute", async (exec, next) => {
    if (OWN_TOOLS.has(exec.name) || READ_ONLY_TOOLS.has(exec.name) || RESCUE_TOOLS.has(exec.name) || !exec.agent || isChild(exec.agent)) return next()
    const meter = ctx.get?.("tokenMeter")
    if (!meter) return next()
    const decision = safely(() => {
      const total = meter.measure(exec.agent.session).totalTokens
      let window
      try { window = meter.contextPressure?.(exec.agent.session)?.contextWindow } catch { /* fall back to config */ }
      return tracker.gate(rootOf(exec.agent), sessionKey(exec.agent), exec.name, total, window)
    })
    if (decision?.kind === "deny") return { kind: "deny", reason: decision.reason }
    if (decision?.kind === "fail-open") log("%s", decision.text)
    if (decision?.kind === "notice" || decision?.kind === "fail-open") {
      // Non-blocking: the reminder rides along as a message, the call proceeds.
      safely(() => exec.agent.steer?.(userMessage(decision.text, decision.kind === "notice" ? "压缩前补记" : "闸门放行警告")))
    }
    return next()
  })

  // ---- turn end

  ctx.on("agent/turn-stopping", ({ agent, turn }) => {
    if (isChild(agent)) return
    safely(() => {
      const key = sessionKey(agent)
      const v = tracker.vol(key)
      scanAssistant(agent, v, rootOf(agent))
      const text = tracker.atStop(rootOf(agent), key, turn, v.lastAssistant)
      if (text) agent.steer({ id: randomUUID(), role: "user", content: [{ type: "text", text }], source: { ...SOURCE, form: "notice", summary: "结束前补记" } })
    })
  })

  // ---- service

  ctx.provide("skadiTrack", {
    load: root => store.load(root),
    rootOf,
    anchor: root => { const s = store.load(root); return s.task ? tracker.anchorText(s.task) : "" },
    frozenDecisions: (root) => {
      const s = store.load(root)
      return (s.task?.board ?? []).filter(q => q.state === "已拍板").map(q => `${q.id}：${q.question} → ${q.ruling}`)
    },
    addBoardItem: (root, item) => tracker.withState(root, (state) => {
      if (!state.task) return { dirty: false }
      const q = tracker.boardItem(state, item)
      state.task.board.push(q)
      return { dirty: true, id: q.id }
    }),
    logEvent: (root, type, data) => store.logEvent(root, type, data),
  })
}
