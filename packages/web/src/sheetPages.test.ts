import { describe, expect, it } from 'vitest';
import {
  emptyPage,
  filledCells,
  firstEmptyCell,
  movePhoto,
  pagesInScope,
  removePage,
  type SheetPage,
} from './sheetPages';

const page = (slots: Record<number, string>, id = Math.random().toString()): SheetPage<string> => ({
  id,
  slots,
});

describe('filledCells', () => {
  it('用紙にあるコマだけを、小さい順に返す', () => {
    expect(filledCells({ 3: 'a', 0: 'b', 12: 'c' }, 10)).toEqual([0, 3]);
  });
});

describe('removePage', () => {
  const pages = [page({}, 'a'), page({}, 'b'), page({}, 'c')];

  it('表示中のページを消すと、同じ位置（末尾なら 1 つ前）のページを表示する', () => {
    expect(removePage(pages, 1, 1)).toMatchObject({ current: 1 });
    expect(removePage(pages, 1, 1).pages.map((p) => p.id)).toEqual(['a', 'c']);
    expect(removePage(pages, 2, 2)).toMatchObject({ current: 1 });
  });

  it('前のページを消すと、表示中のページの番号が 1 つ減る。後ろなら変わらない', () => {
    expect(removePage(pages, 0, 2).current).toBe(1);
    expect(removePage(pages, 2, 0).current).toBe(0);
  });

  it('最後の 1 ページは、空のページに置き換える', () => {
    const r = removePage([page({ 0: 'x' }, 'only')], 0, 0);
    expect(r.current).toBe(0);
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]!.slots).toEqual({});
    expect(r.pages[0]!.id).not.toBe('only');
  });
});

describe('pagesInScope', () => {
  const pages = [page({ 0: 'a' }), page({}), page({ 15: 'out' }), page({ 2: 'b' })];

  it('表示中のページ: 写真があればそのページだけ、なければ空', () => {
    expect(pagesInScope(pages, 3, 'current', 10)).toEqual([3]);
    expect(pagesInScope(pages, 1, 'current', 10)).toEqual([]);
  });

  it('全ページ: 写真のあるページだけ（用紙にないコマの写真は数えない）', () => {
    expect(pagesInScope(pages, 1, 'all', 10)).toEqual([0, 3]);
  });

  it('新しいページの id は毎回違う', () => {
    expect(emptyPage().id).not.toBe(emptyPage().id);
  });
});

describe('firstEmptyCell', () => {
  it('用紙にあるコマのうち、いちばん小さい空きを返す。なければ null', () => {
    expect(firstEmptyCell({ 0: 'a', 2: 'b' }, 4)).toBe(1);
    expect(firstEmptyCell({ 0: 'a', 1: 'b' }, 2)).toBeNull();
  });
});

describe('movePhoto', () => {
  const pages = () => [page({ 0: 'a', 1: 'b' }, 'p1'), page({ 0: 'c' }, 'p2'), page({}, 'p3')];

  it('別のページの空いたコマへ移す（元のコマは空く）', () => {
    const r = movePhoto(pages(), { page: 0, cell: 1 }, { page: 1, cell: 3 });
    expect(r[0]!.slots).toEqual({ 0: 'a' });
    expect(r[1]!.slots).toEqual({ 0: 'c', 3: 'b' });
    expect(r.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
  });

  it('移す先に写真があれば入れ替える', () => {
    const r = movePhoto(pages(), { page: 0, cell: 0 }, { page: 1, cell: 0 });
    expect(r[0]!.slots).toEqual({ 0: 'c', 1: 'b' });
    expect(r[1]!.slots).toEqual({ 0: 'a' });
  });

  it('関係ないページと、元の配列は変えない', () => {
    const before = pages();
    const r = movePhoto(before, { page: 0, cell: 1 }, { page: 1, cell: 3 });
    expect(r[2]).toBe(before[2]);
    expect(before[0]!.slots).toEqual({ 0: 'a', 1: 'b' });
  });

  it('元が空、または同じコマなら何もしない', () => {
    const before = pages();
    expect(movePhoto(before, { page: 2, cell: 0 }, { page: 0, cell: 5 })).toBe(before);
    expect(movePhoto(before, { page: 0, cell: 0 }, { page: 0, cell: 0 })).toBe(before);
  });
});
