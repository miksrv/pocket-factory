import { useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'

import { AskForm } from '../components/Ask'
import { SentAttachments } from '../components/Attachments'
import { Changes } from '../components/Changes'
import { EventFeed } from '../components/EventFeed'
import { LoadMore } from '../components/LoadMore'
import { Empty, ErrorBox, FilterSelect, PageHead, Stat, StatusBadge, StopButton, Tabs } from '../components/ui'
import { api, fmt, taskDuration, type TaskEvent, type TaskStatus, taskTitle, taskTokens } from '../lib/api'
import { useAsync } from '../lib/useAsync'
import { useNow } from '../lib/useNow'
import { usePaged } from '../lib/usePaged'

const FILTERS = (['all', 'running', 'queued', 'done', 'failed', 'cancelled'] as const).map((value) => ({
    value,
    label: value
}))
const PAGE = 50

export function TasksPage() {
    const [filter, setFilter] = useState<TaskStatus | 'all'>('all')
    const [project, setProject] = useState('')
    const projects = useAsync(() => api.taskProjects(), [], 30_000)
    const tasks = usePaged(
        (before) =>
            api.tasks({
                status: filter === 'all' ? undefined : filter,
                project: project || undefined,
                before,
                limit: PAGE
            }),
        {
            key: (t) => t.id,
            cursor: (t) => t.created_at,
            pageSize: PAGE,
            deps: [filter, project],
            pollMs: 5_000
        }
    )
    const now = useNow(
        1000,
        tasks.items.some((t) => t.status === 'running')
    )

    return (
        <div className='page fill'>
            <PageHead
                title='Tasks'
                sub='Every task from every channel — Telegram, web, routines.'
            />
            <ErrorBox error={tasks.error} />
            <div className='card pad0'>
                <div className='audit-bar'>
                    <Tabs
                        items={FILTERS}
                        value={filter}
                        onChange={setFilter}
                    />
                    <FilterSelect
                        label='Project'
                        all='all projects'
                        value={project}
                        onChange={setProject}
                        options={projects.data ?? []}
                    />
                </div>
                <div className='card-scroll'>
                    {tasks.items.length ? (
                        <table>
                            <thead>
                                <tr>
                                    <th>Status</th>
                                    <th>Task</th>
                                    <th>Project</th>
                                    <th>Source</th>
                                    <th>Turns</th>
                                    <th>Tokens</th>
                                    <th>Window</th>
                                    <th>Time</th>
                                    <th>Created</th>
                                    <th />
                                </tr>
                            </thead>
                            <tbody>
                                {tasks.items.map((task) => (
                                    <tr key={task.id}>
                                        <td>
                                            <StatusBadge status={task.status} />
                                        </td>
                                        <td className='col-main'>
                                            <Link
                                                to={`/tasks/${task.id}`}
                                                title={task.prompt.slice(0, 300)}
                                            >
                                                {taskTitle(task)}
                                            </Link>
                                            {task.error && task.status === 'failed' && (
                                                <div className='error small'>{task.error.slice(0, 160)}</div>
                                            )}
                                        </td>
                                        <td>
                                            {task.project ? (
                                                <span className='badge plain'>{task.project}</span>
                                            ) : (
                                                <span className='dim'>—</span>
                                            )}
                                        </td>
                                        <td>
                                            {task.schedule ? (
                                                <Link
                                                    to={`/routines/${task.schedule}`}
                                                    className='badge plain'
                                                    title='Queued by this routine'
                                                >
                                                    ⏱ {task.schedule}
                                                </Link>
                                            ) : task.parent_id ? (
                                                <Link
                                                    to={`/tasks/${task.parent_id}`}
                                                    className='badge plain'
                                                    title='Delegated by this task'
                                                >
                                                    ↳ {task.agent}
                                                </Link>
                                            ) : (
                                                <span className='badge plain'>{task.source}</span>
                                            )}
                                        </td>
                                        <td>{task.num_turns}</td>
                                        <td className='nowrap'>{fmt.tokens(taskTokens(task))}</td>
                                        <td className='dim nowrap'>
                                            {task.provider
                                                ? `${task.provider}${task.model ? `:${task.model}` : ''}`
                                                : (fmt.windowDelta(task.window_5h_delta) ?? '—')}
                                        </td>
                                        <td className='nowrap'>{fmt.duration(taskDuration(task, now))}</td>
                                        <td className='dim nowrap'>{fmt.ago(task.created_at)}</td>
                                        <td>
                                            {(task.status === 'running' || task.status === 'queued') && (
                                                <StopButton
                                                    taskId={task.id}
                                                    size='sm'
                                                    onStopped={tasks.reload}
                                                />
                                            )}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    ) : (
                        <Empty>{tasks.loading ? 'Loading…' : 'No tasks.'}</Empty>
                    )}
                    <LoadMore
                        hasMore={tasks.hasMore}
                        loading={tasks.loading}
                        onMore={tasks.loadMore}
                        shown={tasks.items.length}
                        noun='tasks'
                    />
                </div>
            </div>
        </div>
    )
}

export function TaskPage() {
    const { id = '' } = useParams()
    // Poll while the task can still change; a finished task is read once.
    const [live, setLive] = useState(true)
    // Events are only ever added: a poll asks for the ones after the last it has and appends them.
    const seen = useRef<{ id: string; events: TaskEvent[] }>({ id: '', events: [] })
    const task = useAsync(
        async () => {
            const have = () => (seen.current.id === id ? seen.current.events : [])
            const next = await api.task(id, have().at(-1)?.id ?? 0)
            // A poll and a reload may ask from the same event: append only what is newer than what landed meanwhile.
            const now = have()
            const top = now.at(-1)?.id ?? 0
            const events = [...now, ...next.events.filter((e) => e.id > top)]
            seen.current = { id, events }
            return { ...next, events }
        },
        [id],
        live ? 3_000 : undefined
    )
    const t = task.data
    const active = t?.status === 'running' || t?.status === 'queued'
    useEffect(() => setLive(!t || active), [t, active])
    const now = useNow(1000, t?.status === 'running')

    // A transient poll error must not replace the task on screen: it shows above it.
    if (task.error && !t)
        return (
            <div className='page'>
                <ErrorBox error={task.error} />
            </div>
        )
    if (!t) return <div className='page dim'>Loading…</div>

    return (
        <div className='page'>
            <ErrorBox error={task.error} />
            <PageHead
                title='Task'
                sub={
                    <span className='row wrap'>
                        <StatusBadge status={t.status} />
                        {t.project && <span className='badge plain'>{t.project}</span>}
                        <span className='dim'>{t.source}</span>
                        <span className='dim'>{fmt.when(t.created_at)}</span>
                        {t.parent_id ? (
                            <Link to={`/tasks/${t.parent_id}`}>delegated by this task</Link>
                        ) : (
                            t.conversation && <Link to={`/chat/${t.conversation_id}`}>open conversation</Link>
                        )}
                        {t.session_id && <Link to={`/sessions/${t.session_id}`}>transcript</Link>}
                    </span>
                }
            >
                {(t.status === 'running' || t.status === 'queued') && (
                    <StopButton
                        taskId={t.id}
                        onStopped={task.reload}
                    />
                )}
            </PageHead>

            <div
                className='cards'
                style={{ marginBottom: 16 }}
            >
                <Stat
                    card
                    label='Turns'
                    value={t.num_turns}
                />
                <Stat
                    card
                    label='Duration'
                    value={fmt.duration(taskDuration(t, now))}
                />
                <Stat
                    card
                    label='Tokens'
                    value={fmt.tokens(taskTokens(t))}
                    sub={`${fmt.tokens(t.input_tokens)} in · ${fmt.tokens(t.output_tokens)} out · ${fmt.tokens(t.cache_read_tokens)} cache read · ${fmt.tokens(t.cache_creation_tokens)} cache write`}
                />
                {t.provider ? (
                    <Stat
                        card
                        label='Provider'
                        value={t.provider}
                        sub={`${t.model ?? 'default model'}${t.agent ? ` · as ${t.agent}` : ''} · no subscription window`}
                    />
                ) : (
                    <Stat
                        card
                        label='5-hour window'
                        value={fmt.windowDelta(t.window_5h_delta) ?? '—'}
                        sub={
                            t.window_5h_delta === null
                                ? 'not reported by the CLI'
                                : 'share of the window this task consumed'
                        }
                    />
                )}
            </div>

            <Changes
                task={t}
                onChanged={task.reload}
            />

            {t.children.length > 0 && (
                <>
                    <h2>Delegated</h2>
                    <div className='card'>
                        {t.children.map((c) => (
                            <div
                                key={c.id}
                                className='row wrap'
                            >
                                <StatusBadge status={c.status} />
                                <Link to={`/tasks/${c.id}`}>{c.agent}</Link>
                                <span className='dim'>
                                    {c.provider
                                        ? `${c.provider}${c.model ? `:${c.model}` : ''}`
                                        : `subscription · ${c.model ?? 'default'}`}{' '}
                                    · {fmt.plural(c.num_turns, 'turn')} · {fmt.tokens(taskTokens(c))} tokens ·{' '}
                                    {fmt.duration(taskDuration(c, now))}
                                </span>
                            </div>
                        ))}
                    </div>
                </>
            )}

            <h2>Prompt</h2>
            <div
                className='card'
                style={{ whiteSpace: 'pre-wrap' }}
            >
                {t.prompt}
                <SentAttachments
                    conversationId={t.conversation_id}
                    attachments={t.attachments}
                    removed={Boolean(t.conversation?.deleted_at)}
                />
            </div>

            {t.status === 'queued' && t.not_before && (
                <div
                    className='card working waiting'
                    style={{ marginTop: 12 }}
                    title={fmt.when(t.not_before)}
                >
                    ⏸ Subscription limit reached. The task continues by itself in {fmt.until(t.not_before)}, in the same
                    session.
                </div>
            )}

            {t.status === 'running' && t.ask && (
                <>
                    <h2>Waiting for you</h2>
                    <AskForm
                        task={t}
                        onAnswered={task.reload}
                    />
                </>
            )}

            <h2>Output</h2>
            <div className='card'>
                <EventFeed
                    events={t.events}
                    finalText={t.status === 'done' ? t.result : null}
                    error={t.status === 'failed' ? t.error : null}
                />
            </div>
        </div>
    )
}
