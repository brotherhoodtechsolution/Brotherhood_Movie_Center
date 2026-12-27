import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import AuthGate from './AuthGate'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate>
      {(session, logout, locked) => <App session={session} onLogout={() => void logout()} locked={locked} />}
    </AuthGate>
  </StrictMode>
)
