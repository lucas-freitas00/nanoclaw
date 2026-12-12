/**
 * NanoClaw Agent Runner — Codex CLI variant.
 * Drop-in replacement for agent-runner/dist/index.js: same stdin/stdout/IPC
 * protocol, but each turn runs `codex exec` (OpenAI Codex CLI, ChatGPT
 * subscription auth) instead of the Claude Agent SDK.
 *
 * Input protocol (identical to upstream):
 *   Stdin: Full ContainerInput JSON.
 *   IPC:   Follow-up messages as JSON files in /workspace/ipc/input/
 *          ({type:"message", text:"..."}.json), sentinel _close ends session.
 *
 * Stdout protocol (identical to upstream):
 *   Each result wrapped in OUTPUT_START_MARKER / OUTPUT_END_MARKER with
 *   {status, result, newSessionId, usage?, error?} JSON.
 *
 * Known gap vs. the Claude SDK runner: mid-turn IPC messages can't be piped
 * into an in-flight `codex exec` call (no streaming stdin protocol for that
 * like the SDK's AsyncIterable). Follow-ups are only picked up between turns.
 * PreCompact transcript archiving (conversations/*.md) is also not ported —
 * Codex keeps its own thread history under CODEX_HOME/sessions.
 */
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';

const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';
const IPC_POLL_MS = 500;

// Paths overridable for manual/offline testing so test runs never touch the
// pod-global /workspace/* symlinks (which the real container-runner also
// manages live). In production (spawned by container-runner.js) none of
// these env vars are set, so behavior matches the upstream hardcoded paths.
const WORKSPACE_DIR = process.env.CODEX_RUNNER_WORKSPACE_DIR || '/workspace/group';
const IPC_DIR = process.env.CODEX_RUNNER_IPC_DIR || '/workspace/ipc';
const GLOBAL_DIR = process.env.CODEX_RUNNER_GLOBAL_DIR || '/workspace/global';
const IPC_INPUT_DIR = path.join(IPC_DIR, 'input');
const IPC_INPUT_CLOSE_SENTINEL = path.join(IPC_INPUT_DIR, '_close');
const GLOBAL_CLAUDE_MD = path.join(GLOBAL_DIR, 'CLAUDE.md');

const CODEX_HOME = process.env.CODEX_HOME || '/data/codex/codex-home';
const CODEX_PROCESS_HOME = process.env.CODEX_RUNNER_PROCESS_HOME || '/data/codex/home';
const CODEX_BIN = process.env.CODEX_BIN || '/data/codex/node_modules/.bin/codex';
const CODEX_MODEL = process.env.CODEX_MODEL || 'gpt-6.3-astra';
const CODEX_EFFORT = process.env.CODEX_EFFORT || 'high';
// Reuse the real nanoclaw MCP binary shipped in the image — unmodified.
const NANOCLAW_MCP_PATH = process.env.CODEX_NANOCLAW_MCP_PATH || '/app/agent-runner/dist/ipc-mcp-stdio.js';

function log(message) {
    console.error(`[codex-runner] ${message}`);
}

function writeOutput(output) {
    console.log(OUTPUT_START_MARKER);
    console.log(JSON.stringify(output));
    console.log(OUTPUT_END_MARKER);
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function readStdin() {
    return new Promise((resolve, reject) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => { data += chunk; });
        process.stdin.on('end', () => resolve(data));
        process.stdin.on('error', reject);
    });
}

/**
 * Errors worth one automatic fallback: transient failures (network blips,
 * stale/foreign session id after the Claude->Codex cutover, etc). We don't
 * try to classify precisely — on any turn failure we retry once, and if the
 * failed attempt was a `resume`, the retry drops the session id and starts a
 * fresh thread (covers old Claude session ids that aren't valid Codex thread
 * ids). Never silently retries more than once — a second failure propagates.
 */
function shouldClose() {
    if (fs.existsSync(IPC_INPUT_CLOSE_SENTINEL)) {
        try {
            fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL);
        }
        catch { /* ignore */ }
        return true;
    }
    return false;
}

function drainIpcInput() {
    try {
        fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });
        const files = fs.readdirSync(IPC_INPUT_DIR)
            .filter((f) => f.endsWith('.json'))
            .sort();
        const messages = [];
        for (const file of files) {
            const filePath = path.join(IPC_INPUT_DIR, file);
            try {
                const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                fs.unlinkSync(filePath);
                if (data.type === 'message' && data.text) {
                    messages.push(data.text);
                }
            }
            catch (err) {
                log(`Failed to process input file ${file}: ${err instanceof Error ? err.message : String(err)}`);
                try {
                    fs.unlinkSync(filePath);
                }
                catch { /* ignore */ }
            }
        }
        return messages;
    }
    catch (err) {
        log(`IPC drain error: ${err instanceof Error ? err.message : String(err)}`);
        return [];
    }
}

