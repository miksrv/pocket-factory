import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'

import { App } from './App'
import { trackActivity } from './lib/activity'
import { guardUnload, LeaveBlocker } from './lib/unsaved'

import './styles.css'

trackActivity()
guardUnload()

// A data router, so the browser's back button can be held while a form has edits (`LeaveBlocker`).
// One splat route: the app's own <Routes> do the routing as before.
const router = createBrowserRouter([
    {
        path: '*',
        element: (
            <App>
                <LeaveBlocker />
            </App>
        )
    }
])

createRoot(document.getElementById('root')!).render(
    <StrictMode>
        <RouterProvider router={router} />
    </StrictMode>
)
