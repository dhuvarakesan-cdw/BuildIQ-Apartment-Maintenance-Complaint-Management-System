import { resolve } from 'node:path';

export const e2eRoot = resolve(__dirname, '..');
export const projectRoot = resolve(e2eRoot, '..');
export const tmpRoot = resolve(e2eRoot, '.tmp');
export const workspaceURL = 'http://127.0.0.1:4173';
export const intakeURL = 'http://127.0.0.1:4174';
export const intakeApiURL = 'http://127.0.0.1:4183';
export const workflowURL = 'http://127.0.0.1:4175';
export const workflowApiURL = 'http://127.0.0.1:4185';
export const alertsURL = 'http://127.0.0.1:4176';
export const alertsApiURL = 'http://127.0.0.1:4186';
export const dashboardURL = 'http://127.0.0.1:4177';
export const dashboardApiURL = 'http://127.0.0.1:4187';
