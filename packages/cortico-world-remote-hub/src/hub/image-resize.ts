/**
 * 可选图片缩放助手：
 * - 若运行环境已安装 `sharp`，按指定长边与 WebP 质量缩放（跳过 GIF/SVG 以保留动效与矢量）；
 * - 若未安装 `sharp` 或编码异常，自动回退返回原字节，不阻塞主链路，也不引入强制原生依赖。
 */
export interface ImageResizeResult {
  bytes: Uint8Array;
  mime: string;
  transformed: boolean;
}

type SharpFactory = (input: Buffer) => {
  rotate: () => ReturnType<SharpFactory>;
  resize: (opts: { width: number; height: number; fit: 'inside'; withoutEnlargement: boolean }) => ReturnType<SharpFactory>;
  webp: (opts: { quality: number }) => ReturnType<SharpFactory>;
  toBuffer: () => Promise<Buffer>;
};

let sharpLoader: Promise<SharpFactory | null> | null = null;

async function loadSharp(): Promise<SharpFactory | null> {
  if (!sharpLoader) {
    sharpLoader = (async () => {
      try {
        const modName = 'sharp';
        const mod = (await import(modName)) as { default?: SharpFactory };
        return typeof mod.default === 'function' ? mod.default : null;
      } catch {
        return null;
      }
    })();
  }
  return sharpLoader;
}

const PASS_THROUGH_MIMES = new Set(['image/gif', 'image/svg+xml']);

export async function resizeImageBuffer(
  bytes: Uint8Array,
  mime: string,
  opts: { maxSide: number; quality: number },
): Promise<ImageResizeResult> {
  const cleanMime = mime.split(';')[0].trim().toLowerCase();
  if (!cleanMime.startsWith('image/') || PASS_THROUGH_MIMES.has(cleanMime) || bytes.byteLength === 0) {
    return { bytes, mime, transformed: false };
  }
  const sharp = await loadSharp();
  if (!sharp) {
    return { bytes, mime, transformed: false };
  }
  try {
    const out = await sharp(Buffer.from(bytes))
      .rotate()
      .resize({ width: opts.maxSide, height: opts.maxSide, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: opts.quality })
      .toBuffer();
    if (out.byteLength === 0) {
      return { bytes, mime, transformed: false };
    }
    return { bytes: new Uint8Array(out), mime: 'image/webp', transformed: true };
  } catch {
    return { bytes, mime, transformed: false };
  }
}
