/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MeetingDocButton } from './MeetingDocButton';

const PATH = 'meetings/Context Accelerator/Meeting 1.md';
const DOC_URL = 'https://docs.google.com/document/d/abc/edit';

/** A tab as window.open gives it: about:blank we may write into. */
function fakeTab() {
  return {
    closed: false,
    opener: {} as unknown,
    location: { href: 'about:blank' },
    document: { title: '', body: { textContent: '', style: {} as Record<string, string> } },
    close: vi.fn(function (this: { closed: boolean }) { this.closed = true; }),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let openMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>(async () => Response.json({ url: DOC_URL, document_id: 'abc' }));
  vi.stubGlobal('fetch', fetchMock);
  openMock = vi.fn(() => fakeTab());
  vi.spyOn(window, 'open').mockImplementation(openMock as unknown as typeof window.open);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MeetingDocButton', () => {
  it('sends the editor\'s current text and sends the tab opened on the click to the new document', async () => {
    const user = userEvent.setup();
    let text = 'old text';
    const tab = fakeTab();
    openMock.mockReturnValue(tab);
    render(<MeetingDocButton path={PATH} getText={() => text} />);

    text = '# Agenda\n{++unsynced edit++}';
    await user.click(screen.getByRole('button', { name: 'Create Google Doc' }));

    expect(openMock).toHaveBeenCalledWith('', '_blank');
    expect(tab.opener).toBeNull();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/meeting-doc-preview');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ path: PATH, text: '# Agenda\n{++unsynced edit++}' });

    expect(await screen.findByText('Google Doc created')).toBeInTheDocument();
    expect(tab.location.href).toBe(DOC_URL);
    expect(tab.close).not.toHaveBeenCalled();
    expect(screen.getByText(/It opened in a new tab/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Open the Google Doc' });
    expect(link).toHaveAttribute('href', DOC_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('is disabled and says "Creating…" while the platform renders', async () => {
    const user = userEvent.setup();
    const answer = deferred<Response>();
    fetchMock.mockReturnValue(answer.promise);
    render(<MeetingDocButton path={PATH} getText={() => 'x'} />);

    await user.click(screen.getByRole('button', { name: 'Create Google Doc' }));

    const button = screen.getByRole('button', { name: 'Creating…' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    await user.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    answer.resolve(Response.json({ url: DOC_URL, document_id: 'abc' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create Google Doc' })).toBeEnabled());
  });

  it('shows the link when the browser blocked the tab', async () => {
    const user = userEvent.setup();
    openMock.mockReturnValue(null);
    render(<MeetingDocButton path={PATH} getText={() => 'x'} />);

    await user.click(screen.getByRole('button', { name: 'Create Google Doc' }));

    expect(await screen.findByText(/blocked the new tab/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the Google Doc' })).toHaveAttribute('href', DOC_URL);
  });

  it('offers just the link when the waiting tab was closed meanwhile', async () => {
    const user = userEvent.setup();
    const tab = fakeTab();
    openMock.mockReturnValue(tab);
    const answer = deferred<Response>();
    fetchMock.mockReturnValue(answer.promise);
    render(<MeetingDocButton path={PATH} getText={() => 'x'} />);

    await user.click(screen.getByRole('button', { name: 'Create Google Doc' }));
    tab.closed = true;
    answer.resolve(Response.json({ url: DOC_URL, document_id: 'abc' }));

    expect(await screen.findByText('Google Doc created')).toBeInTheDocument();
    expect(tab.location.href).toBe('about:blank');
    expect(screen.queryByText(/opened in a new tab|blocked/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the Google Doc' })).toHaveAttribute('href', DOC_URL);
  });

  it('shows the platform\'s messages on an error and closes the waiting tab', async () => {
    const user = userEvent.setup();
    const tab = fakeTab();
    openMock.mockReturnValue(tab);
    fetchMock.mockResolvedValue(Response.json({ errors: ['Line 3: unknown section "Foo"', 'Missing title'] }, { status: 422 }));
    render(<MeetingDocButton path={PATH} getText={() => 'x'} />);

    await user.click(screen.getByRole('button', { name: 'Create Google Doc' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not create the Google Doc');
    expect(alert).toHaveTextContent('Line 3: unknown section "Foo"');
    expect(alert).toHaveTextContent('Missing title');
    expect(tab.close).toHaveBeenCalled();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says what went wrong when the editor server cannot be reached', async () => {
    const user = userEvent.setup();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<MeetingDocButton path={PATH} getText={() => 'x'} />);

    await user.click(screen.getByRole('button', { name: 'Create Google Doc' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the editor server: Failed to fetch');
  });

  it('keeps an accessible name when only the icon shows', () => {
    render(<MeetingDocButton path={PATH} getText={() => 'x'} iconOnly />);
    expect(screen.getByRole('button', { name: 'Create Google Doc' })).toBeInTheDocument();
    expect(screen.queryByText('Create Google Doc')).not.toBeInTheDocument();
  });
});
