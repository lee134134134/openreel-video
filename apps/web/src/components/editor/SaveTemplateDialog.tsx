import { useState, useCallback } from "react";
import { Upload, Cloud, HardDrive, Check, AlertCircle } from "@/icons/lucide-compat";
import { ToolcraftButton as Button } from "@openreel/ui";
import { ToolcraftCard as Card } from "@openreel/ui";
import { ToolcraftDialog as Dialog, ToolcraftDialogHeader as DialogHeader } from "@openreel/ui";
import { ToolcraftLayout as Layout, ToolcraftLayoutContent as LayoutContent, ToolcraftLayoutFooter as LayoutFooter } from "@openreel/ui";
import { ToolcraftSelectableCard as SelectableCard } from "@openreel/ui";
import { ToolcraftSelectControl as Selector } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { ToolcraftTextAreaControl } from "@openreel/ui";
import { ToolcraftTextInputControl } from "@openreel/ui";
import { useProjectStore } from "../../stores/project-store";
import { useEngineStore } from "../../stores/engine-store";
import {
  TEMPLATE_CATEGORIES,
  type TemplateCategory,
  type TemplatePlaceholder,
  type Template,
  type ShapeClip,
  type SVGClip,
  type StickerClip,
} from "@openreel/core";
import { templateCloudService } from "../../services/template-cloud-service";

interface TemplateWithGraphics extends Template {
  timeline: Template["timeline"] & {
    graphics?: {
      shapes: ShapeClip[];
      svgs: SVGClip[];
      stickers: StickerClip[];
    };
  };
}

