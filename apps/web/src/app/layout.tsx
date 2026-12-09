import type { Metadata } from 'next'
import '@/styles/globals.css'
import { Providers } from './providers'

export const metadata: Metadata = {
  title: { default: 'Testing Agent — Autonomous QA', template: '%s | Testing Agent' },
  description: 'AI Autonomous Web Testing & QA Platform',
}

const themeScript = `(function(){try{var s=localStorage.getItem('testing-agent-ui')||localStorage.getItem('sentinel-ui');var st=s?JSON.parse(s).state:null;var t=st?st.theme:null;var p=st?st.themePreset:null;if(t==='dark'){document.documentElement.classList.add('dark')}else{document.documentElement.classList.remove('dark')}document.documentElement.dataset.theme=(p&&['azure','white','deep-twilight','royal-blue','bright-indigo'].indexOf(p)!==-1)?p:'azure'}catch(e){document.documentElement.dataset.theme='azure'}})();`

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap"
        />
      </head>
      <body className="font-sans antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  )
}
