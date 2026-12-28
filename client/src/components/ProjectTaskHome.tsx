import { InlineButton } from "@/components/Button";
import type { ComponentProps, ReactNode } from "react";
import type { AssetItem } from "@/stores/projects-store";
import { Composer } from "./Composer";

type ProjectAssets = {
  ids: string[];
  selected: Pick<AssetItem, "id" | "name">[];
  invalid: boolean;
  onChange: (ids: string[]) => void;
};

function ProjectDraftAssets({ ids, selected, invalid, onChange }: ProjectAssets) {
  return (
    <div className="composer-blocks project-draft-assets" role="group" aria-label="本次项目资料"
      onClick={event => event.stopPropagation()}>
      {selected.map(asset => (
        <span className="composer-blocks__chip" key={asset.id}>
          <span className="project-draft-assets__name" title={asset.name}>{asset.name}</span>
          <InlineButton type="button" className="composer-blocks__chip-remove"
            onClick={() => onChange(ids.filter(id => id !== asset.id))}
            aria-label={`移除本次资料 ${asset.name}`}>
            <span aria-hidden="true">×</span>
          </InlineButton>
        </span>
      ))}
      {invalid && <>
        <span role="alert">部分项目资料已失效</span>
        <InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => onChange(selected.map(asset => asset.id))}>
          移除失效选择
        </InlineButton>
      </>}
      {selected.length > 1 && (
        <InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => onChange([])}>清除本次资料选择</InlineButton>
      )}
    </div>
  );
}

type ProjectTaskHomeProps = Omit<ComponentProps<typeof Composer>, "compact" | "homeLayout" | "showMeta" | "showDisclaimer" | "placeholder"> & {
  draftKey: string;
  projectAssets?: ProjectAssets;
  beforeComposer?: ReactNode;
};

export function ProjectTaskHome({ projectAssets, beforeComposer, ...props }: ProjectTaskHomeProps) {
  const projectFileCount = projectAssets?.selected.length ?? 0;
  // Discard transient controls on project/account changes while keeping each stored draft.
  return <>
    {beforeComposer}
    <Composer
      key={props.draftKey}
      {...props}
      compact
      showMeta
      showDisclaimer
      placeholder={count => {
        const total = count + projectFileCount;
        if (total === 0) return "让 Echo 在这个项目里做什么？";
        return total === 1 ? "如何处理此文件？" : "这些文件用来做什么？";
      }}
      draftAttachmentControls={projectAssets?.ids.length ? <ProjectDraftAssets {...projectAssets} /> : props.draftAttachmentControls}
    />
  </>;
}
