import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Paper } from './papers/index.js';
import { computeCells, isPrintable } from './papers/index.js';
import { PHOTO_ID } from './photoRoutes.js';
import { MIN_PRINT_DPI, PhotoStorageError, type PrintImageLoader } from './photos/index.js';
import {
  bleedRect,
  cellEditSchema,
  DEFAULT_EDIT,
  DEFAULT_BLEED_MM,
  MAX_BLEED_MM,
  renderSheetJpeg,
  renderSheetPng,
  sheetPdfFromJpegs,
  SheetImageError,
  sheetWarnings,
  type SheetCellImage,
} from './print/index.js';

const MAX_PHOTO_BYTES = 40 * 1024 * 1024;
/** 1 回に送れるページ数の上限 */
export const MAX_PAGES = 30;

/**
 * 写真・編集のフィールド名。`cell-<コマ>` / `photo-<コマ>` / `edit-<コマ>` は 1 ページ目、
 * `p<ページ>-cell-<コマ>` などはそのページ（どちらも 0 始まり）。
 */
const PHOTO_FIELD = /^(?:p(\d+)-)?(cell|photo|edit)-(\d+)$/;

const fieldsSchema = z.object({
  paperId: z.string().min(1),
  bleedMm: z.coerce.number().min(0).max(MAX_BLEED_MM).default(DEFAULT_BLEED_MM),
  offsetX: z.coerce.number().min(-10).max(10).default(0),
  offsetY: z.coerce.number().min(-10).max(10).default(0),
});
const formatSchema = z.enum(['preview', 'png', 'pdf']).default('preview');

/** フォームの内容に問題があるとき。code はそのまま HTTP ステータスにする。 */
export class FormError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'FormError';
  }
}

/** 1 ページぶんの写真 */
export interface SheetPage {
  /** ページの番号（0 始まり。画面のページ番号のまま） */
  page: number;
  images: SheetCellImage[];
}

export interface SheetForm {
  paper: Paper;
  bleedMm: number;
  offsetX: number;
  offsetY: number;
  /**
   * 写真のあるページ（ページの番号の順）。写真のないページは含めない（白紙を刷らないため）。
   * 写真が 1 枚もないときは、空の 1 ページ目だけ
   */
  pages: SheetPage[];
  /** メッセージでページの番号も言うか（ページつきのフィールドで送られたとき） */
  multiPage: boolean;
  /** multipart の、写真以外のフィールド（印刷の設定など。呼び出し側が検証する） */
  fields: Record<string, string>;
  warnings: string[];
}

/**
 * 写真を割り付けるフォーム（multipart）を読んで検証する。
 * 写真は `cell-<コマ番号>`（0 始まり）にファイルで、または `photo-<コマ番号>` にフォトストレージの
 * 写真の id で受け取る。サーバーには保存しない。
 */
