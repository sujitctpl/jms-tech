import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { BrowserRouter } from 'react-router-dom'
import App from './App.tsx'

// ngrok's free tier answers browser requests with an HTML warning page unless this
// header is present, which makes every API call fail JSON parsing (dashboard shows 0s).
const nativeFetch = window.fetch.bind(window)
window.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url.includes('.ngrok')) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set('ngrok-skip-browser-warning', 'true')
    return nativeFetch(input, { ...init, headers })
  }
  return nativeFetch(input, init)
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
