import { describe, it, expect } from 'vitest';
import { findPathByUuid, findPathByUuidPrefix } from './uuid-to-path';
import type { FolderMetadata } from '../hooks/useFolderMetadata';

describe('findPathByUuid', () => {
  const metadata: FolderMetadata = {
    '/Notes.md': { id: 'uuid-1', type: 'markdown', version: 0 },
    '/Projects/README.md': { id: 'uuid-2', type: 'markdown', version: 0 },
    '/image.png': { id: 'uuid-3', type: 'image', version: 0 },
  };

  it('returns path for existing UUID', () => {
    expect(findPathByUuid('uuid-1', metadata)).toBe('/Notes.md');
  });

  it('returns path for nested file', () => {
    expect(findPathByUuid('uuid-2', metadata)).toBe('/Projects/README.md');
  });

  it('returns null for non-existent UUID', () => {
    expect(findPathByUuid('missing-uuid', metadata)).toBeNull();
  });

  it('returns null for empty metadata', () => {
    expect(findPathByUuid('uuid-1', {})).toBeNull();
  });
});

describe('findPathByUuidPrefix', () => {
  const metadata: FolderMetadata = {
    '/Lens/Notes.md': { id: '76c3e654-0e77', type: 'markdown', version: 0 },
    '/Lens Edu/Notes.md': { id: 'a1b2c3d4-0e77', type: 'markdown', version: 0 },
  };

  it('finds the path from a short or full UUID', () => {
    expect(findPathByUuidPrefix('a1b2c3d4', metadata)).toBe('/Lens Edu/Notes.md');
    expect(findPathByUuidPrefix('76c3e654-0e77', metadata)).toBe('/Lens/Notes.md');
  });

  it('returns null for no match or an empty prefix', () => {
    expect(findPathByUuidPrefix('ffffffff', metadata)).toBeNull();
    expect(findPathByUuidPrefix('', metadata)).toBeNull();
  });
});
