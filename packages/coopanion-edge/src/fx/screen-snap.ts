import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ScreenSnapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenSnapRequest {
  /** 输出缩放比例（0.25..1.0），默认 0.5。 */
  scale: number;
  /** true 时跳过透明分层窗（Windows GDI 仅使用 SRCCOPY）；false 时附加 CAPTUREBLT。 */
  hideOverlay: boolean;
  /** 超时时间（ms，100..1500），供异步截屏实现使用。 */
  timeoutMs: number;
  /** 可选的物理像素区域（通常为 `/pet` 窗口的物理矩形，保证多屏/任务栏 1:1 UV 对齐）。 */
  rect?: ScreenSnapRect;
  /** 输出最长边像素上限（默认 1920，防 4K/8K `scale=1` 内存与传输暴涨）。 */
  maxDim?: number;
}

export interface ScreenSnapResult {
  contentType: string;
  body: Buffer;
  width: number;
  height: number;
}

/** 跨平台屏幕背景快照提供者接口（供 `/edge/screen-snap` 路由与测试注入复用）。 */
export interface ScreenSnapProvider {
  readonly platform: string;
  readonly supported: boolean;
  capture(req: ScreenSnapRequest): Promise<ScreenSnapResult | null>;
}

const DEFAULT_MAX_DIM = 1920;
const SRCCOPY = 0x00cc0020;
const CAPTUREBLT = 0x40000000;
const COLORONCOLOR = 3;
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;
const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;
const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4;

interface Win32GdiBindings {
  GetSystemMetrics(index: number): number;
  GetDC(hwnd: unknown): unknown;
  ReleaseDC(hwnd: unknown, hdc: unknown): number;
  CreateCompatibleDC(hdc: unknown): unknown;
  CreateCompatibleBitmap(hdc: unknown, w: number, h: number): unknown;
  SelectObject(hdc: unknown, obj: unknown): unknown;
  SetStretchBltMode(hdc: unknown, mode: number): number;
  StretchBlt(
    dst: unknown, dx: number, dy: number, dw: number, dh: number,
    src: unknown, sx: number, sy: number, sw: number, sh: number,
    rop: number,
  ): number;
  GetDIBits(
    hdc: unknown, hbm: unknown, start: number, lines: number,
    bits: Buffer, bmi: Buffer, usage: number,
  ): number;
  DeleteObject(obj: unknown): number;
  DeleteDC(hdc: unknown): number;
}

let cachedGdi: Win32GdiBindings | null | undefined;

function loadKoffi(): { load: (lib: string) => { func: (sig: string) => (...args: never[]) => unknown } } | null {
  const localReq = createRequire(import.meta.url);
  try {
    return localReq('koffi');
  } catch {
    // pnpm 严格依赖模式下，koffi 挂在 cortico-world-desktop-pet 依赖树下
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../cortico-world-desktop-pet/package.json'),
    resolve(here, '../../../../packages/cortico-world-desktop-pet/package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      return createRequire(pkgPath)('koffi');
    } catch {
      // try next candidate
    }
  }
  return null;
}

