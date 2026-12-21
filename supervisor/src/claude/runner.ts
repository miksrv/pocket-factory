import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import readline from 'node:readline'

import { createLogger } from '../logger.js'
import { type Executor, type Launched, LocalExecutor } from '../sandbox/executor.js'

const log = createLogger('claude')

/**
 * Who produced an event: `agent` is the sub-agent type (`Explore`,
 * `developer`, …) or null for the orchestrator itself; `parentToolUseId` is
 * the Agent tool call that spawned the sub-agent.
 */
export interface EventOrigin {
    agent: string | null
    parentToolUseId: string | null
}

/** Events surfaced from the stream while a task runs. */
export type RunnerEvent = EventOrigin &
    (
        | { type: 'text'; text: string }
        | { type: 'tool_use'; name: string; input: unknown; id: string }
        | { type: 'tool_result'; toolUseId: string; text: string; isError: boolean }
        /** One model call (one assistant message), with its token usage. */
        | {
              type: 'llm'
              model: string
              messageId: string
              tokens: number
              inputTokens: number
              outputTokens: number
              cacheReadTokens: number
              cacheCreationTokens: number
          }
        /** A sub-agent started or finished. `agent` is the sub-agent itself. */
        | {
              type: 'agent'
              phase: 'started' | 'completed' | 'failed'
              toolUseId: string
              description: string
              tokens?: number
              toolUses?: number
              durationMs?: number
          }
        | { type: 'rate_limit'; limits: RateLimits }
        /** The CLI's session setup: which tools and sub-agent types this run has and which MCP servers it connected. */
        | {
              type: 'init'
              tools: string[]
              agents: string[]
              model: string
              mcpServers: McpServerStatus[]
              /** The CLI's own version (`claude_code_version`): the one inside the sandbox that ran it. */
              version: string | null
          }
        /**
         * The CLI paused a tool call and asks the supervisor (`can_use_tool`): the agent's
         * `AskUserQuestion`, or a permission request for another tool. The run waits until
         * `RunHandle.answer` is called with this `requestId`.
         */
        | {
              type: 'ask'
              requestId: string
              toolName: string
              toolUseId: string
              input: Record<string, unknown>
              requiresUserInteraction: boolean
          }
        /** The CLI withdrew a pending request (the turn was interrupted). */
        | { type: 'ask_cancelled'; requestId: string }
    )

/** The supervisor's answer to an `ask`: let the tool run (with the owner's answers folded into its input) or refuse it. */
export type AskResponse =
    { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }

/** An MCP server as the CLI reported it at session start. */
export interface McpServerStatus {
    name: string
    status: string
    /** Where the CLI found it: `project` (.mcp.json), `user`, `--mcp-config` … */
    source: string | null
}

/** One rolling window of the subscription: share used (0..1) and when it resets. */
export interface RateLimitWindow {
    used: number
    resets_at: string
}

/**
 * Subscription rate-limit status as reported by the CLI after an API call
 * (`rate_limit_event` in stream-json). This is the same data `/usage` shows
 * in the interactive CLI; there is no separate endpoint a setup-token may call.
 */
export interface RateLimits {
    status: 'allowed' | 'allowed_warning' | 'rejected' | (string & {})
    five_hour: RateLimitWindow | null
    seven_day: RateLimitWindow | null
    /** The window the status is about (`five_hour`, `seven_day`, …) and when it resets, as far as the CLI said; what a `rejected` task waits for. */
    window?: string | null
    resets_at?: string | null
}

