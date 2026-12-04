const LOOK = {
  threshold: 0.66,
  knee: 0.2,
  nearRadius: 1.7,
  midRadius: 2.75,
  wideRadius: 3.6,
  atmosRadius: 4.2,
  halation: 1.22,
  crispness: 1.05,
  warmth: 1.0,
  grain: 0.026,
};

const SOURCE_FLIP_Y = 1;

let video = null;
let uploadedImage = null;
let photoMode = false;
let flash = 0;

let sh = {};
let fb = {};

let cameraFacingMode = "environment";
let detectedModel = "Unknown";
let physicalCameras = {
  ultraWide: null,
  wide: null,
  telephoto: null,
  front: null,
};
let lensOptions = [];
let activeLensId = "1";
let currentDeviceId = null;
let targetShaderZoom = 1.0;
let displayShaderZoom = 1.0;
let cameraSwitchToken = 0;
let isMobile = false;

let touchSwipeActive = false;
let touchSwipeLocked = false;
let touchStartX = 0;
let touchStartY = 0;
let touchStartHalation = 0;
let hudTimeout = null;

function setup() {
  isMobile =
    window.innerWidth <= 600 ||
    /iPhone|Android|iPod/i.test(navigator.userAgent || "");

  if (window.innerWidth <= 600) {
    const canvasWidth = window.innerWidth;
    const canvasHeight = (canvasWidth / 600) * 800;
    createCanvas(canvasWidth, canvasHeight, WEBGL);
  } else {
    createCanvas(600, 800, WEBGL);
  }

  // Full native Retina density (up to 3x on iPhone 18 Pro) for razor-sharp rendering & exports
  pixelDensity(min(displayDensity(), 3));
  noStroke();

  setupViewportCentering();

  buildPipeline();

  const hasModelOverride = new URLSearchParams(window.location.search).has(
    "model",
  );
  if (isMobile || hasModelOverride) {
    initializeCamerasWithEnumeration();
  } else {
    startDesktopCamera();
  }

  const shutterButton = document.getElementById("shutter-button");
  shutterButton.addEventListener("click", captureImage);

  const flipButton = document.getElementById("flip-button");
  flipButton.addEventListener("click", flipCamera);

  const uploadTrigger = document.getElementById("upload-trigger");
  if (uploadTrigger) {
    uploadTrigger.addEventListener("click", (e) => {
      e.preventDefault();
      document.getElementById("photo-upload").click();
    });
  }
  const photoUpload = document.getElementById("photo-upload");
  if (photoUpload) {
    photoUpload.addEventListener("change", (e) => {
      processPhotoFile(e.target.files[0]);
      e.target.value = "";
    });
  }

  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
      processPhotoFile(e.dataTransfer.files[0]);
    }
  });

  setupTouchHalationSwipe();
}

function syncViewportCenter() {
  const mainEl = document.querySelector("main");
  if (!mainEl) return;
  const vv = window.visualViewport;
  const vw = vv ? vv.width : window.innerWidth;
  const vh = vv ? vv.height : window.innerHeight;
  const offsetTop = vv ? vv.offsetTop : 0;
  const offsetLeft = vv ? vv.offsetLeft : 0;

  mainEl.style.position = "fixed";
  mainEl.style.top = `${offsetTop}px`;
  mainEl.style.left = `${offsetLeft}px`;
  mainEl.style.width = `${vw}px`;
  mainEl.style.height = `${vh}px`;
  mainEl.style.display = "flex";
  mainEl.style.justifyContent = "center";
  mainEl.style.alignItems = "center";
}

function setupViewportCentering() {
  const canvases = document.querySelectorAll("canvas");
  const canvas = canvases[canvases.length - 1];
  if (canvas) {
    canvas.style.display = "block";
    canvas.style.margin = "0";
  }
  syncViewportCenter();
  window.addEventListener("resize", syncViewportCenter);
  window.addEventListener("orientationchange", () => {
    setTimeout(syncViewportCenter, 100);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncViewportCenter);
    window.visualViewport.addEventListener("scroll", syncViewportCenter);
  }
}

function makeFB(w, h) {
  const f = createFramebuffer({
    width: w,
    height: h,
    density: 1,
    depth: false,
    antialias: false,
  });
  return { f, w, h };
}