export async function readSheetForm(
  req: FastifyRequest,
  papers: Paper[],
  loader?: PrintImageLoader,
): Promise<SheetForm> {
  if (!req.isMultipart()) throw new FormError(400, 'multipart/form-data で送ってください');

  const fields: Record<string, string> = {};
  const images: PagedImage[] = [];
  let paged = false; // ページつきの名前（p<ページ>-cell-<コマ>）のファイルがあったか
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      const m = PHOTO_FIELD.exec(part.fieldname);
      if (!m || m[2] !== 'cell') {
        part.file.resume();
        throw new FormError(
          400,
          `写真のフィールド名は cell-<番号>（または p<ページ>-cell-<番号>）です: ${part.fieldname}`,
        );
      }
      if (m[1] !== undefined) paged = true;
      const image = await part.toBuffer(); // 上限を超えると例外（413）になる
      if (image.length > 0)
        images.push({ page: Number(m[1] ?? 0), cellIndex: Number(m[3]), image });
    } else if (typeof part.value === 'string') {
      fields[part.fieldname] = part.value;
    }
  }

  const parsed = fieldsSchema.safeParse(fields);
  if (!parsed.success) {
    throw new FormError(
      400,
      `入力が正しくありません: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('、')}`,
    );
  }
  const { paperId, bleedMm, offsetX, offsetY } = parsed.data;
  const paper = papers.find((p) => p.id === paperId);
  if (!paper) throw new FormError(404, '用紙が見つかりません');
  if (!isPrintable(paper)) {
    throw new FormError(409, `${paper.id}: コマ位置が未測定のため、印刷データは作れません`);
  }
  const cellCount = paper.layout.columns * paper.layout.rows;
  const multiPage =
    paged || Object.keys(fields).some((name) => PHOTO_FIELD.exec(name)?.[1] !== undefined);
  const where = (i: { page: number; cellIndex: number }) =>
    multiPage ? `ページ ${i.page + 1} のコマ ${i.cellIndex + 1}` : `コマ ${i.cellIndex + 1}`;
  // フォトストレージの写真（photo-<コマ番号> に id）。画像は、編集パラメータを読んだあとで取りに行く
  const stored: { image: PagedImage; id: string }[] = [];
  for (const [name, id] of Object.entries(fields)) {
    const m = PHOTO_FIELD.exec(name);
    if (!m || m[2] !== 'photo') continue;
    if (!PHOTO_ID.test(id)) throw new FormError(400, `${name} の id が正しくありません`);
    const image: PagedImage = {
      page: Number(m[1] ?? 0),
      cellIndex: Number(m[3]),
      image: Buffer.alloc(0),
    };
    images.push(image);
    stored.push({ image, id });
  }
  if (stored.length > 0 && !loader) {
    throw new FormError(400, 'フォトストレージが設定されていません');
  }
  const bad = images.find((i) => i.cellIndex >= cellCount);
  if (bad) {
    throw new FormError(400, `${where(bad)} はこの用紙にありません（全 ${cellCount} コマ）`);
  }
  const badPage = images.find((i) => i.page >= MAX_PAGES);
  if (badPage) {
    throw new FormError(400, `ページは ${MAX_PAGES} ページまでです（ページ ${badPage.page + 1}）`);
  }
  if (new Set(images.map((i) => `${i.page}-${i.cellIndex}`)).size !== images.length) {
    throw new FormError(400, '同じコマに複数の写真が指定されています');
  }
  // コマごとの編集パラメータ（edit-<コマ番号> に JSON）。写真のあるコマにだけ付けられる
  for (const [name, text] of Object.entries(fields)) {
    const m = PHOTO_FIELD.exec(name);
    if (!m || m[2] !== 'edit') continue;
    const at = { page: Number(m[1] ?? 0), cellIndex: Number(m[3]) };
    const image = images.find((i) => i.page === at.page && i.cellIndex === at.cellIndex);
    if (!image) throw new FormError(400, `${where(at)} には写真がないので、編集は指定できません`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new FormError(400, `${name} が JSON として読めません`);
    }
    const edit = cellEditSchema.safeParse(json);
    if (!edit.success) {
      throw new FormError(
        400,
        `${name} が正しくありません: ${edit.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('、')}`,
      );
    }
    image.edit = edit.data;
  }
  // 塗り足しの警告は、コマの位置だけで決まる（どのページでも同じ）ので、使うコマをまとめて調べる
  const warnings = sheetWarnings(paper, bleedMm, [...new Set(images.map((i) => i.cellIndex))]);

  // フォトストレージの写真を取る（プレビュー画像。解像度が足りなければ元のファイル）
  const cells = computeCells(paper);
  const lowRes: { order: number; label: string; dpi: number }[] = [];
  let next = 0;
  const worker = async () => {
    while (next < stored.length) {
      const { image, id } = stored[next++]!;
      const box = bleedRect(cells[image.cellIndex]!, bleedMm);
      try {
        const got = await loader!.load(
          id,
          { w: box.widthMm, h: box.heightMm },
          image.edit ?? DEFAULT_EDIT,
        );
        image.image = got.image;
        if (got.dpi < MIN_PRINT_DPI) {
          lowRes.push({
            order: image.page * cellCount + image.cellIndex,
            label: where(image),
            dpi: Math.round(got.dpi),
          });
        }
      } catch (e) {
        if (e instanceof PhotoStorageError) {
          throw new FormError(e.status, `${where(image)}: ${e.message}`);
        }
        throw new SheetImageError(image.cellIndex, e, multiPage ? image.page : undefined);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, stored.length) }, worker));
  if (lowRes.length > 0) {
    warnings.push(
      `${lowRes
        .sort((a, b) => a.order - b.order)
        .map((l) => `${l.label}（約 ${l.dpi}dpi）`)
        .join(
          '・',
        )} の写真は、解像度が低めです（${MIN_PRINT_DPI}dpi 以上を勧めます）。ぼやけて見えるかもしれません。`,
    );
  }
  const pageNumbers = [...new Set(images.map((i) => i.page))].sort((a, b) => a - b);
  const pages: SheetPage[] = (pageNumbers.length > 0 ? pageNumbers : [0]).map((page) => ({
    page,
    images: images
      .filter((i) => i.page === page)
      .map(({ cellIndex, image, edit }) => ({ cellIndex, image, edit })),
  }));
  return { paper, bleedMm, offsetX, offsetY, pages, multiPage, fields, warnings };
}

