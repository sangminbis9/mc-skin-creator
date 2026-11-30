import { CLASSIC_LAYOUT as L, type BodyPart, type BoxUV, type Rect } from "./skinLayout";
import type { Motif, OutfitSet } from "./outfitSetCatalog";
import { fitOutfitRelief, keepExistingLegSkin, makeTailoring, optionalAcademySleeve } from "./outfitSetConstruction";

type RGB = readonly [number, number, number];
type Face = keyof BoxUV;
export const OUTFIT_PARTS = ["body", "rightArm", "leftArm", "rightLeg", "leftLeg"] as const;
const faces = ["front", "right", "back", "left", "top", "bottom"] as const;
const shades: Record<Face, number> = { front: 1, right: .84, left: .92, back: .87, top: 1.12, bottom: .67 };
const offset = (r: Rect, x: number, y: number) => ((r.y + y) * 64 + r.x + x) * 4;
const rgb = (s: string): RGB => [0, 2, 4].map(i => parseInt(s.slice(i, i + 2), 16)) as unknown as RGB;
const byte = (n: number) => Math.min(255, Math.max(0, Math.round(n)));
const blend = (a: RGB, b: RGB, p: number): RGB => a.map((v, i) => byte(v * (1 - p) + b[i] * p)) as unknown as RGB;
const tone = (a: RGB, p: number): RGB => a.map(v => byte(v * p)) as unknown as RGB;
const across = (x: number, width: number) => Math.min(x, width - 1 - x);
const stamp: Partial<Record<Motif, string[]>> = {
  crest: [".###.", ".#.#.", "..#.."], star: ["..#..", "#####", ".###.", ".#.#."],
  orbit: [".###.", "#...#", "#.#.#", ".###."], wave: ["...##", "#.#..", ".#..."],
  flame: ["...#.", ".#.#.", ".####", "..##."], crystal: ["..#..", ".###.", "#####", ".###.", "..#.."],
  leaf: ["...##", "..###", ".###.", ".#..."], bolt: ["..##.", ".##..", ".###.", "..#..", ".#..."],
  grid: ["#.#.#", "#####", "#.#.#"], lantern: ["..#..", ".###.", ".#.#.", ".###."],
  cross: ["..#..", "..#..", "#####", "..#.."], rivet: ["#...#", ".....", "#...#"],
};
function pattern(d: OutfitSet, face: Face, x: number, y: number, w: number, signal: RGB, cloth: RGB): RGB {
  if (face === "top" || face === "bottom") return cloth;
  const u = face === "back" ? w - 1 - x : x;
  if (d.motif === "tweed") return (u + y * 2) % 5 <= 1 ? blend(cloth, signal, .19) : tone(cloth, (u + y) % 2 ? .94 : 1.02);
  if (d.motif === "plaid") return blend(cloth, signal, u % 3 === 1 && y % 4 === 1 ? .52 : y % 4 === 1 ? .29 : u % 3 === 1 ? .22 : 0);
  if (d.motif === "rib") return tone(cloth, u % 2 === 0 ? 1.07 : .94);
  if (d.motif === "stripe") return y % 4 === 2 ? blend(cloth, signal, .34) : cloth;
  if (d.motif === "dot") return y % 3 === 1 && (u + (y >> 1)) % 4 === 1 ? blend(cloth, signal, .45) : cloth;
  if (d.motif === "quilt") return tone(cloth, (y + 2) % 3 === 0 ? .83 : y % 3 === 0 ? 1.09 : 1);
  return cloth;
}
const dress = (t: OutfitSet["trousers"]) => t === "pleat" || t === "skirt" || t === "gown";
function shoeRows(d: OutfitSet): number {
  return d.shoes === "boot" || d.shoes === "snow" ? 4 : d.shoes === "aqua" ? 2 : 2;
}
function pureShoe(d: OutfitSet, x: number, y: number, face: Face, w: number, accent: RGB, lining: RGB, bottom: RGB): RGB {
  const boot = d.shoes === "boot" || d.shoes === "snow";
  const sole = blend(bottom, [25, 24, 27], .68);
  const light = d.shoes === "canvas" || d.shoes === "runner" || d.shoes === "aqua" || d.shoes === "snow";
  const leather = light ? blend(lining, bottom, .22) : blend(bottom, [33, 31, 38], .53);
  if (y === 11 || face === "bottom") return light ? blend(sole, lining, .30) : sole;
  if (y === 12 - shoeRows(d) && boot) return blend(leather, accent, .46);
  if (face === "front" && (x === 1 || x === w - 2)) {
    if (d.shoes === "strap" || d.shoes === "sandal" || d.shoes === "loafer") return blend(leather, accent, .63);
    if (d.shoes === "runner" || d.shoes === "derby") return blend(leather, lining, .57);
    if (boot) return blend(leather, accent, .32);
  }
  return leather;
}
function open(d: OutfitSet, part: BodyPart, face: Face, x: number, y: number): boolean {
  const arm = part === "leftArm" || part === "rightArm", leg = part === "leftLeg" || part === "rightLeg";
  if (face === "top") return false;
  if (face === "bottom") return arm && typeof d.exposure === "string";
  if (d.exposure === "pool-w" || d.exposure === "pool-m") return arm && y >= 1
    || leg && y >= (d.exposure === "pool-w" ? 3 : 6) && y < 10
    || part === "body" && face === "front" && y === 0 && (x === 3 || x === 4);
  if (d.exposure === "shorts") return arm && y >= 5 || leg && y >= 6 && y <= 8;
  if (d.exposure === "beach") return arm && y >= 7 || leg && d.trousers === "short" && y >= 6 && y <= 9;
  return d.exposure === "sleeves" && arm && y >= 6;
}
/** Standalone clothing UV layer. Openings are a separate mask, never a
 * painted skin swatch. Coordinates are canonical Classic before export. */
