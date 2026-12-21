import {
    type ClipboardEvent,
    type DragEvent,
    type FormEvent,
    memo,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState
} from 'react'
import { Link, NavLink, useNavigate, useParams, useSearchParams } from 'react-router-dom'

import { AssistantTurn } from '../components/AssistantTurn'
import { MAX_FILES, PendingUploads, SentAttachments, useUploads } from '../components/Attachments'
import { Channel, Icon } from '../components/Icon'
import { STATUS_CHANGED } from '../components/Layout'
import { LoadEarlier, LoadMore } from '../components/LoadMore'
import { useConfirm } from '../components/Modal'
import { ModelPicker } from '../components/Providers'
import { Button, Empty, ErrorBox, FilterSelect, Intro, StopButton } from '../components/ui'
import {
    api,
    type CatalogEntry,
    type Conversation,
    fmt,
    streamConversation,
    type Task,
    type TaskEvent
} from '../lib/api'
import { readDraft, writeDraft } from '../lib/drafts'
import { runProgress } from '../lib/routines'
import { useAsync } from '../lib/useAsync'
import { usePaged } from '../lib/usePaged'

const PAGE = 50

export function ChatPage() {
    const { id } = useParams()
    const navigate = useNavigate()
    // Not keyed on the open thread: switching threads must not rebuild the
    // list and drop the pages the reader scrolled to.
    const conversations = usePaged((before) => api.conversations(before, PAGE), {
        key: (c) => c.id,
        cursor: (c) => c.updated_at,
        pageSize: PAGE,
        pollMs: 10_000
    })
    const [error, setError] = useState<string | null>(null)
    const [params] = useSearchParams()
    const projects = useAsync(() => api.list('projects'), [])
    const [project, setProject] = useState('')

    const startNew = async (slug: string | null = project || null) => {
        try {
            const conversation = await api.createConversation(undefined, slug)
            conversations.reload()
            void navigate(`/chat/${conversation.id}`, { replace: id === 'new' })
        } catch (e) {
            setError((e as Error).message)
        }
    }

    // `/chat/new[?project=slug]` (the Overview's "New task") creates a conversation and opens it.
    // Once per visit: StrictMode runs the effect twice in dev, which must not make two conversations.
    const creating = id === 'new'
    const started = useRef(false)
    useEffect(() => {
        if (!creating) {
            started.current = false
            return
        }
        if (started.current) return
        started.current = true
        void startNew(params.get('project'))
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [creating])

    return (
        <div className={`chat${id && !creating ? ' has-thread' : ''}`}>
            <div className='side'>
                <div className='card-head'>
                    <span>Conversations</span>
                    <Button
                        variant='primary'
                        size='sm'
                        onClick={() => startNew(null)}
                    >
                        New
                    </Button>
                </div>
                <div className='list'>
                    {(error || conversations.error) && (
                        <div style={{ padding: '8px 14px' }}>
                            <ErrorBox
                                error={error ?? conversations.error}
                                inline
                            />
                        </div>
                    )}
                    {conversations.items.map((c) => (
                        <NavLink
                            key={c.id}
                            to={`/chat/${c.id}`}
                            className={({ isActive }) =>
                                `${isActive ? 'active' : ''}${c.active ? ' running' : ''}${c.unread ? ' unread' : ''}${c.needs_reply ? ' needs-reply' : ''}`
                            }
                        >
                            <div className='grow'>
                                <div
                                    className='title'
                                    title={c.title ?? undefined}
                                >
                                    {c.title ?? 'Untitled'}
                                </div>
                                <div className='desc'>
                                    <Channel
                                        channel={c.channel}
                                        routine={routineOf(c) !== null}
                                    />
                                    {c.project ? ` · ${c.project}` : ''} · {fmt.ago(c.updated_at)}
                                </div>
                            </div>
                            {c.needs_reply && (
                                <span
                                    className='mark ask'
                                    title='Waiting for your answer'
                                >
                                    ?
                                </span>
                            )}
                            {c.unread && (
                                <span
                                    className='dot unread'
                                    title='New reply'
                                />
                            )}
                            {c.active && !c.needs_reply && !c.unread && (
                                <span
                                    className='dot running'
                                    title='A task is running'
                                />
                            )}
                        </NavLink>
                    ))}
                    {conversations.items.length === 0 && !conversations.loading && <Empty>No conversations yet.</Empty>}
                    {(conversations.hasMore || conversations.items.length > PAGE) && (
                        <LoadMore
                            hasMore={conversations.hasMore}
                            loading={conversations.loading}
                            onMore={conversations.loadMore}
                            shown={conversations.items.length}
                            noun='conversations'
                        />
                    )}
                </div>
            </div>
            {id && !creating ? (
                <Thread
                    key={id}
                    id={id}
                    onSent={conversations.reload}
                    onRead={conversations.refresh}
                    onDeleted={() => {
                        conversations.reload()
                        void navigate('/chat')
                    }}
                    projects={projects.data ?? []}
                />
            ) : (
                <div className='thread'>
                    {creating ? (
                        <Empty>Starting a conversation…</Empty>
                    ) : (
                        <Intro
                            text='Talk to Claude Code exactly as from Telegram — same rules, same projects, same session continuity.'
                            action='Start a conversation'
                            onAction={() => startNew()}
                            note="Bound to a project, the conversation runs from its checkout: the repository's MCP servers, agents and rules apply."
                        >
                            <ProjectSelect
                                value={project}
                                onChange={setProject}
                                projects={projects.data ?? []}
                            />
                        </Intro>
                    )}
                </div>
            )}
        </div>
    )
}

const NEAR_BOTTOM = 80

/**
 * Order of a task's life, so a stale row can never replace a newer one. A
 * task goes back from running to queued only to wait for a window reset or
 * after a restart; those bump `limit_waits` / `restarts`, which count first.
 */
const rank = (task: Task) =>
    (task.limit_waits + task.restarts) * 3 + (task.status === 'queued' ? 0 : task.status === 'running' ? 1 : 2)

/** "workspaces root" or one of the project files. */
function ProjectSelect({
    value,
    onChange,
    projects,
    disabled
}: {
    value: string
    onChange: (slug: string) => void
    projects: CatalogEntry[]
    disabled?: boolean
}) {
    return (
        <FilterSelect
            label='Project'
            all='no project (workspaces root)'
            value={value}
            onChange={onChange}
            options={projects.map((p) => p.name)}
            disabled={disabled}
        />
    )
}

function Thread({
    id,
    onSent,
    onRead,
    onDeleted,
    projects
}: {
    id: string
    onSent: () => void
    onRead: () => void
    onDeleted: () => void
    projects: CatalogEntry[]
}) {
    const [conversation, setConversation] = useState<Conversation | null>(null)
    const providers = useAsync(() => api.providers(), [])
    const [tasks, setTasks] = useState<Map<string, Task>>(new Map())
    const [events, setEvents] = useState<TaskEvent[]>([])
    const [hasEarlier, setHasEarlier] = useState(false)
    const [loadingEarlier, setLoadingEarlier] = useState(false)
    const [prompt, setPrompt] = useState(() => readDraft(id)) // an unsent message survives leaving the page
    const [error, setError] = useState<string | null>(null)
    const [pinned, setPinned] = useState(true) // the view follows new output while the reader is at the bottom
    const confirm = useConfirm()
    const [unseen, setUnseen] = useState(false)
    const messages = useRef<HTMLDivElement>(null)
    const composer = useRef<HTMLTextAreaElement>(null)
    const picker = useRef<HTMLInputElement>(null)
    const files = useUploads(id)
    const [dragging, setDragging] = useState(false)
    const lastEvent = useRef(0)
    /** Newest event id the reader has been shown or told about; only an event beyond it is "new". */
    const seen = useRef(0)
    const keepScroll = useRef<number | null>(null)
    const tasksRef = useRef(tasks)
    tasksRef.current = tasks

    // A task row is replaced only by a newer state of itself: the POST
    // response ("queued") may arrive after the stream already said "running".
    // Stable, so the memoised turns below do not redraw for a new callback.
    const mergeTask = useCallback(
        (task: Task) =>
            setTasks((prev) => {
                const known = prev.get(task.id)
                if (known && rank(known) > rank(task)) return prev
                return new Map(prev).set(task.id, task)
            }),
        []
    )

    // The thread on screen is read: when it opens, when a reply lands while
    // it is shown, and when the owner comes back to the tab. A reply that
    // arrives while the tab is hidden keeps its "unread" mark until then.
    // The list is refetched rather than patched in place: on a fresh page
    // the 204 lands before the list's body is parsed, and the stale list
    // would overwrite a local patch.
    const onReadRef = useRef(onRead)
    onReadRef.current = onRead
    const markRead = () => {
        if (document.visibilityState !== 'visible') return
        api.markConversationRead(id)
            .then(() => {
                onReadRef.current()
                window.dispatchEvent(new Event(STATUS_CHANGED))
            })
            .catch(() => undefined)
    }
    const markReadRef = useRef(markRead)
    markReadRef.current = markRead
    useEffect(() => {
        const onVisible = () => document.visibilityState === 'visible' && markReadRef.current()
        document.addEventListener('visibilitychange', onVisible)
        return () => document.removeEventListener('visibilitychange', onVisible)
    }, [])

    useEffect(() => {
        let cancelled = false
        let stop = () => {}
        api.conversation(id)
            .then((detail) => {
                if (cancelled) return // unmounted before the load finished: never open a stream nobody closes
                setConversation(detail)
                markReadRef.current()
                setTasks(new Map(detail.tasks.map((t) => [t.id, t])))
                setEvents(detail.events)
                setHasEarlier(detail.has_more)
                lastEvent.current = detail.events.at(-1)?.id ?? 0
                const refresh = (taskId: string) =>
                    api
                        .task(taskId)
                        .then((task) => {
                            mergeTask(task)
                            if (task.status === 'done' || task.status === 'failed') markReadRef.current()
                        })
                        .catch(() => undefined)
                stop = streamConversation(id, () => lastEvent.current, {
                    onTask: mergeTask,
                    onEvent: (event) => {
                        if (event.id <= lastEvent.current) return
                        lastEvent.current = event.id
                        setEvents((prev) => [...prev, event])
                        // The stream replays events but not task rows: a terminal event is the cue to refetch the task.
                        if (event.type === 'status' || event.type === 'error') void refresh(event.task_id)
                    },
                    onReconnect: () => {
                        for (const task of tasksRef.current.values())
                            if (task.status === 'running' || task.status === 'queued') void refresh(task.id)
                    }
                })
            })
            .catch((e: Error) => !cancelled && setError(e.message))
        return () => {
            cancelled = true
            stop()
        }
    }, [id, mergeTask])

    const scrollToBottom = () => {
        const el = messages.current
        if (el) el.scrollTop = el.scrollHeight
        setPinned(true)
        setUnseen(false)
    }

    // New output scrolls the view only while it sits at the bottom; prepended
    // history keeps the viewport in place; otherwise a "new messages" button
    // appears — for new events only, not for a task row that merely changed.
    useLayoutEffect(() => {
        const el = messages.current
        if (!el) return
        if (keepScroll.current !== null) {
            el.scrollTop += el.scrollHeight - keepScroll.current
            keepScroll.current = null
            return
        }
        const newest = events.at(-1)?.id ?? 0
        const grew = newest > seen.current
        seen.current = Math.max(seen.current, newest)
        if (pinned) el.scrollTop = el.scrollHeight
        else if (grew) setUnseen(true)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [events, tasks])

    const onScroll = () => {
        const el = messages.current
        if (!el) return
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM
        setPinned(atBottom)
        if (atBottom) setUnseen(false)
    }

    // The composer grows with the draft, up to a few lines.
    useLayoutEffect(() => {
        const el = composer.current
        if (!el) return
        el.style.height = 'auto'
        el.style.height = `${Math.min(el.scrollHeight + 2, 220)}px`
    }, [prompt])

    // Every keystroke lands in storage; sending (or a restored draft that is emptied) removes it.
    useEffect(() => writeDraft(id, prompt), [id, prompt])
    // A restored draft opens with the caret at its end, where typing continues.
    useEffect(() => {
        const el = composer.current
        if (el && el.value) el.setSelectionRange(el.value.length, el.value.length)
    }, [])

    const ordered = [...tasks.values()].sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
    const running = ordered.find((t) => t.status === 'running' || t.status === 'queued')
    const active = Boolean(running)
    // The agent asked a question: the next message answers it (the "Other" choice) instead of queueing a task.
    const answering = running?.status === 'running' && running.ask?.kind === 'question'
    // A routine's thread is a log of its runs: project, agent and model are the routine file's (shown, not
    // picked), and the only message the owner sends here is the answer to an open question.
    const routine = routineOf(conversation)
    const last = ordered.at(-1)
    // A run's steps come before its task: the thread says how far they are until the task lands here.
    // Every three seconds while a run's steps go; a slow look otherwise, only to notice a run starting.
    const [routinePoll, setRoutinePoll] = useState(3000)
    const routineView = useAsync(
        () => (routine ? api.schedule(routine) : Promise.resolve(null)),
        [routine],
        routine ? routinePoll : undefined
    )
    const routineRunning = routineView.data?.last_run?.status === 'running'
    useEffect(() => setRoutinePoll(routineRunning ? 3000 : 30_000), [routineRunning])
    const progress = runProgress(
        routineView.data?.last_run,
        routineView.data?.steps.filter((s) => s.kind !== 'agent').length ?? 0
    )

    const loadEarlier = async () => {
        const oldest = ordered[0]
        if (!oldest || loadingEarlier) return
        setLoadingEarlier(true)
        try {
            const page = await api.conversationHistory(id, { ts: oldest.created_at, id: oldest.id })
            keepScroll.current = messages.current?.scrollHeight ?? null
            setTasks((prev) => {
                const next = new Map(prev)
                for (const task of page.tasks) next.set(task.id, task)
                return next
            })
            setEvents((prev) => [...page.events, ...prev])
            setHasEarlier(page.has_more)
        } catch (e) {
            setError((e as Error).message)
        } finally {
            setLoadingEarlier(false)
        }
    }

    const rebind = async (slug: string) => {
        try {
            setConversation(await api.setConversationProject(id, slug || null))
            setError(null)
        } catch (e) {
            setError((e as Error).message)
        }
    }

    // The provider and model of the next tasks; a provider change forgets the session (it cannot move between backends).
    const remodel = async (provider: string, model: string) => {
        try {
            setConversation(await api.setConversationModel(id, provider || null, model || null))
            setError(null)
        } catch (e) {
            setError((e as Error).message)
        }
    }

    const remove = () =>
        void confirm({
            title: 'Delete this conversation?',
            message: 'It leaves the list. Its tasks stay in Tasks and the Audit log.',
            action: 'Delete',
            pending: 'Deleting…',
            danger: true,
            icon: 'delete',
            onConfirm: async () => {
                await api.deleteConversation(id)
                writeDraft(id, '')
                onDeleted()
            }
        })

    const [sending, setSending] = useState(false)
    const send = async (e?: FormEvent) => {
        e?.preventDefault()
        const text = prompt.trim()
        if ((!text && !files.names.length) || sending || files.busy) return
        setSending(true)
        setPinned(true)
        try {
            const task = await api.sendMessage(id, text, files.names)
            mergeTask(task)
            // Only once it is queued: a failed send keeps the draft and the files. What was typed
            // while it went out stays too.
            setPrompt((current) => (current.trim() === text ? '' : current))
            files.clear()
            setError(null)
            onSent()
        } catch (err) {
            setError((err as Error).message)
        } finally {
            setSending(false)
        }
    }

    // A keystroke in the composer redraws the thread's frame, never its turns: the events are grouped
    // once per change of the list, and a task whose events did not change keeps the same array.
    const grouped = useRef(new Map<string, TaskEvent[]>())
    const byTask = useMemo(() => (grouped.current = groupByTask(events, grouped.current)), [events])
    return (
        <div className='thread'>
            <div className='thread-head'>
                <div className='row'>
                    <Button
                        to='/chat'
                        className='mobile-only'
                        aria-label='All conversations'
                    >
                        ‹
                    </Button>
                    <div>
                        <strong title={conversation?.title ?? undefined}>
                            {conversation ? (conversation.title ?? 'New conversation') : '…'}
                        </strong>
                        <div
                            className='dim small row wrap'
                            style={{ gap: 6, rowGap: 4 }}
                        >
                            {conversation &&
                                (routine ? (
                                    <Link
                                        to={`/routines/${encodeURIComponent(routine)}`}
                                        title='Open the routine'
                                    >
                                        <Channel
                                            channel={conversation.channel}
                                            routine
                                        />
                                    </Link>
                                ) : (
                                    <Channel channel={conversation.channel} />
                                ))}
                            <span>·</span>
                            {routine ? (
                                <>
                                    <span title='The project of the routine file'>
                                        {conversation?.project ?? 'no project'}
                                    </span>
                                    <span>·</span>
                                    <span title='The agent and model of the last run, from the routine file'>
                                        {last ? runsAs(last) : 'no runs yet'}
                                    </span>
                                </>
                            ) : (
                                <>
                                    <ProjectSelect
                                        value={conversation?.project ?? ''}
                                        onChange={rebind}
                                        projects={projects}
                                        disabled={!conversation || active}
                                    />
                                    <span>·</span>
                                    <ModelPicker
                                        provider={conversation?.provider ?? ''}
                                        model={conversation?.model ?? ''}
                                        providers={providers.data?.providers}
                                        onChange={(p, m) => void remodel(p, m)}
                                        disabled={!conversation || active}
                                        inherit='factory model'
                                        compact
                                    />
                                </>
                            )}
                            <span className='nowrap'>
                                · session{' '}
                                {conversation?.session_id ? (
                                    <Link to={`/sessions/${conversation.session_id}`}>
                                        {conversation.session_id.slice(0, 8)}
                                    </Link>
                                ) : (
                                    'none yet'
                                )}
                            </span>
                        </div>
                    </div>
                </div>
                <div className='row'>
                    {running ? (
                        <StopButton
                            taskId={running.id}
                            size='sm'
                        />
                    ) : (
                        <Button
                            size='sm'
                            onClick={remove}
                            title='Remove from the list; tasks and audit events stay'
                        >
                            Delete
                        </Button>
                    )}
                </div>
            </div>
            <div className='messages-wrap'>
                <div
                    className='messages'
                    ref={messages}
                    onScroll={onScroll}
                >
                    {hasEarlier && (
                        <LoadEarlier
                            loading={loadingEarlier}
                            onMore={loadEarlier}
                            label='Load earlier messages'
                        />
                    )}
                    {ordered.length === 0 && conversation && !progress && (
                        <Empty>
                            {routine
                                ? "No runs yet. Run now on the routine's page starts one."
                                : 'Nothing here yet. Describe the first task below.'}
                        </Empty>
                    )}
                    {ordered.map((task) => (
                        <Exchange
                            key={task.id}
                            task={task}
                            events={byTask.get(task.id) ?? NO_EVENTS}
                            conversationId={id}
                            channel={conversation?.channel}
                            onTask={mergeTask}
                        />
                    ))}
                    {progress && (
                        <div className='routine-progress dim small'>
                            Preparing the data for the agent: {progress}. Its task appears here when the steps are done.
                        </div>
                    )}
                    {error && <div className='tool error'>{error}</div>}
                </div>
                {unseen && (
                    <Button
                        variant='primary'
                        className='jump'
                        onClick={scrollToBottom}
                    >
                        <Icon
                            name='down'
                            size={14}
                        />{' '}
                        New messages
                    </Button>
                )}
            </div>
            {routine && !answering ? (
                <div className='composer composer-note dim small'>
                    A routine's thread is the log of its runs. The next run starts from{' '}
                    <Link to={`/routines/${encodeURIComponent(routine)}`}>the routine's page</Link> (Run now); a
                    question it asks is answered here.
                </div>
            ) : (
                <form
                    className={`composer${dragging ? ' dragging' : ''}`}
                    onSubmit={send}
                    onDragOver={(e: DragEvent) => {
                        if (!e.dataTransfer.types.includes('Files')) return
                        e.preventDefault()
                        setDragging(true)
                    }}
                    onDragLeave={(e: DragEvent) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
                    }}
                    onDrop={(e: DragEvent) => {
                        if (!e.dataTransfer.files.length) return
                        e.preventDefault()
                        setDragging(false)
                        files.add([...e.dataTransfer.files])
                    }}
                >
                    <PendingUploads
                        uploads={files.uploads}
                        onRemove={files.remove}
                    />
                    <input
                        ref={picker}
                        type='file'
                        multiple
                        hidden
                        onChange={(e) => {
                            files.add([...(e.target.files ?? [])])
                            e.target.value = '' // the same file can be picked again after removing it
                        }}
                    />
                    <Button
                        className='attach'
                        variant='ghost'
                        onClick={() => picker.current?.click()}
                        disabled={files.uploads.length >= MAX_FILES}
                        title='Attach photos or files (or paste / drop them here)'
                        aria-label='Attach files'
                    >
                        <Icon
                            name='attachment'
                            size={16}
                        />
                    </Button>
                    <textarea
                        onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => {
                            // A screenshot from the clipboard; text pasted along with it (some apps send both) still lands as text.
                            const pasted = [...e.clipboardData.files]
                            if (!pasted.length) return
                            if (!e.clipboardData.getData('text')) e.preventDefault()
                            files.add(pasted)
                        }}
                        ref={composer}
                        value={prompt}
                        placeholder={
                            answering
                                ? 'Type your answer to the question above…'
                                : active
                                  ? 'Queued after the running task…'
                                  : 'Describe the task…'
                        }
                        onChange={(e) => setPrompt(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                e.preventDefault()
                                void send()
                            }
                        }}
                        rows={1}
                        autoFocus
                    />
                    <Button
                        variant='primary'
                        className='send'
                        type='submit'
                        disabled={(!prompt.trim() && !files.names.length) || sending || files.busy}
                        title={files.busy ? 'Waiting for the upload…' : 'Send (Enter)'}
                        aria-label='Send'
                    >
                        <Icon
                            name='send'
                            size={16}
                        />
                    </Button>
                    <div className='composer-hint dim'>
                        Enter to send · Shift+Enter for a new line · paste or drop files
                        {answering
                            ? ' · the agent is waiting: your message is the answer'
                            : active
                              ? ' · a task is running, yours will queue'
                              : ''}
                    </div>
                </form>
            )}
        </div>
    )
}