type PagedImage = SheetCellImage & { page: number };

/**
 * ページごとに描く。写真が読めないときは、どのページのコマかを伝える
 * （SheetImageError にページの番号を付け直す）。
 */
export async function renderEachPage<T>(
  form: SheetForm,
  render: (images: SheetCellImage[]) => Promise<T>,
): Promise<T[]> {
  const out: T[] = [];
  for (const p of form.pages) {
    try {
      out.push(await render(p.images));
    } catch (e) {
      if (e instanceof SheetImageError && form.multiPage && e.page === undefined) {
        throw new SheetImageError(e.cellIndex, e.cause, p.page);
      }
      throw e;
    }
  }
  return out;
}

/**
 * 写真を割り付けたシートの画像・PDF を作る。
 * format: preview（150dpi・確認用の輪郭つき）/ png（600dpi）/ pdf（用紙と同じ大きさ）
 */
export async function registerSheetRoutes(
  app: FastifyInstance,
  papers: Paper[],
  loader?: PrintImageLoader,
) {
  // 1 ページ最大 10 コマ前後 × MAX_PAGES。写真と編集のフィールドが、コマの数だけ要る
  await app.register(multipart, {
    limits: { fileSize: MAX_PHOTO_BYTES, files: 512, fields: 1024 },
  });

  app.post<{ Querystring: { format?: string } }>('/api/sheet/render', async (req, reply) => {
    const format = formatSchema.safeParse(req.query.format);
    if (!format.success) {
      return reply.code(400).send({ error: 'format は preview / png / pdf のいずれかです' });
    }
    try {
      const form = await readSheetForm(req, papers, loader);
      reply.header('x-sheet-warnings', encodeURIComponent(JSON.stringify(form.warnings)));

      const opts = { bleedMm: form.bleedMm, offsetXMm: form.offsetX, offsetYMm: form.offsetY };
      if (format.data === 'pdf') {
        const jpegs = await renderEachPage(form, (images) =>
          renderSheetJpeg(form.paper, images, { ...opts, dpi: 600 }),
        );
        const pdf = await sheetPdfFromJpegs(form.paper, jpegs);
        return reply.type('application/pdf').send(Buffer.from(pdf));
      }
      if (form.pages.length > 1) {
        throw new FormError(
          400,
          `${format.data} は 1 ページずつ作ります（PDF は複数ページを 1 つにできます）`,
        );
      }
      const png = await renderSheetPng(
        form.paper,
        form.pages[0]!.images,
        format.data === 'preview'
          ? { ...opts, dpi: 150, guides: true }
          : { ...opts, dpi: 600, guides: false },
      );
      return reply.type('image/png').send(png);
    } catch (e) {
      if (e instanceof FormError) return reply.code(e.code).send({ error: e.message });
      if (e instanceof SheetImageError) return reply.code(422).send({ error: e.message });
      throw e;
    }
  });
}
