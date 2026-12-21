import fs from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CatalogEntry } from '../../files/catalog.js'
import type { Conversation } from '../../store/index.js'
import { createTestApp, json, type TestApp } from '../../test/app.js'

/** Smoke tests of the read and file routes in open mode, through the whole middleware stack. */
describe('API routes (open mode)', () => {
    let t: TestApp

    beforeEach(() => {
        t = createTestApp()
    })

    afterEach(async () => {
        vi.useRealTimers()
        await t.cleanup()
    })

    const put = (url: string, body: unknown) => t.request(url, json(body, { method: 'PUT' }))

    describe('sandboxes', () => {
        it('reports local mode without asking sbx, and the status carries it', async () => {
            const res = await t.request('/api/sandboxes')
            expect(res.status).toBe(200)
            expect(await res.json()).toMatchObject({
                mode: 'local',
                ok: null,
                sandboxes: [],
                approvals: [],
                previews: []
            })
            const status = (await (await t.request('/api/status')).json()) as { sandboxes: object; mcp: object }
            expect(status.sandboxes).toMatchObject({ mode: 'local', total: 0, previews: [] })
            expect(status.mcp).toMatchObject({ total: 0, connected: 0, needs_auth: [], failed: [] })
        })

        it("shows a project's sandbox name and preview, and 404 for an unknown project", async () => {
            t.ctx.catalog.save('projects', 'shop', { frontmatter: {}, body: '' })
            const res = await t.request('/api/sandboxes/projects/shop')
            expect(await res.json()).toMatchObject({ mode: 'local', name: 'pf-shop', sandbox: null, preview: null })
            expect((await t.request('/api/sandboxes/projects/nope')).status).toBe(404)
            expect((await t.request('/api/sandboxes/probe/reset', json({}))).status).toBe(400)
        })

        it('refuses an approval answer that is not a boolean, and one that is not pending', async () => {
            expect((await t.request('/api/sandboxes/approvals/x', json({ allow: 'yes' }))).status).toBe(400)
            expect((await t.request('/api/sandboxes/approvals/x', json({ allow: true }))).status).toBe(409)
        })
    })

    describe('skill files', () => {
        it('lists, reads, writes and removes the files next to SKILL.md, never outside the skill', async () => {
            t.ctx.catalog.save('skills', 'stats', { frontmatter: { description: 'x' }, body: 'y' })
            const dir = path.dirname(t.ctx.catalog.fileFor('skills', 'stats'))
            fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
            fs.writeFileSync(path.join(dir, 'scripts', 'old.sh'), 'echo old\n')
            fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 3]))
            fs.writeFileSync(path.join(dir, '.hidden'), 'x')
            const list = (await (await t.request('/api/skills/stats/files')).json()) as Array<Record<string, unknown>>
            expect(list).toMatchObject([
                { path: 'blob.bin', size: 4, text: false, exec: false },
                { path: 'scripts/old.sh', size: 9, text: true }
            ])
            const saved = await put('/api/skills/stats/files/scripts/stats.sh', { text: '#!/bin/bash\necho 42\n' })
            expect(saved.status).toBe(200)
            expect(fs.statSync(path.join(dir, 'scripts', 'stats.sh')).mode & 0o111).toBeTruthy()
            const read = (await (await t.request('/api/skills/stats/files/scripts/stats.sh')).json()) as {
                text: string
            }
            expect(read.text).toBe('#!/bin/bash\necho 42\n')
            expect((await t.request('/api/skills/stats/files/blob.bin')).status).toBe(400)
            expect((await t.request('/api/skills/stats/files/..%2F..%2Fagents%2Fx.md')).status).toBe(400)
            expect((await put('/api/skills/stats/files/SKILL.md', { text: 'no' })).status).toBe(400)
            expect((await t.request('/api/skills/nope/files')).status).toBe(404)
            const gone = await t.request('/api/skills/stats/files/scripts/old.sh', { method: 'DELETE' })
            expect(gone.status).toBe(204)
            expect(fs.existsSync(path.join(dir, 'scripts', 'old.sh'))).toBe(false)
        })
    })

    describe('GET /api/status', () => {
        it('reports the version, the stats and the environment', async () => {
            const res = await t.request('/api/status')
            expect(res.status).toBe(200)
            const body = (await res.json()) as Record<string, unknown>
            expect(body.version).toMatch(/^\d+\.\d+\.\d+/)
            expect(body.stats).toMatchObject({
                queued: 0,
                running: 0,
                chat_unread: 0,
                chat_needs_reply: 0,
                chat_active: 0,
                routines: { total: 0, on: 0, invalid: 0, failing: [], missed: [], next: null }
            })
            expect(body).toMatchObject({
                running: [],
                limits: null,
                claude: { version: '0.0.0 (Claude Code, fake)', model: 'sonnet', login: 'none', logged_in: false },
                telegram: { enabled: false, allowed_user_ids: [] },
                paths: { data: t.dataRoot },
                workspaces: []
            })
        })

        it('lists every backend with its tokens, a removed provider included', async () => {
            t.ctx.providers.save('gpu', { url: 'http://127.0.0.1:1', models: ['small'], concurrency: 1 })
            const conversation = t.ctx.tasks.newConversation('web', null, null, null)
            for (const provider of ['gpu', 'gone']) {
                const task = t.ctx.store.createTask(conversation.id, 'web', 'x', null, null, null, null, provider)
                t.ctx.store.updateTask(task.id, { status: 'done', input_tokens: 10 })
            }
            const body = (await (await t.request('/api/status')).json()) as {
                models: { subscription: object; providers: object[]; removed: object[] }
            }
            expect(body.models.subscription).toMatchObject({ model: 'sonnet', tokens_total: 0 })
            expect(body.models.providers).toEqual([
                expect.objectContaining({ name: 'gpu', model: 'small', concurrency: 1, running: 0, tokens_total: 10 })
            ])
            expect(body.models.removed).toEqual([{ name: 'gone', tokens_today: 10, tokens_total: 10 }])
        })

        it('sums tokens per day and model family, a provider apart, cache reads left out', async () => {
            vi.useFakeTimers({ toFake: ['Date'] })
            t.ctx.providers.save('gpu', { url: 'http://127.0.0.1:1', models: ['small'], concurrency: 1 })
            const conversation = t.ctx.tasks.newConversation('web', null, null, null)
            // The task's own model must not decide the series: a sub-agent's calls run on another.
            const sub = t.ctx.store.createTask(conversation.id, 'web', 'x', null, null, 'sonnet')
            const box = t.ctx.store.createTask(conversation.id, 'web', 'y', null, null, null, null, 'gpu')
            const call = (task: string, model: string, tokens: number, cacheReadTokens = 0) =>
                t.ctx.store.addEvent(task, 'llm', { model, tokens: tokens + cacheReadTokens, cacheReadTokens })
            vi.setSystemTime(new Date('2026-10-05T12:00:00.000Z'))
            call(sub.id, 'claude-opus-4-7', 100, 5000)
            vi.setSystemTime(new Date('2026-10-06T09:00:00.000Z'))
            call(sub.id, 'claude-sonnet-4-6', 40)
            call(sub.id, 'claude-sonnet-4-6', 2)
            call(sub.id, 'claude-haiku-4-5', 3)
            call(box.id, 'small', 7)
            vi.setSystemTime(new Date('2026-10-06T10:00:00.000Z'))
            const body = (await (await t.request('/api/usage/daily?days=7')).json()) as {
                days: string[]
                series: Array<{ key: string; label: string; slot: number; values: number[]; total: number }>
            }
            expect(body.days).toHaveLength(7)
            expect(body.days.slice(-2)).toEqual(['2026-10-05', '2026-10-06'])
            expect(body.series.map((s) => [s.key, s.slot, s.values.slice(-2), s.total])).toEqual([
                ['claude:sonnet', 1, [0, 42], 42],
                ['claude:opus', 2, [100, 0], 100],
                ['claude:haiku', 3, [0, 3], 3],
                ['provider:gpu', 5, [0, 7], 7]
            ])
            // Anything but the offered ranges is a month.
            const month = (await (await t.request('/api/usage/daily?days=1000')).json()) as { days: string[] }
            expect(month.days).toHaveLength(30)
        })

        it('counts routine files and names the next firing', async () => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date('2026-10-06T10:00:00.000Z'))
            t.ctx.catalog.save('routines', 'nightly', {
                frontmatter: { cron: '0 9 * * *', enabled: true },
                body: 'Look around.'
            })
            const body = (await (await t.request('/api/status')).json()) as {
                stats: { routines: { total: number; next: { name: string; at: string } | null } }
            }
            expect(body.stats.routines.total).toBe(1)
            expect(body.stats.routines.next).toEqual({ name: 'nightly', at: '2026-10-07T09:00:00.000Z' })
        })

        it('lists the workspaces with their git state', async () => {
            fs.mkdirSync(path.join(t.ctx.config.paths.workspacesRoot, 'repo', '.git'), { recursive: true })
            fs.mkdirSync(path.join(t.ctx.config.paths.workspacesRoot, 'plain'))
            fs.mkdirSync(path.join(t.ctx.config.paths.workspacesRoot, '.hidden'))
            const body = (await (await t.request('/api/status')).json()) as { workspaces: unknown[] }
            expect(body.workspaces).toEqual(
                expect.arrayContaining([
                    { name: 'repo', git: true },
                    { name: 'plain', git: false }
                ])
            )
            expect(body.workspaces).toHaveLength(2)
        })
    })

    describe('GET /api/tasks/:id', () => {
        it('sends every event, or with ?after only the newer ones (the task page polls so)', async () => {
            const conversation = t.ctx.tasks.newConversation('web', null, null, null)
            const task = t.ctx.store.createTask(conversation.id, 'web', 'x')
            const ids = ['one', 'two', 'three'].map((text) => t.ctx.store.addEvent(task.id, 'text', { text }).id)
            const events = async (query = '') =>
                ((await (await t.request(`/api/tasks/${task.id}${query}`)).json()) as { events: Array<{ id: number }> })
                    .events
            expect((await events()).map((e) => e.id)).toEqual(ids)
            expect((await events(`?after=${ids[0]}`)).map((e) => e.id)).toEqual(ids.slice(1))
            expect(await events(`?after=${ids[2]}`)).toEqual([])
            expect(await events('?after=junk')).toHaveLength(3)
        })
    })

    describe('conversations', () => {
        const create = async (body: unknown = {}) => {
            const res = await t.request('/api/conversations', json(body))
            expect(res.status).toBe(201)
            return (await res.json()) as Conversation
        }

        it('creates, lists, reads and deletes a conversation', async () => {
            const created = await create({ title: 'First' })
            expect(created).toMatchObject({ channel: 'web', title: 'First', project: null, unread: false })

            const list = (await (await t.request('/api/conversations')).json()) as Conversation[]
            expect(list.map((c) => c.id)).toEqual([created.id])

            const read = await t.request(`/api/conversations/${created.id}`)
            expect(await read.json()).toMatchObject({ id: created.id, tasks: [], events: [], has_more: false })

            const del = await t.request(`/api/conversations/${created.id}`, { method: 'DELETE' })
            expect(del.status).toBe(204)
            expect((await t.request(`/api/conversations/${created.id}`)).status).toBe(404)
            expect(await (await t.request('/api/conversations')).json()).toEqual([])
        })

        it('binds a new conversation to a project whose checkout exists', async () => {
            fs.mkdirSync(path.join(t.ctx.config.paths.workspacesRoot, 'demo'))
            t.ctx.catalog.save('projects', 'demo', { frontmatter: {}, body: '' })
            expect(await create({ project: 'demo' })).toMatchObject({ project: 'demo' })
        })

        it.each([
            [{ project: 'nowhere' }, /unknown project/],
            [{ title: 5 }, /must be strings/]
        ])('refuses %j with 400', async (body, error) => {
            const res = await t.request('/api/conversations', json(body))
            expect(res.status).toBe(400)
            expect(((await res.json()) as { error: string }).error).toMatch(error)
        })

        it('refuses to delete a conversation with a queued task', async () => {
            const created = await create()
            t.ctx.store.createTask(created.id, 'web', 'pending')
            const res = await t.request(`/api/conversations/${created.id}`, { method: 'DELETE' })
            expect(res.status).toBe(409)
        })

        it("keeps a routine's thread a log: no project, model or message of the owner's", async () => {
            const thread = t.ctx.store.createConversation('web', 'schedule:nightly', '⏱ nightly')
            const project = await t.request(
                `/api/conversations/${thread.id}`,
                json({ project: null }, { method: 'PATCH' })
            )
            expect(project.status).toBe(409)
            expect(((await project.json()) as { error: string }).error).toMatch(/routine "nightly".*Project/)
            const model = await t.request(
                `/api/conversations/${thread.id}/model`,
                json({ provider: null, model: 'opus' }, { method: 'PUT' })
            )
            expect(model.status).toBe(409)
            expect(((await model.json()) as { error: string }).error).toMatch(/routine "nightly".*Model/)
            const message = await t.request(`/api/conversations/${thread.id}/messages`, json({ prompt: 'and now?' }))
            expect(message.status).toBe(409)
            expect(((await message.json()) as { error: string }).error).toMatch(/Run now/)
            expect(t.ctx.store.listTasks({ conversationId: thread.id })).toEqual([])
            // The owner's own conversation still takes all three.
            const own = await create()
            expect(
                (await t.request(`/api/conversations/${own.id}`, json({ project: null }, { method: 'PATCH' }))).status
            ).toBe(200)
            expect(
                (await t.request(`/api/conversations/${own.id}/model`, json({ model: 'opus' }, { method: 'PUT' })))
                    .status
            ).toBe(200)
        })

        it('pages the list with before + before_id', async () => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date('2026-10-06T10:00:00.000Z'))
            const ids = [await create(), await create(), await create()]
                .map((c) => c.id)
                .sort()
                .reverse()
            const first = (await (await t.request('/api/conversations?limit=2')).json()) as Conversation[]
            const last = first[first.length - 1]
            const second = (await (
                await t.request(
                    `/api/conversations?limit=2&before=${encodeURIComponent(last.updated_at)}&before_id=${last.id}`
                )
            ).json()) as Conversation[]
            expect([...first, ...second].map((c) => c.id)).toEqual(ids)
        })

        it('marks a conversation read', async () => {
            const created = await create()
            const task = t.ctx.store.createTask(created.id, 'web', 'x')
            t.ctx.store.updateTask(task.id, { status: 'done', finished_at: new Date(Date.now() - 1000).toISOString() })
            expect(t.ctx.store.getConversation(created.id)?.unread).toBe(true)
            const res = await t.request(`/api/conversations/${created.id}/read`, { method: 'POST' })
            expect(res.status).toBe(204)
            expect(t.ctx.store.getConversation(created.id)?.unread).toBe(false)
        })
    })

    describe('agent files', () => {
        it('creates, reads and lists an agent file', async () => {
            const res = await put('/api/agents/reviewer?create=1', {
                frontmatter: { description: 'Reviews code', model: 'sonnet' },
                body: 'You review.\n'
            })
            expect(res.status).toBe(201)
            const entry = (await res.json()) as CatalogEntry
            expect(entry).toMatchObject({
                kind: 'agents',
                name: 'reviewer',
                frontmatter: { description: 'Reviews code', model: 'sonnet', name: 'reviewer' }
            })
            // The file keeps a blank line after the frontmatter, which comes back at the start of the body.
            expect(entry.body.trim()).toBe('You review.')
            expect(fs.readFileSync(entry.path, 'utf8')).toMatch(/^---\n/)

            const read = (await (await t.request('/api/agents/reviewer')).json()) as CatalogEntry
            expect(read).toMatchObject({ name: 'reviewer', updated_at: entry.updated_at })
            const list = (await (await t.request('/api/agents')).json()) as CatalogEntry[]
            expect(list.map((e) => e.name)).toEqual(['reviewer'])
        })

        it('updates with the version it opened, and refuses a stale one with 409', async () => {
            const entry = (await (
                await put('/api/agents/reviewer', { frontmatter: {}, body: 'v1' })
            ).json()) as CatalogEntry
            const ok = await put('/api/agents/reviewer', { frontmatter: {}, body: 'v2', updated_at: entry.updated_at })
            expect(ok.status).toBe(200)

            // The agent edits the file on disk meanwhile.
            fs.utimesSync(entry.path, new Date(), new Date(Date.now() + 5000))
            const stale = await put('/api/agents/reviewer', {
                frontmatter: {},
                body: 'v3',
                updated_at: entry.updated_at
            })
            expect(stale.status).toBe(409)
            expect(await stale.json()).toMatchObject({ changed: true })
            expect(t.ctx.catalog.get('agents', 'reviewer').body.trim()).toBe('v2')
        })

        it('refuses ?create=1 for a file that exists', async () => {
            await put('/api/agents/reviewer', { frontmatter: {}, body: '' })
            const res = await put('/api/agents/reviewer?create=1', { frontmatter: {}, body: 'other' })
            expect(res.status).toBe(409)
        })

        it('refuses to save over invalid frontmatter on disk', async () => {
            const file = t.ctx.catalog.fileFor('agents', 'broken')
            fs.mkdirSync(path.dirname(file), { recursive: true })
            const original = '---\nname: [unclosed\n---\nBody\n'
            fs.writeFileSync(file, original)
            const read = (await (await t.request('/api/agents/broken')).json()) as CatalogEntry
            expect(read.frontmatter_error).toBeTruthy()
            const res = await put('/api/agents/broken', { frontmatter: { description: 'x' }, body: 'Body' })
            expect(res.status).toBe(409)
            expect(((await res.json()) as { error: string }).error).toMatch(/invalid YAML frontmatter/)
            expect(fs.readFileSync(file, 'utf8')).toBe(original)
        })

        it.each([
            [{ frontmatter: [] }, /frontmatter must be an object/],
            [{ frontmatter: 'x' }, /frontmatter must be an object/],
            [{ body: 5 }, /body must be a string/]
        ])('refuses the body %j with 400', async (body, error) => {
            const res = await put('/api/agents/reviewer', body)
            expect(res.status).toBe(400)
            expect(((await res.json()) as { error: string }).error).toMatch(error)
        })

        it.each(['%2E%2E%2Fsecrets', '..%2F..%2Fetc%2Fpasswd', '.hidden', 'a%20b', '-dash'])(
            'refuses the name %s with 400',
            async (name) => {
                const res = await put(`/api/agents/${name}`, { frontmatter: {}, body: 'x' })
                expect(res.status).toBe(400)
                expect(((await res.json()) as { error: string }).error).toMatch(/Invalid agents name/)
                expect((await t.request(`/api/agents/${name}`)).status).toBe(400)
            }
        )

        it('answers 404 for a missing file, and deletes one that exists', async () => {
            expect((await t.request('/api/agents/ghost')).status).toBe(404)
            expect((await t.request('/api/agents/ghost', { method: 'DELETE' })).status).toBe(404)
            await put('/api/agents/reviewer', { frontmatter: {}, body: '' })
            expect((await t.request('/api/agents/reviewer', { method: 'DELETE' })).status).toBe(204)
            expect(t.ctx.catalog.exists('agents', 'reviewer')).toBe(false)
        })
    })

    describe('GET /api/routines/cron', () => {
        it('reads a valid expression back with the next firing', async () => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date('2026-10-06T10:00:00.000Z'))
            const res = await t.request(`/api/routines/cron?expr=${encodeURIComponent('*/15 * * * *')}`)
            expect(await res.json()).toEqual({
                ok: true,
                text: expect.stringContaining('every 15 min') as string,
                next: '2026-10-06T10:15:00.000Z',
                tz: 'UTC'
            })
        })

        it('reads the next firing in the given zone', async () => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date('2026-10-06T10:00:00.000Z'))
            const res = await t.request(
                `/api/routines/cron?expr=${encodeURIComponent('0 9 * * *')}&tz=${encodeURIComponent('Europe/Warsaw')}`
            )
            // 09:00 in Warsaw (UTC+2 in October) has passed at 12:00 local: tomorrow 07:00 UTC.
            expect(await res.json()).toMatchObject({ ok: true, next: '2026-10-07T07:00:00.000Z', tz: 'Europe/Warsaw' })
        })

        it.each([
            ['', { ok: false, error: 'empty' }],
            ['61 * * * *', { ok: false }],
            ['not cron', { ok: false }]
        ])('reports %j as not ok', async (expr, expected) => {
            const res = await t.request(`/api/routines/cron?expr=${encodeURIComponent(expr)}`)
            expect(res.status).toBe(200)
            expect(await res.json()).toMatchObject(expected)
        })

        it('reports an unknown time zone', async () => {
            const res = await t.request('/api/routines/cron?expr=*+*+*+*+*&tz=Mars/Olympus')
            expect(await res.json()).toMatchObject({ ok: false, error: 'unknown time zone "Mars/Olympus"' })
        })

        it('is not taken for a routine file name', async () => {
            const res = await t.request('/api/routines/status')
            expect(res.status).toBe(200)
            expect(await res.json()).toEqual([])
        })
    })
})
