/** Art direction for sixty authored 64x64 outfits. The recipe data is the
 * source of truth; the pixel renderer is deterministic on every client. */
export const outfitGroups = ["daily", "school", "formal", "sport", "travel", "theme"] as const;
export type OutfitGroup = typeof outfitGroups[number];
export type OutfitCollection = "women" | "men";
export type Shirt = "cardigan" | "bib" | "tweed" | "hoodie" | "wrap" | "oxford" | "work" | "polo" | "skate" | "henley" | "blazer" | "sailor" | "duffle" | "vest" | "track" | "suit" | "collarless" | "tux" | "double" | "swim" | "zip" | "court" | "jersey" | "linen" | "parka" | "robe" | "armor" | "stage" | "coat" | "pilot" | "apron" | "festival";
export type Trousers = "denim" | "pleat" | "wide" | "skirt" | "gown" | "slim" | "straight" | "cargo" | "cuff" | "jogger" | "short" | "leggings" | "plate" | "board";
export type Shoe = "canvas" | "strap" | "loafer" | "runner" | "boot" | "derby" | "heel" | "sandal" | "bare" | "aqua" | "snow";
export type Motif = "none" | "pocket" | "tweed" | "stripe" | "dot" | "rib" | "crest" | "plaid" | "quilt" | "pipe" | "star" | "orbit" | "wave" | "flame" | "crystal" | "leaf" | "cross" | "bolt" | "rivet" | "grid" | "lantern";
export interface OutfitSet {
  id: string; collection: OutfitCollection; group: OutfitGroup;
  ko: string; en: string; shirt: Shirt; trousers: Trousers; shoes: Shoe;
  top: string; bottom: string; trim: string; lining: string; motif: Motif;
  /** Explicit openings: only already-known skin can appear underneath. */
  exposure?: "sleeves" | "shorts" | "pool-w" | "pool-m" | "beach";
}
const women = `
가디건 데일리|Cardigan daily|cardigan|denim|canvas|b38b82 546988 e4c5a8 eedcce|rib
스트라이프 산책복|Striped stroll|bib|skirt|strap|47627d 46617e e0b66c e9d9cf|stripe
카페 나들이|Café tweed|tweed|wide|heel|b791a0 6d4e62 f0cbbb f4dfd4|tweed
후드 레이어드|Layered hoodie|hoodie|pleat|runner|82aaa3 475467 c0e0cf dcdce5|pipe
셔츠 원피스|Belted shirt dress|wrap|gown|boot|6b8878 627f6b ba9465 ebdbbe|pocket
리본 블레이저 교복|Ribbon blazer uniform|blazer|pleat|strap|303958 63485b d394a9 eedfd8|plaid
세일러 플리츠 하복|Sailor pleat uniform|sailor|pleat|canvas|ede8e3 3d536f b65973 f4e9ec|stripe
더플코트 동복|Duffle coat uniform|duffle|skirt|boot|a78270 665069 d3b28a e7cfc1|quilt
니트 조끼 플리츠|Sweater vest and pleats|vest|pleat|derby|c3b094 655879 a07093 f1e6dc|crest
배색 학교 체육복|Colorblock school tracksuit|track|jogger|runner|586282 3f4968 ceacbf e8dbda|pipe
면접 팬츠슈트|Interview pantsuit|suit|slim|heel|3b4650 36414a a78e9b eee4df|pipe
스커트 정장|Collarless skirt suit|collarless|skirt|heel|b69490 977570 d7b29c f0ddd3|dot
하객 원피스|Wedding guest wrap|wrap|gown|strap|8b5073 724564 d9b5bb e4c6cd|leaf
저녁 행사복|Evening flare suit|tux|wide|heel|2f293a 4e304f b28698 edc9cf|star
비즈니스 캐주얼|Belted business set|double|wide|loafer|986b59 bbaa90 715147 f0dbbf|pocket
수영장 원피스|Pool one-piece|swim|short|aqua|3d6e89 3d6e89 f9a08f ebcbde|wave|pool-w
서핑 래시가드|Surf rash guard|zip|board|aqua|4a777b 345565 e6a27a ddd6a1|wave
테니스 세트|Pleated tennis set|court|pleat|runner|e2ded6 88907d a46a8b f3e9e1|stripe
러닝 세트|Reflective run set|zip|leggings|runner|724d6e 393849 d69cae e5c4cd|bolt
바닷가 휴가복|Linen seaside set|linen|wide|sandal|c5a77e 829eae f0ca9e ebdfc5|stripe|beach
가을 캠핑복|Quilted camp set|vest|cargo|boot|a46b49 716156 d0a76e b29981|quilt
겨울 산책복|Winter walk set|coat|straight|snow|9c7d86 514653 d0bccc d2b1bd|dot
별빛 마도사|Starlight sorcerer|robe|gown|boot|4d3a78 403564 f1cce8 b294d0|star
홀로그램 무대복|Hologram stagewear|stage|wide|boot|352945 4e4268 ad84d6 77c1c6|bolt
하늘섬 항해사|Sky island navigator|coat|cuff|boot|427a78 425b5b cf9769 abc3a2|orbit
달빛 연금술사|Moon alchemist|wrap|pleat|boot|7e4b72 574469 dbab79 d3adbf|orbit
눈꽃 무도회|Snowflake gala|robe|gown|heel|b7bfdc 879abf e9e9f2 c6b7d6|crystal
산호 왕국 사절|Coral envoy|armor|gown|strap|b66572 8e5468 ebc4b0 e0abaf|wave
등불 축제 의상|Lantern festival|festival|skirt|strap|c27c6d 885775 dfbd77 e5b19e|lantern
레트로 드론 조종사|Retro drone pilot|pilot|cargo|boot|655479 454659 caa567 9fb7aa|bolt
`;
const men = `
옥스퍼드 데일리|Oxford daily|oxford|slim|derby|96a4b4 a38661 735645 dfded4|pipe
데님 워크웨어|Denim workwear|work|denim|boot|4f6f8d 394b5d b99a70 cacaaf|rivet
카페 나들이|Knit polo café set|polo|straight|loafer|836e75 766e67 d1b495 dcd0b7|rib
스케이터 룩|Skater layers|skate|cargo|canvas|625b7e 515951 c09376 e5d5bd|bolt
미니멀 캐주얼|Henley casual|henley|cuff|canvas|78857e a6977c d0bc9b dcdccc|none
테일러드 블레이저 교복|Tailored blazer uniform|blazer|straight|loafer|384a66 636778 a97585 ece9e1|crest
오픈칼라 하복|Open-collar summer uniform|oxford|slim|runner|dee8e8 4c6074 88a8b7 e9eee6|stripe
토글 코트 동복|Toggle coat uniform|duffle|straight|derby|535365 494e64 bd9e7c bbaab5|stripe
스트라이프 카디건 교복|Striped cardigan uniform|cardigan|slim|loafer|596e74 424b5a 9a6885 e2d6ca|plaid
파이핑 학교 체육복|Piped academy tracksuit|track|straight|runner|315959 3e4a60 e2a473 c6d8cb|bolt
면접 투피스|Two-piece interview suit|suit|straight|derby|3e4855 384457 7f8eab efe3d9|none
삼피스 정장|Three-piece watch chain|vest|slim|derby|55525d 56505f bb9471 e2d1b7|rivet
하객 콤비|Wedding separates|blazer|cuff|loafer|b39f85 4e5361 836f77 eee0c6|dot
턱시도|Shawl tuxedo|tux|slim|derby|282c38 222634 9fa1ae eee4db|pipe
더블브레스트 정장|Double-breasted suit|double|wide|derby|535564 424453 afa489 d7caba|stripe
수영장 트렁크|Pool drawstring shorts|swim|short|aqua|4a748f 4a748f e5a264 86bac5|wave|pool-m
서핑 셋업|Breakwater surf set|track|board|aqua|4f6281 303f57 e3806b aed0bd|wave
배드민턴 세트|Badminton court set|court|slim|runner|d4dedf 394969 e7a272 ebede5|bolt
풋살 세트|Futsal stripes|jersey|short|runner|ae614b 4a454e f1c88e eccfb0|stripe
리조트 셋업|Open-collar resort set|linen|short|sandal|9fb6ae 829c96 c9a979 e0dbc2|leaf|beach
가을 하이킹복|Autumn hiker|zip|cargo|boot|806b51 5c6352 bea66a afab89|pocket
겨울 여행복|Winter travel puffer|parka|jogger|snow|526d82 46536b 9aa8ab c6d5d6|quilt
흑철 용병|Blackiron mercenary|armor|plate|boot|414450 363b47 b77560 81858d|rivet
서커스 단장|Circus ringmaster|coat|cuff|derby|9b4e58 3b3041 e0b675 d7977c|star
궤도 정거장 작업복|Orbital station suit|pilot|cargo|boot|747987 596273 dc9358 b4c4ca|grid
시계탑 수리공|Clocktower mechanic|vest|cargo|derby|775145 534d55 cf9d69 ba9987|orbit
화산 단조공|Volcanic smith|apron|plate|boot|4d4143 494353 cb7459 98604d|flame
고대 석상 수호병|Ancient stone guard|armor|gown|boot|897966 777568 91a178 c0b497|leaf
추수 축제 연주복|Harvest musician|festival|cuff|derby|8d5b4e 5a575e e0a266 c8916a|lantern
증기기관 조종사|Steam engine pilot|double|plate|boot|4b586d 4b5057 b28862 a39e8e|rivet
`;
function read(collection: OutfitCollection, rows: string): OutfitSet[] {
  return rows.trim().split("\n").map((row, i) => {
    const [ko,en,shirt,trousers,shoes,palette,motif,exposure] = row.split("|");
    const [top,bottom,trim,lining] = palette.split(" ");
    const group = outfitGroups[i < 5 ? 0 : i < 10 ? 1 : i < 15 ? 2 : i < 19 ? 3 : i < 22 ? 4 : 5];
    return { id: (collection === "women" ? "w" : "m") + String(i + 1).padStart(2, "0"), collection, group, ko, en,
      shirt: shirt as Shirt, trousers: trousers as Trousers, shoes: shoes as Shoe, top, bottom, trim, lining, motif: motif as Motif,
      ...(exposure ? { exposure: exposure as OutfitSet["exposure"] } : {}) };
  });
}
export const OUTFIT_SETS = [...read("women", women), ...read("men", men)] as readonly OutfitSet[];
