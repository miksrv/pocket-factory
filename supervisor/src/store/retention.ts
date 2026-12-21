import { createLogger } from '../logger.js'
import type { Store } from './index.js'

const log = createLogger('db')

const DAY = 24 * 60 * 60_000
/** The first pass waits for the start to settle; then once a day. */
const FIRST_MS = 5 * 60_000

/**
 * The Audit log's detail is trimmed past `keepDays` (`AUDIT_KEEP_DAYS`, 0 = keep everything): once
 * a few minutes after the start and then daily. The rows stay (`Store.trimEvents`); the file gives
 * the space back with a VACUUM when enough of it is free.
 */
export function startAuditRetention(store: Store, keepDays: number): () => void {
    if (keepDays <= 0) return () => undefined
    const pass = () => {
        try {
            const before = new Date(Date.now() - keepDays * DAY).toISOString()
            const { events, bytes } = store.trimEvents(before)
            if (!events) return
            const compacted = store.compactIfSparse()
            log.info(
                `audit: trimmed ${events} event(s) older than ${keepDays} days (${(bytes / 1048576).toFixed(1)} MB)${compacted ? ', file compacted' : ''}`
            )
        } catch (error) {
            log.error('audit retention failed', error)
        }
    }
    const first = setTimeout(pass, FIRST_MS)
    const daily = setInterval(pass, DAY)
    first.unref()
    daily.unref()
    return () => {
        clearTimeout(first)
        clearInterval(daily)
    }
}
