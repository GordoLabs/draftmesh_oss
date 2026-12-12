@AGENTS.md

- Read AGENTS.md first: commands, module conventions, architecture and known gotchas.
- Scope test runs to the files you touched: `npx vitest run <files>` from the repository root.
- The default suite (`pnpm test`) is Docker-free; container tests are `*.docker.test.ts` and skip without Docker.
- Never publish: no `npm publish`, `docker push` or release dispatch.
- Use only the support address published in SECURITY.md, and only on human-contact surfaces; examples use `docs.example.com`.
