import { describe, expect, it } from 'vitest';
import { parseSections } from '../components/SectionEditor/parseSections';
import {
  cutIndexAt,
  resolvePending,
  segmentFields,
  showCutChange,
  showCuts,
  showValue,
  videoSectionAt,
  type SegmentTimeOptions,
} from './segmentTime';

const lens = `---
id: abc
---
### Lens: Ten reasons

#### Text
content:: Watch this.

#### Video
source:: [[../video_transcripts/ten-reasons]]
show:: start-1:05, 2:10.5-end

#### Video
source:: [[../video_transcripts/ten-reasons]]
`;

const suggest: SegmentTimeOptions = { suggest: { author: 'Ann', timestamp: 1 } };
const META = '{"author":"Ann","timestamp":1}';
const first = parseSections(lens).find((s) => s.type === 'video')!.from;

/** Set cut `index` of the video segment whose heading starts at `at`. */
function apply(text: string, index: number, value: string, options?: SegmentTimeOptions, at = first) {
  const change = showCutChange(videoSectionAt(text, at)!, index, value, options);
  if ('error' in change) throw new Error(change.error);
  return text.slice(0, change.from) + change.insert + text.slice(change.to);
}

const show = (text: string) => segmentFields(videoSectionAt(text, first)!).get('show');

describe('showCuts', () => {
  it('lists each part start and end in order, keywords included', () => {
    expect(showCuts('start-1:05, 2:10.5-end, 61:14.6-62:00')).toEqual([
      { edge: 'start', text: 'start' },
      { edge: 'end', text: '1:05' },
      { edge: 'start', text: '2:10.5' },
      { edge: 'end', text: 'end' },
      { edge: 'start', text: '61:14.6' },
      { edge: 'end', text: '62:00' },
    ]);
  });
});

describe('%% comments', () => {
  const commented = lens.replace('2:10.5-end', '2:10.5-end %% 1:05-2:10.5 is an ad, start to end %%');
  const nextLine = lens.replace('2:10.5-end\n', '2:10.5-end\n%% 1:05-2:10.5 is an ad %%\n');

  it('are not cuts, on the show:: line or after it', () => {
    expect(showCuts('1:00-2:00, 3:30-4:00 %% 2:00-3:30 is an ad %%')).toHaveLength(4);
    expect(showCuts(showValue(videoSectionAt(nextLine, first)!)!)).toHaveLength(4);
    const line = 'show:: 1:00-2:00 %% 9:00 %%';
    expect(cutIndexAt(line, line.indexOf('9:00'))).toBe(1);
  });

  it('stay as they are when a cut is written', () => {
    expect(apply(commented, 3, '9:00')).toBe(commented.replace('2:10.5-end', '2:10.5-9:00'));
    expect(showCutChange(videoSectionAt(commented, first)!, 4, '1:00')).toHaveProperty('error');
    expect(apply(nextLine, 1, '1:04', suggest)).toContain(`{~~${META}@@1:05~>1:04~~}, 2:10.5-end\n%% 1:05-2:10.5`);
  });
});

describe('cutIndexAt', () => {
  const line = 'show:: start-1:05, 2:10.5-end';
  it('finds the cut under the column, or the nearest one', () => {
    expect(cutIndexAt(line, line.indexOf('1:05') + 1)).toBe(1);
    expect(cutIndexAt(line, line.indexOf('2:10.5'))).toBe(2);
    expect(cutIndexAt(line, line.length)).toBe(3);
    expect(cutIndexAt(line, 0)).toBe(0);
  });
});

describe('showCutChange, editing', () => {
  it('replaces only that cut, keywords too', () => {
    expect(show(apply(lens, 1, '1:04.75'))).toBe('start-1:04.75, 2:10.5-end');
    expect(show(apply(lens, 0, '0:03'))).toBe('0:03-1:05, 2:10.5-end');
    expect(show(apply(lens, 3, '9:00'))).toBe('start-1:05, 2:10.5-9:00');
  });

  it('takes over a pending suggestion on the cut', () => {
    const suggested = apply(lens, 2, '2:11', suggest);
    expect(apply(suggested, 2, '2:12')).toBe(lens.replace('2:10.5', '2:12'));
  });

  it('refuses a segment without show::, and a cut that is not there', () => {
    const second = parseSections(lens).filter((s) => s.type === 'video')[1];
    expect(showCutChange(second, 0, '1:00')).toHaveProperty('error');
    expect(showCutChange(videoSectionAt(lens, first)!, 4, '1:00')).toHaveProperty('error');
  });
});

describe('showCutChange, suggesting', () => {
  it('writes a substitution on that cut alone', () => {
    const out = apply(lens, 1, '1:04.75', suggest);
    expect(out).toContain(`show:: start-{~~${META}@@1:05~>1:04.75~~}, 2:10.5-end\n`);
    expect(show(out)).toBe('start-1:04.75, 2:10.5-end');
    expect(resolvePending(out, 'reject')).toBe(lens);
  });

  it('counts a suggested cut as one cut, so later cuts still land right', () => {
    const out = apply(apply(lens, 1, '1:04', suggest), 2, '2:11', suggest);
    expect(show(out)).toBe('start-1:04, 2:11-end');
    expect(resolvePending(out, 'reject')).toBe(lens);
  });

  it('replaces its own earlier suggestion instead of nesting markup', () => {
    const twice = apply(apply(lens, 1, '1:04', suggest), 1, '1:03.5', suggest);
    expect(twice).toContain(`{~~${META}@@1:05~>1:03.5~~}`);
    expect(twice.match(/~~/g)).toHaveLength(2);
  });

  it('drops the suggestion when the live time is chosen again', () => {
    expect(apply(apply(lens, 1, '1:04', suggest), 1, '1:05', suggest)).toBe(lens);
  });

  it('edits inside a show:: line that is itself a pending addition', () => {
    const added = lens.replace('show:: start-1:05, 2:10.5-end', `{++${META}@@show:: start-1:05++}`);
    const out = apply(added, 1, '1:02', suggest);
    expect(out).toContain(`{++${META}@@show:: start-1:02++}`);
  });

  it('refuses a line with other pending markup', () => {
    const commented = lens.replace('2:10.5-end', '2:10.5-end{>>check this<<}');
    expect(showCutChange(videoSectionAt(commented, first)!, 1, '1:00', suggest)).toHaveProperty('error');
  });
});

describe('videoSectionAt', () => {
  it('finds the video segment at a heading position, and nothing elsewhere', () => {
    expect(videoSectionAt(lens, first)?.type).toBe('video');
    expect(videoSectionAt(lens, lens.indexOf('#### Text'))).toBeNull();
  });
});
