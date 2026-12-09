import { useEffect, useState } from 'react';
import Accounts from './admin/Accounts';
import MaintenanceConfig from './admin/MaintenanceConfig';
import Property from './admin/Property';
import StaffProfiles from './admin/StaffProfiles';
import AccountAccess, { accessTitles } from './auth/AccountAccess';
import type { AccessPath } from './auth/AccountAccess';
import { createAdminApi, roleHome, roleLabels, useSession } from './auth/session';
import type { Account, Role } from './auth/session';
import Notifications, { notificationsRoute, useNotificationInbox } from './communication/Notifications';
import ComplaintDetail from './complaints/ComplaintDetail';
import ComplaintQueue from './complaints/ComplaintQueue';
import Intake from './complaints/Intake';
import type { IntakeAttempt } from './complaints/Intake';
import {
  assignmentHistoryRoute, complaintListRoute, complaintRoute, configurationRoute, createComplaintApi,
  intakeRoute, isComplaintRoute, isStaffProfileRoute, overdueRoute, staffRoute, tasksRoute,
} from './complaints/api';
import Dashboard, { DashboardHero, dashboardTitle } from './dashboard/Dashboard';
import AssignmentHistory from './maintenance/AssignmentHistory';
import Workspace from './ui/Workspace';
import { Badge, Card, Modal, Notice, Panel, StatusRegion } from './ui/primitives';

const publicGroups = [
  { label: 'General', links: [{ label: 'Overview', href: '/' }, { label: 'Sign in', href: '/sign-in' }] },
  { label: 'Help', links: [{ label: 'Workspace access', href: '/#workspace-access' }] },
];
const adminLinks = [
  { label: 'Accounts', href: '/admin/accounts' },
  { label: 'Property & occupancy', href: '/admin/property' },
  { label: 'Categories & priorities', href: configurationRoute },
  { label: 'Staff profiles', href: staffRoute },
];
const staffLinks = [
  { label: 'My assignments', href: tasksRoute },
  { label: 'Assignment history', href: assignmentHistoryRoute },
  { label: 'Overdue work', href: overdueRoute },
];

interface Route {
  pathname: string;
  search: string;
  token: string;
}

function readRoute(): Route {
  const { pathname, search, hash } = window.location;
  const link = pathname === '/activate' || pathname === '/reset-password';
  return { pathname, search, token: link ? new URLSearchParams(hash.slice(1)).get('token') ?? '' : '' };
}

function isAccessPath(path: string): path is AccessPath {
  return Object.hasOwn(accessTitles, path);
}

function isComplaintPage(path: string, role: Role) {
  if (role !== 'staff') return isComplaintRoute(path);
  return staffLinks.some(({ href }) => href === path)
    || (isComplaintRoute(path) && path !== intakeRoute && path !== complaintListRoute);
}

function destination(path: string, role?: Role) {
  if (!role) {
    return path === '/' || isAccessPath(path) ? path : '/sign-in';
  }
  if (isAccessPath(path) && path !== '/sign-in') {
    return path;
  }
  if (path === '/' || path === roleHome(role) || path === notificationsRoute
    || isComplaintPage(path, role)) {
    return path;
  }
  if (role === 'admin' && (adminLinks.some(({ href }) => href === path) || isStaffProfileRoute(path)
    || /^\/admin\/property\/units\/[\w-]{1,64}$/.test(path))) {
    return path;
  }
  return roleHome(role);
}

function Overview() {
  return (
    <>
      <div className="welcome">
        <div className="welcome-copy">
          <p className="eyebrow">Apartment maintenance</p>
          <p className="welcome-title">Report and track maintenance concerns.</p>
          <p>Residents and property teams use this workspace to manage maintenance requests.</p>
          <StatusRegion><Badge>Signed out</Badge></StatusRegion>
        </div>
        <svg className="welcome-art" viewBox="0 0 176 150" aria-hidden="true" fill="none">
          <path d="M8 132h160M25 132V60l52-36v108M77 56h63v76M141 86h13v46M62 20l15-10 14 10" />
          <path d="M40 70h8v11h-8zM55 61h8v11h-8zM40 94h8v11h-8zM55 88h8v11h-8zM91 70h10v11H91zM113 70h10v11h-10zM91 93h10v11H91zM113 93h10v11h-10zM92 132v-14h21v14" />
        </svg>
      </div>
      <Panel id="workspace-access" title="Workspace access">
        <div className="card-grid">
          <Card title="Your session">
            <p>You are not signed in. Maintenance requests and account information are private.</p>
          </Card>
          <Card title="Access by role">
            <p>The features available to you depend on your assigned account role.</p>
          </Card>
        </div>
        <Notice><strong>Privacy:</strong> No maintenance records are shown on this public page.</Notice>
      </Panel>
    </>
  );
}

