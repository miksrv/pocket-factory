import { createMemoryRouter, Link, Route, RouterProvider, Routes } from 'react-router-dom'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { ConfirmProvider } from '../components/Modal'
import { renderWithProviders } from '../test/render'
import { isUnsaved, LeaveBlocker, useLeaveGuard, useUnsaved } from './unsaved'

function Page({ onLeave, dirty = false }: { onLeave: () => void; dirty?: boolean }) {
    const { leave, guard } = useLeaveGuard()
    useUnsaved(dirty)
    return (
        <>
            <Link
                to='/other'
                onClick={guard('/other')}
            >
                Other page
            </Link>
            <button
                type='button'
                onClick={() => leave(onLeave)}
            >
                Close editor
            </button>
        </>
    )
}

const renderPage = (onLeave = vi.fn(), dirty = false) =>
    renderWithProviders(
        <Routes>
            <Route
                path='/'
                element={
                    <Page
                        onLeave={onLeave}
                        dirty={dirty}
                    />
                }
            />
            <Route
                path='/other'
                element={<h1>Other</h1>}
            />
        </Routes>
    )

describe('unsaved', () => {
    it('holds a mark per form while it has edits, gone when clean or unmounted', () => {
        const Form = ({ dirty }: { dirty: boolean }) => {
            useUnsaved(dirty)
            return null
        }
        expect(isUnsaved()).toBe(false)
        const one = render(<Form dirty />)
        const two = render(<Form dirty />)
        expect(isUnsaved()).toBe(true)
        one.rerender(<Form dirty={false} />)
        expect(isUnsaved()).toBe(true) // the other form still has edits
        two.unmount()
        expect(isUnsaved()).toBe(false)
        one.unmount()
    })

    it('lets a clean form go without asking', async () => {
        const user = userEvent.setup()
        const onLeave = vi.fn()
        renderPage(onLeave)
        await user.click(screen.getByRole('button', { name: 'Close editor' }))
        expect(onLeave).toHaveBeenCalledOnce()
        await user.click(screen.getByRole('link', { name: 'Other page' }))
        expect(screen.getByRole('heading', { name: 'Other' })).toBeInTheDocument()
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('asks before a link drops unsaved edits and stays on Cancel', async () => {
        const user = userEvent.setup()
        renderPage(vi.fn(), true)
        await user.click(screen.getByRole('link', { name: 'Other page' }))
        const dialog = screen.getByRole('dialog', { name: 'Discard unsaved changes?' })
        expect(dialog).toHaveAccessibleDescription(/edits that are not saved/)
        await user.click(screen.getByRole('button', { name: 'Cancel' }))
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(screen.getByRole('link', { name: 'Other page' })).toBeInTheDocument()
    })

    it('navigates once the reader agrees to discard', async () => {
        const user = userEvent.setup()
        renderPage(vi.fn(), true)
        await user.click(screen.getByRole('link', { name: 'Other page' }))
        await user.click(screen.getByRole('button', { name: 'Discard' }))
        expect(await screen.findByRole('heading', { name: 'Other' })).toBeInTheDocument()
    })

    it('runs a guarded action after the discard', async () => {
        const user = userEvent.setup()
        const onLeave = vi.fn()
        renderPage(onLeave, true)
        await user.click(screen.getByRole('button', { name: 'Close editor' }))
        expect(onLeave).not.toHaveBeenCalled()
        await user.click(screen.getByRole('button', { name: 'Discard' }))
        await vi.waitFor(() => expect(onLeave).toHaveBeenCalledOnce())
    })

    describe('LeaveBlocker (the data router of main.tsx)', () => {
        const mount = () => {
            const router = createMemoryRouter(
                [
                    {
                        path: '*',
                        element: (
                            <ConfirmProvider>
                                <LeaveBlocker />
                                <Routes>
                                    <Route
                                        path='/'
                                        element={<h1>List</h1>}
                                    />
                                    <Route
                                        path='/edit'
                                        element={
                                            <Page
                                                onLeave={vi.fn()}
                                                dirty
                                            />
                                        }
                                    />
                                    <Route
                                        path='/other'
                                        element={<h1>Other</h1>}
                                    />
                                </Routes>
                            </ConfirmProvider>
                        )
                    }
                ],
                { initialEntries: ['/', '/edit'], initialIndex: 1 }
            )
            render(<RouterProvider router={router} />)
            return router
        }

        it("holds the browser's back button while a form has edits, and goes on Discard", async () => {
            const user = userEvent.setup()
            const router = mount()
            await act(() => router.navigate(-1))
            expect(screen.getByRole('dialog', { name: 'Discard unsaved changes?' })).toBeInTheDocument()
            await user.click(screen.getByRole('button', { name: 'Cancel' }))
            expect(router.state.location.pathname).toBe('/edit')
            await act(() => router.navigate(-1))
            await user.click(screen.getByRole('button', { name: 'Discard' }))
            expect(await screen.findByRole('heading', { name: 'List' })).toBeInTheDocument()
        })

        it('asks once for a guarded link, not again at the blocker', async () => {
            const user = userEvent.setup()
            mount()
            await user.click(screen.getByRole('link', { name: 'Other page' }))
            await user.click(screen.getByRole('button', { name: 'Discard' }))
            expect(await screen.findByRole('heading', { name: 'Other' })).toBeInTheDocument()
            expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument()
        })
    })
})
