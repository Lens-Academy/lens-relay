/**
 * @vitest-environment happy-dom
 */
import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useCloseSidebarsForPage } from './usePageClosesSidebars';
import type { PanelManager } from './usePanelManager';

function fakeManager(collapsed: Record<string, boolean>): PanelManager {
  const state = { ...collapsed };
  return {
    isCollapsed: (id) => state[id] ?? false,
    toggle: vi.fn(),
    expand: vi.fn((id: string) => { state[id] = false; }),
    autoResize: vi.fn(),
    getWidth: () => 0,
    setWidth: vi.fn(),
    onDragEnd: vi.fn(),
    collapseWithInfinity: vi.fn((id: string) => { state[id] = true; }),
    collapsedState: state,
    getDebugInfo: () => ({ lastWidth: 0, userThresholds: new Map(), widths: {} }),
  };
}

describe('useCloseSidebarsForPage', () => {
  it('closes the open sidebars and opens them again on leaving', () => {
    const manager = fakeManager({ 'left-sidebar': false, 'right-sidebar': false });
    const { unmount } = renderHook(() => useCloseSidebarsForPage(manager, true));
    expect(manager.collapseWithInfinity).toHaveBeenCalledWith('left-sidebar');
    expect(manager.collapseWithInfinity).toHaveBeenCalledWith('right-sidebar');
    unmount();
    expect(manager.expand).toHaveBeenCalledWith('left-sidebar');
    expect(manager.expand).toHaveBeenCalledWith('right-sidebar');
  });

  it('leaves alone a sidebar that was already closed, and one the reader opened', () => {
    const manager = fakeManager({ 'left-sidebar': true, 'right-sidebar': false });
    const { unmount } = renderHook(() => useCloseSidebarsForPage(manager, true));
    expect(manager.collapseWithInfinity).toHaveBeenCalledTimes(1);
    manager.collapsedState['right-sidebar'] = false; // the reader opened it again
    unmount();
    expect(manager.expand).not.toHaveBeenCalled();
  });

  it('does nothing when the page did not ask', () => {
    const manager = fakeManager({ 'left-sidebar': false, 'right-sidebar': false });
    renderHook(() => useCloseSidebarsForPage(manager, false)).unmount();
    expect(manager.collapseWithInfinity).not.toHaveBeenCalled();
    expect(manager.expand).not.toHaveBeenCalled();
  });
});
