/**
 * Minimal .ico writer.
 *
 * Windows .lnk files want an .ico, and an SVG will not do. Rather than commit a
 * binary blob, the 32x32 icon is drawn here in a few lines of arithmetic, which
 * keeps the repository text-only and the icon in version control as code.
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const SIZE = 32;

const BG: Rgba = { r: 0x10, g: 0x13, b: 0x1a, a: 255 };
const BLUE: Rgba = { r: 0x4f, g: 0x8c, b: 0xff, a: 255 };
const GREEN: Rgba = { r: 0x22, g: 0xc5, b: 0x8b, a: 255 };
const GREY: Rgba = { r: 0x5a, g: 0x64, b: 0x72, a: 255 };
const CLEAR: Rgba = { r: 0, g: 0, b: 0, a: 0 };

/** The brand mark: two book spines over a shelf, on a rounded dark square. */
export function pixelAt(x: number, y: number): Rgba {
  // Rounded corners: clear the four 3px corner nubs.
  const corner = 3;
  const nearLeft = x < corner;
  const nearRight = x >= SIZE - corner;
  const nearTop = y < corner;
  const nearBottom = y >= SIZE - corner;
  if ((nearLeft || nearRight) && (nearTop || nearBottom)) {
    // Circle centre sits `corner` pixels in from each edge, so the outermost
    // diagonal pixels fall outside the radius and the corner reads as rounded.
    const cx = nearLeft ? corner : SIZE - 1 - corner;
    const cy = nearTop ? corner : SIZE - 1 - corner;
    if ((x - cx) ** 2 + (y - cy) ** 2 > corner * corner) return CLEAR;
  }

  // Shelf.
  if (y >= 25 && y <= 27 && x >= 6 && x <= 25) return GREY;
  // Left spine.
  if (y >= 8 && y <= 23 && x >= 7 && x <= 15) return BLUE;
  // Right spine.
  if (y >= 8 && y <= 23 && x >= 17 && x <= 25) return GREEN;

  return BG;
}

export function buildIco(): Buffer {
  const pixelBytes = SIZE * SIZE * 4;
  const maskRowBytes = 4; // 32 bits per row, already 4-byte aligned
  const maskBytes = maskRowBytes * SIZE;
  const dibBytes = 40 + pixelBytes + maskBytes;

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // one image

  const entry = Buffer.alloc(16);
  entry.writeUInt8(SIZE, 0);
  entry.writeUInt8(SIZE, 1);
  entry.writeUInt8(0, 2); // palette size (0 = no palette)
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // colour planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(dibBytes, 8);
  entry.writeUInt32LE(6 + 16, 12); // offset of the image data

  const dib = Buffer.alloc(dibBytes);
  dib.writeUInt32LE(40, 0); // header size
  dib.writeInt32LE(SIZE, 4);
  dib.writeInt32LE(SIZE * 2, 8); // height is doubled: colour rows + mask rows
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  dib.writeUInt32LE(0, 16); // BI_RGB
  dib.writeUInt32LE(pixelBytes + maskBytes, 20);

  // Pixel rows are stored bottom-up, in BGRA order.
  let offset = 40;
  for (let row = SIZE - 1; row >= 0; row -= 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const px = pixelAt(x, row);
      dib.writeUInt8(px.b, offset);
      dib.writeUInt8(px.g, offset + 1);
      dib.writeUInt8(px.r, offset + 2);
      dib.writeUInt8(px.a, offset + 3);
      offset += 4;
    }
  }
  // The AND mask is unused for 32bpp icons, so it stays all zeros.

  return Buffer.concat([header, entry, dib]);
}