function waitForIpcMessage() {
    return new Promise((resolve) => {
        const poll = () => {
            if (shouldClose()) {
                resolve(null);
                return;
            }
            const messages = drainIpcInput();
            if (messages.length > 0) {
                resolve(messages.join('\n'));
                return;
            }
            setTimeout(poll, IPC_POLL_MS);
        };
        poll();
    });
}

// ---------------------------------------------------------------------------
// Persona / memory / caveman / qdrant context -> AGENTS.md (Codex reads
// AGENTS.md, not CLAUDE.md). Regenerated fresh every turn: we confirmed Codex
// re-reads AGENTS.md on `codex exec resume` too, so this is resume-safe the
// same way the SDK's per-prompt hook + systemPrompt combo was.
// ---------------------------------------------------------------------------

function personaFilename() {
    return (process.env.NANOCLAW_PERSONA_FILE || '').trim() || 'CLAUDE.md';
}

function readWorkspaceFile(name) {
    try {
        const body = fs.readFileSync(path.join(WORKSPACE_DIR, name), 'utf-8').trim();
        return body || null;
    }
    catch {
        return null;
    }
}

const CAVEMAN_VALID = new Set([
    'lite', 'full', 'ultra',
    'wenyan-lite', 'wenyan', 'wenyan-full', 'wenyan-ultra',
]);
const CAVEMAN_SKILL_PATHS = [
    '/opt/caveman/skills/caveman/SKILL.md',
    '/opt/caveman/plugins/caveman/skills/caveman/SKILL.md',
];
function cavemanFallback(modeLabel) {
    return `Respond terse like smart caveman. All technical substance stay. Only fluff die.\n\n` +
        `## Persistence\n\nACTIVE EVERY RESPONSE. No revert after many turns. No filler drift. Still active if unsure. Off only: "stop caveman" / "normal mode".\n\n` +
        `Current level: **${modeLabel}**.\n\n` +
        `## Rules\n\nDrop: articles (a/an/the), filler (just/really/basically/actually/simply), pleasantries (sure/certainly/of course/happy to), hedging. ` +
        `Fragments OK. Short synonyms (big not extensive, fix not "implement a solution for"). Technical terms exact. Code blocks unchanged. Errors quoted exact.\n\n` +
        `Pattern: \`[thing] [action] [reason]. [next step].\`\n\n` +
        `Not: "Sure! I'd be happy to help you with that..."\nYes: "Bug in auth middleware. Token expiry check use \`<\` not \`<=\`. Fix:"\n\n` +
        `## Auto-Clarity\n\nDrop caveman for: security warnings, irreversible action confirmations, multi-step sequences where order risks misread, user asks to clarify. Resume after.\n\n` +
        `## Boundaries\n\nCode/commits/PRs: write normal. "stop caveman"/"normal mode": revert.`;
}
function filterCavemanSkill(body, modeLabel) {
    const stripped = body.replace(/^---[\s\S]*?---\s*/, '');
    const lines = stripped.split('\n').reduce((acc, line) => {
        const tableRow = line.match(/^\|\s*\*\*(\S+?)\*\*\s*\|/);
        if (tableRow) {
            if (tableRow[1] === modeLabel)
                acc.push(line);
            return acc;
        }
        const example = line.match(/^- (\S+?):\s/);
        if (example) {
            if (example[1] === modeLabel)
                acc.push(line);
            return acc;
        }
        acc.push(line);
        return acc;
    }, []);
    return lines.join('\n');
}
function buildCavemanContext(level = process.env.CAVEMAN_LEVEL) {
    const mode = (level || '').trim().toLowerCase();
    if (!mode || mode === 'off' || !CAVEMAN_VALID.has(mode))
        return null;
    const modeLabel = mode === 'wenyan' ? 'wenyan-full' : mode;
    let body = '';
    for (const p of CAVEMAN_SKILL_PATHS) {
        try {
            body = fs.readFileSync(p, 'utf8');
            if (body)
                break;
        }
        catch { /* try next */ }
    }
    const ruleset = body ? filterCavemanSkill(body, modeLabel) : cavemanFallback(modeLabel);
    return `CAVEMAN MODE ACTIVE — level: ${modeLabel}\n\n${ruleset}`;
}

