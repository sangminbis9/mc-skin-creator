import { CLASSIC_LAYOUT as L, getBoxUvSeams, type BoxUV } from "../../shared/skinLayout";

export type HairRelief = "light" | "full" | "tidy";
const styles = ["light", "full", "tidy"] as const;
const box = L.head.overlay;
const faces = Object.keys(box) as Array<keyof BoxUV>;
type Site = { i: number; base: number; x: number; y: number; face: keyof BoxUV; edge: boolean };
const offset = (x: number, y: number) => (y * 64 + x) * 4;
const sites: Site[] = faces.flatMap(face => {
  const r = box[face], b = L.head.base[face];
  return Array.from({ length: 64 }, (_, index) => {
    const x = index % 8, y = index >> 3;
    return { i: offset(r.x + x, r.y + y), base: offset(b.x + x, b.y + y), x, y, face,
      edge: x === 0 || y === 0 || x === 7 || y === 7 };
  });
});
const seams = getBoxUvSeams(box);
const seamPairs = [...seams.vertical, ...seams.horizontal].flatMap(
  seam => seam.primary.map((p, i) => [offset(p.x, p.y), offset(seam.adjacent[i].x, seam.adjacent[i].y)] as const),
);
const sitesByOffset = new Map(sites.map(site => [site.i, site]));
const marked = (mask: Uint8Array, index: number) => (mask[index >> 5] & (1 << ((index >> 2) & 7))) !== 0;
const samePixel = (a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) =>
  a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3];

export function readFixedHairMask(encoded?: string): Uint8Array | null {
  if (!encoded || !/^[A-Za-z0-9+/]{683}=$/.test(encoded)) return null;
  try { return Uint8Array.from(atob(encoded), c => c.charCodeAt(0)); }
  catch { return null; }
}

/** Reapply the authoritative torso strand, and keep its relief transparent
 * where the garment replacement would otherwise hide an inner-layer lock. */
export function preserveFixedTorsoHair(target: Uint8ClampedArray, original: Uint8ClampedArray, mask: Uint8Array): void {
  for (const face of Object.keys(L.body.base) as Array<keyof BoxUV>) {
    const a = L.body.base[face], b = L.body.overlay[face];
    for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) {
      const base = offset(a.x + x, a.y + y), overlay = offset(b.x + x, b.y + y);
      if (marked(mask, base)) target.set(original.subarray(base, base + 4), base);
      if (marked(mask, base) || marked(mask, overlay)) target.set(original.subarray(overlay, overlay + 4), overlay);
    }
  }
}

/** Only head relief may change. Add raised pixels over verified base hair,
 * using the underlying pigment without tinting. Keep the forehead/part,
 * existing hair silhouette, ornaments, eye pixels and torso fully intact. */
export function createFixedHairReliefs(source: Uint8ClampedArray, current: Uint8ClampedArray, mask: Uint8Array, locked: boolean) {
  const safe = (p: Site) => !locked && p.face !== "bottom" && (p.face !== "front" || p.y >= 1 && p.y <= 3)
    && marked(mask, p.base) && source[p.base + 3] === 255
    && (source[p.i + 3] === 0 || marked(mask, p.i) && source[p.i + 3] === 255);
  const variants = styles.map(style => {
    const pixels = source.slice();
    const added = new Set<number>();
    const add = (p: Site) => {
      if (pixels[p.i + 3] !== 0) return;
      pixels.set(source.subarray(p.base, p.base + 4), p.i);
      added.add(p.i);
    };
    for (const p of sites) {
      if (!safe(p)) continue;
      const side = p.face === "left" || p.face === "right";
      if (style === "full") {
        if (side && p.y >= 1 && p.y <= 4 || p.face === "front" && p.y <= 2 && (p.x <= 1 || p.x >= 6)) add(p);
      } else if (!p.edge && (style === "light" && p.face === "front" && p.y >= 2
        || style === "tidy" && side && p.y >= 3)) {
        pixels.fill(0, p.i, p.i + 4);
      }
    }
    // A new raised seam needs support on both faces; existing seams stay
    // untouched. Never propagate onto the crown center or the eye/neck rows.
    if (style === "full") {
      for (const [a, b] of seamPairs) {
        const p = sitesByOffset.get(a)!, q = sitesByOffset.get(b)!;
        if (added.has(a) && !safe(q) || added.has(b) && !safe(p)) {
          if (added.delete(a)) pixels.fill(0, a, a + 4);
          if (added.delete(b)) pixels.fill(0, b, b + 4);
        } else if ((added.has(a) || added.has(b)) && safe(p) && safe(q)) { add(p); add(q); }
      }
    }
    return { style, pixels };
  });
  const seen = new Set<string>();
  return variants.map(({ style, pixels }) => {
    const next = current.slice();
    const shape = sites.map(p => pixels[p.i + 3]).join(",");
    const differs = sites.some(p => pixels[p.i + 3] !== source[p.i + 3]);
    for (const { i } of sites) {
      if (!safe(sitesByOffset.get(i)!)) continue;
      // If this texel differs from every authored option, treat it as a
      // manual edit. This also makes switching options non-accumulative.
      if (samePixel(current, source, i) || variants.some(v => samePixel(current, v.pixels, i)))
        next.set(pixels.subarray(i, i + 4), i);
    }
    const available = differs && !seen.has(shape) && sites.some(p => !samePixel(next, source, p.i)
      && next[p.i + 3] !== source[p.i + 3] && safe(p));
    if (available) seen.add(shape);
    return { style, pixels: next, available };
  });
}
