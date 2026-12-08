import React from 'react';
import { createRoot } from 'react-dom/client';
import Workspace from '../../frontend/src/ui/Workspace';
import { TableRegion, TextField } from '../../frontend/src/ui/primitives';
import '../../frontend/src/ui/tokens.css';

const columns = ['Reference', 'Category', 'Location', 'Priority', 'Status', 'Last updated'];

createRoot(document.getElementById('root')!).render(
  <Workspace title="Compact workspace" activeHref="/__playwright__/compact" groups={[]} roleLabel="Signed out">
    <form aria-label="Example form">
      <TextField label="Subject" name="subject" />
      <TextField label="Location" name="location" />
    </form>
    <TableRegion label="Example table">
      <thead><tr>{columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody />
    </TableRegion>
  </Workspace>,
);
