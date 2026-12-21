import { afterEach, describe, expect, it, vi } from 'vitest'

import { createTestApp, type TestApp } from '../test/app.js'
import { trimPayload } from './index.js'

describe('trimPayload', () => {
    it("cuts a tool's output and its long input strings to their head, and keeps the short ones", () => {
        const long = 'x'.repeat(5000)
        const used = trimPayload('tool_use', { name: 'Write', id: 't', input: { file_path: '/a/b.md', content: long } })
        expect(used.input).toEqual({
            file_path: '/a/b.md',
            content: `${'x'.repeat(300)}… (trimmed: older than AUDIT_KEEP_DAYS)`
        })
        expect(trimPayload('tool_result', { toolUseId: 't', text: long, isError: false }).text).toHaveLength(
            300 + '… (trimmed: older than AUDIT_KEEP_DAYS)'.length
        )
        expect(trimPayload('llm', { model: 'm', tokens: 5 })).toEqual({ model: 'm', tokens: 5 })
    })
})

describe('Store.trimEvents', () => {
    let t: TestApp
    afterEach(async () => {
        vi.useRealTimers()
        await t.cleanup()
    })

    it('trims only the old tool events, keeps every row, and says how much it saved', () => {
        t = createTestApp()
        const { store } = t.ctx
        const task = store.createTask(store.createConversation('web', null, 'x', null).id, 'web', 'go')
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2026-10-01T00:00:00Z'))
        store.addEvent(task.id, 'tool_use', {
            name: 'Write',
            id: 'a',
            input: { file_path: 'f', content: 'y'.repeat(4000) }
        })
        store.addEvent(task.id, 'llm', { model: 'm', outputTokens: 9 })
        vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
        store.addEvent(task.id, 'tool_result', { toolUseId: 'b', text: 'z'.repeat(4000), isError: false })

        const done = store.trimEvents('2026-11-01T00:00:00Z')
        expect(done.events).toBe(1)
        expect(done.bytes).toBeGreaterThan(3000)
        const events = store.listEvents(task.id)
        expect(events).toHaveLength(3)
        expect((events[0].payload as { input: { content: string } }).input.content).toMatch(/^y{300}… \(trimmed/)
        expect((events[2].payload as { text: string }).text).toHaveLength(4000)
        expect(store.trimEvents('2026-11-01T00:00:00Z').events).toBe(0)
    })
})
