import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { OUTFIT_SETS } from "../../shared/outfitSetCatalog";
import { composeOutfit, has, renderOutfitSet, retainOutfitIdentity } from "../../shared/outfitSetTexture";
import { OUTFIT_SETS as WEB } from "../../web/shared/outfitSetCatalog";
import { OUTFIT_SETS as IOS } from "../../app-store/shared/outfitSetCatalog";
import { renderOutfitSet as webTexture } from "../../web/shared/outfitSetTexture";
import { renderOutfitSet as iosTexture } from "../../app-store/shared/outfitSetTexture";
import { convertClassicRgbaToSlim } from "../../web/src/lib/slimSkin";
import { buildSkinPlan } from "../src/skinPlan";
import { outfitSkinMask } from "../src/outfitSetOwnership";
import { renderOutfitFabricFoundation } from "../src/outfitRenderer";
import { encodePng, type RawImage } from "../src/png";
import { renderSkinInspectionView } from "../src/skinRender";
import { applyUvMask, validateFinalAtlas } from "../src/skinPost";
import { CLASSIC_LAYOUT as L, type Rect } from "../src/uvLayout";
import { makeAnalysis, makeSyntheticAtlas } from "./helpers";

const at = (r: Rect, x: number, y: number) => ((r.y + y) * 64 + r.x + x) * 4;
const color = (p: Uint8Array | Uint8ClampedArray, i: number) => [...p.subarray(i, i + 4)];
const mark = (mask: Uint8Array, i: number) => { mask[i >> 5] |= 1 << ((i >> 2) & 7); };
const bodyParts = ["body", "rightArm", "leftArm", "rightLeg", "leftLeg"] as const;
const px = (mask: Uint8Array) => Array.from({length:4096}, (_,i) => i*4).filter(i=>has(mask,i));
const signature = (rgba: Uint8ClampedArray) => createHash("sha256").update(rgba).digest("hex");
const asAtlas = (pixels: Uint8ClampedArray): RawImage => ({ width:64, height:64, rgba: Uint8Array.from(pixels) });

function mannequin(index: number, allSkin = false) {
  const pixels = new Uint8ClampedArray(applyUvMask(makeSyntheticAtlas(index + 1)).rgba);
  const skin = new Uint8Array(512), hair = new Uint8Array(512);
  const tones = [[226,189,163],[151,100,73],[93,65,53],[245,215,183]];
  const base = tones[index % tones.length];
  for (const part of bodyParts) {
    for (const r of Object.values(L[part].base)) for (let y=0;y<r.h;y++) for (let x=0;x<r.w;x++) {
      const i = at(r,x,y), hand = part.endsWith("Arm") && y >= 7;
      if (allSkin || hand && index !== 2 && index !== 5) {
        mark(skin, i);
        pixels.set([...base.map(c=>c - (x+y)%5),255],i);
      }
    }
    for (const r of Object.values(L[part].overlay)) for (let y=0;y<r.h;y++) for (let x=0;x<r.w;x++)
      pixels.fill(0,at(r,x,y),at(r,x,y)+4);
  }
  if (index >= 3) for (const face of ["front","back"] as const) for (let y=0;y<7;y++) {
    const x = face === "front" ? y < 4 ? 0 : 1 : 6;
    for (const layer of ["base","overlay"] as const) {
      if (layer === "overlay" && y%2===1) continue;
      const i = at(L.body[layer][face],x,y);
      mark(hair,i); pixels.set(index === 6 ? [144,108,95,255] : [84,53,52,255],i);
    }
  }
  return {pixels,skin,hair};
}

it("proves skin roles from authored writes, not simply RGB, and excludes cloth-covered legs", () => {
  const observation = makeAnalysis();
  const plan = buildSkinPlan(observation);
  const paint = renderOutfitFabricFoundation(plan.outfitPlan, "#d5a590");
  const trusted = at(L.rightArm.base.front,1,11);
  const fabric = at(L.rightArm.base.front,1,1);
  paint.atlas.rgba.set(paint.atlas.rgba.subarray(trusted,trusted+4),fabric);
  const mask = Buffer.from(outfitSkinMask(paint.atlas,plan,"#d5a590"),"base64");
  expect(has(mask,trusted)).toBe(true);
  expect(has(mask,fabric)).toBe(false);
  expect(Object.values(L.rightLeg.base).every(r=>!has(mask,at(r,0,0)))).toBe(true);
  paint.atlas.rgba[trusted] ^= 1;
  expect(has(Buffer.from(outfitSkinMask(paint.atlas,plan,"#d5a590"),"base64"),trusted)).toBe(false);
});