function buildPipeline() {
  sh.source = createShader(VERT_QUAD, FRAG_SOURCE);
  sh.down = createShader(VERT_QUAD, FRAG_DOWN);
  sh.seed = createShader(VERT_QUAD, FRAG_HALATION_SEED);
  sh.blur = createShader(VERT_QUAD, FRAG_BLUR);
  sh.composite = createShader(VERT_QUAD, FRAG_COMPOSITE);

  const pd = pixelDensity();
  const w = Math.max(8, Math.floor(width * pd));
  const h = Math.max(8, Math.floor(height * pd));
  const half = [Math.max(4, w >> 1), Math.max(4, h >> 1)];
  const quarter = [Math.max(4, w >> 2), Math.max(4, h >> 2)];
  const eighth = [Math.max(4, w >> 3), Math.max(4, h >> 3)];
  const sixteenth = [Math.max(4, w >> 4), Math.max(4, h >> 4)];

  fb.src = makeFB(w, h);
  fb.localAvg = makeFB(half[0], half[1]);
  fb.half1 = makeFB(half[0], half[1]);
  fb.half2 = makeFB(half[0], half[1]);
  fb.quarter1 = makeFB(quarter[0], quarter[1]);
  fb.quarter2 = makeFB(quarter[0], quarter[1]);
  fb.eighth1 = makeFB(eighth[0], eighth[1]);
  fb.eighth2 = makeFB(eighth[0], eighth[1]);
  fb.sixteenth1 = makeFB(sixteenth[0], sixteenth[1]);
  fb.sixteenth2 = makeFB(sixteenth[0], sixteenth[1]);
}

function pass(shader_, target, uniforms) {
  const tw = target ? target.w : Math.floor(width * pixelDensity());
  const th = target ? target.h : Math.floor(height * pixelDensity());

  if (target) target.f.begin();
  shader(shader_);
  shader_.setUniform("uResolution", [tw, th]);
  for (const key in uniforms) {
    shader_.setUniform(key, uniforms[key]);
  }
  rect(0, 0, width, height);
  if (target) target.f.end();
}

function texel(buf) {
  return [1 / buf.w, 1 / buf.h];
}

function sourceReady() {
  if (photoMode) return !!(uploadedImage && uploadedImage.width > 0);
  return !!(
    video &&
    video.elt &&
    video.elt.readyState >= 2 &&
    video.elt.videoWidth > 0
  );
}

