/** Pixel tailoring derived from garment construction, not reference PNGs.
 * Kept geometry-neutral: all coordinated surfaces fit a real player atlas. */
import type { BodyPart, BoxUV } from "./skinLayout";
import type { OutfitSet } from "./outfitSetCatalog";

type RGB = readonly [number,number,number];
type Face = keyof BoxUV;
type Thread = { color:RGB; relief?:RGB };
const clamp = (n:number) => Math.min(255,Math.max(0,Math.round(n)));
const parse = (v:string):RGB => [0,2,4].map(i=>parseInt(v.slice(i,i+2),16)) as unknown as RGB;
const blend = (a:RGB,b:RGB,p:number):RGB => a.map((v,i)=>clamp(v+(b[i]-v)*p)) as unknown as RGB;
const lift = (rgb:RGB, amount:number):RGB => rgb.map(v=>clamp(v+amount)) as unknown as RGB;
const vertical = (face:Face) => face!=="top" && face!=="bottom";
const center = (x:number,width:number) => x === (width >> 1) - 1 || x === width >> 1;
/** Minecraft side faces are stored as right -> front -> left -> back.
 * Repeated pleats use that wrap length, not a new phase per face. */
function ring(face:Face,x:number,wide:number,deep:number) {
  return (face==="right"?0:face==="front"?deep:face==="left"?deep+wide:wide+2*deep)+x;
}
const mini = new Set(["w06","w07","w08","w09"]);
export function isAcademySkirt(d:OutfitSet) {return mini.has(d.id);}
export function keepExistingLegSkin(d:OutfitSet,part:BodyPart,face:Face,row:number) {
  if (!isAcademySkirt(d) || !part.endsWith("Leg") || !vertical(face) || d.id==="w08") return false;
  const sock = d.id==="w07"?8:7;
  return row>=4 && row<sock;
}
export function optionalAcademySleeve(d:OutfitSet,part:BodyPart,face:Face,row:number) {
  return (d.id==="m07" || d.id==="w07") && part.endsWith("Arm") && face!=="top" && row>=5;
}

/** The outer shell is for raised components only. Printed or sewn seams,
 * cuff bands and sock tops live on the base without losing their color. */
export function fitOutfitRelief(d: OutfitSet, part: BodyPart, face: Face, x: number, y: number, w: number, input: Thread): Thread {
  const {color,relief} = input;
  if (!relief || !vertical(face)) return input;
  const inner = x > 0 && x < w - 1;
  const front = face === "front", back = face === "back";
  const outside = part.startsWith("right") ? face === "right" : face === "left";
  const armor = d.shirt === "armor";
  const heavy = armor || d.shirt === "parka" || d.shirt === "duffle" ||
    d.shirt === "coat" || d.shirt === "pilot";
  let raised = false;

  if (part === "body") {
    if (heavy) {
      // Chest plates, toggles, padding and real pockets, never a raised waist band.
      raised = inner && (front && y <= 7 || !front && !back && y <= 4);
    } else {
      // A knot, lapel tips, or a pocket can cast a small shadow without widening the jacket.
      raised = front && inner && (y <= 3 || y <= 8 && (x === 1 || x === 6) && y % 2 === 1);
    }
  } else if (part.endsWith("Arm")) {
    raised = heavy && (front || outside || armor && back) && y <= 4 && (armor || inner);
  } else if (isAcademySkirt(d) && y === 3) {
    // Only the crest of each pleat sits proud. The skirt hem is not a ring of blocks.
    raised = (front || outside) && x === 1 || back && x === 2;
  } else if (d.trousers === "plate") {
    raised = (front || outside) && inner && y >= 2 && y <= 7;
  } else if (d.trousers === "cargo" && outside) {
    raised = inner && y >= 3 && y <= 5;
  } else if (front && inner && (d.shoes === "boot" || d.shoes === "snow")) {
    raised = y === 8;
  }

  return raised ? input : {color:blend(color,relief,.8)};
}

