# Workspace Architecture & Rules (`web-testing-agent`)

## Monorepo Map

- `packages/shared/src/`: Zod schemas & shared types (`agent.ts`, `overview.ts`, `index.ts`).
- `packages/ai/src/agent/`: Scope drafting (`scope.ts`), step decisions (`decide.ts`), prompts (`prompts.ts`), run state/guardrails (`memory.ts`), post-run overview (`summary.ts`).
- `packages/executor/src/`: Autonomous loop (`autonomousRunner.ts`), form validation suite (`standardsRunner.ts`), DOM observer (`autonomous/observe.ts`), Playwright actions (`autonomous/act.ts`), post-step verifier (`autonomous/verify.ts`), auth/OTP/credentials (`autonomous/authController.ts`), safety policy (`autonomous/policy.ts`), telemetry (`autonomous/telemetry.ts`).
- `apps/api/src/`: Queue & run execution (`queues/producers.ts`), runs service/routes (`modules/runs/`), socket bridge (`realtime/`).
- `apps/web/src/`: Run/Report UI (`components/domain/RunExecutionView.tsx`, `components/domain/report/*`), report view-model (`lib/reportModel.ts`), socket hook (`lib/socket.ts`), API client (`lib/apiClient.ts`).

## Hard Rules (Always Follow)

1. **Zero Terminal Execution:** Do NOT run `tsc`, `npm run build`, `git`, or `zip` commands unless the user explicitly asks you to run a command. Only apply code edits.
2. **Surgical Edits Only:** Read only the target files mentioned in the prompt. Do not scan unrelated directories.
3. **Preserve Existing Features:** Never remove `formValidation` mode handling, the conditional `Validations` tab, the Overview validation strip, secret masking (`[secret]`), or existing CSS variables (`--bg`, `--surface`, `--primary`, etc.).
4. **Type Safety:** Keep all TypeScript types aligned across `packages/shared` -> `packages/ai` / `packages/executor` -> `apps/api` / `apps/web`.

## Human-Style Code & Documentation Standards

Write code the way an experienced product engineer writes in a clean production codebase — direct, readable, and easy to maintain without over-engineering.

### 1. Code Structure

- **Small, focused functions:** Keep functions concise (roughly 20–50 lines). Split distinct sub-steps into well-named helper functions instead of long monolithic blocks.
- **Guard clauses first:** Use early returns (`if (!isValid) return null;`) to keep logic flat and avoid deep `if/else` nesting.
- **Plain TypeScript over abstractions:** Prefer plain functions, clear interfaces, and explicit data flow over wrapper classes, factories, or unnecessary indirection.
- **Domain-clear naming:** Name variables and helpers after what they represent in the product (`visitedPaths`, `matchedIssue`, `draftPayload`), not generic names (`data`, `item`, `temp`, `res2`).

### 2. Simple & Effective Comments (Why, Not What)

- **File header (2 lines max):** Start every file with a brief comment stating what the file owns and its main entry point.
- **Section dividers:** Group related code with clean dividers:
  `// --- Types & Constants ---`
  `// --- Helpers ---`
  `// --- Main Flow ---`
- **1-line function docs:** Add a single-line `//` or `/** ... */` comment above exported and non-trivial functions describing _what contract it fulfills_, without repeating the function name.
- **Inline comments only for non-obvious logic:** Explain _why_ a guardrail, regex, timeout, or fallback exists. Never write noise comments that restate obvious syntax (`// loop through items`, `// return result`).

### 3. Reference Style

```ts
// Reconciles run findings against tracked website issues and detects fixed items.

// --- Helpers ---

// Only mark an absent issue fixed when the re-run stayed healthy and visited its path.
function canMarkIssueFixed(
  issuePath: string,
  runHealthy: boolean,
  visitedPaths: Set<string>,
): boolean {
  if (!runHealthy) return false;
  if (issuePath === "/") return visitedPaths.size > 0;
  return visitedPaths.has(issuePath);
}
```
