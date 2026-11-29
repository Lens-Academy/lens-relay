/**
 * CommentsLayer — shared container for comment cards in the margin.
 *
 * Accepts a pre-built ThreadView[] from the caller (via criticmarkupAdapter or
 * any other source) and owns focus state + PAV layout. No yText dependency.
 */

import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useImperativeHandle,
  forwardRef,
  type RefObject,
  type ReactElement,
} from 'react';
import { CommentCard } from './CommentCard';
import { AddCommentForm } from './AddCommentForm';
import { computeWeightedLayout, type LayoutItem } from '../../lib/weighted-pav-layout';
import type { ThreadKey, ThreadView, MessageView, ScrollSource, ThreadActions } from './types';

const CARD_GAP = 10;
const DEFAULT_CARD_HEIGHT = 100;
/** Padding between the column edges and the first/last card when clamped. */
const EDGE_PADDING = 12;
/** Scroll distance over which the at-top / at-bottom clamp fades in. */
const EDGE_TRANSITION_PX = 250;
/** How long a new comment closed unsent is offered again (ms). */
const UNSENT_KEPT_MS = 2 * 60_000;
/** Cards beyond N viewports above (and N+1 below) get weight 0 (no pull). */
const ACTIVE_WINDOW_MULTIPLIER = 2;

export interface CommentsLayerHandle {
  /** Idempotent set (not toggle). Focusing same key twice is a no-op.
   *  Use for programmatic focus (e.g. just-created comments) where unfocus is undesired. */
  focusThread(key: ThreadKey): void;
  /** Toggle focus: focuses the thread, or unfocuses if it is already focused.
   *  Use for user-driven badge clicks so they mirror sidebar-card click behaviour. */
  toggleFocus(key: ThreadKey): void;
  /** Closes the open thread, if any (a click in other text of the page). */
  clearFocus(): void;
  /** Opens the add-comment form anchored at the cursor returned by
   *  `getInsertKey`. No-op if the getter is omitted or returns null. */
  openAddForm(): void;
}

export interface CommentsLayerProps {
  threads: ThreadView[];
  /** Cards show their thread's number, as the page's markers do (HTML pages);
   *  not where the text a comment is on marks it (the markdown editor) */
  numbered?: boolean;
  /** Adds the current user's emoji reaction to a message, or takes it back */
  onReact?: (message: MessageView, emoji: string) => void;
  /** Resolve a thread key to a screen y, or null if not currently rendered. */
  resolveAnchorY: (key: ThreadKey) => number | null;
  /** Current visible viewport in the same coordinate space as resolveAnchorY. */
  getViewportRect: () => { top: number; height: number };
  /** ScrollSource wired to the editor scroll container. */
  scrollSource: ScrollSource;
  /** Editor root element; the layer toggles data-comment-focused on matching badges. */
  editorRootRef?: RefObject<HTMLElement | null>;
  /** Called when focused thread changes (or clears). */
  onFocusChange?: (key: ThreadKey | null) => void;
  /** Called with the open thread's key whenever it changes: opened, closed, moved by
   *  an edit above it, or gone (deleted, resolved by someone else). The markdown
   *  editor draws the open thread from it (setFocusedComment). */
  onOpenThreadChange?: (key: ThreadKey | null) => void;
  onReply: (thread: ThreadView, body: string) => void;
  onEdit: (message: MessageView, newBody: string) => void;
  onDelete: (message: MessageView) => void;
  /** Add-comment UI shown only when both provided. */
  getInsertKey?: () => ThreadKey | null;
  /** May return the new thread's key, when it isn't the insert key (the comment highlights text) */
  onAddComment?: (key: ThreadKey, body: string) => ThreadKey | void;
  /** Resolve / re-attach actions passed to every card. */
  actions?: ThreadActions;
  /** A comment being written at an anchor (resolveAnchorY(draft.key) places it). */
  draft?: DraftComment | null;
  /** Shown when there are no threads. */
  emptyHint?: string;
}

export interface DraftComment {
  key: ThreadKey;
  /** What is being commented on, quoted above the form. */
  target: string;
  warning?: string;
  /** Text to start from (a draft kept from an earlier cancel). */
  initialText?: string;
  onSubmit: (body: string) => void;
  onCancel: (unsent: string) => void;
}

