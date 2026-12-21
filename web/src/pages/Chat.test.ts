import { describe, expect, it } from 'vitest'

import type { TaskEvent } from '../lib/api'
import { groupByTask } from './Chat'

const event = (id: number, task: string): TaskEvent => ({
    id,
    task_id: task,
    ts: '',
    type: 'text',
    payload: { text: String(id) },
    agent: null,
    parent_tool_use_id: null
})

describe('groupByTask', () => {
    it("keeps a task's array when its events did not change, so its turn is not redrawn", () => {
        const first = groupByTask([event(1, 'a'), event(2, 'b')], new Map())
        const second = groupByTask([event(1, 'a'), event(2, 'b'), event(3, 'b')], first)
        expect(second.get('a')).toBe(first.get('a'))
        expect(second.get('b')).not.toBe(first.get('b'))
        expect(second.get('b')?.map((e) => e.id)).toEqual([2, 3])
    })
})