/** The previous relief profile is kept for offline A/B checks. */
export function renderOutfitSet(d: OutfitSet, reliefProfile: "fitted" | "previous" = "fitted") {
  const texels = new Uint8ClampedArray(64 * 64 * 4), openings = new Uint8Array(512), optionalSkin = new Uint8Array(512);
  const [top, pants, accent, lining] = [d.top, d.bottom, d.trim, d.lining].map(rgb);
  const tailoring = makeTailoring(d);
  const paint = (r: Rect, x: number, y: number, value: RGB, shade: number) => texels.set([...tone(value, shade), 255], offset(r, x, y));
  for (const part of OUTFIT_PARTS) {
    const arm = part.endsWith("Arm"), leg = part.endsWith("Leg"), left = part.startsWith("left");
    const body = part === "body";
    for (const face of faces) {
      const r = L[part].base[face], outer = L[part].overlay[face], w = r.w;
      const vertical = face !== "top" && face !== "bottom";
      for (let y = 0; y < r.h; y++) for (let x = 0; x < w; x++) {
        const row = face === "top" ? 0 : face === "bottom" ? 11 : y;
        const i = offset(r, x, y);
        if (open(d, part, face, x, row)) mark(openings, i);
        const metal = d.shirt === "armor", outerwear = ["robe","coat","armor","duffle","pilot","apron","parka","festival"].includes(d.shirt);
        if (arm && row >= 10 && !metal && d.shirt !== "pilot" && d.shirt !== "apron"
          || keepExistingLegSkin(d,part,face,row) || optionalAcademySleeve(d,part,face,row)) mark(optionalSkin, i);
        const seam = across(x, w) === 0;
        let color = pattern(d, face, x, row, w, accent, leg ? pants : top), relief: RGB | undefined;
        if (vertical && !seam) color = tone(color, row <= 2 ? 1.047 : row > 8 ? .96 : 1);
        if (body && vertical) {
          if (face === "front") {
            const mid = x === 3 || x === 4;
            const lapel = ["blazer","suit","tux","double","coat"].includes(d.shirt);
            if (lapel) {
              const reach = d.shirt === "tux" ? 5 : 6;
              if (row < reach && mid) color = lining;
              if (row >= 1 && row < reach && x === 3) color = d.shirt === "tux" ? row === 2 ? accent : lining : accent;
              if ((x === 2 || x === 5) && row > 0 && row < reach - 1) { color = tone(top, 1.25); if (row <= 2) relief = tone(top, 1.37); }
              if ((x === 3 || d.shirt === "double" && x === 5) && [6,8].includes(row)) relief = accent;
              if ((x === 1 || x === 6) && row === 8) color = tone(top, .65);
              if (d.shirt === "tux" && row === 2 && (mid || x === 2 || x === 5)) relief = tone(top, .55);
            } else if (["cardigan","oxford","linen","polo","henley","collarless","vest","tweed"].includes(d.shirt)) {
              if (row <= 2 && (mid || row === 0 && x >= 2 && x <= 5)) color = d.shirt === "henley" ? tone(top, .76) : lining;
              if (mid && row > 2 && (d.shirt !== "polo" && d.shirt !== "henley" || row <= 4)) color = tone(top, x === 3 ? .83 : 1.14);
              if (x === 4 && row % 2 === 0 && row >= 4 && row <= (d.shirt === "polo" || d.shirt === "henley" ? 4 : 9)) relief = accent;
              if ((d.shirt === "vest" || d.shirt === "cardigan") && (x === 1 || x === 6) && row === 8) relief = tone(top, .83);
              if (d.shirt === "vest" && row <= 3 && (x === 0 || x === 7)) color = lining;
              if ((d.shirt === "tweed" || d.shirt === "collarless") && (x === 1 || x === 6) && [5,8].includes(row)) relief = blend(top, accent, .64);
            } else if (["hoodie","zip","track","pilot","work","parka","duffle","court","jersey"].includes(d.shirt)) {
              if (["zip","hoodie","track","pilot","work","parka"].includes(d.shirt) && x === 4 && row < 10) color = tone(top, .60);
              if (x === 4 && row === 2 && d.shirt !== "jersey") relief = accent;
              if (row === 0 && x >= 2 && x <= 5 || d.shirt === "court" && row === 1 && mid) color = lining;
              if (d.shirt === "duffle" && x >= 3 && x <= 5 && [3,5,7].includes(row)) relief = x === 4 ? accent : tone(top,.63);
              if (["work","pilot","hoodie","parka"].includes(d.shirt) && row === (d.shirt === "hoodie" ? 7 : 4) && [1,2,5,6].includes(x)) relief = blend(top, accent, .41);
              if (["track","jersey","court"].includes(d.shirt) && (x === 1 || x === 6) && row >= 3) color = blend(top, accent, .65);
              if (d.shirt === "pilot" && row >= 5 && x === Math.min(6, row - 3)) color = accent;
            } else if (["wrap","robe","festival","stage","armor","bib","apron","sailor","swim","skate"].includes(d.shirt)) {
              if (["wrap","robe","festival","stage"].includes(d.shirt) && x === Math.min(6, 2 + (row >> 1)) && row < 8) color = accent;
              if (["bib","apron"].includes(d.shirt) && (x === 2 || x === 5) && row <= 4) color = accent;
              if (["bib","apron"].includes(d.shirt) && x >= 2 && x <= 5 && row >= 4 && row <= 9) color = tone(pants, row === 4 ? 1.26 : 1);
              if (d.shirt === "armor" && row >= 1 && row <= 6 && (across(x,8) >= 1)) { color = blend(top, lining, row % 3 === 0 ? .14 : .38); if (row === 2 || row === 5) relief = color; }
              if (d.shirt === "sailor" && row <= 3 && (x === row + 1 || x === 6 - row)) relief = accent;
              if (d.shirt === "sailor" && row === 4 && mid) relief = tone(accent, .798);
              if (d.shirt === "swim" && (x <= 1 || x >= 6) && row > 1) color = blend(top, accent, .63);
              if (d.shirt === "skate" && row >= 4 && row <= 5 && x >= 1 && x <= 6) color = accent;
            }
          }
          if (face === "back") {
            if (d.shirt === "sailor" && row <= 2 && x >= 1 && x <= 6) relief = row === 2 ? accent : tone(top,.8);
            if (d.shirt === "hoodie" && row <= 2 && x >= 2 && x <= 5) relief = tone(top, .80);
            if (d.shirt === "bib" || d.shirt === "apron") if (row <= 7 && (x === 1 + (row >> 1) || x === 6 - (row >> 1))) relief = accent;
            const icon = stamp[d.motif];
            if (icon?.[row - 2]?.[x - 1] === "#" && (d.group === "theme" || ["pilot","jersey","track"].includes(d.shirt))) relief = blend(top, accent, .83);
            if (outerwear && row >= 8 && (x === 1 || x === 6 || row === 11 && x >= 1 && x <= 6)) relief = blend(color, accent, .36);
            if (d.shirt === "swim" && row <= 4 && (x === 2 || x === 5)) color = accent;
          }
          const waist = dress(d.trousers) || ["pilot","apron","armor","swim"].includes(d.shirt) || d.group === "theme";
          if (row >= 9 && dress(d.trousers)) color = tone(pants, row === 9 ? 1.08 : seam ? .92 : 1);
          if (row === 8 && waist) { color = tone(accent, .78); if (face === "front" && x === 4) relief = lining; }
          if ((face === "left" || face === "right") && outerwear && row === 4 && !seam) relief = blend(top, accent, .45);
        }
        if (arm && vertical) {
          const cuff = metal || d.shirt === "pilot" ? 10 : 8;
          if (row === cuff || row === cuff - 1 && d.shirt === "coat") relief = blend(top, accent, .57);
          if (row <= (metal ? 3 : 2) && (outerwear || d.shirt === "track" || d.shirt === "jersey")) {
            color = blend(top, accent, metal ? .5 : .39);
            if (row && !seam) relief = tone(color,1.08);
          }
          if (d.shirt === "skate" && row >= 4) color = lining;
          if (d.shirt === "pilot" && d.motif === "bolt" && left && (face === "front" || face === "left") && row >= 6 && row <= 8 && !seam)
            relief = row === 7 ? accent : blend(top, lining, .58);
          if (d.motif === "pipe" && row >= 2 && row < cuff && (face === "right" && !left || face === "left" && left) && x === 1) color = accent;
          if (d.group === "theme" && row >= 3 && row <= 5 && (left ? face === "left" : face === "right") && x === (left ? 1 : 2))
            relief = blend(top, accent, row === 4 ? .83 : .47);
        }
        if (leg) {
          const shoe = row >= 12 - shoeRows(d);
          if (shoe) { color = pureShoe(d, x, row, face, w, accent, lining, pants); if (vertical && !seam && row === 12 - shoeRows(d) && d.shoes !== "bare") relief = blend(color, accent, .21); }
          else if (vertical) {
            const side = face === "left" || face === "right";
            if (dress(d.trousers)) {
              const hem = d.trousers === "gown" ? (left ? 8 : 7) : d.trousers === "pleat" ? 4 : 5;
              if (row <= hem && !seam) { color = tone(pants, x === 1 ? 1.15 : .88); if (row === hem || row === hem - 1 && d.trousers === "gown") relief = blend(color, accent, .35); }
              if (row > hem) color = blend(pants, top, .42); // garment lining / tights, not invented skin
            } else if (d.trousers === "cargo" && side && row >= 3 && row <= 6 && !seam) relief = tone(pants, row <= 4 ? 1.27 : .89);
            else if (d.trousers === "plate" && face === "front" && row >= 2 && row <= 6 && (!left || d.shirt !== "armor") && !seam)
              relief = blend(pants, accent, row === 5 ? .56 : .22);
            else if ((d.trousers === "denim" || d.trousers === "board") && side && x === 1)
              color = blend(pants, accent, d.trousers === "denim" ? .27 : .46);
            else if (d.trousers === "wide" && x === (left ? 2 : 1) && face === "front") color = tone(pants, .79);
            else if (d.trousers === "slim" && !seam && row === 6) color = tone(pants, .88);
            else if (["jogger","cuff","short"].includes(d.trousers) && row === (d.trousers === "short" ? 6 : 9)) relief = tone(pants, .72);
            else if (d.trousers === "leggings" && side && x === 1 && row >= 5) color = blend(pants, accent, .61);
            if (d.group === "theme" && left && face === "front" && row >= 1 && row <= 4 && x === 1 + (row >> 1)) relief = blend(pants, accent, .64);
          }
        }
        if (!has(openings, i)) {
          ({ color, relief } = tailoring.decorate(part,face,x,row,w,{color,relief}));
          if (reliefProfile === "fitted") ({ color, relief } = fitOutfitRelief(d,part,face,x,row,w,{color,relief}));
          paint(r, x, y, color, shades[face]);
          if (vertical && relief) paint(outer, x, y, relief, shades[face]);
        }
      }
    }
  }
  return { texels, openings, optionalSkin };
}
function mark(mask: Uint8Array, i: number) { mask[i >> 5] |= 1 << ((i >> 2) & 7); }
export const has = (mask: Uint8Array, i: number) => Boolean(mask[i >> 5] & (1 << ((i >> 2) & 7)));
export function readOutfitMask(encoded?: string): Uint8Array | null {
  if (!encoded || !/^[A-Za-z0-9+/]{683}=$/.test(encoded)) return null;
  try { return Uint8Array.from(atob(encoded), c => c.charCodeAt(0)); } catch { return null; }
}
export type OutfitIssue = "needs_source" | "needs_skin";

