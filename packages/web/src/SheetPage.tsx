import { useEffect, useMemo, useRef, useState } from 'react';
import { CellEditor } from './CellEditor';
import { DEFAULT_EDIT, panEdit, previewLayout, type CellEdit } from './cellEdit';
import {
  fetchPapers,
  photoPreviewUrl,
  printSheet,
  renderSheet,
  type PaperSummary,
  type Photo,
  type SheetFormat,
} from './api';
import { PhotoBrowser } from './PhotoBrowser';
import { DRAG_TYPE, parseDragData } from './photoList';
import { PrintPanel } from './PrintPanel';
import {
  assignInOrder,
  bleedBox,
  DEFAULT_BLEED_MM,
  fillAll,
  MAX_BLEED_MM,
  paperSizeLabel,
  parseBleed,
} from './sheetLayout';
import {
  emptyPage,
  filledCells,
  movePhoto,
  newPageId,
  pagesInScope,
  removePage,
  type PageScope,
  type SheetPage as WorkPage,
} from './sheetPages';
import { loadBleed, loadState, saveBleed } from './storage';
import { loadWork, saveWork } from './workState';

interface Slot {
  /** 手元のファイル。フォトストレージの写真なら無い */
  file?: File;
  /** フォトストレージの写真の id。手元のファイルなら無い */
  photoId?: string;
  name: string;
  url: string;
  /** 拡大・位置・回転・左右反転 */
  edit: CellEdit;
  /** 写真の大きさ（画素。EXIF の向きを反映したもの）。読み込めるまでは未定 */
  size?: { w: number; h: number };
}