function getWin32Gdi(): Win32GdiBindings | null {
  if (cachedGdi !== undefined) return cachedGdi;
  if (process.platform !== 'win32') {
    cachedGdi = null;
    return null;
  }
  try {
    const koffi = loadKoffi();
    if (!koffi) {
      cachedGdi = null;
      return null;
    }
    const user32 = koffi.load('user32.dll');
    const gdi32 = koffi.load('gdi32.dll');

    // Edge 子进程默认可能是 DPI Unaware，尝试声明 Per-Monitor V2 以获取真实物理像素坐标（已设置过会安全忽略）
    try {
      const setDpi = user32.func('void * __stdcall SetProcessDpiAwarenessContext(intptr_t value)') as (v: number) => unknown;
      setDpi(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    } catch {
      // ignore on older Windows or when already configured
    }

    cachedGdi = {
      GetSystemMetrics: user32.func('int __stdcall GetSystemMetrics(int nIndex)') as Win32GdiBindings['GetSystemMetrics'],
      GetDC: user32.func('void * __stdcall GetDC(void *hwnd)') as Win32GdiBindings['GetDC'],
      ReleaseDC: user32.func('int __stdcall ReleaseDC(void *hwnd, void *hdc)') as Win32GdiBindings['ReleaseDC'],
      CreateCompatibleDC: gdi32.func('void * __stdcall CreateCompatibleDC(void *hdc)') as Win32GdiBindings['CreateCompatibleDC'],
      CreateCompatibleBitmap: gdi32.func('void * __stdcall CreateCompatibleBitmap(void *hdc, int w, int h)') as Win32GdiBindings['CreateCompatibleBitmap'],
      SelectObject: gdi32.func('void * __stdcall SelectObject(void *hdc, void *obj)') as Win32GdiBindings['SelectObject'],
      SetStretchBltMode: gdi32.func('int __stdcall SetStretchBltMode(void *hdc, int mode)') as Win32GdiBindings['SetStretchBltMode'],
      StretchBlt: gdi32.func(
        'int __stdcall StretchBlt(void *dst, int dx, int dy, int dw, int dh, void *src, int sx, int sy, int sw, int sh, uint32_t rop)',
      ) as Win32GdiBindings['StretchBlt'],
      GetDIBits: gdi32.func(
        'int __stdcall GetDIBits(void *hdc, void *hbm, uint32_t start, uint32_t lines, void *bits, void *bmi, uint32_t usage)',
      ) as Win32GdiBindings['GetDIBits'],
      DeleteObject: gdi32.func('int __stdcall DeleteObject(void *obj)') as Win32GdiBindings['DeleteObject'],
      DeleteDC: gdi32.func('int __stdcall DeleteDC(void *hdc)') as Win32GdiBindings['DeleteDC'],
    };
    return cachedGdi;
  } catch {
    cachedGdi = null;
    return null;
  }
}

function clampRectToVirtualScreen(
  reqRect: ScreenSnapRect | undefined,
  gdi: Win32GdiBindings,
): ScreenSnapRect | null {
  const vx = gdi.GetSystemMetrics(SM_XVIRTUALSCREEN);
  const vy = gdi.GetSystemMetrics(SM_YVIRTUALSCREEN);
  const vw = gdi.GetSystemMetrics(SM_CXVIRTUALSCREEN);
  const vh = gdi.GetSystemMetrics(SM_CYVIRTUALSCREEN);

  if (
    reqRect
    && Number.isFinite(reqRect.x)
    && Number.isFinite(reqRect.y)
    && Number.isFinite(reqRect.width)
    && Number.isFinite(reqRect.height)
    && reqRect.width >= 4
    && reqRect.height >= 4
    && vw > 0
    && vh > 0
  ) {
    const x1 = Math.max(vx, Math.round(reqRect.x));
    const y1 = Math.max(vy, Math.round(reqRect.y));
    const x2 = Math.min(vx + vw, Math.round(reqRect.x + reqRect.width));
    const y2 = Math.min(vy + vh, Math.round(reqRect.y + reqRect.height));
    if (x2 - x1 >= 4 && y2 - y1 >= 4) {
      return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
    }
  }

  const pw = gdi.GetSystemMetrics(SM_CXSCREEN);
  const ph = gdi.GetSystemMetrics(SM_CYSCREEN);
  if (pw > 0 && ph > 0) {
    return { x: 0, y: 0, width: pw, height: ph };
  }
  if (vw > 0 && vh > 0) {
    return { x: vx, y: vy, width: vw, height: vh };
  }
  return null;
}

function captureWin32Bmp(req: ScreenSnapRequest): ScreenSnapResult | null {
  const gdi = getWin32Gdi();
  if (!gdi) return null;

  const src = clampRectToVirtualScreen(req.rect, gdi);
  if (!src) return null;

  const scale = Number.isFinite(req.scale) ? Math.max(0.25, Math.min(1.0, req.scale)) : 0.5;
  const maxDim = typeof req.maxDim === 'number' && Number.isFinite(req.maxDim)
    ? Math.max(64, Math.min(3840, Math.round(req.maxDim)))
    : DEFAULT_MAX_DIM;

  let ow = Math.max(1, Math.round(src.width * scale));
  let oh = Math.max(1, Math.round(src.height * scale));
  const longest = Math.max(ow, oh);
  if (longest > maxDim) {
    const ratio = maxDim / longest;
    ow = Math.max(1, Math.round(ow * ratio));
    oh = Math.max(1, Math.round(oh * ratio));
  }

  const screenDc = gdi.GetDC(null);
  if (!screenDc) return null;
  const memDc = gdi.CreateCompatibleDC(screenDc);
  if (!memDc) {
    gdi.ReleaseDC(null, screenDc);
    return null;
  }
  const bmp = gdi.CreateCompatibleBitmap(screenDc, ow, oh);
  if (!bmp) {
    gdi.DeleteDC(memDc);
    gdi.ReleaseDC(null, screenDc);
    return null;
  }

  try {
    const oldObj = gdi.SelectObject(memDc, bmp);
    gdi.SetStretchBltMode(memDc, COLORONCOLOR);
    const rop = req.hideOverlay ? SRCCOPY : ((SRCCOPY | CAPTUREBLT) >>> 0);
    const ok = gdi.StretchBlt(
      memDc, 0, 0, ow, oh,
      screenDc, src.x, src.y, src.width, src.height,
      rop,
    );
    gdi.SelectObject(memDc, oldObj);
    if (!ok) return null;

    // 24-bit bottom-up BGR BMP：避免 32-bit GDI alpha=0 全透明问题，体积少 25%，零 JS 逐像素转换
    const stride = (ow * 3 + 3) & ~3;
    const pixelBytes = stride * oh;
    const headerBytes = 54;
    const fileBytes = headerBytes + pixelBytes;

    const bmi = Buffer.alloc(40);
    bmi.writeUInt32LE(40, 0);          // biSize
    bmi.writeInt32LE(ow, 4);           // biWidth
    bmi.writeInt32LE(oh, 8);           // biHeight (>0: 标准 bottom-up BMP)
    bmi.writeUInt16LE(1, 12);          // biPlanes
    bmi.writeUInt16LE(24, 14);         // biBitCount (24-bit BGR)
    bmi.writeUInt32LE(0, 16);          // biCompression (BI_RGB)
    bmi.writeUInt32LE(pixelBytes, 20); // biSizeImage

    const out = Buffer.allocUnsafe(fileBytes);
    // 14-byte BITMAPFILEHEADER
    out.writeUInt16LE(0x4d42, 0);      // 'BM'
    out.writeUInt32LE(fileBytes, 2);   // bfSize
    out.writeUInt32LE(0, 6);           // bfReserved1 + bfReserved2
    out.writeUInt32LE(headerBytes, 10);// bfOffBits
    // 40-byte BITMAPINFOHEADER
    bmi.copy(out, 14);

    const pixelView = out.subarray(headerBytes);
    const lines = gdi.GetDIBits(memDc, bmp, 0, oh, pixelView, bmi, 0);
    if (lines !== oh) return null;

    return {
      contentType: 'image/bmp',
      body: out,
      width: ow,
      height: oh,
    };
  } finally {
    gdi.DeleteObject(bmp);
    gdi.DeleteDC(memDc);
    gdi.ReleaseDC(null, screenDc);
  }
}

export function createWin32ScreenSnapProvider(): ScreenSnapProvider {
  return {
    platform: 'win32',
    get supported() {
      return getWin32Gdi() !== null;
    },
    async capture(req: ScreenSnapRequest): Promise<ScreenSnapResult | null> {
      try {
        return captureWin32Bmp(req);
      } catch {
        return null;
      }
    },
  };
}

/** macOS 截屏槽位（预留：后续可按 CoreGraphics / ScreenCaptureKit 实现）。 */
export function createDarwinScreenSnapProvider(): ScreenSnapProvider {
  return {
    platform: 'darwin',
    supported: false,
    async capture(): Promise<ScreenSnapResult | null> {
      return null;
    },
  };
}

/** Linux 截屏槽位（预留：后续可按 X11 XGetImage 实现，Wayland 保持返回 null）。 */
export function createLinuxScreenSnapProvider(): ScreenSnapProvider {
  return {
    platform: 'linux',
    supported: false,
    async capture(): Promise<ScreenSnapResult | null> {
      return null;
    },
  };
}

export function createDefaultScreenSnapProvider(platform: NodeJS.Platform = process.platform): ScreenSnapProvider {
  if (platform === 'win32') return createWin32ScreenSnapProvider();
  if (platform === 'darwin') return createDarwinScreenSnapProvider();
  return createLinuxScreenSnapProvider();
}
