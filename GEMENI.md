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
