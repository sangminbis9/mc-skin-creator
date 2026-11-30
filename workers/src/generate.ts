import { runFaceIdentityGeometryAnalysis } from "./faceIdentityGeometry";
import { observedGoateeMustache } from "./facialHairEvidence";
import { observedStandaloneHoodedSweatshirt, observedStandaloneSweatshirt, observedStripedTie, PUBLIC_LEGWEAR_POLICY } from "./outfitIdentity";
import { corroborateNeutralHair, observedNeutralHairColor } from "./neutralHairSample";
import { observedQualifiedScalpCloseHair } from "./scalpCloseHairEvidence";
import { unambiguousHairEndpointText } from "./hairEndpointEvidence";
import { normalizeHeadwearObservation, observedHeadwearCategory } from "./observedHeadwear";
import { observedFrontHairPlacement } from "./observedFrontHairDrape";
/**
 * 사진 → 마인크래프트 스킨 생성 파이프라인.
 * 원본 사진은 이 요청 처리 동안만 메모리에 존재하며 어디에도 저장하지 않는다.
 *
 * 1) Gemini 멀티모달 분석 + 확대 인물 재검사
 * 2) Gemini 또는 Workers AI가 고정 포즈 시트를 생성하고 코드가 64×64 UV atlas로 조립
 * 3) 6시점 렌더/구조 검사와 Gemini 닮음 비평 뒤 부위 한정 1회 수정
 * 4) 이미지 모델이 불가하면 같은 분석으로 서버에서 검증된 절차적 atlas 생성
 */

import {
  runPortraitDetailAnalysis,
  runPhotoAnalysis,
  type FallbackFeatures,
  type NeckDetailAnalysis,
  type PhotoAnalysis,
  type PortraitRegion,
  type PortraitDetailAnalysis,
  validatePortraitRegion,
} from "./analysis";
import {
  conservativeFaceHeadFallback,
  emptyCropDirections,
  planAdaptiveHeadCrop,
  type AdaptiveHeadCropContext,
  type AdaptiveHeadCropPlan,
  type CropDirections,
  type CropMargins,
  type HeadCropBoundaryAdjustments,
  type HeadCropCoverage,
  type HeadCropRisk,
  type IdentityCropQuality,
} from "./adaptiveHeadCrop";
import {
  base64ToBytes,
  bytesToBase64,
  decodeImage,
  encodePng,
  type RawImage,
} from "./png";
import {
  DEFAULT_FACE_STYLE,
  createFacePlanAtlasCandidate,
  packFrontViewToAtlas,
  type FaceStyle,
} from "./skinPack";
import {
  applyUvMask,
  measureAtlasCraft,
  type AtlasCraftMetrics,
  validateAtlas,
  validateAtlasCraft,
  validateFinalAtlas,
} from "./skinPost";
import {
  ResilientImageProvider,
  type GenerationStrategy,
  type ImageModelTier,
  type SkinGenerationProvider,
} from "./skinProvider";
import {
  findCriticalIdentityMisses,
  isActionableCritiqueDefect,
  runSkinCritique,
} from "./skinCritique";
import { mergeTargetedAtlas } from "./skinCorrection";
import { applyProceduralCritiqueCorrections } from "./proceduralCorrection";
import { buildSkinPlan, type SkinPlan } from "./skinPlan";
import type { ReferencePrimarySummary } from "./referencePrimaryRenderer";
import type { SkinPresentation } from "./referenceStyleTemplates";
import { renderSkinEngine } from "./skinEngine";
import {
  buildSkinViewMontage,
  buildPairwiseHeadEvidence,
  inspectRenderedSkin,
  renderSkinViews,
} from "./skinRender";
import {
  runHeadPairwiseComparison,
  runHeadPairwiseIfAdmissible,
  assessCandidateAdmissibility,
  assessPairwiseDecision,
  measureHeadCandidateStructure,
  selectHeadCandidate,
  shouldAcceptIdentityCorrection,
  type HeadCandidate,
  type CandidateAdmissibility,
  type HeadPairwiseGateResult,
  type HeadPairwiseReview,
} from "./headIdentity";
import { buildFacePixelPlanVariants, type FacePixelPlan } from "./identityPlans";
import { imageGenerationNeurons } from "./quota";
import type { Env } from "./types";
import { runIdentityGeometryAnalysis } from "./identityGeometry";
import { runIdentityGeometryEnrichment } from "./identityGeometryEnrichment";
import { withinDeadline } from "./deadline";
import { generationObserver, type GenerationObserver } from "./generationObservation";

/** 업로드 허용 최대 크기 (base64 data URL 문자 수, 약 1.1MB 이미지) */
export const MAX_IMAGE_CHARS = 1_500_000;
// Bound the local render work on the free edge runtime independently of AI
// wait time. Offline use of the engine can still inspect the full search.
export const FREE_EDGE_RENDER_ATTEMPTS = 5;

/** Diagnostic storage is advisory; a slow KV must not block a valid PNG. */
async function primaryDiagnostic(env: Env, value: unknown): Promise<void> {
  if (env.AI_POLICY === "workers_free_only") return;
  await withinDeadline(() => env.MCSKIN_KV.put("diagnostic:last-primary-analysis",
    JSON.stringify(value), { expirationTtl: 172800 }), 1000,
  () => new Error("Diagnostic deadline")).catch(() => undefined);
}

function primaryRenderContext(analysis: PhotoAnalysis, publicGarment: boolean) {
  const renderAnalysis = normalizeAnalysisForRendering(analysis);
  const features = refineFeatureColorsFromAnalysis(renderAnalysis,
    fallbackFeaturesToHex(renderAnalysis.fallbackFeatures, renderAnalysis.renderHints.skinUndertone));
  const skinPlan = buildSkinPlan({ ...renderAnalysis, fallbackFeatures: {
    ...renderAnalysis.fallbackFeatures,
    topColor: String(features.topColor), bottomColor: String(features.bottomColor),
    topAccentColor: String(features.topAccentColor), shoesColor: String(features.shoesColor),
  } }, publicGarment ? PUBLIC_LEGWEAR_POLICY : false);
  // Return metadata for the garment that was actually rendered. The plan has
  // scoped garment evidence and may correct contradictory coarse AI colors.
  features.topColor = skinPlan.outfitPlan.upper.baseColor;
  const { leftSleeve, rightSleeve } = skinPlan.outfitPlan.upper;
  if (leftSleeve.length === rightSleeve.length && (leftSleeve.length === "long" || leftSleeve.length === "short")) {
    features.sleeveLength = leftSleeve.length;
  }
  const summary: AnalysisSummary = {
    framing: renderAnalysis.framing, visibleRegions: renderAnalysis.visibleRegions,
    sourceSelection: renderAnalysis.sourceSelection, observed: renderAnalysis.observed,
    inferred: renderAnalysis.inferred, canonicalIdentity: renderAnalysis.canonicalIdentity,
    renderHints: renderAnalysis.renderHints,
    ...(renderAnalysis.identityGeometry ? { identityGeometry: renderAnalysis.identityGeometry } : {}),
    ...(renderAnalysis.faceMeasurementEvidence ? { faceMeasurementEvidence: renderAnalysis.faceMeasurementEvidence } : {}),
    ...(renderAnalysis.appearanceDetail ? { appearanceDetail: renderAnalysis.appearanceDetail } : {}),
    skinPlan,
  };
  return { renderAnalysis, skinPlan, features, summary, faceStyle: buildFaceStyle(renderAnalysis, features, skinPlan.hairPlan) };
}

async function renderPrimaryBaseline(analysis: PhotoAnalysis, neuronsSpent: number, mark: GenerationObserver, maxRenderAttempts?: number, presentation?: SkinPresentation): Promise<GenerateResult> {
  mark("render_context_started");
  const { renderAnalysis, skinPlan, features, summary, faceStyle } = primaryRenderContext(analysis, presentation !== undefined);
  mark("render_context_finished");
  mark("source_atlas_started");
  const sourceAtlas = buildProceduralSourceAtlas(features, faceStyle, skinPlan);
  mark("source_atlas_finished");
  if (!sourceAtlas) return fail(500, "유효한 스킨을 만들지 못했어요", "SKIN_RENDER_FAILED", neuronsSpent);
  mark("reference_atlas_started");
  const styled = renderSkinEngine(sourceAtlas, skinPlan, renderAnalysis, faceStyle, maxRenderAttempts, presentation);
  mark("reference_atlas_finished");
  if (!styled.ok) {
    console.log(JSON.stringify({ event: "reference_primary_render_rejected", reason: styled.reason, renderAttempts: styled.renderAttempts }));
    return fail(500, "유효한 스킨을 만들지 못했어요", "SKIN_RENDER_FAILED", neuronsSpent);
  }
  summary.referenceStyle = styled.summary;
  mark("png_started");
  const skinPngBase64 = bytesToBase64(await encodePng(styled.atlas));
  mark("png_finished");
  return { status: 200, success: true, neuronsSpent, body: {
    ok: true, quality: analysis.quality,
    features: { ...features,
      ...(styled.fixedHairMask ? { fixedHairMask: styled.fixedHairMask } : {}),
      ...(styled.outfitSkinMask ? { outfitSkinMask: styled.outfitSkinMask } : {}) },
    analysis: summary, skinPngBase64,
    generationMode: "procedural_fallback", fallbackReason: "reliability_baseline",
  } };
}

export type GenerationMode = "image" | "procedural_fallback";
const GEMINI_MAX_SEED = 2_147_483_647;

async function headCandidate(
  id: string,
  kind: HeadCandidate["kind"],
  atlas: RawImage,
  faceStyle: FaceStyle,
  structuralValidity: boolean,
  facePlanVariant?: string,
  facePlan?: FacePixelPlan,
  hairPlan?: SkinPlan["hairPlan"],
  craftPlan?: SkinPlan,
): Promise<HeadCandidate> {
  const montage = buildPairwiseHeadEvidence(renderSkinViews(atlas));
  const structuralEvidence = measureHeadCandidateStructure(atlas, facePlan, hairPlan);
  const finalValidation = validateFinalAtlas(atlas);
  const craftValidation = facePlan && hairPlan
    ? validateAtlasCraft(atlas, faceStyle, facePlan, hairPlan, craftPlan)
    : { ok: false, problems: ["candidate craft contract could not be established"] };
  const p5Valid = Boolean(facePlan) &&
    facePlan!.candidateCost.p5ContractViolations === 0 &&
    structuralEvidence.contractViolations.length === 0;
  return {
    id,
    kind,
    atlas,
    structuralValidity,
    structuralEvidence,
    admissibilityEvidence: {
      p5Valid,
      craftValid: craftValidation.ok,
      renderContractValid: finalValidation.ok && structuralEvidence.contractViolations.length === 0,
      criticalDefects: [],
      calibrationConflicts: [],
    },
    ...(facePlan ? { facePlan } : {}),
    ...(hairPlan ? { hairPlan } : {}),
    headMontageDataUrl: `data:image/png;base64,${bytesToBase64(await encodePng(montage))}`,
    ...(facePlanVariant ? { facePlanVariant } : {}),
  };
}

interface HeadCandidateComparison {
  candidateA: string;
  candidateB: string;
  candidateAdmissibility: {
    candidateA: CandidateAdmissibility;
    candidateB: CandidateAdmissibility;
  };
  pairwise: {
    executed: true;
    rawPreference: HeadPairwiseReview["winner"];
    confidence: number;
  };
  replacement: ReturnType<typeof assessPairwiseDecision>;
  review: HeadPairwiseReview;
}

interface HeadCandidateAdmissibilityDiagnostic {
  candidate: string;
  admissibility: CandidateAdmissibility;
}

async function runProductionHeadPairwise(
  env: Env,
  analysis: PhotoAnalysis,
  sourceFaceCropDataUrl: string,
  sourceHeadCropDataUrl: string | undefined,
  candidateA: HeadCandidate,
  candidateB: HeadCandidate,
  purpose: "candidate_selection" | "correction_guard",
): Promise<HeadPairwiseGateResult> {
  return runHeadPairwiseIfAdmissible(candidateA, candidateB, () => runHeadPairwiseComparison(
    env,
    analysis,
    sourceFaceCropDataUrl,
    candidateA.headMontageDataUrl,
    candidateB.headMontageDataUrl,
    purpose,
    sourceHeadCropDataUrl,
    candidateA.structuralEvidence,
    candidateB.structuralEvidence,
  ));
}

function pairwiseGateDiagnostic(gate: HeadPairwiseGateResult | undefined): Record<string, unknown> {
  if (!gate) return { skipped: true };
  if (!gate.pairwiseExecuted) {
    return {
      executed: false,
      status: "unnecessary",
      replacement: "rejected_before_pairwise",
      eligibility: gate.eligibility,
    };
  }
  if (!gate.result.ok) {
    return { executed: true, failed: true, detail: gate.result.detail.slice(0, 500) };
  }
  return {
    executed: true,
    winner: gate.result.review.winner,
    confidence: gate.result.review.confidence,
    decision: assessPairwiseDecision(gate.result.review),
    reasons: gate.result.review.reasons,
  };
}

async function selectBoundedHeadCandidates(
  env: Env,
  analysis: PhotoAnalysis,
  sourceFaceCropDataUrl: string,
  sourceHeadCropDataUrl: string | undefined,
  candidates: HeadCandidate[],
): Promise<{
  selected: HeadCandidate;
  comparisons: HeadCandidateComparison[];
  failures: string[];
  admissibility: HeadCandidateAdmissibilityDiagnostic[];
  neuronsSpent: number;
}> {
  // Keep the tournament deliberately small: the baseline plus at most two
  // uncertainty-driven FacePixelPlan alternatives (A/B/C total).
  const bounded = candidates.slice(0, 3);
  const admissibility = bounded.map((candidate) => ({
    candidate: candidate.id,
    admissibility: assessCandidateAdmissibility(candidate),
  }));
  const eligible = bounded.filter((_candidate, index) => admissibility[index].admissibility.admissible);
  let selected = eligible[0] ?? bounded[0];
  const comparisons: HeadCandidateComparison[] = [];
  const failures: string[] = [];
  let neuronsSpent = 0;
  for (const challenger of eligible.slice(1)) {
    const incumbent = selected;
    const gate = await runProductionHeadPairwise(
      env, analysis, sourceFaceCropDataUrl, sourceHeadCropDataUrl,
      incumbent, challenger, "candidate_selection",
    );
    neuronsSpent += gate.neuronsSpent;
    if (!gate.pairwiseExecuted) continue;
    if (!gate.result.ok) {
      failures.push(gate.result.detail.slice(0, 1000));
      continue;
    }
    comparisons.push({
      candidateA: incumbent.id,
      candidateB: challenger.id,
      candidateAdmissibility: {
        candidateA: gate.eligibility.candidateA,
        candidateB: gate.eligibility.candidateB,
      },
      pairwise: {
        executed: true,
        rawPreference: gate.result.review.winner,
        confidence: gate.result.review.confidence,
      },
      replacement: assessPairwiseDecision(gate.result.review),
      review: gate.result.review,
    });
    selected = selectHeadCandidate(incumbent, challenger, gate.result.review);
  }
  return { selected, comparisons, failures, admissibility, neuronsSpent };
}

function buildValidFacePlanCandidateAtlases(
  baseline: RawImage,
  analysis: PhotoAnalysis,
  faceStyle: FaceStyle,
  hairPlan: SkinPlan["hairPlan"],
  craftPlan?: SkinPlan,
): Array<{ plan: FacePixelPlan; atlas: RawImage }> {
  const plans = buildFacePixelPlanVariants(analysis, 2);
  const baselinePlan = plans[0];
  return plans.flatMap((plan) => {
    const atlas = createFacePlanAtlasCandidate(baseline, plan, faceStyle, baselinePlan);
    applyUvMask(atlas);
    return validateFinalAtlas(atlas).ok && validateAtlasCraft(atlas, faceStyle, plan, hairPlan, craftPlan).ok
      ? [{ plan, atlas }]
      : [];
  });
}

/** 클라이언트에 내려보내는 분석 요약 (원본 사진 관련 정보는 포함하지 않는다) */
export interface AnalysisSummary {
  framing: PhotoAnalysis["framing"];
  visibleRegions: PhotoAnalysis["visibleRegions"];
  sourceSelection: PhotoAnalysis["sourceSelection"];
  observed: PhotoAnalysis["observed"];
  inferred: PhotoAnalysis["inferred"];
  canonicalIdentity: PhotoAnalysis["canonicalIdentity"];
  renderHints: PhotoAnalysis["renderHints"];
  identityGeometry?: PhotoAnalysis["identityGeometry"];
  faceMeasurementEvidence?: PhotoAnalysis["faceMeasurementEvidence"];
  appearanceDetail?: PhotoAnalysis["appearanceDetail"];
  skinPlan: SkinPlan;
  referenceStyle?: ReferencePrimarySummary;
}

export interface GenerateResult {
  status: number;
  body: {
    ok: boolean;
    quality?: string;
    failReason?: string;
    features?: Record<string, unknown>;
    analysis?: AnalysisSummary;
    skinPngBase64?: string;
    generationMode?: GenerationMode;
    generationProvider?: "gemini" | "workers_ai";
    generationModel?: string;
    fallbackReason?: string;
    qualityReport?: {
      scores?: {
        identity: number;
        faceHair: number;
        outfit: number;
        consistency: number;
        layer: number;
      };
      p5IdentityChecks?: Array<{
        feature: string;
        status: "present" | "weak" | "missing" | "wrong";
        evidence: string;
        targetRegions: string[];
      }>;
      craftMetrics: AtlasCraftMetrics;
    };
    error?: string;
    errorCode?: string;
  };
  /** 호환성 필드명. Gemini 토큰/이미지 호출을 상대 사용량 단위로 환산한 로컬 추정치. */
  neuronsSpent: number;
  success: boolean;
  /** Gemini 이미지 모델이 프로젝트 할당량 부족을 보고했는지 여부. */
  providerQuotaExhausted?: boolean;
}

