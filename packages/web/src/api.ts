import { isDefaultEdit, type CellEdit } from './cellEdit';

/** コマの位置とサイズ（mm）。サーバーが用紙定義から計算して返す */
export interface Cell {
  index: number;
  row: number;
  col: number;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  cornerRadiusMm: number;
}

/** 綴じ穴を白く抜く円（mm）。サーバーの computeHoleMasks の結果 */
export interface HoleMask {
  xMm: number;
  yMm: number;
  /** 白く抜く円の半径（穴の半径 + 周りの幅） */
  radiusMm: number;
  /** 穴そのものの半径 */
  holeRadiusMm: number;
}

/** GET /api/papers が返す用紙定義のうち、画面で使う項目 */
export interface PaperSummary {
  id: string;
  name: string;
  productCode: string;
  sheet: { sizeName: string; widthMm: number; heightMm: number };
  layout: { columns: number; rows: number; cellWidthMm: number; cellHeightMm: number };
  verification: { status: 'unmeasured' | 'measured' | 'verified'; source?: string };
  /** コマ位置が決まっていて、印刷に使えるか */
  printable: boolean;
  /** 印刷できない用紙（未測定）は null */
  cells: Cell[] | null;
  /** 綴じ穴を白く抜く円（mm）。穴のない用紙では空 */
  holeMasks: HoleMask[];
  /** 印刷の既定値（IPP の用紙の種類・給紙位置・フチあり／なし）。用紙の推奨設定から決まる */
  printDefaults: { mediaType?: string; mediaSource?: string; borderless: boolean };
  /** 推奨する印刷設定（決まっている項目だけ） */
  recommendedPrint?: {
    mediaType?: string;
    mediaSource?: 'auto' | 'main' | 'rear';
    borderless?: boolean;
    note?: string;
  };
}

export async function fetchPapers(signal?: AbortSignal): Promise<PaperSummary[]> {
  const res = await fetch('/api/papers', { signal });
  if (!res.ok) throw new Error(`用紙の一覧を取得できませんでした（HTTP ${res.status}）`);
  const body = (await res.json()) as { papers: PaperSummary[] };
  return body.papers;
}

// ---------- フォトストレージ（Immich）。API キーはサーバーだけが持ち、ここには出てこない ----------

export interface Photo {
  id: string;
  name: string;
  takenAt: string | null;
  width: number | null;
  height: number | null;
}

export interface Album {
  id: string;
  name: string;
  photoCount: number;
  coverPhotoId: string | null;
}

export interface PhotoPage {
  photos: Photo[];
  nextCursor: string | null;
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw await readError(res);
  return (await res.json()) as T;
}

/** 写真の一覧（新しい順）。albumId を渡すと、そのアルバムの中だけ */
export function fetchPhotos(
  opts: { albumId?: string; cursor?: string },
  signal?: AbortSignal,
): Promise<PhotoPage> {
  const q = new URLSearchParams({ limit: '60' });
  if (opts.cursor) q.set('cursor', opts.cursor);
  const path = opts.albumId
    ? `/api/albums/${encodeURIComponent(opts.albumId)}/photos`
    : '/api/photos';
  return getJson<PhotoPage>(`${path}?${q}`, signal);
}

export async function fetchAlbums(signal?: AbortSignal): Promise<Album[]> {
  return (await getJson<{ albums: Album[] }>('/api/albums', signal)).albums;
}

/** 一覧用の小さい画像 */
export const photoThumbnailUrl = (id: string) => `/api/photos/${encodeURIComponent(id)}/thumbnail`;
/** シートに置く、中くらいの画像 */
export const photoPreviewUrl = (id: string) => `/api/photos/${encodeURIComponent(id)}/preview`;

export type SheetFormat = 'preview' | 'png' | 'pdf';

/** 1 ページぶんの写真 */
export interface SheetPageRequest {
  /** ページの番号（0 始まり）。サーバーのエラーメッセージや警告で使われる */
  page: number;
  /** コマの番号（0 始まり）と、そのコマに入れる写真（ファイルか、フォトストレージの写真の id） */
  photos: [cellIndex: number, source: File | string][];
  /** コマごとの編集（拡大・位置・回転・左右反転）。既定のコマは省略できる */
  edits?: Record<number, CellEdit>;
}

export interface SheetRequest {
  paperId: string;
  bleedMm: number;
  offsetX: number;
  offsetY: number;
  /** ページ（ページの番号の順）。preview と png は 1 ページだけ */
  pages: SheetPageRequest[];
}

async function readError(res: Response): Promise<Error> {
  let message = `HTTP ${res.status}`;
  try {
    message = ((await res.json()) as { error?: string }).error ?? message;
  } catch {
    /* JSON でない応答は、ステータスだけを伝える */
  }
  return new Error(message);
}

