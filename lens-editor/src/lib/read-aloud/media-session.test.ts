import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReadAloudEngine, ReadAloudSnapshot } from './engine';
import { bindMediaSession, playbackFor } from './media-session';

/** A stand-in engine: a snapshot store plus the controls the keys call. */
function fakeEngine() {
  let snap = { status: 'idle', open: false } as ReadAloudSnapshot;
  const listeners = new Set<() => void>();
  const engine = {
    subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    getSnapshot: () => snap,
    play: vi.fn(),
    pause: vi.fn(),
    skip: vi.fn(),
    stop: vi.fn(),
  };
  const set = (patch: Partial<ReadAloudSnapshot>) => {
    snap = { ...snap, ...patch };
    for (const fn of listeners) fn();
  };
  return { engine: engine as unknown as ReadAloudEngine, mock: engine, set };
}

describe('read-aloud media session', () => {
  const handlers = new Map<string, (() => void) | null>();
  const mediaSession = {
    playbackState: 'none',
    metadata: null as unknown,
    setActionHandler: (action: string, fn: (() => void) | null) => handlers.set(action, fn),
  };
  let play: ReturnType<typeof vi.spyOn>;
  let pause: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    handlers.clear();
    mediaSession.playbackState = 'none';
    Object.defineProperty(navigator, 'mediaSession', { value: mediaSession, configurable: true });
    URL.createObjectURL ??= () => 'blob:silence';
    play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (navigator as { mediaSession?: unknown }).mediaSession;
  });

  it('maps engine status to the OS playback state', () => {
    expect(playbackFor('playing', true)).toBe('playing');
    expect(playbackFor('loading', true)).toBe('playing');
    expect(playbackFor('paused', true)).toBe('paused');
    expect(playbackFor('idle', true)).toBe('paused');
    expect(playbackFor('idle', false)).toBe('none');
  });

  it('sends the media keys to the engine while it reads', () => {
    const { engine, mock, set } = fakeEngine();
    const unbind = bindMediaSession(engine);
    expect(handlers.get('pause')).toBeUndefined();

    set({ status: 'playing', open: true });
    expect(play).toHaveBeenCalledTimes(1);
    expect(mediaSession.playbackState).toBe('playing');

    handlers.get('pause')!();
    expect(mock.pause).toHaveBeenCalled();
    set({ status: 'paused' });
    expect(pause).toHaveBeenCalled();
    expect(mediaSession.playbackState).toBe('paused');

    handlers.get('play')!();
    expect(mock.play).toHaveBeenCalled();
    handlers.get('nexttrack')!();
    expect(mock.skip).toHaveBeenCalledWith(1);
    handlers.get('previoustrack')!();
    expect(mock.skip).toHaveBeenCalledWith(-1);

    // Closing the bar gives the keys back.
    set({ status: 'idle', open: false });
    expect(mediaSession.playbackState).toBe('none');
    expect(handlers.get('play')).toBeNull();
    unbind();
  });

  it('the engine that last started playing owns the keys', () => {
    const a = fakeEngine();
    const b = fakeEngine();
    const unbindA = bindMediaSession(a.engine);
    const unbindB = bindMediaSession(b.engine);
    a.set({ status: 'playing', open: true });
    b.set({ status: 'playing', open: true });
    handlers.get('pause')!();
    expect(b.mock.pause).toHaveBeenCalled();
    expect(a.mock.pause).not.toHaveBeenCalled();
    // A cleanup by the engine that lost the keys leaves them with the owner.
    unbindA();
    expect(handlers.get('pause')).not.toBeNull();
    unbindB();
    expect(handlers.get('pause')).toBeNull();
  });
});
