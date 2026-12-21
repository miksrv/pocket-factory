import { fetchError } from '../files/providers.js'

/**
 * An upstream body passed on to the CLI, with its end in our hands. Left to itself, a stream that
 * breaks makes the HTTP server print the bare error on stderr ("Client connection prematurely
 * closed.", "TypeError: terminated"), once per research run, with no scope and no provider. Here:
 * - the CLI went away (`clientGone`): the stream ends quietly, nobody to tell and nothing failed;
 * - the provider dropped the stream mid-answer: `onError` hears why, `tail` may add a last frame
 *   (a Messages `error` event, so the CLI retries rather than reads a cut answer), and it ends.
 */
export function relay(
    body: ReadableStream<Uint8Array> | null,
    options: {
        clientGone: () => boolean
        onError: (message: string) => void
        tail?: (message: string) => string
    }
): ReadableStream<Uint8Array> | null {
    if (!body) return null
    const reader = body.getReader()
    const encoder = new TextEncoder()
    let over = false
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const chunk = await reader.read()
                if (chunk.done) {
                    over = true
                    controller.close()
                } else controller.enqueue(chunk.value)
            } catch (error) {
                if (over) return
                over = true
                if (!options.clientGone()) {
                    const message = fetchError(error)
                    options.onError(message)
                    if (options.tail) controller.enqueue(encoder.encode(options.tail(message)))
                }
                controller.close()
            }
        },
        cancel(reason) {
            over = true
            return reader.cancel(reason).catch(() => undefined)
        }
    })
}

/** A Messages stream's error event: the CLI treats it as an API error and retries. */
export const messagesErrorFrame = (message: string) =>
    `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message } })}\n\n`
