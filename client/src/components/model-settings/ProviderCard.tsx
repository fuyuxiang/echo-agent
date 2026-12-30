import { Badge } from "@/components/ui/badge";
import { Activity, CheckCircle2, CircleAlert, Ellipsis, Loader2, LockKeyhole } from "lucide-react";
import { useState } from "react";
import type { ModelEntry, ModelProviderEntry } from "@/lib/agent-client";
import { modelTestDuration, type useModelConnectionTests } from "@/lib/use-model-connection-tests";
import { ActionMenuItem, ActionMenu } from "../ActionMenu";
import { Button } from "../Button";
import { ProviderLogo } from "./ProviderLogo";
import { modelName, modelRemoteId, providerDisplayName, serviceKind } from "./provider-presets";

export type ModelTestResult = ReturnType<typeof useModelConnectionTests>["results"][string];

export interface ProviderCardProps {
  provider: ModelProviderEntry;
  models: ModelEntry[];
  defaultId?: string;
  addedIds: string[];
  tests: Record<string, ModelTestResult>;
  busy: boolean;
  organizationExpired: boolean;
  registerRow: (modelId: string, element: HTMLLIElement | null) => void;
  onTest: (model: ModelEntry) => void;
  onDocumentTest: (model: ModelEntry) => void;
  onEditModel: (model: ModelEntry) => void;
  onDeleteModel: (model: ModelEntry) => void;
}

const MENU_CLASS = "topbar-actions__menu";
const ITEM_CLASS = "topbar-actions__item";

export function ProviderCard(props: ProviderCardProps) {
  const { provider, models, tests, busy, organizationExpired } = props;
  const isOrganization = provider.source === "organization";
  const readOnly = isOrganization || Boolean(provider.managed);
  const blocked = isOrganization && organizationExpired;
  const name = providerDisplayName(provider);
  const missingKey = !readOnly && provider.credentialConfigured === false;
  return <section className={`provider-card${blocked ? " provider-card--blocked" : ""}`} aria-label={name}>
    <ul className="provider-card__models">
      {models.map(model => <ModelRow key={model.modelId} model={model} provider={provider} result={tests[model.modelId]}
        editable={!readOnly && !model.managed} blocked={blocked} busy={busy} missingKey={missingKey}
        isDefault={model.modelId === props.defaultId} isNew={props.addedIds.includes(model.modelId)}
        registerRow={props.registerRow} onEditModel={props.onEditModel} onDeleteModel={props.onDeleteModel} onTest={props.onTest} onDocumentTest={props.onDocumentTest} />)}
    </ul>
  </section>;
}

interface ModelRowProps extends Pick<ProviderCardProps, "provider" | "busy" | "registerRow" | "onEditModel" | "onDeleteModel" | "onTest" | "onDocumentTest"> {
  model: ModelEntry;
  result?: ModelTestResult;
  editable: boolean;
  blocked: boolean;
  missingKey: boolean;
  isDefault: boolean;
  isNew: boolean;
}

function ModelRow({
  provider, model, result, editable, blocked, busy, missingKey, isDefault, isNew,
  registerRow, onEditModel, onDeleteModel, onTest, onDocumentTest,
}: ModelRowProps) {
  const [showError, setShowError] = useState(false);
  const name = providerDisplayName(provider);
  const label = modelName(model);
  const remoteId = modelRemoteId(model);
  const title = <strong title={label !== remoteId ? remoteId : undefined}>{label}</strong>;
  const testing = result?.status === "testing";
  const success = result?.status === "success";
  const failed = result?.status === "error";
  const testTip = result && !testing
    ? `测试于 ${new Date(result.completedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}。重新测试可能消耗少量额度`
    : "测试文本回复，可能消耗少量额度";
  return <li className={`provider-card__model${isNew ? " provider-card__model--new" : ""}`} tabIndex={-1}
    data-model-id={model.modelId} ref={element => registerRow(model.modelId, element)}>
    <div className="provider-card__model-main">
      <ProviderLogo kind={serviceKind(provider)} size={26} />
      <div className="provider-card__model-copy">
        <div className="provider-card__model-title">
          {editable ? <Button variant="ghost" className="provider-card__row-edit" aria-label={`编辑模型 ${label}`}
            disabled={busy} onClick={() => onEditModel(model)}>{title}</Button> : title}
          {isDefault && <Badge variant="secondary" className="provider-card__badge">默认</Badge>}
          {isNew && <Badge variant="secondary" className="provider-card__badge provider-card__badge--new">新增</Badge>}
          {missingKey && editable && <Button variant="ghost" className="provider-card__badge provider-card__badge--error"
            disabled={busy} onClick={() => onEditModel(model)}>未配置密钥</Button>}
        </div>
      </div>
    </div>
    <span className="provider-card__model-source" title={name}>
      {!editable && <LockKeyhole size={14} aria-hidden="true" />}
      {provider.source === "organization" ? "组织托管" : editable ? name : `${name} · 只读`}
    </span>
    <div className="provider-card__model-actions">
      {failed && <span className="provider-card__test" role="status">
        <Button variant="ghost" size="compact" className="provider-card__test-toggle" aria-expanded={showError}
          aria-label={`查看 ${label} 的测试错误`} onClick={() => setShowError(value => !value)}>
          <CircleAlert size={14} aria-hidden="true" />失败
        </Button>
      </span>}
      <Button variant="ghost" size="compact" className={success ? "provider-card__test--success" : undefined}
        aria-label={`测试模型 ${label}`} data-tip={testTip} aria-busy={testing} disabled={busy || testing || blocked}
        onClick={() => { setShowError(false); onTest(model); }}>
        {testing ? <><Loader2 className="models-settings-panel__spin" size={14} aria-hidden="true" />测试中</>
          : success ? <><CheckCircle2 size={14} aria-hidden="true" />{Math.round(result.durationMs)} ms</>
          : <><Activity size={14} aria-hidden="true" />{failed ? "重试" : "测试"}</>}
      </Button>
      {result && !failed && <span className="provider-card__test sr-only" role="status">
        {testing ? "测试中" : `通过 · ${modelTestDuration(result.durationMs)}`}
      </span>}
      {provider.source === "organization" && <Button variant="ghost" size="compact"
        aria-label={`文档能力 ${label}`} disabled={busy || blocked} onClick={() => onDocumentTest(model)}>文档能力</Button>}
      {editable && <ActionMenu label={`模型操作 ${label}`} menuLabel={`${label} 操作`} busy={busy} resetKey={model.modelId}
        triggerClassName="echo-button echo-button--ghost echo-button--compact echo-button--icon-only" menuClassName={MENU_CLASS}
        menuZIndex="var(--echo-layer-dialog-popover)" trigger={<Ellipsis size={16} aria-hidden="true" />}>
        {({ close }) => <>
          <ActionMenuItem type="button" role="menuitem" className={ITEM_CLASS} onClick={() => { close(); onDocumentTest(model); }}>验证文档识图</ActionMenuItem>
          <ActionMenuItem type="button" role="menuitem" className={ITEM_CLASS} onClick={() => { close(); onEditModel(model); }}>编辑</ActionMenuItem>
          <ActionMenuItem type="button" role="menuitem" className={`${ITEM_CLASS} provider-card__danger`} onClick={() => { close(); onDeleteModel(model); }}>删除</ActionMenuItem>
        </>}
      </ActionMenu>}
    </div>
    {showError && failed && <p className="provider-card__test-detail">{result.error}</p>}
  </li>;
}
