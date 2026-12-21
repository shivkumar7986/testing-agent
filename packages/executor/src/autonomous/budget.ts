// Enforces step, active wall-clock, and optional token budgets for an autonomous test run.
// Edit this file when changing budget accounting, pause/resume behavior, or exhaustion precedence.
import type { AutonomousBudget, TerminationReason } from '@testing-agent/shared'

// --- Types ---

/** Serializable snapshot of current run resource consumption and configured ceilings. */
export interface BudgetSnapshot {
  stepsUsed: number
  maxSteps: number
  elapsedMs: number
  maxWallMs: number
  tokensUsed: number
  maxTokens?: number
}

// --- Main Flow ---

/** Tracks step count, active wall-clock time (excluding paused prompts), and token usage for a run. */
export class Budget {
  private stepsUsed = 0
  private tokensUsed = 0
  private readonly startedAt = Date.now()
  private pausedMs = 0
  private pauseStartedAt: number | null = null
  private pauseDepth = 0

  constructor(private readonly cfg: AutonomousBudget) {}

  /** Starts or nests a wall-clock pause window (used during human-in-the-loop prompts). */
  pause(): void {
    // Reference-counted depth allows nested prompts without resetting the pause start timestamp
    if (this.pauseDepth === 0) {
      this.pauseStartedAt = Date.now()
    }
    this.pauseDepth++
  }

  /** Exits a nested wall-clock pause window and adds paused duration once depth returns to zero. */
  resume(): void {
    if (this.pauseDepth <= 0) return
    this.pauseDepth--
    if (this.pauseDepth === 0 && this.pauseStartedAt !== null) {
      this.pausedMs += Math.max(0, Date.now() - this.pauseStartedAt)
      this.pauseStartedAt = null
    }
  }

  /** Returns active elapsed milliseconds excluding completed and in-progress pause windows. */
  private elapsedMs(): number {
    const activePause =
      this.pauseStartedAt !== null ? Math.max(0, Date.now() - this.pauseStartedAt) : 0
    return Math.max(0, Date.now() - this.startedAt - this.pausedMs - activePause)
  }

  /** Increments the consumed step counter by one. */
  addStep() {
    this.stepsUsed++
  }

  /** Adds prompt input and completion output tokens to the running total. */
  addTokens(input: number, output: number) {
    this.tokensUsed += input + output
  }

  /** Produces a serializable snapshot of current usage and configured ceilings. */
  snapshot(): BudgetSnapshot {
    return {
      stepsUsed: this.stepsUsed,
      maxSteps: this.cfg.maxSteps,
      elapsedMs: this.elapsedMs(),
      maxWallMs: this.cfg.maxWallMs,
      tokensUsed: this.tokensUsed,
      ...(this.cfg.maxTokens ? { maxTokens: this.cfg.maxTokens } : {}),
    }
  }

  /** Returns remaining step allowance (`>= 0`). */
  stepsLeft(): number {
    return Math.max(0, this.cfg.maxSteps - this.stepsUsed)
  }

  /** Returns remaining active wall-clock milliseconds (`>= 0`). */
  msLeft(): number {
    return Math.max(0, this.cfg.maxWallMs - this.elapsedMs())
  }

  /** Returns the first exceeded budget `TerminationReason`, or `null` if budget remains. */
  exhausted(): TerminationReason | null {
    if (this.stepsUsed >= this.cfg.maxSteps) return 'budget_steps'
    if (this.elapsedMs() >= this.cfg.maxWallMs) return 'budget_time'
    if (this.cfg.maxTokens && this.tokensUsed >= this.cfg.maxTokens) return 'budget_tokens'
    return null
  }
}

