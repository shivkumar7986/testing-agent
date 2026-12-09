import type { AutonomousBudget, TerminationReason } from '@testing-agent/shared'

export interface BudgetSnapshot {
  stepsUsed: number
  maxSteps: number
  elapsedMs: number
  maxWallMs: number
  tokensUsed: number
  maxTokens?: number
}

export class Budget {
  private stepsUsed = 0
  private tokensUsed = 0
  private readonly startedAt = Date.now()
  private pausedMs = 0
  private pauseStartedAt: number | null = null
  private pauseDepth = 0

  constructor(private readonly cfg: AutonomousBudget) {}

  pause(): void {
    if (this.pauseDepth === 0) {
      this.pauseStartedAt = Date.now()
    }
    this.pauseDepth++
  }

  resume(): void {
    if (this.pauseDepth <= 0) return
    this.pauseDepth--
    if (this.pauseDepth === 0 && this.pauseStartedAt !== null) {
      this.pausedMs += Math.max(0, Date.now() - this.pauseStartedAt)
      this.pauseStartedAt = null
    }
  }

  private elapsedMs(): number {
    const activePause =
      this.pauseStartedAt !== null ? Math.max(0, Date.now() - this.pauseStartedAt) : 0
    return Math.max(0, Date.now() - this.startedAt - this.pausedMs - activePause)
  }

  addStep() {
    this.stepsUsed++
  }

  addTokens(input: number, output: number) {
    this.tokensUsed += input + output
  }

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

  stepsLeft(): number {
    return Math.max(0, this.cfg.maxSteps - this.stepsUsed)
  }

  msLeft(): number {
    return Math.max(0, this.cfg.maxWallMs - this.elapsedMs())
  }

  exhausted(): TerminationReason | null {
    if (this.stepsUsed >= this.cfg.maxSteps) return 'budget_steps'
    if (this.elapsedMs() >= this.cfg.maxWallMs) return 'budget_time'
    if (this.cfg.maxTokens && this.tokensUsed >= this.cfg.maxTokens) return 'budget_tokens'
    return null
  }
}

