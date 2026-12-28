import { InlineButton } from "@/components/Button";
import { capabilityGroups, type CapabilityGroup } from "@/lib/builtin-capabilities";

export type CatalogGroupFilter = "all" | CapabilityGroup;

export function CatalogNavigation({ personalLabel, personalCount,
  showingBuiltin, onCollection, group, onGroup, groups }: {
  personalLabel: string;
  personalCount: number;
  showingBuiltin: boolean;
  onCollection: (showingBuiltin: boolean) => void;
  group: CatalogGroupFilter;
  onGroup: (group: CatalogGroupFilter) => void;
  groups: readonly CapabilityGroup[];
}) {
  // A domain button also returns to the built-in collection from the personal view.
  const selectGroup = (nextGroup: CatalogGroupFilter) => {
    if (!showingBuiltin) onCollection(true);
    onGroup(nextGroup);
  };

  return <div className="capability-catalog-navigation" role="group" aria-label="目录筛选">
    <div className="capability-catalog-groups" role="group" aria-label="工作领域">
      <InlineButton type="button" aria-pressed={showingBuiltin && group === "all"} onClick={() => selectGroup("all")}>全部领域</InlineButton>
      {groups.map(key => <InlineButton key={key} type="button" aria-pressed={showingBuiltin && group === key} onClick={() => selectGroup(key)}>
        {capabilityGroups[key]}
      </InlineButton>)}
    </div>
    <div className="capability-catalog-personal">
      <InlineButton type="button" aria-pressed={!showingBuiltin} onClick={() => onCollection(false)}>
        {personalLabel}<span>（{personalCount}）</span>
      </InlineButton>
    </div>
  </div>;
}
