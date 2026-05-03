"""YOLO demo API + static SPA. Run: uvicorn main:app --host 127.0.0.1 --port 8840"""

from __future__ import annotations

import io
import os
from pathlib import Path
from threading import Lock

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, UnidentifiedImageError

STATIC = Path(__file__).resolve().parent / "static"

_model_lock = Lock()
_model = None


def get_model():
    """Lazy-load Ultralytics YOLO (downloads weights on first use)."""
    global _model
    with _model_lock:
        if _model is None:
            try:
                from ultralytics import YOLO

                weights = os.environ.get("YOLO_WEIGHTS", "yolov8n.pt")
                _model = YOLO(weights)
            except Exception as e:  # noqa: BLE001
                raise RuntimeError(f"ไม่โหลดโมเดล YOLO ได้: {e}") from e
    return _model


app = FastAPI(title="YOLO detection lab", version="1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=os.environ.get("CORS_ORIGINS", "*").split(","),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.post("/api/detect")
async def detect(
    file: UploadFile = File(...),
    conf: float = 0.25,
    imgsz: int = 640,
):
    if file.content_type and not file.content_type.startswith("image/"):
        raise HTTPException(400, "ส่งเป็นไฟล์ภาพ (image/jpeg, png …) เท่านั้น")
    raw = await file.read()
    if len(raw) > 12 * 1024 * 1024:
        raise HTTPException(400, "ไฟล์ใหญ่เกิน ~12 MB")
    try:
        img = Image.open(io.BytesIO(raw)).convert("RGB")
    except UnidentifiedImageError:
        raise HTTPException(400, "อ่านไฟล์ภาพไม่ได้")

    imgsz = max(320, min(1280, int(imgsz)))
    conf = max(0.05, min(0.95, float(conf)))

    try:
        m = get_model()
        results = m.predict(source=img, imgsz=imgsz, conf=conf, verbose=False)[0]
    except Exception as e:
        raise HTTPException(503, str(e)) from e

    raw_names = getattr(results, "names", None) or getattr(m, "names", {})

    def label_for(cid: int) -> str:
        if isinstance(raw_names, dict):
            return str(raw_names.get(cid, raw_names.get(str(cid), cid)))
        if isinstance(raw_names, (list, tuple)) and 0 <= cid < len(raw_names):
            return str(raw_names[cid])
        return str(cid)

    boxes = []
    det = getattr(results, "boxes", None)
    if det is not None and len(det):
        xyxy = det.xyxy.cpu().tolist()
        cls_ids = det.cls.cpu().tolist()
        confs = det.conf.cpu().tolist()
        for i in range(len(xyxy)):
            cid = int(cls_ids[i])
            boxes.append(
                {
                    "x1": float(xyxy[i][0]),
                    "y1": float(xyxy[i][1]),
                    "x2": float(xyxy[i][2]),
                    "y2": float(xyxy[i][3]),
                    "cls": cid,
                    "label": label_for(cid),
                    "conf": round(float(confs[i]), 4),
                }
            )

    return JSONResponse(
        {
            "ok": True,
            "boxes": boxes,
            "image": {"width": img.width, "height": img.height},
            "params": {"conf": conf, "imgsz": imgsz},
            "weights": os.environ.get("YOLO_WEIGHTS", "yolov8n.pt"),
        }
    )


@app.get("/")
async def spa():
    from fastapi.responses import FileResponse

    return FileResponse(str(STATIC / "index.html"))


app.mount("/static", StaticFiles(directory=str(STATIC), html=False), name="static")


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("YOLO_APP_HOST", "127.0.0.1")
    port = int(os.environ.get("YOLO_APP_PORT", "8840"))
    print(f"YOLO lab — http://{host}:{port}/")
    print('API: POST /api/detect  (เริ่มครั้งแรกจะดาวโหลด "yolov8n.pt")')
    uvicorn.run("main:app", host=host, port=port, reload=False)
