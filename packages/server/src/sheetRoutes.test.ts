import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { loadPapers, paperSchema, type Paper } from './papers/index.js';
import { multipartBody, type Part } from './testing/multipart.js';

const config = { immichUrl: 'http://x', immichApiKey: 'secret', port: 3000 };
let papers: Paper[];
let photo: Buffer;

beforeAll(async () => {
  papers = await loadPapers(fileURLToPath(new URL('../../../papers', import.meta.url)));
  photo = await sharp({ create: { width: 600, height: 400, channels: 3, background: '#3a7' } })
    .jpeg()
    .toBuffer();
});

const file = (cell: number, data: Buffer = photo): Part => ({
  name: `cell-${cell}`,
  filename: `p${cell}.jpg`,
  data,
});
const field = (name: string, value: string): Part => ({ name, value });

async function post(parts: Part[], query = 'format=preview', list: Paper[] = papers) {
  const app = await buildApp({ config, papers: list, logger: false });
  return app.inject({ method: 'POST', url: `/api/sheet/render?${query}`, ...multipartBody(parts) });
}
const warningsOf = (res: { headers: Record<string, unknown> }) =>
  JSON.parse(decodeURIComponent(String(res.headers['x-sheet-warnings']))) as string[];

describe('POST /api/sheet/render', () => {
  it('preview: 150dpi の PNG と、警告（なし）を返す', async () => {
    const res = await post([field('paperId', 'aone-29622'), file(0), file(1)]);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(await sharp(res.rawPayload).metadata()).toMatchObject({ width: 591, height: 874 });
    expect(warningsOf(res)).toEqual([]);
  });

  it('png: 600dpi（2362×3496）。pdf: PDF', async () => {
    const png = await post([field('paperId', 'aone-29622'), file(0)], 'format=png');
    expect(await sharp(png.rawPayload).metadata()).toMatchObject({
      width: 2362,
      height: 3496,
      density: 600,
    });
    const pdf = await post([field('paperId', 'aone-29622'), file(0)], 'format=pdf');
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('塗り足し・位置補正の指定を受け付け、印刷できない範囲にかかると警告する', async () => {
    const res = await post([
      field('paperId', 'aone-29622'),
      field('bleedMm', '3'),
      field('offsetX', '0.5'),
      field('offsetY', '-0.2'),
      file(9),
    ]);
    expect(res.statusCode).toBe(200);
    expect(warningsOf(res)[0]).toContain('コマ 10');
  });

  it('edit-<コマ番号> の編集パラメータを受け付ける。範囲外・JSON でない・写真のないコマは 400', async () => {
    const ok = await post([
      field('paperId', 'aone-29622'),
      file(0),
      field('edit-0', JSON.stringify({ zoom: 2, focusX: 0, focusY: 0, rotation: 90, flipH: true })),
    ]);
    expect(ok.statusCode).toBe(200);
    const cases: [string, Part[]][] = [
      ['範囲外の拡大', [field('paperId', 'aone-29622'), file(0), field('edit-0', '{"zoom":9}')]],
      ['不正な回転', [field('paperId', 'aone-29622'), file(0), field('edit-0', '{"rotation":45}')]],
      ['JSON でない', [field('paperId', 'aone-29622'), file(0), field('edit-0', 'zoom=2')]],
      ['写真のないコマ', [field('paperId', 'aone-29622'), file(0), field('edit-3', '{"zoom":2}')]],
    ];
    for (const [label, parts] of cases) {
      expect((await post(parts)).statusCode, label).toBe(400);
    }
  });

  it('入力の誤りは 400', async () => {
    const cases: [string, Part[]][] = [
      ['用紙の指定なし', [file(0)]],
      ['塗り足しが範囲外', [field('paperId', 'aone-29622'), field('bleedMm', '6'), file(0)]],
      ['位置補正が範囲外', [field('paperId', 'aone-29622'), field('offsetX', '99'), file(0)]],
      [
        'フィールド名が違う',
        [field('paperId', 'aone-29622'), { name: 'photo', filename: 'a.jpg', data: photo }],
      ],
      ['コマが無い', [field('paperId', 'aone-29622'), file(10)]],
      ['同じコマが重複', [field('paperId', 'aone-29622'), file(1), file(1)]],
    ];
    for (const [label, parts] of cases) {
      expect((await post(parts)).statusCode, label).toBe(400);
    }
    expect((await post([file(0)], 'format=jpeg')).statusCode).toBe(400);
  });

  it('multipart でない送信は 400、存在しない用紙は 404', async () => {
    const app = await buildApp({ config, papers, logger: false });
    const res = await app.inject({ method: 'POST', url: '/api/sheet/render', payload: { a: 1 } });
    expect(res.statusCode).toBe(400);
    expect((await post([field('paperId', 'nothing'), file(0)])).statusCode).toBe(404);
  });

  it('コマ位置が未測定の用紙は 409', async () => {
    const base = papers.find((p) => p.id === 'aone-29662')!;
    const unmeasured = paperSchema.parse({
      ...base,
      id: 'unmeasured',
      layout: {
        ...base.layout,
        firstCellLeftMm: null,
        firstCellTopMm: null,
        pitchXMm: null,
        pitchYMm: null,
      },
      verification: { status: 'unmeasured' },
    });
    expect(
      (await post([field('paperId', 'unmeasured'), file(0)], 'format=preview', [unmeasured]))
        .statusCode,
    ).toBe(409);
  });

  it('写真が読めないときは 422 で、どのコマかを伝える', async () => {
    const res = await post([field('paperId', 'aone-29622'), file(2, Buffer.from('not an image'))]);
    expect(res.statusCode).toBe(422);
    expect(res.json<{ error: string }>().error).toContain('コマ 3');
  });
});

describe('POST /api/sheet/render（複数ページ）', () => {
  const pageFile = (page: number, cell: number, data: Buffer = photo): Part => ({
    name: `p${page}-cell-${cell}`,
    filename: `p${page}-${cell}.jpg`,
    data,
  });

  it('pdf: 写真のあるページだけを、ページの順に 1 ページずつ入れる', async () => {
    const res = await post(
      [field('paperId', 'aone-29622'), pageFile(2, 0), pageFile(0, 1), pageFile(0, 3)],
      'format=pdf',
    );
    expect(res.statusCode).toBe(200);
    const doc = await PDFDocument.load(res.rawPayload);
    expect(doc.getPageCount()).toBe(2); // ページ 2（1 番目）は写真がないので入らない
    expect(doc.getPage(1).getSize().width).toBeCloseTo((100 * 72) / 25.4, 1);
  });

  it('ページつきの名前でも 1 ページなら preview / png を作れる。複数ページの preview / png は 400', async () => {
    const one = await post([field('paperId', 'aone-29622'), pageFile(3, 0)]);
    expect(one.statusCode).toBe(200);
    for (const format of ['preview', 'png']) {
      const res = await post(
        [field('paperId', 'aone-29622'), pageFile(0, 0), pageFile(1, 0)],
        `format=${format}`,
      );
      expect(res.statusCode, format).toBe(400);
    }
  });

  it('編集はページごと。別のページの同じコマは重複にならない', async () => {
    const ok = await post(
      [
        field('paperId', 'aone-29622'),
        pageFile(0, 0),
        pageFile(1, 0),
        field('p1-edit-0', JSON.stringify({ zoom: 2 })),
      ],
      'format=pdf',
    );
    expect(ok.statusCode).toBe(200);
    const noPhoto = await post([
      field('paperId', 'aone-29622'),
      pageFile(0, 0),
      field('p1-edit-0', JSON.stringify({ zoom: 2 })),
    ]);
    expect(noPhoto.statusCode).toBe(400);
    expect(noPhoto.json<{ error: string }>().error).toContain('ページ 2 のコマ 1');
  });

  it('警告と、写真が読めないときのエラーで、ページの番号も伝える', async () => {
    const warn = await post(
      [field('paperId', 'aone-29622'), field('bleedMm', '3'), pageFile(0, 0), pageFile(1, 9)],
      'format=pdf',
    );
    expect(warningsOf(warn)[0]).toContain('コマ 1・10 は'); // 塗り足しの警告はコマの位置で決まるので、ページをまたいでまとめる
    const bad = await post(
      [field('paperId', 'aone-29622'), pageFile(0, 0), pageFile(1, 2, Buffer.from('x'))],
      'format=pdf',
    );
    expect(bad.statusCode).toBe(422);
    expect(bad.json<{ error: string }>().error).toContain('ページ 2 のコマ 3');
  });

  it('ページの上限を超える・同じページの同じコマが重複するときは 400', async () => {
    expect((await post([field('paperId', 'aone-29622'), pageFile(30, 0)])).statusCode).toBe(400);
    expect(
      (await post([field('paperId', 'aone-29622'), pageFile(1, 0), pageFile(1, 0)])).statusCode,
    ).toBe(400);
    // p0-cell-0 と cell-0 は同じコマ
    expect((await post([field('paperId', 'aone-29622'), pageFile(0, 0), file(0)])).statusCode).toBe(
      400,
    );
  });
});

describe('GET /api/papers', () => {
  it('印刷できる用紙に cells（コマの位置とサイズ）を含める', async () => {
    const app = await buildApp({ config, papers, logger: false });
    const body = (await app.inject('/api/papers')).json<{
      papers: { id: string; cells: { xMm: number; yMm: number }[] | null }[];
    }>();
    const p = body.papers.find((x) => x.id === 'aone-26009')!;
    expect(p.cells).toHaveLength(10);
    expect(p.cells![0]).toMatchObject({ xMm: 8.5, yMm: 8 });
  });
});
