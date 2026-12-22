import type { ComponentProps } from "react";
import type { AssetItem } from "@/stores/projects-store";
import { TaskHome } from "./TaskHome";
import "@/styles/project-task-home.css";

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
          <button type="button" className="composer-blocks__chip-remove"
            onClick={() => onChange(ids.filter(id => id !== asset.id))}
            aria-label={`移除本次资料 ${asset.name}`}>
            <span aria-hidden="true">×</span>
          </button>
        </span>
      ))}
      {invalid && <>
        <span role="alert">部分项目资料已失效</span>
        <button type="button" className="pd-btn pd-btn--small" onClick={() => onChange(selected.map(asset => asset.id))}>
          移除失效选择
        </button>
      </>}
      {selected.length > 1 && (
        <button type="button" className="pd-btn pd-btn--small" onClick={() => onChange([])}>清除本次资料选择</button>
      )}
    </div>
  );
}

type ProjectTaskHomeProps = Omit<ComponentProps<typeof TaskHome>, "selectedFileCount"> & {
  draftKey: string;
  projectAssets?: ProjectAssets;
};

export function ProjectTaskHome({ projectAssets, ...props }: ProjectTaskHomeProps) {
  // Discard transient controls on project/account changes while keeping each stored draft.
  return (
    <TaskHome
      key={props.draftKey}
      {...props}
      selectedFileCount={projectAssets?.selected.length}
      draftAttachmentControls={projectAssets?.ids.length ? <ProjectDraftAssets {...projectAssets} /> : props.draftAttachmentControls}
    />
  );
}