function renderPipeline(flashAmount) {
  const src = photoMode ? uploadedImage : video;
  const srcW = photoMode ? uploadedImage.width : video.elt.videoWidth || video.width;
  const srcH = photoMode ? uploadedImage.height : video.elt.videoHeight || video.height;

  // Smooth zoom transition for same-sensor optical crops (1x <-> 2x, 4x <-> 8x)
  displayShaderZoom += (targetShaderZoom - displayShaderZoom) * 0.38;
  if (Math.abs(targetShaderZoom - displayShaderZoom) < 0.004) {
    displayShaderZoom = targetShaderZoom;
  }

  const activeZoom = photoMode ? 1.0 : displayShaderZoom;

  // Scale blur radii proportionally to framebuffer resolution so halation has identical
  // 35mm physical film proportions across 1x, 2x, and 3x Retina displays
  const resScale = fb.src.h / 1000.0;
  const rNear = LOOK.nearRadius * resScale;
  const rMid = LOOK.midRadius * resScale;
  const rWide = LOOK.wideRadius * resScale;
  const rAtmos = LOOK.atmosRadius * resScale;

  // 1. Source frame resample (aspect-cropped + bicubic sensor crop zoom)
  pass(sh.source, fb.src, {
    uTex: src,
    uSrcSize: [srcW, srcH],
    uMirror: !photoMode && cameraFacingMode === "user" ? 1 : 0,
    uFlipY: SOURCE_FLIP_Y,
    uZoom: activeZoom,
  });

  // 2. Local luminance reference buffer for optical micro-contrast (clarity)
  pass(sh.down, fb.half1, { uTex: fb.src.f, uSrcTexel: texel(fb.src) });
  pass(sh.blur, fb.half2, {
    uTex: fb.half1.f,
    uDir: [(1.8 * resScale) / fb.half1.w, 0],
  });
  pass(sh.blur, fb.localAvg, {
    uTex: fb.half2.f,
    uDir: [0, (1.8 * resScale) / fb.half2.h],
  });

  // 3. Extract remjet-free halation & night mist energy
  pass(sh.seed, fb.half1, {
    uTex: fb.src.f,
    uSrcTexel: texel(fb.src),
    uThreshold: LOOK.threshold,
    uKnee: LOOK.knee,
  });

  // Scale A (Half): Tight vermilion collar around neon text & specular chrome
  pass(sh.blur, fb.half2, { uTex: fb.half1.f, uDir: [rNear / fb.half1.w, 0] });
  pass(sh.blur, fb.half1, { uTex: fb.half2.f, uDir: [0, rNear / fb.half2.h] });

  // Scale B (Quarter): Classic CineStill 800T red-orange aura
  pass(sh.down, fb.quarter1, {
    uTex: fb.half1.f,
    uSrcTexel: texel(fb.half1),
  });
  pass(sh.blur, fb.quarter2, {
    uTex: fb.quarter1.f,
    uDir: [rMid / fb.quarter1.w, 0],
  });
  pass(sh.blur, fb.quarter1, {
    uTex: fb.quarter2.f,
    uDir: [0, rMid / fb.quarter2.h],
  });

  // Scale C (Eighth): Wide crimson night glow
  pass(sh.down, fb.eighth1, {
    uTex: fb.quarter1.f,
    uSrcTexel: texel(fb.quarter1),
  });
  pass(sh.blur, fb.eighth2, {
    uTex: fb.eighth1.f,
    uDir: [rWide / fb.eighth1.w, 0],
  });
  pass(sh.blur, fb.eighth1, {
    uTex: fb.eighth2.f,
    uDir: [0, rWide / fb.eighth2.h],
  });

  // Scale D (Sixteenth): Ultra-wide nocturnal mist
  pass(sh.down, fb.sixteenth1, {
    uTex: fb.eighth1.f,
    uSrcTexel: texel(fb.eighth1),
  });
  pass(sh.blur, fb.sixteenth2, {
    uTex: fb.sixteenth1.f,
    uDir: [rAtmos / fb.sixteenth1.w, 0],
  });
  pass(sh.blur, fb.sixteenth1, {
    uTex: fb.sixteenth2.f,
    uDir: [0, rAtmos / fb.sixteenth2.h],
  });

  // 4. Final film composite
  pass(sh.composite, null, {
    uSrc: fb.src.f,
    uLocalAvg: fb.localAvg.f,
    uHalNear: fb.half1.f,
    uHalMid: fb.quarter1.f,
    uHalWide: fb.eighth1.f,
    uHalAtmos: fb.sixteenth1.f,
    uHalation: LOOK.halation,
    uCrispness: LOOK.crispness,
    uWarmth: LOOK.warmth,
    uGrain: LOOK.grain,
    uFlash: flashAmount,
    uTime: frameCount % 1000,
  });
}

function draw() {
  background(0);
  if (!sourceReady()) return;

  renderPipeline(flash);

  if (flash > 0.001) {
    flash *= 0.55;
  } else {
    flash = 0;
  }
}

async function captureImage() {
  if (!sourceReady()) return;

  if (video && video.elt && !photoMode) {
    video.elt.pause();
  }

  // Render a clean flash-free frame immediately before encoding so shutter flash never bleeds into saved photo
  renderPipeline(0.0);

  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const hours = String(now.getHours()).padStart(2, "0");
  const minutes = String(now.getMinutes()).padStart(2, "0");
  const seconds = String(now.getSeconds()).padStart(2, "0");
  const filename = `${year}-${month}-${day}_night${hours}${minutes}${seconds}.png`;

  // Trigger visual shutter flash for subsequent live frames
  flash = 0.88;

  if (isMobile && navigator.canShare) {
    try {
      const canvas = document.querySelector("canvas");
      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, "image/png"),
      );
      if (blob) {
        const file = new File([blob], filename, { type: "image/png" });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: "Night Cam Photo",
          });
          if (video && video.elt && !photoMode) {
            video.elt.play();
          }
          return;
        }
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        console.log("Share failed, falling back to download:", err);
      } else {
        if (video && video.elt && !photoMode) {
          video.elt.play();
        }
        return;
      }
    }
  }

  saveCanvas(filename.replace(".png", ""), "png");
  if (video && video.elt && !photoMode) {
    video.elt.play();
  }
}

