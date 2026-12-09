"""FastAPI HTTP Service for Smart Parking License Plate Recognition (W17 & W18).

Node-RED calls POST /api/recognize with a vehicle image, request_id, card_id,
and direction (ENTRY | EXIT), and receives structured JSON with the formatted
Vietnamese plate and confidence score.

Run locally:
    uvicorn api_server:app --host 0.0.0.0 --port 8000 --reload
"""

from __future__ import annotations

import base64
import os
from dataclasses import asdict
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from lpr_engine import VNLicensePlateRecognizer, encode_image_base64_jpeg
from plate_parser import compare_plates

AI_DIR = Path(__file__).resolve().parent
DEFAULT_WEIGHTS_PT = AI_DIR / "weights" / "best.pt"
DEFAULT_WEIGHTS_ONNX = AI_DIR / "weights" / "best.onnx"


def _resolve_weights_path() -> Path:
    env_path = os.getenv("LPR_WEIGHTS_PATH", "").strip()
    if env_path:
        return Path(env_path)
    if DEFAULT_WEIGHTS_ONNX.exists():
        return DEFAULT_WEIGHTS_ONNX
    return DEFAULT_WEIGHTS_PT


app = FastAPI(
    title="HCMUS Smart Parking • VN License Plate AI API",
    description="Dịch vụ nhận dạng biển số xe ô tô Việt Nam (YOLO + RapidOCR PP-OCRv4) cho Node-RED & Web 3D.",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_engine: VNLicensePlateRecognizer | None = None
_engine_error: str | None = None


def get_engine() -> VNLicensePlateRecognizer:
    global _engine, _engine_error
    if _engine is not None:
        return _engine

    weights = _resolve_weights_path()
    try:
        _engine = VNLicensePlateRecognizer(
            weights_path=weights,
            det_conf=float(os.getenv("LPR_DET_CONF", "0.35")),
            imgsz=int(os.getenv("LPR_IMGSZ", "640")),
            device=os.getenv("LPR_DEVICE") or None,
        )
        _engine_error = None
        return _engine
    except Exception as exc:  # pragma: no cover - runtime weight/device check
        _engine_error = str(exc)
        raise HTTPException(status_code=503, detail=f"AI engine chưa sẵn sàng: {exc}") from exc


class Base64RecognizeRequest(BaseModel):
    image_base64: str = Field(..., description="Ảnh mã hoá Base64 (có thể kèm prefix data:image/...;base64,)")
    request_id: str = Field(default="", description="Mã yêu cầu từ Node-RED để ghép với lượt RFID")
    card_id: str = Field(default="", description="UID thẻ RFID tương ứng (tuỳ chọn)")
    direction: str = Field(default="ENTRY", description="Chiều xe: ENTRY hoặc EXIT")
    return_annotated: bool = Field(default=False, description="Có trả ảnh vẽ bbox dạng base64 hay không")


class ComparePlatesRequest(BaseModel):
    entry_plate: str = Field(..., description="Biển số đọc được lúc xe vào")
    exit_plate: str = Field(..., description="Biển số đọc được lúc xe ra")
    card_id: str = Field(default="", description="UID thẻ RFID")
    request_id: str = Field(default="", description="Mã yêu cầu đối soát")


@app.get("/health")
def health() -> dict[str, Any]:
    weights = _resolve_weights_path()
    return {
        "status": "ok" if weights.exists() else "waiting_weights",
        "weights_path": str(weights),
        "weights_exists": weights.exists(),
        "engine_loaded": _engine is not None,
        "engine_error": _engine_error,
    }


@app.post("/api/recognize")
async def recognize_upload(
    file: UploadFile = File(..., description="Ảnh chụp xe từ CAM_IN hoặc CAM_OUT"),
    request_id: str = Form(default=""),
    card_id: str = Form(default=""),
    direction: str = Form(default="ENTRY"),
    return_annotated: bool = Form(default=False),
) -> dict[str, Any]:
    raw_bytes = await file.read()
    arr = np.frombuffer(raw_bytes, dtype=np.uint8)
    image_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if image_bgr is None:
        raise HTTPException(status_code=400, detail="Không thể giải mã tệp ảnh tải lên.")

    engine = get_engine()
    result, annotated = engine.recognize_bgr(image_bgr, return_annotated=return_annotated)
    payload = asdict(result)
    payload.update({
        "request_id": request_id,
        "card_id": card_id,
        "direction": direction.upper(),
    })
    if return_annotated and annotated is not None:
        payload["annotated_image_base64"] = encode_image_base64_jpeg(annotated)
    return payload


@app.post("/api/recognize/base64")
def recognize_base64(req: Base64RecognizeRequest) -> dict[str, Any]:
    b64_data = req.image_base64.strip()
    if "," in b64_data and b64_data.lower().startswith("data:"):
        b64_data = b64_data.split(",", 1)[1]

    try:
        raw_bytes = base64.b64decode(b64_data)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Chuỗi image_base64 không hợp lệ.") from exc

    arr = np.frombuffer(raw_bytes, dtype=np.uint8)
    image_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if image_bgr is None:
        raise HTTPException(status_code=400, detail="Không thể giải mã ảnh từ base64.")

    engine = get_engine()
    result, annotated = engine.recognize_bgr(image_bgr, return_annotated=req.return_annotated)
    payload = asdict(result)
    payload.update({
        "request_id": req.request_id,
        "card_id": req.card_id,
        "direction": req.direction.upper(),
    })
    if req.return_annotated and annotated is not None:
        payload["annotated_image_base64"] = encode_image_base64_jpeg(annotated)
    return payload


@app.post("/api/compare")
def compare_endpoint(req: ComparePlatesRequest) -> dict[str, Any]:
    res = compare_plates(req.entry_plate, req.exit_plate)
    res["card_id"] = req.card_id
    res["request_id"] = req.request_id
    return res
