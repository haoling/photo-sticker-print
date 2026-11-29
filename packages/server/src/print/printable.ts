import { computeCells } from '../papers/geometry.js';
import type { Paper } from '../papers/schema.js';

/**
 * Canon TS7630 のはがき・フチあり印刷で、用紙の端から印刷されない幅（mm）。
 * docs/printer-ts7630.md の値（左右 3.4、上下 3 / 5）。上下のどちらが 3 でどちらが 5 かは
 * 未確認なので、安全側に大きい方を上下の両方に使う。プリンタプロファイル（M4）ができたら置き換える。
 */
export const HAGAKI_BORDERED_MARGIN_MM = { left: 3.4, right: 3.4, top: 5, bottom: 5 } as const;

export const MAX_BLEED_MM = 3;
export const DEFAULT_BLEED_MM = 1;
/**
 * これ未満の塗り足しは勧めない。コマ位置の誤差（写真からの推定値は ±0.2〜0.5mm）に、
 * プリンタの用紙送りの誤差が重なる。29622 の実機（TS7630、光沢スタンダード・後トレイ）では、
 * 印刷がハーフカットより約 0.6mm ずれて、塗り足し 0.5mm では上端に約 0.1mm の白い線が出た。
 */
const MIN_RECOMMENDED_BLEED_MM = 0.8;

/** 塗り足しを含めた範囲が、印刷できない範囲や用紙の外にかかっていないかを調べて、警告を返す。 */
export function sheetWarnings(paper: Paper, bleedMm: number, cellIndexes: number[]): string[] {
  const warnings: string[] = [];
  const m = HAGAKI_BORDERED_MARGIN_MM;
  const { widthMm, heightMm } = paper.sheet;
  const used = new Set(cellIndexes);
  const outside: number[] = [];
  const unprintable: number[] = [];

  const fullBleed: number[] = [];
  const EPS = 1e-6;
  let needsBleed = false; // 用紙の端まで届かない辺があるコマを使っているか（塗り足しが効くか）

  for (const c of computeCells(paper)) {
    if (!used.has(c.index)) continue;
    // 用紙の端までのコマ（全面に敷く用紙）は、その辺の塗り足しが用紙の外に出るのが当たり前なので、
    // その辺は「はみ出す」「印刷できない範囲にかかる」を調べない。代わりに白いフチが残ることを伝える
    const flush = {
      left: c.xMm <= EPS,
      top: c.yMm <= EPS,
      right: c.xMm + c.widthMm >= widthMm - EPS,
      bottom: c.yMm + c.heightMm >= heightMm - EPS,
    };
    if (flush.left || flush.top || flush.right || flush.bottom) fullBleed.push(c.index + 1);
    if (!(flush.left && flush.top && flush.right && flush.bottom)) needsBleed = true;
    const l = flush.left ? m.left : c.xMm - bleedMm;
    const t = flush.top ? m.top : c.yMm - bleedMm;
    const r = flush.right ? widthMm - m.right : c.xMm + c.widthMm + bleedMm;
    const b = flush.bottom ? heightMm - m.bottom : c.yMm + c.heightMm + bleedMm;
    if (l < 0 || t < 0 || r > widthMm || b > heightMm) outside.push(c.index + 1);
    else if (l < m.left || t < m.top || r > widthMm - m.right || b > heightMm - m.bottom) {
      unprintable.push(c.index + 1);
    }
  }
  if (fullBleed.length > 0) {
    warnings.push(
      `コマ ${fullBleed.join('・')} は用紙の端まであります。フチあり印刷では、用紙の端から約 ${m.left}〜${m.top}mm は白いフチになります。`,
    );
  }
  if (outside.length > 0) {
    warnings.push(
      `コマ ${outside.join('・')} は、塗り足しが用紙の外にはみ出します（はみ出した分は切り落とされます）。`,
    );
  }
  if (unprintable.length > 0) {
    warnings.push(
      `コマ ${unprintable.join('・')} は、塗り足しがフチあり印刷で印刷できない範囲（用紙の端から約 ${m.top}mm）にかかります。端が白く抜ける可能性があります。`,
    );
  }
  if (needsBleed && bleedMm < MIN_RECOMMENDED_BLEED_MM) {
    warnings.push(
      `塗り足しが ${MIN_RECOMMENDED_BLEED_MM}mm 未満です。プリンタの用紙送りの誤差${
        paper.verification.status === 'measured' ? 'や、写真から測った推定値のコマ位置の誤差' : ''
      }で、白い隙間が出やすくなります。1mm 程度を勧めます。`,
    );
  }
  return warnings;
}
