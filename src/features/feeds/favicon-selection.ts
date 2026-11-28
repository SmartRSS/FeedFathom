export const targetFaviconSize = 64;

export function imageDimensions(
  buffer: Buffer,
): { width: number; height: number } | undefined {
  if (
    buffer.length >= 24 &&
    buffer.subarray(1, 4).toString("latin1") === "PNG"
  ) {
    return { height: buffer.readUInt32BE(20), width: buffer.readUInt32BE(16) };
  }
  if (
    buffer.length >= 10 &&
    buffer.subarray(0, 3).toString("latin1") === "GIF"
  ) {
    return { height: buffer.readUInt16LE(8), width: buffer.readUInt16LE(6) };
  }
  if (isIco(buffer)) {
    return {
      height: buffer[7] === 0 ? 256 : buffer[7]!,
      width: buffer[6] === 0 ? 256 : buffer[6]!,
    };
  }
  if (
    buffer.length >= 26 &&
    buffer.subarray(0, 2).toString("latin1") === "BM"
  ) {
    return {
      height: Math.abs(buffer.readInt32LE(22)),
      width: buffer.readInt32LE(18),
    };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset < buffer.length - 8) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1]!;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + buffer.readUInt16BE(offset + 2);
    }
    return undefined;
  }
  if (/^\s*<svg[\s>]/i.test(buffer.toString("utf8", 0, 500))) {
    return { height: Infinity, width: Infinity };
  }
  return undefined;
}

function isIco(buffer: Buffer): boolean {
  return (
    buffer.length >= 22 &&
    buffer.readUInt16LE(0) === 0 &&
    buffer.readUInt16LE(2) === 1
  );
}

export function isBetterFavicon(
  candidateSize: number,
  bestSize: number,
  target: number,
): boolean {
  const candidateMeetsTarget = candidateSize >= target;
  const bestMeetsTarget = bestSize >= target;
  if (candidateMeetsTarget && bestMeetsTarget) return candidateSize < bestSize;
  if (candidateMeetsTarget) return true;
  if (bestMeetsTarget) return false;
  return candidateSize > bestSize;
}

type StoredFavicon = { buffer: Buffer; contentType: string };

const maxSourcePixels = 4096 * 4096;

export async function normalizeFavicon(
  buffer: Buffer,
  contentType: string,
): Promise<StoredFavicon> {
  const original = { buffer, contentType };
  const dimensions = imageDimensions(buffer);
  if (!dimensions || dimensions.width === Infinity) return original;

  try {
    const source = isIco(buffer) ? icoFrame(buffer) : original;
    const image = new Bun.Image(source.buffer, { maxPixels: maxSourcePixels });
    const { width, height } = await image.metadata();
    if (Math.max(width, height) > targetFaviconSize) {
      image.resize(targetFaviconSize, targetFaviconSize, { fit: "inside" });
    }
    const webp = await image.webp().buffer();
    return webp.length < source.buffer.length
      ? { buffer: webp, contentType: "image/webp" }
      : source;
  } catch {
    return original;
  }
}

function icoFrame(ico: Buffer): StoredFavicon {
  const count = ico.readUInt16LE(4);
  let best:
    | { size: number; bpp: number; offset: number; length: number }
    | undefined;
  for (let index = 0; index < count; index++) {
    const entry = 6 + index * 16;
    if (entry + 16 > ico.length) break;
    const size = Math.max(ico[entry]! || 256, ico[entry + 1]! || 256);
    const bpp = ico.readUInt16LE(entry + 6);
    const candidate = {
      bpp,
      length: ico.readUInt32LE(entry + 8),
      offset: ico.readUInt32LE(entry + 12),
      size,
    };
    if (
      !best ||
      (size === best.size
        ? bpp > best.bpp
        : isBetterFavicon(size, best.size, targetFaviconSize))
    ) {
      best = candidate;
    }
  }
  if (!best || best.offset + best.length > ico.length) {
    throw new Error("ICO frame out of range");
  }
  const frame = ico.subarray(best.offset, best.offset + best.length);
  if (frame.readUInt32BE(0) === 0x89_50_4e_47) {
    return { buffer: frame, contentType: "image/png" };
  }
  return { buffer: bmpFromIcoFrame(frame), contentType: "image/bmp" };
}

function bmpFromIcoFrame(frame: Buffer): Buffer {
  const headerSize = frame.readUInt32LE(0);
  const width = frame.readInt32LE(4);
  const height = Math.abs(frame.readInt32LE(8)) / 2;
  const bpp = frame.readUInt16LE(14);
  const compression = frame.readUInt32LE(16);
  if (compression !== 0 || ![1, 4, 8, 24, 32].includes(bpp)) {
    throw new Error(
      `Unsupported ICO frame: ${bpp} bpp, compression ${compression}`,
    );
  }
  if (width <= 0 || height <= 0 || !Number.isInteger(height)) {
    throw new Error("Invalid ICO frame dimensions");
  }

  const paletteOffset = headerSize;
  const paletteSize = bpp <= 8 ? frame.readUInt32LE(32) || 1 << bpp : 0;
  const xorOffset = paletteOffset + paletteSize * 4;
  const xorStride = Math.floor((bpp * width + 31) / 32) * 4;
  const andOffset = xorOffset + xorStride * height;
  const andStride = Math.floor((width + 31) / 32) * 4;
  if (andOffset > frame.length) throw new Error("ICO frame truncated");

  const pixels = Buffer.alloc(width * height * 4);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const row = xorOffset + y * xorStride;
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      if (bpp === 32 || bpp === 24) {
        const at = row + x * (bpp / 8);
        pixels[out] = frame[at]!;
        pixels[out + 1] = frame[at + 1]!;
        pixels[out + 2] = frame[at + 2]!;
        pixels[out + 3] = bpp === 32 ? frame[at + 3]! : 0;
      } else {
        const bit = x * bpp;
        const index =
          (frame[row + (bit >> 3)]! >> (8 - bpp - (bit & 7))) &
          ((1 << bpp) - 1);
        const color = paletteOffset + index * 4;
        pixels[out] = frame[color]!;
        pixels[out + 1] = frame[color + 1]!;
        pixels[out + 2] = frame[color + 2]!;
      }
      if (pixels[out + 3]) anyAlpha = true;
    }
  }

  if (!anyAlpha) {
    for (let y = 0; y < height; y++) {
      const row = andOffset + y * andStride;
      for (let x = 0; x < width; x++) {
        const masked =
          row + (x >> 3) < frame.length &&
          (frame[row + (x >> 3)]! >> (7 - (x & 7))) & 1;
        pixels[(y * width + x) * 4 + 3] = masked ? 0 : 255;
      }
    }
  }

  const header = Buffer.alloc(14 + 108);
  header.write("BM", 0, "latin1");
  header.writeUInt32LE(header.length + pixels.length, 2);
  header.writeUInt32LE(header.length, 10);
  header.writeUInt32LE(108, 14);
  header.writeInt32LE(width, 18);
  header.writeInt32LE(height, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(32, 28);
  header.writeUInt32LE(3, 30);
  header.writeUInt32LE(pixels.length, 34);
  header.writeUInt32LE(0x00_ff_00_00, 54);
  header.writeUInt32LE(0x00_00_ff_00, 58);
  header.writeUInt32LE(0x00_00_00_ff, 62);
  header.writeUInt32LE(0xff_00_00_00, 66);
  return Buffer.concat([header, pixels]);
}