export interface RunOptions {
    prompt: string
    cwd: string
    /** What the run is for in the log: a task's id, `probe`, `title`. */
    label?: string
    /** Continue an existing Claude Code session instead of starting a new one. */
    resumeSessionId?: string
    model?: string
    maxTurns: number
    permissionMode: string
    /** The CLI's whole environment; defaults to the supervisor's own. */
    env?: NodeJS.ProcessEnv
    /** Wall-clock limit for the run; 0 = none. A hung tool otherwise holds a session slot forever. Paused while an `ask` waits for the owner, then resumed with what was left. */
    timeoutMs?: number
    /** Extra MCP servers for this run (`--mcp-config`): paths to JSON files or JSON strings. */
    mcpConfig?: string[]
    /** Settings for this run (`--settings`), e.g. `disabledMcpjsonServers`. */
    settings?: Record<string, unknown>
    /** Directories outside the cwd the session may read without asking (`--add-dir`), e.g. the owner's uploads. */
    addDirs?: string[]
    /**
     * Light mode (a task on a provider whose models cannot carry Claude Code's own prompt):
     * this text replaces the CLI's system prompt (`--system-prompt`), `tools` is the whole
     * built-in tool set offered (`--tools`), and skills are off (`--disable-slash-commands`).
     */
    systemPrompt?: string
    tools?: string[]
    /** Text added to the CLI's own system prompt (`--append-system-prompt`): the roles an orchestrator delegates, a fallback run's role. */
    appendSystemPrompt?: string
    /** The session runs as this agent file (`--agent`): its prompt and its tools instead of the orchestrator's. */
    agent?: string
    /** Only the servers of `mcpConfig` (`--strict-mcp-config`): no connectors, plugins or project servers. */
    strictMcp?: boolean
    /** Nothing written to disk (`--no-session-persistence`): a side call (a chat's title) leaves no session behind. */
    noSessionPersistence?: boolean
    /** Where the CLI runs: the project's sandbox, or the supervisor itself (the default). */
    executor?: Executor
    /** Whose sandbox (the executor's choice); null = the factory's own. */
    project?: string | null
    /** Called for each assistant text block / tool call as it streams in. */
    onEvent?: (event: RunnerEvent) => void
}

export interface RunResult {
    sessionId: string
    text: string
    isError: boolean
    /** The CLI's result subtype: `success`, `error_max_turns`, `error_during_execution`, … */
    subtype: string
    numTurns: number
    /** The CLI's list-price estimate. Kept for the record; the UI shows tokens and windows. */
    costUsd: number
    durationMs: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
    /** Last rate-limit status seen during the run, if the CLI reported one. */
    rateLimits: RateLimits | null
    /** Sub-agents still running when the `result` arrived: their work after that point reached nobody. */
    openAgentsAtResult: number
    /** Sub-agents that ended without completing (the CLI stopped them) after the orchestrator's last turn: nobody saw that they did not finish. */
    stoppedAgentsAtResult: number
}

/** A running `claude -p` process that can be cancelled. */
export interface RunHandle {
    sessionId: Promise<string>
    result: Promise<RunResult>
    /** Ask the CLI to stop; SIGKILL follows if it has not exited after `KILL_GRACE_MS`. */
    kill: () => void
    /** Answer a pending `ask`; false when no such request is waiting or the answer cannot reach the CLI (answered, cancelled, stdin closed, or the run ended). */
    answer: (requestId: string, response: AskResponse) => boolean
    /** The supervisor asks the owner something for this run (`id`): the wall-clock limit pauses until `release(id)`, like for the CLI's own requests. */
    hold: (id: string) => void
    release: (id: string) => void
}

/** How long a stopped CLI gets to exit on its own before SIGKILL. */
const KILL_GRACE_MS = 10_000

/**
 * The CLI answers the `initialize` control request at once; if a build ever
 * does not, the prompt still goes out after this, so a task never hangs on
 * the handshake.
 */
const HANDSHAKE_MS = 10_000
const INIT_REQUEST_ID = 'supervisor-init'
/** How much of the CLI's stderr a run keeps for its error message: the end says what went wrong. */
const STDERR_KEEP = 16 * 1024

export class RunTimeout extends Error {
    constructor(ms: number) {
        super(`claude ran past the ${Math.round(ms / 60_000)} minute limit and was stopped`)
    }
}

interface ContentBlock {
    type: string
    text?: string
    id?: string
    name?: string
    input?: unknown
    tool_use_id?: string
    content?: string | Array<{ type: string; text?: string }>
    is_error?: boolean
}

