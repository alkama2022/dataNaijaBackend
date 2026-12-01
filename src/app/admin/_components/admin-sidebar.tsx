'use client'

import Image from 'next/image'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { signOutAction } from '../actions'

/**
 * The admin sidebar.
 *
 * It is a client component because the active tab comes from the current
 * path. The badge counts are read on the server and passed in.
 */

export interface AdminNavItem {
  href: string
  label: string
  badge?: number
}

export function AdminSidebar({
  items,
  adminName,
}: {
  items: AdminNavItem[]
  adminName: string
}) {
  const pathname = usePathname()
  const [isOpen, setIsOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const navigationRef = useRef<HTMLElement>(null)
  const activeItem = items.find((item) =>
    item.href === '/admin'
      ? pathname === '/admin'
      : pathname.startsWith(item.href)
  )

  useEffect(() => {
    if (!isOpen) return

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false)
        triggerRef.current?.focus()
        return
      }

      if (event.key !== 'Tab' || !navigationRef.current) return
      const focusable = navigationRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled])'
      )
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!first || !last) return

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    navigationRef.current?.querySelector<HTMLElement>('a[href]')?.focus()

    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen])

  const closeNavigation = () => {
    setIsOpen(false)
    triggerRef.current?.focus()
  }

  return (
    <>
      <header className="mobile-header">
        <div className="mobile-brand">
          <Image src="/images/app_mark.png" alt="" width={32} height={32} priority />
          <span>DataNaija</span>
        </div>
        <span className="mobile-page-title">{activeItem?.label ?? 'Admin'}</span>
        <button
          ref={triggerRef}
          className="mobile-menu-button"
          type="button"
          aria-expanded={isOpen}
          aria-controls="admin-navigation"
          onClick={() => setIsOpen((open) => !open)}
        >
          <span className="menu-icon" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>{isOpen ? 'Close' : 'Menu'}</span>
        </button>
      </header>

      {isOpen ? (
        <button
          className="drawer-backdrop"
          type="button"
          aria-label="Close admin navigation"
          onClick={closeNavigation}
        />
      ) : null}

      <nav
        ref={navigationRef}
        id="admin-navigation"
        className={isOpen ? 'side open' : 'side'}
        aria-label="Admin"
      >
        <div className="logo">
          <span className="lg" aria-hidden="true">
            {/* Official DataNaija brand mark. */}
            <Image src="/images/app_mark.png" alt="" width={34} height={34} priority />
          </span>
          <span>DataNaija</span>
          <button
            className="drawer-close"
            type="button"
            aria-label="Close admin navigation"
            onClick={closeNavigation}
          >
            ×
          </button>
        </div>

        {items.map((item) => {
          const isActive =
            item.href === '/admin'
              ? pathname === '/admin'
              : pathname.startsWith(item.href)
          return (
            <Link
              key={item.href}
              href={item.href}
              className={isActive ? 'nv on' : 'nv'}
              aria-current={isActive ? 'page' : undefined}
              onClick={closeNavigation}
            >
              <span>{item.label}</span>
              {item.badge ? <span className="bd">{item.badge}</span> : null}
            </Link>
          )
        })}

        <div className="side-foot">
          Signed in as {adminName}
          <form action={signOutAction}>
            <button className="btn sm ghost" type="submit">
              Sign out
            </button>
          </form>
        </div>
      </nav>
    </>
  )
}