export async function generateSkin(
  env: Env,
  imageDataUrl: string,
  provider: SkinGenerationProvider = new ResilientImageProvider(env),
  analysisImageDataUrl: string = imageDataUrl,
  referenceImageDataUrls: string[] = [],
  presentation?: SkinPresentation,
): Promise<GenerateResult> {
  const freeImage = env.AI_POLICY === "workers_free_only" && env.FREE_IMAGE_GENERATION_ENABLED === "true";
  if (env.AI_POLICY === "workers_free_only") {
    env = { ...env, GEMINI_API_KEY: undefined, FACE_GEOMETRY_ENRICHMENT_ENABLED: "false",
      IDENTITY_GEOMETRY_ENRICHMENT_ENABLED: "false", SYNCHRONOUS_ENHANCEMENTS_ENABLED: freeImage ? "true" : "false",
      IMAGE_GENERATION_ENABLED: freeImage ? "true" : "false", IMAGE_CRITIQUE_ENABLED: "false", HEAD_CANDIDATE_SELECTION_ENABLED: "false" };
  }
  if (!Array.isArray(referenceImageDataUrls) || referenceImageDataUrls.length > 4) {
    return fail(400, "최대 5장까지 사용할 수 있어요", "bad_request", 0);
  }
  const references = referenceImageDataUrls;
  if (
    typeof imageDataUrl !== "string" ||
    !imageDataUrl.startsWith("data:image/") ||
    imageDataUrl.length > MAX_IMAGE_CHARS ||
    typeof analysisImageDataUrl !== "string" ||
    !analysisImageDataUrl.startsWith("data:image/") ||
    analysisImageDataUrl.length > MAX_IMAGE_CHARS ||
    references.some(
      (reference) =>
        typeof reference !== "string" ||
        !reference.startsWith("data:image/") ||
        reference.length > MAX_IMAGE_CHARS,
    )
  ) {
    return fail(400, "이미지 형식이 올바르지 않아요", "bad_request", 0);
  }

  const analysisReferences = [analysisImageDataUrl, ...references];
  const mark = generationObserver(env);
  // Indices match analysisReferences. Only image 0 has a separate 448px
  // generation copy; alternate uploads already satisfy the provider input
  // limit and are resized inside the Workers provider when needed.
  const generationCandidates = [imageDataUrl, ...references];

  // ---------- 1) 사진 분석 ----------
  const analysisResult = await runPhotoAnalysis(env, analysisReferences);
  mark("primary_returned");
  // Every Gemini invocation consumes provider capacity, including schema
  // retries and fallback-model attempts. Count all of them in the advisory
  // local meter; provider-reported exhaustion remains authoritative.
  let spent = analysisResult.neuronsSpent;
  await primaryDiagnostic(env, { at: new Date().toISOString(), ok: analysisResult.ok,
    attempts: analysisResult.attempts, providerAttempts: analysisResult.providerAttempts ?? [],
    ...(!analysisResult.ok ? { reason: analysisResult.reason, detail: analysisResult.detail.slice(0, 1500) } : {}),
  });
  mark("primary_diagnostic_finished");
  if (!analysisResult.ok) {
    if (env.AI_POLICY === "workers_free_only" && analysisResult.reason === "provider_unavailable") {
      const failed = analysisResult.providerAttempts?.find(attempt => attempt.outcome === "failed");
      // Distinguish our timer from a binding rejection without logging its
      // potentially sensitive error text, the prompt, or any image data.
      console.warn(JSON.stringify({ event: "free_analysis_unavailable", origin: failed?.origin ?? "UNKNOWN",
        httpStatus: failed?.status ?? null, elapsedMs: failed?.elapsedMs ?? null,
        deadlineMs: failed?.configuredDeadlineMs ?? null, deadlineTimerFired: failed?.deadlineTimerFired ?? false }));
    }
    if (env.AI_POLICY !== "workers_free_only") {
    console.log(
      "analysis failed:",
      analysisResult.reason,
      analysisResult.detail,
    );
    // Persist only provider/schema diagnostics, never the uploaded image or
    // model response. This makes production failures inspectable even when a
    // sampled tail misses the request.
    await withinDeadline(() => env.MCSKIN_KV.put(
      "diagnostic:last-analysis-failure",
      JSON.stringify({
        at: new Date().toISOString(),
        reason: analysisResult.reason,
        detail: analysisResult.detail.slice(0, 1500),
        attempts: analysisResult.attempts,
      }),
      { expirationTtl: 60 * 60 * 48 },
    ), 1000, () => new Error("Diagnostic deadline")).catch(() => undefined);
    }
    if (analysisResult.reason === "quota_exceeded") {
      return fail(
        429,
        "오늘의 AI 생성 수량이 마감됐어요",
        "quota_exceeded",
        spent,
      );
    }
    if (analysisResult.reason === "rate_limited") {
      return fail(
        429,
        "AI 요청이 잠시 몰렸어요. 잠시 후 다시 시도해 주세요.",
        "rate_limited",
        spent,
      );
    }
    if (analysisResult.reason === "provider_unavailable") {
      return fail(503, "사진 분석 서비스가 일시적으로 혼잡해요. 잠시 후 다시 시도해 주세요.", "provider_unavailable", spent);
    }
    return fail(
      502,
      analysisResult.reason === "invalid_response"
        ? "결과 형식이 올바르지 않아요"
        : "AI가 스킨을 만드는 데 실패했어요",
      "ai_failed",
      spent,
    );
  }
  let analysis = analysisResult.analysis;

  if (analysis.quality === "fail") {
    return {
      status: 422,
      body: {
        ok: false,
        quality: analysis.quality,
        failReason: analysis.failReason ?? "unknown",
        error: "사진에서 인물을 인식하지 못했어요",
        errorCode: "photo_rejected",
      },
      neuronsSpent: spent,
      success: false,
    };
  }

  // Independent quality opt-in: never enables the old multi-stage chain.
  if (env.AI_POLICY === "workers_free_only" && analysis.appearanceDetail) {
    const source = generationCandidates[analysis.sourceSelection.portraitImageIndex];
    if (source) analysis = await corroborateNeutralHair(analysis, source);
  }
  const primaryOnlyAnalysis = analysis;
  if ((env.FACE_GEOMETRY_ENRICHMENT_ENABLED === "true" || env.IDENTITY_GEOMETRY_ENRICHMENT_ENABLED === "true") && analysis.visibleRegions.face) {
    try {
      const index = analysis.sourceSelection.portraitImageIndex;
      const source = analysisReferences[index];
      mark("crop_started");
      const crops = source && await createIdentityCrops(source, analysis.sourceSelection.portraitRegion, {
        hairVolume: analysis.renderHints.hairVolume, hairTexture: analysis.renderHints.hairTexture,
        overallHairLength: analysis.renderHints.overallHairLength, sideHairAsymmetry: analysis.renderHints.sideHairAsymmetry,
        headCovering: analysis.fallbackFeatures.hat !== "none" || /headscarf|hood|hat/i.test(analysis.observed.accessories),
      });
      mark("crop_returned");
      if (crops) {
        if (env.FACE_GEOMETRY_ENRICHMENT_ENABLED === "true") {
          // Resolution alone does not establish that an image-centred crop
          // contains this subject's face. Keep primary evidence when coverage
          // is unknown; do not measure a fragment and treat it as a whole face.
          if (faceGeometryCropEligibility(crops.diagnostics).status === "eligible") {
            const enrichment = await runFaceIdentityGeometryAnalysis(env, crops.faceDataUrl);
            spent += enrichment.neuronsSpent;
            if (enrichment.ok && enrichment.geometry) analysis = { ...analysis, faceIdentityGeometry: enrichment.geometry };
          }
        } else {
        const d = crops.diagnostics;
        const enrichment = await runIdentityGeometryEnrichment(env, crops.faceDataUrl, crops.headDataUrl, {
          crownClipped: d.crownClipped, leftHairClipped: d.leftHairClipped, rightHairClipped: d.rightHairClipped,
          chinClipped: d.chinClipped, leftEarClipped: d.leftEarClipped, rightEarClipped: d.rightEarClipped,
          cropClippingKnown: d.cropMode !== "center_fallback", sourceClippingKnown: d.quality.sourceClippingKnown,
          sourceCrownClipped: d.sourceClipping.top, sourceLeftHairClipped: d.sourceClipping.left,
          sourceRightHairClipped: d.sourceClipping.right, sourceChinClipped: d.sourceClipping.bottom,
        });
        spent += enrichment.neuronsSpent;
        if (enrichment.ok && enrichment.geometry) analysis = { ...analysis, identityGeometry: enrichment.geometry };
        }
      }
    } catch { /* Local cropping/measurement failure is not a generation failure. */ }
  }
  // Secure a validated primary-only atlas before any optional provider can
  // modify the analysis or reject a candidate. Public synchronous requests
  // use this path; enhancement implementation is retained for quality work.
  let baseline: GenerateResult = fail(503, "이미지 생성을 완료하지 못했어요. 잠시 후 다시 시도해 주세요.", "provider_unavailable", spent);
  mark("enrichment_finished");
  if (!freeImage) {
    const maxRenderAttempts = env.AI_POLICY === "workers_free_only" ? FREE_EDGE_RENDER_ATTEMPTS : undefined;
    try {
      baseline = await renderPrimaryBaseline(analysis, spent, mark, maxRenderAttempts, presentation);
      if (!baseline.success && analysis !== primaryOnlyAnalysis) {
        analysis = primaryOnlyAnalysis;
        baseline = await renderPrimaryBaseline(analysis, spent, mark, maxRenderAttempts, presentation);
      }
    } catch (error) {
      if (analysis === primaryOnlyAnalysis) throw error;
      analysis = primaryOnlyAnalysis;
      baseline = await renderPrimaryBaseline(analysis, spent, mark, maxRenderAttempts, presentation);
    }
    mark("baseline_returned");
  }
  // Never combine the single-call enrichment budget with the legacy chain.
  if (env.FACE_GEOMETRY_ENRICHMENT_ENABLED === "true" || env.IDENTITY_GEOMETRY_ENRICHMENT_ENABLED === "true") return baseline;
  if (env.SYNCHRONOUS_ENHANCEMENTS_ENABLED !== "true") return baseline;
  try {
  const selectedIndex = (index: number): number =>
    Math.min(analysisReferences.length - 1, Math.max(0, index));
  const portraitSourceIndex = selectedIndex(
    analysis.sourceSelection.portraitImageIndex,
  );
  const generationSourceIndex = selectedIndex(
    analysis.sourceSelection.generationImageIndex,
  );
  const outfitSourceIndex = selectedIndex(
    analysis.sourceSelection.outfitImageIndex,
  );
  const portraitAnalysisDataUrl =
    analysisReferences[portraitSourceIndex] ?? analysisImageDataUrl;
  const initialGenerationReferenceDataUrl =
    generationCandidates[generationSourceIndex] ?? imageDataUrl;
  const generationReferenceIndices = [
    portraitSourceIndex,
    outfitSourceIndex,
    ...generationCandidates.map((_, index) => index),
  ].filter(
    (index, position, all) =>
      index !== generationSourceIndex && all.indexOf(index) === position,
  );
  const generationSourceReferences = generationReferenceIndices
    .map((index) => generationCandidates[index])
    .filter((reference): reference is string => typeof reference === "string")
    .slice(0, 4);
  const critiqueReferenceDataUrls = analysisReferences.slice(0, 5);

  // The full-frame pass has to divide its attention between the face, hair,
  // outfit and missing-body inference. On tall photos, enlarge the visible
  // portrait once and let one cheap structured pass re-check the face, hair
  // and throat construction that become a handful of pixels in the original
  // frame. Keeping these in one pass avoids spending free-tier capacity on a
  // second request over the exact same crop.
  const identityCrops = await createIdentityCrops(
    portraitAnalysisDataUrl,
    analysis.sourceSelection.portraitRegion,
    {
      hairVolume: analysis.renderHints.hairVolume,
      hairTexture: analysis.renderHints.hairTexture,
      overallHairLength: analysis.renderHints.overallHairLength,
      sideHairAsymmetry: analysis.renderHints.sideHairAsymmetry,
      headCovering: analysis.fallbackFeatures.hat !== "none" || /headscarf|hood|hat/i.test(analysis.observed.accessories),
    },
  );
  const upperBodyDetailCrop = identityCrops?.headDataUrl ?? null;
  const faceIdentityCrop = identityCrops?.faceDataUrl ?? upperBodyDetailCrop;
  const identityCropDiagnostics = identityCrops?.diagnostics ?? null;
  const focusedIdentityCallDiagnostics: Array<{
    call: "portrait_detail" | "identity_geometry";
    durationMs: number;
    neuronsSpent: number;
    uniqueOutputs: string[];
    ok: boolean;
  }> = [];
  let focusedIdentityQuotaExceeded = false;
  if (
    !freeImage && upperBodyDetailCrop &&
    (analysis.visibleRegions.face || analysis.visibleRegions.hair)
  ) {
    const startedAt = Date.now();
    const portraitResult = await runPortraitDetailAnalysis(
      env,
      upperBodyDetailCrop,
    );
    focusedIdentityCallDiagnostics.push({
      call: "portrait_detail", durationMs: Date.now() - startedAt,
      neuronsSpent: portraitResult.neuronsSpent, ok: portraitResult.ok,
      uniqueOutputs: ["identity_colors", "semantic_face_hair", "hair_endpoint", "neck_clothing_detail"],
    });
    spent += portraitResult.neuronsSpent;
    if (!portraitResult.ok) {
      focusedIdentityQuotaExceeded = portraitResult.reason === "quota_exceeded";
      console.log(
        "focused portrait analysis failed:",
        portraitResult.reason,
        portraitResult.detail,
      );
      // This crop is an optional refinement. The primary full-frame analysis
      // is already valid, so a second-pass quota/model failure must not throw
      // away a usable result or prevent the deterministic renderer fallback.
    } else {
      analysis = applyFocusedPortraitDetail(analysis, portraitResult.detail);
      if (
        analysis.framing === "full_body" ||
        analysis.framing === "three_quarter"
      ) {
        analysis = applyFocusedNeckDetail(analysis, {
          neckAccessory: portraitResult.detail.neckAccessory,
          confidence: portraitResult.detail.neckConfidence,
          evidence: portraitResult.detail.neckEvidence,
        });
      }
    }
  }

  if (!freeImage && faceIdentityCrop && upperBodyDetailCrop && identityCropDiagnostics && analysis.visibleRegions.face && !(focusedIdentityQuotaExceeded && !env.GEMINI_API_KEY)) {
    const startedAt = Date.now();
    const geometryResult = await runIdentityGeometryAnalysis(
      env,
      faceIdentityCrop,
      upperBodyDetailCrop,
      analysis,
      {
        crownClipped: identityCropDiagnostics.crownClipped,
        leftHairClipped: identityCropDiagnostics.leftHairClipped,
        rightHairClipped: identityCropDiagnostics.rightHairClipped,
        chinClipped: identityCropDiagnostics.chinClipped,
        leftEarClipped: identityCropDiagnostics.leftEarClipped,
        rightEarClipped: identityCropDiagnostics.rightEarClipped,
        cropClippingKnown: identityCropDiagnostics.cropMode !== "center_fallback",
        sourceClippingKnown: identityCropDiagnostics.quality.sourceClippingKnown,
        sourceCrownClipped: identityCropDiagnostics.sourceClipping.top,
        sourceLeftHairClipped: identityCropDiagnostics.sourceClipping.left,
        sourceRightHairClipped: identityCropDiagnostics.sourceClipping.right,
        sourceChinClipped: identityCropDiagnostics.sourceClipping.bottom,
      },
    );
    focusedIdentityCallDiagnostics.push({
      call: "identity_geometry", durationMs: Date.now() - startedAt,
      neuronsSpent: geometryResult.neuronsSpent, ok: geometryResult.ok,
      uniqueOutputs: ["normalized_face_landmarks", "fringe_peaks", "temple_recession", "crown_contour", "major_volume_peaks", "face_window", "face_shape", "crop_visibility", "glasses_footprint"],
    });
    spent += geometryResult.neuronsSpent;
    if (geometryResult.ok) {
      analysis = { ...analysis, identityGeometry: geometryResult.geometry };
    } else {
      console.log("focused identity geometry analysis failed:", geometryResult.detail);
    }
  }
  await env.MCSKIN_KV.put(
    "diagnostic:last-focused-identity-call-audit",
    JSON.stringify({
      at: new Date().toISOString(),
      sourceLocalizationCalls: 0,
      focusedCalls: focusedIdentityCallDiagnostics,
      totalFocusedCalls: focusedIdentityCallDiagnostics.length,
      totalDurationMs: focusedIdentityCallDiagnostics.reduce((sum, item) => sum + item.durationMs, 0),
      totalNeuronsSpent: focusedIdentityCallDiagnostics.reduce((sum, item) => sum + item.neuronsSpent, 0),
      crop: identityCrops?.diagnostics ?? null,
      mergeDecision: "kept_separate_unique_outputs",
    }),
    { expirationTtl: 60 * 60 * 48 },
  ).catch(() => undefined);

  const renderAnalysis = normalizeAnalysisForRendering(analysis);
  const features = refineFeatureColorsFromAnalysis(
    renderAnalysis,
    fallbackFeaturesToHex(
      renderAnalysis.fallbackFeatures,
      renderAnalysis.renderHints.skinUndertone,
    ),
  );
  const skinPlan = buildSkinPlan({ ...renderAnalysis, fallbackFeatures: {
    ...renderAnalysis.fallbackFeatures,
    topColor: String(features.topColor), bottomColor: String(features.bottomColor),
    topAccentColor: String(features.topAccentColor), shoesColor: String(features.shoesColor),
  } });
  const summary: AnalysisSummary = {
    framing: renderAnalysis.framing,
    visibleRegions: renderAnalysis.visibleRegions,
    sourceSelection: renderAnalysis.sourceSelection,
    observed: renderAnalysis.observed,
    inferred: renderAnalysis.inferred,
    canonicalIdentity: renderAnalysis.canonicalIdentity,
    renderHints: renderAnalysis.renderHints,
    ...(renderAnalysis.identityGeometry ? { identityGeometry: renderAnalysis.identityGeometry } : {}),
    ...(renderAnalysis.faceMeasurementEvidence ? { faceMeasurementEvidence: renderAnalysis.faceMeasurementEvidence } : {}),
    skinPlan,
  };
  const faceStyle = buildFaceStyle(renderAnalysis, features, skinPlan.hairPlan);

  // ---------- 2) 이미지 생성 (feature flag) ----------
  let skinPngBase64: string | null = null;
  let generationMode: GenerationMode = "procedural_fallback";
  let generationProvider: "gemini" | "workers_ai" | undefined;
  let generationModel: string | undefined;
  const attemptedImageModels: string[] = [];
  let generationInputDiagnostics: Extract<Awaited<ReturnType<SkinGenerationProvider["generate"]>>, { ok: true }>["inputDiagnostics"];
  let fallbackReason = env.IMAGE_GENERATION_ENABLED === "true" ? "image_path_not_accepted" : "image_generation_disabled";
  let qualityReport: GenerateResult["body"]["qualityReport"];
  let providerQuotaExhausted = false;
  let proceduralHardRejected = false;
  if (env.IMAGE_GENERATION_ENABLED === "true") {
    const mode: GenerationStrategy =
      env.IMAGE_GEN_STRATEGY === "four_view" ? "four_view" : "front_view";
    // 얼굴 구조적 합성용 특징 (색은 hex로 매핑된 값, 나머지는 분류값 그대로)
    const baseSeed = Math.floor(Math.random() * (GEMINI_MAX_SEED + 1));
    // Start with the configured quality tier. If that sheet fails structural
    // post-processing, use the balanced recovery tier; the default resilient
    // provider may independently move a failed Gemini call to Workers AI.
    const configuredTier: ImageModelTier =
      env.IMAGE_MODEL_TIER === "quality" ? "quality" : "balanced";
    const attemptPlan: ImageModelTier[] =
      configuredTier === "quality"
        ? ["quality", "balanced"]
        : ["balanced", "balanced"];
    let generationReferenceDataUrl = initialGenerationReferenceDataUrl;
    let correctionPrompt = "";
    let correctionBaseAtlas: RawImage | null = null;
    let correctionRegions: string[] = [];
    for (
      let attempt = 0;
      attempt < attemptPlan.length && skinPngBase64 === null;
      attempt++
    ) {
      const modelTier = attemptPlan[attempt];
      const generated = await provider.generate({
        analysis: renderAnalysis,
        skinPlan,
        photoDataUrl: generationReferenceDataUrl,
        referencePhotoDataUrls:
          generationReferenceDataUrl === initialGenerationReferenceDataUrl
            ? generationSourceReferences
            : [],
        ...(upperBodyDetailCrop ? { identityCropDataUrl: upperBodyDetailCrop } : {}),
        seed: (baseSeed + attempt * 7919) % (GEMINI_MAX_SEED + 1),
        mode,
        modelTier,
        ...(correctionPrompt ? { correctionPrompt } : {}),
      });
      for (const model of generated.attemptedModels ?? (generated.model ? [generated.model] : [])) {
        if (!attemptedImageModels.includes(model)) attemptedImageModels.push(model);
      }
      if (!generated.ok) {
        if (generated.neuronsSpent !== undefined) {
          spent += generated.neuronsSpent;
        } else if (generated.capacityConsumed) {
          spent += imageGenerationNeurons(env, 2, 2, modelTier);
        }
        if (generated.quotaExceeded) {
          providerQuotaExhausted = true;
        }
        if (!freeImage) console.log(`image gen attempt ${attempt} failed:`, generated.error);
        fallbackReason = generated.quotaExceeded
          ? "image_provider_quota"
          : generated.retryable
            ? "image_provider_temporary_failure"
            : "image_provider_rejected_input";
        await env.MCSKIN_KV.put(
          "diagnostic:last-image-failure",
          JSON.stringify({
            at: new Date().toISOString(),
            attempt: attempt + 1,
            detail: generated.error.slice(0, 1500),
            retryable: generated.retryable,
            referenceMode:
              generationReferenceDataUrl === initialGenerationReferenceDataUrl
                ? "source_photo"
                : "procedural_identity",
          }),
          { expirationTtl: 60 * 60 * 48 },
        ).catch(() => undefined);
        if (generated.quotaExceeded) {
          // A provider can occasionally label a daily/account quota response
          // as retryable as well as quota-exceeded. Quota does not recover
          // inside this request, so waiting and spending another generation
          // attempt only delays the deterministic atlas that is already
          // available from the validated portrait analysis.
          break;
        }
        if (
          generated.retryable &&
          generationReferenceDataUrl === initialGenerationReferenceDataUrl &&
          /(?:3030|flagged|moderation)/i.test(generated.error)
        ) {
          // A benign portrait can still trip output moderation after the
          // model begins rendering. Repeating the same private photograph
          // often reproduces the rejection. Recover with an anonymized
          // pixel-character reference built from the already validated
          // analysis, retaining identity colours and geometry without
          // sending the original portrait again.
          generationReferenceDataUrl =
            (await buildProceduralGenerationReference(features, faceStyle)) ??
            generationReferenceDataUrl;
        }
        if (!generated.retryable) {
          // 사진 크기/형식 문제는 재시도해도 동일하므로 즉시 fallback
          break;
        }
        const retryAfterMs = generated.retryAfterMs;
        if (retryAfterMs && retryAfterMs <= 30_000) {
          await new Promise((resolve) =>
            setTimeout(resolve, retryAfterMs + 250),
          );
        }
        if (
          configuredTier === "quality" &&
          modelTier === "quality" &&
          generated.provider !== "workers_ai" &&
          generated.capacityConsumed &&
          attempt === 0
        ) {
          // Moderation/transient provider failures returned no image to
          // inspect. Give 9B one new seed before the existing balanced
          // recovery. Structural post-process failures still go directly to
          // 4B because repeating 9B tends to reproduce the same layout.
          attemptPlan.splice(attempt + 1, 0, "quality");
        }
        continue;
      }
      spent +=
        generated.neuronsSpent ??
        imageGenerationNeurons(
          env,
          generated.inputTiles,
          generated.outputTiles,
          modelTier,
        );
      generationInputDiagnostics = generated.inputDiagnostics;
      const generatedMode = generated.mode ?? mode;
      const processed = await postprocessGeneratedSheet(
        generated.imageBytes,
        attempt,
        generatedMode,
        faceStyle,
        skinPlan,
      );
      if (processed.atlasBase64 && processed.atlas) {
        let candidateAtlas = processed.atlas;
        let candidateBase64 = processed.atlasBase64;
        if (
          env.HEAD_CANDIDATE_SELECTION_ENABLED === "true" &&
          faceIdentityCrop &&
          processed.generatedFacePreserved
        ) {
          const generatedCandidate = await headCandidate(
            "generated",
            "generated",
            processed.atlas,
            faceStyle,
            true,
            undefined,
            skinPlan.facePixelPlan,
            skinPlan.hairPlan,
            skinPlan,
          );
          const plannedCandidates = await Promise.all(
            buildValidFacePlanCandidateAtlases(processed.atlas, renderAnalysis, faceStyle, skinPlan.hairPlan, skinPlan)
              .map(({ plan, atlas }, index) => headCandidate(
                `face-plan-${plan.variantId}`,
                index === 0 ? "deterministic" : "deterministic_variant",
                atlas,
                faceStyle,
                true,
                plan.variantId,
                plan,
                skinPlan.hairPlan,
                skinPlan,
              )),
          );
          const selection = await selectBoundedHeadCandidates(
            env,
            renderAnalysis,
            faceIdentityCrop,
            upperBodyDetailCrop ?? undefined,
            [generatedCandidate, ...plannedCandidates],
          );
          spent += selection.neuronsSpent;
          const selected = selection.selected;
          if (selected) {
            candidateAtlas = selected.atlas;
            candidateBase64 = bytesToBase64(await encodePng(candidateAtlas));
          }
          if (selection.comparisons.length > 0 || selection.admissibility.some((item) => !item.admissibility.admissible)) {
            await env.MCSKIN_KV.put(
              "diagnostic:last-head-candidate-selection",
              JSON.stringify({
                at: new Date().toISOString(),
                attempt: attempt + 1,
                candidates: [generatedCandidate, ...plannedCandidates].map((candidate) => ({
                  id: candidate.id,
                  kind: candidate.kind,
                  structuralValidity: candidate.structuralValidity,
                  admissibility: selection.admissibility.find((item) => item.candidate === candidate.id)?.admissibility,
                  facePlanVariant: candidate.facePlanVariant,
                })),
                comparisons: selection.comparisons,
                selected: selected.id,
                failures: selection.failures,
              }),
              { expirationTtl: 60 * 60 * 48 },
            ).catch(() => undefined);
          } else if (selection.failures.length > 0) {
            await env.MCSKIN_KV.put(
              "diagnostic:last-head-candidate-selection-failure",
              JSON.stringify({
                at: new Date().toISOString(),
                attempt: attempt + 1,
                details: selection.failures,
              }),
              { expirationTtl: 60 * 60 * 48 },
            ).catch(() => undefined);
          }
        }
        if (correctionBaseAtlas && correctionRegions.length > 0) {
          const merged = mergeTargetedAtlas(
            correctionBaseAtlas,
            candidateAtlas,
            correctionRegions,
          );
          applyUvMask(merged.atlas);
          const mergedFinal = validateFinalAtlas(merged.atlas);
          const mergedCraft = validateAtlasCraft(merged.atlas, faceStyle, skinPlan.facePixelPlan, skinPlan.hairPlan, skinPlan);
          if (
            !mergedFinal.ok ||
            !mergedCraft.ok ||
            merged.plan.targets.length === 0
          ) {
            await env.MCSKIN_KV.put(
              "diagnostic:last-targeted-correction-failure",
              JSON.stringify({
                at: new Date().toISOString(),
                attempt: attempt + 1,
                targets: correctionRegions,
                unresolved: merged.plan.unresolvedRegions,
                problems: [...mergedFinal.problems, ...mergedCraft.problems],
              }),
              { expirationTtl: 60 * 60 * 48 },
            ).catch(() => undefined);
            continue;
          }
          let acceptCorrection = true;
          let correctionGate: HeadPairwiseGateResult | undefined;
          if (env.HEAD_CANDIDATE_SELECTION_ENABLED === "true" && faceIdentityCrop) {
            const before = await headCandidate("before-correction", "generated", correctionBaseAtlas, faceStyle, true, undefined, skinPlan.facePixelPlan, skinPlan.hairPlan, skinPlan);
            const after = await headCandidate("after-correction", "corrected", merged.atlas, faceStyle, true, undefined, skinPlan.facePixelPlan, skinPlan.hairPlan, skinPlan);
            correctionGate = await runProductionHeadPairwise(
              env, renderAnalysis, faceIdentityCrop, upperBodyDetailCrop ?? undefined,
              before, after, "correction_guard",
            );
            spent += correctionGate.neuronsSpent;
            acceptCorrection = correctionGate.pairwiseExecuted &&
              correctionGate.result.ok &&
              shouldAcceptIdentityCorrection(correctionGate.result.review);
          }
          candidateAtlas = acceptCorrection ? merged.atlas : correctionBaseAtlas;
          candidateBase64 = bytesToBase64(await encodePng(candidateAtlas));
          await env.MCSKIN_KV.put(
            "diagnostic:last-targeted-correction",
            JSON.stringify({
              at: new Date().toISOString(),
              attempt: attempt + 1,
              mode: acceptCorrection ? "targeted_uv_merge" : "pairwise_rollback",
              accepted: acceptCorrection,
              pairwise: pairwiseGateDiagnostic(correctionGate),
              targets: merged.plan.targets.map(
                (target) => `${target.part}.${target.layer}.${target.face}`,
              ),
              unresolved: merged.plan.unresolvedRegions,
            }),
            { expirationTtl: 60 * 60 * 48 },
          ).catch(() => undefined);
        }
        const renderedViews = renderSkinViews(candidateAtlas);
        const renderedInspection = inspectRenderedSkin(renderedViews);
        if (!renderedInspection.ok) {
          correctionPrompt = renderedInspection.problems.join("; ");
          await env.MCSKIN_KV.put(
            "diagnostic:last-render-inspection-failure",
            JSON.stringify({
              at: new Date().toISOString(),
              attempt: attempt + 1,
              problems: renderedInspection.problems,
            }),
            { expirationTtl: 60 * 60 * 48 },
          ).catch(() => undefined);
          continue;
        }

        if (env.IMAGE_CRITIQUE_ENABLED === "true") {
          const montage = buildSkinViewMontage(renderedViews);
          const montageDataUrl = `data:image/png;base64,${bytesToBase64(
            await encodePng(montage),
          )}`;
          const critique = await runSkinCritique(
            env,
            renderAnalysis,
            critiqueReferenceDataUrls,
            montageDataUrl,
            skinPlan,
            candidateAtlas,
            faceIdentityCrop ?? undefined,
          );
          spent += critique.neuronsSpent;
          if (!critique.ok) {
            if (critique.quotaExceeded) {
              providerQuotaExhausted = true;
              // The candidate has already passed PNG, UV, craft and rendered
              // six-view validation. A quota-only critique failure is not
              // evidence that the candidate is bad, so preserve it instead
              // of discarding it and invoking another expensive generation.
              skinPngBase64 = candidateBase64;
              generationMode = "image";
              generationProvider = generated.provider;
              generationModel = generated.model;
              qualityReport = { craftMetrics: measureAtlasCraft(candidateAtlas) };
            }
            correctionPrompt =
              "Reinforce the ranked canonical identity, exact face/hair silhouette, outfit color blocks, connected side/back surfaces and deliberate outer-layer details.";
            await env.MCSKIN_KV.put(
              "diagnostic:last-critique-failure",
              JSON.stringify({
                at: new Date().toISOString(),
                attempt: attempt + 1,
                detail: critique.detail.slice(0, 1500),
              }),
              { expirationTtl: 60 * 60 * 48 },
            ).catch(() => undefined);
            if (skinPngBase64 !== null) break;
            continue;
          }
          if (!critique.approved) {
            fallbackReason = "visual_critique_rejected";
            correctionPrompt =
              critique.correctionPrompt ||
              "Improve the highest-priority likeness cues and cross-view consistency without changing correct details.";
            const actionableDefects = critique.critique.defects.filter(
              (defect) => isActionableCritiqueDefect(critique.critique, defect),
            );
            correctionRegions = [
              ...new Set(
                actionableDefects.flatMap((defect) => defect.targetRegions),
              ),
            ];
            correctionBaseAtlas =
              correctionRegions.length > 0 ? candidateAtlas : null;
            await env.MCSKIN_KV.put(
              "diagnostic:last-critique-rejection",
              JSON.stringify({
                at: new Date().toISOString(),
                attempt: attempt + 1,
                scores: {
                  identity: critique.critique.identityScore,
                  faceHair: critique.critique.faceHairScore,
                  outfit: critique.critique.outfitScore,
                  consistency: critique.critique.consistencyScore,
                  layer: critique.critique.layerScore,
                },
                p5IdentityChecks: critique.critique.p5IdentityChecks,
                defects: critique.critique.defects,
              }),
              { expirationTtl: 60 * 60 * 48 },
            ).catch(() => undefined);
            if (
              configuredTier === "quality" &&
              generated.provider === "workers_ai" &&
              modelTier === "balanced" &&
              attempt === attemptPlan.length - 1 &&
              attemptPlan.length < 3 &&
              correctionRegions.length > 0
            ) {
              // A moderated 9B call can consume the first quality slot before
              // producing any candidate. If the anonymous 4B recovery then
              // reaches a valid atlas but fails visual critique, retain its
              // verified base and allow one inexpensive, region-bounded 4B
              // correction instead of discarding all generated detail. The
              // procedural identity reference remains active, so the private
              // source photo is not sent again.
              attemptPlan.push("balanced");
            }
            continue;
          }
          qualityReport = {
            scores: {
              identity: critique.critique.identityScore,
              faceHair: critique.critique.faceHairScore,
              outfit: critique.critique.outfitScore,
              consistency: critique.critique.consistencyScore,
              layer: critique.critique.layerScore,
            },
            p5IdentityChecks: critique.critique.p5IdentityChecks,
            craftMetrics: measureAtlasCraft(candidateAtlas),
          };
        }
        skinPngBase64 = candidateBase64;
        generationMode = "image";
        generationProvider = generated.provider;
        generationModel = generated.model;
        qualityReport ??= { craftMetrics: measureAtlasCraft(candidateAtlas) };
      } else if (processed.failure) {
        fallbackReason = "generated_atlas_invalid";
        await env.MCSKIN_KV.put(
          "diagnostic:last-image-postprocess-failure",
          JSON.stringify({
            at: new Date().toISOString(),
            attempt: attempt + 1,
            mode: generatedMode,
            detail: processed.failure.slice(0, 1500),
          }),
          { expirationTtl: 60 * 60 * 48 },
        ).catch(() => undefined);
      }
    }
  }

  if (skinPngBase64 === null && freeImage) {
    return fail(providerQuotaExhausted ? 429 : 503, "이미지 생성을 완료하지 못했어요. 잠시 후 다시 시도해 주세요.",
      providerQuotaExhausted ? "quota_exceeded" : "provider_unavailable", spent);
  }
  if (skinPngBase64 === null) {
    let proceduralAtlas = buildProceduralFallbackAtlas(features, faceStyle, skinPlan);
    if (
      proceduralAtlas &&
      env.HEAD_CANDIDATE_SELECTION_ENABLED === "true" &&
      faceIdentityCrop
    ) {
      const plannedAtlases = buildValidFacePlanCandidateAtlases(proceduralAtlas, renderAnalysis, faceStyle, skinPlan.hairPlan, skinPlan);
      if (plannedAtlases.length > 0) {
        const composedCandidate = await headCandidate("procedural-compose", "deterministic", proceduralAtlas, faceStyle, true, undefined, skinPlan.facePixelPlan, skinPlan.hairPlan, skinPlan);
        const plannedCandidates = await Promise.all(
          plannedAtlases.map(({ plan, atlas }) => headCandidate(
            `face-plan-${plan.variantId}`,
            "deterministic_variant",
            atlas,
            faceStyle,
            true,
            plan.variantId,
            plan,
            skinPlan.hairPlan,
            skinPlan,
          )),
        );
        const selection = await selectBoundedHeadCandidates(
          env,
          renderAnalysis,
          faceIdentityCrop,
          upperBodyDetailCrop ?? undefined,
          [composedCandidate, ...plannedCandidates],
        );
        spent += selection.neuronsSpent;
        const selected = selection.selected;
        if (selected) {
          proceduralAtlas = selected.atlas;
        }
        if (selection.comparisons.length > 0 || selection.admissibility.some((item) => !item.admissibility.admissible)) {
          await env.MCSKIN_KV.put(
            "diagnostic:last-head-candidate-selection",
            JSON.stringify({
              at: new Date().toISOString(),
              path: "procedural_fallback",
              candidates: [composedCandidate, ...plannedCandidates].map((candidate) => ({
                id: candidate.id,
                kind: candidate.kind,
                structuralValidity: candidate.structuralValidity,
                admissibility: selection.admissibility.find((item) => item.candidate === candidate.id)?.admissibility,
                facePlanVariant: candidate.facePlanVariant,
              })),
              comparisons: selection.comparisons,
              selected: selected.id,
              failures: selection.failures,
            }),
            { expirationTtl: 60 * 60 * 48 },
          ).catch(() => undefined);
        }
      }
    }
    if (
      proceduralAtlas &&
      env.IMAGE_CRITIQUE_ENABLED === "true" &&
      !providerQuotaExhausted
    ) {
      const renderedViews = renderSkinViews(proceduralAtlas);
      const renderedInspection = inspectRenderedSkin(renderedViews);
      if (renderedInspection.ok) {
        const montage = buildSkinViewMontage(renderedViews);
        const montageDataUrl = `data:image/png;base64,${bytesToBase64(
          await encodePng(montage),
        )}`;
        const critique = await runSkinCritique(
          env,
          renderAnalysis,
          critiqueReferenceDataUrls,
          montageDataUrl,
          skinPlan,
          proceduralAtlas,
          faceIdentityCrop ?? undefined,
        );
        spent += critique.neuronsSpent;
        if (!critique.ok) {
          if (critique.quotaExceeded) providerQuotaExhausted = true;
          await env.MCSKIN_KV.put(
            "diagnostic:last-procedural-critique-failure",
            JSON.stringify({
              at: new Date().toISOString(),
              detail: critique.detail.slice(0, 1500),
            }),
            { expirationTtl: 60 * 60 * 48 },
          ).catch(() => undefined);
        } else if (!critique.approved) {
          fallbackReason = "procedural_visual_critique_rejected";
          const criticalIdentityMisses = findCriticalIdentityMisses(
            renderAnalysis,
            critique.critique,
          );
          if (criticalIdentityMisses.length > 0) {
            proceduralHardRejected = true;
            fallbackReason = "procedural_p5_identity_rejected";
          }
          const correction = applyProceduralCritiqueCorrections(
            renderAnalysis,
            faceStyle,
            critique.critique,
          );
          await env.MCSKIN_KV.put(
            "diagnostic:last-procedural-critique-rejection",
            JSON.stringify({
              at: new Date().toISOString(),
              scores: {
                identity: critique.critique.identityScore,
                faceHair: critique.critique.faceHairScore,
                outfit: critique.critique.outfitScore,
                consistency: critique.critique.consistencyScore,
                layer: critique.critique.layerScore,
              },
              p5IdentityChecks: critique.critique.p5IdentityChecks,
              defects: critique.critique.defects,
              applied: correction.applied,
              criticalIdentityMisses,
            }),
            { expirationTtl: 60 * 60 * 48 },
          ).catch(() => undefined);
          if (correction.applied.length > 0) {
            const correctedAtlas = buildProceduralFallbackAtlas(
              features,
              correction.style,
              skinPlan,
            );
            if (correctedAtlas) {
              const correctedInspection = inspectRenderedSkin(
                renderSkinViews(correctedAtlas),
              );
              if (correctedInspection.ok) {
                let acceptCorrection = true;
                let pairwiseGate: HeadPairwiseGateResult | undefined;
                if (env.HEAD_CANDIDATE_SELECTION_ENABLED === "true" && faceIdentityCrop) {
                  const before = await headCandidate("procedural-before", "deterministic", proceduralAtlas, faceStyle, true, undefined, skinPlan.facePixelPlan, skinPlan.hairPlan, skinPlan);
                  const after = await headCandidate("procedural-after", "corrected", correctedAtlas, faceStyle, true, undefined, skinPlan.facePixelPlan, skinPlan.hairPlan, skinPlan);
                  pairwiseGate = await runProductionHeadPairwise(
                    env, renderAnalysis, faceIdentityCrop, upperBodyDetailCrop ?? undefined,
                    before, after, "correction_guard",
                  );
                  spent += pairwiseGate.neuronsSpent;
                  acceptCorrection = pairwiseGate.pairwiseExecuted &&
                    pairwiseGate.result.ok &&
                    shouldAcceptIdentityCorrection(pairwiseGate.result.review);
                }
                if (acceptCorrection) proceduralAtlas = correctedAtlas;
                await env.MCSKIN_KV.put(
                  "diagnostic:last-procedural-correction",
                  JSON.stringify({
                    at: new Date().toISOString(),
                    mode: acceptCorrection ? "analysis_grounded_style_reinforcement" : "pairwise_rollback",
                    accepted: acceptCorrection,
                    pairwise: pairwiseGateDiagnostic(pairwiseGate),
                    applied: correction.applied,
                  }),
                  { expirationTtl: 60 * 60 * 48 },
                ).catch(() => undefined);
              } else {
                await env.MCSKIN_KV.put(
                  "diagnostic:last-procedural-correction-failure",
                  JSON.stringify({
                    at: new Date().toISOString(),
                    problems: correctedInspection.problems,
                    applied: correction.applied,
                  }),
                  { expirationTtl: 60 * 60 * 48 },
                ).catch(() => undefined);
              }
            }
          }
        } else {
          qualityReport = {
            scores: {
              identity: critique.critique.identityScore,
              faceHair: critique.critique.faceHairScore,
              outfit: critique.critique.outfitScore,
              consistency: critique.critique.consistencyScore,
              layer: critique.critique.layerScore,
            },
            p5IdentityChecks: critique.critique.p5IdentityChecks,
            craftMetrics: measureAtlasCraft(proceduralAtlas),
          };
        }
      }
    }
    skinPngBase64 = proceduralAtlas
      ? proceduralHardRejected
        ? null
        : bytesToBase64(await encodePng(proceduralAtlas))
      : proceduralHardRejected
        ? null
        : await buildProceduralFallbackPng(features, faceStyle, skinPlan);
    if (proceduralAtlas) {
      qualityReport ??= { craftMetrics: measureAtlasCraft(proceduralAtlas) };
    }
  }

  if (!skinPngBase64) {
    if (baseline.success) return { ...baseline, neuronsSpent: spent };
    // `ok: true` without the promised PNG makes callers attempt to decode an
    // absent value and hides the actual renderer failure behind a base64
    // error. Keep the response contract strict: a successful generation
    // always contains a validated 64x64 atlas.
    await env.MCSKIN_KV.put(
      "diagnostic:last-generation-path",
      JSON.stringify({
        at: new Date().toISOString(),
        generationMode,
        provider: generationProvider ?? "deterministic_renderer",
        imageModel: generationModel ?? null,
        attemptedImageModels,
        fallbackReason,
        scores: qualityReport?.scores ?? null,
        p5IdentityChecks: qualityReport?.p5IdentityChecks ?? null,
        craftMetrics: qualityReport?.craftMetrics ?? null,
        generationInputDiagnostics: generationInputDiagnostics ?? null,
        identityCropDiagnostics: identityCrops?.diagnostics ?? null,
        facePlanSource: skinPlan.facePixelPlan.source,
        rejected: true,
      }),
      { expirationTtl: 60 * 60 * 48 },
    ).catch(() => undefined);
    return {
      status: 500,
      body: {
        ok: false,
        quality: analysis.quality,
        features,
        analysis: summary,
        generationMode,
        fallbackReason,
        error: "Unable to construct a valid Minecraft skin atlas.",
        errorCode: "SKIN_RENDER_FAILED",
      },
      neuronsSpent: spent,
      success: false,
      ...(providerQuotaExhausted ? { providerQuotaExhausted: true } : {}),
    };
  }

  await env.MCSKIN_KV.put(
    "diagnostic:last-generation-path",
    JSON.stringify({
      at: new Date().toISOString(),
      generationMode,
      provider: generationProvider ?? "deterministic_renderer",
      imageModel: generationModel ?? null,
      attemptedImageModels,
      fallbackReason: generationMode === "procedural_fallback" ? fallbackReason : null,
      scores: qualityReport?.scores ?? null,
      p5IdentityChecks: qualityReport?.p5IdentityChecks ?? null,
      craftMetrics: qualityReport?.craftMetrics ?? null,
      generationInputDiagnostics: generationInputDiagnostics ?? null,
      identityCropDiagnostics: identityCrops?.diagnostics ?? null,
      facePlanSource: skinPlan.facePixelPlan.source,
    }),
    { expirationTtl: 60 * 60 * 48 },
  ).catch(() => undefined);

  return {
    status: 200,
    body: {
      ok: true,
      quality: analysis.quality,
      features,
      analysis: summary,
      ...(skinPngBase64 ? { skinPngBase64 } : {}),
      generationMode,
      ...(generationProvider ? { generationProvider } : {}),
      ...(generationModel ? { generationModel } : {}),
      ...(generationMode === "procedural_fallback" ? { fallbackReason } : {}),
      ...(qualityReport ? { qualityReport } : {}),
    },
    neuronsSpent: spent,
    success: true,
    ...(providerQuotaExhausted ? { providerQuotaExhausted: true } : {}),
  };
  } catch {
    if (freeImage) return fail(503, "이미지 생성을 완료하지 못했어요. 잠시 후 다시 시도해 주세요.", "provider_unavailable", spent);
    return { ...baseline, neuronsSpent: spent };
  }
}

