/**
 * Media keys for read-aloud: the keyboard's play/pause, next and previous
 * keys, headset and Bluetooth buttons, and the OS's media controls.
 *
 * The narration plays through Web Audio (player.ts), which browsers never
 * treat as media: the keys went on controlling whatever held them before
 * (e.g. Spotify). So, as lens-platform's reader does
 * (web_frontend/src/lib/immersion/mediaElements.ts and lib/appMedia.ts), a
 * hidden <audio> element loops a silent WAV in step with the reading, which
 * gives the tab the media session, and navigator.mediaSession's handlers
 * send the keys to the engine. The narration itself still goes straight
 * from the worklet to the speakers.
 *
 * One engine owns the session at a time, the one playing (the app mounts
 * only one: the Markdown editor or the HTML editor).
 */

import type { ReadAloudEngine, ReadAloudStatus } from './engine';

const ELEMENT_ID = 'lens-read-aloud-media-focus';

type Playback = 'playing' | 'paused' | 'none';

const ACTIONS: MediaSessionAction[] = ['play', 'pause', 'nexttrack', 'previoustrack', 'stop'];

let silentWavUrl: string | null = null;

/** 10 s of 8-bit mono silence as a WAV (over Chrome's 5-second minimum for a media session). */
function getSilentWavUrl(): string {
  if (silentWavUrl) return silentWavUrl;
  const sampleRate = 8000;
  const dataLen = sampleRate * 10;
  const buf = new Uint8Array(44 + dataLen);
  const view = new DataView(buf.buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i);
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true); // byte rate (8-bit mono)
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataLen, true);
  buf.fill(0x80, 44); // unsigned 8-bit midpoint = silence
  silentWavUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  return silentWavUrl;
}

function focusElement(): HTMLAudioElement {
  let el = document.getElementById(ELEMENT_ID) as HTMLAudioElement | null;
  if (!el) {
    el = document.createElement('audio');
    el.id = ELEMENT_ID;
    el.setAttribute('playsinline', '');
    // Hidden but in layout: iOS ignores display:none audio for the media session.
    Object.assign(el.style, { position: 'fixed', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' });
    el.loop = true;
    el.src = getSilentWavUrl();
    document.body.appendChild(el);
  }
  return el;
}

function session(): MediaSession | null {
  return typeof navigator !== 'undefined' && 'mediaSession' in navigator ? navigator.mediaSession : null;
}

/** What the OS should show for an engine status. Stopped (or read to the
 *  end) is none, so the keys go back to other players. */
export function playbackFor(status: ReadAloudStatus): Playback {
  if (status === 'playing' || status === 'loading') return 'playing';
  if (status === 'paused') return 'paused';
  return 'none';
}

let owner: ReadAloudEngine | null = null;

function setHandlers(engine: ReadAloudEngine | null) {
  const s = session();
  if (!s) return;
  const run: Partial<Record<MediaSessionAction, () => void>> = engine
    ? {
        play: () => engine.play(),
        pause: () => engine.pause(),
        nexttrack: () => engine.skip(1),
        previoustrack: () => engine.skip(-1),
        stop: () => engine.stop(),
      }
    : {};
  for (const action of ACTIONS) {
    try {
      s.setActionHandler(action, run[action] ?? null);
    } catch {
      // A browser without this action.
    }
  }
}

function apply(playback: Playback) {
  const el = focusElement();
  // An autoplay refusal outside a gesture is fine: the keys then go elsewhere.
  if (playback === 'playing') void el.play()?.catch(() => {});
  else el.pause();
  const s = session();
  if (!s) return;
  s.playbackState = playback;
  if (playback === 'playing' && typeof MediaMetadata !== 'undefined') {
    s.metadata = new MediaMetadata({ title: document.title || 'Lens Editor', artist: 'Read aloud' });
  }
  if (playback === 'none') s.metadata = null;
}

/**
 * Route the media keys to `engine` while it reads or is paused. Returns the cleanup; call it when the engine is destroyed.
 */
export function bindMediaSession(engine: ReadAloudEngine): () => void {
  if (typeof document === 'undefined') return () => {};
  /** The state last applied while this engine owned the session. */
  let last: Playback | null = null;
  const sync = () => {
    const playback = playbackFor(engine.getSnapshot().status);
    // Playing claims the session, also back from another engine that took it.
    if (playback === 'playing' && owner !== engine) {
      owner = engine;
      last = null;
      setHandlers(engine);
    }
    if (owner !== engine || playback === last) return;
    last = playback;
    apply(playback);
    if (playback === 'none') {
      owner = null;
      setHandlers(null);
    }
  };
  const unsubscribe = engine.subscribe(sync);
  sync();
  return () => {
    unsubscribe();
    if (owner !== engine) return;
    owner = null;
    setHandlers(null);
    apply('none');
  };
}
