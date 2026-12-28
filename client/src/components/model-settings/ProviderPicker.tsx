import { InlineButton } from "@/components/Button";
import { ChevronRight } from "lucide-react";
import type { ModelProviderEntry } from "@/lib/agent-client";
import { ProviderLogo } from "./ProviderLogo";
import {
  PROVIDER_PRESETS,
  SERVICE_GROUPS,
  connectionName,
  connectionOrigin,
  isCustomConnection,
  serviceKind,
  type ServiceKind,
} from "./provider-presets";

// Both custom transports share one entry. The protocol is set in the next step.
const kinds = SERVICE_GROUPS.flatMap(group => group.kinds).filter(kind => kind !== "custom_anthropic");

function serviceLabel(kind: ServiceKind) {
  return isCustomConnection(kind) ? "自定义接口" : PROVIDER_PRESETS[kind].shortLabel;
}

function host(address?: string) {
  return connectionOrigin(address)?.replace(/^https?:\/\//, "");
}

export function ProviderPicker({ providers, onSelect, onReuse }: {
  providers: ModelProviderEntry[];
  onSelect: (kind: ServiceKind) => void;
  onReuse: (id: string) => void;
}) {
  return <div className="model-provider-picker">
    {providers.length > 0 && <section aria-labelledby="model-saved-connections">
      <div className="model-provider-picker__heading">
        <h3 id="model-saved-connections">已保存的连接</h3>
        <span>无需重复填写密钥</span>
      </div>
      <div className="model-provider-picker__list">
        {providers.map((provider, index) => {
          const name = connectionName(provider);
          const address = host(provider.baseUrl);
          return <InlineButton type="button" key={provider.id} className="model-provider-picker__saved"
            data-modal-initial-focus={index === 0 || undefined}
            data-connection-id={provider.id} onClick={() => onReuse(provider.id)}>
            <ProviderLogo kind={serviceKind(provider)} size={24} />
            <span>{name}</span>
            {address && address !== name && <small>{address}</small>}
            <ChevronRight size={15} aria-hidden="true" />
          </InlineButton>;
        })}
      </div>
    </section>}
    <section aria-labelledby="model-new-connection">
      <div className="model-provider-picker__heading"><h3 id="model-new-connection">新建连接</h3></div>
      <div className="model-provider-picker__grid">
        {kinds.map((kind, index) => <InlineButton key={kind} type="button" className="model-provider-picker__option"
          data-service-kind={kind} data-modal-initial-focus={(!providers.length && index === 0) || undefined}
          onClick={() => onSelect(kind)}>
          <ProviderLogo kind={kind} />
          <span>{serviceLabel(kind)}</span>
          <ChevronRight size={15} aria-hidden="true" />
        </InlineButton>)}
      </div>
    </section>
  </div>;
}

export function SelectedProvider({ provider, kind, baseUrl, onSwitch }: {
  provider?: ModelProviderEntry;
  kind: ServiceKind;
  baseUrl?: string;
  onSwitch: () => void;
}) {
  const name = provider ? connectionName(provider) : serviceLabel(kind);
  const address = host(baseUrl);
  return <InlineButton type="button" className="model-provider-picker__selected" aria-label="切换"
    aria-describedby="model-current-provider" onClick={onSwitch}>
    <ProviderLogo kind={provider ? serviceKind(provider) : kind} size={28} />
    <span id="model-current-provider">{name}
      {provider ? <small>沿用已保存的密钥{address && address !== name ? ` · ${address}` : ""}</small>
        : address && <small>{address}</small>}
    </span>
    <span>切换<ChevronRight size={15} aria-hidden="true" /></span>
  </InlineButton>;
}
