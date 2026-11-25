/**
 * Pure summary model for the thread-level execution plan capsule and popover step targeting.
 */
import type { ExecutionPlan } from "@/agent/types";

export interface ExecutionPlanSummary {
  completedCount: number;
  totalCount: number;
  allCompleted: boolean;
  activeStepIndex: number;
  activeStepId: string | null;
}

// Computes capsule progress counts and the active in_progress step to auto-scroll into view when opened.
export function summarizeExecutionPlan(
  plan: ExecutionPlan | null,
): ExecutionPlanSummary | null {
  if (!plan || plan.steps.length === 0) return null;

  let completedCount = 0;
  let activeStepIndex = -1;

  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index];
    if (!step) continue;
    if (step.status === "completed") {
      completedCount += 1;
    } else if (activeStepIndex === -1 && step.status === "in_progress") {
      activeStepIndex = index;
    }
  }

  const totalCount = plan.steps.length;
  const allCompleted = completedCount === totalCount;
  const activeStepId =
    activeStepIndex >= 0 ? (plan.steps[activeStepIndex]?.id ?? null) : null;

  return {
    completedCount,
    totalCount,
    allCompleted,
    activeStepIndex,
    activeStepId,
  };
}