function startDesktopCamera() {
  stopCurrentVideo();
  video = createCapture({
    audio: false,
    video: {
      width: { ideal: 2560 },
      height: { ideal: 1920 },
    },
  });
  video.hide();
}

function stopCurrentVideo() {
  if (!video) return;
  try {
    if (video.elt && video.elt.srcObject) {
      video.elt.srcObject.getTracks().forEach((track) => track.stop());
      video.elt.srcObject = null;
    }
    if (
      typeof _renderer !== "undefined" &&
      _renderer &&
      _renderer.textures &&
      video.elt
    ) {
      const tex = _renderer.textures.get(video.elt);
      if (tex && typeof tex.remove === "function") tex.remove();
      _renderer.textures.delete(video.elt);
    }
    video.remove();
  } catch (e) {
    console.warn("Cleanup warning:", e);
  }
  video = null;
}

function classifyCameras(videoDevices) {
  const getCaps = (d) =>
    typeof d.getCapabilities === "function" ? d.getCapabilities() : null;

  const isFront = (d) => {
    const label = (d.label || "").toLowerCase();
    const caps = getCaps(d);
    const facing = caps && Array.isArray(caps.facingMode) ? caps.facingMode : [];
    if (facing.includes("user")) return true;
    return /\b(front|facetime|truedepth|center stage|selfie|user)\b/.test(label);
  };

  const isVirtualMulti = (d) => {
    const label = (d.label || "").toLowerCase();
    return /\b(dual|triple|virtual|desk view|continuity)\b/.test(label);
  };

  const frontCandidates = videoDevices.filter(isFront);
  const front =
    frontCandidates.find((d) => !/desk view/i.test(d.label || "")) ||
    frontCandidates[0] ||
    null;

  let rearPool = videoDevices.filter((d) => !isFront(d) && !isVirtualMulti(d));
  if (rearPool.length === 0) {
    rearPool = videoDevices.filter((d) => !isFront(d));
  }

  const ultraWide =
    rearPool.find((d) =>
      /ultra[\s-]?wide|0\.5x|13\s?mm/i.test(d.label || ""),
    ) || null;

  const telephoto =
    rearPool.find((d) =>
      /telephoto|\btele\b|tetraprism|periscope|\b([3458])x\b|(77|100|120|200)\s?mm/i.test(
        d.label || "",
      ),
    ) || null;

  const wide =
    rearPool.find(
      (d) =>
        d !== ultraWide &&
        d !== telephoto &&
        /^(back camera|back wide camera|back fusion camera|rear camera)$/i.test(
          (d.label || "").trim(),
        ),
    ) ||
    rearPool.find(
      (d) =>
        d !== ultraWide &&
        d !== telephoto &&
        /\b(back|rear|wide|main|fusion|environment)\b/i.test(d.label || ""),
    ) ||
    rearPool.find((d) => d !== ultraWide && d !== telephoto) ||
    videoDevices.find((d) => !isFront(d)) ||
    null;

  return { ultraWide, wide, telephoto, front };
}

