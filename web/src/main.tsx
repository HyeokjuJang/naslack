import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import './index.css'
import App from './App'
import { registerSW } from './lib/pwa'
import { isNativeApp } from './lib/runtime'
import { native } from './lib/native'

// 앱(WebView)에는 서비스 워커 · 웹 푸시가 없다
if (!isNativeApp()) void registerSW()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)

if (isNativeApp()) void native.appReady()