type AdminPageProps = {
  path: string; search: string; token: string; onRevoked(): void; clearAccount(): void;
};

function AdminPage({ path, search, token, onRevoked, clearAccount }: AdminPageProps) {
  const [api] = useState(() => createAdminApi(token, onRevoked));
  if (path === configurationRoute) return <MaintenanceConfig api={api} />;
  if (isStaffProfileRoute(path)) return <StaffProfiles api={api} id={path.split('/')[3]} />;
  if (path === '/admin/accounts') {
    return <Accounts api={api} accountId={new URLSearchParams(search).get('account')}
      clearAccount={clearAccount} />;
  }
  if (path.startsWith('/admin/property')) {
    const unitId = path.split('/')[4];
    return <Property key={path} api={api} unitId={unitId} />;
  }
  return (
    <Panel title="Administration">
      <p>Manage accounts and verified occupancy using the workspace navigation.</p>
    </Panel>
  );
}

type ComplaintPageProps = Pick<AdminPageProps, 'path' | 'token' | 'onRevoked'> & {
  account: Account;
  onSubmitted(reference: string): void;
};

function ComplaintPage({ path, token, onRevoked, account, onSubmitted }: ComplaintPageProps) {
  const [api] = useState(() => createComplaintApi(token, onRevoked));
  const [attempt, setAttempt] = useState<IntakeAttempt | null>(null);
  const assisted = account.role === 'admin';
  if (!isComplaintPage(path, account.role)) return null;
  if (path === assignmentHistoryRoute) return <AssignmentHistory api={api} />;
  if (path === tasksRoute || path === overdueRoute) {
    return <ComplaintQueue key={path} api={api} assisted={false} hasPendingIntake={false}
      staff overdue={path === overdueRoute} />;
  }
  if (path === complaintListRoute) {
    return <ComplaintQueue api={api} assisted={assisted} hasPendingIntake={attempt !== null} />;
  }
  if (path === intakeRoute) {
    return <Intake api={api} account={account} attempt={attempt}
      onAttemptChange={setAttempt} onSubmitted={onSubmitted} />;
  }
  const reference = path.slice(complaintListRoute.length + 1);
  return <ComplaintDetail key={reference} api={api} reference={reference} account={account} />;
}

