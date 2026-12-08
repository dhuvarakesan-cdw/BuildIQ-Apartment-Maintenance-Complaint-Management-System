import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import { accountStates, roleLabels } from '../auth/session';
import type { Account, AccountState, AdminApi } from '../auth/session';

export const accountsPath = '/v1/admin/accounts';
export const propertyPath = '/v1/admin/property';
export type PropertyKind = 'buildings' | 'blocks' | 'floors' | 'units';
export type OccupancyState = 'vacant' | 'occupied' | 'unavailable';

export interface ManagedAccount extends Account {
  can_reenable: boolean;
  can_reissue_invitation: boolean;
}

export interface PropertyNode {
  id: string;
  kind: PropertyKind;
  name: string | null;
  number: string | null;
  parent_id: string | null;
}

export interface Unit extends PropertyNode {
  kind: 'units';
  occupancy_state: OccupancyState;
  path: {
    building_name: string;
    block_name: string;
    floor_number: string;
    unit_number: string;
  };
}

export function unitLocation({ path }: Unit) {
  const { building_name: building, block_name: block, floor_number: floor,
    unit_number: unit } = path;
  return `${building} / ${block} / Floor ${floor} / Unit ${unit}`;
}

export const occupancyLabels: Record<OccupancyState, string> = {
  occupied: 'Occupied', vacant: 'Vacant', unavailable: 'Unavailable',
};

export interface UnitDetail extends Unit {
  residents: { account_id: string; name: string; state: AccountState }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLabel<Key extends string>(value: unknown, labels: Record<Key, string>): value is Key {
  return typeof value === 'string' && Object.hasOwn(labels, value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function decodeList<Result>(decode: (entry: unknown) => Result) {
  return (value: unknown): Result[] => {
    if (!Array.isArray(value)) throw new TypeError('Expected a list');
    return value.map(decode);
  };
}

export function decodeManagedAccount(value: unknown): ManagedAccount {
  if (!isRecord(value)) throw new TypeError('Invalid managed account');
  const { id, name, email, role, state, unit_id, onboarding_approved,
    can_reenable, can_reissue_invitation } = value;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof email !== 'string'
    || !isLabel(role, roleLabels) || !isLabel(state, accountStates) || !isNullableString(unit_id)
    || typeof onboarding_approved !== 'boolean' || typeof can_reenable !== 'boolean'
    || typeof can_reissue_invitation !== 'boolean') {
    throw new TypeError('Invalid managed account');
  }
  return { id, name, email, role, state, unit_id, onboarding_approved,
    can_reenable, can_reissue_invitation };
}

function decodeNode<Kind extends PropertyKind>(value: unknown, kind: Kind) {
  if (!isRecord(value)) throw new TypeError('Invalid property node');
  const { id, name, number, parent_id } = value;
  if (value.kind !== kind || typeof id !== 'string' || !isNullableString(name)
    || !isNullableString(number) || !isNullableString(parent_id)
    || (kind === 'buildings' ? parent_id !== null : parent_id === null)
    || (kind === 'buildings' || kind === 'blocks' ? name === null : number === null)) {
    throw new TypeError('Invalid property node');
  }
  return { id, kind, name, number, parent_id };
}

function decodeUnit(value: unknown): Unit {
  const node = decodeNode(value, 'units');
  if (!isRecord(value) || !isLabel(value.occupancy_state, occupancyLabels)
    || !isRecord(value.path)) throw new TypeError('Invalid unit');
  const { building_name, block_name, floor_number, unit_number } = value.path;
  if (typeof building_name !== 'string' || typeof block_name !== 'string'
    || typeof floor_number !== 'string' || typeof unit_number !== 'string') {
    throw new TypeError('Invalid unit path');
  }
  return { ...node, occupancy_state: value.occupancy_state,
    path: { building_name, block_name, floor_number, unit_number } };
}

const decodeResidents = decodeList((value) => {
  if (!isRecord(value) || typeof value.account_id !== 'string'
    || typeof value.name !== 'string' || !isLabel(value.state, accountStates)) {
    throw new TypeError('Invalid resident');
  }
  return { account_id: value.account_id, name: value.name, state: value.state };
});

export function decodeUnitDetail(value: unknown): UnitDetail {
  const unit = decodeUnit(value);
  if (!isRecord(value)) throw new TypeError('Invalid unit detail');
  return { ...unit, residents: decodeResidents(value.residents) };
}

export const decodeAccounts = decodeList(decodeManagedAccount);
export const decodeBuildings = decodeList((value) => decodeNode(value, 'buildings'));
export const decodeBlocks = decodeList((value) => decodeNode(value, 'blocks'));
export const decodeFloors = decodeList((value) => decodeNode(value, 'floors'));
export const decodeUnits = decodeList(decodeUnit);

export function decodeInvitation(value: unknown) {
  if (!isRecord(value) || value.status !== 'relay_accepted') {
    throw new TypeError('Invitation handoff was not confirmed');
  }
}

export function requestMessage(error: unknown, conflict: string, fallback: string) {
  if (error instanceof ApiError) {
    if (error.status === 409) {
      return conflict;
    }
    if (error.fields.length) {
      return error.fields.map(({ path, message }) => `${path.replaceAll('_', ' ')}: ${message}`)
        .join(' ');
    }
    if (error.kind === 'network' || error.kind === 'forbidden') {
      return error.message;
    }
  }
  return fallback;
}

export function useAdminResource<Result>(
  api: AdminApi, path: `/${string}` | null, decode: (value: unknown) => Result,
) {
  const [result, setResult] = useState<{
    api: AdminApi; path: string; data: Result | null; failed: boolean;
  } | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!path) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    void api.json(path, decode, { signal }).then((data) => {
      if (!signal.aborted) {
        setResult({ api, path, data, failed: false });
      }
    }).catch(() => {
      if (!signal.aborted) {
        setResult((previous) => ({ api, path, failed: true,
          data: previous?.api === api && previous.path === path ? previous.data : null,
        }));
      }
    });
    return () => controller.abort();
  }, [api, path, decode, revision]);

  function reload() {
    setRevision((previous) => previous + 1);
  }

  const current = result?.api === api && result.path === path ? result : null;
  return { data: current?.data ?? null, failed: current?.failed ?? false, reload };
}
