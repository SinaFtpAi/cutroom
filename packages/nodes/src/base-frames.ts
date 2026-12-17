/**
 * Keys cubic convolution weight for one tap distance (the OpenCV
 * INTER_CUBIC kernel, coefficient A = -0.75 the kit warp uses).
 * Weights reproduce constants and linear ramps exactly, which the
 * warp tests pin.
 *
 * @param distance - Absolute tap distance in source pixels.
 * @returns The interpolation weight.
 */
export function cubicWeight(distance: number): number {
  const a = -0.75;
  const d = Math.abs(distance);
  if (d < 1) {
    return (a + 2) * d * d * d - (a + 3) * d * d + 1;
  }
  if (d < 2) {
    return a * d * d * d - 5 * a * d * d + 8 * a * d - 4 * a;
  }
  return 0;
}

/**
 * Options for {@link warpRgbFrame}: one work-size rgb24 frame and
 * one camera row's geometry in source pixels.
 */
export interface WarpRgbFrameOptions {
  /** Work-share rgb24 source frame, row-major, 3 bytes per pixel. */
  source: Uint8Array;
  /** Work frame width in pixels. */
  sourceWidth: number;
  /** Work frame height in pixels. */
  sourceHeight: number;
  /** Output width in pixels (the base format width). */
  outputWidth: number;
  /** Output height in pixels (the base format height). */
  outputHeight: number;
  /** Camera row window left edge, in source pixels. */
  x0: number;
  /** Camera row window top edge, in source pixels (may be negative for S). */
  y0: number;
  /** Camera row scale (source to reference-output pixels). */
  scale: number;
  /** Work share the source frame was downscaled by. */
  work: number;
  /** Output width the camera rows were planned at. */
  referenceWidth: number;
  /** Outside-source rule: replicate the edge (`F`/`P`) or black (`S`). */
  border: 'replicate' | 'constant';
}

/**
 * Bicubic tap positions and weights for one axis mapping.
 *
 * @param outputSize - Output pixels along the axis.
 * @param origin - Window origin along the axis, in the sampled buffer's coordinates.
 * @param step - Source pixels per output pixel along the axis.
 * @param bufferSize - Buffer extent along the axis.
 * @param border - Outside rule for tap indices.
 * @returns Flat tap indices (4 per output pixel, -1 = outside under
 *   constant border) and weights, 4 per output pixel.
 */
export function axisTaps(
  outputSize: number,
  origin: number,
  step: number,
  bufferSize: number,
  border: 'replicate' | 'constant',
): { indices: Int32Array; weights: Float64Array } {
  const indices = new Int32Array(outputSize * 4);
  const weights = new Float64Array(outputSize * 4);
  for (let out = 0; out < outputSize; out += 1) {
    const src = origin + out * step;
    const base = Math.floor(src);
    for (let tap = 0; tap < 4; tap += 1) {
      const index = base - 1 + tap;
      const at = out * 4 + tap;
      weights[at] = cubicWeight(src - index);
      if (border === 'replicate') {
        indices[at] = Math.min(Math.max(index, 0), bufferSize - 1);
      } else {
        indices[at] = index >= 0 && index < bufferSize ? index : -1;
      }
    }
  }
  return { indices, weights };
}

/**
 * Warps one work-size rgb24 frame onto the output grid for one camera
 * row (the kit `warpAffine` with INTER_CUBIC and inverse map): an
 * output pixel samples the work frame at
 * `(x0 + ox / effScale) * work`, where `effScale` rescales the row
 * scale from the reference width the rows were planned at to this
 * output width. The warp is separable bicubic (horizontal pass to a
 * float intermediate, then vertical), matching the kit kernel and
 * its border rules; results round-to-nearest and clamp like OpenCV
 * saturation.
 *
 * @param options - Source frame, output size and row geometry.
 * @returns The warped output rgb24 frame.
 */
