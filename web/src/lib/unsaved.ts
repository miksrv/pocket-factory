import { type SyntheticEvent, useEffect, useRef } from 'react'
import { useBlocker, useNavigate } from 'react-router-dom'

import { type ConfirmOptions, useConfirm } from '../components/Modal'

/**
 * "A form on screen has unsaved edits": every form with edits holds a mark here (an editor and a file
 * open in a window can both have them). The sidebar and other navigation ask before leaving, so do the
 * browser's back button (`LeaveBlocker`) and closing the tab. A module-level set, not context: the
 * sidebar renders outside every page and must not re-render on each keystroke.
 */
const marks = new Set<object>()

/** Marks the calling form as unsaved while `dirty`; the mark goes when it is clean or unmounts. */
export function useUnsaved(dirty: boolean) {
    const mark = useRef({})
    useEffect(() => {
        const own = mark.current
        if (dirty) marks.add(own)
        else marks.delete(own)
        return () => void marks.delete(own)
    }, [dirty])
}

export const isUnsaved = () => marks.size > 0

/** Closing or reloading the tab with edits gets the browser's own "leave the site?" question. */
export function guardUnload() {
    window.addEventListener('beforeunload', (e) => {
        if (isUnsaved()) e.preventDefault()
    })
}

const DISCARD: ConfirmOptions = {
    title: 'Discard unsaved changes?',
    message: 'The form has edits that are not saved. Leaving the page drops them.',
    action: 'Discard',
    danger: true,
    icon: 'warning'
}

/**
 * A navigation the reader already agreed to, or one that loses nothing (after a save or a delete,
 * before the form's own mark has gone): the blocker lets it through without asking.
 */
let agreed = false
export const proceed = (go: () => void) => {
    agreed = true
    go()
    setTimeout(() => (agreed = false), 0)
}

/**
 * Navigation that respects the marks. `leave(go)` runs `go` at once when
 * nothing is unsaved, otherwise after the reader agrees to discard. `guard(to)`
 * is the onClick of a link to `to`: a clean click goes through, a dirty one is
 * stopped, asked about, and then navigated by hand.
 */
export function useLeaveGuard() {
    const confirm = useConfirm()
    const navigate = useNavigate()
    const leave = (go: () => void) => {
        if (!isUnsaved()) go()
        else void confirm(DISCARD).then((ok) => ok && proceed(go))
    }
    const guard = (to: string) => (e: SyntheticEvent) => {
        if (!isUnsaved()) return
        e.preventDefault()
        leave(() => navigate(to))
    }
    return { leave, guard }
}

/**
 * Every other way off a page with edits (the browser's back and forward, a link no guard covers) is
 * held and asked about. Needs the data router (`main.tsx`); the tests' MemoryRouter renders without it.
 */
export function LeaveBlocker() {
    const confirm = useConfirm()
    const blocker = useBlocker(
        ({ currentLocation, nextLocation }) =>
            !agreed && isUnsaved() && currentLocation.pathname !== nextLocation.pathname
    )
    useEffect(() => {
        if (blocker.state !== 'blocked') return
        void confirm(DISCARD).then((ok) => (ok ? blocker.proceed() : blocker.reset()))
    }, [blocker, confirm])
    return null
}
