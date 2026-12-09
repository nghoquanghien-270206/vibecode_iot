# Module Camera AI — Nhận Diện Biển Số Xe Việt Nam (YOLO + RapidOCR)

Module phục vụ chức năng **W17 (Nhận dạng biển số)** và **W18 (Đối chiếu thẻ – biển số)** cho hệ thống Smart Parking IoT (FIT HCMUS).

## 1. Cấu trúc thư mục `ai/`

| File | Vai trò |
| :--- | :--- |
| `train_vn_lpr_colab.ipynb` | Notebook huấn luyện trên **Google Colab Pro (A100/L4/T4)** với dataset Kaggle `johnkhanhnguyen/vietnamese-license-plate`, tự làm sạch dữ liệu, đánh giá mAP/Confusion Matrix, kiểm thử E2E OCR và đóng gói `.zip`. |
| `plate_parser.py` | Chuẩn hóa biển số VN (1 dòng `51G-123.45` & 2 dòng `51G / 123.45`, biển đặc biệt `51LD`, `59P1`), sửa lỗi nhầm ký tự OCR theo vị trí, sắp xếp box 2 hàng và đối chiếu vào/ra (`compare_plates`). |
| `lpr_engine.py` | Engine 2 giai đoạn (**YOLO Detector** + **RapidOCR PP-OCRv4** với padding viền trắng, Hough deskew, CLAHE) chạy được từ CLI hoặc import vào API. |
| `api_server.py` | Dịch vụ HTTP **FastAPI** (`http://localhost:8000`) cho Node-RED gọi qua `HTTP Request` node. |
| `test_plate_parser.py` | Bộ kiểm thử đơn vị cho thuật toán chuẩn hóa & đối chiếu biển số (bao gồm ca kiểm thử `K10` lệch 1 ký tự). |
| `weights/` | Nơi đặt `best.pt` và/hoặc `best.onnx` tải từ Colab Pro về. |

---

## 2. Hướng dẫn Train trên Google Colab Pro

1. Mở [Google Colab](https://colab.research.google.com/) → **File → Upload notebook** → chọn `ai/train_vn_lpr_colab.ipynb`.
2. Vào **Runtime → Change runtime type**:
   - **Hardware accelerator:** `GPU` (`A100` / `L4` / `T4`)
   - **Runtime shape:** `High-RAM` (để bật `cache="ram"` huấn luyện siêu nhanh).
3. Chạy lần lượt từ Cell 1 → Cell 9 (**Runtime → Run all**):
   - Cell 2 tự tải `johnkhanhnguyen/vietnamese-license-plate` qua `kagglehub`.
   - Cell 3 tự chuẩn hóa nhãn (hỗ trợ YOLO `.txt`, polygon, VOC `.xml`, COCO `.json`), loại ảnh lỗi, chia tập `train/val/test` và vẽ 9 mẫu kiểm tra.
   - Cell 4 huấn luyện `yolo11m.pt` (trên A100/L4) hoặc `yolo11s.pt` (trên T4) với augmentation tối ưu cho hầm xe.
   - Cell 5 & 7 xuất `metrics_summary.json`, `confusion_matrix_normalized.png`, `PR_curve.png`, `F1_curve.png`, `results.png`, và lưới minh họa `e2e_ocr_demo_grid.png` (chèn thẳng vào báo cáo LaTeX & slide).
   - Cell 9 xuất `best.onnx` và tự động tải về file `vn_lpr_artifacts.zip` từ ổ đĩa cục bộ của Colab (`/content/`, mặc định **không** yêu cầu gắn Google Drive; nếu muốn sao lưu thêm lên Drive thì tự bật `USE_GOOGLE_DRIVE = True`).
4. Giải nén `vn_lpr_artifacts.zip` vào thẳng thư mục `d:\1-vibecode_iot\ai\` (bạn sẽ có `ai/weights/best.pt`, `ai/weights/best.onnx` và `ai/report_charts/`).

---

## 3. Chạy dịch vụ API Local kết nối Node-RED

Khuyên dùng **Python 3.10 – 3.12** trong môi trường ảo:

```powershell
cd d:\1-vibecode_iot\ai
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

### Chạy thử 1 ảnh từ dòng lệnh (CLI)
```powershell
python lpr_engine.py --weights weights\best.onnx --image path\to\car.jpg --save out_demo.jpg
```

### Khởi chạy FastAPI Server cho Node-RED
```powershell
uvicorn api_server:app --host 0.0.0.0 --port 8000
```

- Tài liệu tương tác (Swagger UI): `http://localhost:8000/docs`
- Kiểm tra trạng thái: `GET http://localhost:8000/health`
- Nhận diện biển số (upload ảnh từ Node-RED / Dashboard): `POST http://localhost:8000/api/recognize` (`multipart/form-data`: `file`, `request_id`, `card_id`, `direction`)
- Nhận diện biển số (JSON Base64): `POST http://localhost:8000/api/recognize/base64`
- Đối chiếu biển vào/ra (W18 & K10): `POST http://localhost:8000/api/compare`

### Ví dụ JSON phản hồi của `/api/recognize`
```json
{
  "success": true,
  "request_id": "req-1793800100",
  "card_id": "CARD_VIP_01",
  "direction": "ENTRY",
  "plate_formatted": "51G-123.45",
  "plate_clean": "51G12345",
  "plate_raw": "51G 123.45",
  "plate_valid": true,
  "province_valid": true,
  "plate_pattern": "CAR_5D",
  "plate_type": "1_LINE",
  "confidence": 0.9412,
  "det_confidence": 0.968,
  "ocr_confidence": 0.9723,
  "bbox": [210, 320, 420, 390],
  "latency_ms": 46.5,
  "message": "Nhận diện biển số thành công."
}
```