/** 写真の大きさを読む。ブラウザは EXIF の向きを反映して表示するので、その大きさになる */
function loadSize(url: string): Promise<{ w: number; h: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

const fileSlot = (file: File): Slot => ({
  file,
  name: file.name,
  url: URL.createObjectURL(file),
  edit: DEFAULT_EDIT,
});
const photoSlot = (photo: Pick<Photo, 'id' | 'name'>): Slot => ({
  photoId: photo.id,
  name: photo.name,
  url: photoPreviewUrl(photo.id),
  edit: DEFAULT_EDIT,
});
/** 手元のファイルのために作った一時 URL を解放する（フォトストレージの写真は何もしない） */
const release = (slot: Slot) => {
  if (slot.file) URL.revokeObjectURL(slot.url);
};

const pct = (v: number, total: number) => `${(v / total) * 100}%`;

type Slots = Record<number, Slot>;
type Page = WorkPage<Slot>;

/** 最終確認の画像（ページごと）。key は、作ったときの設定と写真 */
interface Preview {
  url: string;
  warnings: string[];
  key: string;
}

/**
 * 写真を、塗り足しを含む範囲に敷く。サーバーが印刷画像を作る計算（cropRect）と同じ計算で置くので、
 * 画面のプレビューと印刷結果がずれない。
 */
function SlotPhoto({
  slot,
  size,
  box,
}: {
  slot: Slot;
  size: { w: number; h: number };
  box: { w: number; h: number };
}) {
  const l = previewLayout(size, box, slot.edit);
  return (
    <div
      className="photo-frame"
      style={{
        left: `${l.container.leftPct}%`,
        top: `${l.container.topPct}%`,
        width: `${l.container.widthPct}%`,
        height: `${l.container.heightPct}%`,
      }}
    >
      <img
        src={slot.url}
        alt=""
        style={{
          width: l.swap ? '100cqh' : '100cqw',
          height: l.swap ? '100cqw' : '100cqh',
          transform: l.transform,
        }}
      />
    </div>
  );
}

/** 出力のときに返った警告で、最終確認の警告を新しくする（解像度の警告など） */
function updateWarnings(cur: Record<string, Preview>, id: string, warnings: string[]) {
  return cur[id] ? { ...cur, [id]: { ...cur[id], warnings } } : cur;
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function SheetPage() {
  const [papers, setPapers] = useState<PaperSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paperId, setPaperId] = useState<string | null>(null);
  const [bleedText, setBleedText] = useState(String(loadBleed() ?? DEFAULT_BLEED_MM));
  // リロードしても、フォトストレージの写真と編集は残す（手元のファイルは残せない）
  const [saved] = useState(loadWork);
  const [pages, setPages] = useState<Page[]>(() =>
    saved.pages.map((slots) => ({
      id: newPageId(),
      slots: Object.fromEntries(
        Object.entries(slots).map(([i, s]) => [
          i,
          { ...photoSlot({ id: s.photoId, name: s.name }), edit: s.edit },
        ]),
      ),
    })),
  );
  /** 表示中のページ（0 始まり） */
  const [current, setCurrent] = useState(saved.current);
  const page = pages[current] ?? pages[0]!;
  const slots = page.slots;
  /** 印刷・ダウンロードする範囲 */
  const [scope, setScope] = useState<PageScope>('current');
  /** ページの id → 最終確認の画像 */
  const [previews, setPreviews] = useState<Record<string, Preview>>({});
  const [busy, setBusy] = useState<{ format: SheetFormat; done: number; total: number } | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<number | null>(null);
  const bulkInput = useRef<HTMLInputElement>(null);
  const slotInput = useRef<HTMLInputElement>(null);
  const slotTarget = useRef<number | null>(null);
  /** 編集中のコマ（0 始まり）と、右の列で開いているタブ */
  const [selected, setSelected] = useState<number | null>(null);
  const [side, setSide] = useState<'photos' | 'edit'>('photos');
  const drag = useRef<{ x: number; y: number } | null>(null);

  // 画面を閉じるとき、作った一時 URL を解放する
  const latest = useRef({ pages, previews });
  latest.current = { pages, previews };
  useEffect(
    () => () => {
      latest.current.pages.forEach((p) => Object.values(p.slots).forEach(release));
      Object.values(latest.current.previews).forEach((p) => URL.revokeObjectURL(p.url));
    },
    [],
  );

  /** 表示中のページの写真を変える（ページの id で選ぶので、途中でページが動いても取り違えない） */
  const setSlots = (update: Slots | ((cur: Slots) => Slots)) => {
    const id = page.id;
    setPages((ps) =>
      ps.map((p) =>
        p.id === id ? { ...p, slots: typeof update === 'function' ? update(p.slots) : update } : p,
      ),
    );
  };

  useEffect(() => {
    const ctrl = new AbortController();
    fetchPapers(ctrl.signal)
      .then((list) => {
        setPapers(list);
        setPaperId(
          (list.find((p) => p.id === saved.paperId && p.printable) ?? list.find((p) => p.printable))
            ?.id ?? null,
        );
      })
      .catch((e: unknown) => {
        if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      });
    return () => ctrl.abort();
  }, []);

  // 写真の大きさを読む（プレビューの切り抜きに使う）。読めたら、同じ写真のコマすべて（全ページ）に入れる
  useEffect(() => {
    const pending = new Set(
      pages
        .flatMap((p) => Object.values(p.slots))
        .filter((s) => !s.size)
        .map((s) => s.url),
    );
    for (const url of pending) {
      void loadSize(url).then((size) => {
        if (!size) return;
        setPages((ps) =>
          ps.map((p) => ({
            ...p,
            slots: Object.fromEntries(
              Object.entries(p.slots).map(([i, s]) => [i, s.url === url ? { ...s, size } : s]),
            ),
          })),
        );
      });
    }
  }, [pages]);

  // 作業中のシートを保存する
  useEffect(() => {
    if (!papers) return; // 用紙を読むまでは、保存済みの用紙を消さない
    saveWork({
      paperId,
      pages: pages.map((p) =>
        Object.fromEntries(
          Object.entries(p.slots)
            .filter(([, s]) => s.photoId)
            .map(([i, s]) => [i, { photoId: s.photoId!, name: s.name, edit: s.edit }]),
        ),
      ),
      current,
    });
  }, [papers, paperId, pages, current]);

  const paper = papers?.find((p) => p.id === paperId) ?? null;
  const cells = paper?.cells ?? [];
  const bleed = parseBleed(bleedText);
  // 位置補正は、テスト印刷の画面で決めた用紙ごとの値を使う
  const offset = useMemo(
    () => (paperId ? loadState().offsets[paperId] : undefined) ?? { x: 0, y: 0 },
    [paperId],
  );
  /** ページの写真と編集（サーバーに送る形）と、最終確認の画像が今の設定と写真で作ったものかを見分ける印 */
  const pageRequest = (index: number) => {
    const p = pages[index]!;
    const photos = filledCells(p.slots, cells.length).map(
      (i) => [i, p.slots[i]!.file ?? p.slots[i]!.photoId!] as [number, File | string],
    );
    const edits = Object.fromEntries(photos.map(([i]) => [i, p.slots[i]!.edit]));
    const key = JSON.stringify({
      paperId,
      bleed,
      offset,
      photos: photos.map(([i, f]) =>
        typeof f === 'string' ? [i, f, edits[i]] : [i, f.name, f.size, f.lastModified, edits[i]],
      ),
    });
    return { id: p.id, request: { page: index, photos, edits }, key };
  };
  const photos = pageRequest(current).request.photos;

  // 印刷・ダウンロードするページ（写真のあるページだけ）。ページが 1 つなら、いつも表示中のページ
  const effectiveScope: PageScope = pages.length > 1 ? scope : 'current';
  const targets = pagesInScope(pages, current, effectiveScope, cells.length).map(pageRequest);
  const isFresh = (t: { id: string; key: string }) => previews[t.id]?.key === t.key;
  const fresh = targets.length > 0 && targets.every(isFresh);
  const ready = !!paper && bleed !== null && targets.length > 0;
  const sheetRequest = (list: typeof targets) => ({
    paperId: paper!.id,
    bleedMm: bleed!,
    offsetX: offset.x,
    offsetY: offset.y,
    pages: list.map((t) => t.request),
  });

  const addSlots = (entries: Slot[]) => {
    if (entries.length === 0) return;
    setSlots((cur) => {
      const next = assignInOrder(cur, entries, cells.length);
      // 入りきらなかった分の一時 URL は解放する
      entries.filter((e) => !Object.values(next).includes(e)).forEach(release);
      return next;
    });
  };
  const setSlot = (index: number, slot: Slot) =>
    setSlots((cur) => {
      if (cur[index]) release(cur[index]);
      return { ...cur, [index]: slot };
    });
  /** フォトストレージの写真を入れる。1 枚目は target のコマ（なければ空いたコマ）、残りは空いたコマに順に */
  const placePhotos = (list: Photo[], target?: number) => {
    const entries = list.map(photoSlot);
    if (target !== undefined && entries.length > 0) setSlot(target, entries.shift()!);
    addSlots(entries);
  };
  // 写真リストに、どの写真がいくつのコマ（全ページ）に入っているかを出す
  const placed = new Map<string, number>();
  for (const p of pages) {
    for (const [i, s] of Object.entries(p.slots)) {
      if (s.photoId && Number(i) < cells.length)
        placed.set(s.photoId, (placed.get(s.photoId) ?? 0) + 1);
    }
  }
  const full = photos.length >= cells.length;
  const clearSlot = (index: number) =>
    setSlots((cur) => {
      if (cur[index]) release(cur[index]);
      const rest = { ...cur };
      delete rest[index];
      return rest;
    });
  /** ページの最終確認の画像を捨てる（ページを消したとき） */
  const dropPreview = (id: string) =>
    setPreviews((cur) => {
      const old = cur[id];
      if (!old) return cur;
      URL.revokeObjectURL(old.url);
      const rest = { ...cur };
      delete rest[id];
      return rest;
    });
  const switchPage = (index: number) => {
    setCurrent(index);
    select(null);
  };
  const addPage = () => {
    setPages((ps) => [...ps, emptyPage<Slot>()]);
    switchPage(pages.length);
  };
  /** 表示中のページの写真を、すべて外す */
  const clearPage = () => {
    Object.values(slots).forEach(release);
    setSlots({});
    select(null);
  };
  /** 表示中のページを消す（最後の 1 ページは消せない） */
  const deletePage = () => {
    if (pages.length <= 1) return;
    const count = photos.length;
    if (
      count > 0 &&
      !window.confirm(
        `ページ ${current + 1} を削除します。このページの写真 ${count} 枚も外れます。よろしいですか？`,
      )
    )
      return;
    Object.values(slots).forEach(release);
    dropPreview(page.id);
    const next = removePage(pages, current, current);
    setPages(next.pages);
    switchPage(next.current);
  };
  const fillWithFirst = () => {
    const first = slots[photos[0]?.[0] ?? -1];
    if (!first) return;
    Object.values(slots).forEach((s) => s !== first && s.url !== first.url && release(s));
    setSlots(fillAll(first, cells.length));
  };

  const select = (index: number | null) => {
    setSelected(index);
    setSide(index === null ? 'photos' : 'edit');
  };
  const updateEdit = (index: number, edit: CellEdit) =>
    setSlots((cur) => (cur[index] ? { ...cur, [index]: { ...cur[index]!, edit } } : cur));
  /** 2 つのコマの写真を入れ替える（片方が空なら移す）。編集も写真について行く */
  const swapCells = (a: number, b: number) => {
    setSlots((cur) => {
      const next = { ...cur };
      const sa = cur[a];
      const sb = cur[b];
      if (sb) next[a] = sb;
      else delete next[a];
      if (sa) next[b] = sa;
      else delete next[b];
      return next;
    });
    setSelected(b);
  };
  /**
   * 表示中のページのコマの写真（と編集）を、別のページのコマへ移す（先に写真があれば入れ替える）。
   * toPage が null なら、新しいページを末尾に足してそこへ移す。表示は今のページのまま。
   */
  const moveToPage = (index: number, toPage: number | null, cell: number) => {
    const id = page.id;
    setPages((ps) => {
      const from = ps.findIndex((p) => p.id === id);
      if (from < 0) return ps;
      const list = toPage === null ? [...ps, emptyPage<Slot>()] : ps;
      return movePhoto(list, { page: from, cell: index }, { page: toPage ?? ps.length, cell });
    });
    select(null);
  };
  /** 選んだコマの写真（と編集）で、全コマを埋める */
  const fillWith = (index: number) => {
    const src = slots[index];
    if (!src) return;
    Object.values(slots).forEach((s) => s !== src && s.url !== src.url && release(s));
    setSlots(fillAll(src, cells.length));
  };

  /** 最終確認の画像を、範囲のページのうち古くなったものだけ作り直す（どれも新しければ全部） */
  const makePreviews = async () => {
    const outdated = targets.filter((t) => !isFresh(t));
    const stale = outdated.length > 0 ? outdated : targets;
    for (const [n, t] of stale.entries()) {
      setBusy({ format: 'preview', done: n, total: stale.length });
      const { blob, warnings } = await renderSheet('preview', sheetRequest([t]));
      const url = URL.createObjectURL(blob);
      setPreviews((cur) => {
        const old = cur[t.id];
        if (old) URL.revokeObjectURL(old.url);
        return { ...cur, [t.id]: { url, warnings, key: t.key } };
      });
    }
  };

  const pageSuffix = (index: number) => (pages.length > 1 ? `-p${index + 1}` : '');

  const run = async (format: SheetFormat) => {
    if (!paper || bleed === null) return;
    setBusy({ format, done: 0, total: 1 });
    setActionError(null);
    try {
      if (format === 'preview') {
        await makePreviews();
      } else if (format === 'pdf') {
        // PDF は、範囲のページを 1 つのファイルにまとめる
        const { blob, warnings } = await renderSheet('pdf', sheetRequest(targets));
        const only = targets.length === 1 ? targets[0]! : null;
        download(blob, `${paper.id}-sheet${only ? pageSuffix(only.request.page) : ''}.pdf`);
        if (only) setPreviews((cur) => updateWarnings(cur, only.id, warnings));
      } else {
        // PNG は 1 ページずつのファイル
        for (const [n, t] of targets.entries()) {
          setBusy({ format, done: n, total: targets.length });
          const { blob, warnings } = await renderSheet('png', sheetRequest([t]));
          download(blob, `${paper.id}-sheet${pageSuffix(t.request.page)}.png`);
          setPreviews((cur) => updateWarnings(cur, t.id, warnings));
        }
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const busyLabel = (format: SheetFormat) =>
    busy?.format === format
      ? `作成中…${busy.total > 1 ? `（${busy.done + 1}/${busy.total}）` : ''}`
      : null;

  if (error) return <p role="alert">エラー: {error}</p>;
  if (!papers) return <p>読み込み中…</p>;

  const rp = paper?.recommendedPrint;
  return (
    <div className="tp with-photos">
      <section className="tp-controls" aria-label="設定">
        <label className="field">
          <span>用紙</span>
          <select value={paperId ?? ''} onChange={(e) => setPaperId(e.target.value || null)}>
            {papers.map((p) => (
              <option key={p.id} value={p.id} disabled={!p.printable}>
                {p.name}
                {p.printable ? '' : '（未測定）'}
              </option>
            ))}
          </select>
        </label>

        <fieldset className="offsets">
          <legend>塗り足し（mm）</legend>
          <label className="field">
            <span>コマの外へはみ出させる量</span>
            <input
              type="number"
              inputMode="decimal"
              step="0.1"
              min={0}
              max={MAX_BLEED_MM}
              value={bleedText}
              aria-invalid={bleed === null}
              onChange={(e) => {
                setBleedText(e.target.value);
                const n = parseBleed(e.target.value);
                if (n !== null) saveBleed(n);
              }}
            />
          </label>
          <input
            type="range"
            min={0}
            max={MAX_BLEED_MM}
            step={0.1}
            value={bleed ?? DEFAULT_BLEED_MM}
            aria-label="塗り足し"
            onChange={(e) => {
              setBleedText(e.target.value);
              saveBleed(Number(e.target.value));
            }}
          />
          {bleed === null && (
            <p role="alert" className="invalid">
              塗り足しは 0〜{MAX_BLEED_MM}mm の数値で入力してください。
            </p>
          )}
          <p className="note">
            ハーフカットのずれで白い隙間が出ないよう、写真をコマより少し大きく刷ります（既定
            {DEFAULT_BLEED_MM}mm）。
          </p>
        </fieldset>

        <fieldset className="offsets">
          <legend>写真</legend>
          <input
            ref={bulkInput}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              addSlots([...(e.target.files ?? [])].map(fileSlot));
              e.target.value = '';
            }}
          />
          <button type="button" disabled={!paper} onClick={() => bulkInput.current?.click()}>
            手元のファイルを選ぶ（空いたコマに順に入る）
          </button>
          <div className="presets">
            <button type="button" disabled={photos.length === 0} onClick={fillWithFirst}>
              1 枚目の写真で全部埋める
            </button>
          </div>
          <p className="note">
            {pages.length > 1 ? `ページ ${current + 1}: ` : ''}
            {photos.length} / {cells.length}{' '}
            コマ。写真リストの写真を押すと空いたコマに入ります。手元のファイルも使えます。コマを押すと、そのコマに手元のファイルを選べます。
          </p>
        </fieldset>

        <p className="note">
          位置補正: 横 {offset.x}mm・縦 {offset.y}mm（テスト印刷の画面で決めた値）
        </p>
        {rp && (
          <p className="note">
            推奨設定:{' '}
            {[
              rp.mediaSource === 'rear'
                ? '後トレイ'
                : rp.mediaSource === 'main'
                  ? 'カセット'
                  : null,
              rp.borderless === false ? 'フチあり' : rp.borderless ? 'フチなし' : null,
              rp.mediaType ? `用紙の種類 ${rp.mediaType}` : null,
            ]
              .filter(Boolean)
              .join('、') || '（未設定）'}
          </p>
        )}

        {pages.length > 1 && (
          <fieldset className="offsets">
            <legend>印刷・ダウンロードするページ</legend>
            <label className="radio">
              <input
                type="radio"
                name="page-scope"
                checked={scope === 'current'}
                onChange={() => setScope('current')}
              />
              表示中のページだけ（ページ {current + 1}）
            </label>
            <label className="radio">
              <input
                type="radio"
                name="page-scope"
                checked={scope === 'all'}
                onChange={() => setScope('all')}
              />
              全ページ一括（写真のある {pagesInScope(pages, current, 'all', cells.length).length}{' '}
              ページ）
            </label>
            <p className="note">写真のないページは刷りません。</p>
          </fieldset>
        )}

        <div className="actions">
          <button
            type="button"
            className="button primary"
            disabled={!ready || busy !== null}
            onClick={() => run('preview')}
          >
            {busyLabel('preview') ??
              (targets.length > 1 ? '最終確認の画像を作る（全ページ）' : '最終確認の画像を作る')}
          </button>
          <button
            type="button"
            className="button"
            disabled={!ready || !fresh || busy !== null}
            onClick={() => run('pdf')}
          >
            {busyLabel('pdf') ??
              (targets.length > 1
                ? `PDF をダウンロード（${targets.length} ページ）`
                : 'PDF をダウンロード')}
          </button>
          <button
            type="button"
            className="button"
            disabled={!ready || !fresh || busy !== null}
            onClick={() => run('png')}
          >
            {busyLabel('png') ??
              (targets.length > 1
                ? `PNG をダウンロード（${targets.length} 枚）`
                : 'PNG をダウンロード')}
          </button>
        </div>
        <p className="note">
          PDF と PNG
          は、今の設定で「最終確認の画像」を作ってから押せます（用紙を無駄にしないため）。
          {targets.length > 1 &&
            '全ページのときは、写真のあるページすべての最終確認の画像が要ります。'}
        </p>
        {actionError && (
          <p role="alert" className="invalid">
            {actionError}
          </p>
        )}

        <PrintPanel
          paper={paper}
          pageCount={targets.length}
          blockedReason={
            !ready
              ? effectiveScope === 'current' && pages.length > 1
                ? 'このページに写真を割り付けてください'
                : '写真を割り付けてください'
              : !fresh
                ? '先に「最終確認の画像を作る」で、今の設定と写真を確認してください'
                : null
          }
          send={(printer, options) => printSheet(sheetRequest(targets), printer, options)}
        />

        <details className="howto">
          <summary>刷り方</summary>
          <ol>
            <li>「最終確認の画像」で、写真の切り抜きと警告を確かめる。</li>
            <li>
              PDF を開いて、用紙サイズ <b>{paper ? paperSizeLabel(paper.sheet) : 'はがき'}</b>
              、拡大縮小 <b>100%（実際のサイズ）</b> で印刷する。「ページに合わせる」は切る。
            </li>
            <li>給紙位置・用紙の種類・フチありは、上の推奨設定に合わせる。</li>
          </ol>
        </details>
      </section>

      <section className="tp-preview" aria-label="割り付け">
        <div className="page-bar">
          <div className="tabs small" role="tablist" aria-label="ページ">
            {pages.map((p, i) => {
              const n = filledCells(p.slots, cells.length).length;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="tab"
                  aria-selected={i === current}
                  aria-label={`ページ ${i + 1}（写真 ${n} 枚）`}
                  onClick={() => switchPage(i)}
                >
                  {i + 1}
                  <small className="page-count">{n}</small>
                </button>
              );
            })}
          </div>
          <div className="presets">
            <button type="button" disabled={!paper} onClick={addPage}>
              ＋ ページを追加
            </button>
            <button type="button" disabled={Object.keys(slots).length === 0} onClick={clearPage}>
              このページをクリア
            </button>
            <button type="button" disabled={pages.length <= 1} onClick={deletePage}>
              このページを削除
            </button>
          </div>
        </div>

        {paper && paper.cells && bleed !== null ? (
          <>
            <div
              className="sheet layout"
              style={{ aspectRatio: `${paper.sheet.widthMm} / ${paper.sheet.heightMm}` }}
            >
              {paper.cells.map((c) => {
                const slot = slots[c.index];
                const b = bleedBox(c, bleed);
                const W = paper.sheet.widthMm;
                const H = paper.sheet.heightMm;
                return (
                  <div key={c.index}>
                    {slot && (
                      <div
                        className="bleed"
                        style={{
                          left: pct(b.xMm, W),
                          top: pct(b.yMm, H),
                          width: pct(b.widthMm, W),
                          height: pct(b.heightMm, H),
                          borderRadius: `${(b.cornerRadiusMm * 100) / W}cqw`,
                        }}
                      >
                        {slot.size ? (
                          <SlotPhoto
                            slot={slot}
                            size={slot.size}
                            box={{ w: b.widthMm, h: b.heightMm }}
                          />
                        ) : (
                          <img src={slot.url} alt="" className="cover" />
                        )}
                      </div>
                    )}
                    <button
                      type="button"
                      className={
                        (slot ? 'cell filled' : 'cell') +
                        (dropTarget === c.index ? ' drop' : '') +
                        (selected === c.index ? ' selected' : '')
                      }
                      aria-label={`コマ ${c.index + 1}${slot ? `（${slot.name}）` : '（空）'}`}
                      style={{
                        left: pct(c.xMm, W),
                        top: pct(c.yMm, H),
                        width: pct(c.widthMm, W),
                        height: pct(c.heightMm, H),
                        borderRadius: `${(c.cornerRadiusMm * 100) / W}cqw`,
                      }}
                      onClick={() => {
                        if (slot) {
                          select(c.index);
                          return;
                        }
                        slotTarget.current = c.index;
                        slotInput.current?.click();
                      }}
                      onPointerDown={(e) => {
                        if (!slot?.size || selected !== c.index) return;
                        e.currentTarget.setPointerCapture(e.pointerId);
                        drag.current = { x: e.clientX, y: e.clientY };
                      }}
                      onPointerMove={(e) => {
                        const from = drag.current;
                        if (!from || !slot?.size) return;
                        const r = e.currentTarget.getBoundingClientRect();
                        // 動かした量を、塗り足しを含む範囲に対する割合にする
                        const dx = ((e.clientX - from.x) / r.width) * (c.widthMm / b.widthMm);
                        const dy = ((e.clientY - from.y) / r.height) * (c.heightMm / b.heightMm);
                        drag.current = { x: e.clientX, y: e.clientY };
                        updateEdit(
                          c.index,
                          panEdit(slot.size, { w: b.widthMm, h: b.heightMm }, slot.edit, dx, dy),
                        );
                      }}
                      onPointerUp={() => (drag.current = null)}
                      onPointerCancel={() => (drag.current = null)}
                      onDragOver={(e) => {
                        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'copy';
                        setDropTarget(c.index);
                      }}
                      onDragLeave={() => setDropTarget((t) => (t === c.index ? null : t))}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDropTarget(null);
                        placePhotos(parseDragData(e.dataTransfer.getData(DRAG_TYPE)), c.index);
                      }}
                    >
                      {slot ? '' : '＋'}
                    </button>
                    {slot && (
                      <button
                        type="button"
                        className="cell-clear"
                        aria-label={`コマ ${c.index + 1} の写真を外す`}
                        style={{
                          left: pct(c.xMm + c.widthMm, W),
                          top: pct(c.yMm, H),
                        }}
                        onClick={() => {
                          clearSlot(c.index);
                          if (selected === c.index) select(null);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                );
              })}
              {paper.holeMasks.map((h, i) => {
                const W = paper.sheet.widthMm;
                const H = paper.sheet.heightMm;
                return (
                  <div
                    key={`hole-${i}`}
                    className="hole-mask"
                    style={{
                      left: pct(h.xMm - h.radiusMm, W),
                      top: pct(h.yMm - h.radiusMm, H),
                      width: pct(2 * h.radiusMm, W),
                      height: pct(2 * h.radiusMm, H),
                    }}
                  >
                    <div style={{ inset: pct(h.radiusMm - h.holeRadiusMm, 2 * h.radiusMm) }} />
                  </div>
                );
              })}
            </div>
            <input
              ref={slotInput}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file && slotTarget.current !== null)
                  setSlot(slotTarget.current, fileSlot(file));
                e.target.value = '';
              }}
            />
            <p className="note legend">
              点線: コマの輪郭（ハーフカット）。写真はその外側の塗り足しまで敷かれます。
              {paper.holeMasks.length > 0 && '白い丸は綴じ穴の周りで、インクを乗せません。'}
            </p>
          </>
        ) : (
          <p>印刷できる用紙がありません（コマ位置が未測定）。</p>
        )}

        {targets.some((t) => previews[t.id]) && (
          <div className="final" aria-label="最終確認">
            {targets.map((t) => {
              const pv = previews[t.id];
              const ok = isFresh(t);
              return (
                <div key={t.id} className="final-page">
                  <h3>
                    最終確認（サーバーが作った画像）
                    {pages.length > 1 && `: ページ ${t.request.page + 1}`}
                    {pv && !ok && (
                      <span className="stale">設定か写真が変わりました。作り直してください</span>
                    )}
                  </h3>
                  {pv ? (
                    <>
                      <img
                        src={pv.url}
                        alt={`ページ ${t.request.page + 1} の印刷する内容の確認画像`}
                        className={ok ? '' : 'dim'}
                      />
                      {pv.warnings.length > 0 ? (
                        <ul role="status" className="warnings">
                          {pv.warnings.map((w) => (
                            <li key={w}>{w}</li>
                          ))}
                        </ul>
                      ) : (
                        <p role="status" className="ok">
                          警告はありません。
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="note">まだ作っていません。</p>
                  )}
                </div>
              );
            })}
            <p className="note legend">
              赤: コマの輪郭、青の点線: 塗り足しの範囲（印刷には含まれません）
            </p>
          </div>
        )}
      </section>

      <aside className="side" aria-label="写真と編集">
        <div className="tabs small" role="tablist" aria-label="右の画面">
          <button
            type="button"
            role="tab"
            aria-selected={side === 'photos'}
            onClick={() => setSide('photos')}
          >
            写真
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={side === 'edit'}
            onClick={() => setSide('edit')}
          >
            編集
          </button>
        </div>
        <div className="side-pane" hidden={side !== 'photos'}>
          <PhotoBrowser
            onPick={(photo) => placePhotos([photo])}
            placed={placed}
            full={!!paper && full}
          />
        </div>
        <div className="side-pane" hidden={side !== 'edit'}>
          {selected !== null && slots[selected] ? (
            <CellEditor
              key={`${page.id}-${selected}`}
              index={selected}
              cellCount={cells.length}
              name={slots[selected]!.name}
              edit={slots[selected]!.edit}
              filled={Object.keys(slots).map(Number)}
              page={current}
              pageFilled={pages.map((p) => Object.keys(p.slots).map(Number))}
              onChange={(edit) => updateEdit(selected, edit)}
              onMove={(toPage, cell) => moveToPage(selected, toPage, cell)}
              onSwap={(other) => swapCells(selected, other)}
              onFillAll={() => fillWith(selected)}
              onReplaceFile={() => {
                slotTarget.current = selected;
                slotInput.current?.click();
              }}
              onClear={() => {
                clearSlot(selected);
                select(null);
              }}
              onClose={() => select(null)}
            />
          ) : (
            <p className="note">編集するコマを、シートの上で押してください。</p>
          )}
        </div>
      </aside>
    </div>
  );
}
