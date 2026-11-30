import { useMemo, useState } from "react";
import { OUTFIT_SETS, outfitGroups, type OutfitCollection, type OutfitGroup } from "../../shared/outfitSetCatalog";
import { composeOutfit, renderOutfitSet, type OutfitIssue } from "../../shared/outfitSetTexture";
import { pixelsToSkinCanvas } from "../lib/skinAtlas";
import { renderSkinPortrait } from "../lib/skinPortrait";
import "./outfitSets.css";

const groups = {
  daily: ["일상", "Everyday"], school: ["교복", "School"], formal: ["정장", "Formal"],
  sport: ["운동·수영", "Sport & swim"], travel: ["계절·여행", "Travel"], theme: ["테마", "Themed"],
} as const;
const art = new Map<string, ReturnType<typeof renderOutfitSet>>();
export function getOutfitArt(id: string) {
  const recipe = OUTFIT_SETS.find(x => x.id === id);
  if (!recipe) return;
  let texture = art.get(id);
  if (!texture) { texture = renderOutfitSet(recipe); art.set(id, texture); }
  return texture;
}
export function OutfitSetPicker({ locale, current, skin, hair, selected, choose }: {
  locale: "ko" | "en"; current: Uint8ClampedArray; skin: Uint8Array | null; hair: Uint8Array | null;
  selected: string | null; choose: (id: string | null) => void;
}) {
  const picked = OUTFIT_SETS.find(x => x.id === selected);
  const [collection, setCollection] = useState<OutfitCollection>(picked?.collection ?? "women");
  const [category, setCategory] = useState<OutfitGroup>(picked?.group ?? "daily");
  const ko = locale === "ko";
  const unavailable: Record<OutfitIssue, string> = {
    needs_source: ko ? "새로 생성한 스킨에서 피부와 머리를 보존하며 적용할 수 있어요." : "Generate a new skin with garment protection to wear this set.",
    needs_skin: ko ? "기존 스킨에 확인되지 않은 피부가 드러나는 디자인이에요." : "This set would expose skin not recorded in your current skin.",
  };
  const cards = useMemo(() => OUTFIT_SETS.filter(d => d.collection === collection && d.group === category).map(d => {
    const texture = getOutfitArt(d.id)!;
    const result = composeOutfit(current, texture, skin, hair);
    const shown = result.issue ? texture.texels : result.pixels;
    const image = renderSkinPortrait(pixelsToSkinCanvas(shown)).toDataURL();
    return { d, issue: result.issue, image };
  }), [category, collection, current, skin, hair]);
  return <div className="outfit-set-picker">
    <div className="studio-segment" aria-label={ko ? "세트 의상 컬렉션" : "Outfit collection"}>
      <button type="button" aria-pressed={collection === "women"} onClick={() => setCollection("women")}>{ko ? "여성" : "Women"}</button>
      <button type="button" aria-pressed={collection === "men"} onClick={() => setCollection("men")}>{ko ? "남성" : "Men"}</button>
    </div>
    <label className="outfit-set-category">{ko ? "분류" : "Category"} <select value={category} onChange={e => setCategory(e.currentTarget.value as OutfitGroup)}>
      {outfitGroups.map(g => <option key={g} value={g}>{groups[g][ko ? 0 : 1]}</option>)}
    </select></label>
    {!skin || !hair ? <p className="px-subtitle">{unavailable.needs_source}</p> : null}
    {cards.some(c => c.issue === "needs_skin") && <p className="px-subtitle">
      {ko ? "확인된 피부가 부족한 의상은 적용할 수 없어요. 수영복 대신 긴 래시가드를 선택할 수 있어요." : "Sets that would reveal unrecorded skin are unavailable. A long rash guard is an alternative to swimwear."}
    </p>}
    <div className="variation-grid outfit-set-grid" aria-label={ko ? "세트 의상 선택" : "Outfit sets"}>
      {cards.map(({d,issue,image}) => <button type="button" className="variation-card outfit-set-card"
        key={d.id} disabled={!!issue} aria-pressed={selected === d.id} title={issue ? unavailable[issue] : undefined}
        onClick={() => choose(d.id)}>
        <img width={48} height={96} src={image} alt="" />
        <span>{ko ? d.ko : d.en}</span>
        {issue && <small>{issue === "needs_skin" ? (ko ? "피부 영역 필요" : "Needs exposed skin") : (ko ? "새 스킨 필요" : "Needs new skin")}</small>}
      </button>)}
    </div>
    {picked && <button className="studio-text-btn" type="button" onClick={() => choose(null)}>
      {ko ? "세트 의상 벗기 · 이전 조합으로" : "Remove set · Restore previous outfit"}
    </button>}
    <span className="sr-only" role="status">{picked ? ko ? picked.ko : picked.en : ""}</span>
  </div>;
}
