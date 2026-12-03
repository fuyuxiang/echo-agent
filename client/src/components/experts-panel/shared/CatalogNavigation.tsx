import { capabilityGroups, type CapabilityGroup } from "@/lib/builtin-capabilities";

export type CatalogGroupFilter = "all" | CapabilityGroup;

export function CatalogNavigation({ builtinLabel, personalLabel, builtinCount, personalCount,
  showingBuiltin, onCollection, group, onGroup, groups }: {
  builtinLabel: string;
  personalLabel: string;
  builtinCount: number;
  personalCount: number;
  showingBuiltin: boolean;
  onCollection: (showingBuiltin: boolean) => void;
  group: CatalogGroupFilter;
  onGroup: (group: CatalogGroupFilter) => void;
  groups: readonly CapabilityGroup[];
}) {
  return <div className="capability-catalog-navigation">
    <div className="capability-catalog-collections" role="group" aria-label="资源来源">
      <button type="button" aria-pressed={showingBuiltin} onClick={() => onCollection(true)}>
        {builtinLabel}<span>{builtinCount}</span>
      </button>
      <button type="button" aria-pressed={!showingBuiltin} onClick={() => onCollection(false)}>
        {personalLabel}<span>{personalCount}</span>
      </button>
    </div>
    {showingBuiltin && <div className="capability-catalog-groups" role="group" aria-label="工作领域">
      <button type="button" aria-pressed={group === "all"} onClick={() => onGroup("all")}>全部领域</button>
      {groups.map(key => <button key={key} type="button" aria-pressed={group === key} onClick={() => onGroup(key)}>
        {capabilityGroups[key]}
      </button>)}
    </div>}
  </div>;
}
