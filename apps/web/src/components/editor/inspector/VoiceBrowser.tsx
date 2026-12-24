import React, { useState, useCallback, useRef, useMemo } from "react";
import {
  Play,
  Pause,
  Search,
  Star,
  StarOff,
  ChevronDown,
  Loader2,
} from "@/icons/lucide-compat";
import { ToolcraftButton as Button } from "@openreel/ui";
import { ToolcraftIconButton as IconButton } from "@openreel/ui";
import { ToolcraftSelectableCard as SelectableCard } from "@openreel/ui";
import { ToolcraftText as Text } from "@openreel/ui";
import { ToolcraftTextInputControl } from "@openreel/ui";
import { useSettingsStore } from "../../../stores/settings-store";
import type { ElevenLabsVoice } from "./tts-types";

interface VoiceBrowserProps {
  selectedVoice: string;
  onSelectVoice: (voiceId: string) => void;
  allVoices: ElevenLabsVoice[];
  isLoadingVoices: boolean;
}

export const VoiceBrowser: React.FC<VoiceBrowserProps> = ({
  selectedVoice,
  onSelectVoice,
  allVoices,
  isLoadingVoices,
}) => {
  const {
    favoriteVoices,
    addFavoriteVoice,
    removeFavoriteVoice,
  } = useSettingsStore();

  const [voiceSearch, setVoiceSearch] = useState("");
  const [showAllVoices, setShowAllVoices] = useState(false);
  const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  const isFavoriteVoice = useCallback(
    (voiceId: string) => favoriteVoices.some((v) => v.voiceId === voiceId),
    [favoriteVoices],
  );

  const toggleFavoriteVoice = useCallback(
    (voice: ElevenLabsVoice) => {
      if (isFavoriteVoice(voice.voice_id)) {
        removeFavoriteVoice(voice.voice_id);
      } else {
        addFavoriteVoice({
          voiceId: voice.voice_id,
          name: voice.name,
          previewUrl: voice.preview_url,
        });
      }
    },
    [isFavoriteVoice, addFavoriteVoice, removeFavoriteVoice],
  );

  const previewVoice = useCallback((previewUrl?: string, voiceId?: string) => {
    if (!previewUrl) return;

    if (previewAudioRef.current && previewingVoice === voiceId) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
      setPreviewingVoice(null);
      return;
    }

    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }

    setPreviewingVoice(voiceId ?? null);

    const audio = new Audio();
    audio.crossOrigin = "anonymous";
    previewAudioRef.current = audio;

    audio.onended = () => {
      previewAudioRef.current = null;
      setPreviewingVoice(null);
    };
    audio.onerror = () => {
      previewAudioRef.current = null;
      setPreviewingVoice(null);
    };

    audio.src = previewUrl;
    audio.play().catch(() => {
      previewAudioRef.current = null;
      setPreviewingVoice(null);
    });
  }, [previewingVoice]);

  const filteredVoices = useMemo(() => {
    return allVoices.filter((v) => {
      if (!voiceSearch.trim()) return true;
      const q = voiceSearch.toLowerCase();
      return (
        v.name.toLowerCase().includes(q) ||
        v.category?.toLowerCase().includes(q) ||
        Object.values(v.labels || {}).some((l) => l.toLowerCase().includes(q))
      );
    });
  }, [allVoices, voiceSearch]);

  return (
    <div className="space-y-2">
      <Text type="label" color="secondary" weight="medium" className="text-[10px] text-fg-2">
        语音
      </Text>
      <div className="space-y-2">
        {favoriteVoices.length > 0 && (
          <div className="space-y-1.5">
            <span className="text-[9px] text-fg-3 flex items-center gap-1">
              <Star size={9} className="text-amber-400 fill-amber-400" /> 收藏
            </span>
            <div className="flex flex-wrap gap-1.5">
              {favoriteVoices.map((fav) => (
                <SelectableCard
                  key={fav.voiceId}
                  label={fav.name}
                  isSelected={selectedVoice === fav.voiceId}
                  onChange={() => onSelectVoice(fav.voiceId)}
                  onClick={() => onSelectVoice(fav.voiceId)}
                  padding={2}
                  variant={selectedVoice === fav.voiceId ? "green" : "muted"}
                  className={`flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] transition-colors ${
                    selectedVoice === fav.voiceId
                      ? "bg-primary text-white font-medium"
                      : "bg-bg-2 text-fg-2 hover:text-fg border border-border"
                  }`}
                >
                  <Star size={8} className="text-amber-400 fill-amber-400" />
                  <span>{fav.name}</span>
                  {fav.previewUrl && (
                    <IconButton
                      label="预览声音"
                      icon={
                        previewingVoice === fav.voiceId ? (
                          <Pause size={8} />
                        ) : (
                          <Play size={8} />
                        )
                      }
                      variant="ghost"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        previewVoice(fav.previewUrl, fav.voiceId);
                      }}
                      className="ml-0.5 opacity-60 hover:opacity-100"
                    />
                  )}
                </SelectableCard>
              ))}
            </div>
          </div>
        )}

        <Button
          label={showAllVoices ? "隐藏语音浏览器" : "浏览并搜索语音"}
          variant="ghost"
          onClick={() => setShowAllVoices(!showAllVoices)}
          className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg text-[10px] border border-dashed border-border text-fg-3 hover:text-fg hover:border-primary/50 transition-colors"
        >
          <Search size={10} />
          {showAllVoices ? "隐藏语音浏览器" : "浏览并搜索语音"}
          <ChevronDown size={10} className={`transition-transform ${showAllVoices ? "rotate-180" : ""}`} />
        </Button>

        {showAllVoices && (
          <div className="border border-border rounded-lg overflow-hidden">
            <div className="flex items-center gap-2 px-2 py-1.5 border-b border-border bg-bg-1">
              <Search size={12} className="text-fg-3 shrink-0" />
              <ToolcraftTextInputControl
                label="搜索语音"
                isLabelHidden
                value={voiceSearch}
                onChange={setVoiceSearch}
                placeholder="按名称、口音、性别搜索…"
                className="flex-1 bg-transparent text-[10px] text-fg placeholder:text-fg-3 focus:outline-hidden"
                hasAutoFocus
              />
              {isLoadingVoices && <Loader2 size={12} className="animate-spin text-fg-3" />}
            </div>

            <div className="max-h-48 overflow-y-auto">
              {filteredVoices.length === 0 ? (
                <div className="p-3 text-center text-[10px] text-fg-3">
                  {isLoadingVoices ? "正在加载语音…" : allVoices.length === 0 ? (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/15 px-3 py-1.5 font-medium text-amber-400">
                      会话未解锁：请在设置中解锁后浏览语音
                    </span>
                  ) : "没有匹配的语音"}
                </div>
              ) : (
                filteredVoices.map((voice) => {
                  const gender = voice.labels?.gender ?? "";
                  const accent = voice.labels?.accent ?? "";
                  const isSelected = selectedVoice === voice.voice_id;
                  const isFav = isFavoriteVoice(voice.voice_id);

                  return (
                    <div
                      key={voice.voice_id}
                      className={`flex items-center gap-2 px-2 py-1.5 cursor-pointer transition-colors ${
                        isSelected
                          ? "bg-primary/10 border-l-2 border-primary"
                          : "hover:bg-bg-2 border-l-2 border-transparent"
                      }`}
                      onClick={() => onSelectVoice(voice.voice_id)}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10px] font-medium text-fg truncate">
                            {voice.name}
                          </span>
                          {voice.category === "cloned" && (
                            <span className="text-[8px] px-1 py-0.5 rounded bg-primary/20 text-primary">
                              已克隆
                            </span>
                          )}
                          {voice.configured === false ? (
                            <span className="text-[8px] px-1 py-0.5 rounded bg-amber-500/20 text-amber-400" title={voice.reference ? `参考音频来源：${voice.reference}` : undefined}>
                              未配置声纹
                            </span>
                          ) : voice.configured === true ? (
                            <span className="text-[8px] px-1 py-0.5 rounded bg-green-500/20 text-green-400" title={voice.referencePath ?? voice.reference ?? "已绑定参考音频"}>
                              已配置声纹
                            </span>
                          ) : null}
                        </div>
                        <div className="text-[8px] text-fg-3">
                          {[gender, accent, voice.category].filter(Boolean).join(" · ")}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {voice.preview_url && (
                          <IconButton
                            label="预览"
                            icon={
                              previewingVoice === voice.voice_id ? (
                                <Pause size={10} />
                              ) : (
                                <Play size={10} />
                              )
                            }
                            variant="ghost"
                            size="sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              previewVoice(voice.preview_url, voice.voice_id);
                            }}
                            className="p-1 rounded hover:bg-bg-elev text-fg-3 hover:text-fg transition-colors"
                          />
                        )}
                        <IconButton
                          label={isFav ? "从收藏中移除" : "添加到收藏"}
                          icon={
                            isFav ? (
                              <Star size={10} className="fill-current" />
                            ) : (
                              <StarOff size={10} />
                            )
                          }
                          variant="ghost"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleFavoriteVoice(voice);
                          }}
                          className={`p-1 rounded hover:bg-bg-elev transition-colors ${
                            isFav ? "text-amber-400" : "text-fg-3 hover:text-amber-400"
                          }`}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="px-2 py-1 border-t border-border bg-bg-1 text-[8px] text-fg-3 text-center">
              {filteredVoices.length} of {allVoices.length} voices
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