// Shape of the stream-json lines we care about. Everything else is ignored.
interface StreamEvent {
    type: string
    subtype?: string
    session_id?: string
    /** A user message the CLI took from stdin, echoed by `--replay-user-messages`. */
    isReplay?: boolean
    uuid?: string
    message?: {
        id?: string
        model?: string
        content?: ContentBlock[] | string
        usage?: {
            input_tokens?: number
            output_tokens?: number
            cache_read_input_tokens?: number
            cache_creation_input_tokens?: number
        }
    }
    /** Set on messages that belong to a sub-agent (the Agent tool call that spawned it). */
    parent_tool_use_id?: string | null
    // system/init
    tools?: Array<string | { name?: string }>
    /** Sub-agent types the session may spawn: the built-ins, the user's and the cwd's agent files, plugins' agents. */
    agents?: string[]
    mcp_servers?: Array<{ name?: string; status?: string; source?: string }>
    claude_code_version?: string
    model?: string
    subagent_type?: string
    // system/task_* events
    task_id?: string
    tool_use_id?: string
    description?: string
    status?: string
    result?: string
    is_error?: boolean
    num_turns?: number
    total_cost_usd?: number
    duration_ms?: number
    usage?: {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
    }
    rate_limit_info?: {
        status?: string
        rateLimitType?: string
        resetsAt?: number
        unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number } | undefined>
    }
    // control protocol (stream-json input): the CLI asks the host, the host answers
    request_id?: string
    request?: {
        subtype?: string
        tool_name?: string
        input?: unknown
        tool_use_id?: string
        requires_user_interaction?: boolean
    }
    response?: { subtype?: string; request_id?: string }
}

function window(raw: { utilization?: number; resetsAt?: number } | undefined): RateLimitWindow | null {
    if (!raw || typeof raw.utilization !== 'number' || typeof raw.resetsAt !== 'number') return null
    return { used: raw.utilization, resets_at: new Date(raw.resetsAt * 1000).toISOString() }
}

function parseRateLimits(info: NonNullable<StreamEvent['rate_limit_info']>): RateLimits | null {
    const limits: RateLimits = {
        status: info.status ?? 'allowed',
        five_hour: window(info.unifiedWindows?.five_hour),
        seven_day: window(info.unifiedWindows?.seven_day),
        window: info.rateLimitType ?? null,
        resets_at: typeof info.resetsAt === 'number' ? new Date(info.resetsAt * 1000).toISOString() : null
    }
    return limits.five_hour || limits.seven_day ? limits : null
}

function blockText(content: ContentBlock['content']): string {
    if (typeof content === 'string') return content
    return (content ?? []).map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('')
}

/**
 * Spawn the unmodified Claude Code CLI in print mode and stream its events.
 *
 * stdin carries stream-json too: after the SDK-style `initialize` handshake
 * the prompt goes out as a user message, and stdin stays open until the
 * result so the CLI can ask back. With `--permission-prompt-tool stdio` the
 * CLI offers `AskUserQuestion` to the model and routes it, like any
 * permission prompt, to us as a `can_use_tool` control request; the answer
 * returns as a `control_response`. Without a host the tool does not exist in
 * print mode and the agent can only ask in prose (verified 2026-09-30).
 */