export function warpRgbFrame(options: WarpRgbFrameOptions): Uint8Array {
  const effScale = options.scale * (options.outputWidth / options.referenceWidth);
  const step = options.work / effScale;
  const xTaps = axisTaps(
    options.outputWidth,
    options.x0 * options.work,
    step,
    options.sourceWidth,
    options.border,
  );
  const yTaps = axisTaps(
    options.outputHeight,
    options.y0 * options.work,
    step,
    options.sourceHeight,
    options.border,
  );
  // Horizontal pass into a float intermediate at source height:
  // separable, so each pass needs only 4 taps per pixel.
  const intermediate = new Float32Array(options.outputWidth * options.sourceHeight * 3);
  for (let y = 0; y < options.sourceHeight; y += 1) {
    const srcRow = y * options.sourceWidth * 3;
    const dstRow = y * options.outputWidth * 3;
    for (let ox = 0; ox < options.outputWidth; ox += 1) {
      const at = ox * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let tap = 0; tap < 4; tap += 1) {
        const index = xTaps.indices[at + tap] ?? -1;
        if (index < 0) {
          continue;
        }
        const w = xTaps.weights[at + tap] ?? 0;
        const offset = srcRow + index * 3;
        r += w * (options.source[offset] ?? 0);
        g += w * (options.source[offset + 1] ?? 0);
        b += w * (options.source[offset + 2] ?? 0);
      }
      const outOffset = dstRow + ox * 3;
      intermediate[outOffset] = r;
      intermediate[outOffset + 1] = g;
      intermediate[outOffset + 2] = b;
    }
  }
  const out = new Uint8Array(options.outputWidth * options.outputHeight * 3);
  for (let oy = 0; oy < options.outputHeight; oy += 1) {
    const at = oy * 4;
    for (let ox = 0; ox < options.outputWidth; ox += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let tap = 0; tap < 4; tap += 1) {
        const index = yTaps.indices[at + tap] ?? -1;
        if (index < 0) {
          continue;
        }
        const w = yTaps.weights[at + tap] ?? 0;
        const offset = (index * options.outputWidth + ox) * 3;
        r += w * (intermediate[offset] ?? 0);
        g += w * (intermediate[offset + 1] ?? 0);
        b += w * (intermediate[offset + 2] ?? 0);
      }
      const outOffset = (oy * options.outputWidth + ox) * 3;
      out[outOffset] = Math.min(255, Math.max(0, Math.round(r)));
      out[outOffset + 1] = Math.min(255, Math.max(0, Math.round(g)));
      out[outOffset + 2] = Math.min(255, Math.max(0, Math.round(b)));
    }
  }
  return out;
}

/**
 * Options for {@link warpAlphaFrame}: one alpha-size gray frame and
 * one camera row's geometry.
 */
export interface WarpAlphaFrameOptions {
  /** Alpha-size gray source frame, row-major, 1 byte per pixel. */
  source: Uint8Array;
  /** Alpha frame width in pixels. */
  sourceWidth: number;
  /** Alpha frame height in pixels. */
  sourceHeight: number;
  /** Output width in pixels. */
  outputWidth: number;
  /** Output height in pixels. */
  outputHeight: number;
  /** Camera row window left edge, in source pixels. */
  x0: number;
  /** Camera row window top edge, in source pixels. */
  y0: number;
  /** Camera row scale (source to reference-output pixels). */
  scale: number;
  /** Alpha pixels per source pixel. */
  alphaScale: number;
  /** Output width the camera rows were planned at. */
  referenceWidth: number;
}

/**
 * Warps one alpha frame bilinearly onto the output grid with a black
 * border (the kit alpha warp: INTER_LINEAR, border constant 0).
 * Alpha coordinates are the row's source coordinates times
 * `alphaScale`, so a half-scale alpha samples at half the source
 * positions.
 *
 * @param options - Alpha frame, output size and row geometry.
 * @returns The warped alpha mask in 0..1 floats at output size.
 */
