/**
 * 사진 품질 체크 결과 화면: PASS / WARN / FAIL.
 */

import { useEffect, useState } from "react";
import { JumpBlocks } from "../components/pixel/JumpBlocks";
import { PixelBadge } from "../components/pixel/PixelBadge";
import { PixelButton } from "../components/pixel/PixelButton";
import { PixelPanel } from "../components/pixel/PixelPanel";
import {
  checkImageQuality,
  prepareRotatedPhotoForUpload,
  type PreparedPhotoUpload,
  type QualityCheckResult,
} from "../lib/imageQuality";

interface QualityCheckPageProps {
  photoDataUrl: string;
  onContinue: (corrected?: PreparedPhotoUpload) => void;
  onReselect: () => void;
}

export function QualityCheckPage({
  photoDataUrl,
  onContinue,
  onReselect,
}: QualityCheckPageProps) {
  const [result, setResult] = useState<QualityCheckResult | null>(null);
  const [rotation, setRotation] = useState<{ turns: number; photo?: PreparedPhotoUpload }>({ turns: 0 });
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState(false);

  async function rotatePhoto() {
    setRotating(true);
    setRotateError(false);
    const turns = (rotation.turns + 1) % 4;
    try {
      const photo = turns ? await prepareRotatedPhotoForUpload(photoDataUrl, turns) : undefined;
      setRotation({ turns, photo });
    } catch {
      setRotateError(true);
    } finally {
      setRotating(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    checkImageQuality(photoDataUrl).then((r) => {
      if (!cancelled) {
        setResult(r);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [photoDataUrl]);

  if (!result) {
    return (
      <div
        className="px-screen px-screen--center"
        style={{ alignItems: "center" }}
      >
        <JumpBlocks />
        <p className="px-subtitle">사진을 확인하고 있어요…</p>
      </div>
    );
  }

  const badge =
    result.verdict === "pass" ? (
      <PixelBadge tone="green">사용 가능</PixelBadge>
    ) : result.verdict === "warn" ? (
      <PixelBadge tone="gold">주의</PixelBadge>
    ) : (
      <PixelBadge tone="red">사용 불가</PixelBadge>
    );

  return (
    <div className="px-screen">
      <h1 className="px-title">이 사진으로 시작할까요?</h1>
      <p className="px-subtitle">
        얼굴과 머리, 옷차림을 바탕으로 스킨을 만들어요.
      </p>

      <div style={{ textAlign: "center" }}>
        <img src={rotation.photo?.analysisDataUrl ?? photoDataUrl} alt="업로드한 사진" className="quality-photo" />
        <div>
          <PixelButton variant="ghost" disabled={rotating} onClick={rotatePhoto}>
            사진 90° 돌리기
          </PixelButton>
          {rotateError && <p role="alert" className="px-subtitle">사진을 돌리지 못했어요. 다시 시도해 주세요.</p>}
        </div>
      </div>

      <div style={{ textAlign: "center" }}>{badge}</div>

      <PixelPanel>
        {result.messages.map((message) => (
          <p
            key={message}
            style={{ margin: "4px 0", fontSize: 13, lineHeight: 1.7 }}
          >
            {result.verdict === "pass"
              ? "✅"
              : result.verdict === "warn"
                ? "⚠️"
                : "❌"}{" "}
            {message}
          </p>
        ))}
      </PixelPanel>

      <div className="px-spacer" />

      {result.verdict !== "fail" && (
        <PixelButton disabled={rotating} onClick={() => onContinue(rotation.photo)}>
          {result.verdict === "warn" ? "그래도 계속하기" : "스킨 만들기 시작"}
        </PixelButton>
      )}
      <PixelButton variant="ghost" onClick={onReselect}>
        다른 사진 올리기
      </PixelButton>
    </div>
  );
}
