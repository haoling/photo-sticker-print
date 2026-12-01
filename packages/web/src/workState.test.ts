import { describe, expect, it } from 'vitest';
import { DEFAULT_EDIT } from './cellEdit';
import { EMPTY_WORK, parseWork } from './workState';

describe('parseWork', () => {
  it('空・壊れた文字列は空の状態', () => {
    expect(parseWork(null)).toEqual(EMPTY_WORK);
    expect(parseWork('{')).toEqual(EMPTY_WORK);
    expect(parseWork('[]')).toEqual(EMPTY_WORK);
  });

  it('保存した内容をそのまま読める', () => {
    const w = {
      paperId: 'aone-26009',
      pages: [
        {
          0: {
            photoId: 'a',
            name: 'a.jpg',
            edit: { ...DEFAULT_EDIT, zoom: 2, rotation: 90 as const },
          },
        },
        {},
        { 3: { photoId: 'b', name: 'b.jpg', edit: DEFAULT_EDIT } },
      ],
      current: 2,
    };
    expect(parseWork(JSON.stringify(w))).toEqual(w);
  });

  it('ページのなかったころの形式（slots）は、1 ページとして読む', () => {
    const old = { paperId: 'aone-26009', slots: { 1: { photoId: 'a', name: 'a.jpg' } } };
    expect(parseWork(JSON.stringify(old))).toEqual({
      paperId: 'aone-26009',
      pages: [{ 1: { photoId: 'a', name: 'a.jpg', edit: DEFAULT_EDIT } }],
      current: 0,
    });
  });

  it('ページが空なら 1 ページにし、表示中のページの番号はページの範囲に収める', () => {
    expect(parseWork(JSON.stringify({ pages: [], current: 3 }))).toEqual(EMPTY_WORK);
    expect(parseWork(JSON.stringify({ pages: [{}, {}], current: 9 })).current).toBe(1);
    expect(parseWork(JSON.stringify({ pages: [{}, {}], current: -1 })).current).toBe(0);
  });

  it('壊れたコマだけ捨て、範囲外の編集は既定値に戻す', () => {
    const raw = JSON.stringify({
      paperId: 3,
      slots: {
        0: { photoId: '' },
        x: { photoId: 'b' },
        '-1': { photoId: 'b' },
        2: { photoId: 'c', edit: { zoom: 99, focusX: 5, rotation: 45, flipH: 'yes' } },
      },
    });
    expect(parseWork(raw)).toEqual({
      paperId: null,
      pages: [{ 2: { photoId: 'c', name: '', edit: DEFAULT_EDIT } }],
      current: 0,
    });
  });
});