it("produces sixty distinct 64×64 textures and tests 960 Classic/Slim combinations", () => {
  expect(WEB).toEqual(OUTFIT_SETS);
  expect(IOS).toEqual(OUTFIT_SETS);
  expect(OUTFIT_SETS.filter(x=>x.collection==="women")).toHaveLength(30);
  expect(OUTFIT_SETS.filter(x=>x.collection==="men")).toHaveLength(30);
  expect(new Set(OUTFIT_SETS.map(x=>[x.shirt,x.trousers,x.shoes,x.motif,x.exposure].join(":"))).size).toBe(60);
  const head = Object.values(L.head).flatMap(box=>Object.values(box)).flatMap(r=>Array.from({length:r.w*r.h},(_,j)=>at(r,j%r.w,Math.floor(j/r.w))));
  const hashes = new Set<string>();
  let applied = 0, blocked = 0;
  for(const d of OUTFIT_SETS) {
    const art = renderOutfitSet(d);
    expect(webTexture(d)).toEqual(art);
    expect(iosTexture(d)).toEqual(art);
    hashes.add(signature(art.texels));
    for(let n=0;n<8;n++){
      const {pixels,skin,hair}=mannequin(n,n===0||n===7);
      const result=composeOutfit(pixels,art,skin,hair);
      if(result.issue) {
        expect(result.issue).toBe("needs_skin"); expect(result.pixels).toBe(pixels); blocked+=2; continue;
      }
      applied+=2;
      expect(validateFinalAtlas(asAtlas(result.pixels)).ok,d.id).toBe(true);
      const slim=convertClassicRgbaToSlim(result.pixels), matching=convertClassicRgbaToSlim(pixels);
      const protectedPixels = [...head,...px(skin),...px(hair)];
      expect(protectedPixels.every(i=>color(result.pixels,i).every((x,j)=>x===pixels[i+j])),d.id).toBe(true);
      const lockClassic = new Uint8ClampedArray(16384);
      for (const i of protectedPixels) lockClassic[i+3]=255;
      const lockSlim = convertClassicRgbaToSlim(lockClassic);
      expect(slim.every((v,i)=>lockSlim[(i & ~3)+3]===0 || v===matching[i]),d.id).toBe(true);
    }
  }
  expect(hashes.size).toBe(60);
  expect(applied+blocked).toBe(960);
  expect(blocked).toBeGreaterThan(0);
  expect(composeOutfit(mannequin(0).pixels,renderOutfitSet(OUTFIT_SETS[0]),null,new Uint8Array(512)).issue).toBe("needs_source");
},60_000);

it("removes previous costume relief, restores the prior outfit, and preserves hair on both layers", () => {
  const {pixels, skin, hair}=mannequin(6);
  const dark=renderOutfitSet(OUTFIT_SETS.find(x=>x.id==="m23")!), light=renderOutfitSet(OUTFIT_SETS.find(x=>x.id==="w01")!);
  const first=composeOutfit(pixels,dark,skin,hair).pixels, next=composeOutfit(first,light,skin,hair).pixels;
  expect(next).toEqual(composeOutfit(pixels,light,skin,hair).pixels);
  expect(retainOutfitIdentity(pixels,next,skin,hair)).toEqual(pixels);
  const i=at(L.body.base.front,0,1), outside=at(L.body.overlay.front,0,1);
  expect(color(next,i)).toEqual(color(pixels,i));
  expect(color(next,outside)).toEqual([0,0,0,0]);
});

it("raises selected skirt pleats but fits socks to the base, unless preserving exact existing skin", () => {
  const art=renderOutfitSet(OUTFIT_SETS.find(x=>x.id==="w06")!);
  const cold=renderOutfitSet(OUTFIT_SETS.find(x=>x.id==="w08")!);
  const raised=L.leftLeg.overlay.front, base=L.leftLeg.base.front;
  const above=at(base,1,5), aboveOverlay=at(raised,1,5), sock=at(base,1,7);
  expect(art.texels[at(raised,1,3)+3]).toBe(255);
  expect(art.texels[at(raised,0,3)+3]).toBe(0);
  expect(art.texels[at(raised,1,4)+3]).toBe(0);
  expect(art.texels[at(raised,1,7)+3]).toBe(0);
  expect(has(art.optionalSkin,above)).toBe(true);
  expect(has(art.optionalSkin,sock)).toBe(false);
  expect(has(cold.optionalSkin,above)).toBe(false);
  expect(color(art.texels,above)).not.toEqual(color(art.texels,sock));
  const covered=mannequin(0), revealed=mannequin(0,true);
  const fallback=composeOutfit(covered.pixels,art,covered.skin,covered.hair);
  expect(fallback.issue).toBeUndefined();
  expect(color(fallback.pixels,above)).toEqual(color(art.texels,above));
  expect(color(fallback.pixels,sock)).toEqual(color(art.texels,sock));
  expect(color(fallback.pixels,at(raised,1,7))).toEqual([0,0,0,0]);
  const exact=composeOutfit(revealed.pixels,art,revealed.skin,revealed.hair);
  expect(exact.issue).toBeUndefined();
  expect(color(exact.pixels,above)).toEqual(color(revealed.pixels,above));
  expect(color(exact.pixels,aboveOverlay)).toEqual([0,0,0,0]);
  expect(color(exact.pixels,sock)).toEqual(color(revealed.pixels,sock));
  expect(color(exact.pixels,at(raised,1,7))).toEqual(color(art.texels,sock));
});

