"""End-to-end Vietnamese License Plate Recognition Engine (YOLO + RapidOCR).

Stage 1: Ultralytics YOLO (best.pt or best.onnx) localizes the license plate.
Stage 2: Multi-variant crop preprocessing (padding, upscale, deskew, CLAHE)
         + RapidOCR (PaddleOCR PP-OCRv4 ONNX) extracts text.
Stage 3: Vietnamese plate normalization & confidence scoring via plate_parser.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from plate_parser import ParsedPlate, normalize_vn_plate, sort_ocr_boxes_vn_plate


@dataclass
class PlateRecognitionResult:
    success: bool
    plate_formatted: str
    plate_clean: str
    plate_raw: str
    plate_valid: bool
    province_valid: bool
    plate_pattern: str
    plate_type: str
    confidence: float
    det_confidence: float
    ocr_confidence: float
    bbox: list[int]
    latency_ms: float
    message: str = ""
    all_detections: list[dict[str, Any]] | None = None


def _estimate_deskew_angle(crop_bgr: np.ndarray, max_abs_angle: float = 15.0) -> float:
    """Estimate small tilt angle (degrees) of a cropped license plate safely."""
    gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
    blur = cv2.GaussianBlur(gray, (5, 5), 0)
    edges = cv2.Canny(blur, 50, 150)

    lines = cv2.HoughLinesP(
        edges,
        rho=1,
        theta=np.pi / 180.0,
        threshold=max(20, int(crop_bgr.shape[1] * 0.25)),
        minLineLength=max(20, int(crop_bgr.shape[1] * 0.35)),
        maxLineGap=10,
    )
    if lines is None:
        return 0.0

    angles: list[float] = []
    for line in lines.reshape(-1, 4):
        x1, y1, x2, y2 = [float(v) for v in line]
        dx = x2 - x1
        dy = y2 - y1
        if abs(dx) < 1e-3:
            continue
        ang = math.degrees(math.atan2(dy, dx))
        if abs(ang) <= max_abs_angle:
            angles.append(ang)

    if not angles:
        return 0.0
    angles.sort()
    return float(angles[len(angles) // 2])


def _rotate_image(img: np.ndarray, angle_deg: float) -> np.ndarray:
    if abs(angle_deg) < 1.2:
        return img
    h, w = img.shape[:2]
    center = (w / 2.0, h / 2.0)
    mat = cv2.getRotationMatrix2D(center, angle_deg, 1.0)
    return cv2.warpAffine(
        img,
        mat,
        (w, h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )


def _enhance_plate_clahe(img_bgr: np.ndarray) -> np.ndarray:
    """Enhance local contrast for dark garage / headlight glare plates."""
    lab = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2LAB)
    l_ch, a_ch, b_ch = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(4, 4))
    l_eq = clahe.apply(l_ch)
    merged = cv2.merge((l_eq, a_ch, b_ch))
    enhanced = cv2.cvtColor(merged, cv2.COLOR_LAB2BGR)
    # Mild unsharp mask
    blur = cv2.GaussianBlur(enhanced, (0, 0), sigmaX=1.2)
    return cv2.addWeighted(enhanced, 1.35, blur, -0.35, 0)


def _prepare_ocr_variants(crop_bgr: np.ndarray) -> list[np.ndarray]:
    """Generate padded & upscaled image variants for robust RapidOCR detection."""
    h, w = crop_bgr.shape[:2]
    if h < 96:
        scale = 96.0 / max(h, 1)
        upscaled = cv2.resize(
            crop_bgr,
            (int(round(w * scale)), int(round(h * scale))),
            interpolation=cv2.INTER_CUBIC,
        )
    else:
        upscaled = crop_bgr.copy()

    # White padding around tight plate crop drastically improves PaddleOCR/RapidOCR recall
    pad = max(16, int(round(upscaled.shape[0] * 0.18)))

    def add_border(im: np.ndarray) -> np.ndarray:
        return cv2.copyMakeBorder(
            im, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=(245, 245, 245)
        )

    variants = [add_border(upscaled)]

    # Variant 2: Deskewed + CLAHE contrast enhanced
    angle = _estimate_deskew_angle(upscaled)
    deskewed = _rotate_image(upscaled, angle)
    enhanced = _enhance_plate_clahe(deskewed)
    variants.append(add_border(enhanced))

    return variants


class VNLicensePlateRecognizer:
    """Production YOLO + RapidOCR recognizer for Vietnamese license plates."""

    def __init__(
        self,
        weights_path: str | Path,
        det_conf: float = 0.35,
        det_iou: float = 0.45,
        imgsz: int = 640,
        device: str | None = None,
    ) -> None:
        self.weights_path = Path(weights_path)
        if not self.weights_path.exists():
            raise FileNotFoundError(
                f"Không tìm thấy file trọng số YOLO tại: {self.weights_path}. "
                "Hãy tải best.pt hoặc best.onnx từ Google Colab Pro đặt vào thư mục ai/weights/."
            )

        from ultralytics import YOLO
        from rapidocr_onnxruntime import RapidOCR

        self.det_conf = det_conf
        self.det_iou = det_iou
        self.imgsz = imgsz
        self.device = device

        self.detector = YOLO(str(self.weights_path), task="detect")
        self.ocr = RapidOCR()

    def _run_ocr_on_crop(self, crop_bgr: np.ndarray) -> tuple[ParsedPlate, float, str]:
        h, w = crop_bgr.shape[:2]
        aspect = w / max(h, 1)
        variants = _prepare_ocr_variants(crop_bgr)

        best_score = -1.0
        best_parsed = normalize_vn_plate("")
        best_conf = 0.0
        best_layout = "2_LINE" if aspect < 2.1 else "1_LINE"

        for idx, variant in enumerate(variants):
            ocr_out, _ = self.ocr(variant)
            if not ocr_out:
                continue

            raw_text, avg_conf, layout = sort_ocr_boxes_vn_plate(ocr_out, crop_aspect_ratio=aspect)
            parsed = normalize_vn_plate(raw_text)

            # Ranking prioritizes valid VN plate format + valid province code + high OCR confidence
            score = avg_conf
            if parsed.valid:
                score += 1.0
            if parsed.province_valid:
                score += 0.35

            if score > best_score:
                best_score = score
                best_parsed = parsed
                best_conf = avg_conf
                best_layout = layout

            # Early exit if first pass already produced a high-confidence valid VN plate
            if idx == 0 and parsed.valid and parsed.province_valid and avg_conf >= 0.90:
                break

        return best_parsed, float(best_conf), best_layout

    def recognize_bgr(
        self,
        image_bgr: np.ndarray,
        return_annotated: bool = False,
    ) -> tuple[PlateRecognitionResult, np.ndarray | None]:
        t0 = time.perf_counter()
        if image_bgr is None or image_bgr.size == 0:
            return (
                PlateRecognitionResult(
                    success=False,
                    plate_formatted="",
                    plate_clean="",
                    plate_raw="",
                    plate_valid=False,
                    province_valid=False,
                    plate_pattern="EMPTY_IMAGE",
                    plate_type="UNKNOWN",
                    confidence=0.0,
                    det_confidence=0.0,
                    ocr_confidence=0.0,
                    bbox=[],
                    latency_ms=0.0,
                    message="Ảnh đầu vào rỗng hoặc không hợp lệ.",
                ),
                None,
            )

        h_img, w_img = image_bgr.shape[:2]
        predict_kwargs: dict[str, Any] = {
            "source": image_bgr,
            "conf": self.det_conf,
            "iou": self.det_iou,
            "imgsz": self.imgsz,
            "verbose": False,
        }
        if self.device:
            predict_kwargs["device"] = self.device

        results = self.detector.predict(**predict_kwargs)
        boxes = results[0].boxes if results and len(results) > 0 else None

        if boxes is None or len(boxes) == 0:
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            annotated = image_bgr.copy() if return_annotated else None
            return (
                PlateRecognitionResult(
                    success=False,
                    plate_formatted="",
                    plate_clean="",
                    plate_raw="",
                    plate_valid=False,
                    province_valid=False,
                    plate_pattern="NO_PLATE_DETECTED",
                    plate_type="UNKNOWN",
                    confidence=0.0,
                    det_confidence=0.0,
                    ocr_confidence=0.0,
                    bbox=[],
                    latency_ms=latency_ms,
                    message="Không phát hiện vùng biển số xe trong ảnh.",
                    all_detections=[],
                ),
                annotated,
            )

        candidates: list[dict[str, Any]] = []
        for b in boxes:
            x1, y1, x2, y2 = [float(v) for v in b.xyxy[0].tolist()]
            det_conf = float(b.conf[0].item())
            bw, bh = x2 - x1, y2 - y1

            # Pad 5% around detected plate to avoid clipping border digits
            px = max(2.0, bw * 0.05)
            py = max(2.0, bh * 0.06)
            cx1 = max(0, int(math.floor(x1 - px)))
            cy1 = max(0, int(math.floor(y1 - py)))
            cx2 = min(w_img, int(math.ceil(x2 + px)))
            cy2 = min(h_img, int(math.ceil(y2 + py)))

            crop = image_bgr[cy1:cy2, cx1:cx2]
            if crop.size == 0:
                continue

            parsed, ocr_conf, layout = self._run_ocr_on_crop(crop)
            combined_conf = round(det_conf * ocr_conf, 4)

            rank_score = combined_conf + (1.0 if parsed.valid else 0.0) + (0.25 if parsed.province_valid else 0.0)
            candidates.append({
                "rank_score": rank_score,
                "parsed": parsed,
                "det_conf": round(det_conf, 4),
                "ocr_conf": round(ocr_conf, 4),
                "combined_conf": combined_conf,
                "layout": layout,
                "bbox": [int(round(x1)), int(round(y1)), int(round(x2)), int(round(y2))],
            })

        if not candidates:
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return (
                PlateRecognitionResult(
                    success=False,
                    plate_formatted="",
                    plate_clean="",
                    plate_raw="",
                    plate_valid=False,
                    province_valid=False,
                    plate_pattern="CROP_FAILED",
                    plate_type="UNKNOWN",
                    confidence=0.0,
                    det_confidence=0.0,
                    ocr_confidence=0.0,
                    bbox=[],
                    latency_ms=latency_ms,
                    message="Phát hiện vùng biển số nhưng không cắt được ảnh hợp lệ.",
                    all_detections=[],
                ),
                image_bgr.copy() if return_annotated else None,
            )

        candidates.sort(key=lambda c: c["rank_score"], reverse=True)
        best = candidates[0]
        parsed: ParsedPlate = best["parsed"]
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        annotated = None
        if return_annotated:
            annotated = image_bgr.copy()
            for idx, cand in enumerate(candidates):
                bx1, by1, bx2, by2 = cand["bbox"]
                color = (16, 185, 129) if idx == 0 else (245, 158, 11)
                cv2.rectangle(annotated, (bx1, by1), (bx2, by2), color, 2)
                label = f"{cand['parsed'].formatted or '?'} ({cand['combined_conf'] * 100:.1f}%)"
                (tw, th), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, 0.7, 2)
                ty = max(th + 8, by1 - 6)
                cv2.rectangle(annotated, (bx1, ty - th - 8), (bx1 + tw + 10, ty + 4), color, -1)
                cv2.putText(
                    annotated,
                    label,
                    (bx1 + 5, ty - 2),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.7,
                    (255, 255, 255),
                    2,
                    cv2.LINE_AA,
                )

        summary_list = [
            {
                "plate_formatted": c["parsed"].formatted,
                "plate_clean": c["parsed"].clean,
                "plate_valid": c["parsed"].valid,
                "confidence": c["combined_conf"],
                "bbox": c["bbox"],
            }
            for c in candidates
        ]

        res = PlateRecognitionResult(
            success=bool(parsed.clean),
            plate_formatted=parsed.formatted,
            plate_clean=parsed.clean,
            plate_raw=parsed.raw,
            plate_valid=parsed.valid,
            province_valid=parsed.province_valid,
            plate_pattern=parsed.plate_pattern,
            plate_type=best["layout"],
            confidence=best["combined_conf"],
            det_confidence=best["det_conf"],
            ocr_confidence=best["ocr_conf"],
            bbox=best["bbox"],
            latency_ms=latency_ms,
            message="Nhận diện biển số thành công." if parsed.valid else "Đọc được ký tự nhưng chưa khớp chuẩn biển số VN.",
            all_detections=summary_list,
        )
        return res, annotated

    def recognize_file(
        self,
        image_path: str | Path,
        return_annotated: bool = False,
    ) -> tuple[PlateRecognitionResult, np.ndarray | None]:
        img_bytes = np.fromfile(str(image_path), dtype=np.uint8)
        image_bgr = cv2.imdecode(img_bytes, cv2.IMREAD_COLOR)
        return self.recognize_bgr(image_bgr, return_annotated=return_annotated)


def encode_image_base64_jpeg(image_bgr: np.ndarray, quality: int = 85) -> str:
    ok, buf = cv2.imencode(".jpg", image_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        return ""
    return base64.b64encode(buf.tobytes()).decode("ascii")


def main() -> None:
    parser = argparse.ArgumentParser(description="Smart Parking VN License Plate Recognizer CLI")
    parser.add_argument("--weights", default="weights/best.pt", help="Đường dẫn tới best.pt hoặc best.onnx")
    parser.add_argument("--image", required=True, help="Đường dẫn ảnh xe cần nhận diện")
    parser.add_argument("--save", default="", help="Đường dẫn lưu ảnh đã vẽ khung kết quả (tuỳ chọn)")
    parser.add_argument("--conf", type=float, default=0.35, help="Ngưỡng confidence YOLO")
    args = parser.parse_args()

    engine = VNLicensePlateRecognizer(weights_path=args.weights, det_conf=args.conf)
    result, annotated = engine.recognize_file(args.image, return_annotated=bool(args.save))
    print(json.dumps(asdict(result), ensure_ascii=False, indent=2))
    if args.save and annotated is not None:
        Path(args.save).parent.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(args.save, annotated)
        print(f"Đã lưu ảnh kết quả tại: {args.save}")


if __name__ == "__main__":
    main()
