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

// <img> requests can't carry that header, so ngrok images come back as the HTML warning
// page and render broken. Load them through fetch (which adds the header) and swap in a
// blob URL. MJPEG camera streams are endless responses and can't be buffered this way.
const ngrokBlobCache = new Map<string, Promise<string>>()
const loadNgrokImage = (url: string) => {
  let p = ngrokBlobCache.get(url)
  if (!p) {
    p = window.fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.blob()
      })
      .then((b) => URL.createObjectURL(b))
    p.catch(() => ngrokBlobCache.delete(url))
    ngrokBlobCache.set(url, p)
  }
  return p
}
const fixNgrokImg = (img: HTMLImageElement) => {
  const src = img.getAttribute('src')
  if (!src || !src.includes('.ngrok') || /\/stream(\?|$)/.test(src)) return
  img.dataset.ngrokSrc = src
  loadNgrokImage(src)
    .then((blobUrl) => {
      // Skip if React pointed this element at a different image meanwhile.
      if (img.dataset.ngrokSrc === src) img.setAttribute('src', blobUrl)
    })
    .catch(() => {})
}
const scanForImgs = (node: Node) => {
  if (node instanceof HTMLImageElement) fixNgrokImg(node)
  else if (node instanceof Element) node.querySelectorAll('img').forEach(fixNgrokImg)
}
new MutationObserver((mutations) => {
  for (const m of mutations) {
    if (m.type === 'attributes') {
      if (m.target instanceof HTMLImageElement) fixNgrokImg(m.target)
    }
    else m.addedNodes.forEach(scanForImgs)
  }
}).observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['src'],
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
