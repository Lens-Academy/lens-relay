import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../Icon';
import { createMeetingDocPreview, type MeetingDocResult } from '../../lib/meeting-doc-api';

interface MeetingDocButtonProps {
  /** The meeting doc's path inside Lens Edu, `meetings/.../X.md` (meetingDocPath). */
  path: string;
  /** The editor's text right now, unsaved and unsynced edits included. */
  getText: () => string;
  /** Show only the icon (a narrow top bar). */
  iconOnly?: boolean;
}

/**
 * Top bar button on meeting docs: renders the editor's current text into a
 * new Google Doc through the platform and opens it in a new tab. The tab is
 * opened on the click itself (a tab opened after a minute of waiting is what
 * popup blockers stop) and pointed at the document when it is ready; the link
 * is also shown under the button, in case the browser blocked the tab.
 */
export function MeetingDocButton({ path, getText, iconOnly = false }: MeetingDocButtonProps) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MeetingDocResult | null>(null);
  /** Where the document went: its own tab, a tab the browser blocked, or a tab closed while waiting. */
  const [tabState, setTabState] = useState<'opened' | 'blocked' | 'closed'>('opened');
  const [position, setPosition] = useState<{ top: number; right: number }>({ top: 0, right: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // A click outside the panel closes it.
  useEffect(() => {
    if (!result) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !panelRef.current?.contains(target)) setResult(null);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [result]);

  const create = async () => {
    if (busy) return;
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) setPosition({ top: rect.bottom + 4, right: Math.max(8, window.innerWidth - rect.right) });
    const text = getText();
    const tab = openWaitingTab();
    setBusy(true);
    setResult(null);
    const next = await createMeetingDocPreview(path, text);
    if (next.kind === 'ok' && tab && !tab.closed) {
      tab.location.href = next.url;
    } else {
      tab?.close();
    }
    if (!mounted.current) return;
    setTabState(!tab ? 'blocked' : next.kind === 'ok' && !tab.closed ? 'opened' : 'closed');
    setBusy(false);
    setResult(next);
  };

  const label = busy ? 'Creating…' : 'Create Google Doc';
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={create}
        disabled={busy}
        aria-busy={busy}
        aria-label={iconOnly ? label : undefined}
        title={busy
          ? 'Rendering this meeting doc into a Google Doc (up to a minute)'
          : 'Render this meeting doc, unsaved edits included, into a new Google Doc'}
        className="lens-topbar-button disabled:cursor-default disabled:opacity-60"
      >
        <Icon name={busy ? 'loader' : 'file-text'} className={`w-4 h-4${busy ? ' animate-spin' : ''}`} />
        {!iconOnly && <span>{label}</span>}
      </button>
      {result && createPortal(
        <div
          ref={panelRef}
          role={result.kind === 'error' ? 'alert' : 'status'}
          className="fixed z-[1000] w-80 rounded-md border border-gray-200 bg-white p-3 text-sm shadow-lg"
          style={{ top: position.top, right: position.right }}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              {result.kind === 'ok' ? (
                <>
                  <p className="font-medium text-gray-900">Google Doc created</p>
                  <p className="mt-1 text-gray-600">
                    {tabState === 'opened' ? 'It opened in a new tab. ' : tabState === 'blocked' ? 'Your browser blocked the new tab. ' : ''}
                    <a href={result.url} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline">
                      Open the Google Doc
                    </a>
                  </p>
                </>
              ) : (
                <>
                  <p className="font-medium text-red-700">Could not create the Google Doc</p>
                  <ul className="mt-1 list-disc space-y-1 pl-4 text-gray-700">
                    {result.messages.map((message, i) => <li key={i} className="break-words">{message}</li>)}
                  </ul>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={() => setResult(null)}
              aria-label="Close"
              className="lens-icon-button -mr-1 -mt-1 h-6 w-6 flex-none"
            >
              <Icon name="x" className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/**
 * A new tab that says it is waiting, opened while the click still counts as
 * the user's, or null when the browser blocks it. It is ours (about:blank,
 * same origin) until it is sent to the document; `opener` is cut first, so
 * the document cannot reach back into the editor.
 */
function openWaitingTab(): Window | null {
  let tab: Window | null = null;
  try {
    tab = window.open('', '_blank');
  } catch {
    return null;
  }
  if (!tab) return null;
  try {
    tab.opener = null;
    tab.document.title = 'Creating Google Doc…';
    tab.document.body.textContent = 'Creating the Google Doc… This tab opens it when it is ready (up to a minute).';
    tab.document.body.style.font = '16px system-ui, sans-serif';
    tab.document.body.style.margin = '40px';
  } catch {
    // Some browsers do not let us write into the tab; it still opens the document.
  }
  return tab;
}
