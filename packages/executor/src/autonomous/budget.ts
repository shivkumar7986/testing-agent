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

  constructor(private readonly cfg: AutonomousBudget) {}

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
      elapsedMs: Date.now() - this.startedAt,
      maxWallMs: this.cfg.maxWallMs,
      tokensUsed: this.tokensUsed,
      ...(this.cfg.maxTokens ? { maxTokens: this.cfg.maxTokens } : {}),
    }
  }

  stepsLeft(): number {
    return Math.max(0, this.cfg.maxSteps - this.stepsUsed)
  }

  msLeft(): number {
    return Math.max(0, this.cfg.maxWallMs - (Date.now() - this.startedAt))
  }

  exhausted(): TerminationReason | null {
    if (this.stepsUsed >= this.cfg.maxSteps) return 'budget_steps'
    if (Date.now() - this.startedAt >= this.cfg.maxWallMs) return 'budget_time'
    if (this.cfg.maxTokens && this.tokensUsed >= this.cfg.maxTokens) return 'budget_tokens'
    return null
  }
}