interface SaveTemplateDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SaveTemplateDialog: React.FC<SaveTemplateDialogProps> = ({
  isOpen,
  onClose,
}) => {
  const { project } = useProjectStore();
  const getTemplateEngine = useEngineStore((state) => state.getTemplateEngine);
  const getGraphicsEngine = useEngineStore((state) => state.getGraphicsEngine);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState<TemplateCategory>("custom");
  const [tags, setTags] = useState("");
  const [author, setAuthor] = useState("");
  const [saveLocation, setSaveLocation] = useState<"local" | "cloud">("cloud");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const handleSave = useCallback(async () => {
    if (!name.trim()) {
      setError("请输入模板名称");
      return;
    }

    if (!description.trim()) {
      setError("请填写描述");
      return;
    }

    setIsSaving(true);
    setError(null);

    try {
      const templateEngine = await getTemplateEngine();
      const graphicsEngine = getGraphicsEngine();

      await templateEngine.initialize();

      const tagArray = tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);

      const placeholders: TemplatePlaceholder[] = [];

      const template = templateEngine.createFromProject(project, {
        name: name.trim(),
        description: description.trim(),
        category,
        placeholders,
        tags: tagArray,
      });

      const templateWithMeta = {
        ...template,
        author: author.trim() || "匿名",
      };

      if (graphicsEngine) {
        const shapes = graphicsEngine.getAllShapeClips();
        const svgs = graphicsEngine.getAllSVGClips();
        const stickers = graphicsEngine.getAllStickerClips();

        if (shapes.length > 0 || svgs.length > 0 || stickers.length > 0) {
          (templateWithMeta as TemplateWithGraphics).timeline.graphics = {
            shapes,
            svgs,
            stickers,
          };
        }
      }

      if (saveLocation === "cloud") {
        const result =
          await templateCloudService.uploadTemplate(templateWithMeta);
        if (!result.success) {
          throw new Error(result.error || "上传到云端失败");
        }
      } else {
        await templateEngine.saveTemplate(templateWithMeta);
      }

      setSuccess(true);
      setTimeout(() => {
        onClose();
        setSuccess(false);
        setName("");
        setDescription("");
        setTags("");
        setAuthor("");
        setCategory("custom");
      }, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存模板失败");
    } finally {
      setIsSaving(false);
    }
  }, [
    name,
    description,
    category,
    tags,
    author,
    saveLocation,
    project,
    getTemplateEngine,
    getGraphicsEngine,
    onClose,
  ]);

  if (!isOpen) return null;

  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && onClose()}
      width={512}
      purpose="form"
    >
      <Layout
        header={
          <DialogHeader
            title="保存为模板"
            onOpenChange={(open) => !open && onClose()}
          />
        }
        content={
          <LayoutContent className="max-h-[70vh] overflow-y-auto">
        <div className="space-y-4">
          {success && (
            <Card variant="default" padding={3} className="flex items-center gap-2 border border-status-success/30">
              <Check size={16} className="text-status-success" aria-hidden />
              <Text type="supporting" className="text-status-success">
                模板已保存
              </Text>
            </Card>
          )}

          {error && (
            <Card variant="red" padding={3} className="flex items-center gap-2 border border-status-error/30">
              <AlertCircle size={16} className="text-status-error" aria-hidden />
              <Text type="supporting" className="text-status-error">{error}</Text>
            </Card>
          )}

          <ToolcraftTextInputControl
            label="模板名称"
            isRequired
            type="text"
            value={name}
            onChange={(nextName) => setName(nextName.slice(0, 50))}
            placeholder="我的模板"
            width="100%"
          />
          <Text type="supporting" color="secondary" display="block" className="text-[10px]">
            {name.length}/50 个字符
          </Text>

          <ToolcraftTextAreaControl
            label="描述"
            isRequired
            value={description}
            onChange={setDescription}
            placeholder="描述这个模板的用途和使用方法…"
            rows={4}
            maxLength={500}
            width="100%"
          />

          <Selector
            label="分类"
            value={category}
            onChange={(nextCategory) => setCategory(nextCategory as TemplateCategory)}
            options={TEMPLATE_CATEGORIES.map((cat) => ({
              value: cat.id,
              label: cat.name,
            }))}
            width="100%"
          />

          <ToolcraftTextInputControl
            label="标签（以逗号分隔）"
            type="text"
            value={tags}
            onChange={setTags}
            placeholder="开场, 动画, youtube"
            width="100%"
          />

          <ToolcraftTextInputControl
            label="作者名称"
            type="text"
            value={author}
            onChange={setAuthor}
            placeholder="你的名字或用户名"
            width="100%"
          />

          <div className="space-y-2">
            <Text type="supporting" color="secondary" weight="bold" display="block">
              保存位置
            </Text>
            <div className="grid grid-cols-2 gap-2">
              <SelectableCard
                label="云端"
                isSelected={saveLocation === "cloud"}
                onChange={() => setSaveLocation("cloud")}
                padding={3}
                variant={saveLocation === "cloud" ? "green" : "default"}
              >
                <div className="flex items-center justify-center gap-2">
                  <Cloud size={16} aria-hidden />
                  <Text type="label" weight="bold">云端</Text>
                </div>
              </SelectableCard>
              <SelectableCard
                label="本地"
                isSelected={saveLocation === "local"}
                onChange={() => setSaveLocation("local")}
                padding={3}
                variant={saveLocation === "local" ? "green" : "default"}
              >
                <div className="flex items-center justify-center gap-2">
                  <HardDrive size={16} aria-hidden />
                  <Text type="label" weight="bold">本地</Text>
                </div>
              </SelectableCard>
            </div>
            <Text type="supporting" color="secondary" display="block" className="text-[10px]">
              {saveLocation === "cloud"
                ? "保存到云端，可在任意设备访问"
                : "保存在本地浏览器存储中"}
            </Text>
          </div>
        </div>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider>
            <div className="flex items-center justify-end gap-2">
              <Button
                label="取消"
                variant="ghost"
                onClick={onClose}
                isDisabled={isSaving}
              />
              <Button
                label={isSaving ? "保存中…" : "保存模板"}
                onClick={handleSave}
                isDisabled={isSaving || !name.trim() || !description.trim()}
                isLoading={isSaving}
                variant="primary"
                icon={!isSaving ? <Upload size={16} aria-hidden /> : undefined}
              />
            </div>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
};
