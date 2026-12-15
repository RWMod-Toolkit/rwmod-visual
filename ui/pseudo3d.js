import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";

export function createPseudo3dController(context) {
  const $ = (id) => document.getElementById(id);
  const state = {
    initialized: false,
    visible: false,
    running: false,
    rerun: false,
    model: null,
    texture: null,
    modelUploadId: null,
    textureUploadId: null,
    projectPath: "",
    loadedProjectPath: "",
    loadedTexturePath: "",
    axis: "y",
    rotation: 0,
    flipHorizontal: false,
    flipVertical: false,
    reverse: false,
    result: null,
    voxelMesh: null,
    rendererModel: null,
    rendererVoxel: null,
    sceneModel: null,
    sceneVoxel: null,
    camera: null,
    controls: null,
    debounce: null,
  };

  function setStatus(text, error = false) {
    const node = $("pseudoEngineStatus");
    node.textContent = text;
    node.classList.toggle("error", error);
  }

  function setProgress(label, value) {
    const percent = Math.max(0, Math.min(100, value));
    $("pseudoProgressLabel").textContent = label;
    $("pseudoProgressValue").textContent = `${Math.round(percent)}%`;
    $("pseudoProgressFill").style.width = `${percent}%`;
  }

  function showDiagnostics(envelope) {
    const diagnostics = envelope?.diagnostics ?? [];
    $("diagnosticCount").textContent = String(diagnostics.length);
    $("diagnosticList").replaceChildren(...(diagnostics.length
      ? diagnostics.map((item) => {
        const node = document.createElement("div");
        node.className = `diagnostic-item ${item.severity === "error" ? "error" : ""}`;
        node.textContent = `${item.code}: ${item.message}`;
        return node;
      })
      : [Object.assign(document.createElement("div"), { className: "diagnostic-empty", textContent: "没有待处理诊断" })]));
    $("warningBadge").textContent = String(envelope?.warnings?.length ?? 0);
  }

  function initViews() {
    if (state.initialized) return;
    state.initialized = true;
    try {
      state.rendererModel = new THREE.WebGLRenderer({ canvas: $("pseudoModelCanvas"), antialias: true });
      state.rendererVoxel = new THREE.WebGLRenderer({ canvas: $("pseudoVoxelCanvas"), antialias: false });
      for (const renderer of [state.rendererModel, state.rendererVoxel]) {
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setClearColor(0x070a10, 1);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
      }
      state.sceneModel = new THREE.Scene();
      state.sceneVoxel = new THREE.Scene();
      for (const scene of [state.sceneModel, state.sceneVoxel]) {
        scene.add(new THREE.AmbientLight(0xffffff, 0.9));
        const light = new THREE.DirectionalLight(0xffffff, 0.65);
        light.position.set(5, 8, 6);
        scene.add(light);
        const grid = new THREE.GridHelper(10, 10, 0x26314a, 0x1a2230);
        grid.position.y = -1;
        scene.add(grid);
      }
      state.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
      resetView();
      state.controls = new OrbitControls(state.camera, $("pseudoModelCanvas"));
      state.controls.enableDamping = true;
      forwardControls($("pseudoVoxelCanvas"), $("pseudoModelCanvas"));
      new ResizeObserver(resizeViews).observe($("pseudo3dWorkbench"));
      requestAnimationFrame(renderLoop);
    } catch (error) {
      setStatus("WEBGL ERROR", true);
      context.toast(`无法启动 3D 预览：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function forwardControls(source, target) {
    for (const type of ["pointerdown", "pointermove", "pointerup", "wheel"]) {
      source.addEventListener(type, (event) => {
        event.preventDefault();
        const init = { bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY, button: event.button, buttons: event.buttons, deltaX: event.deltaX, deltaY: event.deltaY };
        target.dispatchEvent(type === "wheel" ? new WheelEvent(type, init) : new PointerEvent(type, init));
      }, { passive: false });
    }
  }

  function resizeViews() {
    if (!state.rendererModel || !state.rendererVoxel || !state.camera) return;
    const left = $("pseudoModelCanvas");
    const right = $("pseudoVoxelCanvas");
    if (left.clientWidth > 0 && left.clientHeight > 0) state.rendererModel.setSize(left.clientWidth, left.clientHeight, false);
    if (right.clientWidth > 0 && right.clientHeight > 0) state.rendererVoxel.setSize(right.clientWidth, right.clientHeight, false);
    state.camera.aspect = Math.max(0.01, left.clientWidth / Math.max(1, left.clientHeight));
    state.camera.updateProjectionMatrix();
  }

  function renderLoop() {
    requestAnimationFrame(renderLoop);
    if (!state.visible || !state.rendererModel || !state.rendererVoxel) return;
    state.controls?.update();
    state.rendererModel.render(state.sceneModel, state.camera);
    state.rendererVoxel.render(state.sceneVoxel, state.camera);
  }

  function resetView() {
    if (!state.camera) return;
    state.camera.position.set(3.5, 2.8, 4.5);
    state.controls?.target.set(0, 0, 0);
    state.controls?.update();
  }

  function fitModel(model) {
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const scale = 2 / Math.max(size.x, size.y, size.z, 0.001);
    model.scale.setScalar(scale);
    model.position.sub(center.multiplyScalar(scale));
  }

  function replaceModel(model) {
    if (state.model) state.sceneModel?.remove(state.model);
    state.model = model;
    fitModel(model);
    applyTexture();
    state.sceneModel?.add(model);
  }

  async function loadModelBlob(blob, fileName) {
    initViews();
    const url = URL.createObjectURL(blob);
    const extension = fileName.split(".").at(-1)?.toLocaleLowerCase() ?? "";
    try {
      const model = await new Promise((resolve, reject) => {
        if (extension === "obj") new OBJLoader().load(url, resolve, undefined, reject);
        else new GLTFLoader().load(url, (gltf) => resolve(gltf.scene), undefined, reject);
      });
      replaceModel(model);
      $("pseudoModelStatus").textContent = fileName;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function loadTextureBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    try {
      state.texture = await new THREE.TextureLoader().loadAsync(url);
      state.texture.colorSpace = THREE.SRGBColorSpace;
      state.texture.magFilter = THREE.NearestFilter;
      applyTexture();
      $("pseudoTextureStatus").textContent = fileName;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function applyTexture() {
    if (!state.model || !state.texture) return;
    state.model.traverse((object) => {
      if (!object.isMesh) return;
      const makeMaterial = () => new THREE.MeshStandardMaterial({ map: state.texture, roughness: 0.8, metalness: 0.1, side: THREE.DoubleSide });
      object.material = Array.isArray(object.material) ? object.material.map(makeMaterial) : makeMaterial();
    });
  }

  async function loadProjectModel(path) {
    if (!path || state.loadedProjectPath === path) return;
    const response = await fetch(context.assetUrl(path), { cache: "no-store" });
    if (!response.ok) throw new Error(`模型读取失败（HTTP ${response.status}）`);
    await loadModelBlob(await response.blob(), path.split("/").at(-1) || "model.glb");
    state.loadedProjectPath = path;
  }

  async function loadProjectTexture(path) {
    if (!path || state.loadedTexturePath === path) return;
    const response = await fetch(context.assetUrl(path), { cache: "no-store" });
    if (!response.ok) throw new Error(`贴图读取失败（HTTP ${response.status}）`);
    await loadTextureBlob(await response.blob(), path.split("/").at(-1) || "texture.png");
    state.loadedTexturePath = path;
  }

  function renderVoxels(voxels, resolution) {
    if (!state.sceneVoxel) return;
    if (state.voxelMesh) {
      state.sceneVoxel.remove(state.voxelMesh);
      state.voxelMesh.geometry.dispose();
      state.voxelMesh.material.dispose();
    }
    const size = 2 / Math.max(1, resolution);
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(size, size, size), new THREE.MeshStandardMaterial({ roughness: 0.85 }), voxels.length);
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    voxels.forEach((voxel, index) => {
      dummy.position.set(-1 + (voxel.x + 0.5) * size, -1 + (voxel.y + 0.5) * size, -1 + (voxel.z + 0.5) * size);
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
      const rgba = Array.isArray(voxel.color) ? voxel.color : [255, 255, 255, 255];
      color.setRGB((rgba[0] ?? 255) / 255, (rgba[1] ?? 255) / 255, (rgba[2] ?? 255) / 255, THREE.SRGBColorSpace);
      mesh.setColorAt(index, color);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    state.voxelMesh = mesh;
    state.sceneVoxel.add(mesh);
  }

  function decodeWire(wire) {
    if (!wire) return null;
    const bytes = typeof wire.data === "string"
      ? Uint8Array.from(atob(wire.data), (char) => char.charCodeAt(0))
      : new Uint8Array(wire.data);
    return { width: wire.width, height: wire.height, bytes };
  }

  function renderSprite(wire) {
    const image = decodeWire(wire);
    if (!image) return;
    const canvas = $("pseudoSpriteCanvas");
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(image.bytes), image.width, image.height), 0, 0);
  }

  function frameCount(data) {
    if (Array.isArray(data?.frames)) return data.frames.length;
    const value = Number(data?.frameCount ?? data?.layerCount ?? data?.layers ?? data?.resolution ?? 0);
    return Number.isFinite(value) ? value : 0;
  }

  function spriteFileName() {
    const name = $("pseudoTextureName").value.trim() || "伪3D";
    return /\.png$/iu.test(name) ? name : `${name}.png`;
  }

  function buildCode(data = state.result) {
    const layers = frameCount(data);
    const width = Number(data?.frameWidth ?? data?.resolution ?? 0);
    const height = Number(data?.frameHeight ?? data?.resolution ?? 0);
    return `[decal_伪3D]\nimageStack:${spriteFileName()}*${layers}\nstack_hOffset:1\nstack_frameOffset:1\nstack_drawInReverseOrder:1\nstack_indexStart:0\nstack_indexCount:${layers}\nframe_width:${width}\nframe_height:${height}`;
  }

  function renderResult(data) {
    state.result = data;
    const resolution = Number(data.resolution ?? $("pseudoResolution").value);
    const voxels = Array.isArray(data.previewVoxels) ? data.previewVoxels : [];
    renderVoxels(voxels, resolution);
    renderSprite(data.image ?? data.sprite);
    const frames = frameCount(data) || resolution;
    const columns = Number(data.columns ?? Math.ceil(Math.sqrt(frames)));
    const rows = Number(data.rows ?? Math.ceil(frames / Math.max(1, columns)));
    const frameWidth = Number(data.frameWidth ?? resolution);
    const frameHeight = Number(data.frameHeight ?? resolution);
    $("pseudoVoxelInfo").textContent = `${Number(data.voxelCount ?? voxels.length)} 体素 · ${resolution}³`;
    $("pseudoSpriteInfo").textContent = `${columns}×${rows} · ${frames} 层`;
    const sprite = data.image ?? data.sprite;
    $("pseudoSpriteSize").textContent = `${sprite?.width ?? 0} × ${sprite?.height ?? 0} px`;
    $("pseudoFrameSize").textContent = `帧 ${frameWidth} × ${frameHeight}`;
    $("pseudoCode").value = typeof data.decalCode === "string" ? data.decalCode : buildCode(data);
    for (const id of ["pseudoExport", "pseudoAddToPlan", "pseudoCopyCode"]) $(id).disabled = false;
  }

  function requestInput() {
    const project = context.project();
    const path = context.path();
    const texturePath = $("pseudoTexturePath").value.trim();
    return {
      ...(project ? { project } : {}),
      ...(state.modelUploadId ? { modelUploadId: state.modelUploadId } : { path }),
      ...(state.textureUploadId ? { textureUploadId: state.textureUploadId } : texturePath ? { texturePath } : {}),
      resolution: Number($("pseudoResolution").value),
      axis: state.axis,
      rotation: state.rotation,
      flipHorizontal: state.flipHorizontal,
      flipVertical: state.flipVertical,
      reverse: state.reverse,
      name: $("pseudoTextureName").value.trim() || "伪3D",
    };
  }

  async function run() {
    if (state.running) { state.rerun = true; return; }
    const input = requestInput();
    if (!input.project) { context.toast("请先连接项目"); return; }
    if (!input.modelUploadId && !input.path) { context.toast("请选择模型或填写项目模型路径"); return; }
    state.running = true;
    state.rerun = false;
    setStatus("RUNNING");
    setProgress("三轴体素切片中", 12);
    context.setOperationStatus("RUNNING");
    try {
      if (!state.modelUploadId) await loadProjectModel(input.path);
      if (!state.textureUploadId && input.texturePath) await loadProjectTexture(input.texturePath);
      const result = await context.call("pseudo-3d", input);
      const envelope = result?.ok === true ? result : result?.data?.ok === true ? result.data : result;
      showDiagnostics(envelope);
      if (envelope?.ok === false || !envelope?.data) throw new Error(envelope?.diagnostics?.[0]?.message ?? "伪 3D 生成失败");
      renderResult(envelope.data);
      setProgress("体素化完成", 100);
      setStatus("DONE");
      context.setOperationStatus("DONE");
      context.toast(`已生成 ${envelope.data.voxelCount ?? 0} 个体素`);
    } catch (error) {
      setStatus("ERROR", true);
      setProgress("生成失败", 0);
      context.setOperationStatus("ERROR");
      context.toast(error instanceof Error ? error.message : String(error));
    } finally {
      state.running = false;
      if (state.rerun) void run();
    }
  }

  function scheduleRun(delay = 120) {
    if (!state.result && !state.modelUploadId && !context.path()) return;
    clearTimeout(state.debounce);
    state.debounce = setTimeout(() => void run(), delay);
  }

  function canvasBlob() {
    return new Promise((resolve, reject) => $("pseudoSpriteCanvas").toBlob((blob) => blob ? resolve(blob) : reject(new Error("PNG 编码失败")), "image/png"));
  }

  async function exportSprite() {
    try {
      const blob = await canvasBlob();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = spriteFileName();
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (error) { context.toast(error instanceof Error ? error.message : String(error)); }
  }

  async function addToPlan() {
    try {
      const fileName = spriteFileName();
      const file = new File([await canvasBlob()], fileName, { type: "image/png" });
      await context.addAttachment(file, `assets/visual/${context.planId()}/${fileName}`, { source: "pseudo-3d", ...requestInput() });
      context.toast(`${fileName} 已加入本次修改`);
    } catch (error) { context.toast(error instanceof Error ? error.message : String(error)); }
  }

  function bindControls() {
    $("pseudoModelButton").addEventListener("click", () => $("pseudoModelInput").click());
    $("pseudoTextureButton").addEventListener("click", () => $("pseudoTextureInput").click());
    $("pseudoModelInput").addEventListener("change", async (event) => {
      const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
      try {
        const uploaded = await context.uploadFile(file);
        state.modelUploadId = uploaded.uploadId;
        state.projectPath = "";
        $("assetPath").value = "";
        context.updateCli();
        await loadModelBlob(file, file.name);
        await run();
        context.resetInspector?.();
      } catch (error) { context.toast(error instanceof Error ? error.message : String(error)); }
    });
    $("pseudoTextureInput").addEventListener("change", async (event) => {
      const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
      try {
        const uploaded = await context.uploadFile(file);
        state.textureUploadId = uploaded.uploadId;
        $("pseudoTexturePath").value = "";
        context.updateCli();
        await loadTextureBlob(file, file.name);
        scheduleRun(0);
      } catch (error) { context.toast(error instanceof Error ? error.message : String(error)); }
    });
    $("pseudoResolutionRange").addEventListener("input", (event) => { $("pseudoResolution").value = event.target.value; context.updateCli(); scheduleRun(400); });
    $("pseudoResolution").addEventListener("input", (event) => {
      const value = Math.max(1, Math.min(1000, Number(event.target.value) || 1));
      if (value >= 32 && value <= 256) $("pseudoResolutionRange").value = String(Math.round(value / 32) * 32);
      context.updateCli();
      scheduleRun(400);
    });
    document.querySelectorAll(".pseudo3d-axis button").forEach((button) => button.addEventListener("click", () => {
      state.axis = button.dataset.axis;
      document.querySelectorAll(".pseudo3d-axis button").forEach((item) => item.classList.toggle("active", item === button));
      context.updateCli();
      scheduleRun();
    }));
    $("pseudoRotateLeft").addEventListener("click", () => { state.rotation = (state.rotation + 270) % 360; context.updateCli(); scheduleRun(); });
    $("pseudoRotateRight").addEventListener("click", () => { state.rotation = (state.rotation + 90) % 360; context.updateCli(); scheduleRun(); });
    for (const [id, key] of [["pseudoFlipH", "flipHorizontal"], ["pseudoFlipV", "flipVertical"], ["pseudoReverse", "reverse"]]) {
      $(id).addEventListener("click", () => { state[key] = !state[key]; $(id).classList.toggle("active", state[key]); context.updateCli(); scheduleRun(); });
    }
    $("pseudoTexturePath").addEventListener("change", () => { state.textureUploadId = null; state.loadedTexturePath = ""; context.updateCli(); scheduleRun(0); });
    $("pseudoTextureName").addEventListener("input", () => { if (state.result) $("pseudoCode").value = buildCode(); context.updateCli(); });
    $("pseudoGenerate").addEventListener("click", run);
    $("pseudoExport").addEventListener("click", exportSprite);
    $("pseudoAddToPlan").addEventListener("click", addToPlan);
    $("pseudoCopyCode").addEventListener("click", async () => { try { await navigator.clipboard.writeText($("pseudoCode").value); context.toast("decal 代码已复制"); } catch { context.toast("剪贴板不可用"); } });
    $("pseudoResetView").addEventListener("click", resetView);
  }

  bindControls();

  return {
    setVisible(visible) { state.visible = visible; if (visible) { initViews(); requestAnimationFrame(resizeViews); } },
    async useProjectModel(path, generate = true) { state.projectPath = path; state.modelUploadId = null; state.loadedProjectPath = ""; await loadProjectModel(path); if (generate) await run(); context.resetInspector?.(); },
    async useProjectTexture(path, generate = true) { $("pseudoTexturePath").value = path; state.textureUploadId = null; state.loadedTexturePath = ""; await loadProjectTexture(path); context.updateCli(); if (generate) await run(); },
    run,
    hasSource() { return Boolean(state.modelUploadId || context.path()); },
    resetView,
    cliArgs() { const texturePath = $("pseudoTexturePath").value.trim(); return `${texturePath ? ` --texture-path '${texturePath.replaceAll("'", "''")}'` : ""} --resolution ${Number($("pseudoResolution").value)} --axis ${state.axis} --rotation ${state.rotation}${state.flipHorizontal ? " --flip-horizontal" : ""}${state.flipVertical ? " --flip-vertical" : ""}${state.reverse ? " --reverse" : ""} --name '${($("pseudoTextureName").value.trim() || "伪3D").replaceAll("'", "''")}'`; },
  };
}