it("gives the men's jacket, winter toggles and summer shirt different closures", () => {
  const [jacket,summer,winter]=["m06","m07","m08"].map(id=>renderOutfitSet(OUTFIT_SETS.find(x=>x.id===id)!));
  const r=L.body.overlay.front;
  expect(jacket.texels[at(r,3,2)+3]).toBe(255);
  expect(jacket.texels[at(r,3,6)+3]).toBe(0);
  expect(color(jacket.texels,at(L.body.base.front,3,6))).not.toEqual(color(summer.texels,at(L.body.base.front,3,6)));
  expect(summer.texels[at(r,3,6)+3]).toBe(0);
  expect(winter.texels[at(r,4,5)+3]).toBe(255);
  expect(summer.openings.every(byte=>byte===0)).toBe(true);
  expect(has(summer.optionalSkin,at(L.leftArm.base.front,1,6))).toBe(true);
});

it("never adds decorative volume, fits cuffs and preserves selected shoulder plates and padding", () => {
  const count = (p: Uint8ClampedArray, rs: Rect[]) => rs.reduce((total,r) => {
    for (let y=0; y<r.h; y++) for (let x=0; x<r.w; x++) if (p[at(r,x,y)+3]) total++;
    return total;
  },0);
  const rectangles = bodyParts.flatMap(part=>Object.values(L[part].overlay));
  for (const d of OUTFIT_SETS) {
    const fitted = renderOutfitSet(d), previous = renderOutfitSet(d,"previous");
    expect(fitted.openings).toEqual(previous.openings);
    expect(fitted.optionalSkin).toEqual(previous.optionalSkin);
    for (const r of rectangles) for (let y=0;y<r.h;y++) for (let x=0;x<r.w;x++) {
      const i = at(r,x,y);
      if (fitted.texels[i+3]) expect(color(fitted.texels,i), d.id).toEqual(color(previous.texels,i));
    }
    if (["w06","m06","w11","m11"].includes(d.id)) {
      expect(count(fitted.texels,rectangles), d.id).toBeLessThan(count(previous.texels,rectangles)*.6);
      const arm = L.rightArm.overlay.front;
      expect(count(fitted.texels,[arm]), d.id).toBe(0);
    }
    if (["m22","m23"].includes(d.id)) {
      const arm = L.rightArm.overlay.right;
      expect(count(fitted.texels,[{...arm,h:5}]), d.id).toBeGreaterThan(0);
      expect(count(fitted.texels,[{...arm,y:arm.y+7,h:5}]), d.id).toBe(0);
    }
  }
});

const folder=process.env.OUTFIT_SET_REVIEW_DIR;
it.skipIf(!folder)("writes the production catalogue's sixty RGBA textures and a two-view contact sheet", async()=>{
  await mkdir(join(folder!,"textures"),{recursive:true});
  const {pixels,skin,hair}=mannequin(0,true);
  for (const face of Object.keys(L.head.base) as (keyof typeof L.head.base)[]) {
    const inner=L.head.base[face], outer=L.head.overlay[face];
    const v=face==="front"?143:face==="top"?177:face==="back"?114:129;
    for(let y=0;y<8;y++) for(let x=0;x<8;x++){
      pixels.set([v,v+6,v+9,255],at(inner,x,y));
      pixels.fill(0,at(outer,x,y),at(outer,x,y)+4);
    }
  }
  // The contact sheet is deliberately a neutral mannequin. Alpha remains in
  // the downloadable assets and is not converted to a swatch of skin.
  for(const collection of ["women","men"] as const) {
    const sheet: RawImage={width:852,height:854,rgba:new Uint8Array(852*854*4)};
    for(let i=0;i<sheet.rgba.length;i+=4) sheet.rgba.set([241,244,248,255],i);
    const list=OUTFIT_SETS.filter(d=>d.collection===collection);
    await Promise.all(list.map(async(d,n)=>{
      const art=renderOutfitSet(d);
      const visible=composeOutfit(pixels,art,skin,hair);
      if(visible.issue) throw new Error(`${d.id}: coverage mannequin was rejected`);
      await writeFile(join(folder!,"textures",`${d.id}.png`),await encodePng(asAtlas(art.texels)));
      const view=renderSkinInspectionView(asAtlas(visible.pixels),-23,7);
      const x0=4+(n%6)*142,y0=4+Math.floor(n/6)*170;
      for(let y=0;y<158;y++) for(let x=0;x<132;x++){
        const sx=Math.floor(x*view.width/132),sy=Math.floor(y*238/158);
        const source=(sy*view.width+sx)*4, dest=((y0+y)*sheet.width+x0+x)*4;
        sheet.rgba.set(view.rgba.subarray(source,source+4),dest);
      }
    }));
    await writeFile(join(folder!,`${collection}-sheet.png`),await encodePng(sheet));
  }
},120_000);