export function warpAlphaFrame(options: WarpAlphaFrameOptions): Float32Array {
  const effScale = options.scale * (options.outputWidth / options.referenceWidth);
  const step = options.alphaScale / effScale;
  const originX = options.x0 * options.alphaScale;
  const originY = options.y0 * options.alphaScale;
  const out = new Float32Array(options.outputWidth * options.outputHeight);
  for (let oy = 0; oy < options.outputHeight; oy += 1) {
    const srcY = originY + oy * step;
    const y0 = Math.floor(srcY);
    const fy = srcY - y0;
    for (let ox = 0; ox < options.outputWidth; ox += 1) {
      const srcX = originX + ox * step;
      const x0 = Math.floor(srcX);
      const fx = srcX - x0;
      let value = 0;
      for (const [yy, wy] of [
        [y0, 1 - fy],
        [y0 + 1, fy],
      ] as const) {
        if (yy < 0 || yy >= options.sourceHeight) {
          continue;
        }
        for (const [xx, wx] of [
          [x0, 1 - fx],
          [x0 + 1, fx],
        ] as const) {
          if (xx < 0 || xx >= options.sourceWidth) {
            continue;
          }
          value += wy * wx * (options.source[yy * options.sourceWidth + xx] ?? 0);
        }
      }
      out[oy * options.outputWidth + ox] = Math.min(1, Math.max(0, value / 255));
    }
  }
  return out;
}

/**
 * One separable Gaussian blur direction (edge-replicated), the
 * building block of {@link blurAlphaMask}. The kernel samples the
 * Gaussian density at the requested sigma, truncated at radius
 * ceil(3 * sigma) and normalized so a constant mask stays constant.
 *
 * @param source - Float mask.
 * @param width - Mask width in pixels.
 * @param height - Mask height in pixels.
 * @param sigma - Gaussian sigma in pixels, greater than 0.
 * @param horizontal - True to blur along rows, false along columns.
 * @returns The blurred mask at the same size.
 */
export function gaussianBlurDirection(
  source: Float32Array,
  width: number,
  height: number,
  sigma: number,
  horizontal: boolean,
): Float32Array {
  const radius = Math.ceil(3 * sigma);
  const weights = new Float64Array(2 * radius + 1);
  let weightSum = 0;
  for (let d = -radius; d <= radius; d += 1) {
    const weight = Math.exp(-(d * d) / (2 * sigma * sigma));
    weights[d + radius] = weight;
    weightSum += weight;
  }
  for (let i = 0; i < weights.length; i += 1) {
    weights[i] = (weights[i] ?? 0) / weightSum;
  }
  const out = new Float32Array(source.length);
  const clampX = (x: number): number => Math.min(Math.max(x, 0), width - 1);
  const clampY = (y: number): number => Math.min(Math.max(y, 0), height - 1);
  if (horizontal) {
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      for (let x = 0; x < width; x += 1) {
        let value = 0;
        for (let d = -radius; d <= radius; d += 1) {
          value += (weights[d + radius] ?? 0) * (source[row + clampX(x + d)] ?? 0);
        }
        out[row + x] = value;
      }
    }
  } else {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let value = 0;
        for (let d = -radius; d <= radius; d += 1) {
          value += (weights[d + radius] ?? 0) * (source[clampY(y + d) * width + x] ?? 0);
        }
        out[y * width + x] = value;
      }
    }
  }
  return out;
}

/**
 * Blurs a 0..1 alpha mask to the feather width (the kit
 * `GaussianBlur` at sigma = feather / 2). A true separable Gaussian
 * samples the Gaussian density at that sigma, truncated at radius
 * ceil(3 * sigma) and normalized, applied horizontally then
 * vertically with edge-replicated neighbours. The impulse spread
 * follows the documented sigma^2 variance up to the discrete-sampling
 * and truncation tails, instead of the much wider spread an integer
 * box radius produces. Sigma 0 (or negative) is the identity.
 * Constant masks stay constant and values stay inside 0..1 because
 * every pass is a normalized average of non-negative edge-replicated
 * neighbours.
 *
 * @param mask - Source mask in 0..1, row-major.
 * @param width - Mask width in pixels.
 * @param height - Mask height in pixels.
 * @param sigma - Gaussian sigma in pixels.
 * @returns The blurred mask at the same size.
 */
