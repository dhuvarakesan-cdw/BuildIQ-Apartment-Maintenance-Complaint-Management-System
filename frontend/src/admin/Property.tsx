import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { accountStates } from '../auth/session';
import type { AdminApi } from '../auth/session';
import { Badge, Modal, Notice, Panel, StatusRegion, TableRegion, TextField } from '../ui/primitives';
import {
  decodeBlocks, decodeBuildings, decodeFloors, decodeUnitDetail, decodeUnits, occupancyLabels,
  propertyPath, requestMessage, unitLocation, useAdminResource,
} from './data';
import type { PropertyKind, PropertyNode, Unit, UnitDetail } from './data';

type Directory = Record<PropertyKind, PropertyNode[]>;
type Editor = { kind: Exclude<PropertyKind, 'units'>; node?: PropertyNode }
  | { kind: 'units'; node?: Unit };
const hierarchy = ['buildings', 'blocks', 'floors'] as const;
const labels = { buildings: 'Building', blocks: 'Block', floors: 'Floor', units: 'Unit' };
const parentKinds = { buildings: null, blocks: 'buildings', floors: 'blocks', units: 'floors' } as const;
const defaultUnitState = 'vacant';

function nodeLocation(node: PropertyNode, directory: Directory): string {
  const label = node.name ?? `${labels[node.kind]} ${node.number}`;
  const parentKind = parentKinds[node.kind];
  const parent = parentKind && directory[parentKind].find(({ id }) => id === node.parent_id);
  return parent ? `${nodeLocation(parent, directory)} / ${label}` : label;
}

function PropertyEditor({ api, editor, directory, onDismiss, onSaved }: {
  api: AdminApi; editor: Editor; directory: Directory; onDismiss(): void; onSaved(): void;
}) {
  const parentId = useId();
  const statusId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { kind, node } = editor;
  const propertyLabel = labels[kind];
  const labelKey = kind === 'buildings' || kind === 'blocks' ? 'name' : 'number';
  const parentKind = parentKinds[kind];
  const parents = parentKind ? directory[parentKind] : [];
  const occupancy = editor.kind === 'units' ? editor.node?.occupancy_state : undefined;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) {
      return;
    }
    const form = new FormData(event.currentTarget);
    const label = String(form.get(labelKey) ?? '').trim();
    const parent = String(form.get('parent') ?? '');
    if (!label || (parentKind && !parent)) {
      setError(`Enter a ${labelKey}${parentKind ? ' and select a parent location' : ''}.`);
      return;
    }
    setBusy(true);
    setError('');
    const path = `${propertyPath}/${kind}` as const;
    try {
      await api.json(node ? `${path}/${encodeURIComponent(node.id)}` : path, () => null, {
        method: node ? 'PATCH' : 'POST',
        json: {
          [labelKey]: label,
          ...(parentKind && { parent_id: parent }),
          ...(kind === 'units' && {
            occupancy_state: String(form.get('status') ?? defaultUnitState),
          }),
        },
      });
      onSaved();
    } catch (failure) {
      setError(requestMessage(failure,
        'That location already exists, or the occupancy change conflicts with linked residents.',
        'Could not save this location. Check the details and retry.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`${node ? 'Edit' : 'Add'} ${propertyLabel}`} onDismiss={() => {
      if (!busy) onDismiss();
    }}>
      <form className="record-form" onSubmit={save} aria-busy={busy}>
        {parentKind && (
          <div className="field">
            <label htmlFor={parentId}>{labels[parentKind]}</label>
            <select id={parentId} name="parent" defaultValue={node?.parent_id ?? ''} required>
              <option value="">Select a {labels[parentKind].toLowerCase()}</option>
              {parents.map((parent) => (
                <option value={parent.id} key={parent.id}>{nodeLocation(parent, directory)}</option>
              ))}
            </select>
            {!parents.length && <p>Add a {labels[parentKind].toLowerCase()} first.</p>}
          </div>
        )}
        <TextField label={`${propertyLabel} ${labelKey}`} name={labelKey} required maxLength={150}
          defaultValue={node?.[labelKey] ?? ''} />
        {kind === 'units' && (
          <div className="field">
            <label htmlFor={statusId}>Occupancy status</label>
            <select id={statusId} name="status" defaultValue={occupancy ?? defaultUnitState} required>
              {Object.entries(occupancyLabels).map(([value, label]) => (
                <option value={value} key={value}>{label}</option>
              ))}
            </select>
            <p>End linked residents’ occupancy before marking a unit vacant or unavailable.</p>
          </div>
        )}
        {error && <p className="field-error" role="alert">{error}</p>}
        <button className="button button-primary" type="submit"
          disabled={busy || Boolean(parentKind && !parents.length)}>
          Save {propertyLabel.toLowerCase()}
        </button>
      </form>
    </Modal>
  );
}

