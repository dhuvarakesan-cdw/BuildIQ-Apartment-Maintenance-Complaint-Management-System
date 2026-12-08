import { useState } from 'react';
import Workspace from './ui/Workspace';
import { Badge, Card, Modal, Notice, Panel, StatusRegion } from './ui/primitives';

const groups = [
  { label: 'General', links: [{ label: 'Overview', href: '/' }] },
  { label: 'Help', links: [{ label: 'Workspace access', href: '#workspace-access' }] },
];

export default function App() {
  const [showAccess, setShowAccess] = useState(false);

  return (
    <Workspace
      title="Maintenance workspace"
      activeHref="/"
      groups={groups}
      roleLabel="Public · Signed out"
      actions={(
        <button className="button button-primary" type="button" onClick={() => setShowAccess(true)}>
          Access information
        </button>
      )}
    >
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
      <Modal title="Access information" open={showAccess} onDismiss={() => setShowAccess(false)}>
        <p>Sign-in is not available on this page yet. A signed-in account is required to view or submit maintenance requests.</p>
      </Modal>
    </Workspace>
  );
}
