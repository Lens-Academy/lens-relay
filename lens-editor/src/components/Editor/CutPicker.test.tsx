// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CutPicker, type Cut } from './CutPicker';

// A player that is ready at once and plays nothing
vi.mock('../../lib/youtubeApi', () => ({
  loadYouTubeApi: () =>
    Promise.resolve({
      Player: class {
        constructor(_el: HTMLElement, options: { events?: { onReady?: () => void } }) {
          setTimeout(() => options.events?.onReady?.(), 0);
        }
        seekTo() {}
        playVideo() {}
        pauseVideo() {}
        getCurrentTime() {
          return 0;
        }
        setVolume() {}
        getVolume() {
          return 100;
        }
        destroy() {}
      },
    }),
}));

const cuts: Cut[] = [
  { edge: 'start', text: 'start', time: 0 },
  { edge: 'end', text: '1:05', time: 65 },
  { edge: 'start', text: '2:10.5', time: 130.5 },
  { edge: 'end', text: 'end', time: null },
];

describe('CutPicker', () => {
  it('has a tab for each cut of show::, an unknown end disabled', () => {
    render(<CutPicker videoId="x" words={null} cuts={cuts} onClose={() => {}} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Start 0:00 (start)', 'End 1:05', 'Start 2:10.5', 'End end']);
    expect(tabs[3]).toBeDisabled();
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
  });

  it('starts on the cut it was opened for, and writes the chosen time as that cut', async () => {
    const onUse = vi.fn();
    render(<CutPicker videoId="x" words={null} cuts={cuts} initialCut={1} onUse={onUse} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('1:05.25').closest('button')).toBeEnabled());
    expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByText('1:05.25'));
    fireEvent.click(screen.getByText('Use 1:05.25 in show::'));
    expect(onUse).toHaveBeenCalledWith(1, '1:05.25');

    fireEvent.click(screen.getAllByRole('tab')[2]);
    fireEvent.click(screen.getByText('2:10.75'));
    fireEvent.click(screen.getByText('Use 2:10.75 in show::'));
    expect(onUse).toHaveBeenLastCalledWith(2, '2:10.75');
  });
});
