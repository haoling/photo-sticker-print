import sharp from 'sharp';
import {
  buildJobAttributes,
  encodePwgPage,
  encodePwgRasterPages,
  printJob,
  type PrinterTarget,
  type SubmittedJob,
} from '../ipp/index.js';
import type { Paper } from '../papers/schema.js';
import { pageSizePx } from './testPrint.js';

export interface SendOptions {
  mediaType?: string;
  mediaSource?: string;
  borderless: boolean;
  /** 3 = draft, 4 = normal, 5 = high */
  quality: number;
  copies: number;
}

export interface SentJob extends SubmittedJob {
  raster: { widthPx: number; heightPx: number; bytes: number; pages: number };
}

const DPI = 600; // TS7630 は 600dpi のみ対応

/**
 * 用紙ぴったり（600dpi）のページ画像（PNG）を、PWG Raster の 1 ページぶんにする。
 * 画素のままだと 1 ページ 25MB ほどあるので、ページごとにすぐ圧縮して、複数ページでもメモリを食わないようにする。
 */
export async function pwgPageFromPng(
  paper: Paper,
  png: Buffer,
  options: Pick<SendOptions, 'mediaType' | 'quality' | 'copies'>,
): Promise<Buffer> {
  const { widthPx, heightPx } = pageSizePx(paper, DPI);
  const { data, info } = await sharp(png)
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== widthPx || info.height !== heightPx || info.channels !== 3) {
    throw new RangeError(
      `ページ画像の大きさが用紙と合いません（${info.width}×${info.height}、期待 ${widthPx}×${heightPx}）`,
    );
  }
  const ptPerMm = 72 / 25.4;
  return encodePwgPage({
    rgb: data,
    width: widthPx,
    height: heightPx,
    dpi: DPI,
    pageWidthPt: paper.sheet.widthMm * ptPerMm,
    pageHeightPt: paper.sheet.heightMm * ptPerMm,
    mediaType: options.mediaType,
    quality: options.quality,
    copies: options.copies,
  });
}

/**
 * pwgPageFromPng で作ったページを、1 つの文書（PWG Raster）にまとめて IPP の Print-Job で送る。
 * 複数ページでも 1 つのジョブになり、プリンタはページの順に刷る。
 * 画像の大きさは用紙そのもの（はがきなら 2362 × 3496）。プリンタが用紙全体をどう解釈するかは
 * 実機で確認が要る（docs/printer-ts7630.md の「試し刷りで確認すること」）。
 */
export async function sendPagesToPrinter(
  target: PrinterTarget,
  paper: Paper,
  pages: Buffer[],
  options: SendOptions,
  jobName: string,
): Promise<SentJob> {
  if (pages.length === 0) throw new RangeError('送るページがありません');
  const { widthPx, heightPx } = pageSizePx(paper, DPI);
  const raster = encodePwgRasterPages(pages);
  const job = await printJob(target, {
    jobName,
    documentFormat: 'image/pwg-raster',
    data: raster,
    jobAttributes: buildJobAttributes({
      paperWidthMm: paper.sheet.widthMm,
      paperHeightMm: paper.sheet.heightMm,
      ...options,
      dpi: DPI,
    }),
  });
  return { ...job, raster: { widthPx, heightPx, bytes: raster.length, pages: pages.length } };
}

/** 用紙ぴったり（600dpi）のページ画像（PNG）1 枚を、PWG Raster にして送る */
export async function sendPageToPrinter(
  target: PrinterTarget,
  paper: Paper,
  png: Buffer,
  options: SendOptions,
  jobName: string,
): Promise<SentJob> {
  return sendPagesToPrinter(
    target,
    paper,
    [await pwgPageFromPng(paper, png, options)],
    options,
    jobName,
  );
}
