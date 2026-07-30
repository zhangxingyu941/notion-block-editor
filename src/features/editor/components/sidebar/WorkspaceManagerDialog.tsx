"use client";

import { ArrowLeft, Plus, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { WorkspaceCatalog } from "../../../../shared/workspace";
import type { DeletedWorkspaceSummary } from "../../../../shared/workspaceLifecycle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { workspaceLifecycleRepository } from "../../persistence/workspaceLifecycleRepository";
import { WorkspaceTrashView } from "./workspace-manager/WorkspaceTrashView";

interface WorkspaceManagerDialogProps {
  catalog: WorkspaceCatalog;
  error: string;
  isTransitioning: boolean;
  lifecycleEnabled?: boolean;
  onClose: () => void;
  onCreate: (name: string) => Promise<void>;
  onSwitch: (workspaceId: string) => Promise<void>;
  open: boolean;
  session?: { runServerTransition(op: () => Promise<unknown>): Promise<unknown> };
}

type View = "create" | "list" | "trash";

export function WorkspaceManagerDialog({
  catalog,
  error,
  isTransitioning,
  lifecycleEnabled = false,
  onClose,
  onCreate,
  onSwitch,
  open,
  session,
}: WorkspaceManagerDialogProps) {
  const [view, setView] = useState<View>("list");
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [trashWorkspaces, setTrashWorkspaces] = useState<DeletedWorkspaceSummary[]>([]);
  const [lifecycleError, setLifecycleError] = useState("");
  const [isLifecycleLoading, setIsLifecycleLoading] = useState(false);
  const [restoringWorkspaceId, setRestoringWorkspaceId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setView("list");
      setName("");
      setQuery("");
    }
  }, [open]);

  useEffect(() => {
    if (!lifecycleEnabled || !open || view !== "trash") return;
    let cancelled = false;
    setLifecycleError("");
    setIsLifecycleLoading(true);
    void workspaceLifecycleRepository.listTrash()
      .then((workspaces) => {
        if (!cancelled) setTrashWorkspaces(workspaces);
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
  }, [lifecycleEnabled, open, view]);

  const visibleWorkspaces = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return normalized
      ? catalog.workspaces.filter((workspace) => workspace.name.toLowerCase().includes(normalized))
      : catalog.workspaces;
  }, [catalog.workspaces, query]);

  const createWorkspace = async () => {
    if (!name.trim() || isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onCreate(name.trim());
      setView("list");
      setName("");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }} open={open}>
      <DialogContent className="max-h-[min(42rem,calc(100dvh-2rem))] max-w-xl overflow-hidden p-0">
        <DialogHeader className="relative border-b px-5 py-4 pr-20">
          <DialogTitle>{view === "trash" ? "回收站" : "切换工作区"}</DialogTitle>
          {lifecycleEnabled && view === "list" ? (
            <Button
              aria-label="打开回收站"
              className="absolute right-12 top-1/2 -translate-y-1/2"
              onClick={() => setView("trash")}
              size="icon"
              type="button"
              variant="ghost"
            >
              <Trash2 aria-hidden="true" className="size-4" />
            </Button>
          ) : null}
        </DialogHeader>
        {view === "list" ? (
          <div className="grid min-h-0 gap-4 p-5">
            <label className="relative">
              <Search aria-hidden="true" className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="搜索工作区"
                className="pl-9"
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索工作区"
                role="searchbox"
                value={query}
              />
            </label>
            <div className="grid max-h-[22rem] gap-1 overflow-y-auto">
              {visibleWorkspaces.map((workspace) => {
                const current = workspace.id === catalog.currentWorkspaceId;
                return (
                  <div className="flex min-h-14 items-center gap-3 border-b px-1 py-2 last:border-b-0" key={workspace.id}>
                    <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-md border bg-muted text-sm font-semibold">
                      {workspace.name.trim().charAt(0).toUpperCase() || "N"}
                    </span>
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <span className="flex min-w-0 items-center gap-2">
                        <strong className="truncate text-sm">{workspace.name}</strong>
                        {current ? <Badge variant="secondary">当前</Badge> : null}
                      </span>
                      <span className="text-xs text-muted-foreground">{roleLabel(workspace.role)}</span>
                    </span>
                    {!current ? (
                      <Button
                        disabled={isTransitioning}
                        onClick={() => void onSwitch(workspace.id)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        切换
                      </Button>
                    ) : null}
                  </div>
                );
              })}
              {visibleWorkspaces.length === 0 ? <p className="py-8 text-center text-sm text-muted-foreground">没有匹配的工作区</p> : null}
            </div>
            {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
            <Button disabled={isTransitioning} onClick={() => setView("create")} type="button">
              <Plus aria-hidden="true" className="size-4" />
              新建工作区
            </Button>
          </div>
        ) : view === "trash" ? (
          <div className="grid min-h-0 gap-4 overflow-y-auto p-5">
            <Button aria-label="返回工作区列表" className="w-fit" onClick={() => setView("list")} size="sm" type="button" variant="ghost">
              <ArrowLeft aria-hidden="true" className="size-4" />
              返回
            </Button>
            {lifecycleError ? <p className="text-sm text-destructive" role="alert">{lifecycleError}</p> : null}
            {isLifecycleLoading ? <p className="py-6 text-center text-sm text-muted-foreground" role="status">正在加载回收站...</p> : (
              <WorkspaceTrashView
                isRestoringId={restoringWorkspaceId}
                onRestore={async (workspaceId) => {
                  if (!session) return;
                  setRestoringWorkspaceId(workspaceId);
                  try {
                    await session.runServerTransition(() => workspaceLifecycleRepository.restore(workspaceId));
                  } finally {
                    setRestoringWorkspaceId(null);
                  }
                }}
                workspaces={trashWorkspaces}
              />
            )}
          </div>
        ) : (
          <form className="grid gap-5 p-5" onSubmit={(event) => { event.preventDefault(); void createWorkspace(); }}>
            <Button aria-label="返回工作区列表" className="w-fit" onClick={() => setView("list")} size="sm" type="button" variant="ghost">
              <ArrowLeft aria-hidden="true" className="size-4" />
              返回
            </Button>
            <label className="grid gap-2 text-sm font-medium">
              工作区名称
              <Input autoFocus maxLength={80} onChange={(event) => setName(event.target.value)} value={name} />
            </label>
            {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
            <Button disabled={isSubmitting || isTransitioning || !name.trim()} type="submit">
              <Plus aria-hidden="true" className="size-4" />
              {isSubmitting ? "正在创建..." : "创建并切换"}
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function roleLabel(role: "editor" | "owner" | "viewer") {
  if (role === "owner") return "所有者";
  if (role === "editor") return "编辑者";
  return "访客";
}

function messageFromError(error: unknown) {
  return error instanceof Error ? error.message : "请求失败";
}
