# codex-runner

Runner alternativo do agente: mesmo protocolo do `agent-runner/dist/index.js`
(stdin = ContainerInput JSON, saída entre `---NANOCLAW_OUTPUT_START/END---`,
follow-ups por IPC em `/workspace/ipc/input`, sentinela `_close`), mas cada turno
roda `codex exec` (OpenAI Codex CLI, login ChatGPT) em vez do Claude Agent SDK.

Em produção desde 11/12/2026 no `agent-claudiao` (pod, não na imagem).

## Ativar
1. Codex CLI no PVC: `/data/codex/node_modules/.bin/codex`; login exclusivo em
   `CODEX_HOME=/data/codex/codex-home` (`codex login --device-auth`). Nunca copiar
   `auth.json` para outro agente (refresh token de uso único).
2. Copiar este arquivo para `/data/codex/codex-runner.mjs` no PVC.
3. `kubectl -n agents set env deploy/agent-<slug> -c nanoclaw AGENT_RUNNER_ENTRY=/data/codex/codex-runner.mjs`

O painel não tem campo de env livre: "Salvar"/`update_agent` recria o deployment
e remove a env (volta ao Claude). Reaplicar depois de qualquer update.

## Como funciona
- Persona: gera `AGENTS.md` no workspace a cada turno (CLAUDE.md global se não-main,
  persona `NANOCLAW_PERSONA_FILE`, `MEMORY.md`, Qdrant, caveman, `/workspace/extra/*`).
- MCPs: reescreve `CODEX_HOME/config.toml` a cada turno (nanoclaw + `MCPS_ENABLED`
  + qdrant). Supõe `MAX_CONCURRENT_CONTAINERS=1` (config global por CODEX_HOME).
- Sessão: `sessionId` do nanoclaw = thread id do Codex (`codex exec resume`).
  `resume` não aceita `-C`/`--add-dir`. Id inválido (ex.: sessão Claude antiga)
  sai com rc=1 → 1 retry em thread nova; erro de argumento (rc=2) não é mascarado.
- Env: `CODEX_MODEL` (padrão `gpt-6.3-astra`), `CODEX_EFFORT` (`high`),
  `CODEX_HOME`, `CODEX_BIN`; `CODEX_RUNNER_{WORKSPACE,IPC,GLOBAL}_DIR` só para teste.

## Limitações
- Mensagem que chega no meio de um turno só entra no turno seguinte.
- Sem arquivamento de transcript no PreCompact (Codex guarda em `CODEX_HOME/sessions`).
- `config.toml` guarda env dos MCPs (inclui `QDRANT_API_KEY`) em texto no PVC.

## Rollback
Remover a env (`kubectl set env ... AGENT_RUNNER_ENTRY-`) **e** apagar a row de
`sessions` do grupo (o id virou thread Codex; o SDK Claude daria
"No conversation found").
