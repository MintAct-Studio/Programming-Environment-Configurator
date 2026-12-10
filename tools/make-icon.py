"""生成 ModelEnv 图标。

设计：
  深蓝紫渐变圆角方块（Windows 应用图标习惯）
  中间白色 M 主干，线条端点做圆角
  顶部两个青色节点 —— 表示「模型接上了环境」

输出：
  assets/icon.png   1024 基准图
  assets/icon-256.png
  assets/icon.ico   16/24/32/48/64/128/256 多尺寸
"""
import os
import struct

from PIL import Image, ImageDraw, ImageFilter

S = 1024          # 设计尺寸
SS = 4            # 超采样倍数
OUT = r"D:\AutoED\assets"

BG_TOP = (58, 108, 255)      # #3A6CFF
BG_BOTTOM = (124, 58, 237)   # #7C3AED
NODE = (110, 231, 255)       # #6EE7FF 青色节点
WHITE = (255, 255, 255)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def rounded_mask(size, radius):
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def main():
    n = S * SS
    # 1) 渐变底
    grad = Image.new("RGB", (1, n))
    px = grad.load()
    for y in range(n):
        # 斜向渐变：上偏蓝，下偏紫
        t = y / (n - 1)
        px[0, y] = lerp(BG_TOP, BG_BOTTOM, t ** 0.92)
    bg = grad.resize((n, n), Image.BILINEAR)

    # 2) 左上高光，避免整块死板
    glow = Image.new("L", (n, n), 0)
    gd = ImageDraw.Draw(glow)
    gd.ellipse([-n * 0.35, -n * 0.55, n * 0.75, n * 0.55], fill=70)
    glow = glow.filter(ImageFilter.GaussianBlur(n * 0.06))
    bg = Image.composite(Image.new("RGB", (n, n), (255, 255, 255)), bg, glow.point(lambda v: v // 3))

    layer = bg.convert("RGBA")
    layer.putalpha(rounded_mask(n, int(n * 0.225)))

    # 3) M 主干（五点折线）
    def p(x, y):
        return (int(x / S * n), int(y / S * n))

    pts = [p(272, 716), p(272, 352), p(512, 604), p(752, 352), p(752, 716)]
    stroke = int(92 / S * n)

    m_layer = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    md = ImageDraw.Draw(m_layer)

    # 轻微投影，让小尺寸也有立体感
    shadow = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).line(pts, fill=(0, 0, 0, 90), width=stroke, joint="curve")
    for a, b in zip(pts, pts[1:]):
        for q in (a, b):
            ImageDraw.Draw(shadow).ellipse(
                [q[0] - stroke // 2, q[1] - stroke // 2, q[0] + stroke // 2, q[1] + stroke // 2],
                fill=(0, 0, 0, 90))
    shadow = shadow.filter(ImageFilter.GaussianBlur(n * 0.012))
    m_layer.alpha_composite(shadow, (0, int(n * 0.008)))

    md.line(pts, fill=WHITE + (255,), width=stroke, joint="curve")
    for q in pts:
        md.ellipse([q[0] - stroke // 2, q[1] - stroke // 2, q[0] + stroke // 2, q[1] + stroke // 2],
                   fill=WHITE + (255,))

    # 4) 顶部两个节点
    r = int(58 / S * n)
    for q in (pts[1], pts[3]):
        md.ellipse([q[0] - r, q[1] - r, q[0] + r, q[1] + r], fill=WHITE + (255,))
        r2 = int(34 / S * n)
        md.ellipse([q[0] - r2, q[1] - r2, q[0] + r2, q[1] + r2], fill=NODE + (255,))

    layer.alpha_composite(m_layer)

    # 5) 外描边，浅色背景下有轮廓
    edge = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    ImageDraw.Draw(edge).rounded_rectangle(
        [1, 1, n - 2, n - 2], radius=int(n * 0.225), outline=(255, 255, 255, 26), width=max(2, n // 340))
    layer.alpha_composite(edge)

    # 6) 输出
    big = layer.resize((S, S), Image.LANCZOS)
    big.save(os.path.join(OUT, "icon.png"))
    big.resize((256, 256), Image.LANCZOS).save(os.path.join(OUT, "icon-256.png"))

    sizes = [16, 24, 32, 48, 64, 128, 256]
    # ICO 必须从大图按 sizes 逐级缩放；直接 save 小图会只写进去一个尺寸
    big.save(os.path.join(OUT, "icon.ico"), format="ICO", sizes=[(s, s) for s in sizes])
    print("已生成 icon.png / icon-256.png / icon.ico")
    print("  尺寸:", ", ".join(f"{s}x{s}" for s in sizes))


if __name__ == "__main__":
    main()
