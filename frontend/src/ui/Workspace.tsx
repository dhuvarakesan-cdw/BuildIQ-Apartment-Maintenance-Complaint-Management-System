import { useEffect, useId, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';

interface NavGroup {
  label: string;
  links: readonly { label: string; href: string }[];
}

interface WorkspaceProps {
  title: string;
  activeHref: string;
  focusKey?: string;
  groups: readonly NavGroup[];
  roleLabel: string;
  onNavigate?(href: string): void;
  headingFrame?(heading: ReactNode): ReactNode;
  actions?: ReactNode;
  notifications?: { href: string; unread: number | null };
  announcement?: string;
  children: ReactNode;
}

const navigationKey = 'workspace:heading-destination';

function consumeHeadingDestination() {
  try {
    const destination = window.sessionStorage.getItem(navigationKey);
    if (!destination) {
      return false;
    }
    window.sessionStorage.removeItem(navigationKey);
    return destination === window.location.href;
  } catch {
    return false;
  }
}

export default function Workspace({
  title, activeHref, focusKey = activeHref, groups, roleLabel, onNavigate, actions, notifications,
  announcement, headingFrame, children,
}: WorkspaceProps) {
  const [dark, setDark] = useState(false);
  const mainId = useId();
  const headingId = useId();
  const main = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previousHref = useRef(focusKey);
  const pageHeading = <h1 id={headingId} ref={heading} tabIndex={-1}>{title}</h1>;

  useEffect(() => {
    const documentTransition = consumeHeadingDestination();
    const routeChanged = previousHref.current !== focusKey;
    previousHref.current = focusKey;
    if (documentTransition || routeChanged) {
      heading.current?.focus();
    }
  }, [focusKey]);

  function handleNavigation(event: MouseEvent<HTMLDivElement>) {
    if (!onNavigate || event.defaultPrevented || event.button !== 0 || event.altKey
      || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof Element)) {
      return;
    }
    const link = event.target.closest('a');
    if (!link || !link.href || link.target || link.hasAttribute('download')) {
      return;
    }
    const destination = new URL(link.href);
    const { origin, pathname, search } = window.location;
    if (destination.origin !== origin || destination.hash) {
      return;
    }
    event.preventDefault();
    if (destination.pathname === pathname && destination.search === search) {
      heading.current?.focus();
    } else {
      onNavigate(`${destination.pathname}${destination.search}`);
    }
  }

  function handleRailNavigation(event: MouseEvent<HTMLAnchorElement>) {
    if (onNavigate || event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey
      || event.metaKey || event.shiftKey) {
      return;
    }

    const href = event.currentTarget.getAttribute('href');
    const destination = new URL(event.currentTarget.href);
    const { origin, pathname, search } = window.location;
    if (destination.origin !== origin) {
      return;
    }
    if (destination.pathname === pathname && destination.search === search && href?.includes('#')) {
      return;
    }
    if (href === activeHref) {
      event.preventDefault();
      heading.current?.focus();
      return;
    }
    try {
      window.sessionStorage.setItem(navigationKey, destination.href);
    } catch {
      return;
    }
  }

  return (
    <div className="workspace" data-theme={dark ? 'dark' : 'light'} onClick={handleNavigation}>
      <a className="skip-link" href={`#${mainId}`} onClick={(event) => {
        event.preventDefault();
        main.current?.focus();
      }}>
        Skip to main content
      </a>
      <aside className="rail">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M3 21h18M5 21V9l7-5v17m0-12h7v12M8 12h1m-1 4h1m6-4h1m-1 4h1" />
            </svg>
          </span>
          <div>
            <span className="brand-title">Maintenance</span>
            <span className="eyebrow">Property services</span>
          </div>
        </div>
        <nav className="rail-nav" aria-label="Workspace navigation">
          {groups.map(({ label, links }) => (
            <div className="rail-group" key={label}>
              <span className="eyebrow">{label}</span>
              <ul aria-label={label}>
                {links.map(({ href, label: linkLabel }) => (
                  <li key={href}>
                    <a
                      href={href}
                      aria-current={href === activeHref ? (href === focusKey.split('?')[0]
                        ? 'page' : 'location') : undefined}
                      onClick={handleRailNavigation}
                    >
                      {linkLabel}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <div className="rail-footer">
          <span className="eyebrow">Current access</span>
          <span>{roleLabel}</span>
        </div>
      </aside>
      <div className="workspace-body">
        <header className="top-bar">
          <nav aria-label="Breadcrumb">
            <ol className="breadcrumbs">
              <li>Workspace</li>
              <li><span aria-hidden="true">/</span> <span aria-current="page">{title}</span></li>
            </ol>
          </nav>
          <div className="top-actions">
            {notifications && <a className="button" href={notifications.href}
              aria-current={activeHref === notifications.href ? 'page' : undefined}>
              <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"
                fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M5 17h14l-2-3v-4a5 5 0 0 0-10 0v4l-2 3Zm5 3h4" />
              </svg>{' '}
              Notifications{' '}
              <span className="badge" aria-live="polite" aria-atomic="true">
                {notifications.unread === null ? 'Unread count unavailable' : `${notifications.unread} unread`}
              </span>
            </a>}
            <button
              className="button"
              type="button"
              aria-pressed={dark}
              onClick={() => setDark((current) => !current)}
            >
              Dark theme
            </button>
            {actions}
          </div>
        </header>
        <main className="main-content" id={mainId} ref={main} tabIndex={-1} aria-labelledby={headingId}>
          {headingFrame ? headingFrame(pageHeading) : pageHeading}
          {announcement !== undefined && (
            <div role="status" aria-atomic="true">
              {announcement && <p className="notice" data-tone="success">{announcement}</p>}
            </div>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