export function runClaude(options: RunOptions): RunHandle {
    const args = [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--permission-prompt-tool',
        'stdio',
        // The CLI echoes every user message it takes from stdin: the result that answers our
        // prompt is the first one after its echo (see `promptTaken`).
        '--replay-user-messages',
        '--verbose',
        '--permission-mode',
        options.permissionMode,
        '--max-turns',
        String(options.maxTurns)
    ]
    if (options.model) args.push('--model', options.model)
    if (options.resumeSessionId) args.push('--resume', options.resumeSessionId)
    if (options.mcpConfig?.length) args.push('--mcp-config', ...options.mcpConfig)
    if (options.settings && Object.keys(options.settings).length)
        args.push('--settings', JSON.stringify(options.settings))
    for (const dir of options.addDirs ?? []) args.push('--add-dir', dir)
    if (options.systemPrompt !== undefined) {
        args.push('--system-prompt', options.systemPrompt, '--disable-slash-commands')
        if (options.tools) args.push('--tools', options.tools.join(','))
    }
    if (options.appendSystemPrompt) args.push('--append-system-prompt', options.appendSystemPrompt)
    if (options.agent) args.push('--agent', options.agent)
    if (options.strictMcp) args.push('--strict-mcp-config')
    if (options.noSessionPersistence) args.push('--no-session-persistence')

    log.info(
        `spawn claude${options.label ? ` for ${options.label}` : ''} in ${options.cwd}${options.resumeSessionId ? ` (resume ${options.resumeSessionId})` : ''}`
    )

    const executor = options.executor ?? new LocalExecutor()
    const aborted = new AbortController()
    // A sandbox may take a while to make or start: the handle is the caller's at once, the process follows.
    const launching = executor.launch({
        argv: ['claude', ...args],
        cwd: options.cwd,
        env: options.env ?? process.env,
        project: options.project ?? null,
        stdin: 'pipe',
        signal: aborted.signal
    })
    let launched: Launched | null = null
    let stdinOpen = true
    let exited = false
    /** False when nothing can reach the CLI any more: not started, stdin closed, or gone. */
    const write = (message: unknown): boolean => {
        const child = launched?.child
        if (!child || !stdinOpen || exited || child.exitCode !== null) return false
        child.stdin!.write(`${JSON.stringify(message)}\n`)
        return true
    }
    const closeStdin = () => {
        if (!stdinOpen) return
        stdinOpen = false
        launched?.child.stdin!.end()
    }
    let promptSent = false
    const promptUuid = randomUUID()
    const sendPrompt = () => {
        if (promptSent) return
        promptSent = true
        write({
            type: 'user',
            uuid: promptUuid,
            message: { role: 'user', content: [{ type: 'text', text: options.prompt }] }
        })
    }

    // The whole tree: the CLI's process group here, the run's processes inside a sandbox.
    const signal = (sig: NodeJS.Signals) => launched?.signal(sig)
    let timedOut = false
    let stopping = false
    const timers: NodeJS.Timeout[] = []
    const kill = () => {
        if (stopping) return
        stopping = true
        aborted.abort()
        signal('SIGTERM')
        timers.push(setTimeout(() => signal('SIGKILL'), KILL_GRACE_MS))
    }

    // The wall-clock limit measures the agent's work, not the owner's
    // thinking time: it is paused while a request waits and goes on with
    // what was left once the last one is answered.
    const pending = new Set<string>()
    /** The supervisor's own questions for this run: they pause the limit too, but the CLI knows nothing of them. */
    const held = new Set<string>()
    const waiting = () => pending.size + held.size > 0
    let timeout: NodeJS.Timeout | undefined
    let remainingMs = options.timeoutMs ?? 0
    let deadline = 0
    const armTimeout = () => {
        if (!options.timeoutMs || options.timeoutMs <= 0 || timeout) return
        deadline = Date.now() + remainingMs
        timeout = setTimeout(() => {
            timedOut = true
            log.warn(`claude exceeded ${options.timeoutMs} ms, stopping`)
            kill()
        }, remainingMs)
        timers.push(timeout)
    }
    const pauseTimeout = () => {
        if (!timeout) return
        clearTimeout(timeout)
        timeout = undefined
        remainingMs = Math.max(0, deadline - Date.now())
    }

    const answer = (requestId: string, response: AskResponse): boolean => {
        if (!pending.has(requestId)) return false
        pending.delete(requestId)
        const sent = write({
            type: 'control_response',
            response: { subtype: 'success', request_id: requestId, response }
        })
        if (!waiting()) armTimeout()
        return sent
    }

    let resolveSession: (id: string) => void
    const sessionId = new Promise<string>((resolve) => {
        resolveSession = resolve
    })

    const emit = (event: RunnerEvent) => {
        try {
            options.onEvent?.(event)
        } catch (error) {
            log.warn(`onEvent handler threw: ${error instanceof Error ? error.message : String(error)}`)
        }
    }

    const attach = (child: ChildProcess, resolve: (r: RunResult) => void, reject: (e: Error) => void) => {
        // Armed once the CLI runs: making or starting its sandbox is not the agent's time.
        if (!waiting()) armTimeout()
        // A prompt larger than the pipe buffer raises EPIPE when the CLI exits
        // before reading it (bad --resume id, auth error). Unhandled, that would
        // crash the supervisor; `close` reports the real failure anyway.
        child.stdin!.on('error', (error) => log.debug(`stdin: ${error.message}`))
        write({ type: 'control_request', request_id: INIT_REQUEST_ID, request: { subtype: 'initialize', hooks: {} } })
        timers.push(setTimeout(sendPrompt, HANDSHAKE_MS))
        let finalEvent: StreamEvent | undefined
        let sessionFromInit: string | undefined
        let rateLimits: RateLimits | null = null
        // Sub-agents by the Agent tool call that spawned them, so that events
        // the CLI does not label itself (task_notification) still get an agent.
        const agentsByToolUse = new Map<string, string>()
        /** Started and not yet reported sub-agents; counted the moment the result arrives, not at exit. */
        const openAgents = new Set<string>()
        let openAgentsAtResult = 0
        /** Sub-agents that ended failed / stopped since the orchestrator last spoke. */
        const stoppedAgents = new Set<string>()
        let stoppedAgentsAtResult = 0
        /**
         * The CLI echoed our prompt. A resumed session may first run a turn of its own: the
         * notifications about background tasks the previous run left behind ("didn't finish
         * before the previous session ended") are queued ahead of the prompt and end in a
         * `result` of their own (empty, 0 turns). Taking that one as the answer closed stdin
         * before the prompt was ever read (2026-10-06).
         */
        let promptTaken = false
        const seenMessages = new Set<string>()
        let stderr = ''

        const rl = readline.createInterface({ input: child.stdout! })
        rl.on('line', (line) => {
            if (!line.trim()) return
            let event: StreamEvent
            try {
                event = JSON.parse(line) as StreamEvent
            } catch {
                log.debug(`non-json stdout line: ${line}`)
                return
            }

            if (event.type === 'control_response') {
                if (event.response?.request_id === INIT_REQUEST_ID) sendPrompt()
                return
            }
            if (event.type === 'control_request' && event.request_id) {
                const request = event.request ?? {}
                if (request.subtype === 'can_use_tool' && request.tool_name && !stdinOpen) {
                    // After the result (a background sub-agent): no answer could reach the CLI, so nobody is asked.
                    log.warn(`${request.tool_name} asked after the result; it cannot be answered`)
                } else if (request.subtype === 'can_use_tool' && request.tool_name) {
                    pending.add(event.request_id)
                    pauseTimeout()
                    emit({
                        type: 'ask',
                        agent: null,
                        parentToolUseId: null,
                        requestId: event.request_id,
                        toolName: request.tool_name,
                        toolUseId: request.tool_use_id ?? '',
                        input: (request.input && typeof request.input === 'object' ? request.input : {}) as Record<
                            string,
                            unknown
                        >,
                        requiresUserInteraction: request.requires_user_interaction ?? false
                    })
                } else {
                    // Hooks and other host services were not offered in the handshake; refuse anything else politely.
                    write({
                        type: 'control_response',
                        response: {
                            subtype: 'error',
                            request_id: event.request_id,
                            error: `unsupported request ${request.subtype ?? '?'}`
                        }
                    })
                }
                return
            }
            if (event.type === 'control_cancel_request' && event.request_id) {
                if (pending.delete(event.request_id)) {
                    if (!waiting()) armTimeout()
                    emit({ type: 'ask_cancelled', agent: null, parentToolUseId: null, requestId: event.request_id })
                }
                return
            }
            if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
                sessionFromInit = event.session_id
                resolveSession(event.session_id)
                const tools = (event.tools ?? [])
                    .map((t) => (typeof t === 'string' ? t : (t.name ?? '')))
                    .filter(Boolean)
                const mcpServers = (event.mcp_servers ?? [])
                    .filter((s) => s.name)
                    .map((s) => ({ name: s.name!, status: s.status ?? 'unknown', source: s.source ?? null }))
                if (tools.length)
                    emit({
                        type: 'init',
                        agent: null,
                        parentToolUseId: null,
                        tools,
                        agents: (event.agents ?? []).filter((a): a is string => typeof a === 'string' && a.length > 0),
                        model: event.model ?? '',
                        mcpServers,
                        version: event.claude_code_version ?? null
                    })
                return
            }
            if (
                event.type === 'system' &&
                event.subtype === 'task_started' &&
                event.tool_use_id &&
                event.subagent_type
            ) {
                agentsByToolUse.set(event.tool_use_id, event.subagent_type)
                openAgents.add(event.tool_use_id)
                emit({
                    type: 'agent',
                    phase: 'started',
                    agent: event.subagent_type,
                    parentToolUseId: event.tool_use_id,
                    toolUseId: event.tool_use_id,
                    description: event.description ?? ''
                })
                return
            }
            if (event.type === 'system' && event.subtype === 'task_notification' && event.tool_use_id) {
                const agent = agentsByToolUse.get(event.tool_use_id)
                if (!agent) return
                openAgents.delete(event.tool_use_id)
                if (event.status !== 'completed') stoppedAgents.add(event.tool_use_id)
                const usage = (event as { usage?: { total_tokens?: number; tool_uses?: number; duration_ms?: number } })
                    .usage
                emit({
                    type: 'agent',
                    phase: event.status === 'completed' ? 'completed' : 'failed',
                    agent,
                    parentToolUseId: event.tool_use_id,
                    toolUseId: event.tool_use_id,
                    description: (event as { summary?: string }).summary ?? '',
                    tokens: usage?.total_tokens,
                    toolUses: usage?.tool_uses,
                    durationMs: usage?.duration_ms
                })
                return
            }
            if (event.type === 'user' && event.isReplay) {
                if (event.uuid === promptUuid) promptTaken = true
                return
            }
            if (event.type === 'result') {
                if (!promptTaken) {
                    log.info(
                        `result before the prompt was taken (${event.subtype ?? '?'}, ${event.num_turns ?? 0} turns): waiting for the prompt's own`
                    )
                    return
                }
                finalEvent = event
                openAgentsAtResult = openAgents.size
                stoppedAgentsAtResult = stoppedAgents.size
                // A background sub-agent's request still open would wait forever once stdin ends: refuse it now.
                for (const requestId of [...pending]) {
                    answer(requestId, { behavior: 'deny', message: 'The run has ended; nobody can answer any more.' })
                    emit({ type: 'ask_cancelled', agent: null, parentToolUseId: null, requestId })
                }
                closeStdin() // one prompt per run: the CLI exits once stdin ends
                return
            }
            if (event.type === 'rate_limit_event' && event.rate_limit_info) {
                const limits = parseRateLimits(event.rate_limit_info)
                if (limits) {
                    rateLimits = limits
                    emit({ type: 'rate_limit', agent: null, parentToolUseId: null, limits })
                }
                return
            }
            const content = event.message?.content
            if (!Array.isArray(content)) return
            const parentToolUseId = event.parent_tool_use_id ?? null
            const origin: EventOrigin = {
                parentToolUseId,
                agent: parentToolUseId
                    ? (event.subagent_type ?? agentsByToolUse.get(parentToolUseId) ?? 'sub-agent')
                    : null
            }
            if (event.type === 'assistant') {
                // The orchestrator speaks after a sub-agent stopped: it has seen that.
                if (!parentToolUseId) stoppedAgents.clear()
                // The CLI emits one line per content block, all carrying the
                // same message id and usage: count the model call once.
                const message = event.message!
                if (message.id && message.model && !seenMessages.has(message.id)) {
                    seenMessages.add(message.id)
                    const u = message.usage ?? {}
                    const inputTokens = u.input_tokens ?? 0
                    const outputTokens = u.output_tokens ?? 0
                    const cacheReadTokens = u.cache_read_input_tokens ?? 0
                    const cacheCreationTokens = u.cache_creation_input_tokens ?? 0
                    emit({
                        type: 'llm',
                        ...origin,
                        model: message.model,
                        messageId: message.id,
                        tokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
                        inputTokens,
                        outputTokens,
                        cacheReadTokens,
                        cacheCreationTokens
                    })
                }
                for (const block of content) {
                    if (block.type === 'text' && block.text) {
                        emit({ type: 'text', ...origin, text: block.text })
                    } else if (block.type === 'tool_use' && block.name) {
                        emit({ type: 'tool_use', ...origin, name: block.name, input: block.input, id: block.id ?? '' })
                    }
                }
            } else if (event.type === 'user') {
                for (const block of content) {
                    if (block.type === 'tool_result') {
                        emit({
                            type: 'tool_result',
                            ...origin,
                            toolUseId: block.tool_use_id ?? '',
                            text: blockText(block.content).slice(0, 2000),
                            isError: block.is_error ?? false
                        })
                    }
                }
            }
        })

        child.stderr!.on('data', (chunk: Buffer) => {
            stderr = (stderr + chunk.toString()).slice(-STDERR_KEEP)
        })

        child.on('error', (error) => {
            // spawn failed (no `claude` on PATH): `close` never comes, so the
            // timeout timer would otherwise fire against nothing.
            exited = true
            pending.clear()
            for (const timer of timers) clearTimeout(timer)
            reject(error)
        })
        child.on('close', (code, signal) => {
            exited = true
            // Nothing can answer a request any more: a message typed now is a new task, not an answer.
            pending.clear()
            for (const timer of timers) clearTimeout(timer)
            const errText = stderr.trim()
            if (errText) log.debug(`stderr: ${errText}`)

            // The reply arrived: whatever ended the process afterwards (the limit, a stop, background
            // sub-agents that never finished), the reply stands.
            if (finalEvent) {
                const id = finalEvent.session_id ?? sessionFromInit ?? ''
                resolveSession(id)
                resolve({
                    sessionId: id,
                    text: finalEvent.result ?? '',
                    isError: finalEvent.is_error ?? (code !== 0 && !timedOut && !stopping),
                    subtype: finalEvent.subtype ?? (finalEvent.is_error ? 'error' : 'success'),
                    numTurns: finalEvent.num_turns ?? 0,
                    costUsd: finalEvent.total_cost_usd ?? 0,
                    durationMs: finalEvent.duration_ms ?? 0,
                    inputTokens: finalEvent.usage?.input_tokens ?? 0,
                    outputTokens: finalEvent.usage?.output_tokens ?? 0,
                    cacheReadTokens: finalEvent.usage?.cache_read_input_tokens ?? 0,
                    cacheCreationTokens: finalEvent.usage?.cache_creation_input_tokens ?? 0,
                    rateLimits,
                    openAgentsAtResult,
                    stoppedAgentsAtResult
                })
                return
            }
            if (timedOut) {
                reject(new RunTimeout(options.timeoutMs ?? 0))
                return
            }
            // The CLI handles SIGTERM itself and exits with 143, so `signal` is
            // usually null after a stop: report the stop, not a bare exit code.
            if (signal || stopping) {
                reject(new Error(`claude was stopped${signal ? ` by ${signal}` : ''}`))
                return
            }
            const why = promptSent && !promptTaken ? ' before it took the prompt' : ' without a result'
            reject(new Error(`claude exited with code ${code}${why}${errText ? `: ${errText}` : ''}`))
        })
    }

    const result = new Promise<RunResult>((resolve, reject) => {
        launching.then(
            (proc) => {
                launched = proc
                attach(proc.child, resolve, reject)
                // Stopped while the sandbox was being prepared: the process goes at once.
                if (stopping) {
                    proc.signal('SIGTERM')
                    timers.push(setTimeout(() => proc.signal('SIGKILL'), KILL_GRACE_MS))
                }
            },
            (error: unknown) => {
                for (const timer of timers) clearTimeout(timer)
                reject(
                    timedOut
                        ? new RunTimeout(options.timeoutMs ?? 0)
                        : stopping
                          ? new Error('claude was stopped')
                          : error instanceof Error
                            ? error
                            : new Error(String(error))
                )
            }
        )
    })

    const hold = (id: string) => {
        held.add(id)
        pauseTimeout()
    }
    const release = (id: string) => {
        if (held.delete(id) && !waiting()) armTimeout()
    }

    return { sessionId, result, kill, answer, hold, release }
}