const NO_EVENTS: TaskEvent[] = []

/**
 * Events per task, in order. A task whose events are the same as in `prev` (same count, same last id:
 * events are only ever appended) keeps `prev`'s array, so its memoised turn does not redraw.
 */
export function groupByTask(events: TaskEvent[], prev: Map<string, TaskEvent[]>): Map<string, TaskEvent[]> {
    const next = new Map<string, TaskEvent[]>()
    for (const event of events) {
        const list = next.get(event.task_id)
        if (list) list.push(event)
        else next.set(event.task_id, [event])
    }
    for (const [task, list] of next) {
        const old = prev.get(task)
        if (old && old.length === list.length && old.at(-1)?.id === list.at(-1)?.id) next.set(task, old)
    }
    return next
}

/** One task of the thread: the owner's message and the agent's turn. Redrawn only when its task or events change. */
const Exchange = memo(function Exchange({
    task,
    events,
    conversationId,
    channel,
    onTask
}: {
    task: Task
    events: TaskEvent[]
    conversationId: string
    channel: string | undefined
    onTask: (task: Task) => void
}) {
    return (
        <div className='exchange'>
            <div className='msg user'>
                <div className='bubble'>{task.prompt}</div>
                <SentAttachments
                    conversationId={conversationId}
                    attachments={task.attachments}
                />
                <div
                    className='meta'
                    title={fmt.when(task.created_at)}
                >
                    {task.source !== channel ? `${task.source} · ` : ''}
                    {fmt.ago(task.created_at)}
                </div>
            </div>
            <AssistantTurn
                task={task}
                events={events}
                onTask={onTask}
            />
        </div>
    )
})

/** The routine a conversation is the thread of (its name), or null for the owner's own conversations. */
const routineOf = (conversation: Conversation | null): string | null =>
    conversation?.channel === 'web' && conversation.external_id?.startsWith('schedule:')
        ? conversation.external_id.slice('schedule:'.length)
        : null

/** "as publisher · opus": who a routine's run ran as and on what, for the thread's head. */
const runsAs = (task: Task): string => {
    const model = task.provider ? `${task.provider}:${task.model ?? 'default'}` : (task.model ?? 'factory model')
    return task.agent ? `as ${task.agent} · ${model}` : model
}
