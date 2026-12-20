import React, { useCallback } from "react";
import { Settings, Key, Plug, Bot, Sparkles } from "@/icons/lucide-compat";
import { Tabs, TabsList, TabsTrigger } from "@openreel/ui";
import { ToolcraftDialog as Dialog, ToolcraftDialogHeader as DialogHeader } from "@openreel/ui";
import { ToolcraftLayout as Layout, ToolcraftLayoutContent as LayoutContent } from "@openreel/ui";
import { useSettingsStore, type SettingsTab } from "../../../stores/settings-store";
import { GeneralPanel } from "./GeneralPanel";
import { ApiKeysPanel } from "./ApiKeysPanel";
import { McpPanel } from "./McpPanel";
import { AISettingsPanel } from "./AISettingsPanel";
import { SkillsPanel } from "./SkillsPanel";

const isDesktop =
  typeof window !== "undefined" && window.openreel?.platform === "desktop";

const TABS: readonly { id: SettingsTab; label: string; icon: typeof Settings }[] = [
  { id: "general", label: "通用", icon: Settings },
  { id: "ai-editor", label: "AI 编辑器", icon: Bot },
  { id: "skills", label: "技能", icon: Sparkles },
  { id: "api-keys", label: "API 密钥", icon: Key },
  ...(isDesktop
    ? [{ id: "mcp" as const, label: "MCP", icon: Plug }]
    : []),
];

export const SettingsDialog: React.FC = () => {
  const { settingsOpen, settingsTab, closeSettings, openSettings } = useSettingsStore();
  // Older sessions may persist the removed "server" tab, which has no panel.
  // Fall back to the first tab so the dialog is never blank.
  const activeTab: SettingsTab = TABS.some((tab) => tab.id === settingsTab)
    ? settingsTab
    : TABS[0].id;

  const setTab = useCallback((tab: SettingsTab) => {
    openSettings(tab);
  }, [openSettings]);

  return (
    <Dialog
      isOpen={settingsOpen}
      onOpenChange={(open) => !open && closeSettings()}
      width={720}
      purpose="form"
    >
      <Layout
        header={
          <DialogHeader
            title="设置"
            subtitle="配置偏好并管理外部服务的 API 密钥。"
            onOpenChange={(open) => !open && closeSettings()}
            startContent={<Settings size={18} className="text-primary" aria-hidden />}
          />
        }
        content={
          <LayoutContent className="max-h-[70vh] overflow-y-auto">
            <Tabs
              value={activeTab}
              onValueChange={(value) => setTab(value as SettingsTab)}
              className="w-full"
            >
              <TabsList
                aria-label="Settings"
                className="grid h-auto w-full gap-0.5 rounded-[7px] border border-border bg-bg-1 p-0.5"
                layoutId="settings-tabs"
                style={{
                  gridTemplateColumns: `repeat(${TABS.length}, minmax(0, 1fr))`,
                }}
              >
                {TABS.map((tab) => {
                  const Icon = tab.icon;

                  return (
                    <TabsTrigger
                      key={tab.id}
                      value={tab.id}
                      onClick={() => setTab(tab.id)}
                      className="h-8 gap-1.5 rounded-[5px] px-2 text-[12px] font-semibold text-fg-muted data-[state=active]:text-fg"
                      aria-controls={`settings-tabpanel-${tab.id}`}
                      id={`settings-tab-${tab.id}`}
                    >
                      <Icon size={14} aria-hidden />
                      <span className="truncate">{tab.label}</span>
                    </TabsTrigger>
                  );
                })}
              </TabsList>
            </Tabs>

            <div
              role="tabpanel"
              id={`settings-tabpanel-${activeTab}`}
              aria-labelledby={`settings-tab-${activeTab}`}
              className="mt-4"
            >
              {activeTab === "general" && <GeneralPanel />}
              {activeTab === "ai-editor" && <AISettingsPanel />}
              {activeTab === "skills" && <SkillsPanel />}
              {activeTab === "api-keys" && <ApiKeysPanel />}
              {activeTab === "mcp" && <McpPanel />}
            </div>
          </LayoutContent>
        }
      />
    </Dialog>
  );
};