/** Refresh protected bytes when switching away from a set or applying an
 * independent wardrobe choice. Original and manual skin/hair bytes survive
 * even when that choice drew fabric over the same projected surface. */
export function retainOutfitIdentity(target: Uint8ClampedArray, live: Uint8ClampedArray, skin: Uint8Array | null,
  hair: Uint8Array | null, coverChangedSkin = false): Uint8ClampedArray {
  if (!skin || !hair) return target;
  const out = target.slice();
  for (const part of OUTFIT_PARTS) for (const face of faces) {
    const a = L[part].base[face], b = L[part].overlay[face];
    for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) {
      const i = offset(a,x,y), j = offset(b,x,y);
      const baseHair = has(hair,i), topHair = has(hair,j);
      if (has(skin,i) || baseHair) {
        if (coverChangedSkin && !baseHair && !topHair && out[j+3] === 0 && out[i+3] === 255
          && [0,1,2].some(c => out[i+c] !== live[i+c])) out.set(out.subarray(i,i+4),j);
        out.set(live.subarray(i,i+4),i);
      }
      if (topHair) out.set(live.subarray(j,j+4),j);
      else if (baseHair && coverChangedSkin && [0,1,2,3].some(c => target[j+c] !== live[j+c]))
        out.set(live.subarray(j,j+4),j);
    }
  }
  return out;
}
export function composeOutfit(pixels: Uint8ClampedArray, art: ReturnType<typeof renderOutfitSet>,
  skin: Uint8Array | null, hair: Uint8Array | null): { pixels: Uint8ClampedArray; issue?: OutfitIssue } {
  if (!skin || !hair || pixels.length !== 16384) return { pixels, issue: "needs_source" };
  for (let i = 0; i < pixels.length; i += 4)
    if (has(art.openings, i) && !(has(skin,i) && pixels[i + 3] === 255) && !has(hair,i)) return { pixels, issue: "needs_skin" };
  const next = pixels.slice();
  for (const part of OUTFIT_PARTS) for (const face of faces) {
    const b = L[part].base[face], o = L[part].overlay[face];
    for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
      const i = offset(b,x,y), j = offset(o,x,y);
      const hairBase = has(hair,i), hairTop = has(hair,j), skinBase = has(skin,i) && pixels[i + 3] === 255;
      const opening = has(art.openings,i) || has(art.optionalSkin,i) && skinBase;
      if (!skinBase && !hairBase && !opening) next.set(art.texels.subarray(i,i+4),i);
      if (hairTop) continue;
      if (hairBase || opening) next.fill(0,j,j+4);
      else if (art.texels[j+3]) next.set(art.texels.subarray(j,j+4),j);
      else if (skinBase) next.set(art.texels.subarray(i,i+4),j); // fabric covers live skin without changing it
      else next.fill(0,j,j+4);
    }
  }
  return { pixels: next };
}