function buildQdrantContext() {
    if ((process.env.QDRANT_ENABLED ?? '0') !== '1')
        return null;
    const url = (process.env.QDRANT_URL || '').trim();
    const collections = (process.env.QDRANT_COLLECTIONS || '')
        .split(',').map((s) => s.trim()).filter(Boolean);
    if (!url || collections.length === 0)
        return null;
    let meta = [];
    try {
        meta = JSON.parse(process.env.QDRANT_COLLECTIONS_META || '[]');
    }
    catch {
        meta = collections.map((name) => ({ name, read: true, write: false }));
    }
    const lines = meta
        .map((c) => `- ${c.name}: ${c.read !== false ? 'leitura' : ''}${c.write ? '+escrita' : ' (somente leitura)'}`)
        .join('\n');
    return `QDRANT (banco vetorial) — coleções disponíveis pra você (use só estas):\n${lines}\n` +
        `Use mcp__qdrant__qdrant-find pra buscar e qdrant-store pra gravar. Respeite read/write por coleção.`;
}

/** Subdirectories mounted at /workspace/extra/* (if any). */
function listExtraDirs() {
    const extraBase = path.join(WORKSPACE_DIR, '..', 'extra');
    const resolved = process.env.CODEX_RUNNER_EXTRA_DIR || '/workspace/extra';
    const base = fs.existsSync(resolved) ? resolved : extraBase;
    if (!fs.existsSync(base))
        return [];
    const dirs = [];
    for (const entry of fs.readdirSync(base)) {
        const full = path.join(base, entry);
        if (fs.statSync(full).isDirectory())
            dirs.push(full);
    }
    return dirs;
}

function buildAgentsMd(containerInput, extraDirs) {
    const parts = [];
    if (!containerInput.isMain && fs.existsSync(GLOBAL_CLAUDE_MD)) {
        parts.push(fs.readFileSync(GLOBAL_CLAUDE_MD, 'utf-8').trim());
    }
    const persona = readWorkspaceFile(personaFilename());
    if (persona)
        parts.push(`PERSONA (instruções do agente):\n\n${persona}`);
    const memory = readWorkspaceFile('MEMORY.md');
    if (memory)
        parts.push(`MEMÓRIA APRENDIDA (identidade evolutiva — não sobrepõe o núcleo):\n\n${memory}`);
    const qdrant = buildQdrantContext();
    if (qdrant)
        parts.push(qdrant);
    const caveman = buildCavemanContext();
    if (caveman)
        parts.push(caveman);
    for (const dir of extraDirs) {
        for (const fname of ['AGENTS.md', 'CLAUDE.md']) {
            const p = path.join(dir, fname);
            if (fs.existsSync(p)) {
                parts.push(`CONTEXTO ADICIONAL (${path.basename(dir)}/${fname}):\n\n${fs.readFileSync(p, 'utf-8').trim()}`);
                break;
            }
        }
    }
    fs.writeFileSync(path.join(WORKSPACE_DIR, 'AGENTS.md'), parts.join('\n\n---\n\n') + '\n');
}

// ---------------------------------------------------------------------------
// MCP wiring — written to CODEX_HOME/config.toml before every turn. The
// nanoclaw server's env is per-group/per-turn (chatJid/groupFolder/isMain),
// so we own and fully regenerate config.toml each turn (MAX_CONCURRENT_CONTAINERS=1,
// so no concurrent writers).
// ---------------------------------------------------------------------------

const EXTERNAL_MCP_REGISTRY = {
    markitdown: { command: 'markitdown-mcp', args: [] },
    excel: { command: 'excel-mcp-server', args: ['stdio'], env: { EXCEL_FILES_PATH: WORKSPACE_DIR } },
    word: { command: 'word_mcp_server', args: [] },
    pdf: { command: 'mcp-pandoc', args: [] },
    playwright: {
        command: 'playwright-mcp',
        args: ['--config', '/opt/playwright-stealth/config.json', '--init-script', '/opt/playwright-stealth/stealth.js'],
    },
    brasil: {
        command: '/opt/legalmcp/bin/python',
        args: ['-m', 'mcp_brasil.server'],
        ...(process.env.DATAJUD_API_KEY ? { env: { DATAJUD_API_KEY: process.env.DATAJUD_API_KEY } } : {}),
    },
    google: {
        command: 'node',
        args: ['/app/agent-runner/dist/google-mcp.js'],
        env: {
            ...(process.env.GOOGLE_CLIENT_ID ? { GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID } : {}),
            ...(process.env.GOOGLE_CLIENT_SECRET ? { GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET } : {}),
            ...(process.env.GOOGLE_TOKEN_FILE ? { GOOGLE_TOKEN_FILE: process.env.GOOGLE_TOKEN_FILE } : {}),
            ...(process.env.GOOGLE_CALENDAR_TZ ? { GOOGLE_CALENDAR_TZ: process.env.GOOGLE_CALENDAR_TZ } : {}),
        },
    },
};

