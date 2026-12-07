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
      Button,
      SettingsForm,
      SettingsFormModel,
      SettingsValueField,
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
        notesHint: "自由书写，不限格式。例如：模型放在 D:\\example-models；工作区在 D:\\example-workspace，用来…；MCP 服务在 D:\\MCPs。含空格的路径用引号括起来。保存后从下一步起生效。",
        timingTitle: "刷新",
        fields: {
          cooldownMs: ["自动推送最小间隔（毫秒）", "两次自动推送环境变化之间至少隔多久。安装命令和手动刷新不受限制。默认 300000。"],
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
        notesHint: "Free text. Example: models live in D:\\example-models; MCP servers in D:\\MCPs. Quote paths that contain spaces. Takes effect from the next step after saving.",
        timingTitle: "Refresh",
        fields: {
          cooldownMs: ["Minimum interval between automatic updates (ms)", "Install commands and manual refresh are not limited. Default 300000."],
          maxNotesBytes: ["Notes byte limit", "The rest is not injected. Default 8192."],
        },
        overridden: "changed", invalidNumber: "Enter a whole number",
        form: { unavailable: "Configuration unavailable (the Host does not serve this namespace)", readOnly: "Configuration is read-only", saveFailed: "Save did not apply; check the input", saving: "Saving…", save: "Save", reset: "Reset" },
      },
    };
    const copy = () => (String(document.documentElement.lang || navigator.language || "en").toLowerCase().startsWith("zh") ? COPY.zh : COPY.en);

    const FIELDS = [
      { spec: settingsTextField("notes"), kind: "textarea" },
      { spec: settingsNumberField("cooldownMs"), kind: "number" },
      { spec: settingsNumberField("maxNotesBytes"), kind: "number" },
    ];

    const S = {
      panel: { border: "1px solid var(--border-subtle, rgba(127,127,127,.25))", borderRadius: 8, padding: "12px 14px", marginBottom: 16 },
      row: { display: "flex", gap: 12, padding: "2px 0", fontSize: 13 },
      key: { minWidth: 160, opacity: 0.7 },
      warn: { color: "var(--text-warning, #b26a00)", fontSize: 13, marginTop: 6 },
      head: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 },
      title: { margin: "12px 0 6px", fontSize: 14, fontWeight: 600 },
      textarea: { width: "100%", minHeight: 180, fontFamily: "inherit", fontSize: 13, lineHeight: 1.5, padding: 8, borderRadius: 6, border: "1px solid var(--border-subtle, rgba(127,127,127,.35))", background: "transparent", color: "inherit", resize: "vertical", boxSizing: "border-box" },
      hint: { fontSize: 12, opacity: 0.7, marginTop: 4 },
    };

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
        for (const p of f.probes) rows.push(h("div", { key: "p-" + p.label, style: S.row }, h("span", { style: S.key }, p.label), h("span", null, p.value)));
        rows.push(h("div", { key: "missing", style: S.row }, h("span", { style: S.key }, t.missing), h("span", null, f.missingPaths.length ? f.missingPaths.join("；") : t.none)));
        for (const w of status.warnings) rows.push(h("div", { key: "w-" + w, style: S.warn }, w));
      }
      return h(
        "div",
        { style: S.panel },
        h("div", { style: S.head },
          h("strong", null, t.fixedTitle),
          h(Button, { variant: "outline", size: "sm", disabled: busy, onClick: doRefresh }, busy ? t.refreshing : t.refresh)),
        status === undefined ? null : status.unreachable ? h("div", { style: S.hint }, t.unreachable) : rows,
      );
    }

    function SkadiEnvCard(props) {
      const t = copy();
      if (props.view === "summary") return t.summary;
      const state = props.useSkadiEnvCard((snapshot) => snapshot);
      const [status, setStatus] = useStatus(state.saving ? 1 : 0);
      const notes = state.notes ?? { text: "" };
      const numberField = (name) => {
        const fs = state[name] ?? { text: "", overridden: false, invalid: false };
        const [label, hint] = t.fields[name];
        return h(SettingsValueField, {
          key: name,
          id: "plugin-config-skadi-env-" + name,
          label,
          hint,
          numeric: true,
          text: fs.text,
          overridden: fs.overridden,
          invalid: fs.invalid,
          disabled: !state.writable,
          resetLabel: t.form.reset,
          overriddenLabel: t.overridden,
          invalidLabel: t.invalidNumber,
          onReset: () => props.resetField(name),
          onEdit: (value) => props.edit(name, value),
        });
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
        h("h4", { key: "tt", style: S.title }, t.timingTitle),
        numberField("cooldownMs"),
        numberField("maxNotesBytes"),
      ];
      return h(
        "div",
        null,
        h(FixedPanel, { t, status, setStatus }),
        h(SettingsForm, { labels: t.form, state, onSave: props.save, onDiscard: props.discard }, body),
      );
    }

    const inject = ["slots", "configForms"];

    function apply(ctx) {
      const card = new SkadiEnvCardController(ctx.configForms.get(NS));
      ctx.effect(() => () => card.dispose(), "dsh-skadi: form subscription");
      ctx.effect(
        () =>
          ctx.configForms.whileServed([NS], () => {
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
              for (const dispose of [settingsSection, rowPage]) if (typeof dispose === "function") dispose();
            };
          }),
        "dsh-skadi: configuration page",
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
