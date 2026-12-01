/** 作業中のシートの 1 ページ。id はページを消したり並びが変わったりしても変わらない */
export interface SheetPage<T> {
  id: string;
  /** コマの番号 → 写真 */
  slots: Record<number, T>;
}

/** 印刷・ダウンロードする範囲。表示中のページだけか、全ページか */
export type PageScope = 'current' | 'all';

let seq = 0;
export const newPageId = () => `page-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export const emptyPage = <T>(): SheetPage<T> => ({ id: newPageId(), slots: {} });

/** 用紙にあるコマ（cellCount 未満）のうち、写真が入っているコマの番号（小さい順） */
export function filledCells<T>(slots: Record<number, T>, cellCount: number): number[] {
  return Object.keys(slots)
    .map(Number)
    .filter((i) => i < cellCount)
    .sort((a, b) => a - b);
}

/**
 * index のページを消して、消したあとに表示するページの番号を返す。
 * 最後の 1 ページは消さずに、空のページに置き換える（ページが 0 枚にならないように）。
 */
export function removePage<T>(
  pages: SheetPage<T>[],
  index: number,
  current: number,
): { pages: SheetPage<T>[]; current: number } {
  if (pages.length <= 1) return { pages: [emptyPage<T>()], current: 0 };
  const next = pages.filter((_, i) => i !== index);
  if (current > index) return { pages: next, current: current - 1 };
  if (current === index) return { pages: next, current: Math.min(index, next.length - 1) };
  return { pages: next, current };
}

/**
 * 印刷・ダウンロードするページの番号（0 始まり、小さい順）。写真のないページは含めない
 * （白紙を刷らないため）。表示中のページに写真がなければ空。
 */
export function pagesInScope<T>(
  pages: SheetPage<T>[],
  current: number,
  scope: PageScope,
  cellCount: number,
): number[] {
  const candidates = scope === 'current' ? [current] : pages.map((_, i) => i);
  return candidates.filter((i) => {
    const p = pages[i];
    return !!p && filledCells(p.slots, cellCount).length > 0;
  });
}
