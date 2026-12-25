import { Info } from "lucide-react";
import type { RoleModels } from "../types";
import { reachNote, type ConnectionFormDto } from "../agent-model-usage";
import { explicitClaudeRoles } from "../role-models";
import { ClaudeModelMapping } from "./ClaudeModelMapping";
import { ModelDisplayNames } from "./ModelDisplayNames";
import { MenuSelect } from "./PageFrame";

/**
 * 连接弹层「<Agent> 怎么用这些模型」：按后端规格画（connection_form.rs），这里不按 Agent 写分支。
 * 名单空着时不出（只能选「跟主模型」，整块是噪声）；这家没有可分开指定的东西时只剩一句说明。
 */
export function AgentModelUsage({
  agentLabel,
  form,
  models,
  roles,
  connName,
  gatewayId,
  onRolesChange,
  onModelsChange,
}: {
  agentLabel: string;
  form: ConnectionFormDto;
  /** 表单里的模型名单，可能有空格、重复 */
  models: string[];
  roles: RoleModels;
  connName: string;
  gatewayId: string | null;
  onRolesChange: (roles: RoleModels) => void;
  /** 映射表里换了默认模型：名单顺序和转成显式的分工一起改 */
  onModelsChange: (models: string[], roles: RoleModels) => void;
}) {
  const listed = [...new Set(models.map((m) => m.trim()).filter(Boolean))];
  if (listed.length === 0) return null;
  if (form.aliasSlots.length > 0) {
    return (
      <ClaudeModelMapping
        models={listed}
        roles={roles}
        connName={connName}
        gatewayId={gatewayId}
        onRolesChange={onRolesChange}
        // 先把映射转成显式，再挪顺序：挪名单不能顺带改掉别名指向
        onSetDefault={(m) =>
          onModelsChange([m, ...models.filter((x) => x.trim() !== m)], explicitClaudeRoles(models, roles))
        }
      />
    );
  }
  if (form.roles.length === 0 && !form.displayNames) {
    return form.note ? <p className="mb-4 text-micro leading-4 text-l3">{form.note}</p> : null;
  }
  // 没在启动时选模型时，主模型 = 名单第一个
  const options = [{ value: "", label: `跟主模型（${listed[0]}）` }, ...listed.map((m) => ({ value: m, label: m }))];
  const namesHint = form.displayNames
    ? [reachNote(form.displayNames.reach), form.displayNames.hint].filter(Boolean).join("")
    : null;
  return (
    <div className="mb-4">
      <span className="mb-1.5 flex items-center gap-1 text-xs text-l3">
        {agentLabel} 怎么用这些模型
        {form.note && (
          <span
            tabIndex={0}
            className="inline-flex cursor-help text-l4 hover:text-l2 focus:text-l2"
            title={form.note}
            aria-label={form.note}
          >
            <Info className="size-3.5" aria-hidden="true" />
          </span>
        )}
      </span>
      <div className="space-y-2.5 rounded-lg border border-hairline ccode-well px-3.5 py-3">
        {form.roles.map((r) => (
          <div key={r.key} className="grid grid-cols-[6.5rem_1fr] items-start gap-x-3">
            <span className="pt-1.5 text-xs text-l2">{r.label}</span>
            {/* text-sm 定住下拉字号：按钮 font: inherit，不给就随外层变大（与 Agent 下拉对齐） */}
            <span className="min-w-0 text-sm">
              <MenuSelect
                aria-label={r.label}
                value={roles[r.key] ?? ""}
                options={options}
                onChange={(v) => onRolesChange({ ...roles, [r.key]: v || null })}
              />
              <span className="mt-0.5 block text-micro leading-4 text-l3">
                {r.hint}
                {reachNote(r.reach) && `。${reachNote(r.reach)}`}
              </span>
            </span>
          </div>
        ))}
        {form.displayNames && (
          <div className={form.roles.length > 0 ? "border-t border-hairline pt-2" : undefined}>
            <ModelDisplayNames
              title="改模型选择器里的显示名"
              hint={namesHint}
              models={listed}
              names={roles.displayNames ?? {}}
              connName={connName}
              onChange={(displayNames) => onRolesChange({ ...roles, displayNames })}
            />
          </div>
        )}
      </div>
    </div>
  );
}
