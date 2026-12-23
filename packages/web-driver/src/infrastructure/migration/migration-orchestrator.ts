export interface MigrationStep {
  id: string;
  description: string;
  migrate(): Promise<MigrationResult>;
  verify(): Promise<boolean>;
}

export interface MigrationResult {
  success: boolean;
  recordsMigrated: number;
  errors: string[];
}

export interface MigrationStatus {
  completedSteps: string[];
  pendingSteps: string[];
  lastRunAt: number | null;
}

export class MigrationOrchestrator {
  private steps: MigrationStep[];
  private statusKey = "hexagen:migration:status";
  private migrationPromise: Promise<MigrationResult[]> | null = null;

  constructor(steps: MigrationStep[]) {
    this.steps = steps;
  }

  get ready(): Promise<void> {
    return (
      this.migrationPromise?.then(
        () => {},
        () => {},
      ) ?? Promise.resolve()
    );
  }

  async runPending(): Promise<MigrationResult[]> {
    if (typeof window === "undefined") return [];
    if (this.migrationPromise) return this.migrationPromise;

    const promise = this.executePending();
    this.migrationPromise = promise;
    promise
      .finally(() => {
        this.migrationPromise = null;
      })
      .catch(() => {});
    return promise;
  }

  private async executePending(): Promise<MigrationResult[]> {
    const stored = this.readStoredStatus();
    if (!stored.readable) {
      // Which steps are done is unknown, so none is run and none is recorded.
      return [
        {
          success: false,
          recordsMigrated: 0,
          errors: ["Migration status could not be read from browser storage"],
        },
      ];
    }
    const status = this.parseStatus(stored.raw);
    const pending = this.steps.filter(
      (step) => !status.completedSteps.includes(step.id),
    );

    if (pending.length === 0) {
      return [];
    }

    const results: MigrationResult[] = [];

    for (const step of pending) {
      const result = await step.migrate();
      results.push(result);

      if (result.success) {
        const verified = await step.verify();
        if (verified) {
          this.markComplete(step.id);
        }
      }
    }

    this.updateLastRun();

    return results;
  }

  getStatus(): MigrationStatus {
    if (typeof window === "undefined") {
      return {
        completedSteps: [],
        pendingSteps: this.steps.map((s) => s.id),
        lastRunAt: null,
      };
    }

    // Unreadable reports every step as pending, never as complete.
    const stored = this.readStoredStatus();
    return this.parseStatus(stored.readable ? stored.raw : null);
  }

  private readStoredStatus():
    | { readable: true; raw: string | null }
    | { readable: false } {
    try {
      return { readable: true, raw: localStorage.getItem(this.statusKey) };
    } catch {
      return { readable: false };
    }
  }

  private parseStatus(raw: string | null): MigrationStatus {
    if (!raw) {
      return {
        completedSteps: [],
        pendingSteps: this.steps.map((s) => s.id),
        lastRunAt: null,
      };
    }

    try {
      const parsed = JSON.parse(raw) as {
        completedSteps: string[];
        lastRunAt: number | null;
      };
      return {
        completedSteps: parsed.completedSteps ?? [],
        pendingSteps: this.steps
          .map((s) => s.id)
          .filter((id) => !parsed.completedSteps?.includes(id)),
        lastRunAt: parsed.lastRunAt ?? null,
      };
    } catch {
      return {
        completedSteps: [],
        pendingSteps: this.steps.map((s) => s.id),
        lastRunAt: null,
      };
    }
  }

  isComplete(stepId: string): boolean {
    const status = this.getStatus();
    return status.completedSteps.includes(stepId);
  }

  private markComplete(stepId: string): void {
    if (typeof window === "undefined") return;

    this.updateStoredStatus((status) => {
      if (!status.completedSteps.includes(stepId)) {
        status.completedSteps.push(stepId);
      }
    });
  }

  private updateLastRun(): void {
    if (typeof window === "undefined") return;

    this.updateStoredStatus((status) => {
      status.lastRunAt = Date.now();
    });
  }

  /**
   * Best effort, and never blind: a status that cannot be read is not replaced,
   * because that would drop the steps already recorded in it. A step whose
   * completion could not be stored stays pending and runs again next time.
   */
  private updateStoredStatus(change: (status: MigrationStatus) => void): void {
    const stored = this.readStoredStatus();
    if (!stored.readable) return;
    const status = this.parseStatus(stored.raw);
    change(status);
    try {
      localStorage.setItem(this.statusKey, JSON.stringify(status));
    } catch {
      // Not recorded, so not complete.
    }
  }
}