function detectPhoneProfile(cams) {
  const params = new URLSearchParams(window.location.search);
  const override = (params.get("model") || "").toLowerCase();

  const sw = Math.round(Math.min(window.screen.width, window.screen.height));
  const sh = Math.round(Math.max(window.screen.width, window.screen.height));
  const ua = navigator.userAgent || "";
  const isIPhone =
    /iPhone/i.test(ua) ||
    (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1 && sw <= 460);

  const { ultraWide, wide, telephoto } = cams;

  // Explicit URL query override for testing (e.g. ?model=18pro, ?model=16pro, ?model=15pro, ?model=base)
  if (override.includes("18pro") || override.includes("17pro")) {
    const fallbackCam = wide || ultraWide || telephoto;
    return {
      model: "iPhone 18 Pro",
      lenses: [
        { id: "0.5", label: "0.5", camera: ultraWide || fallbackCam, zoom: 1.0 },
        { id: "1", label: "1", camera: wide || fallbackCam, zoom: 1.0 },
        { id: "2", label: "2", camera: wide || fallbackCam, zoom: 2.0 },
        { id: "4", label: "4", camera: telephoto || fallbackCam, zoom: 1.0 },
        { id: "8", label: "8", camera: telephoto || fallbackCam, zoom: 2.0 },
      ],
    };
  }
  if (override.includes("16pro") || override.includes("15promax")) {
    const fallbackCam = wide || ultraWide || telephoto;
    return {
      model: "iPhone 16 Pro",
      lenses: [
        { id: "0.5", label: "0.5", camera: ultraWide || fallbackCam, zoom: 1.0 },
        { id: "1", label: "1", camera: wide || fallbackCam, zoom: 1.0 },
        { id: "2", label: "2", camera: wide || fallbackCam, zoom: 2.0 },
        { id: "5", label: "5", camera: telephoto || fallbackCam, zoom: 1.0 },
      ],
    };
  }
  if (override.includes("15pro") || override.includes("14pro")) {
    const fallbackCam = wide || ultraWide || telephoto;
    return {
      model: "iPhone 15 Pro",
      lenses: [
        { id: "0.5", label: "0.5", camera: ultraWide || fallbackCam, zoom: 1.0 },
        { id: "1", label: "1", camera: wide || fallbackCam, zoom: 1.0 },
        { id: "2", label: "2", camera: wide || fallbackCam, zoom: 2.0 },
        { id: "3", label: "3", camera: telephoto || fallbackCam, zoom: 1.0 },
      ],
    };
  }

  // Hardware-detected Pro models (with physical Telephoto camera)
  if (telephoto) {
    const teleLabel = (telephoto.label || "").toLowerCase();

    // Check if label directly specifies optical multiplier
    if (/\b5x\b|120\s?mm/.test(teleLabel)) {
      return {
        model: "iPhone 16 Pro / 15 Pro Max",
        lenses: [
          { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
          { id: "1", label: "1", camera: wide, zoom: 1.0 },
          { id: "2", label: "2", camera: wide, zoom: 2.0 },
          { id: "5", label: "5", camera: telephoto, zoom: 1.0 },
        ],
      };
    }

    if (/\b3x\b|77\s?mm/.test(teleLabel)) {
      return {
        model: "iPhone 15 Pro / 14 Pro",
        lenses: [
          { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
          { id: "1", label: "1", camera: wide, zoom: 1.0 },
          { id: "2", label: "2", camera: wide, zoom: 2.0 },
          { id: "3", label: "3", camera: telephoto, zoom: 1.0 },
        ],
      };
    }

    // Screen geometry + Pro generation mapping:
    // iPhone 18 Pro / 17 Pro (402x874) & Pro Max (440x956):
    // 48MP Pro Fusion system -> 0.5x (13mm), 1x (24mm), 2x (48mm), 4x (100mm), 8x (200mm)
    if (
      (sw === 402 && sh === 874) ||
      (sw === 440 && sh === 956) ||
      /\b4x\b|100\s?mm/.test(teleLabel)
    ) {
      const isMax = sw === 440 && sh === 956;
      return {
        model: isMax ? "iPhone 18 Pro Max" : "iPhone 18 Pro",
        lenses: [
          { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
          { id: "1", label: "1", camera: wide, zoom: 1.0 },
          { id: "2", label: "2", camera: wide, zoom: 2.0 },
          { id: "4", label: "4", camera: telephoto, zoom: 1.0 },
          { id: "8", label: "8", camera: telephoto, zoom: 2.0 },
        ],
      };
    }

    // iPhone 15 Pro Max (430x932 -> 5x Tetraprism)
    if (sw === 430 && sh === 932) {
      return {
        model: "iPhone 15 Pro Max",
        lenses: [
          { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
          { id: "1", label: "1", camera: wide, zoom: 1.0 },
          { id: "2", label: "2", camera: wide, zoom: 2.0 },
          { id: "5", label: "5", camera: telephoto, zoom: 1.0 },
        ],
      };
    }

    // iPhone 14 Pro / 15 Pro (393x852 -> 3x Telephoto + 48MP 2x crop)
    if (sw === 393 && sh === 852) {
      return {
        model: "iPhone 15 Pro",
        lenses: [
          { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
          { id: "1", label: "1", camera: wide, zoom: 1.0 },
          { id: "2", label: "2", camera: wide, zoom: 2.0 },
          { id: "3", label: "3", camera: telephoto, zoom: 1.0 },
        ],
      };
    }

    // iPhone 13 Pro / 13 Pro Max (390x844 or 428x926 -> 0.5x, 1x, 3x)
    if ((sw === 390 && sh === 844) || (sw === 428 && sh === 926)) {
      return {
        model: "iPhone 13 Pro",
        lenses: [
          { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
          { id: "1", label: "1", camera: wide, zoom: 1.0 },
          { id: "3", label: "3", camera: telephoto, zoom: 1.0 },
        ],
      };
    }

    // Default modern iPhone Pro (e.g. Display Zoom enabled on iPhone 18 Pro) or Pro Android
    return {
      model: isIPhone ? "iPhone 18 Pro" : "Pro Multi-Camera",
      lenses: isIPhone
        ? [
            { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
            { id: "1", label: "1", camera: wide, zoom: 1.0 },
            { id: "2", label: "2", camera: wide, zoom: 2.0 },
            { id: "4", label: "4", camera: telephoto, zoom: 1.0 },
            { id: "8", label: "8", camera: telephoto, zoom: 2.0 },
          ]
        : [
            { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
            { id: "1", label: "1", camera: wide, zoom: 1.0 },
            { id: "2", label: "2", camera: wide, zoom: 2.0 },
            { id: "4", label: "4", camera: telephoto, zoom: 1.0 },
          ],
    };
  }

  // Dual-camera phones (iPhone 15 / 16 / 17 / 18 standard & Plus: Ultra Wide + 48MP Main w/ 2x)
  if (ultraWide && wide) {
    return {
      model: isIPhone ? "iPhone (Dual Fusion)" : "Dual Camera",
      lenses: [
        { id: "0.5", label: "0.5", camera: ultraWide, zoom: 1.0 },
        { id: "1", label: "1", camera: wide, zoom: 1.0 },
        { id: "2", label: "2", camera: wide, zoom: 2.0 },
      ],
    };
  }

  // Single rear camera (iPhone 16e / SE / iPad / single-lens device)
  if (wide) {
    return {
      model: "Single Camera",
      lenses: [
        { id: "1", label: "1", camera: wide, zoom: 1.0 },
        { id: "2", label: "2", camera: wide, zoom: 2.0 },
      ],
    };
  }

  return { model: "Generic", lenses: [] };
}

async function initializeCamerasWithEnumeration() {
  try {
    // Request initial stream on environment camera so iOS populates all physical lens labels
    const probeStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: "environment" },
    });
    probeStream.getTracks().forEach((track) => track.stop());

    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter((d) => d.kind === "videoinput");

    physicalCameras = classifyCameras(videoDevices);
    const profile = detectPhoneProfile(physicalCameras);
    detectedModel = profile.model;
    lensOptions = profile.lenses;

    console.log(`[Night Cam] Detected ${detectedModel}`, {
      lenses: lensOptions.map((l) => l.label),
      cameras: videoDevices.map((d) => d.label),
    });

    buildLensSelector();

    const defaultLens =
      lensOptions.find((l) => l.id === "1" && l.camera) ||
      lensOptions.find((l) => l.camera);

    if (defaultLens) {
      await selectLens(defaultLens.id);
    } else {
      await openCameraStream(null, cameraFacingMode);
    }
  } catch (err) {
    console.error("Error enumerating cameras:", err);
    await openCameraStream(null, cameraFacingMode);
  }
}

async function applyTrackOrShaderZoom(desiredZoom) {
  if (video && video.elt && video.elt.srcObject) {
    const track = video.elt.srcObject.getVideoTracks()[0];
    if (track && typeof track.getCapabilities === "function") {
      try {
        const caps = track.getCapabilities();
        if (
          caps &&
          caps.zoom &&
          typeof caps.zoom.max === "number" &&
          caps.zoom.max >= desiredZoom
        ) {
          const clampedZoom = Math.max(
            caps.zoom.min || 1,
            Math.min(desiredZoom, caps.zoom.max),
          );
          await track.applyConstraints({ advanced: [{ zoom: clampedZoom }] });
          targetShaderZoom = 1.0;
          displayShaderZoom = 1.0;
          return;
        }
      } catch (e) {
        // Fallback to high-res bicubic shader sensor crop on iOS WebKit
      }
    }
  }
  targetShaderZoom = desiredZoom;
}

async function openCameraStream(deviceId, fallbackFacing) {
  const token = ++cameraSwitchToken;
  stopCurrentVideo();

  // Request high-resolution 4:3 sensor stream so 1x, 2x, 4x, and 8x views stay ultra-crisp.
  // Using `ideal` ensures iOS Safari grants its highest supported camera tier without OverconstrainedError.
  const baseRes = {
    width: { ideal: 2560 },
    height: { ideal: 1920 },
  };

  let stream = null;
  if (deviceId) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          deviceId: { exact: deviceId },
          ...baseRes,
        },
      });
    } catch (err) {
      console.warn("High-res deviceId request failed, retrying basic deviceId:", err);
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { deviceId: { exact: deviceId } },
        });
      } catch (err2) {
        console.warn("Exact deviceId failed, falling back to facingMode:", err2);
      }
    }
  }

  if (!stream) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: fallbackFacing || "environment",
          ...baseRes,
        },
      });
    } catch (err) {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: true,
      });
    }
  }

  // Discard if another camera switch occurred while awaiting hardware startup
  if (token !== cameraSwitchToken) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }

  currentDeviceId = deviceId;

  // Wrap stream in a pure p5.MediaElement (without <source src="">) for clean iOS Safari playback
  const domVid = document.createElement("video");
  domVid.setAttribute("playsinline", "");
  domVid.setAttribute("webkit-playsinline", "");
  domVid.muted = true;
  domVid.autoplay = true;
  domVid.style.display = "none";
  document.body.appendChild(domVid);

  const vid = new p5.MediaElement(domVid, window);
  vid.loadedmetadata = false;

  domVid.addEventListener("loadedmetadata", () => {
    vid.width = domVid.width = domVid.videoWidth;
    vid.height = domVid.height = domVid.videoHeight;
    vid.loadedmetadata = true;
    domVid.play().catch(() => {});
  });

  domVid.srcObject = stream;
  domVid.play().catch(() => {});
  video = vid;
}

