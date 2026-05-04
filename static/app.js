(() => {
  const $ = (id) => document.getElementById(id);

  const MAX_INFER_SIDE = 960;

  function resolveStageVideo() {
    let v = $("stageVideo") || $("camFeed");
    if (v) return v;
    const st = $("stage");
    const ov = $("overlay");
    if (!st) return null;
    v = document.createElement("video");
    v.id = "stageVideo";
    v.className = "stage-video";
    v.setAttribute("playsinline", "");
    v.muted = true;
    v.autoplay = true;
    st.insertBefore(v, ov || st.firstChild);
    return v;
  }

  const stage = $("stage");
  const viewPort = $("viewPort");
  const emptyState = $("emptyState");
  const stageVideo = resolveStageVideo();
  const overlay = $("overlay");
  const btnCam = $("btnCam");
  const liveIntervalSlide = $("liveIntervalSlide");
  const liveIntervalVal = $("liveIntervalVal");
  const confSlide = $("confSlide");
  const confVal = $("confVal");
  const imgszSel = $("imgszSel");
  const statusLine = $("statusLine");
  const mLat = $("mLat");
  const mCount = $("mCount");
  const hitList = $("hitList");
  const captureCanvas = $("captureCanvas");
  const modelPill = $("modelPill");

  let camStream = null;
  let detectActive = false;
  let tickScheduled = false;
  let requestFlying = false;

  function setStatus(text, err = false) {
    statusLine.textContent = text || "";
    statusLine.classList.toggle("err", err);
  }

  function inferCanvasSize(vw, vh) {
    const m = Math.max(vw, vh);
    const s = m > MAX_INFER_SIDE ? MAX_INFER_SIDE / m : 1;
    const w = Math.max(1, Math.round(vw * s));
    const h = Math.max(1, Math.round(vh * s));
    return { w, h };
  }

  function showStage(on) {
    stage.hidden = !on;
    emptyState.hidden = on;
    if (viewPort) viewPort.classList.toggle("has-video", on);
  }

  function clearBoxes() {
    overlay.innerHTML = "";
  }

  function renderBoxesWithScale(boxes, inferW, inferH, vw, vh) {
    clearBoxes();
    const sx = vw / inferW;
    const sy = vh / inferH;
    for (const b of boxes) {
      const nx1 = b.x1 * sx;
      const ny1 = b.y1 * sy;
      const nw = (b.x2 - b.x1) * sx;
      const nh = (b.y2 - b.y1) * sy;
      const pct = {
        left: (nx1 / vw) * 100,
        top: (ny1 / vh) * 100,
        width: (nw / vw) * 100,
        height: (nh / vh) * 100,
      };
      const d = document.createElement("div");
      d.className = "bbox";
      d.style.left = `${pct.left}%`;
      d.style.top = `${pct.top}%`;
      d.style.width = `${pct.width}%`;
      d.style.height = `${pct.height}%`;

      const lab = document.createElement("span");
      lab.className = "lbl";
      lab.textContent = `${b.label} · ${(b.conf * 100).toFixed(1)}%`;
      if (pct.width < 12) lab.style.whiteSpace = "normal";
      d.appendChild(lab);

      overlay.appendChild(d);
    }
  }

  function fillHitList(boxes) {
    hitList.innerHTML = "";
    if (!boxes.length) {
      const li = document.createElement("li");
      li.className = "muted";
      li.textContent = "ไม่พบวัตถุใต้ threshold";
      hitList.appendChild(li);
      return;
    }
    for (const b of boxes) {
      const li = document.createElement("li");
      li.innerHTML =
        `<span class="tag">${b.label}</span> · confidence <strong>${(b.conf * 100).toFixed(2)}%</strong>`;
      hitList.appendChild(li);
    }
  }

  function parseApiError(res, data) {
    if (data && typeof data === "object") {
      const d = data.detail;
      if (typeof d === "string") return d;
      if (Array.isArray(d))
        return d
          .map((x) => (typeof x === "object" && x?.msg ? x.msg : JSON.stringify(x)))
          .join("; ");
      if (typeof d === "object" && d !== null && "msg" in d) return String(d.msg);
    }
    return (data && data.message) || res.statusText || `HTTP ${res.status}`;
  }

  function formatErr(e) {
    if (e == null) return "เกิดข้อผิดพลาดไม่ระบุ";
    if (typeof e === "string") return e;
    const m = String(e.message || "").trim();
    if (m && m !== "Error") return m;
    if (e instanceof Error) return "เกิดข้อผิดพลาดจากเบราว์เซอร์ — เปิดแท็บ Network หรือดู log เซิร์ฟเวอร์";
    return String(e);
  }

  async function apiDetect(blob) {
    const fd = new FormData();
    fd.append("file", blob, "capture.jpg");
    const conf = Number(confSlide.value) / 100;
    const imgsz = imgszSel.value;
    const t0 = performance.now();
    const res = await fetch(`/api/detect?conf=${conf}&imgsz=${encodeURIComponent(imgsz)}`, {
      method: "POST",
      body: fd,
    });
    const t1 = performance.now();
    const raw = await res.text();
    let data = {};
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      if (!res.ok) throw new Error(raw.slice(0, 600) || res.statusText);
      throw new Error(`เซิร์ฟเวอร์ตอบไม่ใช่ JSON: ${raw.slice(0, 240)}`);
    }
    if (!res.ok) throw new Error(parseApiError(res, data));
    return { data, ms: Math.round(t1 - t0) };
  }

  async function grabVideoFrameBlob() {
    const vw = stageVideo.videoWidth;
    const vh = stageVideo.videoHeight;
    if (!(vw && vh)) return null;

    const { w: iw, h: ih } = inferCanvasSize(vw, vh);
    captureCanvas.width = iw;
    captureCanvas.height = ih;
    const c = captureCanvas.getContext("2d");
    if (!c) return null;
    c.drawImage(stageVideo, 0, 0, iw, ih);

    const blob = await new Promise((resolve) => captureCanvas.toBlob(resolve, "image/jpeg", 0.88));
    return blob ? { blob, iw, ih, vw, vh } : null;
  }

  function stopDetectLoop() {
    detectActive = false;
    tickScheduled = false;
    requestFlying = false;
    btnCam.textContent = "เปิดกล้อง / Webcam";
    btnCam.classList.remove("on");
  }

  function scheduleDetectTick() {
    if (!detectActive || !camStream || tickScheduled) return;
    tickScheduled = true;
    const gap = Number(liveIntervalSlide.value) || 400;
    setTimeout(runDetectTick, gap);
  }

  async function runDetectTick() {
    tickScheduled = false;
    if (!detectActive || !camStream) return;
    if (requestFlying || !stageVideo.videoWidth) {
      scheduleDetectTick();
      return;
    }
    requestFlying = true;
    try {
      const pack = await grabVideoFrameBlob();
      if (!pack || !detectActive) {
        scheduleDetectTick();
        return;
      }

      const { blob, iw, ih, vw, vh } = pack;
      const { data, ms } = await apiDetect(blob);
      modelPill.textContent = data.weights || "YOLO";
      renderBoxesWithScale(data.boxes || [], iw, ih, vw, vh);
      fillHitList(data.boxes || []);
      mLat.textContent = String(ms);
      mCount.textContent = String(data.boxes?.length ?? 0);
      setStatus(`พบ ${data.boxes?.length ?? 0} · ${ms} ms`);
    } catch (e) {
      const msg = formatErr(e);
      setStatus(msg, true);
      hitList.innerHTML = "";
      const li = document.createElement("li");
      li.className = "muted err-line";
      li.textContent = msg.length > 220 ? `${msg.slice(0, 220)}…` : msg;
      hitList.appendChild(li);
    } finally {
      requestFlying = false;
      scheduleDetectTick();
    }
  }

  async function stopCam() {
    stopDetectLoop();
    if (camStream) {
      camStream.getTracks().forEach((t) => t.stop());
      camStream = null;
    }
    stageVideo.srcObject = null;
    stageVideo.hidden = true;
    clearBoxes();
    showStage(false);
    hitList.innerHTML = "";
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "รอเปิดกล้อง…";
    hitList.appendChild(li);
    mLat.textContent = "—";
    mCount.textContent = "—";
    setStatus("");
  }

  btnCam.addEventListener("click", async () => {
    if (camStream) return stopCam();

    if (!stageVideo) {
      setStatus("ไม่พบ element วิดีโอ — โหลดหน้าใหม่ (Ctrl+Shift+R)", true);
      return;
    }

    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      stageVideo.srcObject = camStream;
      stageVideo.hidden = false;
      showStage(true);
      btnCam.textContent = "ปิดกล้อง";
      btnCam.classList.add("on");
      clearBoxes();
      hitList.innerHTML = "";
      const liWait = document.createElement("li");
      liWait.className = "muted";
      liWait.textContent = "รอผลจากเซิร์ฟเวอร์…";
      hitList.appendChild(liWait);
      setStatus("กำลังรัน YOLO…");
      detectActive = true;
      scheduleDetectTick();
    } catch (e) {
      setStatus("เปิดกล้องไม่ได้: " + (e.message || e), true);
    }
  });

  liveIntervalSlide.addEventListener("input", () => {
    liveIntervalVal.textContent = `${liveIntervalSlide.value} ms`;
  });
  liveIntervalSlide.dispatchEvent(new Event("input"));

  confSlide.addEventListener("input", () => {
    confVal.textContent = (Number(confSlide.value) / 100).toFixed(2);
  });
  confSlide.dispatchEvent(new Event("input"));

  // ให้เห็นฟิลด์ควบคุมชัดว่าเมื่อกล้องเปิดอยู่ยังแก้ค่าทันท่วงทาง (ใช้รอบถัดไป)
  imgszSel.addEventListener("change", () => {
    /* no-op: next tick uses new imgsz */
  });

  if (!stageVideo) {
    setStatus("ไม่พบองค์ประกอบวิดีโอ — ตรวจไฟล์ static แล้ว hard refresh", true);
    btnCam.disabled = true;
  }
})();
