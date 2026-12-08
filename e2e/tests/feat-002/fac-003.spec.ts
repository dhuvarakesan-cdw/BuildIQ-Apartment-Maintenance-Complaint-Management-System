import { complaintsPath, expect, intakeUse, readIntakeApi, readJson, seedIntake, submitToApi, test } from '../../support/intake';
import type { Complaint, IntakeSeed } from '../../support/intake';
import type { APIResponse } from '@playwright/test';

test.use(intakeUse);

test('Prevent duplicate complaints', { tag: ['@FEAT-002', '@FAC-003'] }, async ({ page, request }) => {
  let seed: IntakeSeed;
  let token: string;
  let original: Complaint;
  let retry: APIResponse;
  let distinct: APIResponse;
  const list = async () => readJson<Complaint[]>(await readIntakeApi(request, complaintsPath, token));

  await test.step('Given Ellis has submitted a complaint', async () => {
    seed = await seedIntake('FAC-002');
    token = await seed.signIn(page, 'intake-resident-ellis');
    original = await readJson<Complaint>(await submitToApi(request, token, seed.request('intake-portal-report')), 201);
  });

  await test.step('When the same complaint is submitted again', async () => {
    retry = await submitToApi(request, token, seed.request('intake-portal-report'));
  });

  await test.step('Then the application should prevent duplicate creation', async () => {
    expect((await readJson<Complaint>(retry)).reference).toBe(original.reference);
    expect((await list()).map(({ reference }) => reference)).toEqual([original.reference]);
  });

  await test.step('When Ellis submits a similar complaint with different details', async () => {
    distinct = await submitToApi(request, token, seed.request('intake-distinct-retry'));
  });

  await test.step('Then the application should create a separate complaint', async () => {
    const second = await readJson<Complaint>(distinct, 201);
    expect(second.reference).not.toBe(original.reference);
    expect((await list()).map(({ reference }) => reference).sort()).toEqual([original.reference, second.reference].sort());
  });
});
