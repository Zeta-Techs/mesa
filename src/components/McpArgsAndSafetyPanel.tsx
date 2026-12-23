import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Copy,
  Eye,
  History,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import {
  appendMcpArg,
  exportMcpServerTemplate,
  listMcpConfigBackups,
  moveMcpArg,
  parsePastedMcpArgsInput,
  previewMcpTargetDiff,
  removeMcpArgAt,
  restoreMcpConfigBackup,
  updateMcpArgAt,
  type McpConfigBackupEntryDto,
  type McpTargetDiffPreviewDto,
} from "../mcp-args";
import { AGENTS, type McpServerDto } from "../types";
import Select from "./Select";

function agentLabelOf(agentId: string): string {
  return AGENTS.find((a) => a.id === agentId)?.label ?? agentId;
}

export function McpArgsArrayEditor({
  args,
  readonly,
  extraFields,
  onChangeArgs,
  onChangeReadonly,
}: {
  args: string[];
  readonly: boolean;
  extraFields?: Record<string, unknown>;
  onChangeArgs: (next: string[]) => void;
  onChangeReadonly: (next: boolean) => void;
}) {
  const [pasteBoxOpen, setPasteBoxOpen] = useState(false);
  const [pasteRaw, setPasteRaw] = useState("");
  const extraKeys = Object.keys(extraFields ?? {});

  return (
    <div data-mcp-args-array-editor="1" className="space-y-2.5">
      <div>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-xs text-l3">
            启动参数（按数组逐项保存 · 完整保留空格路径、空参数与引号）
          </span>
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => onChangeArgs(appendMcpArg(args, ""))}
              className="inline-flex items-center gap-1 rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l2 hover:bg-hover hover:text-l1"
            >
              <Plus size={11} aria-hidden="true" />
              <span>添加参数</span>
            </button>
            <button
              type="button"
              onClick={() => setPasteBoxOpen((v) => !v)}
              className="rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l3 hover:bg-hover hover:text-l1"
            >
              批量粘贴
            </button>
          </div>
        </div>

        {pasteBoxOpen && (
          <div className="mb-2 space-y-1.5 rounded-lg border border-hairline bg-inset/60 p-2 text-xs">
            <input
              aria-label="粘贴参数行或 JSON 数组"
              value={pasteRaw}
              onChange={(e) => setPasteRaw(e.target.value)}
              placeholder='如 ["-y", "C:\\Program Files\\Tool\\srv.js", ""] 或 -y "C:\Program Files\Tool\srv.js"'
              className="w-full rounded border border-field bg-canvas px-2 py-1 font-mono text-xs text-l1"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setPasteRaw("");
                  setPasteBoxOpen(false);
                }}
                className="rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l3"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const parsed = parsePastedMcpArgsInput(pasteRaw);
                  if (parsed.length > 0) {
                    onChangeArgs([...args, ...parsed]);
                  }
                  setPasteRaw("");
                  setPasteBoxOpen(false);
                }}
                className="rounded bg-cta px-2 py-0.5 text-micro font-medium text-cta-text"
              >
                追加到参数列表
              </button>
            </div>
          </div>
        )}

        {args.length === 0 ? (
          <p className="rounded-lg border border-dashed border-hairline px-3 py-2 text-micro text-l4">
            当前无额外参数。点右上「添加参数」逐项填入（也可添加空字符串参数）。
          </p>
        ) : (
          <ul className="space-y-1.5">
            {args.map((arg, idx) => (
              <li
                key={idx}
                data-mcp-arg-row={idx}
                className="flex items-center gap-1.5"
              >
                <span className="w-5 shrink-0 text-right font-mono text-micro text-l4">
                  #{idx + 1}
                </span>
                <input
                  aria-label={`参数 #${idx + 1}`}
                  spellCheck={false}
                  value={arg}
                  placeholder="（空字符串参数 &quot;&quot;）"
                  onChange={(e) => onChangeArgs(updateMcpArgAt(args, idx, e.target.value))}
                  className="min-w-0 flex-1 rounded-md border border-field bg-canvas px-2 py-1 font-mono text-xs text-l1"
                />
                {arg === "" && (
                  <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
                    空参数
                  </span>
                )}
                <button
                  type="button"
                  aria-label={`上移参数 #${idx + 1}`}
                  disabled={idx === 0}
                  onClick={() => onChangeArgs(moveMcpArg(args, idx, -1))}
                  className="rounded p-1 text-l3 hover:bg-hover hover:text-l1 disabled:opacity-35"
                >
                  <ArrowUp size={12} />
                </button>
                <button
                  type="button"
                  aria-label={`下移参数 #${idx + 1}`}
                  disabled={idx === args.length - 1}
                  onClick={() => onChangeArgs(moveMcpArg(args, idx, 1))}
                  className="rounded p-1 text-l3 hover:bg-hover hover:text-l1 disabled:opacity-35"
                >
                  <ArrowDown size={12} />
                </button>
                <button
                  type="button"
                  aria-label={`删除参数 #${idx + 1}`}
                  onClick={() => onChangeArgs(removeMcpArgAt(args, idx))}
                  className="rounded p-1 text-l3 hover:bg-hover hover:text-err-text"
                >
                  <Trash2 size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <label className="flex items-center gap-2 rounded-lg border border-hairline bg-inset/40 px-2.5 py-1.5 text-xs text-l2">
        <input
          type="checkbox"
          checked={readonly}
          onChange={(e) => onChangeReadonly(e.target.checked)}
        />
        <span>允许在只读讨论与独立会审会话中启用（只读安全属性）</span>
      </label>

      {extraKeys.length > 0 && (
        <p data-mcp-preserved-extra="1" className="rounded-md bg-inset/60 px-2.5 py-1 text-micro text-l3">
          已保留原配置扩展字段（编辑保存不会丢失）：
          <span className="ml-1 font-mono text-l2">{extraKeys.join(", ")}</span>
        </p>
      )}
    </div>
  );
}

export function McpConfigSafetyDrawer({
  server,
  onAfterRestore,
}: {
  server: McpServerDto;
  onAfterRestore: (notice: string) => void;
}) {
  const [panel, setPanel] = useState<"none" | "diff" | "backups" | "template">("none");
  const [targetAgent, setTargetAgent] = useState<string>("claude-code");
  const [diff, setDiff] = useState<McpTargetDiffPreviewDto | null>(null);
  const [backups, setBackups] = useState<McpConfigBackupEntryDto[]>([]);
  const [templateJson, setTemplateJson] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingForceRestoreId, setPendingForceRestoreId] = useState<string | null>(null);

  useEffect(() => {
    if (panel === "diff") {
      setBusy(true);
      setErrorMsg(null);
      void previewMcpTargetDiff(server, targetAgent, true)
        .then((dto) => setDiff(dto))
        .catch((err) => setErrorMsg(String(err)))
        .finally(() => setBusy(false));
    } else if (panel === "backups") {
      setBusy(true);
      setErrorMsg(null);
      void listMcpConfigBackups(null)
        .then((list) => setBackups(list))
        .catch((err) => setErrorMsg(String(err)))
        .finally(() => setBusy(false));
    } else if (panel === "template") {
      setBusy(true);
      setErrorMsg(null);
      void exportMcpServerTemplate(server.id)
        .then((txt) => setTemplateJson(txt))
        .catch((err) => setErrorMsg(String(err)))
        .finally(() => setBusy(false));
    }
  }, [panel, targetAgent, server]);

  async function handleRestore(versionId: string, force: boolean) {
    setBusy(true);
    setErrorMsg(null);
    try {
      const restored = await restoreMcpConfigBackup(versionId, force);
      setPendingForceRestoreId(null);
      onAfterRestore(`已还原 ${agentLabelOf(restored.agent)} 的配置文件（${restored.fileName}）`);
    } catch (err) {
      const text = String(err);
      if (text.includes("EXTMOD_RESTORE:")) {
        setPendingForceRestoreId(versionId);
        setErrorMsg(text.replace(/^.*EXTMOD_RESTORE:/, ""));
      } else {
        setErrorMsg(text);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-mcp-safety-drawer="1" className="border-t border-hairline pt-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setPanel((p) => (p === "diff" ? "none" : "diff"))}
          className="inline-flex items-center gap-1 rounded-md border border-field bg-canvas px-2 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
        >
          <Eye size={11} aria-hidden="true" />
          <span>预览目标配置差异</span>
        </button>
        <button
          type="button"
          onClick={() => setPanel((p) => (p === "backups" ? "none" : "backups"))}
          className="inline-flex items-center gap-1 rounded-md border border-field bg-canvas px-2 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
        >
          <History size={11} aria-hidden="true" />
          <span>配置备份与还原</span>
        </button>
        <button
          type="button"
          onClick={() => setPanel((p) => (p === "template" ? "none" : "template"))}
          className="inline-flex items-center gap-1 rounded-md border border-field bg-canvas px-2 py-1 text-micro text-l2 hover:bg-hover hover:text-l1"
        >
          <Copy size={11} aria-hidden="true" />
          <span>导出无密钥模板</span>
        </button>
        {server.readonly && (
          <span className="rounded bg-inset px-1.5 py-0.5 text-micro text-l3">
            只读会话可用
          </span>
        )}
      </div>

      {errorMsg && (
        <div className="mt-2 space-y-1.5 rounded-lg bg-warn/15 p-2 text-micro text-warn-text">
          <p className="flex items-start gap-1">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{errorMsg}</span>
          </p>
          {pendingForceRestoreId && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRestore(pendingForceRestoreId, true)}
              className="rounded border border-warn-text/40 bg-canvas px-2 py-0.5 text-micro font-medium text-warn-text hover:bg-hover"
            >
              确认覆盖外部修改并还原此备份
            </button>
          )}
        </div>
      )}

      {panel === "diff" && (
        <div className="mt-2 space-y-2 rounded-lg border border-hairline bg-inset/50 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-micro text-l2">
              <span>目标 Agent：</span>
              <Select
                aria-label="预览目标 Agent"
                value={targetAgent}
                onChange={(e) => setTargetAgent(e.target.value)}
                className="rounded border border-field bg-canvas px-1.5 py-0.5 text-micro text-l1"
              >
                {AGENTS.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </Select>
            </label>
            {diff && (
              <span className="font-mono text-micro text-l4">{diff.targetPath}</span>
            )}
          </div>
          {diff?.managedBlockedReason && (
            <p className="rounded bg-warn/20 p-1.5 text-micro text-warn-text">
              {diff.managedBlockedReason}
            </p>
          )}
          {diff && (
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <p className="mb-1 text-micro font-medium text-l3">当前配置（已脱敏）</p>
                <pre className="max-h-40 overflow-auto rounded bg-canvas p-2 font-mono text-micro text-l2">
                  {diff.beforeRedacted || "（文件尚未创建）"}
                </pre>
              </div>
              <div>
                <p className="mb-1 text-micro font-medium text-l3">写入后预览（已脱敏）</p>
                <pre className="max-h-40 overflow-auto rounded bg-canvas p-2 font-mono text-micro text-l1">
                  {diff.afterRedacted}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}

      {panel === "backups" && (
        <div className="mt-2 space-y-1.5 rounded-lg border border-hairline bg-inset/50 p-2.5">
          <p className="text-micro text-l3">
            按目标 Agent 与版本唯一编号留存（同名配置文件在同一秒写入也可各自独立还原；还原前自动检测外部手工编辑）。
          </p>
          {backups.length === 0 ? (
            <p className="text-micro text-l4">暂无 MCP 配置文件备份记录。</p>
          ) : (
            <ul className="max-h-44 divide-y divide-hairline overflow-y-auto">
              {backups.map((b) => (
                <li
                  key={b.versionId}
                  data-mcp-backup-version={b.versionId}
                  className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-micro"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-l1">{agentLabelOf(b.agent)}</span>
                    <span className="ml-1.5 font-mono text-l3">{b.fileName}</span>
                    <span className="ml-1.5 text-l4">{b.createdAt}</span>
                    <span className="ml-1.5 font-mono text-l4">#{b.versionId.slice(-8)}</span>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRestore(b.versionId, false)}
                    className="inline-flex items-center gap-1 rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l1 hover:bg-hover disabled:opacity-50"
                  >
                    <RotateCcw size={10} aria-hidden="true" />
                    <span>还原此版本</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {panel === "template" && (
        <div className="mt-2 space-y-1.5 rounded-lg border border-hairline bg-inset/50 p-2.5">
          <div className="flex items-center justify-between">
            <span className="text-micro text-l3">可分享模板（所有密钥与令牌均已替换为环境变量占位符）</span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(templateJson);
                onAfterRestore("无密钥 MCP 模板已复制到剪贴板");
              }}
              className="rounded border border-field bg-canvas px-2 py-0.5 text-micro text-l1 hover:bg-hover"
            >
              复制模板
            </button>
          </div>
          <pre
            data-mcp-redacted-template="1"
            className="max-h-40 overflow-auto rounded bg-canvas p-2 font-mono text-micro text-l2"
          >
            {templateJson || "生成中…"}
          </pre>
        </div>
      )}
    </div>
  );
}
