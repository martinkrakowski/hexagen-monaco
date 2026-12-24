"use client";

import React, { memo, useRef, useEffect } from "react";
import { Pencil, Trash2, Users } from "lucide-react";
import { Checkbox, Button, Tooltip } from "@hexagen/ui";
import type { ProjectListItem } from "../domain/project-list";

interface ProjectRowProps {
  item: ProjectListItem;
  isSelected: boolean;
  onToggleSelect: (id: string) => void;
  onLoadProject: (id: string) => void;
  onRequestRename: (id: string) => void;
  onRequestDelete: (id: string) => void;
  canDelete?: boolean;
  /** Absent when this project offers no sharing to the caller. */
  onRequestShare?: (id: string) => void;
  relativeTime: (ts: number) => string;
  shortDate: (ts: number) => string;
  isRenaming?: boolean;
  renameValue?: string;
  onUpdateRenameValue?: (value: string) => void;
  onCommitRename?: (id: string) => void;
  onCancelRename?: () => void;
}

export const ProjectRow = memo(function ProjectRow({
  item,
  isSelected,
  onToggleSelect,
  onLoadProject,
  onRequestRename,
  onRequestDelete,
  canDelete = true,
  onRequestShare,
  relativeTime,
  shortDate,
  isRenaming = false,
  renameValue,
  onUpdateRenameValue,
  onCommitRename,
  onCancelRename,
}: ProjectRowProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const isCancellingRef = useRef(false);

  useEffect(() => {
    if (isRenaming && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isRenaming]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && onCommitRename) {
      onCommitRename(item.id);
    } else if (e.key === "Escape" && onCancelRename) {
      isCancellingRef.current = true;
      onCancelRename();
    }
  };

  return (
    <tr className="group border-b border-border transition-colors hover:bg-accent/30 h-12">
      <td className="w-10 px-3 py-2">
        <Checkbox
          checked={isSelected}
          onCheckedChange={() => onToggleSelect(item.id)}
          aria-label={`Select ${item.name}`}
        />
      </td>
      <td className="px-3 py-2">
        <div className="min-w-0">
          {isRenaming ? (
            <input
              ref={inputRef}
              type="text"
              value={renameValue ?? item.name}
              onChange={(e) => onUpdateRenameValue?.(e.target.value)}
              onKeyDown={handleKeyDown}
              onBlur={() => {
                if (isCancellingRef.current) {
                  isCancellingRef.current = false;
                  return;
                }
                onCommitRename?.(item.id);
              }}
              className="text-sm bg-background border border-ring rounded px-2 py-1 w-full max-w-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`Rename ${item.name}`}
            />
          ) : (
            <button
              type="button"
              onClick={() => onLoadProject(item.id)}
              className="text-primary hover:underline cursor-pointer text-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              {item.name}
            </button>
          )}
          <p className="text-xs text-muted-foreground truncate max-w-md hidden sm:block">
            {item.description}
          </p>
        </div>
      </td>
      <td className="px-3 py-2 text-sm text-muted-foreground hidden lg:table-cell">
        <span className="font-mono text-xs">{item.namespace}</span>
      </td>
      <td className="px-3 py-2 text-sm text-muted-foreground hidden sm:table-cell">
        {item.boundedContextCount > 0 ? (
          <Tooltip
            ariaLabel={`${item.boundedContextCount} bounded contexts`}
            content={
              <ul className="space-y-0.5">
                {item.boundedContextNames.map((name, i) => (
                  // Names aren't unique (schema only enforces non-empty), so the
                  // index disambiguates duplicates. Safe here: a static,
                  // display-only list that never reorders.
                  <li key={`${name}-${i}`}>{name}</li>
                ))}
              </ul>
            }
          >
            <span className="tabular-nums underline decoration-dotted underline-offset-2">
              {item.boundedContextCount}
            </span>
          </Tooltip>
        ) : (
          <span className="tabular-nums">0</span>
        )}
      </td>
      <td className="px-3 py-2 text-sm text-muted-foreground hidden xl:table-cell">
        {item.apiLabel}
      </td>
      <td className="px-3 py-2 text-sm text-muted-foreground hidden xl:table-cell">
        {item.uiLabel}
      </td>
      <td className="w-32 px-3 py-2 text-sm text-muted-foreground hidden md:table-cell">
        {relativeTime(item.updatedAt)}
      </td>
      <td className="w-32 px-3 py-2 text-sm text-muted-foreground hidden lg:table-cell">
        {shortDate(item.createdAt)}
      </td>
      <td className="w-32 px-3 py-2">
        <div className="flex items-center gap-1 opacity-100 md:opacity-0 md:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => onRequestRename(item.id)}
            aria-label={`Rename ${item.name}`}
            className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <Pencil className="h-4 w-4" />
          </Button>
          {onRequestShare && (
            <Button
              variant="ghost"
              size="icon"
              onClick={() => onRequestShare(item.id)}
              aria-label={`Share ${item.name}`}
              className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <Users className="h-4 w-4" />
            </Button>
          )}
          {canDelete && (
            <Button
              variant="ghost"
              size="icon"
              onClick={() => onRequestDelete(item.id)}
              aria-label={`Delete ${item.name}`}
              className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      </td>
    </tr>
  );
});