async function selectLens(lensId) {
  const lens = lensOptions.find((l) => l.id === lensId);
  if (!lens || !lens.camera) return;

  if (photoMode) {
    photoMode = false;
    uploadedImage = null;
  }

  const prevLens = lensOptions.find((l) => l.id === activeLensId);
  activeLensId = lens.id;
  buildLensSelector();

  const samePhysicalSensor =
    video &&
    video.elt &&
    video.elt.srcObject &&
    currentDeviceId === lens.camera.deviceId;

  if (samePhysicalSensor) {
    // Instantaneous optical sensor-crop transition (e.g. 1x <-> 2x or 4x <-> 8x) with zero stream interruption!
    await applyTrackOrShaderZoom(lens.zoom);
  } else {
    // Switching physical lenses (e.g. 0.5x <-> 1x <-> 4x): snap zoom immediately without cross-lens zoom slide
    targetShaderZoom = lens.zoom;
    displayShaderZoom = lens.zoom;
    await openCameraStream(lens.camera.deviceId, "environment");
    if (lens.zoom > 1.0) {
      await applyTrackOrShaderZoom(lens.zoom);
    }
  }
}

function buildLensSelector() {
  const container = document.getElementById("lens-selector");
  if (!container) return;
  container.innerHTML = "";

  if (cameraFacingMode !== "environment") {
    container.style.display = "none";
    return;
  }

  const availableLenses = lensOptions.filter((l) => l.camera);
  if (availableLenses.length <= 1) {
    container.style.display = "none";
    return;
  }

  container.style.display = "flex";

  lensOptions.forEach((lens) => {
    const btn = document.createElement("button");
    btn.className = "lens-btn";

    if (lens.id === activeLensId && lens.camera) {
      btn.classList.add("active");
    }

    if (!lens.camera) {
      btn.classList.add("disabled");
    }

    btn.textContent =
      lens.id === activeLensId && lens.camera ? `${lens.label}×` : lens.label;

    if (lens.camera) {
      btn.addEventListener("click", () => {
        selectLens(lens.id);
      });
    }

    container.appendChild(btn);
  });
}