export interface IdentityCropSet {
  faceDataUrl: string;
  headDataUrl: string;
  diagnostics: {
    cropMode: "subject_aware" | "face_fallback" | "center_fallback";
    subjectBox: PortraitRegion["subjectBox"] | null;
    faceBox: PortraitRegion["faceBox"] | null;
    headBox: PortraitRegion["headBox"] | null;
    sourceDimensions: { width: number; height: number };
    faceCropDimensions: { width: number; height: number };
    headCropDimensions: { width: number; height: number };
    faceCoverageRatio: number;
    faceCropLateralGuard: {
      applied: boolean;
      reason: "expanded_face_below_head_height_floor" | "expanded_face_meets_head_height_floor" | "head_or_source_clamp_prevented_expansion" | "localized_head_unavailable";
      /** Face-crop width divided by localized head height, both in source pixels. */
      originalExpandedWidthRatio: number | null;
      guardedWidthRatio: number | null;
    };
    desiredExpandedHeadBox: PortraitRegion["headBox"] | null;
    finalFaceBox: PortraitRegion["faceBox"] | null;
    finalHeadBox: PortraitRegion["headBox"] | null;
    margins: CropMargins | null;
    requestedMargins: CropMargins | null;
    anchor: { x: number; y: number } | null;
    headOccupancyRatio: number | null;
    estimatedCoverage: number | null;
    coverage: HeadCropCoverage | null;
    aspectRatioAdjusted: boolean;
    predictedRisk: HeadCropRisk | null;
    sourceClipping: CropDirections;
    cropClipping: CropDirections;
    sourceBoundaryAdjustments: HeadCropBoundaryAdjustments | null;
    quality: IdentityCropQuality;
    clippingRisk: boolean;
    crownClipped: boolean;
    leftHairClipped: boolean;
    rightHairClipped: boolean;
    chinClipped: boolean;
    leftEarClipped: boolean;
    rightEarClipped: boolean;
    fallbackReason: string | null;
    /** Backward-compatible aliases retained for evaluation consumers. */
    original: { width: number; height: number };
    face: { width: number; height: number };
    head: { width: number; height: number };
  };
}

export type FaceGeometryCropEligibility =
  | { status: "eligible"; reason: "localized_face_retained" }
  | { status: "coverage_unknown"; reason: "localized_face_unavailable" }
  | { status: "ineligible"; reason: "face_resolution_inadequate" | "localized_face_clipped" };

/** Input eligibility, not a judgment on unobserved provider geometry. Hair/head
 * clipping is deliberately separate: a cropped crown need not clip the face. */
export function faceGeometryCropEligibility(d: IdentityCropSet["diagnostics"]): FaceGeometryCropEligibility {
  if (!d.quality.faceResolutionAdequate || !d.quality.usableForFaceGeometry) {
    return { status: "ineligible", reason: "face_resolution_inadequate" };
  }
  const face = d.faceBox;
  const crop = d.finalFaceBox;
  if (d.cropMode === "center_fallback" || !face || !crop) {
    return { status: "coverage_unknown", reason: "localized_face_unavailable" };
  }
  if (crop.left > face.left || crop.top > face.top || crop.right < face.right || crop.bottom < face.bottom) {
    return { status: "ineligible", reason: "localized_face_clipped" };
  }
  return { status: "eligible", reason: "localized_face_retained" };
}

interface PixelCropBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ResolvedIdentityBounds {
  face: PixelCropBounds;
  head: PixelCropBounds;
  faceCoverageRatio: number;
  faceCropLateralGuard: IdentityCropSet["diagnostics"]["faceCropLateralGuard"];
  clippingRisk: boolean;
  crownClipped: boolean;
  leftHairClipped: boolean;
  rightHairClipped: boolean;
  chinClipped: boolean;
  leftEarClipped: boolean;
  rightEarClipped: boolean;
  adaptivePlan: AdaptiveHeadCropPlan | null;
}

async function encodeBoundedCrop(
  source: RawImage,
  bounds: { x: number; y: number; width: number; height: number },
  maximumEdge = 512,
): Promise<{ dataUrl: string; width: number; height: number } | null> {
  const scale = Math.min(1, maximumEdge / bounds.width, maximumEdge / bounds.height);
  const outputWidth = Math.max(32, Math.round(bounds.width * scale));
  const outputHeight = Math.max(48, Math.round(bounds.height * scale));
  const rgba = new Uint8Array(outputWidth * outputHeight * 4);
  for (let y = 0; y < outputHeight; y++) {
    const sourceY = Math.min(source.height - 1, bounds.y + Math.floor(((y + 0.5) * bounds.height) / outputHeight));
    for (let x = 0; x < outputWidth; x++) {
      const sourceX = Math.min(source.width - 1, bounds.x + Math.floor(((x + 0.5) * bounds.width) / outputWidth));
      const sourceOffset = (sourceY * source.width + sourceX) * 4;
      rgba.set(source.rgba.subarray(sourceOffset, sourceOffset + 4), (y * outputWidth + x) * 4);
    }
  }
  const encoded = await encodePng({ width: outputWidth, height: outputHeight, rgba });
  const dataUrl = `data:image/png;base64,${bytesToBase64(encoded)}`;
  return dataUrl.length <= MAX_IMAGE_CHARS ? { dataUrl, width: outputWidth, height: outputHeight } : null;
}

function expandedBox(
  box: PortraitRegion["faceBox"],
  horizontal: number,
  top: number,
  bottom: number,
): PortraitRegion["faceBox"] {
  const width = box.right - box.left;
  const height = box.bottom - box.top;
  return {
    left: box.left - width * horizontal,
    top: box.top - height * top,
    right: box.right + width * horizontal,
    bottom: box.bottom + height * bottom,
  };
}

function clampedBox(
  box: PortraitRegion["faceBox"],
  limit?: PortraitRegion["subjectBox"],
): PortraitRegion["faceBox"] {
  return {
    left: Math.max(0, limit?.left ?? 0, box.left),
    top: Math.max(0, limit?.top ?? 0, box.top),
    right: Math.min(1, limit?.right ?? 1, box.right),
    bottom: Math.min(1, limit?.bottom ?? 1, box.bottom),
  };
}

