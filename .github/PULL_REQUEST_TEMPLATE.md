## Summary

<!-- Briefly describe what this pull request changes and why. -->

## Affected Workspaces

- [ ] `packages/core` (`@open-wayline/core`)
- [ ] `packages/worker` (`@open-wayline/worker`)
- [ ] `packages/sdk` (`@open-wayline/sdk`)
- [ ] `apps/web` (`@open-wayline/web`)
- [ ] `apps/server` (`@open-wayline/server`)
- [ ] `docs/` / `examples/` / CI

## Verification

- [ ] `npm run typecheck` passes
- [ ] `npm run build` passes
- [ ] `npm test` passes (new unit/integration tests added where applicable)
- [ ] If UI changed: verified Dark & Light themes, EN & 中文 labels, and Desktop (`1440x900`) + Mobile (`390x844`) layouts
- [ ] If API or protocol changed: updated `apps/server/openapi.yaml` and/or `docs/`

## Clean-Room & Open-Source Compliance Checklist

- [ ] All submitted code and assets are 100% original clean-room work based solely on public open specifications (`CLEAN_ROOM_STATEMENT.md`).
- [ ] No opaque binary assets (`.wasm`, `.so`, `.dll`, `.glb`, etc.), proprietary identifiers, hardcoded tokens, or private IPs were introduced.
- [ ] Any new npm dependencies use permissive MIT-compatible licenses and `THIRD_PARTY_NOTICES.md` has been updated if `package-lock.json` changed.
