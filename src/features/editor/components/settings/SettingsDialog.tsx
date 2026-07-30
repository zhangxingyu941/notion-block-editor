"use client";

import {
  Bot,
  Building2,
  Mail,
  Save,
  ShieldAlert,
  Users,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import type { WorkspaceSummary } from "../../../../shared/workspace";
import type { WorkspaceDeletionSummary } from "../../../../shared/workspaceLifecycle";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { workspaceLifecycleRepository } from "../../persistence/workspaceLifecycleRepository";
import { WorkspaceDangerZone } from "../sidebar/workspace-manager/WorkspaceDangerZone";
import { WorkspaceInvitesTab } from "../sidebar/workspace-manager/WorkspaceInvitesTab";
import { WorkspaceMembersTab } from "../sidebar/workspace-manager/WorkspaceMembersTab";
import { PersonalChatSettingsPanel } from "./PersonalChatSettingsPanel";

type SettingsSection = "chat" | "danger" | "general" | "invites" | "members";

interface SettingsDialogProps {
  currentUserId?: string;
  error: string;
  isTransitioning: boolean;
  lifecycleEnabled?: boolean;
  onClose: () => void;
  onMemberChanged?: () => void;
  onRename: (workspaceId: string, name: string) => Promise<void>;
  open: boolean;
  session?: { runServerTransition(op: () => Promise<unknown>): Promise<unknown> };
  workspace: WorkspaceSummary;
}

export function SettingsDialog({
  currentUserId,
  error,
  isTransitioning,
  lifecycleEnabled = false,
  onClose,
  onMemberChanged,
  onRename,
  open,
  session,
  workspace,
}: SettingsDialogProps) {
  const isOwner = workspace.role === "owner";
  const [section, setSection] = useState<SettingsSection>("general");
  const [deletionSummary, setDeletionSummary] = useState<WorkspaceDeletionSummary | null>(null);
  const [lifecycleError, setLifecycleError] = useState("");
  const [isLifecycleLoading, setIsLifecycleLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSection("general");
    setDeletionSummary(null);
    setLifecycleError("");
  }, [open, workspace.id]);

  useEffect(() => {
    if (!open || section !== "danger" || !isOwner || !lifecycleEnabled) return;
    let cancelled = false;
    setLifecycleError("");
    setIsLifecycleLoading(true);
    void workspaceLifecycleRepository.summary(workspace.id)
      .then((summary) => {
        if (!cancelled) setDeletionSummary(summary);
      })
      .catch((caught) => {
        if (!cancelled) setLifecycleError(messageFromError(caught));
      })
      .finally(() => {
        if (!cancelled) setIsLifecycleLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOwner, lifecycleEnabled, open, section, workspace.id]);

  const navigation: Array<{
    icon: typeof Building2;
    id: SettingsSection;
    label: string;
  }> = [
    { icon: Building2, id: "general", label: "常规" },
    { icon: Users, id: "members", label: "成员与权限" },
    ...(isOwner ? [{ icon: Mail, id: "invites" as const, label: "邀请" }] : []),
    ...(isOwner && lifecycleEnabled
      ? [{ icon: ShieldAlert, id: "danger" as const, label: "危险区域" }]
      : []),
    { icon: Bot, id: "chat", label: "Chat 服务" },
  ];

  return (
    <Dialog onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }} open={open}>
      <DialogContent className="flex max-h-[calc(100dvh-1.5rem)] max-w-4xl flex-col overflow-hidden p-0 sm:max-h-[min(44rem,calc(100dvh-3rem))]">
        <DialogHeader className="border-b px-5 py-4 pr-14">
          <DialogTitle className="min-w-0 truncate">设置 · {workspace.name}</DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <nav aria-label="设置分类" className="flex shrink-0 gap-1 overflow-x-auto border-b p-2 sm:w-52 sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:border-r sm:p-3">
            {navigation.map((item) => {
              const Icon = item.icon;
              return (
                <Button
                  className="shrink-0 justify-start"
                  key={item.id}
                  onClick={() => setSection(item.id)}
                  size="sm"
                  type="button"
                  variant={section === item.id ? "secondary" : "ghost"}
                >
                  <Icon aria-hidden="true" className="size-4" />
                  {item.id === "chat" ? "个人 Chat" : item.label}
                </Button>
              );
            })}
          </nav>
          <div className="min-w-0 flex-1 overflow-y-auto p-5 sm:p-6">
            {section === "general" ? (
              <WorkspaceGeneralPanel
                error={error}
                isOwner={isOwner}
                isTransitioning={isTransitioning}
                onRename={onRename}
                workspace={workspace}
              />
            ) : null}
            {section === "members" ? (
              <WorkspaceMembersTab
                currentUserId={currentUserId}
                onMemberChanged={onMemberChanged}
                session={session}
                workspaceId={workspace.id}
              />
            ) : null}
            {section === "invites" && isOwner ? <WorkspaceInvitesTab workspaceId={workspace.id} /> : null}
            {section === "danger" && isOwner && lifecycleEnabled ? (
              <div className="grid gap-4">
                {lifecycleError ? <p className="text-sm text-destructive" role="alert">{lifecycleError}</p> : null}
                {isLifecycleLoading ? <p className="py-6 text-sm text-muted-foreground" role="status">正在加载删除信息...</p> : null}
                {deletionSummary ? (
                  <WorkspaceDangerZone
                    isDeleting={isTransitioning}
                    onDelete={async (confirmationName) => {
                      if (!session) return;
                      await session.runServerTransition(() => workspaceLifecycleRepository.delete(
                        workspace.id,
                        confirmationName,
                      ));
                    }}
                    summary={deletionSummary}
                  />
                ) : null}
              </div>
            ) : null}
            {section === "chat" ? <PersonalChatSettingsPanel /> : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface WorkspaceGeneralPanelProps {
  error: string;
  isOwner: boolean;
  isTransitioning: boolean;
  onRename: (workspaceId: string, name: string) => Promise<void>;
  workspace: WorkspaceSummary;
}

function WorkspaceGeneralPanel({
  error,
  isOwner,
  isTransitioning,
  onRename,
  workspace,
}: WorkspaceGeneralPanelProps) {
  const [name, setName] = useState(workspace.name);
  const [isSaving, setIsSaving] = useState(false);
  const [localError, setLocalError] = useState("");

  useEffect(() => {
    setName(workspace.name);
    setLocalError("");
  }, [workspace.id, workspace.name]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isOwner || !name.trim() || isSaving || name.trim() === workspace.name) return;
    setIsSaving(true);
    setLocalError("");
    try {
      await onRename(workspace.id, name.trim());
    } catch (caught) {
      setLocalError(messageFromError(caught));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section className="grid max-w-xl gap-6">
      <div className="grid gap-1 border-b pb-5">
        <h3 className="text-base font-semibold">工作区常规</h3>
        <p className="text-sm text-muted-foreground">当前角色：{roleLabel(workspace.role)}</p>
      </div>
      <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
        <label className="grid gap-2 text-sm font-medium">
          工作区名称
          <Input
            disabled={!isOwner || isSaving || isTransitioning}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            value={name}
          />
        </label>
        {!isOwner ? <p className="text-sm text-muted-foreground">只有工作区所有者可以修改名称。</p> : null}
        {localError || error ? <p className="text-sm text-destructive" role="alert">{localError || error}</p> : null}
        {isOwner ? (
          <Button
            className="w-fit"
            disabled={isSaving || isTransitioning || !name.trim() || name.trim() === workspace.name}
            type="submit"
          >
            <Save aria-hidden="true" className="size-4" />
            {isSaving ? "正在保存..." : "保存名称"}
          </Button>
        ) : null}
      </form>
    </section>
  );
}

function roleLabel(role: WorkspaceSummary["role"]) {
  if (role === "owner") return "所有者";
  if (role === "editor") return "编辑者";
  return "访客";
}

function messageFromError(error: unknown) {
  return error instanceof Error ? error.message : "请求失败";
}
