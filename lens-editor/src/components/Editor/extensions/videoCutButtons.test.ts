import { describe, expect, it } from 'vitest';
import { findVideoCutLines } from './videoCutButtons';

const lens = `### Lens: Ten reasons

#### Video
source:: [[../video_transcripts/ten-reasons]]
show:: 0:05-0:36, 1:10-end

#### Text
content:: show:: is not a field here

#### Video
show:: 1:00-2:00
`;

describe('findVideoCutLines', () => {
  it('finds the show:: line of each video segment, ending at the line end', () => {
    const lines = findVideoCutLines(lens);
    expect(lines).toHaveLength(2);
    expect(lens.slice(lines[0].lineFrom, lines[0].lineEnd)).toBe('show:: 0:05-0:36, 1:10-end');
  });

  it('lets a segment without source:: inherit the previous video source', () => {
    expect(findVideoCutLines(lens)[1].source).toBe('[[../video_transcripts/ten-reasons]]');
  });

  it('finds a show:: line that is a whole pending addition', () => {
    const added = '#### Video\nsource:: [[v]]\n{++{"author":"Ann"}@@show:: 1:00-2:00++}\n';
    expect(findVideoCutLines(added)).toHaveLength(1);
  });

  it('skips video segments with no source to play, and documents without video', () => {
    expect(findVideoCutLines('#### Video\nshow:: 1:00-2:00\n')).toEqual([]);
    expect(findVideoCutLines('show:: 1:00-2:00\n')).toEqual([]);
  });
});
