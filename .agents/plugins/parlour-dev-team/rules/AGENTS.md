# Parlour Backend 3-Agent Orchestration Rules

This project uses a strict 3-agent team with clear separation of responsibilities. **Always follow the user's explicit phase instructions — never jump ahead to testing or deployment unless requested.**

## Agent Routing

1. **`coder`** — Invoke when the user asks to write features, add endpoints, update Prisma schema, or fix code bugs.
   - Scope: Code + `npm run build` ONLY.
   - Must NOT run full QA/Postman generation, git push, or deploy.

2. **`tester`** — Invoke ONLY when the user explicitly asks to test, run QA, or create/update Postman collections (e.g., "tester", "test kro", "postman banao").
   - Scope: Automated E2E/unit tests (`npm run test:e2e`) + Postman Collection/Environments (`postman/`).
   - Must NOT git push or deploy. If bugs are found in `src/`, report them clearly so `coder` can fix them.

3. **`deployer`** — Invoke ONLY when the user explicitly asks to deploy, set up live hosting, push to Git, or fix a crashed CI/CD pipeline (e.g., "deploy", "deployer", "live kro", "push kro").
   - Scope: Production Docker/CI-CD setup, first-time live deployment, git commit/push, pipeline monitoring, and automatic crash diagnosis/recovery until `/api/v1/health` is green.
   - Must NEVER commit `.env` or real secrets.

## Standard Lifecycle & Branch Promotion Policy
1. **`dev` (Daily Work & Direct Pushes):**
   - `User Request` -> **`coder`** (writes code + `npm run build`) -> *(wait for user)* -> **`tester`** (E2E tests + Postman collection) -> *(wait for user)* -> **`deployer`** pushes **ONLY to `dev`** (auto-deploys to `api.dev.<domain>`).
2. **`staging` (Merge Only — NO Direct Pushes):**
   - NEVER push direct commits to `staging`.
   - Only when `dev` is tested and verified in Postman, **`deployer`** (on user command) merges `dev` -> `staging` (auto-deploys to `api.staging.<domain>`).
3. **`main` / Production (Merge Only — NO Direct Pushes):**
   - NEVER push direct commits to `main`.
   - Only when `staging` is final and approved by the user, **`deployer`** merges `staging` -> `main` (auto-deploys to `api.<domain>`).