export function blurAlphaMask(
  mask: Float32Array,
  width: number,
  height: number,
  sigma: number,
): Float32Array {
  if (sigma <= 0) {
    return Float32Array.from(mask);
  }
  const horizontal = gaussianBlurDirection(mask, width, height, sigma, true);
  return gaussianBlurDirection(horizontal, width, height, sigma, false);
}

/**
 * Options for {@link applySplitGrade}.
 */
export interface ApplySplitGradeOptions {
  /** Warped rgb24 frame, row-major, 3 bytes per pixel. */
  frame: Uint8Array;
  /** Frame width in pixels. */
  width: number;
  /** Frame height in pixels. */
  height: number;
  /** Feathered person mask in 0..1 at frame size. */
  mask: Float32Array;
  /** Person S-curve gain (kit `person_contrast`); 1 is identity. */
  personContrast: number;
  /** Background saturation multiplier (kit `bg_saturation`); 1 keeps colour. */
  bgSaturation: number;
  /** Background exposure in stops (kit `bg_exposure_stops`), exponent / 2.2. */
  bgExposureStops: number;
}

/**
 * Applies the kit matte-split grade to one warped frame: the
 * person (mask 1) gets the S-curve contrast, the background
 * (mask 0) gets the saturation and exposure treatment, blended by
 * the feathered mask. The maths is the kit's term for term
 * (`s_curve`, luma-weighted desaturation, exposure `2^(stops/2.2)`),
 * including its rounding (`+0.5` then floor after scaling to
 * 0..255). Neutral values (contrast 1, saturation 1, exposure 0)
 * are the exact identity for any mask.
 *
 * @param options - Warped frame, mask and split-grade values.
 * @returns The graded rgb24 frame.
 */
export function applySplitGrade(options: ApplySplitGradeOptions): Uint8Array {
  const out = new Uint8Array(options.frame.length);
  const exposure = 2 ** (options.bgExposureStops / 2.2);
  const curveA = options.personContrast - 1;
  const pixelCount = options.width * options.height;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const offset = pixel * 3;
    const r = (options.frame[offset] ?? 0) / 255;
    const g = (options.frame[offset + 1] ?? 0) / 255;
    const b = (options.frame[offset + 2] ?? 0) / 255;
    // Person path: the kit S-curve, clipped to 0..1.
    const curve = (x: number): number => {
      const shaped = x + curveA * (x - 0.5) * (1 - (2 * x - 1) ** 2);
      return Math.min(1, Math.max(0, shaped));
    };
    // Background path: desaturate toward luma, then expose.
    const luma = r * 0.2126 + g * 0.7152 + b * 0.0722;
    const bgR = Math.min(1, Math.max(0, (luma + options.bgSaturation * (r - luma)) * exposure));
    const bgG = Math.min(1, Math.max(0, (luma + options.bgSaturation * (g - luma)) * exposure));
    const bgB = Math.min(1, Math.max(0, (luma + options.bgSaturation * (b - luma)) * exposure));
    const mask = Math.min(1, Math.max(0, options.mask[pixel] ?? 0));
    const blendedR = curve(r) * mask + bgR * (1 - mask);
    const blendedG = curve(g) * mask + bgG * (1 - mask);
    const blendedB = curve(b) * mask + bgB * (1 - mask);
    out[offset] = Math.min(255, Math.max(0, Math.floor(blendedR * 255 + 0.5)));
    out[offset + 1] = Math.min(255, Math.max(0, Math.floor(blendedG * 255 + 0.5)));
    out[offset + 2] = Math.min(255, Math.max(0, Math.floor(blendedB * 255 + 0.5)));
  }
  return out;
}
