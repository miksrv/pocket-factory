import { describe, expect, it, vi } from 'vitest'

import { messagesErrorFrame, relay } from './relay.js'

/** A body that sends `chunks`, then fails with `error` (or ends when there is none). */
function upstream(chunks: string[], error?: unknown): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder()
    let i = 0
    return new ReadableStream({
        pull(controller) {
            if (i < chunks.length) controller.enqueue(encoder.encode(chunks[i++]))
            else if (error !== undefined) controller.error(error)
            else controller.close()
        }
    })
}

const read = (stream: ReadableStream<Uint8Array> | null) => new Response(stream).text()

describe('relay', () => {
    it('passes the body on as it is', async () => {
        const onError = vi.fn()
        expect(await read(relay(upstream(['a', 'b']), { clientGone: () => false, onError }))).toBe('ab')
        expect(onError).not.toHaveBeenCalled()
    })

    it('ends quietly when the client went away: no error, no tail', async () => {
        const onError = vi.fn()
        const body = relay(upstream(['a'], 'Client connection prematurely closed.'), {
            clientGone: () => true,
            onError,
            tail: messagesErrorFrame
        })
        expect(await read(body)).toBe('a')
        expect(onError).not.toHaveBeenCalled()
    })

    it('tells a provider that dropped the stream, and ends with the tail instead of a cut', async () => {
        const onError = vi.fn()
        const body = relay(upstream(['a'], new TypeError('terminated')), {
            clientGone: () => false,
            onError,
            tail: messagesErrorFrame
        })
        expect(await read(body)).toBe(`a${messagesErrorFrame('terminated')}`)
        expect(onError).toHaveBeenCalledWith('terminated')
    })

    it('is null for no body', () => {
        expect(relay(null, { clientGone: () => false, onError: vi.fn() })).toBeNull()
    })
})
