import { FeedItem } from './feed-item';
import { isSelectable, paintRange, step } from './selection';
import { buildZip, zipNames } from './zip';

const ids = ['a', 'b', 'c', 'd'];
const set = (...values: string[]) => new Set(values);

describe('selection', () => {
  it('only offers files that are fully here', () => {
    const file: FeedItem = { id: '1', kind: 'file', outgoing: false, senderName: 'x', at: 0, url: 'blob:x' };
    expect(isSelectable(file)).toBe(true);
    expect(isSelectable({ ...file, kind: 'text' })).toBe(false);
    expect(isSelectable({ ...file, url: undefined })).toBe(false);
    expect(isSelectable({ ...file, transfer: { state: 'receiving', progress: 0.5 } })).toBe(false);
  });

  it('moving applies the brush to the item left and the item reached', () => {
    expect(step(ids, set(), 'a', 1, 'select')).toEqual({ selected: set('a', 'b'), cursor: 'b' });
    expect(step(ids, set(...ids), 'c', -1, 'deselect')).toEqual({ selected: set('a', 'd'), cursor: 'b' });
    expect(step(ids, set('a'), 'a', 1, 'move')).toEqual({ selected: set('a'), cursor: 'b' });
  });

  it('stops at either end', () => {
    expect(step(ids, set(), 'a', -1, 'select')).toBeNull();
    expect(step(ids, set(), 'd', 1, 'select')).toBeNull();
  });

  it('dragging back undoes the overshoot', () => {
    const before = set('d');
    expect(paintRange(ids, before, 'a', 'c', 'select')).toEqual(set('a', 'b', 'c', 'd'));
    expect(paintRange(ids, before, 'a', 'b', 'select')).toEqual(set('a', 'b', 'd'));
  });
});

describe('zip', () => {
  it('strips folders from names and numbers repeats', () => {
    expect(zipNames(['../../x.txt', 'a.pdf', 'A.pdf', '..'])).toEqual(['_.._x.txt', 'a.pdf', 'A (2).pdf', 'file']);
  });

  it('writes one stored entry per file and a directory listing them', async () => {
    const zip = await buildZip([
      { name: 'one.txt', blob: new Blob(['123456789']) },
      { name: 'two.txt', blob: new Blob(['hi']) }
    ]);
    const bytes = new DataView(await zip.arrayBuffer());
    expect(bytes.getUint32(0, true)).toBe(0x04034b50);
    // The standard CRC-32 check value for "123456789".
    expect(bytes.getUint32(14, true)).toBe(0xcbf43926);
    const end = bytes.byteLength - 22;
    expect(bytes.getUint32(end, true)).toBe(0x06054b50);
    expect(bytes.getUint16(end + 10, true)).toBe(2);
    expect(bytes.getUint32(bytes.getUint32(end + 16, true), true)).toBe(0x02014b50);
  });
});
