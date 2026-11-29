"""バイブルサイズ（6 穴）リフィルに全面印刷する PDF を作る。

画像を 95×170mm のページ全体に cover で敷き、綴じ穴の位置だけ白い円で抜く。
ページは 表（穴が左）、裏（穴が右）、表、裏… の順。長辺とじで、上下は反転しない。

    python3 tools/bible-refill-pdf.py -o out.pdf a.jpg b.jpg c.png
    python3 tools/bible-refill-pdf.py -o out.pdf --align left,center a.jpg b.jpg
    python3 tools/bible-refill-pdf.py -o out.pdf --preview-dir preview a.jpg b.jpg

- 画像は縮小も再圧縮もしない。JPEG はファイルのまま埋め込み、それ以外は可逆圧縮で埋め込む。
  はみ出した部分は、ページの外に出るだけで画素は残る（PDF のクリップで隠す）。
- EXIF の向きは、PDF の座標変換で反映する（画素は回さない）。
- --preview-dir を付けると、各ページの PNG と、実際の穴（直径 5.5mm）を赤い線で重ねた PNG を出す。

必要なもの: reportlab、Pillow。プレビューには pypdfium2 か poppler の pdftoppm。
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw
from reportlab import rl_config
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas

# 用紙（実物で照合済み。変えないこと）。座標は用紙の左上が原点、右と下が正、単位 mm
PAGE_W = 95.0
PAGE_H = 170.0
HOLE_YS = (21.5, 40.5, 59.5, 110.5, 129.5, 148.5)
HOLE_X_FROM_EDGE = 6.5
HOLE_DIAMETER = 5.5
MASK_RADIUS = 3.75  # 穴径 5.5mm + 周囲 1mm ずつ

rl_config.useA85 = 0  # 画像を ASCII85 で膨らませない

ALIGNS = ("left", "center", "right")


def hole_centers(page_index: int) -> list[tuple[float, float]]:
    """page_index は 0 始まり。偶数（1, 3, 5… ページ目）が表で穴は左、奇数が裏で穴は右。"""
    x = HOLE_X_FROM_EDGE if page_index % 2 == 0 else PAGE_W - HOLE_X_FROM_EDGE
    return [(x, y) for y in HOLE_YS]


def exif_orientation(path: Path) -> int:
    with Image.open(path) as im:
        return int(im.getexif().get(0x0112, 1) or 1)


# EXIF の向きごとの、保存された画素 → 正しい向き の変換。
# (正しい向きで横と縦が入れ替わるか, 単位正方形上の行列 a b c d e f)
# 行列は reportlab（y 上向き）で、保存画像を (0,0)-(1,1) に描いたものを、
# 正しい向きの画像が (0,0)-(1,1) に来るように写す。
_ORIENT = {
    1: (False, (1, 0, 0, 1, 0, 0)),
    2: (False, (-1, 0, 0, 1, 1, 0)),  # 左右反転
    3: (False, (-1, 0, 0, -1, 1, 1)),  # 180°
    4: (False, (1, 0, 0, -1, 0, 1)),  # 上下反転
    5: (True, (0, -1, -1, 0, 1, 1)),  # 転置
    6: (True, (0, -1, 1, 0, 0, 1)),  # 時計回りに 90° 回して見る
    7: (True, (0, 1, 1, 0, 0, 0)),  # 反転置
    8: (True, (0, 1, -1, 0, 1, 0)),  # 反時計回りに 90° 回して見る
}


def draw_page(c: canvas.Canvas, path: Path, align: str, page_index: int) -> None:
    reader = ImageReader(str(path))
    sw, sh = reader.getSize()  # 保存された画素数
    swap, matrix = _ORIENT.get(exif_orientation(path), _ORIENT[1])
    iw, ih = (sh, sw) if swap else (sw, sh)  # 正しい向きでの画素数

    # cover: ページ全体を覆う最小の倍率（縦横比は保つ）
    scale = max(PAGE_W / iw, PAGE_H / ih)
    dw, dh = iw * scale, ih * scale  # mm
    if align == "left":
        x0 = 0.0
    elif align == "right":
        x0 = PAGE_W - dw
    else:
        x0 = (PAGE_W - dw) / 2
    y0 = (PAGE_H - dh) / 2  # 縦にはみ出すときは常に上下中央（PDF の y は下から）

    c.saveState()
    p = c.beginPath()
    p.rect(0, 0, PAGE_W * mm, PAGE_H * mm)
    c.clipPath(p, stroke=0, fill=0)
    # 正しい向きの画像が (x0, y0)-(x0+dw, y0+dh) に来るように、単位正方形から写す
    c.translate(x0 * mm, y0 * mm)
    c.scale(dw * mm, dh * mm)
    c.transform(*matrix)
    c.drawImage(reader, 0, 0, width=1, height=1, mask="auto")
    c.restoreState()

    # 綴じ穴の白抜き（帯状には抜かない）
    c.setFillColorRGB(1, 1, 1)
    c.setStrokeColorRGB(1, 1, 1)
    for hx, hy in hole_centers(page_index):
        c.circle(hx * mm, (PAGE_H - hy) * mm, MASK_RADIUS * mm, stroke=0, fill=1)


def build_pdf(images: list[Path], aligns: list[str], out: Path) -> None:
    c = canvas.Canvas(str(out), pagesize=(PAGE_W * mm, PAGE_H * mm), pageCompression=1)
    c.setTitle(out.stem)
    for i, (path, align) in enumerate(zip(images, aligns)):
        draw_page(c, path, align, i)
        c.showPage()
    c.save()


def render_previews(pdf: Path, out_dir: Path, dpi: int) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    pages: list[Path] = []
    try:
        import pypdfium2 as pdfium

        doc = pdfium.PdfDocument(str(pdf))
        for i in range(len(doc)):
            img = doc[i].render(scale=dpi / 72).to_pil()
            p = out_dir / f"page-{i + 1:02d}.png"
            img.save(p)
            pages.append(p)
    except ImportError:
        if not shutil.which("pdftoppm"):
            sys.exit("プレビューには pypdfium2 か pdftoppm が要ります")
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["pdftoppm", "-r", str(dpi), "-png", str(pdf), f"{tmp}/p"], check=True)
            for i, src in enumerate(sorted(Path(tmp).glob("p-*.png"))):
                p = out_dir / f"page-{i + 1:02d}.png"
                shutil.move(src, p)
                pages.append(p)

    # 実際の穴（直径 5.5mm）を赤い線で重ねた確認用
    for i, p in enumerate(pages):
        img = Image.open(p).convert("RGB")
        px = img.width / PAGE_W
        d = ImageDraw.Draw(img)
        for hx, hy in hole_centers(i):
            r = HOLE_DIAMETER / 2 * px
            d.ellipse(
                (hx * px - r, hy * px - r, hx * px + r, hy * px + r),
                outline=(255, 0, 0),
                width=max(1, round(px * 0.2)),
            )
        img.save(p.with_name(p.stem + "-holes.png"))
    return pages


def main() -> None:
    ap = argparse.ArgumentParser(description="バイブルサイズ 6 穴リフィル用の全面印刷 PDF を作る")
    ap.add_argument("images", nargs="+", type=Path, help="ページ順の画像（表、裏、表、裏…）")
    ap.add_argument("-o", "--output", type=Path, required=True, help="出力する PDF")
    ap.add_argument(
        "--align",
        default="center",
        help="横にはみ出すときのトリミング位置 left / center / right。"
        "1 つなら全ページ、カンマ区切りならページごと（既定 center）",
    )
    ap.add_argument("--preview-dir", type=Path, help="各ページの PNG プレビューを出すディレクトリ")
    ap.add_argument("--preview-dpi", type=int, default=150)
    args = ap.parse_args()

    aligns = [a.strip() for a in args.align.split(",")]
    if len(aligns) == 1:
        aligns *= len(args.images)
    if len(aligns) != len(args.images):
        sys.exit(f"--align の数（{len(aligns)}）が画像の数（{len(args.images)}）と合いません")
    bad = [a for a in aligns if a not in ALIGNS]
    if bad:
        sys.exit(f"--align は left / center / right のどれかです: {', '.join(bad)}")
    missing = [str(p) for p in args.images if not p.is_file()]
    if missing:
        sys.exit(f"画像がありません: {', '.join(missing)}")

    build_pdf(args.images, aligns, args.output)
    print(f"{args.output}: {len(args.images)} ページ")
    if args.preview_dir:
        for p in render_previews(args.output, args.preview_dir, args.preview_dpi):
            print(f"  {p}（穴の線つき: {p.stem}-holes.png）")


if __name__ == "__main__":
    main()
