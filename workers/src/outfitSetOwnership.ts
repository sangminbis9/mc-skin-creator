import { renderOutfitFabricFoundation } from "./outfitRenderer";
import { bytesToBase64, type RawImage } from "./png";
import type { SkinPlan } from "./skinPlan";
import { CLASSIC_LAYOUT } from "./uvLayout";

/** Only use the authored skin role when the final atlas still contains
 * exactly that pixel. We never classify the final image by skin colour. */
export function outfitSkinMask(image: RawImage, plan: SkinPlan, skin: string): string {
  const proof = renderOutfitFabricFoundation(plan.outfitPlan, skin);
  const mask = new Uint8Array(512);
  // This is ownership of the generated atlas, not of the photograph. Preserve
  // skin already rendered in a conservative lower outfit too, but a hidden
  // area with cloth has no skin samples to reveal.
  const parts = ["body", "leftArm", "rightArm", "leftLeg", "rightLeg"] as const;
  for (const part of parts) for (const r of Object.values(CLASSIC_LAYOUT[part].base)) {
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
      const pixel = y * 64 + x, i = pixel * 4;
      if (proof.exposedSkin.has(i) && image.rgba[i + 3] === 255
          && [0, 1, 2].every(c => image.rgba[i + c] === proof.atlas.rgba[i + c]))
        mask[pixel >> 3] |= 1 << (pixel & 7);
    }
  }
  return bytesToBase64(mask);
}
