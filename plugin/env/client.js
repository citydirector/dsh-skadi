/**
 * dsh-skadi, browser half — the configuration page for the suite entry
 * `skadi`.
 *
 * Top: the fixed fields the host plugin detected, read-only, with a refresh
 * button, read from the authenticated `api/skadi-env/status` route. Below:
 * the editable fields — the user notes (multi-line, free text) and the two
 * timing values — staged through `SettingsFormModel` over the row's
 * `configForms` scope, so a save lands in the profile's `cordis.patch.yml`
 * as a volatile update without remounting the plugin.
 *
 * Registered twice: under the Plugins page's `plugins.row.config` slot
 * (keyed `<bundle package>#<row id>`) and as a `settings.section`, both
 * following `ctx.configForms.whileServed`.
 */
window.__ModuleLoader__.load({
  id: "dsh-skadi",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const react = require("react");
    const {
      SettingsForm,
      SettingsFormModel,
      settingsNumberField,
      settingsTextField,
    } = require("@deepseek-ai/dsh-client-ui-primitives/client");
    const h = react.createElement;

    const NS = "skadi";
    const BUNDLE = "dsh-skadi";
    const ROW_KEY = BUNDLE + "#" + NS;
    const STATUS_URL = "api/skadi-env/status";
    const REFRESH_URL = "api/skadi-env/refresh";

    const COPY = {
      zh: {
        summary: "本机环境卡：自动检测系统与工具版本，加上你自己写的本机说明",
        nav: "本机环境",
        fixedTitle: "自动检测（只读）",
        refresh: "重新检测",
        refreshing: "检测中…",
        unreachable: "读不到检测结果（插件没在运行，或这是远程页面）",
        os: "系统",
        node: "Node（DSH 进程）",
        missing: "说明里写到但已不存在的路径",
        none: "无",
        source: { config: "来自本页", file: "来自文件", none: "未填写" },
        notesTitle: "本机说明（可编辑）",
        notesHint: "写本机外部文件夹在哪、做什么用；保存后从下一步起生效。",
        more: "说明与建议",
        timingTitle: "刷新",
        fields: {
          cooldownMs: ["自动推送最小间隔（毫秒）", "两次自动推送环境变化之间至少隔多久。默认 300000。"],
          maxNotesBytes: ["本机说明字节上限", "超出部分不注入。默认 8192。"],
        },
        overridden: "已改", invalidNumber: "请填整数",
        form: { unavailable: "配置暂不可用（宿主未提供该命名空间）", readOnly: "配置只读", saveFailed: "保存未生效，请检查输入", saving: "保存中…", save: "保存", reset: "恢复默认" },
      },
      en: {
        summary: "Machine card: detected OS and toolchain, plus your own notes about this machine",
        nav: "Machine environment",
        fixedTitle: "Detected (read-only)",
        refresh: "Detect again",
        refreshing: "Detecting…",
        unreachable: "Detection results are unavailable (plugin not running, or this is a remote page)",
        os: "OS",
        node: "Node (DSH process)",
        missing: "Paths named in the notes that no longer exist",
        none: "none",
        source: { config: "from this page", file: "from file", none: "empty" },
        notesTitle: "Notes (editable)",
        notesHint: "Say where outside folders are and what they are for; takes effect from the next step after saving.",
        more: "Details and advice",
        timingTitle: "Refresh",
        fields: {
          cooldownMs: ["Minimum interval between automatic updates (ms)", "Least time between two automatic pushes of environment changes. Default 300000."],
          maxNotesBytes: ["Notes byte limit", "The rest is not injected. Default 8192."],
        },
        overridden: "changed", invalidNumber: "Enter a whole number",
        form: { unavailable: "Configuration unavailable (the Host does not serve this namespace)", readOnly: "Configuration is read-only", saveFailed: "Save did not apply; check the input", saving: "Saving…", save: "Save", reset: "Reset" },
      },
    };
    // Page language: <html lang>, falling back to the browser language. Read at render time, and
    // re-read by the observer in apply() when the attribute changes.
    const pageLang = () => (String(document.documentElement.lang || navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en");
    const copy = () => COPY[pageLang()];

    // Detection results come from the server in Chinese; known strings are shown in English on an English page.
    const SERVER_EN = { "检测中": "Detecting…", "未找到": "Not found", "检测超时（未确认）": "Timed out (unconfirmed)" };
    const WARNING_EN = [
      [/^用户字段 (\d+) 字节，超过上限 (\d+)，超出部分未注入。$/, (m) => "Notes are " + m[1] + " bytes, over the limit of " + m[2] + "; the excess is not injected."],
      [/^用户字段文件不是 UTF-8，已按 GBK 读取。请另存为 UTF-8。$/, () => "The notes file is not UTF-8 and was read as GBK. Save it as UTF-8."],
      [/^用户字段文件编码无法识别，部分字符可能是乱码。请另存为 UTF-8。$/, () => "The notes file encoding is not recognised; some characters may be garbled. Save it as UTF-8."],
    ];
    const serverText = (s, l) => (l === "zh" ? s : SERVER_EN[s] ?? s);
    const warningText = (s, l) => {
      if (l === "zh") return s;
      for (const [re, to] of WARNING_EN) { const m = re.exec(s); if (m) return to(m); }
      return s;
    };

    // Type sizes follow the Host's conversation font size (--dsh-content-font-size on <body>); the
    // secondary and code sizes are the Host's derived tokens. Fallbacks are the Host defaults.
    const F = {
      body: "var(--dsh-content-font-size, 14px)",
      small: "var(--dsh-content-font-size-secondary, 13px)",
      tiny: "calc(var(--dsh-content-font-size-secondary, 13px) - 1px)",
      title: "calc(var(--dsh-content-font-size, 14px) + 1px)",
      code: "var(--dsh-code-font-size, 12px)",
    };

    // Details are drawn like the output of `tree`. Pseudo-elements cannot be inline styles, so the
    // rules live in one stylesheet rendered with the page; the class is prefixed to avoid clashes.
    const TREE_CLASS = "dsh-skadi-tree";
    const RULE = "var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 20%, transparent))";
    const TREE_CSS = [
      "." + TREE_CLASS + "{list-style:none;margin:6px 0 2px;padding:0;line-height:1.6}",
      "." + TREE_CLASS + " ." + TREE_CLASS + "{margin:0}",
      "." + TREE_CLASS + " li{position:relative;padding-left:1.3em}",
      "." + TREE_CLASS + " li::before{content:'';position:absolute;left:.35em;top:0;bottom:0;border-left:1px solid " + RULE + "}",
      "." + TREE_CLASS + " li:last-child::before{bottom:auto;height:.8em}",
      "." + TREE_CLASS + " li::after{content:'';position:absolute;left:.35em;top:.8em;width:.65em;border-top:1px solid " + RULE + "}",
      "." + TREE_CLASS + " [data-branch]{font-weight:600}",
    ].join("");

    // Help per field: a leaf is a line of text, a branch is [heading, children]. Top-level branches in
    // order, only those that apply: What it does, Values, Related, Not affected, Advice (always last).
    const HELP = {
      notes: {
        zh: [
          ["作用", [
            "本机说明：自由的自然语言，写本机外部文件夹在哪、做什么用。",
            "作为系统提示靠末尾的一节注入；模型把它当作用户亲口说的事实，与自动检测冲突时以自动检测为准并指出冲突。",
          ]],
          ["取值", [
            ["来源", [
              "本页内容非空时优先，来源标为「来自本页」。",
              "留空时读文件：未另行设置路径时是 profile 目录下的 skadi-env/notes.md，来源标为「来自文件」。",
              "两处都没有内容时标为「未填写」，不注入这一节。",
            ]],
            ["文件编码", [
              "按 UTF-8（带或不带 BOM）或 UTF-16 读取。",
              "都不是时按 GBK 读取，并在检测区警告，请另存为 UTF-8。",
            ]],
          ]],
          ["关联", [
            "说明里的绝对路径会被提取：Windows 盘符路径、UNC 路径、至少两段的 POSIX 路径；含空格的路径要用引号括起来。",
            "每一步前检查这些路径是否仍存在；已不存在的列入「说明里写到但已不存在的路径」，并随自动检测结果一起发给模型。",
            "长度受「本机说明字节上限」限制。",
          ]],
          ["例外", [
            "保存是热更新，不重载插件，从下一步起生效。",
            "存放说明的文件路径不在本页设置。",
          ]],
          ["建议", [
            "写清路径和用途。例如：模型放在 D:\\example-models；工作区在 D:\\example-workspace，用来…；MCP 服务在 D:\\MCPs。",
            "不限格式，自由书写；含空格的路径用引号括起来。",
          ]],
        ],
        en: [
          ["What it does", [
            "Your notes: free text on where outside folders live and what they are for.",
            "Injected as a section near the end of the system prompt. The model treats it as facts you stated; where it conflicts with the detected values, the detected values win and the conflict is pointed out.",
          ]],
          ["Values", [
            ["Source", [
              "Non-empty text on this page wins, and the source reads \"from this page\".",
              "When empty, the notes file is read: skadi-env/notes.md in the profile directory unless another path is set, and the source reads \"from file\".",
              "With no text in either place the source reads \"empty\" and the section is not injected.",
            ]],
            ["File encoding", [
              "Read as UTF-8 (with or without BOM) or UTF-16.",
              "Otherwise read as GBK, with a warning in the detected panel to save it as UTF-8.",
            ]],
          ]],
          ["Related", [
            "Absolute paths in the notes are picked out: Windows drive paths, UNC paths, and POSIX paths with at least two segments. Quote paths that contain spaces.",
            "Before every step they are checked for existence; those that are gone are listed under \"Paths named in the notes that no longer exist\" and sent to the model with the detected values.",
            "The length is capped by \"Notes byte limit\".",
          ]],
          ["Not affected", [
            "Saving is a hot update: the plugin is not reloaded, and the text applies from the next step.",
            "The path of the notes file is not set on this page.",
          ]],
          ["Advice", [
            "Say what each path is for. Example: models live in D:\\example-models; MCP servers in D:\\MCPs.",
            "No fixed format; quote paths that contain spaces.",
          ]],
        ],
      },
      cooldownMs: {
        zh: [
          ["作用", [
            "两次自动推送环境变化之间至少隔多久，单位毫秒。",
            "推送指把新的自动检测文字发给模型；文字没有变化时不推送。",
          ]],
          ["取值", [
            "默认 300000，即 5 分钟。",
            "0：不设间隔，每次变化都推送。",
          ]],
          ["例外", [
            "不受这个间隔限制：插件启动时和每次完整检测后的首次推送、安装类命令（npm、pnpm、uv、scoop 等的 install、update、remove 等）成功后的重新检测、手动点「重新检测」。",
          ]],
          ["建议", [
            "默认值一般够用。",
            "调小，环境变化更快到达模型；调大，更晚到达。",
          ]],
        ],
        en: [
          ["What it does", [
            "The least time between two automatic pushes of environment changes, in milliseconds.",
            "A push sends the new detected text to the model; nothing is pushed when the text has not changed.",
          ]],
          ["Values", [
            "Default 300000, which is 5 minutes.",
            "0: no interval; every change is pushed.",
          ]],
          ["Not affected", [
            "These skip the interval: the first push at plugin start and after each full detection, re-detection after a successful install-type command (install, update, remove and the like from npm, pnpm, uv, scoop and others), and the manual \"Detect again\" button.",
          ]],
          ["Advice", [
            "The default is usually enough.",
            "Lower it and environment changes reach the model sooner; raise it and they arrive later.",
          ]],
        ],
      },
      maxNotesBytes: {
        zh: [
          ["作用", [
            "本机说明注入给模型的字节上限，超出部分不注入。",
          ]],
          ["取值", [
            "默认 8192 字节。",
            "按 UTF-8 计，一个汉字通常占 3 字节。",
            "超限时在不拆开字符的位置截断，检测区显示警告。",
            "0：说明全部不注入。",
          ]],
          ["关联", [
            "本页内容和说明文件都按这个上限截断。",
          ]],
          ["例外", [
            "上限只限制注入；通过 skadiEnv 服务写文件时不截断。",
          ]],
          ["建议", [
            "默认值一般够用。",
            "说明会随每次对话发给模型，占用上下文，写得简短些。",
            "看到截断警告时，先精简说明，再考虑调大。",
          ]],
        ],
        en: [
          ["What it does", [
            "The byte limit for the notes injected into the model; the rest is not injected.",
          ]],
          ["Values", [
            "Default 8192 bytes.",
            "Counted in UTF-8, where a Chinese character usually takes 3 bytes.",
            "Over the limit, the text is cut without splitting a character, and the detected panel shows a warning.",
            "0: none of the notes is injected.",
          ]],
          ["Related", [
            "Text from this page and from the notes file are both cut at this limit.",
          ]],
          ["Not affected", [
            "The limit applies to injection only; writing the file through the skadiEnv service is not truncated.",
          ]],
          ["Advice", [
            "The default is usually enough.",
            "The notes go to the model with each conversation and use context, so keep them short.",
            "On a truncation warning, trim the notes first, then consider raising the limit.",
          ]],
        ],
      },
    };

    // One-line effect of the current value; null falls back to the static hint.
    function valueHint(name, text, l) {
      if (!/^\d+$/.test(String(text ?? "").trim())) return null;
      const n = Number(String(text).trim());
      const zh = l === "zh";
      if (name === "cooldownMs") {
        return n === 0
          ? (zh ? "0 = 不设间隔，每次变化都推送。" : "0 = no interval; every change is pushed.")
          : (zh ? "环境变化后，至少隔 " + n + " 毫秒才会再次自动推送。" : "After a push, the next automatic one waits at least " + n + " ms.");
      }
      if (name === "maxNotesBytes") {
        return n === 0
          ? (zh ? "0 = 本机说明全部不注入。" : "0 = none of the notes is injected.")
          : (zh ? "本机说明超过 " + n + " 字节的部分不注入。" : "Notes beyond " + n + " bytes are not injected.");
      }
      return null;
    }

    const FIELDS = [
      { spec: settingsTextField("notes"), kind: "textarea" },
      { spec: settingsNumberField("cooldownMs"), kind: "number" },
      { spec: settingsNumberField("maxNotesBytes"), kind: "number" },
    ];

    // Colours come from the Host theme tokens, which switch with its light/dark theme; the fallbacks
    // are CSS system colours, which follow the page color-scheme.
    const C = {
      border2: "var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 20%, transparent))",
      field: "var(--dsw-alias-bg-layer-3, Field)",
      fieldText: "var(--dsw-alias-label-primary, FieldText)",
      secondary: "var(--dsw-alias-label-secondary, color-mix(in srgb, CanvasText 80%, transparent))",
      link: "var(--dsw-alias-link, LinkText)",
      warn: "var(--dsw-alias-state-warn-label, #b26a00)",
    };

    // The Host's value field and button size their own text in fixed pixels, so the controls on this
    // page are drawn here and take their sizes from F.
    const S = {
      fieldRow: { padding: "6px 0" },
      fieldHead: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
      label: { fontSize: F.body },
      badge: { fontSize: F.tiny, color: C.secondary, padding: "0 6px", borderRadius: 4, border: "1px solid " + C.border2 },
      link: { fontSize: F.small, background: "none", border: "none", padding: 0, cursor: "pointer", color: C.link },
      number: { fontSize: F.body, width: "8em", padding: "2px 6px", borderRadius: 6, border: "1px solid " + C.border2, background: C.field, color: C.fieldText, boxSizing: "border-box" },
      invalid: { fontSize: F.small, color: C.warn, marginTop: 4 },
      button: { fontSize: F.small, padding: "2px 10px", borderRadius: 6, border: "1px solid " + C.border2, background: C.field, color: C.fieldText, cursor: "pointer" },
      panel: { border: "1px solid var(--border-subtle, rgba(127,127,127,.25))", borderRadius: 8, padding: "12px 14px", marginBottom: 16 },
      row: { display: "flex", gap: 12, padding: "2px 0", fontSize: F.small },
      key: { minWidth: 160, opacity: 0.7 },
      warn: { color: "var(--text-warning, #b26a00)", fontSize: F.small, marginTop: 6 },
      head: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8, fontSize: F.body },
      title: { margin: "12px 0 6px", fontSize: F.title, fontWeight: 600 },
      textarea: { width: "100%", minHeight: 180, fontFamily: "inherit", fontSize: F.body, lineHeight: 1.5, padding: 8, borderRadius: 6, border: "1px solid var(--border-subtle, rgba(127,127,127,.35))", background: "transparent", color: "inherit", resize: "vertical", boxSizing: "border-box" },
      hint: { fontSize: F.small, opacity: 0.7, marginTop: 4 },
      more: { marginTop: 4, fontSize: F.small },
      summary: { cursor: "pointer", width: "fit-content", opacity: 0.85 },
    };

    function helpTree(nodes, key) {
      return h("ul", { className: TREE_CLASS },
        ...nodes.map((n, i) => typeof n === "string"
          ? h("li", { key: key + "-" + i }, n)
          : h("li", { key: key + "-" + i }, h("span", { "data-branch": "" }, n[0]), helpTree(n[1], key + "-" + i))));
    }
    // Collapsed by default; the one-line hint stays the scan line.
    function details(name, t, l) {
      const tree = HELP[name]?.[l];
      return tree && tree.length > 0
        ? h("details", { key: "more-" + name, style: S.more, "data-setting-help": name }, h("summary", { style: S.summary }, t.more), helpTree(tree, name))
        : null;
    }

    class SkadiEnvCardController {
      constructor(scope) {
        this.form = new SettingsFormModel(scope, FIELDS.map((e) => e.spec));
        this.store = this.form.bind(() => this.projection());
      }
      projection() {
        const out = { ...this.form.shell() };
        for (const e of FIELDS) out[e.spec.field] = this.form.field(e.spec.field);
        return out;
      }
      inject() {
        return { hooks: { skadiEnvCard: this.store }, ...this.form.actions() };
      }
      dispose() {
        this.form.dispose();
      }
    }

    function useStatus(tick) {
      const [status, setStatus] = react.useState(undefined);
      react.useEffect(() => {
        let alive = true;
        fetch(STATUS_URL, { credentials: "same-origin", cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .then((doc) => { if (alive) setStatus(doc ?? { unreachable: true }); })
          .catch(() => { if (alive) setStatus({ unreachable: true }); });
        return () => { alive = false; };
      }, [tick]);
      return [status, setStatus];
    }

    function FixedPanel(props) {
      const t = props.t;
      const l = props.lang;
      const [busy, setBusy] = react.useState(false);
      const status = props.status;
      const doRefresh = async () => {
        setBusy(true);
        try {
          const r = await fetch(REFRESH_URL, { method: "POST", credentials: "same-origin", cache: "no-store" });
          if (r.ok) props.setStatus(await r.json());
        } finally {
          setBusy(false);
        }
      };
      const rows = [];
      if (status && !status.unreachable) {
        const f = status.fixed;
        rows.push(h("div", { key: "os", style: S.row }, h("span", { style: S.key }, t.os), h("span", null, f.os)));
        rows.push(h("div", { key: "node", style: S.row }, h("span", { style: S.key }, t.node), h("span", null, f.node)));
        for (const p of f.probes) rows.push(h("div", { key: "p-" + p.label, style: S.row }, h("span", { style: S.key }, p.label), h("span", null, serverText(p.value, l))));
        rows.push(h("div", { key: "missing", style: S.row }, h("span", { style: S.key }, t.missing), h("span", null, f.missingPaths.length ? f.missingPaths.join(l === "zh" ? "；" : "; ") : t.none)));
        for (const w of status.warnings) rows.push(h("div", { key: "w-" + w, style: S.warn }, warningText(w, l)));
      }
      return h(
        "div",
        { style: S.panel },
        h("div", { style: S.head },
          h("strong", null, t.fixedTitle),
          h("button", { type: "button", style: { ...S.button, ...(busy ? { opacity: 0.6, cursor: "default" } : null) }, disabled: busy, onClick: doRefresh }, busy ? t.refreshing : t.refresh)),
        status === undefined ? null : status.unreachable ? h("div", { style: S.hint }, t.unreachable) : rows,
      );
    }

    function SkadiEnvCard(props) {
      const l = pageLang();
      const t = COPY[l];
      if (props.view === "summary") return t.summary;
      const state = props.useSkadiEnvCard((snapshot) => snapshot);
      const [status, setStatus] = useStatus(state.saving ? 1 : 0);
      const notes = state.notes ?? { text: "" };
      const numberField = (name) => {
        const fs = state[name] ?? { text: "", overridden: false, invalid: false };
        const [label, hint] = t.fields[name];
        const id = "plugin-config-skadi-env-" + name;
        const disabled = !state.writable;
        const field = h("div", { key: "f-" + name, style: S.fieldRow },
          h("div", { style: S.fieldHead },
            h("label", { style: S.label, htmlFor: id }, label,
              " ",
              h("input", {
                id,
                type: "text",
                inputMode: "numeric",
                style: S.number,
                value: fs.text,
                disabled,
                "aria-invalid": fs.invalid || undefined,
                "aria-describedby": id + "-hint",
                onChange: (e) => props.edit(name, e.target.value),
              })),
            fs.overridden ? h("span", { key: "badge", style: S.badge }, t.overridden) : null,
            fs.overridden && !disabled ? h("button", { key: "reset", type: "button", style: S.link, onClick: () => props.resetField(name) }, t.form.reset) : null),
          fs.invalid ? h("div", { style: S.invalid, role: "alert" }, t.invalidNumber) : null,
          h("div", { id: id + "-hint", style: S.hint }, valueHint(name, fs.text, l) ?? hint));
        return h("div", { key: name, "data-setting": name }, field, details(name, t, l));
      };
      const body = [
        h("h4", { key: "nt", style: S.title }, t.notesTitle, status && !status.unreachable ? " · " + t.source[status.notesSource ?? "none"] : ""),
        h("textarea", {
          key: "notes",
          id: "plugin-config-skadi-env-notes",
          style: S.textarea,
          value: notes.text,
          disabled: !state.writable,
          spellCheck: false,
          onChange: (e) => props.edit("notes", e.target.value),
        }),
        h("div", { key: "nh", style: S.hint }, t.notesHint),
        details("notes", t, l),
        h("h4", { key: "tt", style: S.title }, t.timingTitle),
        numberField("cooldownMs"),
        numberField("maxNotesBytes"),
      ];
      return h(
        "div",
        null,
        h("style", { key: "tree-css" }, TREE_CSS),
        h(FixedPanel, { t, lang: l, status, setStatus }),
        h(SettingsForm, { labels: t.form, state, onSave: props.save, onDiscard: props.discard }, body),
      );
    }

    const inject = ["slots", "configForms"];

    function apply(ctx) {
      const card = new SkadiEnvCardController(ctx.configForms.get(NS));
      ctx.effect(() => () => card.dispose(), "dsh-skadi: form subscription");
      ctx.effect(() => {
        let dispose = () => {};
        // The section entry holds its label, so a language change re-registers the page.
        const register = () => {
          dispose();
          dispose = ctx.configForms.whileServed([NS], () => {
            const rowPage = ctx.slots.inject("plugins.row.config", () =>
              ctx.slots.register({ name: "plugins.row.config", key: ROW_KEY, inject: () => card.inject() }, SkadiEnvCard),
            );
            const settingsSection = ctx.slots.inject("settings.section", () =>
              ctx.slots.register(
                { name: "settings.section", id: NS, order: 62, label: () => copy().nav, inject: () => card.inject() },
                SkadiEnvCard,
              ),
            );
            return () => {
              for (const d of [settingsSection, rowPage]) if (typeof d === "function") d();
            };
          });
        };
        register();
        const observer = typeof MutationObserver === "function" && document.documentElement ? new MutationObserver(register) : undefined;
        observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
        return () => { observer?.disconnect(); dispose(); };
      }, "dsh-skadi: configuration page");
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
