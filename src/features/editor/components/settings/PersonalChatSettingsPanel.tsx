"use client";

import { RefreshCw, Save, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  clearPersonalAiSettings,
  discoverPersonalAiModels,
  loadPersonalAiSettings,
  savePersonalAiSettings,
  type PersonalAiSettings,
} from "../../ai/aiSettingsClient";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const EMPTY_SETTINGS: PersonalAiSettings = {
  chatBaseUrl: "",
  chatModel: "",
  credentialConfigured: false,
  credentialHint: null,
  embeddingAvailable: false,
  enabled: false,
  limits: {
    dailyTokensPerUser: 0,
    dailyTokensPerWorkspace: 0,
    maxInputChars: 0,
    maxOutputTokens: 0,
  },
};

export function PersonalChatSettingsPanel() {
  const [settings, setSettings] = useState<PersonalAiSettings>(EMPTY_SETTINGS);
  const [chatBaseUrl, setChatBaseUrl] = useState("");
  const [selectedChatModel, setSelectedChatModel] = useState("");
  const [manualChatModel, setManualChatModel] = useState("");
  const [useManualChatModel, setUseManualChatModel] = useState(true);
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const chatModel = useManualChatModel ? manualChatModel : selectedChatModel;

  useEffect(() => {
    let cancelled = false;
    void loadPersonalAiSettings()
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setChatBaseUrl(next.chatBaseUrl);
        setSelectedChatModel("");
        setManualChatModel(next.chatModel);
        setUseManualChatModel(true);
      })
      .catch((caught) => {
        if (!cancelled) setError(messageFromError(caught));
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const discoverModels = async () => {
    if (isDiscovering) return;
    setIsDiscovering(true);
    setError("");
    try {
      const result = await discoverPersonalAiModels({
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        chatBaseUrl,
      });
      setModels(result.models);
      if (result.models.length > 0 && (!chatModel || result.models.includes(chatModel))) {
        setSelectedChatModel(chatModel);
        setUseManualChatModel(false);
      } else {
        setSelectedChatModel("");
        setManualChatModel(chatModel);
        setUseManualChatModel(true);
      }
    } catch (caught) {
      setError(messageFromError(caught));
    } finally {
      setIsDiscovering(false);
    }
  };

  const save = async () => {
    if (isSaving) return;
    setIsSaving(true);
    setError("");
    try {
      const next = await savePersonalAiSettings({
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        chatBaseUrl,
        chatModel,
        enabled: settings.enabled,
      });
      setSettings(next);
      setChatBaseUrl(next.chatBaseUrl);
      if (models.includes(next.chatModel)) {
        setSelectedChatModel(next.chatModel);
        setUseManualChatModel(false);
      } else {
        setSelectedChatModel("");
        setManualChatModel(next.chatModel);
        setUseManualChatModel(true);
      }
      setApiKey("");
    } catch (caught) {
      setError(messageFromError(caught));
    } finally {
      setIsSaving(false);
    }
  };

  const clear = async () => {
    if (isClearing) return;
    setIsClearing(true);
    setError("");
    try {
      await clearPersonalAiSettings();
      setSettings(EMPTY_SETTINGS);
      setChatBaseUrl("");
      setSelectedChatModel("");
      setManualChatModel("");
      setUseManualChatModel(true);
      setApiKey("");
      setModels([]);
    } catch (caught) {
      setError(messageFromError(caught));
    } finally {
      setIsClearing(false);
    }
  };

  const updateEnabled = (enabled: boolean) => {
    setSettings((current) => ({ ...current, enabled }));
  };

  if (isLoading) {
    return <p className="py-8 text-sm text-muted-foreground" role="status">正在加载 Chat 配置...</p>;
  }

  return (
    <section className="grid min-w-0 gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b pb-5">
        <div className="grid min-w-0 gap-1">
          <h3 className="text-base font-semibold">个人 Chat 服务</h3>
          <p className="text-sm text-muted-foreground">仅用于当前账号的文本生成、任务提取与问答回答。</p>
        </div>
        <label className="flex items-center gap-2 text-sm font-medium">
          <input
            checked={settings.enabled}
            className="size-4 accent-primary"
            onChange={(event) => updateEnabled(event.target.checked)}
            type="checkbox"
          />
          启用
        </label>
      </div>

      <div className="grid gap-5">
        <label className="grid min-w-0 gap-2 text-sm font-medium">
          Chat Base URL
          <Input
            autoComplete="url"
            onChange={(event) => {
              const nextBaseUrl = event.target.value;
              if (nextBaseUrl === chatBaseUrl) return;
              setChatBaseUrl(nextBaseUrl);
              setModels([]);
              setSelectedChatModel("");
              setManualChatModel(chatModel);
              setUseManualChatModel(true);
            }}
            placeholder="https://api.example.com/v1"
            value={chatBaseUrl}
          />
        </label>

        <label className="grid min-w-0 gap-2 text-sm font-medium">
          API Key
          <Input
            autoComplete="off"
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={settings.credentialConfigured
              ? `已配置 ${settings.credentialHint ?? ""}`
              : "输入个人 API Key"}
            type="password"
            value={apiKey}
          />
        </label>

        <div className="grid min-w-0 gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium">Chat 模型</span>
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <input
                checked={useManualChatModel}
                className="size-4 accent-primary"
                disabled={models.length === 0}
                onChange={(event) => {
                  if (event.target.checked) {
                    setManualChatModel(selectedChatModel || manualChatModel);
                    setUseManualChatModel(true);
                    return;
                  }
                  setUseManualChatModel(false);
                }}
                type="checkbox"
              />
              手动指定模型 ID
            </label>
          </div>
          {useManualChatModel ? (
            <Input
              aria-label="Chat 模型 ID"
              onChange={(event) => setManualChatModel(event.target.value)}
              placeholder="输入模型 ID"
              value={manualChatModel}
            />
          ) : (
            <Select onValueChange={setSelectedChatModel} value={selectedChatModel || undefined}>
              <SelectTrigger aria-label="Chat 模型" className="w-full min-w-0">
                <SelectValue placeholder="选择已发现的模型" />
              </SelectTrigger>
              <SelectContent className="max-w-[calc(100vw-3rem)]" position="popper">
                {models.map((model) => (
                  <SelectItem className="min-w-0 break-all whitespace-normal" key={model} value={model}>
                    {model}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={isDiscovering || !chatBaseUrl.trim()}
              onClick={() => void discoverModels()}
              size="sm"
              type="button"
              variant="outline"
            >
              <RefreshCw aria-hidden="true" className={isDiscovering ? "size-4 animate-spin" : "size-4"} />
              {models.length > 0 ? "重新获取模型" : "获取模型"}
            </Button>
            {models.length > 0 ? <span className="text-xs text-muted-foreground">已发现 {models.length} 个模型</span> : null}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-y py-4">
        <div className="grid gap-1 text-sm">
          <span className="font-medium">共享 Embedding</span>
          <span className="text-muted-foreground">文档索引与问题向量化由项目服务承担。</span>
        </div>
        <Badge variant={settings.embeddingAvailable ? "secondary" : "outline"}>
          {settings.embeddingAvailable ? "可用" : "未配置"}
        </Badge>
      </div>

      {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}

      <div className="flex flex-wrap justify-between gap-3">
        <Button
          disabled={isClearing || (!settings.credentialConfigured && !chatBaseUrl && !chatModel)}
          onClick={() => void clear()}
          type="button"
          variant="ghost"
        >
          <Trash2 aria-hidden="true" className="size-4" />
          {isClearing ? "正在清除..." : "清除配置"}
        </Button>
        <Button disabled={isSaving} onClick={() => void save()} type="button">
          <Save aria-hidden="true" className="size-4" />
          {isSaving ? "正在保存..." : "保存配置"}
        </Button>
      </div>
    </section>
  );
}

function messageFromError(error: unknown) {
  return error instanceof Error ? error.message : "请求失败";
}
