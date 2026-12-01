import type { Metadata, Viewport } from 'next'

export const metadata: Metadata = {
  title: 'DataNaija Backend',
  description: 'API backend for the DataNaija Flutter mobile app',
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
