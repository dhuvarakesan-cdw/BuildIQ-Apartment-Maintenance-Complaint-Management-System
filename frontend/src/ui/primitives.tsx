import { useEffect, useId, useRef } from 'react';
import type { ComponentProps, ReactNode } from 'react';

type Tone = 'neutral' | 'success' | 'warning' | 'danger';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className="badge" data-tone={tone}>{children}</span>;
}

export function Panel({ children, title, id }: { children: ReactNode; title: string; id?: string }) {
  const headingId = useId();

  return (
    <section className="panel" aria-labelledby={id ?? headingId}>
      <h2 id={id ?? headingId} tabIndex={id ? -1 : undefined}>{title}</h2>
      {children}
    </section>
  );
}

export function Card({ children, title }: { children: ReactNode; title: string }) {
  return (
    <article className="card">
      <h3>{title}</h3>
      {children}
    </article>
  );
}

export function Notice({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <div className="notice" data-tone={tone}>{children}</div>;
}

export function StatusRegion({ children }: { children: ReactNode }) {
  return <div role="status" aria-atomic="true">{children}</div>;
}

export function TableRegion({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="table-region" role="region" aria-label={label} tabIndex={0}>
      <table aria-label={label}>{children}</table>
    </div>
  );
}

type TextFieldProps = Omit<ComponentProps<'input'>, 'aria-invalid'> & {
  label: string;
  hint?: string;
  error?: string;
};

export function TextField({
  label, hint, error, id, 'aria-describedby': describedBy, ...inputProps
}: TextFieldProps) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const hintId = `${fieldId}-hint`;
  const errorId = `${fieldId}-error`;
  const description = [describedBy, hint && hintId, error && errorId].filter(Boolean).join(' ');

  return (
    <div className="field">
      <label htmlFor={fieldId}>{label}</label>
      {hint && <p className="field-hint" id={hintId}>{hint}</p>}
      <input
        {...inputProps}
        id={fieldId}
        aria-invalid={error ? true : undefined}
        aria-describedby={description || undefined}
      />
      {error && <p className="field-error" id={errorId}>{error}</p>}
    </div>
  );
}

interface ValidationSummaryProps {
  failedResult?: {
    attemptId: number;
    errors: readonly { fieldId: string; message: string }[];
  };
}

export function ValidationSummary({ failedResult }: ValidationSummaryProps) {
  const headingId = useId();
  const summary = useRef<HTMLElement>(null);
  const lastFocusedAttempt = useRef<number>(null);
  const failedAttempt = failedResult?.attemptId;
  const hasErrors = Boolean(failedResult?.errors.length);

  useEffect(() => {
    if (hasErrors && failedAttempt !== undefined && failedAttempt !== lastFocusedAttempt.current) {
      lastFocusedAttempt.current = failedAttempt;
      summary.current?.focus();
    }
  }, [hasErrors, failedAttempt]);

  if (!failedResult || !hasErrors) {
    return null;
  }

  const messagesByField = new Map<string, string[]>();
  failedResult.errors.forEach(({ fieldId, message }) => {
    const messages = messagesByField.get(fieldId);
    if (messages) {
      messages.push(message);
    } else {
      messagesByField.set(fieldId, [message]);
    }
  });

  return (
    <section
      className="notice"
      data-tone="danger"
      aria-labelledby={headingId}
      tabIndex={-1}
      ref={summary}
    >
      <h2 id={headingId}>Check the submitted information</h2>
      <ul>
        {Array.from(messagesByField, ([fieldId, messages]) => (
          <li key={fieldId}><a href={`#${fieldId}`}>{messages.join(' ')}</a></li>
        ))}
      </ul>
    </section>
  );
}

interface ModalProps {
  open: boolean;
  title: string;
  onDismiss: () => void;
  dismissDisabled?: boolean;
  children: ReactNode;
}

export function Modal({ open, title, onDismiss, dismissDisabled = false, children }: ModalProps) {
  const headingId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!open || !element) {
      return undefined;
    }

    const opener = document.activeElement;
    element.showModal();
    cancel.current?.focus();

    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, [open]);

  return (
    <dialog className="modal" ref={dialog} aria-labelledby={headingId} onCancel={(event) => {
      event.preventDefault();
      if (!dismissDisabled) onDismiss();
    }}>
      <h2 id={headingId}>{title}</h2>
      {children}
      <div className="modal-actions">
        <button className="button" type="button" ref={cancel} onClick={onDismiss}
          disabled={dismissDisabled}>Cancel</button>
      </div>
    </dialog>
  );
}