function toPixelBounds(
  box: PortraitRegion["faceBox"],
  source: RawImage,
): PixelCropBounds {
  const left = Math.max(0, Math.floor(box.left * source.width));
  const top = Math.max(0, Math.floor(box.top * source.height));
  const right = Math.min(source.width, Math.ceil(box.right * source.width));
  const bottom = Math.min(source.height, Math.ceil(box.bottom * source.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * A localized head can be vertically credible while its lateral coordinates
 * collapse toward the central face. Keep the existing face expansion unless
 * it is narrower than the conservative lower bound observed for a head in
 * source-pixel space. Only horizontal bounds change; the adaptive head/source
 * box remains the hard limit.
 */
function guardFaceCropLateralBounds(
  source: RawImage,
  expandedFace: PortraitRegion["faceBox"],
  headBox: PortraitRegion["headBox"],
  limit: PortraitRegion["headBox"],
): { box: PortraitRegion["faceBox"]; diagnostic: IdentityCropSet["diagnostics"]["faceCropLateralGuard"] } {
  const headHeightPixels = (headBox.bottom - headBox.top) * source.height;
  const expandedWidthPixels = (expandedFace.right - expandedFace.left) * source.width;
  const minimumLateralWidthPixels = headHeightPixels * 0.65;
  const originalExpandedWidthRatio = expandedWidthPixels / headHeightPixels;
  if (expandedWidthPixels >= minimumLateralWidthPixels) {
    return { box: expandedFace, diagnostic: {
      applied: false,
      reason: "expanded_face_meets_head_height_floor",
      originalExpandedWidthRatio,
      guardedWidthRatio: originalExpandedWidthRatio,
    } };
  }
  const headCenterX = (headBox.left + headBox.right) / 2;
  const halfWidth = minimumLateralWidthPixels / source.width / 2;
  const guarded = clampedBox({
    left: Math.min(expandedFace.left, headCenterX - halfWidth),
    top: expandedFace.top,
    right: Math.max(expandedFace.right, headCenterX + halfWidth),
    bottom: expandedFace.bottom,
  }, limit);
  const guardedWidthPixels = (guarded.right - guarded.left) * source.width;
  const applied = guardedWidthPixels > expandedWidthPixels + 0.5;
  return { box: applied ? guarded : expandedFace, diagnostic: {
    applied,
    reason: applied ? "expanded_face_below_head_height_floor" : "head_or_source_clamp_prevented_expansion",
    originalExpandedWidthRatio,
    guardedWidthRatio: (applied ? guardedWidthPixels : expandedWidthPixels) / headHeightPixels,
  } };
}

function detectedIdentityBounds(
  source: RawImage,
  portraitRegion: PortraitRegion | null | undefined,
  context: AdaptiveHeadCropContext,
): { ok: true; bounds: ResolvedIdentityBounds; region: PortraitRegion; mode: "subject_aware" | "face_fallback"; recoveryReason: string | null } | { ok: false; reason: string } {
  const validation = validatePortraitRegion(portraitRegion);
  const recoveredRegion = validation.ok ? null : conservativeFaceHeadFallback(portraitRegion);
  const region = validation.ok ? validation.region : recoveredRegion;
  if (!region) return validation.ok ? { ok: false, reason: "portrait_region_missing" } : validation;
  if (region.confidence < 0.6) return { ok: false, reason: "localization_confidence_below_0.6" };
  const rawFace = toPixelBounds(region.faceBox, source);
  const rawHead = toPixelBounds(region.headBox, source);
  if (rawFace.width < 36 || rawFace.height < 44) return { ok: false, reason: "localized_face_resolution_too_small" };
  if (rawHead.width < 48 || rawHead.height < 56) return { ok: false, reason: "localized_head_resolution_too_small" };

  const adaptivePlan = planAdaptiveHeadCrop(
    { width: source.width, height: source.height },
    region,
    context,
  );
  const expandedHead = adaptivePlan.cropBox;
  const expandedFace = clampedBox(expandedBox(region.faceBox, 0.2, 0.22, 0.2), expandedHead);
  const lateralGuard = guardFaceCropLateralBounds(source, expandedFace, region.headBox, expandedHead);
  const face = toPixelBounds(lateralGuard.box, source);
  const head = toPixelBounds(expandedHead, source);
  if (face.width < rawFace.width || face.height < rawFace.height || head.width < rawHead.width || head.height < rawHead.height) {
    return { ok: false, reason: "expanded_bounds_clipped_subject" };
  }
  const rawFaceArea = rawFace.width * rawFace.height;
  const faceCropArea = Math.max(1, face.width * face.height);
  const faceCoverageRatio = rawFaceArea / faceCropArea;
  if (faceCoverageRatio < 0.22) return { ok: false, reason: "face_crop_margin_excessive" };
  const sourceClipping = adaptivePlan.quality.sourceClipping;
  const cropClipping = adaptivePlan.quality.cropClipping;
  const crownClipped = sourceClipping.top || cropClipping.top;
  const leftHairClipped = sourceClipping.left || cropClipping.left;
  const rightHairClipped = sourceClipping.right || cropClipping.right;
  const chinClipped = sourceClipping.bottom || cropClipping.bottom || region.faceBox.bottom >= 0.995;
  const leftEarClipped = leftHairClipped || region.faceBox.left <= region.headBox.left + 0.01;
  const rightEarClipped = rightHairClipped || region.faceBox.right >= region.headBox.right - 0.01;
  const clippingRisk = crownClipped || leftHairClipped || rightHairClipped || chinClipped || leftEarClipped || rightEarClipped;
  return {
    ok: true,
    bounds: { face, head, faceCoverageRatio, faceCropLateralGuard: lateralGuard.diagnostic, clippingRisk, crownClipped, leftHairClipped, rightHairClipped, chinClipped, leftEarClipped, rightEarClipped, adaptivePlan },
    region,
    mode: validation.ok ? "subject_aware" : "face_fallback",
    recoveryReason: validation.ok ? null : validation.reason,
  };
}

function heuristicIdentityBounds(source: RawImage, context: AdaptiveHeadCropContext): ResolvedIdentityBounds | null {
  const tallPortrait = source.height > source.width * 1.15;
  if (!tallPortrait && Math.max(source.width, source.height) < 320) return null;
  const expandedPortraitFallback = tallPortrait && (
    context.hairVolume === "full" || context.hairTexture === "curly" ||
    context.hairTexture === "coily" || context.headCovering
  );
  const headWidthRatio = expandedPortraitFallback ? 0.96 : 0.82;
  const headWidth = Math.max(32, Math.round(source.width * headWidthRatio));
  const faceAnchorWidth = Math.max(32, Math.round(source.width * 0.82));
  const headHeight = Math.max(48, Math.round(source.height * (tallPortrait ? 0.56 : 0.92)));
  const asymmetryOffset = expandedPortraitFallback
    ? context.sideHairAsymmetry === "left" ? -source.width * 0.02
      : context.sideHairAsymmetry === "right" ? source.width * 0.02 : 0
    : 0;
  const head = {
    x: Math.max(0, Math.min(source.width - headWidth, Math.floor((source.width - headWidth) / 2 + asymmetryOffset))),
    y: 0,
    width: Math.min(source.width, headWidth),
    height: Math.min(source.height, headHeight),
  };
  // Tight-face resolution is independent from the wide-head safety margin.
  const faceWidth = Math.max(32, Math.round(faceAnchorWidth * 0.7));
  const faceHeight = Math.max(48, Math.min(source.height, Math.round(head.height * 0.76)));
  const face = {
    x: Math.max(0, Math.floor((source.width - faceWidth) / 2)),
    y: Math.max(0, Math.min(source.height - faceHeight, head.y + Math.round(head.height * 0.08))),
    width: Math.min(source.width, faceWidth),
    height: Math.min(source.height, faceHeight),
  };
  return {
    face,
    head,
    faceCoverageRatio: (face.width * face.height) / Math.max(1, head.width * head.height),
    faceCropLateralGuard: {
      applied: false,
      reason: "localized_head_unavailable",
      originalExpandedWidthRatio: null,
      guardedWidthRatio: null,
    },
    clippingRisk: head.y === 0,
    // Without a localized head boundary, touching the source edge is unknown,
    // not proof that either the source or this crop cut the feature. Let the
    // existing geometry pass classify visible clipping from the pixels.
    crownClipped: false,
    leftHairClipped: false,
    rightHairClipped: false,
    chinClipped: false,
    leftEarClipped: false,
    rightEarClipped: false,
    adaptivePlan: null,
  };
}

async function identityCropsFromDecoded(
  source: RawImage,
  detected: ReturnType<typeof detectedIdentityBounds>,
  context: AdaptiveHeadCropContext,
): Promise<IdentityCropSet | null> {
  const fallbackReason = detected.ok ? detected.recoveryReason : detected.reason;
  const bounds = detected.ok ? detected.bounds : heuristicIdentityBounds(source, context);
  if (!bounds) return null;
  const [head, face] = await Promise.all([
    encodeBoundedCrop(source, bounds.head),
    encodeBoundedCrop(source, bounds.face),
  ]);
  if (!head || !face) return null;
  const sourceDimensions = { width: source.width, height: source.height };
  const faceCropDimensions = { width: face.width, height: face.height };
  const headCropDimensions = { width: head.width, height: head.height };
  const adaptive = bounds.adaptivePlan;
  const fallbackBoundaryUnknown: CropDirections = bounds.adaptivePlan ? emptyCropDirections() : {
    top: bounds.head.y === 0,
    left: bounds.head.x === 0,
    right: bounds.head.x + bounds.head.width >= source.width,
    bottom: bounds.head.y + bounds.head.height >= source.height,
  };
  const fallbackSourceClipping = emptyCropDirections();
  // With no localized head box we cannot prove where hair ends. A crop edge
  // that is also the source edge is therefore source-limited, never blamed on
  // the crop. The explicit warning keeps downstream confidence conservative.
  const fallbackCropClipping = emptyCropDirections();
  const sourceClipping = adaptive?.quality.sourceClipping ?? fallbackSourceClipping;
  const cropClipping = adaptive?.quality.cropClipping ?? fallbackCropClipping;
  const fallbackQuality: IdentityCropQuality = {
    faceResolutionAdequate: face.width >= 36 && face.height >= 44,
    headCoverageAdequate: false,
    sourceClippingKnown: false,
    sourceClipping,
    cropClipping,
    usableForFaceGeometry: face.width >= 36 && face.height >= 44,
    usableForHairGeometry: true,
    warnings: ["portrait_region_unavailable", ...Object.entries(fallbackBoundaryUnknown)
      .filter(([, clipped]) => clipped)
      .map(([direction]) => `source_${direction}_extent_unknown`)],
  };
  return {
    faceDataUrl: face.dataUrl,
    headDataUrl: head.dataUrl,
    diagnostics: {
      cropMode: detected.ok ? detected.mode : "center_fallback",
      subjectBox: detected.ok ? detected.region.subjectBox : null,
      faceBox: detected.ok ? detected.region.faceBox : null,
      headBox: detected.ok ? detected.region.headBox : null,
      sourceDimensions,
      faceCropDimensions,
      headCropDimensions,
      faceCoverageRatio: bounds.faceCoverageRatio,
      faceCropLateralGuard: bounds.faceCropLateralGuard,
      desiredExpandedHeadBox: adaptive?.desiredBox ?? null,
      finalFaceBox: {
        left: bounds.face.x / source.width,
        top: bounds.face.y / source.height,
        right: (bounds.face.x + bounds.face.width) / source.width,
        bottom: (bounds.face.y + bounds.face.height) / source.height,
      },
      finalHeadBox: adaptive?.cropBox ?? {
        left: bounds.head.x / source.width,
        top: bounds.head.y / source.height,
        right: (bounds.head.x + bounds.head.width) / source.width,
        bottom: (bounds.head.y + bounds.head.height) / source.height,
      },
      margins: adaptive?.margins ?? null,
      requestedMargins: adaptive?.requestedMargins ?? null,
      anchor: adaptive?.anchor ?? null,
      headOccupancyRatio: adaptive?.diagnostics.headOccupancyRatio ?? null,
      estimatedCoverage: adaptive?.diagnostics.estimatedCoverage ?? null,
      coverage: adaptive?.diagnostics.coverage ?? null,
      aspectRatioAdjusted: adaptive?.diagnostics.aspectRatioAdjusted ?? false,
      predictedRisk: adaptive?.risk ?? null,
      sourceClipping,
      cropClipping,
      sourceBoundaryAdjustments: adaptive?.diagnostics.sourceBoundaryAdjustments ?? null,
      quality: adaptive?.quality ?? fallbackQuality,
      clippingRisk: bounds.clippingRisk,
      crownClipped: bounds.crownClipped,
      leftHairClipped: bounds.leftHairClipped,
      rightHairClipped: bounds.rightHairClipped,
      chinClipped: bounds.chinClipped,
      leftEarClipped: bounds.leftEarClipped,
      rightEarClipped: bounds.rightEarClipped,
      fallbackReason,
      original: sourceDimensions,
      face: faceCropDimensions,
      head: headCropDimensions,
    },
  };
}

/** Build detected primary-subject crops; the old centered heuristic is recovery only. */
export async function createIdentityCrops(
  imageDataUrl: string,
  portraitRegion?: PortraitRegion | null,
  context: AdaptiveHeadCropContext = {},
): Promise<IdentityCropSet | null> {
  const match = /^data:image\/(?:png|jpe?g);base64,([a-z0-9+/=\r\n]+)$/i.exec(
    imageDataUrl,
  );
  if (!match) {
    return null;
  }
  try {
    const source = await decodeImage(base64ToBytes(match[1]));
    if (source.width < 32 || source.height < 48) {
      return null;
    }

    return identityCropsFromDecoded(source, detectedIdentityBounds(source, portraitRegion, context), context);
  } catch (error) {
    console.log(
      "identity crop creation failed:",
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

/** Explicit evaluation/recovery entrypoint for controlled old-crop comparisons. */
export async function createHeuristicIdentityCrops(imageDataUrl: string): Promise<IdentityCropSet | null> {
  return createIdentityCrops(imageDataUrl, null, {});
}

/** Backward-compatible wider crop used by existing callers and tests. */
export async function createUpperBodyDetailCrop(imageDataUrl: string): Promise<string | null> {
  return (await createIdentityCrops(imageDataUrl))?.headDataUrl ?? null;
}

/**
 * Merge only the portrait properties supported by the enlarged crop. Hair
 * subgroups have separate confidence because a crop can show the crown and
 * fringe clearly while cutting off the side profile or lowest endpoint. The
 * crop cannot establish back construction, so that remains untouched.
 */
function resolvedFocusedHairEndpoint(
  detail: PortraitDetailAnalysis,
): PhotoAnalysis["renderHints"]["overallHairLength"] {
  const reported = detail.overallHairLength;
  const landmark = detail.hairEndpointLandmark;
  if (landmark === "not_visible") return reported;

  if (!detail.hairTouchesShoulder) {
    if (landmark === "scalp") return "cropped";
    if (landmark === "ear") return "ear";
    // Minecraft has no separate neck-length enum. Jaw is the conservative
    // short-hair construction and, unlike shoulder, does not invent draped
    // torso panels for curls that merely flare beside the neck.
    if (landmark === "jaw" || landmark === "neck") return "jaw";
  }
  if (detail.hairTouchesShoulder && landmark === "shoulder") {
    return "shoulder";
  }
  if (landmark === "below_shoulder") {
    return ["chest", "waist", "hip"].includes(reported) ? reported : "chest";
  }
  return reported;
}

export function applyFocusedPortraitDetail(
  analysis: PhotoAnalysis,
  detail: PortraitDetailAnalysis,
): PhotoAnalysis {
  const faceReliable = detail.faceConfidence !== "low";
  const hairReliable = detail.hairConfidence !== "low";
  const crownReliable = hairReliable && detail.crownConfidence !== "low";
  const fringeReliable = hairReliable && detail.fringeConfidence !== "low";
  const sideHairReliable = hairReliable && detail.sideHairConfidence !== "low";
  const hairEndpointReliable =
    hairReliable &&
    detail.hairEndpointConfidence !== "low" &&
    detail.hairEndpointLandmark !== "not_visible";
  const focusedHairEndpoint = resolvedFocusedHairEndpoint(detail);
  if (!faceReliable && !hairReliable) {
    return analysis;
  }

  const renderHints = { ...analysis.renderHints };
  let fallbackFeatures = analysis.fallbackFeatures;
  let observed = analysis.observed;
  let identityPrompt = analysis.identityPrompt;

  if (faceReliable) {
    Object.assign(renderHints, {
      skinUndertone: detail.skinUndertone,
      faceShape: detail.faceShape,
      eyeShape: detail.eyeShape,
      eyeSize: detail.eyeSize,
      irisLightness: detail.irisLightness,
      eyeSpacing: detail.eyeSpacing,
      eyeTilt: detail.eyeTilt,
      eyebrowShape: detail.eyebrowShape,
      noseShape: detail.noseShape,
      mouthShape: detail.mouthShape,
      mouthOpening: detail.mouthOpening,
      lipFullness: detail.lipFullness,
      lipColor: detail.lipColor,
      jawShape: detail.jawShape,
    });
    fallbackFeatures = {
      ...fallbackFeatures,
      skinTone: detail.skinTone,
      eyeColor: detail.eyeColor,
      eyebrowThickness: detail.eyebrowThickness,
    };
    const skinDescription = `${detail.skinUndertone} ${detail.skinTone} skin`;
    const eyeDescription = `${detail.eyeColor.replace("-", " ")} eyes`;
    observed = {
      ...observed,
      face: `${observed.face} Focused portrait crop confirms ${skinDescription}, ${eyeDescription}; ${detail.faceEvidence}.`.trim(),
      colorPalette: observed.colorPalette.some(
        (value) => value.toLowerCase() === skinDescription,
      )
        ? observed.colorPalette
        : [...observed.colorPalette, skinDescription],
    };
    identityPrompt =
      `${identityPrompt} Preserve the focused facial proportions, ${skinDescription}, and ${eyeDescription}: ${detail.faceEvidence}.`.trim();
  }

  if (hairReliable) {
    if (crownReliable) {
      Object.assign(renderHints, {
        hairSilhouette: detail.hairSilhouette,
        hairTexture: detail.hairTexture,
        hairVolume: detail.hairVolume,
        hairPart: detail.hairPart,
      });
    }
    if (fringeReliable) {
      Object.assign(renderHints, {
        bangs: detail.bangs,
        bangsLength: detail.bangsLength,
        bangsDensity: detail.bangsDensity,
        fringeEdge: detail.fringeEdge,
        fringeOpening: detail.fringeOpening,
      });
    }
    if (sideHairReliable) {
      Object.assign(renderHints, {
        sideHairLength:
          hairEndpointReliable &&
          !detail.hairTouchesShoulder &&
          ["scalp", "ear", "jaw", "neck"].includes(
            detail.hairEndpointLandmark,
          ) &&
          detail.sideHairLength === "shoulder"
            ? "jaw"
            : detail.sideHairLength,
        sideHairShape: detail.sideHairShape,
        sideHairAsymmetry: detail.sideHairAsymmetry,
        earExposure: detail.earExposure,
      });
    }
    if (hairEndpointReliable) {
      Object.assign(renderHints, {
        overallHairLength: focusedHairEndpoint,
      });
    }
    fallbackFeatures = {
      ...fallbackFeatures,
      hairColor: detail.hairColor,
    };
    const hairDescription = `${detail.hairColor.replace("-", " ")} hair`;
    const reliableHairGeometry = [
      crownReliable
        ? `${detail.hairVolume} ${detail.hairTexture} ${detail.hairSilhouette} crown with ${detail.hairPart} root parting`
        : null,
      fringeReliable
        ? `${detail.bangsDensity} ${detail.bangsLength} ${detail.bangs} bangs with a ${detail.fringeEdge} edge and ${detail.fringeOpening} opening`
        : null,
      sideHairReliable
        ? `${detail.sideHairLength} ${detail.sideHairShape} side hair with ${detail.sideHairAsymmetry} viewer-side asymmetry and ${detail.earExposure} ear exposure`
        : null,
      hairEndpointReliable
        ? `${focusedHairEndpoint}-length lowest substantial hair endpoint (${detail.hairEndpointEvidence})`
        : null,
    ].filter((value): value is string => value !== null);
    const allHairGeometryReliable =
      crownReliable &&
      fringeReliable &&
      sideHairReliable &&
      hairEndpointReliable;
    const focusedHairConfirmation = [
      hairDescription,
      ...reliableHairGeometry,
    ].join(", ");
    const focusedHairEvidence = allHairGeometryReliable
      ? `; ${detail.hairEvidence}`
      : "";
    observed = {
      ...observed,
      hair: `${observed.hair} Focused portrait crop confirms ${focusedHairConfirmation}${focusedHairEvidence}.`.trim(),
      colorPalette: observed.colorPalette.some(
        (value) => value.toLowerCase() === hairDescription,
      )
        ? observed.colorPalette
        : [...observed.colorPalette, hairDescription],
    };
    identityPrompt =
      `${identityPrompt} Preserve only the focused hair groups supported by the crop: ${focusedHairConfirmation}${focusedHairEvidence}.`.trim();
  }

  const clothingEvidence = detail.clothingEvidence?.trim() ?? "";
  const clothingReliable =
    detail.clothingConfidence !== undefined &&
    detail.clothingConfidence !== "low" &&
    /\b(?:graphic|badge|patch|marking|stripe|piping|trim|collar|cuff|knit|denim|athletic|texture)\b/i.test(
      clothingEvidence,
    );
  if (clothingReliable) {
    observed = {
      ...observed,
      clothing:
        `${observed.clothing} Focused upper-body crop confirms ${clothingEvidence}.`.trim(),
    };
  }

  return {
    ...analysis,
    observed,
    renderHints,
    fallbackFeatures,
    identityPrompt,
  };
}

/**
 * A focused result is allowed to resolve only the ambiguity it was designed
 * for. Geometry words are required even at high confidence, preventing a
 * generic "white shirt" crop from replacing the main analysis.
 */
export function applyFocusedNeckDetail(
  analysis: PhotoAnalysis,
  detail: NeckDetailAnalysis,
): PhotoAnalysis {
  if (
    !["none", "collar"].includes(analysis.renderHints.neckAccessory) ||
    detail.neckAccessory === "none" ||
    detail.confidence === "low" ||
    detail.neckAccessory === analysis.renderHints.neckAccessory
  ) {
    return analysis;
  }
  const evidence = detail.evidence.trim();
  const geometryByType: Record<
    Exclude<NeckDetailAnalysis["neckAccessory"], "none">,
    RegExp
  > = {
    bow: /\b(?:knot|loop|loops|wing|wings|tail|tails|bow)\b/i,
    scarf: /\b(?:wrap|wrapped|drape|draped|fold|folded|tail|tails|scarf)\b/i,
    tie: /\b(?:knot|blade|narrow|vertical|tie)\b/i,
    collar: /\b(?:collar|flap|flaps|lapel|lapels)\b/i,
  };
  if (!geometryByType[detail.neckAccessory].test(evidence)) {
    return analysis;
  }

  const labels: Record<
    Exclude<NeckDetailAnalysis["neckAccessory"], "none">,
    string
  > = {
    bow: "prominent neck bow",
    scarf: "draped neck scarf",
    tie: "narrow neck tie",
    collar: "short shirt collar",
  };
  const label = labels[detail.neckAccessory];
  return {
    ...analysis,
    observed: {
      ...analysis.observed,
      accessories:
        `${analysis.observed.accessories} Focused upper-body crop confirms a ${label}: ${evidence}.`.trim(),
    },
    renderHints: {
      ...analysis.renderHints,
      neckAccessory: detail.neckAccessory,
    },
    outfitPrompt:
      `${analysis.outfitPrompt} The dominant throat detail is a ${label}; preserve its visible construction (${evidence}) as a bold readable 64x64 identity cue.`.trim(),
  };
}

export function buildFaceStyle(
  analysis: PhotoAnalysis,
  features: Record<string, unknown>,
  hairPlan?: SkinPlan["hairPlan"],
): FaceStyle {
  const raw = analysis.fallbackFeatures as unknown as Record<string, unknown>;
  const style: FaceStyle = {
    eyeColor: String(features.eyeColor),
    glassesColor: String(features.glassesColor),
    eyebrowThickness: String(
      raw.eyebrowThickness ?? DEFAULT_FACE_STYLE.eyebrowThickness,
    ),
    expression: String(raw.expression ?? DEFAULT_FACE_STYLE.expression),
    facialHair: String(raw.facialHair ?? DEFAULT_FACE_STYLE.facialHair),
    glasses: String(raw.glasses ?? DEFAULT_FACE_STYLE.glasses),
    glassesScale: "normal",
    hairstyle: String(raw.hairstyle ?? DEFAULT_FACE_STYLE.hairstyle),
    hat: String(raw.hat ?? DEFAULT_FACE_STYLE.hat),
    skinTone: String(features.skinTone),
    hairColor: String(features.hairColor),
    hatColor: String(features.hatColor),
    hatVisor: analysis.fallbackFeatures.hatVisor,
    faceShape: analysis.renderHints.faceShape,
    eyeShape: analysis.renderHints.eyeShape,
    eyeSize: analysis.renderHints.eyeSize,
    irisLightness: analysis.renderHints.irisLightness,
    eyeSpacing: analysis.renderHints.eyeSpacing,
    eyeTilt: analysis.renderHints.eyeTilt,
    eyebrowShape: analysis.renderHints.eyebrowShape,
    noseShape: analysis.renderHints.noseShape,
    mouthShape: analysis.renderHints.mouthShape,
    mouthOpening: analysis.renderHints.mouthOpening,
    lipFullness: analysis.renderHints.lipFullness,
    lipColor: analysis.renderHints.lipColor,
    jawShape: analysis.renderHints.jawShape,
    matureFeatures: false,
    bangs: analysis.renderHints.bangs,
    bangsLength: analysis.renderHints.bangsLength,
    bangsDensity: analysis.renderHints.bangsDensity,
    fringeEdge: analysis.renderHints.fringeEdge,
    fringeOpening: analysis.renderHints.fringeOpening,
    hairTexture: analysis.renderHints.hairTexture,
    hairStructure: "loose",
    hairVolume: analysis.renderHints.hairVolume,
    hairSilhouette: analysis.renderHints.hairSilhouette,
    hairBackShape: analysis.renderHints.hairBackShape,
    overallHairLength: analysis.renderHints.overallHairLength,
    hairPart: analysis.renderHints.hairPart,
    sideHairLength: analysis.renderHints.sideHairLength,
    sideHairShape: analysis.renderHints.sideHairShape,
    sideHairAsymmetry: analysis.renderHints.sideHairAsymmetry,
    earExposure: analysis.renderHints.earExposure,
    garmentTexture: analysis.renderHints.garmentTexture,
    outerLayer: analysis.renderHints.outerLayer,
    outerGarment: analysis.renderHints.outerGarment,
    necklace: analysis.renderHints.necklace,
    hairAccessory: analysis.renderHints.hairAccessory,
    hairAccessoryScale: analysis.renderHints.hairAccessoryScale,
    hairAccessorySide: analysis.renderHints.hairAccessorySide,
    hairAccessoryColor: analysis.renderHints.hairAccessoryColor,
    earrings: raw.earrings === true ? "stud" : "none",
    earringSide: "both",
    neckAccessory: analysis.renderHints.neckAccessory,
    neckAccessoryPattern: "plain",
    bottomPattern: analysis.renderHints.bottomPattern,
    bottomAccent: analysis.renderHints.bottomAccent,
    legwear: analysis.renderHints.legwear,
    legwearColor: paletteHex(
      analysis.renderHints.legwearColor,
      CLOTHING_COLORS,
      String(features.topAccentColor ?? CLOTHING_COLORS.white),
    ),
    legwearAsymmetry: analysis.renderHints.legwearAsymmetry,
    thighAccessory: analysis.renderHints.thighAccessory,
    thighAccessorySide: analysis.renderHints.thighAccessorySide,
    topColor: String(features.topColor),
    topAccentColor: String(features.topAccentColor),
    bottomColor: String(features.bottomColor),
    shoesColor: String(features.shoesColor),
    topType: String(raw.topType ?? DEFAULT_FACE_STYLE.topType),
    sleeveLength: String(raw.sleeveLength ?? DEFAULT_FACE_STYLE.sleeveLength),
    bottomType: String(raw.bottomType ?? DEFAULT_FACE_STYLE.bottomType),
  };
  if (style.facialHair === "goatee" && observedGoateeMustache(
    analysis.observed.face, analysis.canonicalIdentity.mustPreserve, analysis.visibleRegions.face,
    analysis.canonicalIdentity.features,
  )) style.goateeHasMustache = true;
  completeVisibleUpperDetails(analysis, style);
  completeVisibleAccessoryDetails(analysis, style);
  completeInferredLowerDetails(analysis, style);
  completeCanonicalIdentityDetails(analysis, style);
  // The resolved plan owns depth. Keep the surface's coily/curly texture but
  // do not let a coarse cached category demand raised clumps after the plan
  // explicitly chose scalp-close hair. The no-plan path stays unchanged.
  if (hairPlan?.surfaceOnly) style.hairstyle = "buzz";
  return style;
}

function featureRgb(
  features: Record<string, unknown>,
  key: string,
  fallback: [number, number, number],
): [number, number, number] {
  const value = features[key];
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value))
    return fallback;
  return [
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ];
}

function buildProceduralFrontView(
  features: Record<string, unknown>,
  style: FaceStyle,
): RawImage {
  const width = 512;
  const rgba = new Uint8Array(width * width * 4);
  const skin = featureRgb(features, "skinTone", [232, 185, 143]);
  const hair = featureRgb(features, "hairColor", [59, 42, 30]);
  const eye = featureRgb(features, "eyeColor", [74, 55, 40]);
  const top = featureRgb(features, "topColor", [77, 157, 224]);
  const accent = featureRgb(features, "topAccentColor", [242, 242, 242]);
  const bottom = featureRgb(features, "bottomColor", [59, 90, 128]);
  const shoes = featureRgb(features, "shoesColor", [242, 242, 242]);
  const fill = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: [number, number, number],
  ) => {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const d = (y * width + x) * 4;
        rgba[d] = color[0];
        rgba[d + 1] = color[1];
        rgba[d + 2] = color[2];
        rgba[d + 3] = 255;
      }
    }
  };

  fill(196, 40, 316, 180, skin);
  if (style.hairstyle !== "bald") {
    fill(196, 40, 316, 104, hair);
  }
  if (style.hairstyle === "long" || style.hairstyle === "twintails") {
    fill(196, 88, 212, 180, hair);
    fill(300, 88, 316, 180, hair);
  }
  fill(220, 120, 240, 140, eye);
  fill(272, 120, 292, 140, eye);

  fill(196, 180, 316, 330, top);
  fill(136, 180, 196, 330, top);
  fill(316, 180, 376, 330, top);
  if (style.outerGarment !== "none" || style.neckAccessory !== "none") {
    fill(224, 180, 288, 238, accent);
  }
  if (style.sleeveLength === "sleeveless") {
    fill(136, 180, 196, 330, skin);
    fill(316, 180, 376, 330, skin);
  } else if (style.sleeveLength === "short") {
    fill(136, 244, 196, 330, skin);
    fill(316, 244, 376, 330, skin);
  }

  const shortBottom =
    style.bottomType === "shorts" || style.bottomType === "skirt";
  if (shortBottom) {
    fill(196, 330, 316, 382, bottom);
    fill(196, 382, 316, 456, skin);
  } else {
    fill(196, 330, 316, 456, bottom);
  }
  fill(196, 456, 316, 480, shoes);
  return { width, height: width, rgba };
}

/**
 * Build a privacy-preserving retry reference after FLUX output moderation.
 * It carries the analysed palette and body/hair proportions, but contains no
 * source-photo pixels. The 448px edge stays below the provider's 512px input
 * limit and the opaque neutral background makes the silhouette unambiguous.
 */
export async function buildProceduralGenerationReference(
  features: Record<string, unknown>,
  style: FaceStyle,
): Promise<string | null> {
  try {
    const source = buildProceduralFrontView(features, style);
    const width = 448;
    const height = 448;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      const sourceY = Math.min(
        source.height - 1,
        Math.floor((y * source.height) / height),
      );
      for (let x = 0; x < width; x++) {
        const sourceX = Math.min(
          source.width - 1,
          Math.floor((x * source.width) / width),
        );
        const sourceOffset = (sourceY * source.width + sourceX) * 4;
        const targetOffset = (y * width + x) * 4;
        if (source.rgba[sourceOffset + 3] === 0) {
          rgba[targetOffset] = 238;
          rgba[targetOffset + 1] = 240;
          rgba[targetOffset + 2] = 244;
          rgba[targetOffset + 3] = 255;
        } else {
          rgba[targetOffset] = source.rgba[sourceOffset];
          rgba[targetOffset + 1] = source.rgba[sourceOffset + 1];
          rgba[targetOffset + 2] = source.rgba[sourceOffset + 2];
          rgba[targetOffset + 3] = 255;
        }
      }
    }
    return `data:image/png;base64,${bytesToBase64(
      await encodePng({ width, height, rgba }),
    )}`;
  } catch (error) {
    console.log(
      "procedural generation reference failed:",
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

async function buildProceduralFallbackPng(
  features: Record<string, unknown>,
  style: FaceStyle,
  skinPlan?: SkinPlan,
): Promise<string | null> {
  try {
    const atlas = buildProceduralFallbackAtlas(features, style, skinPlan);
    if (!atlas) return null;
    return bytesToBase64(await encodePng(atlas));
  } catch (error) {
    console.log(
      "procedural fallback failed:",
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

/**
 * Build the exact validated procedural atlas without encoding it. This keeps
 * production fallback and offline visual-regression replays on one renderer,
 * so a saved Gemini analysis can be rerendered without another model call.
 */
export function buildProceduralFallbackAtlas(
  features: Record<string, unknown>,
  style: FaceStyle,
  skinPlan?: SkinPlan,
  headTrace?: (stage: string, atlas: RawImage) => void,
): RawImage | null {
  const atlas = buildProceduralSourceAtlas(features, style, skinPlan, headTrace);
  if (!atlas) return null;
  const craftVerdict = validateAtlasCraft(atlas, style, undefined, undefined, skinPlan);
  if (!craftVerdict.ok) {
    console.log("procedural fallback craft quality validation failed:", craftVerdict.problems.join(" / "));
    return null;
  }
  return atlas;
}

/** Legal source material reference, not an approved final output. Legacy mask
 * and shoulder-continuation rules belong to the old fallback output contract.
 * Reference candidates must instead pass their independent source/construction
 * contract and unchanged shared craft floors before encoding any final PNG.
 */
export function buildProceduralSourceAtlas(
  features: Record<string, unknown>,
  style: FaceStyle,
  skinPlan?: SkinPlan,
  headTrace?: (stage: string, atlas: RawImage) => void,
): RawImage | null {
  const packed = packFrontViewToAtlas(
    buildProceduralFrontView(features, style),
    style,
    2,
    {
      faceMode: "deterministic_plan",
      headTrace,
      ...(skinPlan ? {
        // The integrated head contract owns the final deterministic identity
        // landmarks as well as hair structure. This keeps procedural fallback
        // on the same measured 8x8 mouth/eye/glasses topology as candidates.
        facePixelPlan: skinPlan.facePixelPlan,
        hairPlan: skinPlan.hairPlan,
        headIdentityPlan: skinPlan.headIdentityPlan,
        outfitPlan: skinPlan.outfitPlan,
      } : {}),
    },
  );
  if (!packed) return null;
  const atlas = packed.atlas;
  const verdict = validateAtlas(atlas);
  if (!verdict.ok) {
    console.log(
      "procedural fallback validation failed:",
      verdict.problems.join(" / "),
    );
    return null;
  }
  applyUvMask(atlas);
  const finalVerdict = validateFinalAtlas(atlas);
  if (!finalVerdict.ok) {
    console.log(
      "procedural fallback final validation failed:",
      finalVerdict.problems.join(" / "),
    );
    return null;
  }
  return atlas;
}

/** FLUX 출력 → 64x64 atlas. 검증 실패 시 null (재시도 유도) */
export async function postprocessGeneratedSheet(
  imageBytes: Uint8Array,
  attempt: number,
  mode: GenerationStrategy,
  faceStyle: FaceStyle,
  skinPlan: SkinPlan,
): Promise<{
  atlasBase64: string | null;
  atlas?: RawImage;
  generatedFacePreserved?: boolean;
  failure?: string;
}> {
  try {
    const decoded = await decodeImage(imageBytes);
    const packed = packFrontViewToAtlas(
      decoded,
      faceStyle,
      mode === "four_view" ? 4 : 2,
      {
        faceMode: "preserve_generated",
        facePixelPlan: skinPlan.facePixelPlan,
        hairPlan: skinPlan.hairPlan,
        headIdentityPlan: skinPlan.headIdentityPlan,
        outfitPlan: skinPlan.outfitPlan,
      },
    );
    if (!packed) {
      console.log(
        `attempt ${attempt}: could not isolate generated character views`,
      );
      return {
        atlasBase64: null,
        failure: "could not isolate generated character views",
      };
    }
    if (!packed.hasBackView) {
      console.log(
        `attempt ${attempt}: generated sheet has no usable back view`,
      );
      return {
        atlasBase64: null,
        failure: "generated sheet has no usable back view",
      };
    }
    if (mode === "four_view" && !packed.hasSideViews) {
      console.log(
        `attempt ${attempt}: four-view sheet is missing a usable left or right profile`,
      );
      return {
        atlasBase64: null,
        failure: "four-view sheet is missing a usable left or right profile",
      };
    }
    let atlas = packed.atlas;
    let preservedGeneratedFace = packed.preservedGeneratedFace;
    const verdict = validateAtlas(atlas);
    if (!verdict.ok) {
      console.log(
        `attempt ${attempt}: atlas 검증 실패 —`,
        verdict.problems.join(" / "),
      );
      return {
        atlasBase64: null,
        failure: `atlas validation failed: ${verdict.problems.join(" / ")}`,
      };
    }
    applyUvMask(atlas);
    const finalVerdict = validateFinalAtlas(atlas);
    if (!finalVerdict.ok) {
      console.log(
        `attempt ${attempt}: 최종 검증 실패 —`,
        finalVerdict.problems.join(" / "),
      );
      return {
        atlasBase64: null,
        failure: `final atlas validation failed: ${finalVerdict.problems.join(" / ")}`,
      };
    }
    let craftVerdict = validateAtlasCraft(atlas, faceStyle, skinPlan.facePixelPlan, skinPlan.hairPlan, skinPlan);
    // A sheet can have a recognizable face before 8×8 downsampling while
    // losing its eyes or mouth afterwards. Preserve its generated body and
    // hair, but rebuild the face from the verified photo analysis in that case.
    if (!craftVerdict.ok && preservedGeneratedFace && craftVerdict.problems.some(problem =>
      /face has only|mouth landmark|mouth perceptual|identity render contract/.test(problem))) {
      const repaired = packFrontViewToAtlas(decoded, faceStyle, mode === "four_view" ? 4 : 2, {
        faceMode: "deterministic_plan", facePixelPlan: skinPlan.facePixelPlan,
        hairPlan: skinPlan.hairPlan, headIdentityPlan: skinPlan.headIdentityPlan, outfitPlan: skinPlan.outfitPlan,
      });
      if (repaired?.hasBackView && (mode !== "four_view" || repaired.hasSideViews)) {
        applyUvMask(repaired.atlas);
        const repairedFinal = validateFinalAtlas(repaired.atlas);
        const repairedCraft = validateAtlasCraft(repaired.atlas, faceStyle, skinPlan.facePixelPlan, skinPlan.hairPlan, skinPlan);
        if (repairedFinal.ok && repairedCraft.ok) {
          atlas = repaired.atlas;
          craftVerdict = repairedCraft;
          preservedGeneratedFace = false;
        }
      }
    }
    if (!craftVerdict.ok) {
      console.log(
        `attempt ${attempt}: craft quality validation failed`,
        craftVerdict.problems.join(" / "),
      );
      return {
        atlasBase64: null,
        failure: `craft quality validation failed: ${craftVerdict.problems.join(" / ")}`,
      };
    }
    return {
      atlasBase64: bytesToBase64(await encodePng(atlas)),
      atlas,
      generatedFacePreserved: preservedGeneratedFace,
    };
  } catch (error) {
    console.log(
      `attempt ${attempt}: 후처리 오류 —`,
      error instanceof Error ? error.message : String(error),
    );
    return {
      atlasBase64: null,
      failure: `postprocess error: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

function fail(
  status: number,
  error: string,
  errorCode: string,
  neuronsSpent: number,
): GenerateResult {
  return {
    status,
    body: { ok: false, error, errorCode },
    neuronsSpent,
    success: false,
  };
}

// ---------- 팔레트 이름 → hex (절차적 fallback 생성기 계약 유지) ----------

const SKIN_TONES: Record<string, string> = {
  pale: "#f2d6c0",
  light: "#e8b98f",
  medium: "#d29b6e",
  tan: "#b97f52",
  brown: "#8d5a3a",
  dark: "#5f3a24",
};

type SkinUndertone = PhotoAnalysis["renderHints"]["skinUndertone"];

// Preserve lightness while shifting only enough chroma to make undertone
// readable across the three-to-five shade ramp of an 8x8 Minecraft face.
// Neutral intentionally retains the historical palette for compatibility.
const SKIN_TONES_BY_UNDERTONE: Record<SkinUndertone, Record<string, string>> = {
  neutral: SKIN_TONES,
  warm: {
    pale: "#f3d2b9",
    light: "#ecb78c",
    medium: "#d69a68",
    tan: "#bd7d4d",
    brown: "#925938",
    dark: "#633a23",
  },
  cool: {
    pale: "#efd0c7",
    light: "#e5b5a6",
    medium: "#ce9580",
    tan: "#b37b67",
    brown: "#895749",
    dark: "#5d3930",
  },
};

function skinToneHex(value: unknown, undertone: SkinUndertone): string {
  if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim())) {
    return value.trim().toLowerCase();
  }
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (
    SKIN_TONES_BY_UNDERTONE[undertone][key] ??
    SKIN_TONES_BY_UNDERTONE[undertone].light
  );
}

const HAIR_COLORS: Record<string, string> = {
  black: "#1b1b1b",
  "dark-brown": "#3b2a1e",
  brown: "#5a3d28",
  // A neutral brown is a safer low-resolution base than the previous orange
  // swatch. Warm/copper hair is still represented by auburn and red.
  "light-brown": "#96725d",
  blonde: "#d8b569",
  platinum: "#e9dcc0",
  red: "#a53c22",
  auburn: "#7a3b22",
  gray: "#9a9a9a",
  white: "#e8e8e8",
  "dyed-blue": "#4d9de0",
  "dyed-pink": "#e58bb6",
  "dyed-purple": "#8560b0",
  "dyed-green": "#4fa05a",
};

const EYE_COLORS: Record<string, string> = {
  black: "#241f1c",
  "dark-brown": "#4a3728",
  brown: "#6b4a2f",
  hazel: "#8a6a3b",
  green: "#4f7a46",
  blue: "#4a7fae",
  gray: "#7d8a92",
};

const CLOTHING_COLORS: Record<string, string> = {
  teal: "#2f7775",
  burgundy: "#6e2638",
  black: "#22201e",
  white: "#f2f2f2",
  gray: "#8c8c8c",
  "light-gray": "#c9c9c9",
  red: "#c0392b",
  orange: "#e07b2a",
  yellow: "#e3c14d",
  green: "#4fa05a",
  "dark-green": "#2e5e3a",
  blue: "#4d9de0",
  navy: "#2c3e63",
  "sky-blue": "#7fc3e8",
  purple: "#8560b0",
  pink: "#e58bb6",
  brown: "#7a543a",
  beige: "#d9c4a3",
  denim: "#3b5a80",
  khaki: "#9a8f6a",
};

/** 팔레트 이름 → hex. 모델이 hex를 직접 준 경우도 허용, 그 외엔 fallback. */
function paletteHex(
  value: unknown,
  table: Record<string, string>,
  fallback: string,
): string {
  if (typeof value === "string") {
    const key = value.trim().toLowerCase();
    if (table[key]) {
      return table[key];
    }
    if (/^#[0-9a-f]{6}$/.test(key)) {
      return key;
    }
  }
  return fallback;
}

function joinedAnalysisText(
  values: Array<string | string[] | null | undefined>,
): string {
  return values
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase()
    .replace(/[–—]/g, "-");
}

function recoverObservedHairColor(text: string): string | null {
  const cues: ReadonlyArray<[RegExp, string]> = [
    // The existing dyed palette is also valid material evidence. It uses the
    // same noun ownership and uncertainty guards as natural hair colors.
    [/\b(?:dyed[- ]+)?pink\b/, HAIR_COLORS["dyed-pink"]],
    [/\b(?:dyed[- ]+)?blue\b/, HAIR_COLORS["dyed-blue"]],
    [/\b(?:dyed[- ]+)?purple\b/, HAIR_COLORS["dyed-purple"]],
    [/\b(?:dyed[- ]+)?green\b/, HAIR_COLORS["dyed-green"]],
    // An explicit neutral silver-white compound is not the warmer generic
    // platinum-blonde category. Existing noun/uncertainty guards still apply.
    [/\b(?:silver[- ]white(?:[- ]platinum)?|platinum[- ](?:silver[- ]white|white))\b/, HAIR_COLORS.white],
    [/\b(?:platinum|platinum[- ]blonde)\b/, HAIR_COLORS.platinum],
    [
      /\b(?:blonde|blond|golden[- ]blonde|honey[- ]blonde)\b/,
      HAIR_COLORS.blonde,
    ],
    [/\b(?:light[- ]brown|chestnut)\b/, HAIR_COLORS["light-brown"]],
    [/\b(?:dark[- ]brown|deep[- ]brown)\b/, HAIR_COLORS["dark-brown"]],
    [/\b(?:auburn|copper)\b/, HAIR_COLORS.auburn],
    [/\b(?:red|ginger)\b/, HAIR_COLORS.red],
    [/\b(?:gray|grey|silver|salt[- ]and[- ]pepper)\b/, HAIR_COLORS.gray],
    [/\bwhite\b/, HAIR_COLORS.white],
    [/\b(?:black|jet[- ]black)\b/, HAIR_COLORS.black],
    [/\bbrown\b/, HAIR_COLORS.brown],
  ];
  // observed.hair also contains ribbons, clips and background descriptions.
  // A color anywhere in that field is not evidence of the hair material.
  const material = "(?:hair|curls?|braids?|locs|dreadlocks?|locks|fringe)";
  const descriptor = "(?:long|short|medium(?:[- ]length)?|straight|wavy|curly|coily|thick|thin|dense|fine|soft|natural|flowing|layered|silky|shiny|shoulder[- ]length|chest[- ]length)";
  const colors = new Set<string>();
  // These slash-separated names share the existing gray material palette.
  // Resolve only equivalent names before applying the unchanged noun ownership,
  // uncertainty and genuinely multicolor guards below.
  const materialAliasesText = text
    .replace(/\b(?:gray|grey|silver)\s*\/\s*(?:gray|grey|silver)\b/g, "gray")
    .replace(/\b(gray|grey|silver)[- ]toned\b/g, "$1");
  // observed.hair may begin with a field-scoped material declaration rather
  // than repeat the noun ("ashy gray color, ..."). Only that complete first
  // clause binds implicitly; later accessory colors/qualifiers do not.
  const declaration = materialAliasesText.split(/[.;,\n]/, 1)[0].trim();
  for (const [pattern, hex] of cues) {
    if (new RegExp(`^(?:(?:ash|ashy)[- ]+)?${pattern.source} colo(?:u)?r$`).test(declaration)) colors.add(hex);
  }
  // A comma between a color and a bounded hair-descriptor chain is not an
  // ownership boundary ("gray, medium-length hair"). Keep other commas:
  // accessories, garments, uncertainty and independent color claims must not
  // be joined into new hair evidence.
  const materialText = materialAliasesText.replace(new RegExp(`,(?= +${descriptor}(?:[- ]+${descriptor}){0,5} +${material}\\b)`, "g"), " ");
  for (const clause of materialText.split(/[.;,\n]/)) {
    if (/\b(?:no|not|without|possibly|maybe|uncertain|unknown|hidden|occluded)\b/.test(clause)) continue;
    // An unresolved multicolor relationship must not be collapsed by cue order.
    if (/\b(?:black|white|brown|blonde?|red|gray|grey|silver|pink|blue|purple|green)\s*(?:and|\/|&)\s*(?:black|white|brown|blonde?|red|gray|grey|silver|pink|blue|purple|green)\b/.test(clause)) continue;
    const matches: { start: number; end: number; hex: string }[] = [];
    const accessory = "(?![- ]+(?:bow|ribbon|clip|band|tie|accessory|flower)\\b)";
    for (const [pattern, hex] of cues) {
      const prefix = new RegExp(`${pattern.source}(?:[- ]+${descriptor}){0,6}[- ]+${material}\\b${accessory}`, "g");
      const postfix = new RegExp(`\\b${material}(?: (?:is|looks|appears))?(?:[- ]+${descriptor}){0,6}[- ]+${pattern.source}${accessory}`, "g");
      // A complete material-subject predicate also binds its named color.
      // Keep this clause-anchored: articles/shade qualifiers must not bridge
      // an accessory, uncertainty, or a later independent color claim.
      const predicate = new RegExp(`^\\s*(?:the )?${material} (?:is|are) (?:an? )?(?:medium )?(?:(?:ash|ashy)[- ]+)?${pattern.source} colo(?:u)?r\\s*$`, "g");
      for (const m of [...clause.matchAll(prefix), ...clause.matchAll(postfix), ...clause.matchAll(predicate)])
        matches.push({ start: m.index, end: m.index + m[0].length, hex });
    }
    for (const m of matches) {
      // Compound colors own their generic substring; independent contradictory
      // hair colors remain unresolved instead of using vocabulary priority.
      if (!matches.some(other => other.start <= m.start && other.end >= m.end &&
        (other.start < m.start || other.end > m.end))) colors.add(m.hex);
    }
  }
  return colors.size === 1 ? [...colors][0] : null;
}

function recoverObservedEyeColor(text: string): string | null {
  const cues: ReadonlyArray<[string, string]> = [
    ["dark[- ]brown", EYE_COLORS["dark-brown"]],
    ["light[- ]brown|brown", EYE_COLORS.brown],
    ["hazel", EYE_COLORS.hazel],
    ["green", EYE_COLORS.green],
    ["blue", EYE_COLORS.blue],
    ["gr[ae]y", EYE_COLORS.gray],
    ["black", EYE_COLORS.black],
  ];
  for (const [cue, color] of cues) {
    const bridge = "(?:\\s+[a-z-]+){0,2}\\s+";
    if (
      new RegExp(
        `\\b(?:${cue})${bridge}eyes?\\b|\\beyes?${bridge}(?:${cue})\\b`,
      ).test(text)
    ) {
      return color;
    }
  }
  return null;
}

const NAMED_CLOTHING_COLOR_CUES: ReadonlyArray<{
  pattern: string;
  hex: string;
}> = [
  { pattern: "(?:off[-\\s]?white|ivory|cream)", hex: "#e8dfd1" },
  { pattern: "(?:charcoal|graphite)", hex: "#3f4145" },
  { pattern: "(?:burgundy|maroon|wine[-\\s]?red)", hex: "#6e2638" },
  { pattern: "(?:navy(?:[-\\s]+blue)?)", hex: CLOTHING_COLORS.navy },
  {
    pattern: "(?:sky[-\\s]?blue|light[-\\s]+blue)",
    hex: CLOTHING_COLORS["sky-blue"],
  },
  {
    pattern: "(?:dark[-\\s]+green|forest[-\\s]+green)",
    hex: CLOTHING_COLORS["dark-green"],
  },
  {
    pattern: "(?:light[-\\s]+gr[ae]y|silver[-\\s]+gr[ae]y)",
    hex: CLOTHING_COLORS["light-gray"],
  },
  { pattern: "(?:black|jet[-\\s]+black)", hex: CLOTHING_COLORS.black },
  { pattern: "(?:white)", hex: CLOTHING_COLORS.white },
  { pattern: "(?:gr[ae]y)", hex: CLOTHING_COLORS.gray },
  { pattern: "(?:red|crimson|scarlet)", hex: CLOTHING_COLORS.red },
  { pattern: "(?:orange)", hex: CLOTHING_COLORS.orange },
  { pattern: "(?:mustard|ochre)", hex: CLOTHING_COLORS.yellow },
  { pattern: "(?:yellow|gold(?:en)?)", hex: CLOTHING_COLORS.yellow },
  { pattern: "(?:olive(?:[-\\s]+green)?)", hex: "#667047" },
  { pattern: "(?:moss[-\\s]+green)", hex: "#53654f" },
  { pattern: "(?:turquoise|aqua|cyan)", hex: "#42b8b0" },
  { pattern: "(?:teal)", hex: "#2f7775" },
  { pattern: "(?:green)", hex: CLOTHING_COLORS.green },
  { pattern: "(?:blue)", hex: CLOTHING_COLORS.blue },
  { pattern: "(?:purple|violet|lavender)", hex: CLOTHING_COLORS.purple },
  { pattern: "(?:pink|rose)", hex: CLOTHING_COLORS.pink },
  { pattern: "(?:brown)", hex: CLOTHING_COLORS.brown },
  { pattern: "(?:beige|tan|camel)", hex: CLOTHING_COLORS.beige },
  { pattern: "(?:khaki)", hex: CLOTHING_COLORS.khaki },
];

/** Resolve only explicit observed headwear material, not nearby hair, a
 * printed hat motif, decoration, or an inferred outfit palette. Conflicting
 * independent colors remain unresolved rather than picking by cue order.
 */
function observedHeadwearColor(analysis: PhotoAnalysis): string | null {
  if (!["cap", "beanie", "hard_hat", "helmet", "full_helmet"].includes(analysis.fallbackFeatures.hat)) return null;
  const colors = new Set<string>();
  const material = "(?:knit(?:ted)?|wool(?:len)?|cotton|soft[- ]textured|fuzzy(?:\\s*/\\s*textured)?|soft|textured|plush|baseball|large|small|ribbed|cuffed|folded|fold[- ]over|bright|dark|deep|safety|construction|motorcycle|full[- ]face|open[- ]face|glossy|rigid|protective|forward[- ]facing)";
  // Commas within a bounded material-adjective list do not detach its color.
  // Keep other comma boundaries; never bridge an accessory noun or color list.
  const text = analysis.observed.accessories.toLowerCase()
    .replace(new RegExp(`,\\s*(?=${material}\\b)`, "g"), " ");
  for (const clause of text.split(/[;,.!?]/)) {
    if (/\b(?:no|not|without|possibly|maybe|might|uncertain|unknown|holding|holds?|held|carrying|carried|background|removed)\b/.test(clause)) continue;
    // A logo printed on a worn cap does not invalidate the cap's own color.
    // A picture of a cap is still excluded by the worn-object classifier.
    if (/\b(?:print|printed|pattern|motif|logo)\b/.test(clause) && !observedHeadwearCategory(clause)) continue;
    const found: Array<{ start: number; end: number; hex: string }> = [];
    for (const cue of NAMED_CLOTHING_COLOR_CUES) {
      const headwear = "(?:hard[- ]?hat|hat|cap(?![- ]sleeves?\\b)|beanie|helmet)";
      // "teal-colored" binds the same explicit material as "teal"; it must
      // still attach directly to headwear, not a ribbon, hair or cap sleeves.
      const rx = new RegExp(`\\b${cue.pattern}(?:[- ]colou?red)?\\s+(?:${material}\\s+){0,5}${headwear}\\b|\\b${headwear}\\s+(?:(?:is|in|of)\\s+)?(?:(?:a|an|dark|deep|bright|muted)\\s+){0,3}${cue.pattern}\\b`, "gi");
      for (const m of clause.matchAll(rx)) found.push({ start: m.index!, end: m.index! + m[0].length, hex: cue.hex });
    }
    // "blue hat" nested inside "light-blue hat" is one specific color claim.
    for (const f of found) if (!found.some(g => g.start <= f.start && g.end >= f.end && (g.start < f.start || g.end > f.end))) colors.add(f.hex);
  }
  return colors.size === 1 ? [...colors][0] : null;
}

function recoverNamedColorNearItem(
  text: string,
  itemPattern: string,
  maxWords = 7,
): string | null {
  let best: { distance: number; index: number; hex: string } | null = null;
  const itemMatches = Array.from(
    text.matchAll(new RegExp(`\\b(?:${itemPattern})\\b`, "gi")),
  );
  const allGarmentMatches = Array.from(
    text.matchAll(
      /\b(?:top|shirt|blouse|sweater|sweatshirt|pullover|cardigan|jacket|coat|vest|hoodie|dress|tunic|camisole|jersey|bottoms?|skirt|skort|shorts|pants|trousers|jeans|culottes|socks?|stockings?|tights?|leg[- ]?warmers?|shoes?|boots?|loafers?|sneakers?|sandals?|mary[- ]?janes?|hijab|head[- ]?scarf|head[- ]?wrap|turban|veil|kerchief|hair[- ]?covering|glasses|spectacles|eyeglasses|frames|earrings?|ear[- ]?studs?|hoops?)\b/gi,
    ),
  );
  const wordDistance = (
    firstStart: number,
    firstEnd: number,
    secondStart: number,
    secondEnd: number,
  ): number | null => {
    const between =
      firstEnd <= secondStart
        ? text.slice(firstEnd, secondStart)
        : secondEnd <= firstStart
          ? text.slice(secondEnd, firstStart)
          : "";
    if (/[,.!?;\n]/.test(between)) return null;
    return (between.match(/[a-z0-9/-]+/gi) ?? []).length;
  };
  for (const cue of NAMED_CLOTHING_COLOR_CUES) {
    const colorMatches = Array.from(
      text.matchAll(new RegExp(`\\b${cue.pattern}\\b`, "gi")),
    );
    for (const color of colorMatches) {
      const colorStart = color.index ?? 0;
      const colorEnd = colorStart + color[0].length;
      const nearestGarmentDistance = Math.min(
        ...allGarmentMatches
          .map((garment) =>
            wordDistance(
              colorStart,
              colorEnd,
              garment.index ?? 0,
              (garment.index ?? 0) + garment[0].length,
            ),
          )
          .filter((distance): distance is number => distance !== null),
      );
      for (const item of itemMatches) {
        const itemStart = item.index ?? 0;
        const itemEnd = itemStart + item[0].length;
        const distance = wordDistance(colorStart, colorEnd, itemStart, itemEnd);
        if (distance === null) continue;
        if (distance > maxWords) continue;
        // A colour belongs to its nearest named garment. This prevents "white
        // socks" from whitening a preceding skirt and "cream blouse" from
        // replacing the dominant blue jacket.
        if (distance > nearestGarmentDistance) continue;
        const candidate = {
          distance,
          index: Math.min(colorStart, itemStart),
          hex: cue.hex,
        };
        if (
          best === null ||
          candidate.distance < best.distance ||
          (candidate.distance === best.distance && candidate.index < best.index)
        ) {
          best = candidate;
        }
      }
    }
  }
  return best?.hex ?? null;
}

function recoverNamedColorBeforeItem(
  text: string,
  itemPattern: string,
  maxWords = 5,
): string | null {
  let best: { distance: number; index: number; hex: string } | null = null;
  for (const cue of NAMED_CLOTHING_COLOR_CUES) {
    const pattern = new RegExp(
      "\\b(" +
        cue.pattern +
        ")((?:[\\s/-]+[a-z0-9]+){0," +
        maxWords +
        "})[\\s/-]+(?:" +
        itemPattern +
        ")\\b",
      "gi",
    );
    for (const match of text.matchAll(pattern)) {
      const bridge = match[2] ?? "";
      if (/[,.!?;\n]/.test(bridge)) continue;
      const distance = (bridge.match(/[a-z0-9/-]+/gi) ?? []).length;
      const candidate = {
        distance,
        index: match.index ?? 0,
        hex: cue.hex,
      };
      if (
        best === null ||
        candidate.distance < best.distance ||
        (candidate.distance === best.distance && candidate.index < best.index)
      ) {
        best = candidate;
      }
    }
  }
  return best?.hex ?? null;
}

function extractNamedColors(text: string): string[] {
  const matches: Array<{ index: number; hex: string }> = [];
  for (const cue of NAMED_CLOTHING_COLOR_CUES) {
    for (const match of text.matchAll(
      new RegExp(`\\b${cue.pattern}\\b`, "gi"),
    )) {
      matches.push({ index: match.index ?? 0, hex: cue.hex });
    }
  }
  matches.sort((a, b) => a.index - b.index);
  return [...new Set(matches.map(({ hex }) => hex))];
}

function canonicalIdentityText(analysis: PhotoAnalysis): string {
  return joinedAnalysisText([
    analysis.canonicalIdentity.overallImpression,
    analysis.canonicalIdentity.mustPreserve,
    analysis.canonicalIdentity.features.flatMap((feature) => [
      feature.feature,
      feature.evidence,
    ]),
  ]);
}

function mentionsColorNearItem(
  text: string,
  colorPattern: string,
  itemPattern: string,
  maxWords = 6,
): boolean {
  // Gemini frequently emits adjective chains such as
  // "large, round, thick-rimmed black glasses". Treat commas and hyphens as
  // token boundaries so the descriptor remains associated with its item.
  const bridge = `(?:[\\s,/-]+[a-z0-9]+){0,${maxWords}}[\\s,/-]+`;
  return new RegExp(
    `(?:${colorPattern})${bridge}(?:${itemPattern})\\b|\\b(?:${itemPattern})${bridge}(?:${colorPattern})`,
    "i",
  ).test(text);
}

function viewerSidesNearRelevantPhrase(
  text: string,
  relevant: RegExp,
  maxDistance = 40,
): Set<"left" | "right"> {
  const phraseMatches = Array.from(
    text.matchAll(
      new RegExp(relevant.source, `${relevant.flags.replace("g", "")}g`),
    ),
  );
  const sideMatches = Array.from(
    text.matchAll(/\bviewer(?:'s)?[- ](left|right)\b/gi),
  );
  const sides = new Set<"left" | "right">();

  for (const phrase of phraseMatches) {
    const phraseStart = phrase.index;
    const phraseEnd = phraseStart + phrase[0].length;
    const distances = sideMatches.map((side) => {
      const sideStart = side.index;
      const sideEnd = sideStart + side[0].length;
      const distance =
        sideEnd < phraseStart
          ? phraseStart - sideEnd
          : sideStart > phraseEnd
            ? sideStart - phraseEnd
            : 0;
      return {
        distance,
        side: side[1].toLowerCase() as "left" | "right",
      };
    });
    const nearest = Math.min(...distances.map(({ distance }) => distance));
    if (!Number.isFinite(nearest) || nearest > maxDistance) continue;
    for (const match of distances) {
      if (match.distance === nearest) sides.add(match.side);
    }
  }

  return sides;
}

/**
 * Resolve contradictions between the free-form visual description and the
 * compact render enums. The prose carries details such as "curtain bangs"
 * that can be lost when the vision model picks a nearby enum on another run.
 */
export function normalizeAnalysisForRendering(
  analysis: PhotoAnalysis,
): PhotoAnalysis {
  analysis = normalizeHeadwearObservation(analysis);
  const renderHints = { ...analysis.renderHints };
  const visibleFringe = analysis.visibleRegions.hair && analysis.observed.hair.toLowerCase().split(/[.;!\n]/).find(
    clause => !/\b(?:no|not|without|hidden|occluded|unclear|maybe|possibly|inferred)\b/.test(clause)
      && /\b(?:see[- ]through|wispy|sparse|airy|piecey|feathery)[, ]+(?:(?:front|parted|curtain|brow[- ]length|eyebrow[- ]length|eye[- ]length)[, ]+){0,2}(?:bangs?|fringe)\b|\b(?:bangs?|fringe) (?:is|are|looks?) (?:visibly )?(?:see[- ]through|wispy|sparse|airy|piecey|feathery)\b/.test(clause),
  );
  let inferred = analysis.inferred;
  let outfitPrompt = analysis.outfitPrompt;
  const faceText = joinedAnalysisText([
    analysis.observed.face,
    analysis.identityPrompt,
  ]);
  const hairText = joinedAnalysisText([
    analysis.observed.hair,
    analysis.observed.accessories,
    analysis.identityPrompt,
    analysis.inferred.hairBack?.value,
    analysis.inferred.hairBack?.rationale,
  ]);
  const hairDescriptionClauses = [
    analysis.observed.hair,
    analysis.identityPrompt,
    analysis.inferred.hairBack?.value,
    analysis.inferred.hairBack?.rationale,
  ]
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => value.toLowerCase().split(/[.!?;,\n]+/))
    .map((clause) => clause.trim())
    .filter(Boolean);
  const hairClauseMatches = (pattern: RegExp) =>
    hairDescriptionClauses.some((clause) => pattern.test(clause));
  const hairEndpointDescriptionClauses = hairDescriptionClauses.map((clause) =>
    unambiguousHairEndpointText(clause).replace(
      /\b(?:relative|compared)\s+to\b|\bin\s+relation\s+to\b/g,
      "compared against",
    ),
  );
  const hairEndpointClauseMatches = (pattern: RegExp) =>
    hairEndpointDescriptionClauses.some((clause) => pattern.test(clause));
  const hairEndpointText = unambiguousHairEndpointText(hairText).replace(
    /\b(?:relative|compared)\s+to\b|\bin\s+relation\s+to\b/g,
    "compared against",
  );
  const thighAccessoryClauses = relevantClauseList(
    [
      analysis.observed.clothing,
      analysis.observed.accessories,
      analysis.outfitPrompt,
      analysis.inferred.lowerBody?.value,
      analysis.inferred.lowerBody?.rationale,
    ],
    /\b(?:thigh|upper[- ]leg|garter)\b[\s\S]{0,48}\b(?:bow|ribbon|garter)\b|\b(?:bow|ribbon|garter)\b[\s\S]{0,48}\b(?:thigh|upper[- ]leg|garter)\b/,
  ).filter(
    (clause) =>
      !/\b(?:no|without|missing|absent)\b[\s\S]{0,40}\b(?:thigh|upper[- ]leg|bow|ribbon|garter)\b/.test(
        clause,
      ),
  );
  const thighAccessoryText = thighAccessoryClauses.join(" ");
  // Head accessory scale must not inherit a neck/waist/garment bow's size.
  // Keep positive clauses separate so a size word cannot cross an ownership
  // boundary and attach to a different accessory in the following clause.
  const hairAccessoryScaleText = [
    analysis.observed.hair,
    analysis.observed.accessories,
    analysis.identityPrompt,
    analysis.inferred.hairBack?.value,
    analysis.inferred.hairBack?.rationale,
  ]
    .filter((value): value is string => typeof value === "string")
    .flatMap(value => value.toLowerCase().split(/[.!?;,\n]+/))
    .filter(clause =>
      !/\b(?:neck|throat|waist|thigh|garter|cardigan|shirt|blouse|dress|skirt|belt|bag|shoe|no|not|without|possibly|maybe|uncertain|hidden|occluded|unknown)\b/.test(clause),
    ).join("\n");
  const explicitlyLargeHairAccessory =
    /\b(?:large|big|oversized|prominent|statement)\b.{0,36}\b(?:flower|flowers|floral|bow|ribbon|accessory)\b/.test(
      hairAccessoryScaleText,
    ) ||
    /\b(?:flower|floral)[-\s]+(?:cluster|arrangement|bouquet|crown)\b/.test(
      hairAccessoryScaleText,
    ) ||
    /\b(?:cluster|arrangement|bouquet|crown)\b.{0,40}\b(?:flowers?|blooms?|floral)\b/.test(
      hairAccessoryScaleText,
    ) ||
    /\b(?:multiple|several|two|three)\b.{0,24}\bflowers?\b/.test(hairAccessoryScaleText);
  const explicitlySmallHairAccessory =
    /\b(?:small|tiny|delicate|subtle|miniature)\b.{0,28}\b(?:flower|bow|ribbon|clip|barrette|hairpin|accessory)\b/.test(
      hairAccessoryScaleText,
    );
  const explicitlyLargeEyes =
    /\b(?:large|big|prominent)(?:[-\s]+(?:slightly|open|bright|dark|light|brown|black|blue|green|gray|grey|hazel|almond|round|upturned|downturned)){0,4}[-\s]+eyes?\b/.test(
      faceText,
    ) ||
    /\beyes?\s+(?:are|appear|look)\s+(?:visibly\s+)?(?:large|big|prominent)\b/.test(
      faceText,
    );
  const explicitlySmallEyes =
    /\b(?:small|compact|narrow)(?:[-\s]+(?:slightly|open|dark|light|brown|black|blue|green|gray|grey|hazel|almond|round|upturned|downturned)){0,4}[-\s]+eyes?\b/.test(
      faceText,
    ) ||
    /\beyes?\s+(?:are|appear|look)\s+(?:visibly\s+)?(?:small|compact|narrow)\b/.test(
      faceText,
    );
  const explicitlySmilingEyeCrinkles =
    /\b(?:eye[-\s]+crinkles?|crinkled[-\s]+eyes?|smiling[-\s]+eyes?|squinting[-\s]+eyes?)\b|\b(?:smile|laugh)[-\s]+lines?\b[^.!?;,]{0,36}\b(?:around|beside|at)\s+(?:the\s+)?eyes?\b/.test(
      faceText,
    );
  const explicitlyDownturnedEyes =
    /\b(?:slightly[-\s]+)?downturned(?:[-\s]+[a-z]+){0,3}[-\s]+eyes?\b|\beyes?\b.{0,42}\b(?:downturn|downturned|downward[-\s]+tilt)\b|\b(?:downturn|lower|drop)\b.{0,24}\bouter[-\s]+corners?\b/.test(
      faceText,
    );
  const explicitlyUpturnedEyes =
    /\b(?:slightly[-\s]+)?upturned(?:[-\s]+[a-z]+){0,3}[-\s]+eyes?\b|\beyes?\b.{0,42}\b(?:upturn|upturned|upward[-\s]+tilt)\b|\b(?:upturn|raise|lift)\b.{0,24}\bouter[-\s]+corners?\b/.test(
      faceText,
    );
  const explicitlyFullLips =
    /\b(?:full|plump|pillowy|defined)(?:[-\s]+(?:soft|rosy|pink|red|coral|neutral)){0,2}[-\s]+lips?\b/.test(
      faceText,
    ) ||
    /\blips?\s+(?:are|appear|look)\s+(?:visibly\s+)?(?:full|plump|pillowy)\b/.test(
      faceText,
    );
  const explicitlyThinLips =
    /\b(?:thin|fine|subtle)(?:[-\s]+(?:soft|pale|neutral)){0,2}[-\s]+lips?\b/.test(
      faceText,
    ) ||
    /\blips?\s+(?:are|appear|look)\s+(?:visibly\s+)?(?:thin|fine)\b/.test(
      faceText,
    );
  const explicitlyVisibleTeeth =
    /\b(?:visible|showing|exposed|bright|white)[-\s]+teeth\b|\btoothy\b|\b(?:open[-\s]+mouthed?|broad|big|wide)[-\s]+(?:grin|smile)\b/.test(
      faceText,
    );
  const explicitlyClosedMouth =
    /\b(?:closed[-\s]+mouth|closed[-\s]+lip|lips?\s+(?:meet|closed))\b|\b(?:soft|subtle|gentle)[-\s]+(?:closed[-\s]+)?smile\b/.test(
      faceText,
    );

  const explicitCenterPart =
    /\b(center|centre|middle)[-\s]+part(?:ed|ing)?\b/.test(hairText) ||
    /\bpart(?:ed|ing)?\s+(?:down\s+)?the\s+middle\b/.test(hairText);
  const explicitViewerLeftPart =
    // The direction must modify the part itself. A nearby bow/flower side,
    // even in the same sentence, is not a root-part observation.
    /\bpart(?:ed|ing)?\s+(?:(?:is|falls?|sits?)\s+)?(?:slightly\s+)?(?:(?:on|to|at|towards?)\s+)?(?:the\s+)?viewer(?:'s)?[-\s]+left\b|\bviewer(?:'s)?[-\s]+left(?:[-\s]+side)?[-\s]+part(?:ed|ing)?\b/.test(
      analysis.observed.hair.toLowerCase(),
    );
  const explicitViewerRightPart =
    /\bpart(?:ed|ing)?\s+(?:(?:is|falls?|sits?)\s+)?(?:slightly\s+)?(?:(?:on|to|at|towards?)\s+)?(?:the\s+)?viewer(?:'s)?[-\s]+right\b|\bviewer(?:'s)?[-\s]+right(?:[-\s]+side)?[-\s]+part(?:ed|ing)?\b/.test(
      analysis.observed.hair.toLowerCase(),
    );
  const explicitCurtainBangs =
    /\bcurtain[-\s]+bangs?\b/.test(hairText) ||
    /\bcenter[-\s]+split[-\s]+bangs?\b/.test(hairText);
  const explicitCenterOpening =
    /\b(?:center|centre|middle)[-\s]+(?:fringe[-\s]+)?(?:gap|opening)\b/.test(
      hairText,
    ) ||
    /\b(?:slight|small|subtle|visible|clear)?[-\s]*(?:center|centre|middle)[-\s]+separation\b/.test(
      hairText,
    ) ||
    /\bseparation\s+(?:between|in)\s+(?:the\s+)?(?:center|centre|middle)?[-\s]*(?:fringe|bang|bangs|clusters?)\b/.test(
      hairText,
    );
  const faceFraming =
    /\bface[-\s]+framing\b/.test(hairText) ||
    /\b(?:locks?|strands?|pieces?|bangs?)\s+(?:that\s+)?frame(?:s|d)?\s+(?:the\s+)?face\b/.test(
      hairText,
    ) ||
    explicitCurtainBangs;
  const explicitlyFlaredSideHair = hairClauseMatches(
    /\b(?:side(?:[-\s]+(?:hair|locks?|layers?))?|temples?|ears?)\b.{0,44}\b(?:flare(?:s|d)?|fan(?:s|ned)?[-\s]+out|push(?:es|ed)?[-\s]+outward|puff(?:s|ed)?[-\s]+outward|winged)\b|\b(?:flare(?:s|d)?|fan(?:s|ned)?[-\s]+out|push(?:es|ed)?[-\s]+outward|puff(?:s|ed)?[-\s]+outward|winged)\b.{0,44}\b(?:side(?:[-\s]+(?:hair|locks?|layers?))?|temples?|ears?)\b/,
  );
  const longHair =
    hairEndpointDescriptionClauses.some(clause => {
      // "Long side hair" may only cover the ears. It is not evidence for
      // chest-length overall hair; retain independently stated endpoints.
      const overallClause = clause.replace(
        /\bside[-\s]+(?:hair|locks?|strands?)\s+(?:is|are|looks?|seems?)\s+(?:very\s+)?long\b|\blong\s+side[-\s]+(?:hair|locks?|strands?)\b/g,
        "local side extent",
      );
      return /\blong\b(?![-\s]+enough\b)(?:(?!\b(?:face|jaw|nose|neck)\b)[\s\S]){0,48}\b(?:hair|locks?|strands?|tresses)\b|\b(?:hair|locks?|strands?|tresses)\b.{0,32}\b(?:long\b(?![-\s]+enough\b)|past[-\s]+the[-\s]+shoulders?)\b|\b(?:chest|waist|hip)[-\s]+length\b|\bmid[-\s]+back\b/.test(overallClause);
    }) || renderHints.hairBackShape === "long";
  const explicitlyCompactHair = hairClauseMatches(
    /\b(?:short|cropped|buzz(?:ed)?|close[-\s]+cut)\b.{0,28}\b(?:hair|cut|style)\b|\b(?:hair|cut|style)\b.{0,24}\b(?:short|cropped|buzzed|close[-\s]+cut)\b/,
  );
  const explicitlyFlatCrown = hairClauseMatches(
    /\b(?:flat|boxy|square|sleek|close[-\s]+cropped)[-\s]+(?:top|crown|silhouette|hair|haircut|cut)\b|\b(?:top|crown|silhouette|hair)\b.{0,24}\b(?:flat|boxy|squared|sleek|close[-\s]+cropped)\b/,
  );
  const explicitlyLowHairVolume = hairClauseMatches(
    /\b(?:sleek|low[-\s]+volume|flat[-\s]+volume|flat[-\s]+lying)\b.{0,32}\b(?:hair|crown|roots?|volume|silhouette)\b|\b(?:hair|crown|roots?)\b.{0,36}\b(?:lies?[-\s]+flat|close[-\s]+to[-\s]+(?:the[-\s]+)?(?:head|scalp)|low[-\s]+volume|sleek)\b/,
  );
  const explicitlyFullHairVolume = hairClauseMatches(
    /\b(?:voluminous|high[-\s]+volume|full[-\s]+volume|very[-\s]+full|thick[-\s]+bodied|puffy|bouffant)\b.{0,32}\b(?:hair|crown|roots?|volume|silhouette)\b|\b(?:hair|crown|roots?)\b.{0,36}\b(?:voluminous|high[-\s]+volume|full[-\s]+volume|very[-\s]+full|puffy|expanded)\b|\bfull[-\s]+crown\b/,
  );
  const explicitOverallHairLength:
    "cropped" | "ear" | "jaw" | "shoulder" | "chest" | "waist" | "hip" | null =
    hairEndpointClauseMatches(
      /\b(?:hip|hips|upper[-\s]+thigh|seat)[-\s]+(?:length|level)\b|\b(?:to|at|past|reaches?|falls?|down[-\s]+to)\s+(?:the\s+)?(?:hips?|upper[-\s]+thighs?|seat)\b/,
    )
      ? "hip"
      : hairEndpointClauseMatches(
            /\bwaist[-\s]+(?:length|level)\b|\b(?:to|at|past|reaches?|falls?|down[-\s]+to|approach(?:es|ing)?|toward(?:s)?)\s+(?:the\s+)?(?:natural\s+)?waist(?:band|line)?\b|\b(?:near|just[-\s]+above)\s+(?:the\s+)?(?:natural\s+)?waist(?:band|line)?\b|\blower[-\s]+back\b/,
          )
        ? "waist"
        : hairEndpointClauseMatches(
              /\b(?:chest|bust|mid[-\s]+back)[-\s]+(?:length|level)\b|\b(?:to|at|past|reaches?|falls?|down[-\s]+to)\s+(?:the\s+)?(?:chest|bust|mid[-\s]+back)\b|\bpast[-\s]+the[-\s]+shoulders?\b/,
            )
          ? "chest"
          : hairEndpointClauseMatches(
                /\bshoulder[-\s]+(?:length|level)\b|\b(?:to|at|reaches?|falls?|down[-\s]+to)\s+(?:the\s+)?shoulders?\b/,
              )
            ? "shoulder"
            : hairEndpointClauseMatches(
                  /\b(?:jaw|chin)[-\s]+(?:length|level)\b|\b(?:to|at|around)\s+(?:the\s+)?(?:jaw|chin)\b/,
                )
              ? "jaw"
              : hairEndpointClauseMatches(
                    /\bear[-\s]+(?:length|level)\b|\b(?:to|at|around)\s+(?:the\s+)?ears?\b/,
                  )
                ? "ear"
                : hairEndpointClauseMatches(
                      /\b(?:cropped|buzz(?:ed)?|shaved|close[-\s]+cut)\b/,
                    )
                  ? "cropped"
                  : null;
  const focusedHairText = /focused portrait crop confirms/i.test(
    analysis.observed.hair,
  )
    ? (unambiguousHairEndpointText(analysis.observed.hair)
        .split(/focused portrait crop confirms/i)
        .at(-1)
        ?.toLowerCase() ?? "")
    : "";
  const focusedOverallHairLength:
    "cropped" | "ear" | "jaw" | "shoulder" | "chest" | "waist" | "hip" | null =
    /\bhip[-\s]+length\b/.test(focusedHairText)
      ? "hip"
      : /\bwaist[-\s]+length\b/.test(focusedHairText)
        ? "waist"
        : /\b(?:chest|bust)[-\s]+length\b/.test(focusedHairText)
          ? "chest"
          : /\bshoulder[-\s]+length\b/.test(focusedHairText)
            ? "shoulder"
            : /\b(?:jaw|chin)[-\s]+length\b/.test(focusedHairText)
              ? "jaw"
              : /\bear[-\s]+length\b|\breaching approximately ear length\b/.test(
                    focusedHairText,
                  )
                ? "ear"
                : /\b(?:cropped|buzzed|shaved)\b/.test(focusedHairText)
                  ? "cropped"
                  : null;
  const shoulderSideHair =
    /\b(?:shoulder[-\s]+length|to[-\s]+the[-\s]+shoulders?|over[-\s]+the[-\s]+shoulders?|past[-\s]+the[-\s]+shoulders?)\b/.test(
      hairEndpointText,
    );
  const explicitlyShortSideHair =
    /\b(?:cheek|chin|jaw)[-\s]+(?:length|level)\b/.test(hairText) ||
    /\b(?:to|at|around)\s+(?:the\s+)?(?:cheeks?|chin|jaw)\b/.test(hairText);
  const explicitSideAsymmetry =
    /\b(?:viewer[-\s]+)?(?:left|right)\b.{0,48}\b(?:longer|shorter|fuller|thicker|asymmetric|asymmetrical)\b/.test(
      hairText,
    ) ||
    /\b(?:longer|shorter|fuller|thicker|asymmetric|asymmetrical)\b.{0,48}\b(?:viewer[-\s]+)?(?:left|right)\b/.test(
      hairText,
    );
  const explicitlySpikyCrown = hairClauseMatches(
    /\b(?:spiky|spiked|upward[-\s]+styled|styled[-\s]+upwards?|standing[-\s]+up|lifted[-\s]+spikes?)\b.{0,32}\b(?:hair|crown|top|style|silhouette)?\b|\b(?:hair|crown|top|style|silhouette)\b.{0,32}\b(?:spiky|spiked|styled[-\s]+upwards?|standing[-\s]+up)\b/,
  );
  const explicitlyTousledCrown = hairClauseMatches(
    /\b(?:tousled|messy|ruffled|windswept|softly[-\s]+irregular)\b.{0,32}\b(?:hair|crown|top|texture|style|silhouette)\b|\b(?:hair|crown|top|texture|style|silhouette)\b.{0,32}\b(?:tousled|messy|ruffled|windswept|softly[-\s]+irregular)\b/,
  );
  // Restrict this override to the direct visual observation. Identity prose
  // can retain stale wording after a focused crop corrects the fringe, and
  // must not undo that higher-confidence structured result.
  const explicitSideSweptFringe =
    (!/focused portrait crop confirms/i.test(analysis.observed.hair) ||
      renderHints.bangs === "side" ||
      explicitlyTousledCrown) &&
    /\bside[-\s]+swept\b.{0,24}\b(?:fringe|bangs?|hair)\b|\b(?:fringe|bangs?)\b.{0,24}\bside[-\s]+swept\b/.test(
      analysis.observed.hair.toLowerCase(),
    );

  if (explicitCenterPart) {
    renderHints.hairPart = "center";
  } else if (explicitViewerLeftPart) {
    renderHints.hairPart = "left";
  } else if (explicitViewerRightPart) {
    renderHints.hairPart = "right";
  }
  if (explicitlyLargeEyes) {
    renderHints.eyeSize = "large";
  } else if (explicitlySmallEyes) {
    renderHints.eyeSize = "small";
  } else if (explicitlySmilingEyeCrinkles) {
    renderHints.eyeSize = "small";
    renderHints.eyeShape = "narrow";
  }
  if (explicitlyDownturnedEyes) {
    renderHints.eyeTilt = "downturned";
  } else if (explicitlyUpturnedEyes) {
    renderHints.eyeTilt = "upturned";
  }
  if (explicitlyFullLips) {
    renderHints.lipFullness = "full";
  } else if (explicitlyThinLips) {
    renderHints.lipFullness = "thin";
  } else if (renderHints.mouthShape === "full") {
    renderHints.lipFullness = "full";
  } else if (renderHints.mouthShape === "thin") {
    renderHints.lipFullness = "thin";
  }
  if (explicitlyVisibleTeeth) {
    renderHints.mouthOpening = "teeth_visible";
  } else if (explicitlyClosedMouth) {
    renderHints.mouthOpening = "closed";
  }
  if (renderHints.hairAccessory !== "none") {
    if (explicitlyLargeHairAccessory) {
      renderHints.hairAccessoryScale = "large";
    } else if (explicitlySmallHairAccessory) {
      renderHints.hairAccessoryScale = "small";
    }
  }
  if (visibleFringe) {
    renderHints.bangs = "wispy";
    renderHints.bangsDensity = "sparse";
    renderHints.fringeEdge = "wispy";
    if (/\b(?:eye[- ](?:length|level)|(?:partly )?cover(?:s|ing)? (?:the )?eyes?)\b/.test(visibleFringe)) {
      renderHints.bangsLength = "eye";
    } else if (/\b(?:brow|eyebrow)s?\b/.test(visibleFringe) && renderHints.bangsLength !== "eye") {
      renderHints.bangsLength = "brow";
    } else if (renderHints.bangsLength === "none") {
      renderHints.bangsLength = "short";
    }
  } else if (explicitSideSweptFringe) {
    renderHints.bangs = "side";
    if (explicitViewerLeftPart) renderHints.fringeOpening = "left";
    if (explicitViewerRightPart) renderHints.fringeOpening = "right";
    if (renderHints.bangsLength === "none") {
      renderHints.bangsLength = "short";
    }
    if (renderHints.fringeEdge === "blunt") {
      renderHints.fringeEdge = "staggered";
    }
  } else if (explicitCurtainBangs) {
    renderHints.bangs = "curtain";
    renderHints.fringeOpening = "center";
    renderHints.sideHairShape = "face_framing";
    if (
      renderHints.bangsLength === "none" ||
      renderHints.bangsLength === "short"
    ) {
      renderHints.bangsLength = "brow";
    }
  } else if (explicitCenterOpening && renderHints.bangs !== "none") {
    renderHints.fringeOpening = "center";
    if (
      renderHints.hairTexture !== "straight" && renderHints.bangs !== "wispy" &&
      renderHints.bangsDensity !== "dense"
    ) {
      renderHints.bangs = "curtain";
      renderHints.sideHairShape = "face_framing";
    }
  }
  if (faceFraming) {
    renderHints.sideHairShape = "face_framing";
    if (longHair && !explicitlyShortSideHair) {
      // "Long hair with face-framing strands" normally continues past the
      // jaw even when a slightly turned portrait hides one shoulder. Only
      // retain a cheek/jaw enum when the prose explicitly describes that
      // shorter layer; otherwise the compact enum under-represents the
      // visible long silhouette.
      renderHints.sideHairLength = "shoulder";
    } else if (
      longHair &&
      (renderHints.sideHairLength === "none" ||
        renderHints.sideHairLength === "short")
    ) {
      renderHints.sideHairLength = shoulderSideHair ? "shoulder" : "jaw";
    }
  } else if (explicitlyFlaredSideHair) {
    // Structured vision occasionally reduces an outward, winged side
    // silhouette to the nearest generic tapered enum. Recover the explicit
    // profile evidence so the compositor uses the raised cheek/jaw lobe
    // instead of collapsing the sides against the inner cube.
    renderHints.sideHairShape = "flared";
    if (
      longHair &&
      (renderHints.sideHairLength === "none" ||
        renderHints.sideHairLength === "short")
    ) {
      renderHints.sideHairLength = shoulderSideHair ? "shoulder" : "jaw";
    }
  }
  if (longHair) {
    renderHints.hairBackShape = "long";
    if (
      !explicitOverallHairLength &&
      ["cropped", "ear", "jaw"].includes(renderHints.overallHairLength)
    ) {
      // A prose description of genuinely long hair is stronger than a
      // contradictory compact enum. Chest is a conservative fallback when
      // the crop hides the exact endpoint.
      renderHints.overallHairLength = "chest";
    }
  }
  if (focusedOverallHairLength) {
    // The enlarged crop exists specifically to resolve head-local geometry.
    // Its explicit endpoint must not be overwritten by stale full-frame prose
    // retained earlier in observed.hair for auditability.
    renderHints.overallHairLength = focusedOverallHairLength;
  } else if (explicitOverallHairLength) {
    renderHints.overallHairLength = explicitOverallHairLength;
  }
  const compactEnums =
    (renderHints.hairBackShape === "tapered" ||
      renderHints.hairBackShape === "undercut") &&
    (renderHints.sideHairShape === "tapered" ||
      renderHints.sideHairShape === "ear_hugging" ||
      renderHints.sideHairShape === "undercut");
  if (explicitlyCompactHair && !longHair && !faceFraming && compactEnums) {
    // Landmark-comparison prose and the compact enum occasionally disagree.
    // A clearly short tapered/undercut cut is an ear-level construction;
    // retaining a longer enum creates shoulder drapes absent from the photo.
    renderHints.overallHairLength =
      renderHints.hairBackShape === "undercut" ||
      renderHints.sideHairShape === "undercut" ||
      // General short-cut completion must not lengthen a directly observed
      // cropped endpoint (including a higher-priority focused correction).
      (focusedOverallHairLength ?? explicitOverallHairLength) === "cropped"
      || (!focusedOverallHairLength && !explicitOverallHairLength && observedQualifiedScalpCloseHair(analysis))
        ? "cropped"
        : "ear";
  }
  const compactSideConstruction =
    !longHair &&
    (renderHints.overallHairLength === "cropped" ||
      renderHints.overallHairLength === "ear") &&
    compactEnums;
  if (
    compactSideConstruction &&
    (renderHints.sideHairLength === "cheek" ||
      renderHints.sideHairLength === "jaw" ||
      renderHints.sideHairLength === "shoulder")
  ) {
    // A compact cut cannot also form a long rectangular side panel. This
    // contradiction is especially damaging on the Minecraft head overlay,
    // where one bad enum becomes a solid cheek-to-neck slab on both sides.
    // Preserve genuine bobs and face-framing locks: their overall/back/side
    // construction does not satisfy this compact combination.
    renderHints.sideHairLength =
      renderHints.hairBackShape === "undercut" ||
      renderHints.sideHairShape === "undercut"
        ? "none"
        : "short";
  }
  if (renderHints.sideHairAsymmetry !== "none" && !explicitSideAsymmetry) {
    // A head turn, occlusion, or an accessory on one side must not be
    // converted into a structurally one-sided haircut. The analysis contract
    // requires a real asymmetry to be repeated in the prose, so discard an
    // unsupported enum hint.
    renderHints.sideHairAsymmetry = "none";
  }
  if (explicitlyLowHairVolume && !explicitlyFullHairVolume) {
    renderHints.hairVolume = "flat";
  } else if (explicitlyFullHairVolume && !explicitlyLowHairVolume) {
    renderHints.hairVolume = "full";
  }
  if (explicitlySpikyCrown) {
    renderHints.hairSilhouette = "spiky";
  } else if (explicitlyTousledCrown && !explicitlyFlatCrown) {
    renderHints.hairSilhouette = "tousled";
  }
  const roundedCompactFringe =
    renderHints.hairSilhouette === "flat" &&
    !explicitlyFlatCrown &&
    !longHair &&
    renderHints.overallHairLength === "ear" &&
    renderHints.hairVolume !== "flat" &&
    renderHints.bangs !== "none" &&
    (renderHints.hairBackShape === "tapered" ||
      renderHints.hairBackShape === "rounded") &&
    (renderHints.sideHairShape === "tapered" ||
      renderHints.sideHairShape === "ear_hugging");
  if (roundedCompactFringe) {
    // Vision models sometimes copy the word "straight" from the fringe into
    // the crown silhouette. A compact two-block/bowl construction is still a
    // rounded outer volume unless the prose explicitly describes a flat top.
    // Activating the rounded mask reveals the inner cube through irregular
    // crown cut-outs and tapers both side layers around the ears.
    renderHints.hairSilhouette = "rounded";
  }

  if (thighAccessoryText) {
    renderHints.thighAccessory = /\bbow\b/.test(thighAccessoryText)
      ? "bow"
      : /\bgarter\b/.test(thighAccessoryText)
        ? "garter"
        : "ribbon";
    const nearbySides = viewerSidesNearRelevantPhrase(
      thighAccessoryText,
      /\b(?:thigh|upper[- ]leg|garter)\b[\s\S]{0,24}\b(?:bow|ribbon|garter)\b|\b(?:bow|ribbon|garter)\b[\s\S]{0,24}\b(?:thigh|upper[- ]leg|garter)\b/i,
    );
    const leftMention = nearbySides.has("left");
    const rightMention = nearbySides.has("right");
    if (leftMention && !rightMention) {
      renderHints.thighAccessorySide = "left";
    } else if (rightMention && !leftMention) {
      renderHints.thighAccessorySide = "right";
    } else if (leftMention && rightMention) {
      renderHints.thighAccessorySide = "both";
    } else if (renderHints.thighAccessorySide === "none") {
      renderHints.thighAccessorySide = "both";
    }
  } else if (renderHints.thighAccessory === "none") {
    renderHints.thighAccessorySide = "none";
  } else if (renderHints.thighAccessorySide === "none") {
    renderHints.thighAccessorySide = "both";
  }

  if (analysis.visibleRegions.lowerBody) {
    const visibleLowerText = joinedAnalysisText([
      analysis.observed.clothing,
      analysis.observed.accessories,
      analysis.outfitPrompt,
    ]);
    // Construction is more identifying than height: "over-knee leg warmer"
    // must remain a slouchy leg warmer rather than collapse into a smooth
    // thigh-high sock merely because it extends above the knee.
    if (/\b(?:leg[-\s]*warmer|leg[-\s]*warmers)\b/.test(visibleLowerText)) {
      renderHints.legwear = "leg_warmers";
    } else if (
      /\b(?:thigh[-\s]*highs?|over[-\s]*(?:the[-\s]*)?knees?|otk)\b/.test(
        visibleLowerText,
      )
    ) {
      renderHints.legwear = "thigh_highs";
    } else if (/\b(?:stockings?|tights)\b/.test(visibleLowerText)) {
      renderHints.legwear = "stockings";
    } else if (/\bsocks?\b/.test(visibleLowerText)) {
      renderHints.legwear = "socks";
    }
  } else {
    let lowerDesign = inferred.lowerBodyDesign;
    const observedUpperText = joinedAnalysisText([
      analysis.observed.clothing,
      analysis.canonicalIdentity.overallImpression,
      ...analysis.canonicalIdentity.mustPreserve,
    ]);
    const lowerValue = inferred.lowerBody?.value?.trim() ?? "";
    const missingLowerInference =
      !lowerDesign &&
      (!lowerValue ||
        /^(?:null|none|unknown|not[-\s]+visible|n\/?a)$/i.test(lowerValue));

    if (missingLowerInference) {
      const promptText = analysis.outfitPrompt.toLowerCase();
      const bottomType: NonNullable<PhotoAnalysis["inferred"]["lowerBodyDesign"]>["bottomType"] =
        /\b(?:skirt|skort|culottes)\b/.test(promptText)
          ? "skirt"
          : /\bshorts?\b/.test(promptText)
            ? "shorts"
            : /\b(?:jeans?|denim)\b/.test(promptText)
              ? "jeans"
              : "pants";
      const rationale = "The lower body is not visible; continue the visible outfit with a plain, color-coordinated lower garment and simple shoes, adding no unsupported motif, accessory, asymmetry or legwear.";
      lowerDesign = {
        bottomType,
        bottomPattern: "plain",
        bottomAccent: "none",
        legwear: "none",
        legwearAsymmetry: "none",
        thighAccessory: "none",
        thighAccessorySide: "none",
        shoeStyle: "sneakers",
        rationale,
      };
      renderHints.bottomPattern = "plain";
      renderHints.bottomAccent = "none";
      renderHints.legwear = "none";
      renderHints.legwearAsymmetry = "none";
      renderHints.thighAccessory = "none";
      renderHints.thighAccessorySide = "none";
      inferred = {
        ...inferred,
        lowerBody: { value: `plain coordinated ${bottomType}`, rationale },
        lowerBodyDesign: lowerDesign,
        shoes: { value: "simple coordinated shoes", rationale },
      };
    }
    const explicitlyAthleticUpper =
      /\b(?:athletic(?:[-\s]+style)?|sports?)[-\s]+(?:shirt|top|jersey|jacket)|\bjersey\b/.test(
        observedUpperText,
      );
    const inferredFormalLowerText = joinedAnalysisText([
      inferred.lowerBody?.value,
      inferred.lowerBody?.rationale,
      lowerDesign?.rationale,
      inferred.shoes?.value,
      inferred.shoes?.rationale,
    ]);
    const conflictsWithObservedAthleticTop =
      explicitlyAthleticUpper &&
      Boolean(lowerDesign) &&
      (lowerDesign?.shoeStyle === "dress_shoes" ||
        /\b(?:tailored trousers?|formal (?:pants|trousers|footwear)|dress shoes?|polished leather)\b/.test(
          inferredFormalLowerText,
        ));

    if (conflictsWithObservedAthleticTop && lowerDesign) {
      const casualEvidence = joinedAnalysisText([
        analysis.outfitPrompt,
        analysis.inferred.lowerBody?.value,
        analysis.fallbackFeatures.bottomType,
      ]);
      const bottomType = /\b(?:jeans?|denim)\b/.test(casualEvidence)
        ? "jeans"
        : /\bshorts?\b/.test(casualEvidence)
          ? "shorts"
          : "pants";
      const completion = `Complete the unseen lower body with coordinated casual ${bottomType === "jeans" ? "jeans" : bottomType}, no unsupported formal trim, and sneakers.`;
      lowerDesign = {
        ...lowerDesign,
        bottomType,
        bottomPattern: "plain",
        bottomAccent: "none",
        legwear: "none",
        legwearAsymmetry: "none",
        thighAccessory: "none",
        thighAccessorySide: "none",
        shoeStyle: "sneakers",
        rationale: completion,
      };
      renderHints.bottomPattern = "plain";
      renderHints.bottomAccent = "none";
      renderHints.legwear = "none";
      renderHints.legwearAsymmetry = "none";
      renderHints.thighAccessory = "none";
      renderHints.thighAccessorySide = "none";
      inferred = {
        ...inferred,
        lowerBody: {
          value: `coordinated casual ${bottomType === "jeans" ? "jeans" : bottomType}`,
          rationale: completion,
        },
        lowerBodyDesign: lowerDesign,
        shoes: {
          value: "casual sneakers",
          rationale: completion,
        },
      };
      const cleanedPrompt = analysis.outfitPrompt
        .split(/(?<=[.!?])\s+/)
        .filter(
          (sentence) =>
            !/\b(?:tailored trousers?|formal (?:pants|trousers|footwear)|dress shoes?|polished leather)\b/i.test(
              sentence,
            ),
        )
        .join(" ")
        .trim();
      outfitPrompt = `${cleanedPrompt} ${completion}`.trim();
    }
  }

  if (analysis.visibleRegions.hair) {
    const { left, right } = observedFrontHairPlacement(analysis.observed.hair);
    if (left || right) {
      const order = ["cropped", "ear", "jaw", "shoulder", "chest", "waist", "hip"] as const;
      const visibleLength = left === "waist" || right === "waist" ? "waist"
        : left === "chest" || right === "chest" ? "chest" : "shoulder";
      if (order.indexOf(renderHints.overallHairLength) < order.indexOf(visibleLength)) {
        renderHints.overallHairLength = visibleLength;
      }
      renderHints.sideHairLength = "shoulder";
      if (renderHints.sideHairShape !== "flared") renderHints.sideHairShape = "face_framing";
    }
  }
  return { ...analysis, inferred, renderHints, outfitPrompt };
}

/**
 * Preserve nuanced colour words from the analysis instead of collapsing them
 * into the nearest vivid enum swatch. These colours also guide chroma
 * alignment in the deterministic packer, so correcting them here affects all
 * generated UV faces consistently.
 */
export function refineFeatureColorsFromAnalysis(
  analysis: PhotoAnalysis,
  features: Record<string, unknown>,
): Record<string, unknown> {
  const refined = { ...features };
  // Palette recovery may refine a coarse swatch, but not from speculative text.
  // Keep the original analysis intact for provenance and other consumers.
  const paletteFeatures = analysis.canonicalIdentity.features.filter(
    (feature) => feature.confidence !== "low",
  );
  const canonicalText = canonicalIdentityText({
    ...analysis,
    canonicalIdentity: { ...analysis.canonicalIdentity, features: paletteFeatures },
  });
  const faceText = joinedAnalysisText([
    analysis.observed.face,
    analysis.identityPrompt,
    canonicalText,
  ]);
  const observedHairText = joinedAnalysisText([analysis.observed.hair]);
  const hairText = joinedAnalysisText([
    analysis.observed.hair,
    analysis.observed.accessories,
    analysis.identityPrompt,
    analysis.observed.colorPalette,
    canonicalText,
  ]);
  const topText = joinedAnalysisText([
    analysis.observed.clothing,
    analysis.outfitPrompt,
    canonicalText,
  ]);
  const bottomText = joinedAnalysisText([
    analysis.observed.clothing,
    analysis.outfitPrompt,
    analysis.inferred.lowerBody?.value,
    analysis.inferred.lowerBody?.rationale,
    canonicalText,
  ]);
  const shoesText = joinedAnalysisText([
    analysis.observed.clothing,
    analysis.outfitPrompt,
    analysis.inferred.shoes?.value,
    analysis.inferred.shoes?.rationale,
    canonicalText,
  ]);

  // The coarse top enum has no sweatshirt category. Preserve an unambiguous
  // visible sweatshirt's own material without treating a print/speculation as
  // a new garment or changing the existing outer-jacket priority.
  const sweatshirt = observedStandaloneSweatshirt(analysis) ? "|sweatshirt" : "";
  const topGarmentPattern =
    `(?:top|shirt|blouse|sweater|cardigan|jacket|coat|vest|hoodie|dress|tunic|camisole|jersey${sweatshirt})`;
  const dominantTopGarmentPattern =
    `(?:jacket|coat|cardigan|hoodie|sweater|pullover|top|tunic|dress|jersey${sweatshirt})`;
  const lowerGarmentPattern =
    "(?:bottoms?|skirt|skort|shorts|pants|trousers|jeans|culottes)";
  const shoePattern =
    "(?:shoes?|boots?|loafers?|sneakers?|sandals?|mary[-\\s]+janes?)";
  const headCoveringPattern =
    "(?:hijab|head[-\\s]?scarf|head[-\\s]?wrap|turban|veil|kerchief|hair[-\\s]?covering)";

  const outerGarmentText = relevantTextWindows(
    [analysis.observed.clothing, analysis.outfitPrompt],
    /\b(?:jacket|blazer|coat|cardigan|vest|waistcoat)\b/,
    40,
    28,
  );
  const recoveredOuterGarmentColor = outerGarmentText
    ? (recoverNamedColorBeforeItem(
        outerGarmentText,
        "(?:jacket|blazer|coat|cardigan|vest|waistcoat)",
        4,
      ) ??
      recoverNamedColorNearItem(
        outerGarmentText,
        "(?:jacket|blazer|coat|cardigan|vest|waistcoat)",
        4,
      ))
    : null;
  const observedTopText = joinedAnalysisText([analysis.observed.clothing]);
  const observedTopColor =
    recoverNamedColorBeforeItem(
      observedTopText,
      dominantTopGarmentPattern,
      5,
    ) ??
    recoverNamedColorNearItem(observedTopText, dominantTopGarmentPattern) ??
    recoverNamedColorNearItem(observedTopText, topGarmentPattern);
  const recoveredTopColor =
    recoveredOuterGarmentColor ??
    observedTopColor ??
    recoverNamedColorBeforeItem(topText, dominantTopGarmentPattern, 5) ??
    recoverNamedColorNearItem(topText, dominantTopGarmentPattern) ??
    recoverNamedColorNearItem(topText, topGarmentPattern);
  const recoveredInnerShirtColor = recoveredOuterGarmentColor
    ? recoverNamedColorNearItem(
        relevantTextWindows(
          [analysis.observed.clothing, analysis.outfitPrompt],
          /\b(?:shirt|blouse|collar)\b/,
          32,
          24,
        ),
        "(?:shirt|blouse|collar)",
        4,
      )
    : null;
  const denimBottomColor = new RegExp(
    `\\b(?:dark[-\\s]+blue[-\\s]+|blue[-\\s]+)?denim[-\\s]+${lowerGarmentPattern}\\b`,
    "i",
  ).test(bottomText)
    ? CLOTHING_COLORS.denim
    : null;
  // A skirt described as part of a dress inherits that dress's observed color
  // when the skirt itself has no separately stated color.
  const observedBottomColor = recoverNamedColorBeforeItem(observedTopText, lowerGarmentPattern, 5);
  const observedDressColor = analysis.fallbackFeatures.bottomType === "skirt"
    ? recoverNamedColorBeforeItem(observedTopText, "dress", 5) ??
      recoverNamedColorBeforeItem(analysis.outfitPrompt.toLowerCase(), "dress", 5) : null;
  const recoveredNamedBottomColor = observedBottomColor ?? observedDressColor ??
    recoverNamedColorBeforeItem(bottomText, lowerGarmentPattern, 5) ??
    recoverNamedColorNearItem(bottomText, lowerGarmentPattern);
  const recoveredBottomColor =
    recoveredNamedBottomColor &&
    recoveredNamedBottomColor !== CLOTHING_COLORS.blue
      ? recoveredNamedBottomColor
      : (denimBottomColor ?? recoveredNamedBottomColor);
  const recoveredShoesColor = recoverNamedColorNearItem(
    shoesText,
    shoePattern,
    5,
  );
  const recoveredHeadCoveringColor = recoverNamedColorNearItem(
    hairText,
    headCoveringPattern,
  );
  if (recoveredTopColor) refined.topColor = recoveredTopColor;
  if (recoveredInnerShirtColor)
    refined.topAccentColor = recoveredInnerShirtColor;
  if (recoveredBottomColor) refined.bottomColor = recoveredBottomColor;
  if (recoveredShoesColor) refined.shoesColor = recoveredShoesColor;
  if (recoveredHeadCoveringColor) refined.hatColor = recoveredHeadCoveringColor;
  const explicitHeadwearColor = observedHeadwearColor(analysis);
  if (explicitHeadwearColor && !/^#[0-9a-f]{6}$/i.test(analysis.fallbackFeatures.hatColor)) refined.hatColor = explicitHeadwearColor;
  const darkNeutralPattern =
    "(?:dark(?:[-\\s]+colou?red)?|charcoal|monochrome|near[-\\s]+black)";
  const explicitlyDarkVisibleTop = relevantClauseList(
    [
      analysis.observed.clothing,
      analysis.inferred.upperBody?.value,
      analysis.outfitPrompt,
    ],
    /\b(?:top|shirt|blouse|sweater|pullover|cardigan|jacket|coat|vest|hoodie|dress|tunic|camisole|jersey)\b/,
  ).some((clause) =>
    mentionsColorNearItem(clause, darkNeutralPattern, topGarmentPattern, 4),
  );
  if (
    (!recoveredOuterGarmentColor && explicitlyDarkVisibleTop) ||
    (mentionsColorNearItem(topText, darkNeutralPattern, topGarmentPattern, 6) &&
      (!recoveredTopColor || recoveredTopColor === CLOTHING_COLORS.gray))
  ) {
    refined.topColor = "#474a50";
  }
  if (
    mentionsColorNearItem(
      bottomText,
      darkNeutralPattern,
      lowerGarmentPattern,
      6,
    ) &&
    (!recoveredBottomColor || recoveredBottomColor === CLOTHING_COLORS.gray)
  ) {
    refined.bottomColor = "#2e343b";
  }

  if (
    /\b(?:very[-\s]+dark|deep|deep[-\s]+brown|dark[-\s]+brown)[-\s]+skin(?:[-\s]*tone)?\b|\bdark[-\s]+skin(?:[-\s]*tone)?\b/.test(
      faceText,
    )
  ) {
    refined.skinTone = skinToneHex("dark", analysis.renderHints.skinUndertone);
  } else if (
    /\b(?:medium[-\s]+deep|brown)[-\s]+skin(?:[-\s]*tone)?\b/.test(faceText)
  ) {
    refined.skinTone = skinToneHex("brown", analysis.renderHints.skinUndertone);
  } else if (/\btan[-\s]+skin(?:[-\s]*tone)?\b/.test(faceText)) {
    refined.skinTone = skinToneHex("tan", analysis.renderHints.skinUndertone);
  } else if (
    /\bmedium[-\s]+skin(?:[-\s]*tone)?\b/.test(faceText) &&
    !/\bmedium[-\s]+(?:to[-\s]+)?dark[-\s]+skin\b/.test(faceText)
  ) {
    refined.skinTone = skinToneHex(
      "medium",
      analysis.renderHints.skinUndertone,
    );
  } else if (
    /\b(?:very[-\s]+)?(?:pale|fair|porcelain)(?:[-\s]+skin(?:tone)?)?\b/.test(
      faceText,
    )
  ) {
    refined.skinTone = skinToneHex("pale", analysis.renderHints.skinUndertone);
  } else if (
    /\blight(?:[-\s]+(?:warm|cool|neutral|pink|peach|golden|beige|olive))*[-\s]+skin(?:[-\s]*tone)?\b/.test(
      faceText,
    ) &&
    !/\blight[-\s]+(?:to[-\s]+)?medium[-\s]+skin\b/.test(faceText)
  ) {
    // The coarse fallback palette can occasionally classify a softly lit
    // fair portrait as medium. Explicit visual prose is the stronger signal;
    // use a neutral peach light tone instead of the more orange enum swatch.
    refined.skinTone =
      analysis.renderHints.skinUndertone === "neutral"
        ? "#edc8b4"
        : skinToneHex("light", analysis.renderHints.skinUndertone);
  }

  const recoveredHairColor =
    /\b(?:hijab|head[- ]?scarf|head[- ]?wrap|turban|veil|hair covering)\b/.test(
      observedHairText,
    )
      ? null
      : recoverObservedHairColor(observedHairText);
  const neutralHair = observedNeutralHairColor(analysis);
  if (neutralHair) {
    refined.hairColor = neutralHair;
  } else if (recoveredHairColor) {
    refined.hairColor = recoveredHairColor;
  } else if (
    /\b(?:black[- ]and[- ]white|black\s*&\s*white|grayscale|greyscale|monochrome)\b/.test(
      joinedAnalysisText([
        analysis.observed.face,
        analysis.observed.colorPalette,
      ]),
    ) &&
    /\b(?:hair|dreadlocks?|dread[- ]?locks?|locs|braids?|curls?)\b/.test(
      observedHairText,
    )
  ) {
    // A monochrome source does not justify inventing a warm brown hue. A
    // neutral near-black preserves the photographed tonal relationship while
    // remaining honest about unavailable chroma.
    refined.hairColor = "#252525";
  } else if (
    /\b(?:ash(?:y)?|taupe|mushroom|cool[-\s]+toned|muted|rose)[-\s]+brown\b|\bbronde\b/.test(
      hairText,
    )
  ) {
    refined.hairColor = "#765b57";
  }

  const recoveredEyeColor = [
    analysis.observed.face,
    analysis.identityPrompt,
    analysis.canonicalIdentity.overallImpression,
    ...analysis.canonicalIdentity.mustPreserve,
    ...paletteFeatures.flatMap((feature) => [
      feature.feature,
      feature.evidence,
    ]),
  ]
    // Evidence entries are not a continuous sentence. Joining "dark eyes"
    // and "blue shirt" creates an eye-color relation that neither asserts.
    .map((text) => joinedAnalysisText([text]))
    .map(recoverObservedEyeColor)
    .find((color): color is string => color !== null);
  if (recoveredEyeColor) refined.eyeColor = recoveredEyeColor;

  const mutedPinkPattern =
    "(?:(?:dusty|muted|desaturated|smoky|soft|pale|pastel)[-\\s]+(?:rose|pink)|dusty[-\\s]+rose|mauve|old[-\\s]+rose|rose[-\\s]+beige|pink[-\\s]+beige|light[-\\s]+pink(?:\\s*\\/\\s*mauve)?)";
  const mutedTopColorMention = relevantClauseList(
    [analysis.observed.clothing, analysis.outfitPrompt, canonicalText],
    /\b(?:top|shirt|blouse|sweater|cardigan|jacket|coat|vest|hoodie|dress|tunic|camisole|jersey)\b/,
  ).some((clause) =>
    mentionsColorNearItem(clause, mutedPinkPattern, topGarmentPattern, 7),
  );
  if (mutedTopColorMention) {
    refined.topColor = "#b7929d";
  }

  const softBeigePattern =
    "(?:(?:light|soft|muted|pale|cream)[-\\s]+(?:beige|tan)|taupe[-\\s]+beige|beige\\s*\\/\\s*tan|tan\\s*\\/\\s*beige|beige[-\\s]+tan|tan[-\\s]+beige|beige|tan)";
  const beigePatternedLower = relevantClauseList(
    [
      analysis.observed.clothing,
      analysis.inferred.lowerBody?.value,
      analysis.inferred.lowerBodyDesign?.rationale,
      analysis.outfitPrompt,
    ],
    new RegExp(`\\b${lowerGarmentPattern}\\b`, "i"),
  ).some(
    (clause) =>
      mentionsColorNearItem(clause, softBeigePattern, lowerGarmentPattern, 3) &&
      /\b(?:plaid|check(?:ed|ered)?|tartan|light|soft|muted|pale)\b/.test(
        clause,
      ),
  );
  if (beigePatternedLower) {
    refined.bottomColor = "#cbb8a3";
  }

  const creamPattern = "(?:cream|off[-\\s]+white|ivory)";
  if (mentionsColorNearItem(shoesText, creamPattern, shoePattern, 5)) {
    refined.shoesColor = "#e8dfd1";
  }

  return refined;
}

function completeInferredLowerDetails(
  analysis: PhotoAnalysis,
  style: FaceStyle,
): void {
  if (analysis.visibleRegions.lowerBody) {
    completeVisibleLowerDetails(analysis, style);
    return;
  }

  const structuredLower = analysis.inferred.lowerBodyDesign;
  if (structuredLower) {
    style.bottomType = structuredLower.bottomType;
    style.bottomPattern = structuredLower.bottomPattern;
    style.bottomAccent = structuredLower.bottomAccent;
    style.legwear = structuredLower.legwear;
    style.legwearAsymmetry = structuredLower.legwearAsymmetry;
    style.thighAccessory = structuredLower.thighAccessory;
    style.thighAccessorySide = structuredLower.thighAccessorySide;
    style.shoeStyle = structuredLower.shoeStyle;
  }

  const inferredBottomAccentText = relevantClauseList(
    [
      analysis.inferred.lowerBody?.value,
      analysis.inferred.lowerBody?.rationale,
      analysis.outfitPrompt,
    ],
    /\b(?:bottom|bottoms|pants|trousers|jeans|shorts|skirt|skort|culottes|waist|waistband|belt|hem|cuff|side[- ]stripe|ribbon|bow)\b/,
  )
    .filter(
      (clause) =>
        !/\b(?:thigh|upper[- ]leg|garter)\b[\s\S]{0,48}\b(?:bow|ribbon|garter)\b|\b(?:bow|ribbon|garter)\b[\s\S]{0,48}\b(?:thigh|upper[- ]leg|garter)\b/.test(
          clause,
        ),
    )
    .join(" ");
  const inferredText = [
    analysis.inferred.lowerBody?.value,
    analysis.inferred.lowerBody?.rationale,
    analysis.inferred.shoes?.value,
    analysis.outfitPrompt,
  ]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  const topType = style.topType ?? "tshirt";
  const smartCasualTop =
    ["shirt", "sweater", "jacket", "dress"].includes(topType) ||
    (style.outerGarment !== undefined && style.outerGarment !== "none") ||
    (style.neckAccessory !== undefined && style.neckAccessory !== "none");
  const preppyTop =
    (style.outerGarment === "cardigan" || style.outerGarment === "vest") &&
    (style.neckAccessory === "bow" || style.neckAccessory === "collar");
  const structuredGenericLower =
    Boolean(structuredLower) &&
    (style.bottomType ?? "pants") === "pants" &&
    (style.bottomPattern ?? "plain") === "plain" &&
    (style.bottomAccent ?? "none") === "none" &&
    (style.legwear ?? "none") === "none" &&
    (style.thighAccessory ?? "none") === "none" &&
    (style.shoeStyle ?? "sneakers") === "sneakers";

  if (!structuredLower) {
    if (
      /\b(skort|skorts|culotte skirt|pleated culottes|plaid culottes|pleated shorts|plaid shorts)\b/.test(
        inferredText,
      )
    ) {
      style.bottomType = "skirt";
    } else if (
      /\b(skirt|pleated skirt|plaid skirt|tartan skirt)\b/.test(inferredText)
    ) {
      style.bottomType = "skirt";
    } else if (/\b(shorts|short pants|culottes)\b/.test(inferredText)) {
      style.bottomType = "shorts";
    } else if (/\b(jeans|denim)\b/.test(inferredText)) {
      style.bottomType = "jeans";
    } else if (
      /\b(pants|trousers|slacks|chinos|joggers)\b/.test(inferredText)
    ) {
      style.bottomType = "pants";
    } else if ((style.bottomType ?? "pants") === "pants" && preppyTop) {
      style.bottomType = "skirt";
    }

    if (/\b(plaid|checkered|checked|tartan)\b/.test(inferredText)) {
      style.bottomPattern = "plaid";
    } else if (/\b(pleated|pleats|pleat)\b/.test(inferredText)) {
      style.bottomPattern = "pleated";
    } else if (/\b(striped|stripes)\b/.test(inferredText)) {
      style.bottomPattern = "striped";
    } else if (/\b(lace|lacy)\b/.test(inferredText)) {
      style.bottomPattern = "lace";
    }

    if (/\b(ribbon|bow)\b/.test(inferredBottomAccentText)) {
      style.bottomAccent = "ribbon";
    } else if (/\b(belt|belted)\b/.test(inferredBottomAccentText)) {
      style.bottomAccent = "belt";
    } else if (/\b(cuff|cuffed|cuffs)\b/.test(inferredBottomAccentText)) {
      style.bottomAccent = "cuffs";
    } else if (
      /\b(side stripe|side stripes)\b/.test(inferredBottomAccentText)
    ) {
      style.bottomAccent = "side_stripe";
    }

    if (/\b(leg warmer|leg warmers)\b/.test(inferredText)) {
      style.legwear = "leg_warmers";
    } else if (
      /\b(knee high|knee-high|knee highs|knee-highs|over knee|over-knee|over the knee|otk)\b/.test(
        inferredText,
      )
    ) {
      style.legwear = "thigh_highs";
    } else if (
      /\b(thigh high|thigh-high|thigh highs|thigh-highs)\b/.test(inferredText)
    ) {
      style.legwear = "thigh_highs";
    } else if (/\b(stockings|stocking|tights)\b/.test(inferredText)) {
      style.legwear = "stockings";
    } else if (/\b(socks|sock)\b/.test(inferredText)) {
      style.legwear = "socks";
    }

    if ((style.legwear ?? "none") !== "none") {
      const oneSided =
        /\b(one|single|only one|asymmetric|asymmetrical|one-sided)\b/.test(
          inferredText,
        );
      const leftMention =
        /\b(viewer-left|left leg|left-side|left side|left thigh|left sock|left leg warmer)\b/.test(
          inferredText,
        );
      const rightMention =
        /\b(viewer-right|right leg|right-side|right side|right thigh|right sock|right leg warmer)\b/.test(
          inferredText,
        );
      if (leftMention && !rightMention) {
        style.legwearAsymmetry = "left";
      } else if (rightMention && !leftMention) {
        style.legwearAsymmetry = "right";
      } else if (oneSided && (style.legwearAsymmetry ?? "none") === "none") {
        style.legwearAsymmetry = "left";
      } else if (!oneSided && leftMention && rightMention) {
        style.legwearAsymmetry = "both";
      }
    }
  } else if (structuredGenericLower) {
    // Preserve the inferred plain construction. An unseen lower body does not
    // justify adding a new decorative motif merely to increase pixel detail.
    style.bottomAccent = "none";
  }

  const bottomType = style.bottomType ?? "pants";

  if (
    (bottomType === "skirt" || bottomType === "shorts") &&
    (style.bottomPattern ?? "plain") === "plain" &&
    smartCasualTop &&
    !structuredLower
  ) {
    style.bottomPattern =
      style.neckAccessory === "bow" || style.neckAccessory === "collar"
        ? "pleated"
        : "striped";
  }

  if (
    (style.legwear ?? "none") === "none" &&
    (bottomType === "skirt" || bottomType === "shorts") &&
    (style.outerGarment === "cardigan" || style.neckAccessory === "bow") &&
    !structuredLower
  ) {
    style.legwear = "socks";
    style.legwearAsymmetry = "both";
  }
}

function completeVisibleUpperDetails(
  analysis: PhotoAnalysis,
  style: FaceStyle,
): void {
  const upperText = [
    analysis.observed.clothing,
    analysis.observed.accessories,
    analysis.outfitPrompt,
  ]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();

  if (observedStandaloneSweatshirt(analysis)) style.topType = observedStandaloneHoodedSweatshirt(analysis) ? "hoodie" : "sweater";

  if (/\b(cardigan|open cardigan)\b/.test(upperText)) {
    style.outerGarment = "cardigan";
    style.topType = style.topType === "tshirt" ? "shirt" : style.topType;
    style.outerLayer = style.outerLayer === "none" ? "heavy" : style.outerLayer;
  } else if (/\b(open jacket|unbuttoned jacket|jacket)\b/.test(upperText)) {
    style.outerGarment = "open_jacket";
    style.topType = "jacket";
    style.outerLayer = style.outerLayer === "none" ? "heavy" : style.outerLayer;
  } else if (/\b(coat|long coat|overcoat)\b/.test(upperText)) {
    style.outerGarment = "coat";
    style.topType = "jacket";
    style.outerLayer = "heavy";
  } else if (/\b(vest|waistcoat)\b/.test(upperText)) {
    style.outerGarment = "vest";
    style.topType = style.topType === "tshirt" ? "shirt" : style.topType;
    style.outerLayer = style.outerLayer === "none" ? "light" : style.outerLayer;
  }

  if (
    /\b(?:athletic(?:[-\s]+style)?|sports?)[-\s]+(?:shirt|jersey)|\bjersey\b/.test(
      upperText,
    )
  ) {
    style.topType = "jersey";
    // A stale generic texture hint must not turn visible athletic mesh into a
    // cable-knit sweater. Jersey-specific vent/fold clusters are authored by
    // the skin packer, so plain is the correct neutral starting point.
    style.garmentTexture = "plain";
    if (style.outerLayer === "none") style.outerLayer = "light";
    const graphicPattern =
      /\b(?:graphic|badge|emblem|crest|patch|logo|chest[-\s]+mark(?:ing)?)s?\b/;
    style.topGraphic = graphicPattern.test(upperText);
    if (style.topGraphic) {
      style.topGraphicSide = /\bviewer[-\s]+left\b/.test(upperText)
        ? "viewer_left"
        : /\bviewer[-\s]+right\b/.test(upperText)
          ? "viewer_right"
          : "center";
    }
    const accentText = relevantTextWindows(
      [analysis.observed.clothing, analysis.outfitPrompt],
      /\b(?:accent|stripe|marking|trim|graphic|badge|emblem|crest|patch|logo)s?\b/,
      30,
      24,
    );
    style.topAccentColor =
      recoverNamedColorNearItem(
        accentText,
        "(?:accent|stripe|marking|trim|graphic|badge|emblem|crest|patch|logo)s?",
        5,
      ) ?? style.topColor;
  }

  const upperGarmentItemPattern =
    "(?:top|shirt|blouse|sweater|pullover|cardigan|jacket|coat|vest|hoodie|dress|tunic|camisole|jersey)";
  const upperHas = (descriptorPattern: string) =>
    mentionsColorNearItem(
      upperText,
      descriptorPattern,
      upperGarmentItemPattern,
      3,
    );
  const explicitRibbedUpper = upperHas("(?:ribbed)");
  const explicitKnitUpper =
    upperHas("(?:knit|knitted|cable[-\\s]+knit)") ||
    /\b(?:sweater|pullover)\b/.test(upperText);
  if (explicitRibbedUpper || explicitKnitUpper) {
    style.garmentTexture = "knit";
    if (explicitKnitUpper && style.topType === "tshirt") {
      style.topType = "sweater";
    }
  } else if (upperHas("(?:denim)")) {
    style.garmentTexture = "denim";
  } else if (upperHas("(?:leather)")) {
    style.garmentTexture = "leather";
  } else if (upperHas("(?:striped|stripes)")) {
    style.garmentTexture = "striped";
  } else if (upperHas("(?:patterned|floral|plaid|checkered|checked)")) {
    style.garmentTexture = "patterned";
  }

  const explicitSleeveless =
    /\b(?:strapless|tube[-\s]+top|sleeveless|tank(?:[-\s]+top)?|camisole)\b/.test(
      upperText,
    );
  const explicitShortSleeves = /\bshort[-\s]+sleeve(?:d|s)?\b/.test(upperText);
  if (explicitSleeveless) {
    style.sleeveLength = "sleeveless";
  } else if (explicitShortSleeves) {
    style.sleeveLength = "short";
  } else if (
    /\b(?:long[-\s]+sleeve(?:d|s)?|sleeved cardigan|sleeved jacket)\b/.test(
      upperText,
    ) ||
    ["sweater", "hoodie", "jacket"].includes(style.topType ?? "") ||
    ["cardigan", "open_jacket", "coat"].includes(style.outerGarment ?? "")
  ) {
    // Vision models often identify the garment correctly but leave the
    // coarse fallback at its legacy short-sleeve default. A conventional
    // sweater/hoodie/jacket construction is long-sleeved unless the observed
    // prose explicitly says otherwise; this also preserves visible cuffs in
    // upper-body portraits where the wrists fall near the crop edge.
    style.sleeveLength = "long";
  }

  const tieText = relevantTextWindows(
    [
      analysis.observed.clothing,
      analysis.outfitPrompt,
      analysis.identityPrompt,
    ],
    /\b(?:tie|necktie)\b/,
    48,
    28,
  );
  if (tieText) {
    style.neckAccessory = "tie";
    style.neckAccessoryColor =
      recoverNamedColorNearItem(tieText, "(?:tie|necktie)", 4) ??
      (/\bdark\b/.test(tieText) ? CLOTHING_COLORS.black : style.topAccentColor);
    style.neckAccessoryPattern = observedStripedTie(analysis.observed.clothing)
      ? "striped"
      : "plain";
  }
}

function completeVisibleLowerDetails(
  analysis: PhotoAnalysis,
  style: FaceStyle,
): void {
  const visibleText = [
    analysis.observed.clothing,
    analysis.outfitPrompt,
    analysis.identityPrompt,
  ]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();

  if (
    /\b(skort|skorts|culotte skirt|pleated culottes|plaid culottes|pleated shorts|plaid shorts)\b/.test(
      visibleText,
    )
  ) {
    style.bottomType = "skirt";
  } else if (
    /\b(skirt|pleated skirt|plaid skirt|tartan skirt|miniskirt|mini skirt)\b/.test(
      visibleText,
    )
  ) {
    style.bottomType = "skirt";
  } else if (/\b(shorts|short pants|culottes)\b/.test(visibleText)) {
    style.bottomType = "shorts";
  } else if (/\b(jeans|denim)\b/.test(visibleText)) {
    style.bottomType = "jeans";
  } else if (/\b(pants|trousers|slacks|chinos|joggers)\b/.test(visibleText)) {
    style.bottomType = "pants";
  } else if (
    (style.bottomType ?? "pants") === "pants" &&
    (analysis.renderHints.bottomPattern === "pleated" ||
      analysis.renderHints.bottomAccent === "ribbon") &&
    (analysis.renderHints.neckAccessory === "bow" ||
      analysis.renderHints.outerGarment === "cardigan")
  ) {
    style.bottomType = "skirt";
  }

  if (/\b(plaid|checkered|checked|tartan)\b/.test(visibleText)) {
    style.bottomPattern = "plaid";
  } else if (/\b(pleated|pleats|pleat)\b/.test(visibleText)) {
    style.bottomPattern = "pleated";
  } else if (/\b(striped|stripes)\b/.test(visibleText)) {
    style.bottomPattern = "striped";
  } else if (/\b(lace|lacy)\b/.test(visibleText)) {
    style.bottomPattern = "lace";
  }

  const lowerAccentText = relevantClauseList(
    [
      analysis.observed.clothing,
      analysis.outfitPrompt,
      analysis.identityPrompt,
    ],
    /\b(?:bottom|bottoms|pants|trousers|jeans|shorts|skirt|skort|culottes|waist|waistband|belt|hem|cuff|side[- ]stripe|ribbon|bow)\b/,
  )
    .filter(
      (clause) =>
        !/\b(?:thigh|upper[- ]leg|garter)\b[\s\S]{0,48}\b(?:bow|ribbon|garter)\b|\b(?:bow|ribbon|garter)\b[\s\S]{0,48}\b(?:thigh|upper[- ]leg|garter)\b/.test(
          clause,
        ),
    )
    .join(" ");
  if (
    /\b(ribbon|bow)\b/.test(lowerAccentText) &&
    (style.bottomAccent ?? "none") === "none"
  ) {
    style.bottomAccent = "ribbon";
  } else if (/\b(belt|belted)\b/.test(lowerAccentText)) {
    style.bottomAccent = "belt";
  } else if (/\b(cuff|cuffed|cuffs)\b/.test(lowerAccentText)) {
    style.bottomAccent = "cuffs";
  } else if (/\b(side stripe|side stripes)\b/.test(lowerAccentText)) {
    style.bottomAccent = "side_stripe";
  }

  if (/\b(leg warmer|leg warmers)\b/.test(visibleText)) {
    style.legwear = "leg_warmers";
  } else if (
    /\b(knee high|knee-high|knee highs|knee-highs|over knee|over-knee|over the knee|otk)\b/.test(
      visibleText,
    )
  ) {
    style.legwear = "thigh_highs";
  } else if (
    /\b(thigh high|thigh-high|thigh highs|thigh-highs)\b/.test(visibleText)
  ) {
    style.legwear = "thigh_highs";
  } else if (/\b(stockings|stocking|tights)\b/.test(visibleText)) {
    style.legwear = "stockings";
  } else if (/\b(socks|sock)\b/.test(visibleText)) {
    style.legwear = "socks";
  }

  const legwearSideClauses = relevantClauseList(
    [
      analysis.observed.clothing,
      analysis.outfitPrompt,
      analysis.identityPrompt,
    ],
    /\b(leg warmer|leg warmers|knee[- ]?high|over[- ]?knee|otk|thigh[- ]?high|stocking|stockings|tights|sock|socks)\b/,
  );
  const legwearSideText = legwearSideClauses
    .filter(
      (clause) =>
        !/\b(?:no|without|bare|uncovered)\b[\s\S]{0,40}\b(?:leg warmer|leg warmers|knee[- ]?high|over[- ]?knee|otk|thigh[- ]?high|stocking|stockings|tights|sock|socks)\b/.test(
          clause,
        ),
    )
    .join(" ");
  if ((style.legwear ?? "none") !== "none" && legwearSideText) {
    const leftMention = /\b(viewer(?:'s)?[- ]left|left)\b/.test(
      legwearSideText,
    );
    const rightMention = /\b(viewer(?:'s)?[- ]right|right)\b/.test(
      legwearSideText,
    );
    if (leftMention && !rightMention) {
      style.legwearAsymmetry = "left";
    } else if (rightMention && !leftMention) {
      style.legwearAsymmetry = "right";
    } else if (leftMention && rightMention) {
      style.legwearAsymmetry = "both";
    } else if (
      /\b(one|single|asymmetric|asymmetrical|one-sided)\b/.test(legwearSideText)
    ) {
      style.legwearAsymmetry =
        style.legwearAsymmetry === "none" ? "left" : style.legwearAsymmetry;
    }
  }

  if (/\b(dress shoes|mary jane|mary janes|loafers)\b/.test(visibleText)) {
    style.shoeStyle = "dress_shoes";
  } else if (/\b(boots|boot)\b/.test(visibleText)) {
    style.shoeStyle = "boots";
  } else if (/\b(sandals|sandal)\b/.test(visibleText)) {
    style.shoeStyle = "sandals";
  } else if (/\b(sneakers|sneaker|trainers)\b/.test(visibleText)) {
    style.shoeStyle = "sneakers";
  }
}

function completeVisibleAccessoryDetails(
  analysis: PhotoAnalysis,
  style: FaceStyle,
): void {
  const canonicalText = canonicalIdentityText(analysis);
  const accessoryText = [
    analysis.observed.accessories,
    analysis.observed.hair,
    analysis.observed.clothing,
    analysis.outfitPrompt,
    analysis.identityPrompt,
    canonicalText,
  ]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  const hairAccessoryText = [
    analysis.observed.accessories,
    analysis.observed.hair,
    analysis.identityPrompt,
    analysis.outfitPrompt,
    canonicalText,
  ]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  const hairAccessorySideText = relevantClauses(
    [
      analysis.observed.accessories,
      analysis.observed.hair,
      analysis.identityPrompt,
      analysis.outfitPrompt,
      canonicalText,
    ],
    /\b(flower|flowers|floral|hair bow|bow in hair|head bow|hair ribbon|ribbon in hair|head ribbon|hair clip|barrette|hairpin|pin in hair)\b/,
  );

  const directlyObservedGlassesText = relevantTextWindows(
    [analysis.observed.face, analysis.observed.accessories],
    /\b(?:glasses|spectacles|eyeglasses|frames|coke[- ]bottles?)\b/,
    64,
    32,
  );
  const explicitlyNoGlasses =
    !directlyObservedGlassesText &&
    /\b(?:no|without|not wearing)\s+(?:any\s+)?(?:glasses|spectacles|eyeglasses|frames)\b/.test(
      joinedAnalysisText([
        analysis.negativePrompt,
        analysis.observed.accessories,
      ]),
    );
  if (explicitlyNoGlasses) {
    style.glasses = "none";
    style.glassesScale = "normal";
  }
  const glassesText =
    directlyObservedGlassesText || style.glasses !== "none"
      ? relevantClauses(
          [
            analysis.observed.face,
            analysis.observed.accessories,
            analysis.identityPrompt,
            canonicalText,
          ],
          /\b(?:glasses|spectacles|eyeglasses|frames|coke[- ]bottles?)\b/,
        )
      : "";
  if (glassesText) {
    const glassesItemPattern =
      "(?:glasses|spectacles|eyeglasses|frames|coke[-\\s]?bottles?)";
    if (directlyObservedGlassesText) {
      style.glasses = /\bsunglasses?\b/.test(directlyObservedGlassesText)
        ? "sunglasses"
        : /\b(?:round|circular|circle|oval|coke[- ]bottle)\b/.test(
              directlyObservedGlassesText,
            )
          ? "round"
          : "regular";
      style.glassesScale =
        mentionsColorNearItem(
          directlyObservedGlassesText,
          "(?:large|oversized|oversize|thick|heavy)",
          glassesItemPattern,
          4,
        ) || /\bcoke[- ]bottle\b/.test(directlyObservedGlassesText)
          ? "large"
          : "normal";
    }
    // Do not flatten independent evidence into a new colour-to-item relation.
    // Observed clauses take precedence; speculative canonical colours cannot
    // override the structured palette. Preserve clause/field boundaries.
    const observedGlassesColorClauses = relevantClauseList(
      [analysis.observed.accessories, analysis.observed.face],
      /\b(?:glasses|spectacles|eyeglasses|frames)\b/,
    );
    const glassesColorClauses = observedGlassesColorClauses.length > 0
      ? observedGlassesColorClauses
      : relevantClauseList(
          [
            analysis.identityPrompt,
            analysis.canonicalIdentity.overallImpression,
            ...analysis.canonicalIdentity.mustPreserve,
            ...analysis.canonicalIdentity.features
              .filter(feature => feature.confidence !== "low" && feature.category === "accessory")
              .flatMap(feature => [feature.feature, feature.evidence]),
          ],
          /\b(?:glasses|spectacles|eyeglasses|frames)\b/,
        );
    style.glassesColor = glassesColorClauses
      .map(clause => recoverNamedColorNearItem(clause, "(?:glasses|spectacles|eyeglasses|frames)", 5))
      .find(color => color !== null) ?? style.glassesColor;
  }

  const earringPattern = /\b(?:earrings?|ear studs?|hoops?|teardrops?|dangling|dangle|drop earrings?)\b/;
  // Accessory inventories use semicolons between different items and often
  // commas within one item's color/count/side. Keep those local fields together.
  const observedEarringItems = analysis.observed.accessories.toLowerCase().split(/[;.!?\n]+/)
    .filter(clause => earringPattern.test(clause) && !/\b(?:glasses|frames|necklace|choker|bracelet|headband|clips?|hat|cap|scarf|bag|strap|brooch)\b/.test(clause));
  const earringText = observedEarringItems.join(" ") || relevantClauses(
    [
      analysis.observed.accessories,
      analysis.observed.hair,
      analysis.identityPrompt,
      canonicalText,
    ],
    earringPattern,
  );
  if (earringText) {
    style.earrings = /\bteardrop\b/.test(earringText)
      ? "teardrop"
      : /\b(?:dangling|dangle|drop earrings?)\b/.test(earringText)
        ? "drop"
        : /\bhoops?\b/.test(earringText)
          ? "hoop"
          : "stud";
    const silver = observedEarringItems.some(clause => /\bsilver\b/.test(clause));
    const gold = observedEarringItems.some(clause => /\bgold(?:en)?\b/.test(clause));
    style.earringColor =
      (silver && !gold ? "#c7cbd2" : null) ??
      recoverNamedColorBeforeItem(
        earringText,
        "(?:earrings?|ear[-\\s]?studs?|hoops?|teardrops?|pendants?)",
        3,
      ) ??
      recoverNamedColorNearItem(
        earringText,
        "(?:earrings?|ear[-\\s]?studs?|hoops?|teardrops?|pendants?)",
        5,
      ) ??
      style.earringColor;
    const left = /\bviewer(?:'s)?[- ]left\b/.test(earringText);
    const right = /\bviewer(?:'s)?[- ]right\b/.test(earringText);
    style.earringSide =
      left && !right ? "viewer_left" : right && !left ? "viewer_right" : "both";
  }

  if ((style.hairAccessory ?? "none") === "none") {
    if (
      /\b(flower|floral)\b/.test(hairAccessoryText) &&
      /\b(hair|head|clip|accessory|viewer-left|viewer-right|left|right)\b/.test(
        hairAccessoryText,
      )
    ) {
      style.hairAccessory = "flower";
    } else if (/\b(hair bow|bow in hair|head bow)\b/.test(hairAccessoryText)) {
      style.hairAccessory = "bow";
    } else if (
      /\b(hair ribbon|ribbon in hair|head ribbon)\b/.test(hairAccessoryText)
    ) {
      style.hairAccessory = "ribbon";
    } else if (
      /\b(hair clip|barrette|hairpin|pin in hair)\b/.test(hairAccessoryText)
    ) {
      style.hairAccessory = "clip";
    }
  }

  if ((style.hairAccessory ?? "none") !== "none") {
    const sideText = hairAccessorySideText || hairAccessoryText;
    const leftMention =
      /\b(viewer(?:'s)?[- ]left|left side|left hair|left temple)\b/.test(
        sideText,
      );
    const rightMention =
      /\b(viewer(?:'s)?[- ]right|right side|right hair|right temple)\b/.test(
        sideText,
      );
    if (rightMention && !leftMention) {
      style.hairAccessorySide = "right";
    } else if (leftMention && !rightMention) {
      style.hairAccessorySide = "left";
    } else if (/\b(center|middle|top center)\b/.test(sideText)) {
      style.hairAccessorySide = "center";
    }

    const accessoryNames =
      "flower|flowers|floral|hair bow|bow in hair|head bow|hair ribbon|ribbon in hair|head ribbon|hair clip|barrette|hairpin";
    const accessoryColors = [
      "black",
      "brown",
      "white",
      "gray",
      "red",
      "orange",
      "yellow",
      "green",
      "blue",
      "purple",
      "pink",
    ] as const;
    type AccessoryColor = (typeof accessoryColors)[number];
    const closestColor = (
      direction: "before" | "after",
    ): AccessoryColor | null => {
      let best: {
        color: AccessoryColor;
        distance: number;
        index: number;
      } | null = null;
      for (const color of accessoryColors) {
        const pattern =
          direction === "before"
            ? new RegExp(
                `\\b${color}\\b((?:\\s+[a-z-]+){0,3})\\s+(?:${accessoryNames})\\b`,
                "g",
              )
            : new RegExp(
                `\\b(?:${accessoryNames})\\b((?:\\s+[a-z-]+){0,3})\\s+${color}\\b`,
                "g",
              );
        for (const match of sideText.matchAll(pattern)) {
          const end = (match.index ?? 0) + match[0].length;
          if (
            direction === "after" &&
            /^\s+(?:leaf|leaves|foliage|stem|stems)\b/.test(sideText.slice(end))
          ) {
            continue;
          }
          const distance = match[1].trim()
            ? match[1].trim().split(/\s+/).length
            : 0;
          const candidate = { color, distance, index: match.index ?? 0 };
          if (
            best === null ||
            candidate.distance < best.distance ||
            (candidate.distance === best.distance &&
              candidate.index < best.index)
          ) {
            best = candidate;
          }
        }
      }
      return best?.color ?? null;
    };
    // In descriptions such as "pink flowers with green leaves", the petal
    // colour precedes the accessory while the foliage colour follows it.
    // Prefer the closest colour before the accessory and only fall back to a
    // trailing colour when no such petal/bow/clip colour exists.
    const recoveredAccessoryColor =
      closestColor("before") ?? closestColor("after");
    if (recoveredAccessoryColor) {
      style.hairAccessoryColor = recoveredAccessoryColor;
    }
  }

  if ((style.neckAccessory ?? "none") === "none") {
    if (
      /\b(bow collar|neck bow|bow at the neck|bow tie)\b/.test(accessoryText)
    ) {
      style.neckAccessory = "bow";
    } else if (/\b(necktie|tie)\b/.test(accessoryText)) {
      style.neckAccessory = "tie";
    } else if (/\b(scarf)\b/.test(accessoryText)) {
      style.neckAccessory = "scarf";
    } else if (
      /\b(distinct collar|large collar|white collar|collared shirt)\b/.test(
        accessoryText,
      )
    ) {
      style.neckAccessory = "collar";
    }
  }

  if ((style.necklace ?? "none") === "none") {
    if (
      /\b(silver necklace|silver chain|silver pendant)\b/.test(accessoryText)
    ) {
      style.necklace = "silver";
    } else if (
      /\b(gold necklace|gold chain|gold pendant)\b/.test(accessoryText)
    ) {
      style.necklace = "gold";
    } else if (
      /\b(black necklace|dark necklace|dark chain)\b/.test(accessoryText)
    ) {
      style.necklace = "dark";
    }
  }
}

/**
 * The fallback enums are intentionally coarse and can contradict the richer
 * observed/canonical prose. Resolve those conflicts last so high-salience
 * identity cues survive even when the image generator is unavailable.
 */
function completeCanonicalIdentityDetails(
  analysis: PhotoAnalysis,
  style: FaceStyle,
): void {
  const canonicalText = canonicalIdentityText(analysis);
  // Speculative head/face claims cannot override observed appearance after planning.
  // Preserve the original evidence; filter only these late style consumers.
  const headFeatures = analysis.canonicalIdentity.features.filter(
    (feature) => !["hair", "accessory", "face", "silhouette"].includes(feature.category) || feature.confidence !== "low",
  );
  const headCanonicalText = canonicalIdentityText({
    ...analysis,
    canonicalIdentity: {
      ...analysis.canonicalIdentity,
      features: headFeatures,
    },
  });
  const headValues = [
    analysis.observed.hair,
    analysis.observed.accessories,
    analysis.observed.clothing,
    analysis.identityPrompt,
    analysis.outfitPrompt,
    headCanonicalText,
  ];
  const hairIdentityText = joinedAnalysisText(headValues);
  const explicitlyBaldScalp = !observedQualifiedScalpCloseHair(analysis) && relevantClauseList(
    headValues,
    /\b(?:bald|balding|bald[-\s]+top|bare[-\s]+scalp|smooth[-\s]+scalp|receding[-\s]+hairline)\b/,
  ).some(
    (clause) =>
      !/\b(?:not|non[-\s]+bald|not[-\s]+bald|without)\b[^.!?;,]{0,24}\b(?:bald|balding|bare[-\s]+scalp|receding[-\s]+hairline)\b/.test(
        clause,
      ),
  );
  if (
    /\b(?:middle[-\s]+aged|mature|older|senior|elderly|wrinkles?|fine lines?|crow'?s feet)\b/.test(
      hairIdentityText,
    )
  ) {
    style.matureFeatures = true;
  }
  if (
    style.matureFeatures &&
    /\b(?:broad|friendly|warm|gentle|big|wide)[-\s]+smil(?:e|ing)\b|\bsmiling[-\s]+expression\b/.test(
      hairIdentityText,
    )
  ) {
    // A photographed mature smile commonly narrows the eye aperture. At 8x8,
    // retaining the generic two-row almond enum creates oversized dark eye
    // patches and loses the smile lines that actually identify the face.
    style.eyeShape = "narrow";
    style.eyeSize = "small";
  }
  if (
    /\b(?:soft|subtle|light|fine|thin|sparse)(?:[-\s]+(?:soft|subtle|light|fine|thin|sparse|gray|grey|brown|dark)){0,3}[-\s]+eyebrows?\b|\beyebrows?\b[^.!?;,]{0,24}\b(?:soft|subtle|light|fine|thin|sparse)\b/.test(
      hairIdentityText,
    )
  ) {
    style.eyebrowThickness = "thin";
  }
  if (
    /\b(?:angular|chiseled|chiselled|defined)[-\s]+(?:face|facial features?|jaw|jawline|cheekbones?)\b|\b(?:face|jaw|jawline|cheekbones?)\b[^.!?;,]{0,24}\b(?:angular|chiseled|chiselled|defined)\b/.test(
      headCanonicalText,
    )
  ) {
    style.faceShape = "angular";
    style.jawShape = "square";
  }
  if (explicitlyBaldScalp) {
    // A generic compact fallback can still report "short" when the rich
    // identity analysis correctly describes a bare crown with only side/back
    // hair. Treat baldness as head geometry, not a colour cue: otherwise two
    // default hair rows become a full fringe and erase the most salient trait.
    style.hairstyle = "bald";
    style.bangs = "none";
    style.bangsLength = "none";
    style.bangsDensity = "sparse";
    style.fringeOpening = "none";
    style.hairVolume = "flat";
    style.hairSilhouette = "flat";
    style.hairBackShape = "tapered";
    style.overallHairLength = "cropped";
    style.hairPart = "none";
    style.sideHairLength = "short";
    style.sideHairShape = "tapered";
  }
  const longHairConstruction =
    analysis.renderHints.hairBackShape === "long" ||
    ["chest", "waist", "hip"].includes(
      analysis.renderHints.overallHairLength ?? "",
    ) ||
    // A hair noun and its length must share one evidence field/clause.
    // Joining "no side hair" with "long-sleeve shirt" manufactures long
    // hair, even after the same function correctly selected a bald scalp.
    // Keep canonical entries separate too, and never use sleeve length as
    // hair length when both are described in a single sentence.
    relevantClauseList([
      analysis.observed.hair,
      analysis.observed.accessories,
      analysis.observed.clothing,
      analysis.identityPrompt,
      analysis.outfitPrompt,
      analysis.canonicalIdentity.overallImpression,
      ...analysis.canonicalIdentity.mustPreserve,
      ...headFeatures.flatMap(feature => [feature.feature, feature.evidence]),
    ], /\b(?:long(?![-\s–—]+sleeve(?:s|d)?\b)|chest[- ]length|waist[- ]length|hip[- ]length)\b(?:\s+[a-z-]+){0,4}\s+hair\b|\bhair\b(?:\s+[a-z-]+){0,4}\s+\b(?:long(?![-\s–—]+sleeve(?:s|d)?\b)|chest[- ]length|waist[- ]length|hip[- ]length)\b/).length > 0;
  if (
    longHairConstruction &&
    !["bun", "ponytail", "twintails"].includes(style.hairstyle ?? "")
  ) {
    // The compact fallback enum is deliberately coarse and may still say
    // "short" even after focused/canonical analysis confirms a continuous
    // chest- or waist-length construction. Promote the actual compositor
    // category as well as the render hints; otherwise the late short-hair
    // clump pass can overwrite flowers, bows and long face-framing locks.
    style.hairstyle = "long";
    if (
      style.hairVolume !== "flat" &&
      (style.hairTexture === "wavy" ||
        style.hairTexture === "curly" ||
        style.hairTexture === "coily")
    ) {
      // Long textured hair spans the head and torso, where a normal-volume
      // fallback otherwise becomes one flat brown/black slab. Strengthen its
      // authored strand ramp without changing the analysed silhouette.
      style.hairDepthBoost = true;
    }
  }
  if (
    style.hairstyle === "short" &&
    style.hairVolume !== "flat" &&
    style.bangs !== "none" &&
    style.hairPart !== "none" &&
    ["rounded", "swept", "tousled"].includes(style.hairSilhouette ?? "")
  ) {
    // A compact side-parted cut has very little silhouette area at 8x8. Its
    // part, fringe direction and crown clumps therefore need the stronger
    // authored shade ramp by default, not only after a critique retry.
    style.hairDepthBoost = true;
  }
  if (
    style.hairTexture === "curly" &&
    (style.hairVolume === "full" ||
      /\b(?:voluminous|full|big|thick|abundant)\b[^.!?;,]{0,36}\b(?:curl|curly|curls|hair)\b|\b(?:curl|curly|curls)\b[^.!?;,]{0,36}\b(?:voluminous|full|big|thick|abundant)\b/.test(
        hairIdentityText,
      ))
  ) {
    style.hairSilhouette = "tousled";
  }
  if (
    /\b(?:dreadlocks?|dread[- ]locks?|locs|locked hair)\b/.test(
      hairIdentityText,
    )
  ) {
    const explicitlyShort =
      /\b(?:short|cropped|ear[- ]length|chin[- ]length)\b(?:\s+[a-z-]+){0,3}\s+\b(?:dreadlocks?|locs)\b|\b(?:dreadlocks?|locs)\b(?:\s+[a-z-]+){0,3}\s+\b(?:short|cropped|ear[- ]length|chin[- ]length)\b/.test(
        hairIdentityText,
      );
    style.hairStructure = "locs";
    style.hairstyle = explicitlyShort ? "medium" : "long";
    style.hairTexture = "coily";
    style.hairVolume = "full";
    style.hairSilhouette = "tousled";
    style.sideHairLength = explicitlyShort ? "jaw" : "shoulder";
    style.hairBackShape = explicitlyShort ? "rounded" : "long";
    style.overallHairLength = explicitlyShort ? "jaw" : "chest";
  } else if (
    /\b(?:box braids?|cornrows?|braided hair)\b/.test(hairIdentityText)
  ) {
    style.hairStructure = "braids";
    style.hairTexture = "coily";
  }
  const headCoveringEvidence = relevantClauseList(
    // Keep independent canonical claims separate. Mere hair/scarf proximity
    // (even in one sentence) does not establish a head-covering relationship.
    // Otherwise a neck scarf replaces brown hair with the unused hat palette.
    [
      ...headValues.slice(0, -1),
      analysis.canonicalIdentity.overallImpression,
      ...analysis.canonicalIdentity.mustPreserve,
      ...headFeatures.flatMap(feature => [feature.feature, feature.evidence]),
    ],
    /\b(?:hijab|head[- ]?scarf|head[- ]?wrap|turban|veil|kerchief|hair[- ]?covering|scarf\s+(?:(?:is|worn|wrapped|draped)\s+){0,2}(?:over|around|on|covering)\s+(?:the\s+)?(?:head|hair)|(?:head|hair)\s+(?:is\s+)?(?:covered|wrapped)\s+(?:with|by|in)\s+(?:a\s+)?(?:[a-z-]+\s+){0,2}scarf)\b/,
  ).filter(
    (clause) =>
      !/\b(?:no|not wearing|without|removed|bareheaded)\b[^.!?;,]{0,30}\b(?:hijab|head[- ]?scarf|head[- ]?wrap|turban|veil|kerchief|covering)\b/.test(
        clause,
      ),
  );

  if (headCoveringEvidence.length > 0) {
    const headText = headCoveringEvidence.join(" ");
    const itemPattern =
      "(?:hijab|head[-\\s]?scarf|head[-\\s]?wrap|turban|veil|kerchief|hair[-\\s]?covering|scarf)";
    const recoveredPrimary = recoverNamedColorNearItem(headText, itemPattern);
    if (recoveredPrimary) style.hatColor = recoveredPrimary;
    const primary = style.hatColor?.toLowerCase();
    const recoveredPatternColor = recoverNamedColorNearItem(
      headText,
      "(?:paisley(?:[-\\s]+like)?|pattern|print|motif|ornament)",
      5,
    );
    const recoveredAccentColor = recoverNamedColorNearItem(
      headText,
      "(?:accent|section|panel|block|patch)",
      5,
    );
    const secondaryColor = extractNamedColors(headText).find(
      (color) => color.toLowerCase() !== primary,
    );
    const accentEvidence = relevantClauses(
      headCoveringEvidence,
      /\b(?:accent|section|panel|block|patch)\b/,
    );

    style.hat = "headscarf";
    style.earExposure = "covered";
    style.headCoveringPatternColor = recoveredPatternColor ?? secondaryColor;
    style.headCoveringAccentColor = recoveredAccentColor ?? undefined;
    style.headCoveringAccentSide = /\bviewer(?:'s)?[- ]right\b/.test(
      accentEvidence,
    )
      ? "viewer_right"
      : /\bviewer(?:'s)?[- ]left\b/.test(accentEvidence)
        ? "viewer_left"
        : recoveredAccentColor
          ? "center"
          : undefined;
    style.headCoveringPattern = /\bpaisley\b/.test(headText)
      ? "paisley"
      : /\b(?:floral|flowered|flower print)\b/.test(headText)
        ? "floral"
        : /\b(?:stripe|striped)\b/.test(headText)
          ? "striped"
          : /\b(?:geometric|diamond|chevron)\b/.test(headText)
            ? "geometric"
            : /\b(?:patterned|print|motif|ornamented|decorated)\b/.test(
                  headText,
                )
              ? "patterned"
              : "plain";

    // A floral/patterned textile is not automatically a flower hair clip, and
    // a head scarf is not the same structure as a neck scarf.
    if (
      style.hairAccessory === "flower" &&
      !/\b(?:flower clip|flower pin|flower brooch|separate flower|3d flower)\b/.test(
        headText,
      )
    ) {
      style.hairAccessory = "none";
    }
    if (style.neckAccessory === "scarf") style.neckAccessory = "none";
  }

  const outfitText = joinedAnalysisText([
    analysis.observed.clothing,
    analysis.outfitPrompt,
    analysis.identityPrompt,
    analysis.inferred.upperBody?.value,
    analysis.inferred.upperBody?.rationale,
    analysis.inferred.lowerBody?.value,
    analysis.inferred.lowerBody?.rationale,
    canonicalText,
  ]);

  if (
    /\b(?:maxi|ankle[- ]length|floor[- ]length|full[- ]length)\s+skirt\b/.test(
      outfitText,
    ) ||
    /\b(?:long)\b(?:\s+[a-z-]+){0,3}\s+\bskirt\b/.test(outfitText) ||
    /\bskirt\b(?:\s+[a-z-]+){0,3}\s+\b(?:ankle[- ]length|floor[- ]length|full[- ]length|long)\b/.test(
      outfitText,
    )
  ) {
    style.bottomType = "skirt";
    style.bottomLength = "long";
  } else if (/\b(?:midi|knee[- ]length)\s+skirt\b/.test(outfitText)) {
    style.bottomType = "skirt";
    style.bottomLength = "knee";
  } else if (/\b(?:mini|short)\s+skirt\b/.test(outfitText)) {
    style.bottomType = "skirt";
    style.bottomLength = "short";
  } else if (/\b(?:skirt|skort)\b/.test(outfitText)) {
    style.bottomType = "skirt";
  }

  if (
    /\b(?:athletic(?:[-\s]+style)?|sports?)[-\s]+(?:shirt|jersey)|\bjersey\b/.test(
      outfitText,
    )
  )
    style.topType = "jersey";
  else if (/\b(?:tunic)\b/.test(outfitText)) style.topType = "tunic";
  else if (/\b(?:hoodie)\b/.test(outfitText)) style.topType = "hoodie";
  else if (/\b(?:sweater|pullover)\b/.test(outfitText))
    style.topType = "sweater";
  else if (/\b(?:blouse)\b/.test(outfitText)) style.topType = "blouse";
  else if (/\b(?:shirt)\b/.test(outfitText)) style.topType = "shirt";

  if (/\b(?:long[- ]sleeved?|long sleeves?)\b/.test(outfitText)) {
    style.sleeveLength = "long";
  }
}

function relevantClauses(
  values: Array<string | null | undefined>,
  relevant: RegExp,
): string {
  return relevantClauseList(values, relevant).join(" ");
}

function relevantTextWindows(
  values: Array<string | null | undefined>,
  relevant: RegExp,
  before = 56,
  after = 32,
): string {
  const flags = `${relevant.flags.replace(/g/g, "")}g`;
  return values
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => {
      const text = value.toLowerCase();
      return Array.from(text.matchAll(new RegExp(relevant.source, flags))).map(
        (match) => {
          const start = match.index ?? 0;
          return text.slice(
            Math.max(0, start - before),
            Math.min(text.length, start + match[0].length + after),
          );
        },
      );
    })
    .join(" ");
}

function relevantClauseList(
  values: Array<string | null | undefined>,
  relevant: RegExp,
): string[] {
  return values
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => value.toLowerCase().split(/[.!?;,\n]+/))
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0 && relevant.test(clause));
}

export function fallbackFeaturesToHex(
  raw: FallbackFeatures,
  skinUndertone: SkinUndertone = "neutral",
): Record<string, unknown> {
  const source = raw as unknown as Record<string, unknown>;
  return {
    ...source,
    skinTone: skinToneHex(source.skinTone, skinUndertone),
    hairColor: paletteHex(
      source.hairColor,
      HAIR_COLORS,
      HAIR_COLORS["dark-brown"],
    ),
    eyeColor: paletteHex(source.eyeColor, EYE_COLORS, EYE_COLORS["dark-brown"]),
    glassesColor: paletteHex(
      source.glassesColor,
      CLOTHING_COLORS,
      CLOTHING_COLORS.black,
    ),
    hatColor: paletteHex(source.hatColor, CLOTHING_COLORS, CLOTHING_COLORS.red),
    topColor: paletteHex(
      source.topColor,
      CLOTHING_COLORS,
      CLOTHING_COLORS.blue,
    ),
    topAccentColor: paletteHex(
      source.topAccentColor,
      CLOTHING_COLORS,
      CLOTHING_COLORS.white,
    ),
    bottomColor: paletteHex(
      source.bottomColor,
      CLOTHING_COLORS,
      CLOTHING_COLORS.denim,
    ),
    shoesColor: paletteHex(
      source.shoesColor,
      CLOTHING_COLORS,
      CLOTHING_COLORS.white,
    ),
  };
}