function UnitDirectory({ rows, onAdd }: { rows: Unit[]; onAdd(): void }) {
  return (
    <Panel title="Unit directory">
      <div><button className="button button-primary" type="button" onClick={onAdd}>Add Unit</button></div>
      {!rows.length ? <p>No units have been added.</p> : (
        <TableRegion label="Units">
          <thead><tr>
            <th scope="col">Building</th><th scope="col">Block</th><th scope="col">Floor</th>
            <th scope="col">Unit</th><th scope="col">Status</th>
          </tr></thead>
          <tbody>{rows.map((unit) => (
            <tr key={unit.id}>
              <td>{unit.path.building_name}</td><td>{unit.path.block_name}</td>
              <td>{unit.path.floor_number}</td>
              <th scope="row"><a href={`/admin/property/units/${encodeURIComponent(unit.id)}`}
                aria-label={unitLocation(unit)}>{unit.path.unit_number}</a></th>
              <td><Badge>{occupancyLabels[unit.occupancy_state]}</Badge></td>
            </tr>
          ))}</tbody>
        </TableRegion>
      )}
    </Panel>
  );
}

function UnitDetails({ unit, onEdit }: { unit: UnitDetail; onEdit(): void }) {
  return (
    <Panel title={unitLocation(unit)}>
      <div className="top-actions">
        <button className="button button-primary" type="button" onClick={onEdit}>Edit Unit</button>
        <a href="/admin/accounts">Manage residents in Accounts</a>
      </div>
      <p>Occupancy status: <Badge>{occupancyLabels[unit.occupancy_state]}</Badge></p>
      <h3>Linked residents</h3>
      {!unit.residents.length ? <p>No residents are linked to this unit.</p> : (
        <TableRegion label="Linked residents">
          <thead><tr><th scope="col">Name</th><th scope="col">Status</th>
            <th scope="col">Actions</th></tr></thead>
          <tbody>{unit.residents.map((resident) => (
            <tr key={resident.account_id}>
              <th scope="row">{resident.name}</th>
              <td><Badge>{accountStates[resident.state]}</Badge></td>
              <td><a href={`/admin/accounts?account=${encodeURIComponent(resident.account_id)}`}
                aria-label={`Manage account: ${resident.name}`}>Manage account</a></td>
            </tr>
          ))}</tbody>
        </TableRegion>
      )}
    </Panel>
  );
}

export default function Property({ api, unitId }: { api: AdminApi; unitId?: string }) {
  const buildings = useAdminResource(api, `${propertyPath}/buildings`, decodeBuildings);
  const blocks = useAdminResource(api, `${propertyPath}/blocks`, decodeBlocks);
  const floors = useAdminResource(api, `${propertyPath}/floors`, decodeFloors);
  const units = useAdminResource<Unit[] | UnitDetail>(api,
    unitId ? `${propertyPath}/units/${encodeURIComponent(unitId)}` : `${propertyPath}/units`,
    unitId ? decodeUnitDetail : decodeUnits);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [notice, setNotice] = useState('');
  const failed = [buildings, blocks, floors, units].some((resource) => resource.failed);
  const directory = buildings.data && blocks.data && floors.data && units.data ? {
    buildings: buildings.data, blocks: blocks.data, floors: floors.data,
    units: Array.isArray(units.data) ? units.data : [units.data],
  } : null;

  function reload() {
    buildings.reload();
    blocks.reload();
    floors.reload();
    units.reload();
  }

  function saved() {
    if (editor) setNotice(`${labels[editor.kind]} saved.`);
    setEditor(null);
    reload();
  }

  return (
    <>
      {unitId && <a href="/admin/property">Back to unit directory</a>}
      {notice && <StatusRegion><Notice tone="success">{notice}</Notice></StatusRegion>}
      {failed && (
        <Notice tone="danger">
          <p role="alert">Could not load this property record or directory.</p>
          <button className="button" type="button" onClick={reload}>Retry</button>
        </Notice>
      )}
      {!failed && !directory && <StatusRegion>Loading property and occupancy…</StatusRegion>}
      {directory && units.data && (Array.isArray(units.data) ? (
        <>
          <UnitDirectory rows={units.data} onAdd={() => setEditor({ kind: 'units' })} />
          <Panel title="Property hierarchy">
            {hierarchy.map((kind) => (
              <div className="record-form" key={kind}>
                <h3>{labels[kind]}s</h3>
                <button className="button" type="button" onClick={() => setEditor({ kind })}>
                  Add {labels[kind]}
                </button>
                {!directory[kind].length ? <p>No {kind} have been added.</p> : (
                  <ul className="record-list">
                    {directory[kind].map((node) => (
                      <li key={node.id}>{nodeLocation(node, directory)}{' '}
                        <button className="button" type="button" onClick={() => setEditor({ kind, node })}
                          aria-label={`Edit ${labels[kind]}: ${nodeLocation(node, directory)}`}>
                          Edit {labels[kind]}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </Panel>
        </>
      ) : (
        <UnitDetails unit={units.data} onEdit={() => {
          const node = units.data;
          if (node && !Array.isArray(node)) setEditor({ kind: 'units', node });
        }} />
      ))}
      {directory && editor && <PropertyEditor api={api} directory={directory} editor={editor}
        onDismiss={() => setEditor(null)} onSaved={saved} />}
    </>
  );
}