async function flipCamera() {
  if (photoMode) {
    photoMode = false;
    uploadedImage = null;
  }

  if (cameraFacingMode === "user") {
    cameraFacingMode = "environment";
    buildLensSelector();

    const restoreLens =
      lensOptions.find((l) => l.id === activeLensId && l.camera) ||
      lensOptions.find((l) => l.id === "1" && l.camera) ||
      lensOptions.find((l) => l.camera);

    if (restoreLens) {
      currentDeviceId = null;
      await selectLens(restoreLens.id);
    } else {
      targetShaderZoom = 1.0;
      displayShaderZoom = 1.0;
      await openCameraStream(null, "environment");
    }
  } else {
    cameraFacingMode = "user";
    currentDeviceId = null;
    targetShaderZoom = 1.0;
    displayShaderZoom = 1.0;
    buildLensSelector();

    const frontId = physicalCameras.front
      ? physicalCameras.front.deviceId
      : null;
    await openCameraStream(frontId, "user");
  }
}

function processPhotoFile(file) {
  if (!file || !file.type.startsWith("image/")) return;
  const url = URL.createObjectURL(file);
  loadImage(url, (img) => {
    uploadedImage = img;
    photoMode = true;
    if (video && video.elt) video.elt.pause();
    URL.revokeObjectURL(url);
  });
}