/** Clamp a value to [0, 1]. */
/** A card's key for its measured height: its root comment, which lasts through edits. */
function heightKey(thread: ThreadView): string {
  return `thread:${thread.root.id}`;
}
const DRAFT_HEIGHT_KEY = 'draft';

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

export const CommentsLayer = forwardRef<CommentsLayerHandle, CommentsLayerProps>(function CommentsLayer(props, handleRef): ReactElement {
  const {
    threads,
    resolveAnchorY,
    getViewportRect,
    scrollSource,
    editorRootRef,
    onFocusChange,
    onOpenThreadChange,
    onReply,
    onEdit,
    onDelete,
    getInsertKey,
    onAddComment,
    actions,
    draft,
    emptyHint = 'No comments yet. Select text and choose Add comment (Ctrl+Shift+M).',
    numbered = true,
    onReact,
  } = props;

  // getInsertKey identity may change every render (callers commonly pass
  // an inline arrow). Mirror through a ref so handle methods and click handlers
  // always see the latest function without threading it into deps.
  const getInsertKeyRef = useRef(getInsertKey);
  getInsertKeyRef.current = getInsertKey;

  const layerRef = useRef<HTMLDivElement | null>(null);

  // The open thread, by its key and its root comment: the key is an offset that
  // moves when anyone types above, so the root finds the thread again and the
  // card stays open with its reply bar
  const [focus, setFocus] = useState<{ key: ThreadKey; rootId?: string } | null>(null);
  const focusedThreadKey = focus == null
    ? null
    : (focus.rootId != null ? threads.find((t) => t.root.id === focus.rootId)?.key : undefined)
      ?? (threads.some((t) => t.key === focus.key) ? focus.key : null);

  // Helper: set focus and fire callback. The threads are read from a ref: the
  // handle below keeps the applyFocus of the render it was made in, whose
  // threads could be from before the page synced (none). The open thread was
  // then kept without its root, and the first edit above it by anyone closed it.
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  // `created`: a thread just written, not in `threads` yet, whose key may
  // still be another thread's (the one it was written in front of): its root
  // is looked up once the threads have changed (below)
  const threadsBeforeCreate = useRef<ThreadView[] | null>(null);
  const applyFocus = (key: ThreadKey | null, created = false) => {
    threadsBeforeCreate.current = created ? threadsRef.current : null;
    setFocus(key == null ? null : { key, rootId: created ? undefined : threadsRef.current.find((t) => t.key === key)?.root.id });
    onFocusChange?.(key);
  };
  useEffect(() => {
    if (focus == null || focus.rootId != null || threads === threadsBeforeCreate.current) return;
    threadsBeforeCreate.current = null;
    const root = threads.find((t) => t.key === focus.key)?.root.id;
    if (root != null) setFocus({ key: focus.key, rootId: root });
  }, [focus, threads]);

  // The handle closes over the current render's focusedThreadKey so toggle
  // logic uses fresh state.
  useImperativeHandle(handleRef, () => ({
    focusThread(key: ThreadKey) {
      // Idempotent set — focusing same key twice is a no-op.
      if (key !== focusedThreadKey) {
        applyFocus(key);
      }
    },
    toggleFocus(key: ThreadKey) {
      applyFocus(focusedThreadKey === key ? null : key);
    },
    clearFocus() {
      if (focusedThreadKey != null) applyFocus(null);
    },
    openAddForm() {
      const key = getInsertKeyRef.current?.();
      if (key == null) return;
      setPendingInsertKey(key);
      setShowAddForm(true);
    },
  }), [focusedThreadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    onOpenThreadChange?.(focusedThreadKey);
  }, [focusedThreadKey, onOpenThreadChange]);

  // Toggle the data-comment-focused attribute on matching markers, for
  // renderers that don't draw it themselves (the Edu editor's sections).
  useEffect(() => {
    const root = editorRootRef?.current;
    if (!root) return;
    root.querySelectorAll('[data-comment-focused]').forEach((el) => {
      delete (el as HTMLElement).dataset.commentFocused;
    });
    if (focusedThreadKey != null) {
      root
        .querySelectorAll(`[data-comment-from="${focusedThreadKey}"]`)
        .forEach((el) => { (el as HTMLElement).dataset.commentFocused = ''; });
    }
  }, [focusedThreadKey, editorRootRef]);

  // Escape closes the open thread, unless something else used the key (the
  // reply bar's Escape leaves the bar first) or it was pressed in another field
  const focusedForKeys = useRef(focusedThreadKey);
  focusedForKeys.current = focusedThreadKey;
  const applyFocusRef = useRef(applyFocus);
  applyFocusRef.current = applyFocus;
  useEffect(() => {
    if (focusedThreadKey == null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || focusedForKeys.current == null) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, select, [role="dialog"], [role="menu"]')) return;
      if (target?.isContentEditable && !target.closest('.cm-editor')) return;
      applyFocusRef.current(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [focusedThreadKey]);

  const [showAddForm, setShowAddForm] = useState(false);
  // Captured at the moment the form opens, so a cursor move while typing
  // doesn't relocate the insertion target.
  const [pendingInsertKey, setPendingInsertKey] = useState<ThreadKey | null>(null);

  // A new comment closed unsent (Escape or Cancel) comes back in the next new
  // comment's form for a while, so a slip of the key loses nothing
  const unsentRef = useRef<{ text: string; at: number } | null>(null);
  const keptUnsent = (): string => {
    const kept = unsentRef.current;
    return kept && Date.now() - kept.at < UNSENT_KEPT_MS ? kept.text : '';
  };
  const cancelAdd = (unsent: string) => {
    unsentRef.current = unsent.trim() ? { text: unsent, at: Date.now() } : null;
    setShowAddForm(false);
    setPendingInsertKey(null);
  };

  const handleAddSubmit = (content: string) => {
    const key = pendingInsertKey;
    if (key == null || !onAddComment) return;
    unsentRef.current = null;
    const created = onAddComment(key, content);
    setShowAddForm(false);
    setPendingInsertKey(null);
    applyFocus(typeof created === 'string' ? created : key, true);
  };

  // Card heights by the card's lasting identity (heightKey), not by thread.key:
  // the key is an offset that moves with every keystroke above the thread, so
  // keyed by it every card above someone typing lost its height for a frame,
  // was laid out at DEFAULT_CARD_HEIGHT and jumped (Luc, 29 Nov 2026).
  const cardHeightsRef = useRef(new Map<string, number>());
  const [layoutTick, setLayoutTick] = useState(0);

  const observersRef = useRef(new Map<string, ResizeObserver>());

  const attachObserver = (el: HTMLDivElement | null, key: string) => {
    const existing = observersRef.current.get(key);
    if (existing) {
      existing.disconnect();
      observersRef.current.delete(key);
    }
    if (!el) return;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const h = entry.contentRect.height;
        const prev = cardHeightsRef.current.get(key);
        if (prev !== h) {
          cardHeightsRef.current.set(key, h);
          setLayoutTick((t) => t + 1);
        }
      }
    });
    ro.observe(el);
    observersRef.current.set(key, ro);
  };

  useEffect(() => {
    return () => {
      observersRef.current.forEach((ro) => ro.disconnect());
      observersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    let rafId: number | null = null;
    const bump = () => {
      if (rafId != null) return; // already queued
      rafId = requestAnimationFrame(() => {
        rafId = null;
        setLayoutTick((t) => t + 1);
      });
    };
    const unsub = scrollSource.subscribe(bump);
    return () => { unsub(); if (rafId != null) cancelAnimationFrame(rafId); };
  }, [scrollSource]);

  const [layoutMap, setLayoutMap] = useState<Map<ThreadKey, number>>(new Map());

  // Stable dep for the layout effect — changes only when the thread set changes.
  const threadKeys = threads.map((t) => t.key).join(',') + (draft ? `|${draft.key}` : '');

  // Resolve a thread's screen-y. Orphans (anchor not currently rendered) pin
  // synthetically to the top of the visible editor area, so they appear at
  // the top of the sidebar and PAV stacks any subsequent ones below them.
  const anchorYFor = (thread: ThreadView, viewport: { top: number; height: number }): number | null => {
    if (thread.orphan) return viewport.top;
    return resolveAnchorY(thread.key);
  };

  useLayoutEffect(() => {
    const viewport = getViewportRect();
    const mid = viewport.height / 2;

    const items: LayoutItem<ThreadKey>[] = [];
    let anyPositiveWeight = false;
    for (const thread of threads) {
      const anchorY = anchorYFor(thread, viewport);
      if (anchorY == null) continue; // anchor unresolvable AND not orphan-pinned — skip

      // Skip threads far outside the active window entirely. They render at
      // their natural anchorY (off-screen) via the layoutMap.get(...) ?? anchorY
      // fallback. Including them with weight=0 would corrupt the PAV layout —
      // when *all* items have weight 0, the merge logic stacks them all at the
      // topmost anchorY, which can push early cards into the visible area when
      // the viewport sits in a gap between comments.
      const windowAbove = ACTIVE_WINDOW_MULTIPLIER * viewport.height;
      const windowBelow = (ACTIVE_WINDOW_MULTIPLIER + 1) * viewport.height;
      if (anchorY < viewport.top - windowAbove || anchorY > viewport.top + windowBelow) {
        continue;
      }

      // Distance-based weight inside the active window.
      const vy = anchorY - viewport.top;
      let weight = clamp01(1 - Math.abs(vy - mid) / (mid === 0 ? 1 : mid));

      // Focused thread is a hard pin.
      if (thread.key === focusedThreadKey) {
        weight = Number.POSITIVE_INFINITY;
      }

      if (weight > 0) anyPositiveWeight = true;

      items.push({
        key: thread.key,
        anchorY,
        height: cardHeightsRef.current.get(heightKey(thread)) ?? DEFAULT_CARD_HEIGHT,
        weight,
      });
    }

    if (draft) {
      // The comment being written is pinned to its anchor, like a focused card.
      const anchorY = resolveAnchorY(draft.key) ?? viewport.top;
      items.push({
        key: draft.key,
        anchorY,
        height: cardHeightsRef.current.get(DRAFT_HEIGHT_KEY) ?? DEFAULT_CARD_HEIGHT,
        weight: Number.POSITIVE_INFINITY,
      });
      anyPositiveWeight = true;
    }

    // If no item is in the viewport and no focused thread is pinned, every
    // weight is 0. computeWeightedLayout's all-zero merge branch collapses
    // every overlapping card onto the topmost anchorY and stacks the rest
    // downward — which, with cards 1-25 anchored ~2000px above the viewport,
    // drags the deep end of the stack visibly into the sidebar. Side-effect:
    // as you scroll through a gap between comments, the badges visible in the
    // sidebar slowly drift through the whole pre-gap range (1 → 25) until the
    // next comment enters the viewport and PAV gets a real pull again.
    // Bypass the layout entirely in this case — every card stays at its
    // natural off-viewport anchorY, where it isn't visible to the user.
    const result = anyPositiveWeight
      ? computeWeightedLayout({ items, gap: CARD_GAP })
      : new Map(items.map((it) => [it.key, it.anchorY]));

    // Edge clamp: near the top/bottom of the doc, shift all cards so the
    // first/last in-viewport card doesn't go off screen. Blended linearly over
    // EDGE_TRANSITION_PX (no discontinuity). Skipped when a thread is focused
    // in the viewport — its hard pin to its anchor takes precedence.
    const minTop = viewport.top + EDGE_PADDING;
    const maxBottom = viewport.top + viewport.height - EDGE_PADDING;

    const inViewport = items
      .filter((it) => {
        const vy = it.anchorY - viewport.top;
        return vy >= 0 && vy <= viewport.height;
      })
      .sort((a, b) => a.anchorY - b.anchorY);

    const focusedInViewport =
      focusedThreadKey != null && inViewport.some((it) => it.key === focusedThreadKey);

    if (inViewport.length > 0 && !focusedInViewport) {
      const first = inViewport[0];
      const last = inViewport[inViewport.length - 1];
      const firstPos = result.get(first.key);
      const lastBot = (result.get(last.key) ?? 0) + last.height;

      const scrollTop = scrollSource.getScrollTop();
      const scrollMax = Math.max(0, scrollSource.getScrollHeight() - scrollSource.getClientHeight());
      const topness = clamp01((EDGE_TRANSITION_PX - scrollTop) / EDGE_TRANSITION_PX);
      const botness = clamp01(
        (scrollTop - (scrollMax - EDGE_TRANSITION_PX)) / EDGE_TRANSITION_PX,
      );

      const topShift = firstPos != null && firstPos < minTop ? minTop - firstPos : 0;
      const botShift = lastBot > maxBottom ? maxBottom - lastBot : 0;
      const shift = topShift * topness + botShift * botness;

      if (shift !== 0) {
        for (const k of result.keys()) {
          result.set(k, result.get(k)! + shift);
        }
      }
    }

    setLayoutMap(result);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKeys, focusedThreadKey, layoutTick]);

  const handleFocus = (key: ThreadKey) => {
    // Toggle on click: clicking the focused thread unfocuses it.
    const next = focusedThreadKey === key ? null : key;
    applyFocus(next);
  };

  const showAddButton = getInsertKey != null && onAddComment != null && !showAddForm;

  const currentViewport = getViewportRect();

  return (
    <div
      ref={layerRef}
      className="comments-layer"
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        pointerEvents: 'none',
        isolation: 'isolate',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          applyFocus(null);
        }
      }}
    >
      {showAddButton && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            const key = getInsertKeyRef.current?.();
            if (key == null) return;
            setPendingInsertKey(key);
            setShowAddForm(true);
          }}
          className="lens-comment-add"
        >
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.5 2.75h9a1.75 1.75 0 0 1 1.75 1.75v5.5A1.75 1.75 0 0 1 12.5 11.75H8.5l-3 2.5v-2.5h-2A1.75 1.75 0 0 1 1.75 10V4.5A1.75 1.75 0 0 1 3.5 2.75Z" />
            <path d="M8 5v4M6 7h4" />
          </svg>
          Add comment
        </button>
      )}

      {showAddForm && pendingInsertKey != null && (
        <div
          style={{ pointerEvents: 'auto', padding: '12px 8px 8px 16px', position: 'relative', zIndex: 2 }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="lens-comment-card is-open">
            <AddCommentForm
              onSubmit={handleAddSubmit}
              onCancel={cancelAdd}
              initialValue={keptUnsent()}
              placeholder="Add a comment…"
              submitLabel="Add"
              autoFocus
            />
          </div>
        </div>
      )}

      {draft && (() => {
        const anchorY = resolveAnchorY(draft.key) ?? currentViewport.top;
        const layoutY = layoutMap.get(draft.key) ?? anchorY;
        const layerTop = layerRef.current?.getBoundingClientRect().top ?? 0;
        return (
          <div
            key={`draft:${draft.key}`}
            data-comment-draft=""
            ref={(el) => attachObserver(el, DRAFT_HEIGHT_KEY)}
            style={{ position: 'absolute', top: Math.max(4, layoutY - layerTop), left: 4, right: 4, pointerEvents: 'auto', zIndex: 3 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="lens-comment-card is-open">
              <p className="lens-comment-quote mx-3 mt-2.5" title={draft.target}>
                {draft.target.length > 140 ? `${draft.target.slice(0, 139)}…` : draft.target}
              </p>
              {draft.warning && (
                <p className="mx-3 mt-1.5 rounded bg-amber-50 px-2 py-1 text-[11px] leading-snug text-amber-800">
                  {draft.warning}
                </p>
              )}
              <AddCommentForm
                onSubmit={draft.onSubmit}
                onCancel={draft.onCancel}
                initialValue={draft.initialText}
                placeholder="Add a comment…"
                submitLabel="Post"
                autoFocus
              />
            </div>
          </div>
        );
      })()}

      {threads.length === 0 && !draft && (
        <div
          className="lens-comments-empty"
        >
          {emptyHint}
        </div>
      )}

      {/* Cards. Orphans use a synthetic anchor at viewport.top so they cluster
       *  at the top of the sidebar; anchored cards track their text via PAV. */}
      {threads.map((thread) => {
        const anchorY = anchorYFor(thread, currentViewport);
        if (anchorY == null) return null;

        const layoutY = layoutMap.get(thread.key) ?? anchorY;
        const layerTop = layerRef.current?.getBoundingClientRect().top ?? 0;
        const top = layoutY - layerTop;

        return (
          <div
            // React identity is the root comment (author + time), not thread.key: the key
            // is an offset that moves when anyone types above, which remounted the card
            // and threw away a reply being written.
            key={thread.root.id}
            data-comment-thread={thread.key}
            ref={(el) => attachObserver(el, heightKey(thread))}
            // Inset so a card can move left as Notion's do when hovered or open
            style={{
              position: 'absolute',
              top,
              left: 16,
              right: 8,
              pointerEvents: 'auto',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <CommentCard
              thread={thread}
              number={numbered ? thread.order : undefined}
              focused={focusedThreadKey === thread.key}
              onFocus={handleFocus}
              onReply={(t, body) => onReply(t, body)}
              onEdit={(msg, body) => onEdit(msg, body)}
              onDelete={(msg) => onDelete(msg)}
              actions={actions}
              onReact={onReact}
            />
          </div>
        );
      })}
    </div>
  );
});
