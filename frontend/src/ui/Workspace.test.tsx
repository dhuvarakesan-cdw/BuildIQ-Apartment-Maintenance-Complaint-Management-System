import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import App from '../App';
import Workspace from './Workspace';
import { TextField, ValidationSummary } from './primitives';

jest.mock('../api/client', () => ({}));

const groups = [{ label: 'General', links: [{ label: 'Overview', href: '/' }] }];

/** fd747de261a14e94a5e568c2571c9697 / TASK-002 / AC-002: keyboard access to main and theme. */
test('exposes signed-out status, active navigation, skip focus, and a keyboard theme toggle', async () => {
  const user = userEvent.setup();
  await act(async () => { render(<App />); });

  const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
  const overview = screen.getByRole('link', { name: 'Overview' });
  const main = screen.getByRole('main');
  const theme = screen.getByRole('button', { name: 'Dark theme' });

  expect(screen.getByRole('status').textContent).toBe('Signed out');
  expect(overview.getAttribute('aria-current')).toBe('page');
  await user.tab();
  expect(document.activeElement).toBe(skipLink);
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(main);

  overview.focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));

  theme.focus();
  await user.keyboard(' ');
  expect(theme.getAttribute('aria-pressed')).toBe('true');
  expect(theme.closest('[data-theme]')?.getAttribute('data-theme')).toBe('dark');
  expect(document.activeElement).toBe(theme);
});

/** fd747de261a14e94a5e568c2571c9697 / TASK-002 / AC-002: validation focus and draft retention. */
test('focuses completed failures, not pending retries or refreshed errors, and preserves drafts', async () => {
  const user = userEvent.setup();
  const errors = [
    { fieldId: 'example', message: 'Enter a longer description.' },
    { fieldId: 'example', message: 'Include the room number.' },
  ];
  const renderForm = (failedAttempt?: number, pending = false, currentErrors = errors) => (
    <Workspace title="Overview" groups={groups} activeHref="/" roleLabel="Signed out">
      <form aria-busy={pending}>
        <ValidationSummary failedResult={failedAttempt === undefined ? undefined : {
          attemptId: failedAttempt, errors: currentErrors,
        }} />
        <TextField
          id="example"
          label="Description"
          hint="Describe the issue."
          error={failedAttempt === undefined ? undefined : currentErrors[0].message}
        />
      </form>
    </Workspace>
  );
  const { rerender } = render(renderForm());
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Description' });
  await user.type(field, 'Draft');

  rerender(renderForm(1));
  const summary = screen.getByRole('region', { name: 'Check the submitted information' });
  expect(document.activeElement).toBe(summary);
  expect(screen.getByRole('link', {
    name: 'Enter a longer description. Include the room number.',
  }).getAttribute('href')).toBe('#example');
  expect(field.getAttribute('aria-invalid')).toBe('true');
  expect(field.value).toBe('Draft');

  field.focus();
  rerender(renderForm(1, true));
  expect(document.activeElement).toBe(field);
  const updatedErrors = [{ fieldId: 'example', message: 'Include the location.' }];
  rerender(renderForm(1, true, updatedErrors));
  expect(document.activeElement).toBe(field);
  rerender(renderForm(2, false, updatedErrors));
  expect(document.activeElement).toBe(summary);
  expect(field.value).toBe('Draft');
});

/** fd747de261a14e94a5e568c2571c9697 / TASK-002 / AC-002: heading focus after rail navigation. */
test('focuses a newly mounted destination once after keyboard navigation', async () => {
  const user = userEvent.setup();
  const initialUrl = window.location.href;
  const destination = '/guidance';
  const links = [{ label: 'Help', links: [{ label: 'Guidance', href: destination }] }];
  const source = render(
    <div onClick={(event) => event.preventDefault()}>
      <Workspace title="Overview" activeHref="/" groups={links} roleLabel="Signed out">
        <p>Overview content</p>
      </Workspace>
    </div>,
  );

  try {
    screen.getByRole('link', { name: 'Guidance' }).focus();
    await user.keyboard('{Enter}');
    source.unmount();
    window.history.replaceState(null, '', destination);

    const renderDestination = (content: string) => (
      <StrictMode>
        <Workspace title="Guidance" activeHref={destination} groups={links} roleLabel="Signed out">
          <p>{content}</p>
        </Workspace>
      </StrictMode>
    );
    const page = render(renderDestination('Guidance content'));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Guidance' }));

    const guidanceLink = screen.getByRole('link', { name: 'Guidance' });
    guidanceLink.focus();
    page.rerender(renderDestination('Updated guidance'));
    expect(document.activeElement).toBe(guidanceLink);

    page.unmount();
    render(renderDestination('Direct navigation'));
    expect(document.activeElement).not.toBe(screen.getByRole('heading', { name: 'Guidance' }));
  } finally {
    window.history.replaceState(null, '', initialUrl);
    window.sessionStorage.clear();
  }
});

/** fd747de261a14e94a5e568c2571c9697 / TASK-002 / AC-002: modal dismissal restores opener focus. */
test('focuses Cancel when the dialog opens and restores the opener on dismissal', async () => {
  const user = userEvent.setup();
  await act(async () => { render(<App />); });
  const dialog = document.querySelector('dialog')!;
  Object.defineProperties(dialog, {
    showModal: { value: () => dialog.setAttribute('open', '') },
    close: { value: () => dialog.removeAttribute('open') },
  });
  const opener = screen.getByRole('button', { name: 'Access information' });

  opener.focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(dialog.open).toBe(false);
  expect(document.activeElement).toBe(opener);

  await user.keyboard('{Enter}');
  await user.keyboard('{Enter}');
  expect(dialog.open).toBe(false);
  expect(document.activeElement).toBe(opener);
});