export function makeTailoring(d:OutfitSet) {
  const [top,bottom,trim,lining]=[d.top,d.bottom,d.trim,d.lining].map(parse);
  const school=d.group==="school";
  const pleated=isAcademySkirt(d);
  const boy=d.collection==="men";
  const varsity=d.id.endsWith("10");
  const summer=d.id.endsWith("07");
  const cold=d.id.endsWith("08");
  const knit=d.id.endsWith("09");
  const tailored=d.group==="formal" || ["blazer","tux","suit","double"].includes(d.shirt);
  const work=d.group==="travel" || ["work","bib","apron","pilot","parka"].includes(d.shirt);
  const athletic=d.group==="sport" || varsity;
  const theme=d.group==="theme";
  const accent=blend(trim,lining,.10);
  const ribbon=blend(trim,[94,41,73],.28);
  const garmentEdge=lift(top,-12), pressed=lift(bottom,-13);
  return {
    decorate(part:BodyPart,face:Face,x:number,y:number,w:number,input:Thread):Thread {
      const arm=part.endsWith("Arm"), leg=part.endsWith("Leg"), torso=part==="body";
      const edge=Math.min(x,w-1-x), forward=face==="front", back=face==="back";
      const side=face==="right" || face==="left";
      const outerArm=arm && (part==="rightArm"?face==="right":face==="left");
      const hip=part==="rightLeg"?0:1;
      if (!vertical(face)) return input;
      let { color,relief }=input;
      if (school) {
        if (torso) {
          color=top; relief=undefined;
          const waist=pleated?9: 10;
          if (y>=waist) color=pleated?lift(bottom,y===waist?11:-5):lift(top,y===waist?-13:0);
          else if (edge>=1) color=lift(top,y===0?9 : y===1?6 : y>=7?-6:0);
          // Front closure / trim types deliberately have different silhouettes.
          if (forward) {
            if (varsity) {
              if (x<=1 || x>=6) color=blend(top,trim,y<=2?.65:.32);
              if (x===4 && y>=1 && y<=9) color=garmentEdge;
              if (x===4 && y===2 || x===2 && y===4) relief=accent;
              if (y===9 && (x===1||x===6)) relief=trim;
            } else if (summer && !boy) {
              color=y<waist?lift(top,edge>0&&y===1?5:0):color;
              if (y<=2 && (x===1+y||x===6-y)) relief=blend(bottom,trim,.1);
              if (y===3 && (x===2||x===5) || y===4 && center(x,w)) relief=trim;
              if (y===5 && x===3) relief=lift(trim,-18);
              if (y===waist-1) color=blend(top,bottom,.42);
            } else if (summer) {
              if (y===0 && x>=2 && x<=5) color=lining;
              if (y<=2 && (x===2||x===5)) relief=lift(top,-25);
              if (x===4 && y>=2 && y<=9) color=lift(top,-14);
              if (x===4 && [4,7].includes(y)) relief=accent;
              if (x>=5 && x<=6 && y===4) relief=blend(top,bottom,.29);
            } else if (cold) {
              if (center(x,w) && y<=3) color=lining;
              if ((x===2||x===5) && y<=2) relief=blend(top,lining,.35);
              if (y>=3 && y<=7 && y%2===1 && (x===3||x===4)) relief=x===3?lift(top,-24):accent;
              if (y===7 && (x===1||x===6)) relief=lift(top,-18);
            } else {
              const left=3-Math.max(0,Math.ceil((3-y)/2));
              const right=7-left;
              if (y<=3 && x>=left && x<=right) color=lining;
              if (knit && (x===left-1||x===right+1) && y<=3) relief=accent;
              if (knit && y>=5 && y<waist && edge>0) color=lift(top,(x%2?3:-8)+(y===waist-1?-8:0));
              if (!knit && (x===left-1||x===right+1) && y>=1 && y<=4) relief=y===2?blend(top,lining,.36):lift(top,18);
              if (boy) {
                if (x===3 && y>=2 && y<=6) relief=y===4?accent:lift(trim,-18);
                if (!knit && x===5 && y===4) relief=accent; // invented two-pixel badge, not a logo
              } else {
                if (y===2 && (x===2||x===5)||y===3&&x>=2&&x<=5) relief=ribbon;
                if (y===3&&x===3) relief=lift(ribbon,18);
                if (y===4&&x===4 || y===5&&x===3&&!knit) relief=lift(ribbon,-9);
              }
              if (y===7&&x===4 || y===6&&knit&&x===4) relief=blend(trim,lining,.35);
              if ((x===1||x===6) && y===7 && !knit) color=garmentEdge;
            }
          } else if (back) {
            if (summer && !boy && y<=2 && x>=1 && x<=6) relief=y===2?accent:lift(bottom,-5);
            else if (cold && y<=2 && x>=2 && x<=5) relief=y===2?blend(top,lining,.36):lift(top,-10);
            else if (y===2 && edge>0) color=blend(top,trim,varsity?.44:.18);
            if (!varsity && y>=waist-3 && y<waist && x===4) color=lift(top,-12);
          } else if (side) {
            if (summer&&!boy&&y===2&&edge>=1) color=blend(top,trim,.42);
            if ((varsity||cold) && y===waist-1) relief=blend(top,trim,.30);
          }
          return {color,relief};
        }
        if (arm) {
          color=lift(top,y<=2?7:y>=8?-8:0); relief=undefined;
          if (knit && edge>0 && y>=2 && y<=8) color=lift(top,x%2?4:-6);
          if (outerArm && varsity && y>=2 && y<=7 && x===1) relief=trim;
          if (outerArm && cold && y===3 && edge>0) color=blend(top,lining,.29);
          if (summer && y===4) relief=boy?blend(top,bottom,.36):trim;
          if (!summer && y===8) relief=blend(top,trim,varsity?.62:.30);
          if (!summer && y===9) color=lining;
          return {color,relief};
        }
        if (leg) {
          // Leave the footwear paint alone; tie its highlight to the sock cuff.
          const shoeRow=d.shoes==="boot" || d.shoes==="snow"?8:10;
          if (y>=shoeRow) return input;
          relief=undefined;
          if (pleated) {
            if (y<=3) {
              const phase=(ring(face,x,4,4)+hip*4)%4;
              color=lift(bottom,phase===0?-22:phase===1?13:phase===2?4:-8);
              if ((d.id==="w06"||knit) && (phase===2||y===1)) color=blend(color,trim,phase===2&&y===1?.36:.17);
              if (y===0) color=lift(bottom,8);
              if (y===3) relief=lift(color,phase===1?12:-11);
            } else {
              const sock=d.id==="w07"?8:7;
              const tights=blend(bottom,[75,70,85],cold?.61:.50);
              const sockColor=cold?lift(tights,-9):d.id==="w07"?lining:blend(bottom,[51,44,62],.60);
              color=y<sock?lift(tights,Math.min(x,w-1-x)?7:1):lift(sockColor,y===sock?14:y===sock+1?-4:0);
              if (y===sock) relief=lift(sockColor,10);
            }
          } else {
            const stripe=hip?1:2;
            color=lift(bottom,edge>0&&y>=1&&y<=6&&x===stripe?13: edge>0&&y>=7?-6:0);
            if (back && y===2 && edge>0) color=pressed;
            if (forward && y===1 && x===(hip?3:0)) relief=blend(bottom,trim,.29);
            if (side && varsity && x===1 && y<=8) color=blend(bottom,trim,.69);
            if (side && y===8 && (summer||knit)) relief=lift(bottom,9);
            if (y===9 && edge>0 && !cold) color=lift(bottom,-18);
          }
          return {color,relief};
        }
      }
      // Shared tailoring for the other fifty outfits. No new paint outside
      // the outfit, no randomness, and large folds leave a quiet cloth plane.
      if (torso) {
        if (d.group==="daily" && edge>=1 && !relief) {
          if (back && y===2) color=lift(color,-10);
          if (side && y>=7 && y<=9 && x===1) color=lift(color,y===8?-13:-7);
          if (forward && (x===1||x===6) && y>=6&&y<=8) color=lift(color,y===7?-10:-4);
        }
        if (tailored && forward) {
          const tip=d.shirt==="tux"?4:d.shirt==="double"?5:6;
          if (y>=1&&y<tip) {
            const lapel=y<=2?2:y===3&&d.shirt!=="tux"?1:3;
            if (x===lapel||x===7-lapel) relief=blend(top,lining,d.shirt==="tux"?.22:.24);
          }
          if (y===7 && (x===1||x===6)) relief=lift(top,-16);
          if (y===8 && (x===1||x===6)) color=lift(top,9);
          if (d.shirt==="tux" && y===2&&x>=2&&x<=5) relief=lift(top,-20);
        }
        if (tailored && back && y>=7 && x===4) color=lift(top,y>=10?-20:-7);
        if (work && (back||side) && y===2 && edge>=1 && !relief) color=lift(top,-13);
        if (work && forward && edge>=1 && y===5 && (x===1||x===6)) relief=blend(top,trim,.46);
        if (work && y===10 && edge>=1 && !relief) color=lift(color,-10);
        if (athletic && side && y>=3 && y<=7 && x===(face==="left"?1:2)) color=blend(top,trim,.6);
        if (d.shirt==="swim" && back && y<=5 && (x===2+(y>>1)||x===5-(y>>1))) color=trim;
        if (theme && side && y>=7 && edge>=1 && !relief) color=lift(color,(y===8?-14:7));
      } else if (arm) {
        if (d.group==="daily" && !relief && y>=8 && y<=9 && edge>=1) color=lift(color,y===9?-14:8);
        if (tailored && outerArm && x===2 && y>=7&&y<=8) relief=blend(top,trim,y===8?.64:.30);
        if (tailored && y===9 && !relief) color=blend(top,lining,.62);
        if (work && outerArm && y>=2 && y<=3 && edge>=1 && !relief) relief=lift(top,y===2?13:-10);
        if (athletic && outerArm && x===1 && y>=2 && y<=7) color=blend(top,trim,.54);
      } else if (leg) {
        const shoeRow=d.shoes==="boot"||d.shoes==="snow"?8:10;
        if(y<shoeRow) {
          if (d.trousers==="denim" && forward && edge>=1 && y>=3&&y<=6 && !relief)
            color=lift(color, y===3||y===6?4:11);
          if (tailored && !relief && forward && x===(hip?1:2) && y>=1) color=lift(bottom,y<=6?13:7);
          if (tailored && back && y===2 && edge>=1) relief=lift(bottom,-11);
          if (work && side && y>=3 && y<=5 && edge>=1) relief=lift(bottom,y===3?15:-5);
          if (athletic && side && x===1 && y>=1 && y<=6 && !relief) relief=blend(bottom,trim,.44);
          if (y===shoeRow-1 && edge>0 && !relief) color=lift(color,-13);
        } else if (forward&&edge===1&&y===shoeRow+1&&y<11) color=blend(color,lining,.26);
      }
      return {color,relief};
    },
  };
}
