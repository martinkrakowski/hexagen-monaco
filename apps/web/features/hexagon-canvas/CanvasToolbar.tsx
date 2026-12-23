import { Button } from "@hexagen/ui";
import { Plus, Download, Undo2, Redo2, RefreshCw } from "lucide-react";

export interface CanvasToolbarProps {
  onAddNode?: () => void;
  onExport?: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onCleanup?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
}

export function CanvasToolbar({
  onAddNode,
  onExport,
  onUndo,
  onRedo,
  onCleanup,
  canUndo = false,
  canRedo = false,
}: CanvasToolbarProps) {
  return (
    <div className="flex items-center gap-2 p-2 border-b border-border bg-background">
      <Button size="sm" onClick={onAddNode}>
        <Plus className="h-4 w-4 mr-1" />
        Add Node
      </Button>

      <div className="h-6 w-px bg-border mx-1" />

      <Button
        size="sm"
        variant="outline"
        onClick={onUndo}
        disabled={!canUndo}
        aria-label="Undo"
        title="Undo last change"
      >
        <Undo2 className="h-4 w-4" />
      </Button>

      <Button
        size="sm"
        variant="outline"
        onClick={onRedo}
        disabled={!canRedo}
        aria-label="Redo"
        title="Redo last change"
      >
        <Redo2 className="h-4 w-4" />
      </Button>

      <div className="h-6 w-px bg-border mx-1" />

      <Button
        size="sm"
        variant="outline"
        onClick={onCleanup}
        title="Recalculate layout (clears manual positioning)"
      >
        <RefreshCw className="h-4 w-4 mr-1" />
        Clean-up
      </Button>

      <div className="flex-1" />

      <Button size="sm" variant="outline" onClick={onExport}>
        <Download className="h-4 w-4 mr-1" />
        Export
      </Button>
    </div>
  );
}

// Made with Bob