function sheetForm(req: SheetRequest): FormData {
  const form = new FormData();
  form.set('paperId', req.paperId);
  form.set('bleedMm', String(req.bleedMm));
  form.set('offsetX', String(req.offsetX));
  form.set('offsetY', String(req.offsetY));
  // 1 ページ目だけなら、ページのなかったころと同じ名前（cell-<コマ>）。それ以外は p<ページ>-cell-<コマ>
  const single = req.pages.length === 1 && req.pages[0]!.page === 0;
  for (const p of req.pages) {
    const prefix = single ? '' : `p${p.page}-`;
    for (const [cellIndex, source] of p.photos) {
      if (typeof source === 'string') form.set(`${prefix}photo-${cellIndex}`, source);
      else form.set(`${prefix}cell-${cellIndex}`, source, source.name);
      const edit = p.edits?.[cellIndex];
      if (edit && !isDefaultEdit(edit))
        form.set(`${prefix}edit-${cellIndex}`, JSON.stringify(edit));
    }
  }
  return form;
}

/** 写真を割り付けたシートをサーバーで作る。写真は保存されない。 */
export async function renderSheet(
  format: SheetFormat,
  req: SheetRequest,
  signal?: AbortSignal,
): Promise<{ blob: Blob; warnings: string[] }> {
  const res = await fetch(`/api/sheet/render?format=${format}`, {
    method: 'POST',
    body: sheetForm(req),
    signal,
  });
  if (!res.ok) throw await readError(res);
  let warnings: string[] = [];
  try {
    warnings = JSON.parse(
      decodeURIComponent(res.headers.get('x-sheet-warnings') ?? '[]'),
    ) as string[];
  } catch {
    /* 警告が読めなくても出力は使える */
  }
  return { blob: await res.blob(), warnings };
}

// ---------- プリンタへの直接送信（IPP） ----------

/** プリンタの接続先（画面で手入力する） */
export interface PrinterTargetInput {
  host: string;
  port?: string;
  path?: string;
}

export interface PrinterInfo {
  name: string | null;
  makeAndModel: string | null;
  uuid: string | null;
  state: number | null;
  stateReasons: string[];
  documentFormats: string[];
  mediaSizes: string[];
  mediaTypes: string[];
  mediaSources: string[];
  qualities: number[];
  supportsHagaki: boolean;
  supportsPwgRaster: boolean;
}

/** 印刷の設定。省略した項目は、用紙の推奨設定（printDefaults）になる */
export interface PrintOptionsInput {
  mediaType?: string;
  mediaSource?: string;
  borderless?: boolean;
  /** 3 = はやい, 4 = 標準, 5 = きれい */
  quality: number;
}

export interface SentJob {
  jobId: number;
  raster: { widthPx: number; heightPx: number; bytes: number; pages: number };
}

export interface SendResult {
  job: SentJob;
  warnings: string[];
}

const printerFormFields = (t: PrinterTargetInput, o: PrintOptionsInput): [string, string][] => [
  ['printerHost', t.host],
  ['printerPort', t.port ?? ''],
  ['printerPath', t.path ?? ''],
  ['mediaType', o.mediaType ?? ''],
  ['mediaSource', o.mediaSource ?? ''],
  ['borderless', o.borderless === undefined ? '' : String(o.borderless)],
  ['quality', String(o.quality)],
];

async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw await readError(res);
  return (await res.json()) as T;
}

/** プリンタに接続して、機種・状態・対応する用紙の種類などを調べる */
export async function probePrinter(
  target: PrinterTargetInput,
  signal?: AbortSignal,
): Promise<PrinterInfo> {
  const res = await postJson<{ printer: PrinterInfo }>('/api/printers/probe', target, signal);
  return res.printer;
}

/** 写真を割り付けたシートを、プリンタへ送る */
export async function printSheet(
  req: SheetRequest,
  printer: PrinterTargetInput,
  options: PrintOptionsInput,
): Promise<SendResult> {
  const form = sheetForm(req);
  for (const [k, v] of printerFormFields(printer, options)) form.set(k, v);
  const res = await fetch('/api/print/sheet', { method: 'POST', body: form });
  if (!res.ok) throw await readError(res);
  return (await res.json()) as SendResult;
}

/** テスト印刷（コマの枠線だけ）を、プリンタへ送る */
export async function printTestPage(
  req: { paperId: string; offsetX: number; offsetY: number; color: string },
  printer: PrinterTargetInput,
  options: PrintOptionsInput,
): Promise<SendResult> {
  return postJson<SendResult>('/api/print/test', {
    ...req,
    ...Object.fromEntries(printerFormFields(printer, options)),
  });
}

export interface JobStatus {
  jobId: number;
  state: string | null;
  stateReasons: string[];
  sheetsCompleted: number | null;
  printerState: string | null;
  printerStateReasons: string[];
  /** これ以降は状態が変わらない */
  final: boolean;
}

export async function fetchJobStatus(
  target: PrinterTargetInput,
  jobId: number,
  signal?: AbortSignal,
): Promise<JobStatus> {
  const q = new URLSearchParams({ host: target.host });
  if (target.port) q.set('port', target.port);
  if (target.path) q.set('path', target.path);
  const res = await fetch(`/api/print/jobs/${jobId}?${q}`, { signal });
  if (!res.ok) throw await readError(res);
  return (await res.json()) as JobStatus;
}
