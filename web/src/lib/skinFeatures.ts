/**
 * AI가 사진에서 추출하는 인물 특징 스키마.
 * Cloudflare Worker의 vision 모델 출력과 클라이언트 스킨 생성기가 공유한다.
 */
import { HAT_TYPES, type Hat, type HatVisor } from "../../shared/headwear";
export type { Hat } from "../../shared/headwear";

export type Hairstyle =
  | "bald"
  | "buzz"
  | "short"
  | "medium"
  | "long"
  | "ponytail"
  | "bun"
  | "twintails"
  | "curly"
  | "afro";

export type FacialHair = "none" | "mustache" | "goatee" | "beard" | "stubble";
export type Glasses = "none" | "regular" | "round" | "sunglasses";
export type Expression = "smile" | "neutral" | "serious";
export type TopType =
  | "tshirt"
  | "shirt"
  | "hoodie"
  | "jacket"
  | "sweater"
  | "dress"
  | "tank";
export type BottomType = "pants" | "jeans" | "shorts" | "skirt";
export type SleeveLength = "short" | "long";

export interface SkinFeatures {
  /** Optional 4096-bit atlas mask for colour-only fixed-template wardrobe edits. */
  fixedHairMask?: string;
  outfitSkinMask?: string;
  skinTone: string;
  hairColor: string;
  hairstyle: Hairstyle;
  eyeColor: string;
  eyebrowThickness: "thin" | "normal" | "thick";
  facialHair: FacialHair;
  glasses: Glasses;
  glassesColor: string;
  earrings: boolean;
  hat: Hat;
  hatColor: string;
  hatVisor?: HatVisor;
  expression: Expression;
  topType: TopType;
  topColor: string;
  topAccentColor: string;
  sleeveLength: SleeveLength;
  bottomType: BottomType;
  bottomColor: string;
  shoesColor: string;
}

export type PhotoQuality = "pass" | "warn" | "fail";
export type PhotoFailReason = "no_face" | "blurry" | "too_small" | "unknown";

export type GenerationMode = "image" | "procedural_fallback";

/** Worker /api/generate 응답 */
export interface GenerateResponse {
  ok: boolean;
  /** 운영 오류를 사진 데이터 없이 추적하기 위한 요청 식별자. */
  requestId?: string;
  quality?: PhotoQuality;
  failReason?: PhotoFailReason;
  features?: SkinFeatures;
  /** AI가 직접 생성한 64x64 스킨 PNG (base64). 없으면 features로 절차 생성 */
  skinPngBase64?: string;
  generationMode?: GenerationMode;
  /** 이미지 모드에서 실제로 채택된 생성 공급자 (운영 진단용). */
  generationProvider?: "gemini" | "workers_ai";
  /** observed/inferred 구분이 담긴 분석 요약 (디버깅/투명성용) */
  analysis?: unknown;
  error?: string;
  errorCode?:
    | "quota_exceeded"
    | "rate_limited"
    | "photo_rejected"
    | "ai_failed"
    | "bad_request"
    | "provider_unavailable"
    | "SKIN_RENDER_FAILED";
  quota?: QuotaStatus;
}

export type QuotaLevel = "available" | "almost" | "closed";

export interface QuotaStatus {
  level: QuotaLevel;
  /** 예상 남은 생성 가능 수 */
  remainingGenerations: number;
  /** 다음 Gemini 제공자 일일 quota 리셋 시각 (ISO). */
  resetAtIso: string;
  /** 사용률 0~1 */
  usedRatio: number;
  /** 계정 전체 AI 사용량은 제공자 오류 전까지 로컬 추정치다. */
  capacityBasis: "local_estimate" | "provider_reported_closed" | "project_reserved";
}

/** 값 검증 + 기본값 채움: AI 출력이 불완전해도 안전하게 만든다 */
export function normalizeFeatures(raw: Partial<SkinFeatures>): SkinFeatures {
  const hex = (value: unknown, fallback: string): string =>
    typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value.trim())
      ? value.trim().toLowerCase()
      : fallback;

  const oneOf = <T extends string>(
    value: unknown,
    options: readonly T[],
    fallback: T,
  ): T =>
    typeof value === "string" && (options as readonly string[]).includes(value)
      ? (value as T)
      : fallback;

  return {
    ...(typeof raw.fixedHairMask === "string" && /^[A-Za-z0-9+/]{683}=$/.test(raw.fixedHairMask)
      ? { fixedHairMask: raw.fixedHairMask } : {}),
    ...(typeof raw.outfitSkinMask === "string" && /^[A-Za-z0-9+/]{683}=$/.test(raw.outfitSkinMask)
      ? { outfitSkinMask: raw.outfitSkinMask } : {}),
    skinTone: hex(raw.skinTone, "#e8b98f"),
    hairColor: hex(raw.hairColor, "#2f2118"),
    hairstyle: oneOf(
      raw.hairstyle,
      [
        "bald",
        "buzz",
        "short",
        "medium",
        "long",
        "ponytail",
        "bun",
        "twintails",
        "curly",
        "afro",
      ],
      "short",
    ),
    eyeColor: hex(raw.eyeColor, "#4a3728"),
    eyebrowThickness: oneOf(
      raw.eyebrowThickness,
      ["thin", "normal", "thick"],
      "normal",
    ),
    facialHair: oneOf(
      raw.facialHair,
      ["none", "mustache", "goatee", "beard", "stubble"],
      "none",
    ),
    glasses: oneOf(
      raw.glasses,
      ["none", "regular", "round", "sunglasses"],
      "none",
    ),
    glassesColor: hex(raw.glassesColor, "#22201e"),
    earrings: raw.earrings === true,
    hat: oneOf(raw.hat, HAT_TYPES, "none"),
    hatColor: hex(raw.hatColor, "#d94f3d"),
    ...(raw.hat === "full_helmet" ? { hatVisor: oneOf<HatVisor>(raw.hatVisor, ["opaque", "clear", "raised"], "opaque") } : {}),
    expression: oneOf(
      raw.expression,
      ["smile", "neutral", "serious"],
      "smile",
    ),
    topType: oneOf(
      raw.topType,
      ["tshirt", "shirt", "hoodie", "jacket", "sweater", "dress", "tank"],
      "tshirt",
    ),
    topColor: hex(raw.topColor, "#4d9de0"),
    topAccentColor: hex(raw.topAccentColor, "#ffffff"),
    sleeveLength: oneOf(raw.sleeveLength, ["short", "long"], "short"),
    bottomType: oneOf(
      raw.bottomType,
      ["pants", "jeans", "shorts", "skirt"],
      "jeans",
    ),
    bottomColor: hex(raw.bottomColor, "#3b5a80"),
    shoesColor: hex(raw.shoesColor, "#ffffff"),
  };
}