function backToLive() {
  if (!photoMode) return;
  photoMode = false;
  uploadedImage = null;
  if (video && video.elt) video.elt.play();
}

function showHudIndicator(text) {
  const el = document.getElementById("hud-indicator");
  if (!el) return;
  el.textContent = text;
  el.classList.add("visible");
  if (hudTimeout) clearTimeout(hudTimeout);
  hudTimeout = setTimeout(() => {
    el.classList.remove("visible");
  }, 750);
}

function setupTouchHalationSwipe() {
  const isInteractiveTarget = (target) =>
    !!(
      target &&
      target.closest &&
      target.closest("#shutter-button, #flip-button, #lens-selector, a, button, input")
    );

  window.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1 || isInteractiveTarget(e.target)) {
        touchSwipeActive = false;
        touchSwipeLocked = false;
        return;
      }
      touchSwipeActive = true;
      touchSwipeLocked = false;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchStartHalation = LOOK.halation;
    },
    { passive: true },
  );

  window.addEventListener(
    "touchmove",
    (e) => {
      if (!touchSwipeActive || e.touches.length !== 1) {
        touchSwipeActive = false;
        touchSwipeLocked = false;
        return;
      }

      const dx = e.touches[0].clientX - touchStartX;
      const dy = touchStartY - e.touches[0].clientY; // positive = swipe up

      if (!touchSwipeLocked) {
        if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
          touchSwipeActive = false;
          return;
        }
        if (Math.abs(dy) < 6) return;
        touchSwipeLocked = true;
      }

      if (e.cancelable) e.preventDefault();

      // Full ~280px vertical drag spans 0.0 -> 2.5 halation smoothly
      const sensitivity = 2.5 / 280;
      LOOK.halation = Math.max(
        0,
        Math.min(2.5, touchStartHalation + dy * sensitivity),
      );
      showHudIndicator(`halation ${LOOK.halation.toFixed(1)}`);
    },
    { passive: false },
  );

  const endSwipe = () => {
    touchSwipeActive = false;
    touchSwipeLocked = false;
  };

  window.addEventListener("touchend", endSwipe, { passive: true });
  window.addEventListener("touchcancel", endSwipe, { passive: true });
}

function keyPressed() {
  if (key.toLowerCase() === "s") {
    captureImage();
  } else if (keyCode === ESCAPE) {
    backToLive();
  } else if (keyCode === UP_ARROW) {
    LOOK.halation = min(LOOK.halation + 0.1, 2.5);
    showHudIndicator(`halation ${LOOK.halation.toFixed(1)}`);
  } else if (keyCode === DOWN_ARROW) {
    LOOK.halation = max(LOOK.halation - 0.1, 0);
    showHudIndicator(`halation ${LOOK.halation.toFixed(1)}`);
  } else if (keyCode === RIGHT_ARROW) {
    LOOK.crispness = min(LOOK.crispness + 0.1, 2.0);
    showHudIndicator(`crispness ${LOOK.crispness.toFixed(1)}`);
  } else if (keyCode === LEFT_ARROW) {
    LOOK.crispness = max(LOOK.crispness - 0.1, 0);
    showHudIndicator(`crispness ${LOOK.crispness.toFixed(1)}`);
  }
}
