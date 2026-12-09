import { expect, test, type APIResponse } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { bytes, expectFile, expectNoFile, json, openAction, openComplaint, seedWorkflow, submitAction, workflowUse, type Detail } from '../../support/workflow';

test.use(workflowUse);

test('Resolve a complaint without disclosing internal work', { tag: ['@FEAT-003', '@FAC-002'] }, async ({ page, context, request }) => {
  const seed = await seedWorkflow('FAC-002', request);
  const complaint = seed.complaint('Radiator not heating');
  const { reference } = complaint;
  const resident = complaint.subject_id;
  const worker = 'wf-morgan';
  const oldNote = seed.event('wf-radiator-note');
  const image = seed.upload('wf-radiator-image');
  const note = 'Pressure-tested the replacement valve before restarting the radiator.';
  const summary = 'Replaced the radiator valve and verified the radiator heats evenly.';
  let workerPage: typeof page;
  let resolved: Detail;
  let evidence: Detail['attachments'][number];
  let noteId: string;

  await test.step('Given Morgan Lee is working on Ellis Park\'s "Radiator not heating" complaint', async () => {
    workerPage = await context.newPage();
    await seed.signIn(workerPage, worker);
    await openComplaint(workerPage, complaint);
    expect(await seed.detail(worker, reference)).toMatchObject({ status: 'In Progress', assigned_staff_id: worker });
  });
  await test.step('And Riley Soto has never been assigned to the complaint', async () => {
    expect(seed.assignmentsFor(reference).map((entry) => entry.staff_id)).not.toContain(seed.account('wf-riley').id);
  });
  await test.step('When Morgan records a private progress note and resolves the complaint with a resident-visible repair summary and a completion image', async () => {
    const progress = await openAction(workerPage, 'Record progress');
    await progress.getByRole('textbox', { name: 'Progress note' }).fill(note);
    await expect(progress.getByRole('checkbox', { name: 'Share this note with the resident' })).not.toBeChecked();
    const updated = await submitAction(workerPage, progress, 'Record progress', reference, 'progress-note');
    const recorded = updated.notes.find((entry) => entry.note === note);
    expect(recorded).toMatchObject({ id: expect.any(String), shared: false });
    noteId = recorded!.id;

    const resolve = await openAction(workerPage, 'Resolve');
    await resolve.getByRole('textbox', { name: 'Resident-visible summary' }).fill(summary);
    const file = resolve.getByLabel('Completion evidence (optional)', { exact: true });
    await expect(file).toBeEnabled();
    await file.setInputFiles({ name: image.filename, mimeType: image.media_type, buffer: bytes(image) });
    await expect(resolve.getByRole('checkbox', { name: 'Share this image with the resident' })).not.toBeChecked();
    resolved = await submitAction(workerPage, resolve, 'Resolve', reference, 'resolve');
    const uploaded = resolved.attachments.find((entry) => entry.filename === image.filename);
    expect(uploaded).toMatchObject({ id: expect.any(String), media_type: image.media_type, size_bytes: bytes(image).length });
    evidence = uploaded!;
  });
  await test.step('Then Ellis sees Resolved, the repair summary and timestamped status history in the complaint detail', async () => {
    await seed.signIn(page, resident);
    await openComplaint(page, complaint);
    await expect(page.getByRole('region', { name: complaint.title }).getByText('Resolved', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Resident-visible summary' }).getByText(summary, { exact: true })).toBeVisible();
    const history = page.getByRole('region', { name: 'Status history' });
    const entries = history.getByRole('listitem');
    const expectedStatuses = ['Submitted', 'Under Review', 'Assigned', 'Accepted', 'In Progress', 'Resolved'];
    const statuses = resolved.history.map((entry) => entry.to_status);
    let previous = -1;
    for (const status of expectedStatuses) {
      const position = statuses.indexOf(status, previous + 1);
      expect(position, `${status} in status history`).toBeGreaterThan(previous);
      previous = position;
      const entry = entries.nth(position);
      await expect(entry).toHaveText(new RegExp(`^${status} — .+`));
      await expect(entry.locator('time')).toHaveAttribute('datetime', new Date(resolved.history[position].occurred_at * 1000).toISOString());
    }
  });
  await test.step('And Ellis\'s complaint list and detail responses omit internal notes and private evidence metadata', async () => {
    const list = await seed.queue(resident);
    const detail = await seed.detail(resident, reference);
    expect(list).toEqual(expect.arrayContaining([expect.objectContaining({ reference, status: 'Resolved' })]));
    expect(detail.notes).toEqual([]);
    expect(detail.attachments).toEqual([]);
    for (const response of [list, detail]) {
      const body = JSON.stringify(response);
      for (const secret of [note, oldNote.note!, oldNote.id, noteId, evidence.id, image.filename]) expect(body).not.toContain(secret);
    }
    await expect(page.getByRole('button', { name: `Download ${image.filename}` })).toHaveCount(0);
  });
  await test.step('And a request from Ellis to download the private completion image returns Not Found without any file bytes', async () => {
    await expectNoFile(await seed.download(resident, evidence), image);
  });
  await test.step('And neither Riley nor Casey, a former assignee, can open the complaint or download its evidence', async () => {
    const former = seed.assignmentsFor(reference).find((entry) => entry.staff_id === 'wf-casey');
    expect(former?.ended_at).toEqual(expect.any(Number));
    for (const staff of ['wf-riley', 'wf-casey']) {
      await json(await seed.detailResponse(staff, reference), 404);
      await expectNoFile(await seed.download(staff, evidence), image);
    }
  });
  await test.step('When Morgan explicitly shares only the completion image', async () => {
    await seed.shareImage(worker, reference, evidence, resolved.revision);
  });
  await test.step('Then Ellis can see and download the shared image', async () => {
    await page.reload();
    const button = page.getByRole('button', { name: `Download ${image.filename}`, exact: true });
    await expect(button).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
    expect(download.suggestedFilename()).toBe(image.filename);
    expect(await readFile(await download.path())).toEqual(bytes(image));
  });
  await test.step('And the private notes remain absent from Ellis\'s responses', async () => {
    const list = await seed.queue(resident);
    const detail = await seed.detail(resident, reference);
    expect(detail.attachments).toEqual([expect.objectContaining({ id: evidence.id, filename: image.filename })]);
    expect(detail.notes).toEqual([]);
    expect(JSON.stringify([list, detail])).not.toContain(oldNote.note!);
    expect(JSON.stringify([list, detail])).not.toContain(note);
  });
  await test.step('When Morgan explicitly shares just the new progress note', async () => {
    const current = await seed.detail(worker, reference);
    await seed.step(worker, reference, 'note-visibility', current.revision, { note_id: noteId, shared: true });
  });
  await test.step('Then Ellis can read that note but not the previously recorded private note', async () => {
    await page.reload();
    await expect(page.getByText(note, { exact: true })).toBeVisible();
    await expect(page.getByText(oldNote.note!, { exact: true })).toHaveCount(0);
    const detail = await seed.detail(resident, reference);
    expect(detail.notes).toEqual([expect.objectContaining({ id: noteId, note, shared: true })]);
    expect(JSON.stringify(detail)).not.toContain(oldNote.note!);
  });
  let closed: Detail;
  await test.step('When Ellis confirms closure through the complaint API', async () => {
    const current = await seed.detail(resident, reference);
    closed = await seed.step(resident, reference, 'confirm', current.revision);
  });
  await test.step('Then the response includes only the shared note and evidence, not the remaining private note', async () => {
    expect(closed.status).toBe('Closed');
    expect(closed.notes).toEqual([expect.objectContaining({ id: noteId, note, shared: true })]);
    expect(closed.attachments).toEqual([expect.objectContaining({ id: evidence.id, filename: image.filename })]);
    expect(JSON.stringify(closed)).not.toContain(oldNote.note!);
  });
});

test('Enforce item visibility and resident ownership on existing evidence', { tag: ['@FEAT-003', '@FAC-002'] }, async ({ request }) => {
  const seed = await seedWorkflow('FAC-002', request);
  const sink = seed.complaint('Recurring sink leak');
  const light = seed.complaint('Hallway light flickers');
  const sinkEvidence = seed.evidence('wf-sink-evidence');
  const lightEvidence = seed.evidence('wf-light-evidence');
  const sinkImage = seed.upload('wf-sink-image');
  const lightImage = seed.upload('wf-light-image');
  let ellisDetail: Detail;
  let robinDetail: Detail;
  let ellisDownload: APIResponse;
  let robinDownload: APIResponse;

  await test.step('Given Ellis Park\'s "Recurring sink leak" has a private completion image', async () => {
    expect((await seed.detail('wf-morgan', sink.reference)).attachments).toEqual([expect.objectContaining({ id: sinkEvidence.id })]);
    await expectFile(await seed.download('wf-morgan', sinkEvidence), sinkImage);
  });
  await test.step('And Robin Vale\'s "Hallway light flickers" has a completion image explicitly shared with the resident', async () => {
    expect((await seed.detail('wf-riley', light.reference)).attachments).toEqual([expect.objectContaining({ id: lightEvidence.id })]);
  });
  await test.step('When Ellis and Robin each request the detail and image download for their own complaint', async () => {
    [ellisDetail, robinDetail, ellisDownload, robinDownload] = await Promise.all([
      seed.detail(sink.subject_id, sink.reference), seed.detail(light.subject_id, light.reference),
      seed.download(sink.subject_id, sinkEvidence), seed.download(light.subject_id, lightEvidence),
    ]);
  });
  await test.step('Then Ellis receives no private attachment metadata and the image download returns Not Found without file bytes', async () => {
    expect(ellisDetail.attachments).toEqual([]);
    expect(JSON.stringify(ellisDetail)).not.toContain(sinkEvidence.id);
    expect(JSON.stringify(ellisDetail)).not.toContain(sinkImage.filename);
    await expectNoFile(ellisDownload, sinkImage);
  });
  await test.step('And Robin receives metadata and the downloadable file for the shared image', async () => {
    const { id, filename, media_type, size_bytes } = lightEvidence;
    expect(robinDetail.attachments).toEqual([expect.objectContaining({ id, filename, media_type, size_bytes })]);
    await expectFile(robinDownload, lightImage);
  });
  let foreignDownload: APIResponse;
  await test.step('When Ellis requests the image shared with Robin', async () => {
    foreignDownload = await seed.download(sink.subject_id, lightEvidence);
  });
  await test.step('Then the download returns Not Found without file bytes', async () => {
    await expectNoFile(foreignDownload, lightImage);
  });
  let reopened: Detail;
  await test.step('When Ellis requests more work through the complaint API with the reason "Water is still dripping into the cabinet"', async () => {
    reopened = await seed.step(sink.subject_id, sink.reference, 'more-work', ellisDetail.revision, { reason: 'Water is still dripping into the cabinet' });
  });
  await test.step('Then the response omits the private completion image metadata', async () => {
    expect(reopened.attachments).toEqual([]);
    expect(JSON.stringify(reopened)).not.toContain(sinkEvidence.id);
    expect(JSON.stringify(reopened)).not.toContain(sinkImage.filename);
  });
});