function buildQdrantServerDef() {
    if ((process.env.QDRANT_ENABLED ?? '0') !== '1')
        return null;
    const url = (process.env.QDRANT_URL || '').trim();
    const collections = (process.env.QDRANT_COLLECTIONS || '')
        .split(',').map((s) => s.trim()).filter(Boolean);
    if (!url || collections.length === 0)
        return null;
    const env = {
        QDRANT_URL: url,
        EMBEDDING_MODEL: process.env.QDRANT_EMBEDDING_MODEL || 'sentence-transformers/all-MiniLM-L6-v2',
    };
    if (process.env.QDRANT_API_KEY)
        env.QDRANT_API_KEY = process.env.QDRANT_API_KEY;
    if (collections.length === 1)
        env.COLLECTION_NAME = collections[0];
    return { command: 'mcp-server-qdrant', args: [], env };
}

function tomlString(s) {
    return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}
function tomlServerBlock(name, def) {
    const lines = [
        `[mcp_servers.${name}]`,
        `command = ${tomlString(def.command)}`,
        `args = [${(def.args || []).map(tomlString).join(', ')}]`,
    ];
    if (def.env && Object.keys(def.env).length > 0) {
        lines.push('', `[mcp_servers.${name}.env]`);
        for (const [k, v] of Object.entries(def.env))
            lines.push(`${k} = ${tomlString(v)}`);
    }
    return lines.join('\n');
}

/** Returns the list of MCPS_ENABLED names that have no known Codex-side mapping. */
function writeConfigToml(containerInput) {
    const blocks = [];
    blocks.push(tomlServerBlock('nanoclaw', {
        command: 'node',
        args: [NANOCLAW_MCP_PATH],
        env: {
            NANOCLAW_CHAT_JID: containerInput.chatJid || '',
            NANOCLAW_GROUP_FOLDER: containerInput.groupFolder || '',
            NANOCLAW_IS_MAIN: containerInput.isMain ? '1' : '0',
        },
    }));
    const enabledNames = (process.env.MCPS_ENABLED || '')
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const unsupported = [];
    for (const name of enabledNames) {
        const def = EXTERNAL_MCP_REGISTRY[name];
        if (!def) {
            unsupported.push(name);
            continue;
        }
        blocks.push(tomlServerBlock(name, def));
    }
    const qdrantDef = buildQdrantServerDef();
    if (qdrantDef)
        blocks.push(tomlServerBlock('qdrant', qdrantDef));
    fs.mkdirSync(CODEX_HOME, { recursive: true });
    fs.writeFileSync(path.join(CODEX_HOME, 'config.toml'), blocks.join('\n\n') + '\n');
    return unsupported;
}

// ---------------------------------------------------------------------------
// codex exec invocation
// ---------------------------------------------------------------------------

function codexExecArgs({ resumeThreadId, lastMessageFile, addDirs }) {
    const trailing = [
        '--json',
        '--model', CODEX_MODEL,
        '-c', `model_reasoning_effort=${CODEX_EFFORT}`,
        '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check',
        '-o', lastMessageFile,
    ];
    // `codex exec resume` rejects -C/--add-dir (exit 2); cwd comes from spawn()
    // and the sandbox is bypassed anyway, so they only go on fresh threads.
    if (resumeThreadId)
        return ['exec', 'resume', ...trailing, resumeThreadId, '-'];
    trailing.push('-C', WORKSPACE_DIR);
    for (const d of addDirs)
        trailing.push('--add-dir', d);
    trailing.push('-'); // read prompt from stdin
    return ['exec', ...trailing];
}