export default function App() {
  const [route, setRoute] = useState(readRoute);
  const [success, setSuccess] = useState('');
  const [showAccess, setShowAccess] = useState(false);
  const { state, signIn, signOut, retry, revoke } = useSession();
  const account = state.phase === 'signed-in' ? state.account : null;
  const token = state.phase === 'signed-in' ? state.credential.token : null;
  const checking = state.phase === 'checking' || state.phase === 'unavailable';
  const path = checking ? route.pathname : destination(route.pathname, account?.role);
  const search = path === route.pathname ? route.search : '';
  const notificationsPage = Boolean(account && path === notificationsRoute);
  const homeAccount = account && (path === '/' || path === roleHome(account.role)) ? account : null;
  const inbox = useNotificationInbox(token, revoke, notificationsPage ? route : undefined);

  useEffect(() => {
    function handlePopState() {
      setSuccess('');
      setRoute(readRoute());
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    const { pathname, search, hash } = window.location;
    if ((pathname === '/activate' || pathname === '/reset-password') && hash) {
      window.history.replaceState(null, '', `${pathname}${search}`);
    }
  }, [route]);

  useEffect(() => {
    if (path !== route.pathname) {
      window.history.replaceState(null, '', path);
    }
  }, [path, route.pathname]);

  function navigate(href: string, replace = false) {
    setSuccess('');
    if (replace) {
      window.history.replaceState(null, '', href);
    } else {
      window.history.pushState(null, '', href);
    }
    setShowAccess(false);
    setRoute(readRoute());
  }

  async function handleSignIn(email: string, password: string, signal: AbortSignal) {
    const signedIn = await signIn(email, password, signal);
    if (signedIn) {
      navigate(roleHome(signedIn.role), true);
    }
  }

  function openSubmitted(reference: string) {
    navigate(complaintRoute(reference), true);
    setSuccess(`Complaint submitted. Reference: ${reference}.`);
  }

  const complaintPage = Boolean(account && isComplaintPage(path, account.role));
  const complaintLabel = account?.role === 'admin' ? 'Complaint queue' : 'Complaint history';
  let title = 'Maintenance workspace';
  let activeHref = path;
  if (checking) {
    title = 'Workspace access';
  } else if (isAccessPath(path)) {
    title = accessTitles[path];
  } else if (account) {
    title = `${roleLabels[account.role]} workspace`;
    if (homeAccount) title = dashboardTitle(homeAccount.role);
    if (notificationsPage) title = 'Notifications';
    if (path === '/admin/accounts') title = 'Accounts';
    if (path === configurationRoute) title = 'Categories & priorities';
    if (complaintPage) {
      activeHref = account.role === 'staff' ? tasksRoute : complaintListRoute;
      const staffPage = staffLinks.find(({ href }) => href === path);
      if (staffPage) {
        title = staffPage.label;
        activeHref = path;
      } else if (path === complaintListRoute) title = complaintLabel;
      else if (path === intakeRoute) {
        title = account.role === 'admin' ? 'Log assisted complaint' : 'Report an issue';
      } else title = 'Complaint details';
    }
    if (path === '/admin/property') title = 'Property & occupancy';
    if (isStaffProfileRoute(path)) {
      title = path === staffRoute ? 'Staff profiles' : 'Staff profile';
      activeHref = staffRoute;
    }
    if (path.startsWith('/admin/property/units/')) {
      title = 'Unit details';
      activeHref = '/admin/property';
    }
  }

  const groups = account ? [{
    label: 'Workspace',
    links: [{ label: 'Home', href: homeAccount ? path : roleHome(account.role) },
      ...(account.role === 'staff' ? staffLinks : [{ label: complaintLabel, href: complaintListRoute }]),
      ...(account.role === 'admin' ? adminLinks : [])],
  }] : publicGroups;

  return (
    <Workspace title={title} activeHref={activeHref} focusKey={`${path}${search}`}
      groups={groups} onNavigate={navigate} announcement={complaintPage ? success : undefined}
      headingFrame={homeAccount ? (heading) => (
        <DashboardHero role={homeAccount.role} name={homeAccount.name}>{heading}</DashboardHero>
      ) : undefined}
      notifications={account ? {
        href: notificationsRoute, unread: inbox.unread,
      } : undefined}
      roleLabel={account ? `${account.name} · ${roleLabels[account.role]}` : 'Public · Signed out'}
      actions={account || state.phase === 'unavailable' ? (
        <button className="button" type="button" onClick={() => {
          void signOut();
          navigate('/sign-in', true);
        }}>Sign out</button>
      ) : path === '/' && !checking && (
        <button className="button button-primary" type="button" onClick={() => setShowAccess(true)}>
          Access information
        </button>
      )}
    >
      {state.phase === 'signed-out' && state.notice && (
        <StatusRegion><Notice tone="warning">{state.notice}</Notice></StatusRegion>
      )}
      {state.phase === 'checking' && <StatusRegion>Checking your session…</StatusRegion>}
      {state.phase === 'unavailable' && (
        <Notice tone="warning">
          <p role="alert">Could not verify your session. Retry or sign out.</p>
          <button className="button" type="button" onClick={retry}>Retry</button>
        </Notice>
      )}
      {!checking && isAccessPath(path) && (
        <AccountAccess key={`${path}:${route.token}`} path={path} token={route.token}
          onSignIn={handleSignIn} onPasswordSet={() => void signOut()} />
      )}
      {state.phase === 'signed-out' && path === '/' && (
        <>
          <Overview />
          <Modal title="Access information" open={showAccess} onDismiss={() => setShowAccess(false)}>
            <p>Sign in with your assigned email and password to access your workspace.</p>
            <a href="/sign-in">Go to sign in</a>
          </Modal>
        </>
      )}
      {state.phase === 'signed-in' && (
        <ComplaintPage key={`complaints:${state.credential.token}`} path={path} account={state.account}
          token={state.credential.token} onRevoked={revoke} onSubmitted={openSubmitted} />
      )}
      {notificationsPage && <Notifications key={token} inbox={inbox} onNavigate={navigate} />}
      {homeAccount && token && (
        <Dashboard key={token} role={homeAccount.role} api={createAdminApi(token, revoke)} />
      )}
      {state.phase === 'signed-in' && state.account.role === 'admin' && !homeAccount
        && !isAccessPath(path) && !complaintPage && !notificationsPage && (
          <AdminPage key={state.credential.token} path={path} search={search}
            token={state.credential.token} onRevoked={revoke}
            clearAccount={() => navigate('/admin/accounts', true)} />
      )}
    </Workspace>
  );
}
