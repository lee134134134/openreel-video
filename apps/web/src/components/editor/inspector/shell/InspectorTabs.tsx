import * as React from "react";
import { Tabs, TabsList, TabsTrigger } from "@openreel/ui";
import type { InspectorTabDef, InspectorTabId } from "../clip-tabs.config";

export interface InspectorTabsProps {
  tabs: InspectorTabDef[];
  activeId: InspectorTabId;
  onSelect: (id: InspectorTabId) => void;
}

export const InspectorTabs: React.FC<InspectorTabsProps> = ({ tabs, activeId, onSelect }) => {
  return (
    <Tabs
      value={activeId}
      onValueChange={(value) => onSelect(value as InspectorTabId)}
      className="shrink-0"
    >
      <TabsList
        aria-label="Inspector tabs"
        className="mx-2.5 my-2 flex h-auto items-center justify-start gap-[3px] overflow-x-auto rounded-xl border-0 bg-bg-2 p-[3px] scrollbar-none"
        layoutId="inspector-tabs"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          return (
            <TabsTrigger
              key={tab.id}
              value={tab.id}
              onClick={() => onSelect(tab.id)}
              className="h-8 gap-1.5 rounded-lg px-3 text-[12px] font-medium tracking-[-0.01em] text-fg-3 transition-colors hover:text-fg-2 data-[state=active]:text-fg [&>span]:rounded-[9px] [&>span]:bg-bg-elev [&>span]:shadow-[0_1px_2px_rgba(0,0,0,0.06),0_0_0_0.5px_var(--border-strong)] dark:[&>span]:bg-bg-3"
            >
              <Icon size={14} aria-hidden />
              {tab.label}
            </TabsTrigger>
          );
        })}
      </TabsList>
    </Tabs>
  );
};