function runCodexTurn(promptText, resumeThreadId, addDirs) {
    return new Promise((resolve, reject) => {
        const lastFile = path.join('/tmp', `codex-last-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
        const args = codexExecArgs({ resumeThreadId, lastMessageFile: lastFile, addDirs });
        const env = { ...process.env, CODEX_HOME, HOME: CODEX_PROCESS_HOME };
        log(`Spawning: codex ${args.join(' ')}`);
        const child = spawn(CODEX_BIN, args, { cwd: WORKSPACE_DIR, env, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => {
            const chunk = d.toString();
            stderr += chunk;
            for (const line of chunk.trim().split('\n'))
                if (line)
                    log(`codex stderr: ${line}`);
        });
        child.on('error', (err) => reject(err));
        child.on('close', (code) => {
            let threadId = resumeThreadId || null;
            let usage = null;
            for (const line of stdout.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed)
                    continue;
                try {
                    const ev = JSON.parse(trimmed);
                    if (ev.type === 'thread.started' && ev.thread_id)
                        threadId = ev.thread_id;
                    if (ev.type === 'turn.completed' && ev.usage)
                        usage = ev.usage;
                }
                catch { /* non-JSON line, ignore */ }
            }
            let resultText = null;
            try {
                resultText = fs.readFileSync(lastFile, 'utf-8');
            }
            catch { /* no output file (likely a failure) */ }
            try {
                fs.unlinkSync(lastFile);
            }
            catch { /* ignore */ }
            if (code !== 0) {
                reject(new Error(`codex exec exited with code ${code}: ${(stderr || stdout).slice(-800)}`));
                return;
            }
            resolve({ threadId, resultText, usage });
        });
        child.stdin.write(promptText);
        child.stdin.end();
    });
}

/**
 * Runs one turn, with a single automatic fallback: if it fails and we were
 * resuming a thread, retry once as a brand-new thread (covers stale/foreign
 * session ids — e.g. the Claude session id present on the very first turn
 * after switching this agent over from Claude to Codex). Any other failure,
 * or a second failure, propagates to the caller.
 */
async function runTurnWithFallback(promptText, resumeThreadId, addDirs) {
    try {
        return await runCodexTurn(promptText, resumeThreadId, addDirs);
    }
    catch (err) {
        if (!resumeThreadId)
            throw err;
        // Argument errors (exit 2) are bugs, not stale ids — never mask them
        // with a fresh thread (that silently wipes the conversation memory).
        if (/exited with code 2:/.test(err.message))
            throw err;
        log(`Turn failed while resuming thread ${resumeThreadId} ("${err.message}"), retrying as a new thread...`);
        await sleep(1000);
        return await runCodexTurn(promptText, null, addDirs);
    }
}

async function main() {
    let containerInput;
    try {
        const stdinData = await readStdin();
        containerInput = JSON.parse(stdinData);
        log(`Received input for group: ${containerInput.groupFolder}`);
    }
    catch (err) {
        writeOutput({
            status: 'error',
            result: null,
            error: `Failed to parse input: ${err instanceof Error ? err.message : String(err)}`,
        });
        process.exit(1);
    }

    fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });
    try {
        fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL);
    }
    catch { /* ignore */ }

    let prompt = containerInput.prompt;
    if (containerInput.isScheduledTask) {
        prompt = `[SCHEDULED TASK - The following message was sent automatically and is not coming directly from the user or group.]\n\n${prompt}`;
    }
    const pending = drainIpcInput();
    if (pending.length > 0) {
        log(`Draining ${pending.length} pending IPC messages into initial prompt`);
        prompt += '\n' + pending.join('\n');
    }

    let sessionId = containerInput.sessionId; // Codex thread id (or a stale Claude session id on cutover)

    try {
        while (true) {
            log(`Starting codex turn (thread: ${sessionId || 'new'})...`);
            const extraDirs = listExtraDirs();
            buildAgentsMd(containerInput, extraDirs);
            const unsupportedMcps = writeConfigToml(containerInput);
            if (unsupportedMcps.length > 0)
                log(`MCPs do MCPS_ENABLED sem mapeamento Codex (ignorados): ${unsupportedMcps.join(', ')}`);

            const turnResult = await runTurnWithFallback(prompt, sessionId, extraDirs);

            if (turnResult.threadId)
                sessionId = turnResult.threadId;

            const usage = turnResult.usage
                ? {
                    input: turnResult.usage.input_tokens ?? 0,
                    output: turnResult.usage.output_tokens ?? 0,
                    cache_write: turnResult.usage.cache_write_input_tokens ?? 0,
                    cache_read: turnResult.usage.cached_input_tokens ?? 0,
                    model: CODEX_MODEL,
                    auth_mode: 'codex-chatgpt-subscription',
                }
                : undefined;

            writeOutput({
                status: 'success',
                result: turnResult.resultText && turnResult.resultText.length > 0 ? turnResult.resultText : null,
                newSessionId: sessionId,
                ...(usage ? { usage } : {}),
            });

            log('Turn ended, waiting for next IPC message...');
            const nextMessage = await waitForIpcMessage();
            if (nextMessage === null) {
                log('Close sentinel received, exiting');
                break;
            }
            log(`Got new message (${nextMessage.length} chars), starting new turn`);
            prompt = nextMessage;
        }
    }
    catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        log(`Agent error: ${errorMessage}`);
        writeOutput({
            status: 'error',
            result: null,
            newSessionId: sessionId,
            error: errorMessage,
        });
        process.exit(1);
    }
}

main();
