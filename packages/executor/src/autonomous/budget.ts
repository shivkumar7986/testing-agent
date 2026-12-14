/**
 * @file Run Budget Tracker (`steps`, `wallMs`, and `tokens`) with Pause/Resume Support
 *
 * **Purpose:**
 * Enforces step, active wall-clock duration, and optional token limits during an autonomous test run,
 * while pausing wall-clock accounting during interactive human-in-the-loop prompts (approvals, credentials, OTP).
 *
 * **Key Contents:**
 * - `BudgetSnapshot`: Serializable snapshot of remaining/consumed steps, elapsed ms, and token totals.
 * - `Budget`: Stateful tracker exposing `pause`, `resume`, `addStep`, `addTokens`, `snapshot`, `stepsLeft`, `msLeft`, and `exhausted`.
 *
 * **How It Works:**
 * `runAutonomous` instantiates `Budget(config.budget)`, calls `pause()`/`resume()` around user-facing modals,
 * increments step and token counters on each LLM decision, and checks `exhausted()` at the top of every loop iteration.
 */
import type { AutonomousBudget, TerminationReason } from '@testing-agent/shared'

/** Point-in-time snapshot of run resource consumption emitted to `onBudget` and returned in `AutonomousRunResult`. */
export interface BudgetSnapshot {
  stepsUsed: number
  maxSteps: number
  elapsedMs: number
  maxWallMs: number
  tokensUsed: number
  maxTokens?: number
}

/** Tracks and enforces step, active wall-clock time, and token ceilings for an autonomous run. */
export class Budget {
  private stepsUsed = 0
  private tokensUsed = 0
  private readonly startedAt = Date.now()
  private pausedMs = 0
  private pauseStartedAt: number | null = null
  private pauseDepth = 0

  /**
   * Initializes a `Budget` instance from the run's configured limits.
   *
   * @param cfg - `AutonomousBudget` limits (`maxSteps`, `maxWallMs`, optional `maxTokens`).
   */
  constructor(private readonly cfg: AutonomousBudget) {}

  /**
   * Starts or nests a wall-clock pause window (used while awaiting operator approval, credentials, or OTP).
   *
   * **Working:**
   * Records `pauseStartedAt = Date.now()` when transitioning from `pauseDepth === 0`, then increments `pauseDepth`.
   */
  pause(): void {
    if (this.pauseDepth === 0) {
      this.pauseStartedAt = Date.now()
    }
    this.pauseDepth++
  }

  /**
   * Exits a nested wall-clock pause window and accumulates the paused duration once depth returns to zero.
   *
   * **Working:**
   * Decrements `pauseDepth` (ignoring calls when `<= 0`) and adds `Date.now() - pauseStartedAt` to `pausedMs` when `pauseDepth === 0`.
   */
  resume(): void {
    if (this.pauseDepth <= 0) return
    this.pauseDepth--
    if (this.pauseDepth === 0 && this.pauseStartedAt !== null) {
      this.pausedMs += Math.max(0, Date.now() - this.pauseStartedAt)
      this.pauseStartedAt = null
    }
  }

  /**
   * Computes active elapsed wall-clock milliseconds excluding completed and in-progress pause windows.
   *
   * **Working:**
   * Subtracts `pausedMs` and any active `Date.now() - pauseStartedAt` from `Date.now() - startedAt`, clamped at `0`.
   *
   * @returns Non-negative active elapsed milliseconds.
   */
  private elapsedMs(): number {
    const activePause =
      this.pauseStartedAt !== null ? Math.max(0, Date.now() - this.pauseStartedAt) : 0
    return Math.max(0, Date.now() - this.startedAt - this.pausedMs - activePause)
  }

  /**
   * Increments the consumed step counter by one.
   */
  addStep() {
    this.stepsUsed++
  }

  /**
   * Accumulates prompt input and completion output token counts into `tokensUsed`.
   *
   * @param input - Prompt input tokens consumed.
   * @param output - Completion output tokens consumed.
   */
  addTokens(input: number, output: number) {
    this.tokensUsed += input + output
  }

  /**
   * Produces a serializable `BudgetSnapshot` reflecting current usage and configured limits.
   *
   * @returns Current `BudgetSnapshot`.
   */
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

  /**
   * Returns the remaining step allowance (`>= 0`).
   *
   * @returns Remaining steps before `budget_steps`.
   */
  stepsLeft(): number {
    return Math.max(0, this.cfg.maxSteps - this.stepsUsed)
  }

  /**
   * Returns the remaining active wall-clock milliseconds (`>= 0`).
   *
   * @returns Remaining milliseconds before `budget_time`.
   */
  msLeft(): number {
    return Math.max(0, this.cfg.maxWallMs - this.elapsedMs())
  }

  /**
   * Checks whether any configured ceiling (`maxSteps`, `maxWallMs`, or `maxTokens`) has been reached or exceeded.
   *
   * **Working:**
   * Evaluates steps, active elapsed time, and optional token limit in order, returning the matching `TerminationReason` or `null`.
   *
   * @returns `'budget_steps'`, `'budget_time'`, `'budget_tokens'`, or `null` if budget remains.
   */
  exhausted(): TerminationReason | null {
    if (this.stepsUsed >= this.cfg.maxSteps) return 'budget_steps'
    if (this.elapsedMs() >= this.cfg.maxWallMs) return 'budget_time'
    if (this.cfg.maxTokens && this.tokensUsed >= this.cfg.maxTokens) return 'budget_tokens'
    return null
  }
}

