# comm — AI 회의실

- 스펙: `docs/superpowers/specs/2026-12-17-ai-roundtable-design.md`, 계획: `docs/superpowers/plans/2026-12-17-ai-roundtable.md`
- 검증: `npm run typecheck && npm test` (실제 CLI 호출 없음). 실제 CLI 확인은 `npx tsx scripts/smoke.ts`.
- CHANGELOG: 루트 `CHANGELOG.md`

## Gotchas (실측)

- Claude `--allowedTools`에 `Read`를 넣으면 cwd 밖도 읽힌다. 빼야 cwd 밖 읽기가 거부된다.
- Claude headless는 `--setting-sources project --strict-mcp-config` 없으면 사용자 훅/플러그인이 매 턴 돌고 비용 4배. `--bare`는 OAuth 미지원이라 못 씀.
- `codex exec resume`은 `-s`/`-C`를 받지 않는다 → `-c sandbox_mode=...` + 프로세스 cwd로 통일.
- Codex는 텍스트 델타가 없고, 한 턴에 agent_message가 여러 개 올 수 있다 → final = 마지막 agent_message.
- Codex `read-only` 샌드박스는 읽기를 막지 않는다.
- 재접속 합성 델타는 `seq = lastSeq + 0.5`(소수). 클라이언트가 seq를 정수로 가정하면 안 된다.
