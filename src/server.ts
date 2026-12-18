import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { execFile, spawn } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { link, lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertOutsideLibrary, candidateBytes, managedDirectory } from "./art.js";
import { dispatchVisualOperation, safeProjectFile, visualCapabilities } from "./worker.js";
import { EffectEditSessions, effectSessionHasEditIntent } from "./effect-session.js";
import { AnimationEditSessions, animationSessionHasEditIntent } from "./animation-session.js";
import { parseAnimationSource } from "./animation.js";
import { loadUnitDocument, type EffectiveVisualConfig, type UnitDocumentLoad } from "./unit.js";
import { visualError, visualOk } from "./result.js";
import { decodeRasterBuffer } from "./codec.js";
import { rgbaToWire } from "./pixels.js";
import { GRAPHQL_FIELD_OPERATIONS, GRAPHQL_OPERATION_FIELDS } from "./operations.js";
import type { AnimationDocument, RgbaImage, VisualArtifact, VisualEnvelope } from "./types.js";

const MAX_BODY_BYTES = 256 * 1024 * 1024;
const MAX_ACTIVITY_BODY_BYTES = 64 * 1024;
const MAX_UPLOAD_CACHE_BYTES = 512 * 1024 * 1024;
const MAX_UPLOAD_CACHE_ENTRIES = 256;
const UPLOAD_CACHE_TTL_MS = 30 * 60 * 1000;
const FOLDER_PICKER_TIMEOUT_MS = 5 * 60 * 1000;
const HISTORY_SEGMENT = ".rwmod";
const MAX_SCAN_ENTRIES = 100_000;
const SCAN_YIELD_EVERY = 500;
const SKIP_SCAN_DIRS = new Set([".rwmod", ".git", ".codegraph", "node_modules", "build", "cache"]);
const SERVICE_REGISTRY_DIR = join(tmpdir(), "rwmod-visual", "services");
const require = createRequire(import.meta.url);
const THREE_MODULE_PATH = join(dirname(require.resolve("three")), "three.module.js");
const THREE_ADDONS_ROOT = resolve(dirname(require.resolve("three/addons/controls/OrbitControls.js")), "..");
const HTML2CANVAS_MODULE_PATH = join(dirname(require.resolve("html2canvas")), "html2canvas.esm.js");
const MAX_GUI_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MAX_GUI_SNAPSHOT_CACHE_BYTES = 96 * 1024 * 1024;
const MAX_GUI_SNAPSHOT_COUNT = 24;
const GUI_SNAPSHOT_TIMEOUT_MS = 15_000;
const WINDOWS_METRICS_CACHE_MS = 250;
const execFileAsync = promisify(execFile);
let windowsMetricsCache: { readonly at: number; readonly serviceId?: string; readonly value: Readonly<Record<string, unknown>> } | undefined;
const WINDOWS_METRICS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RwmodWindowMetrics {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
'@
$serviceId = [Environment]::GetEnvironmentVariable('RWMOD_VISUAL_SERVICE_ID')
$titlePattern = if ([string]::IsNullOrWhiteSpace($serviceId)) { 'RWMod Visual*' } else { "RWMod Visual / $serviceId*" }
$process = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like $titlePattern } | Sort-Object Id | Select-Object -First 1
if ($null -eq $process) { '{"available":false}' ; exit 0 }
$hWnd = [IntPtr]$process.MainWindowHandle
$client = [RwmodWindowMetrics+RECT]::new()
$window = [RwmodWindowMetrics+RECT]::new()
if (-not [RwmodWindowMetrics]::GetClientRect($hWnd, [ref]$client)) { '{"available":false}' ; exit 0 }
if (-not [RwmodWindowMetrics]::GetWindowRect($hWnd, [ref]$window)) { '{"available":false}' ; exit 0 }
[pscustomobject]@{
  available = $true
  source = 'windows'
  hwnd = $hWnd.ToInt64().ToString()
  processId = [int]$process.Id
  title = [string]$process.MainWindowTitle
  visible = [bool][RwmodWindowMetrics]::IsWindowVisible($hWnd)
  minimized = [bool][RwmodWindowMetrics]::IsIconic($hWnd)
  clientWidth = [int]($client.Right - $client.Left)
  clientHeight = [int]($client.Bottom - $client.Top)
  windowLeft = [int]$window.Left
  windowTop = [int]$window.Top
  windowWidth = [int]($window.Right - $window.Left)
  windowHeight = [int]($window.Bottom - $window.Top)
} | ConvertTo-Json -Compress
`;
const WINDOWS_CAPTURE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RwmodWindowCapture {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
}
'@
$serviceId = [Environment]::GetEnvironmentVariable('RWMOD_VISUAL_SERVICE_ID')
$titlePattern = if ([string]::IsNullOrWhiteSpace($serviceId)) { 'RWMod Visual*' } else { "RWMod Visual / $serviceId*" }
$process = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like $titlePattern } | Sort-Object Id | Select-Object -First 1
if ($null -eq $process) { '{"available":false}' ; exit 0 }
$hWnd = [IntPtr]$process.MainWindowHandle
$visible = [bool][RwmodWindowCapture]::IsWindowVisible($hWnd)
$minimized = [bool][RwmodWindowCapture]::IsIconic($hWnd)
if ($minimized) { [pscustomobject]@{ available = $false; code = 'RWMOD_VISUAL_WINDOWS_WINDOW_MINIMIZED'; hwnd = $hWnd.ToInt64().ToString(); processId = [int]$process.Id; title = [string]$process.MainWindowTitle; visible = $visible; minimized = $minimized } | ConvertTo-Json -Compress; exit 0 }
$client = [RwmodWindowCapture+RECT]::new()
$window = [RwmodWindowCapture+RECT]::new()
if (-not [RwmodWindowCapture]::GetClientRect($hWnd, [ref]$client)) { '{"available":false}' ; exit 0 }
$origin = [RwmodWindowCapture+POINT]::new()
if (-not [RwmodWindowCapture]::ClientToScreen($hWnd, [ref]$origin)) { '{"available":false}' ; exit 0 }
$width = [int]($client.Right - $client.Left)
$height = [int]($client.Bottom - $client.Top)
$path = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), 'rwmod-window-' + [guid]::NewGuid().ToString('N') + '.png')
$bitmap = [System.Drawing.Bitmap]::new($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $hdc = $graphics.GetHdc()
  $printOk = [RwmodWindowCapture]::PrintWindow($hWnd, $hdc, 1)
  $graphics.ReleaseHdc($hdc)
  $mode = if ($printOk) { 'printWindowClient' } else { $graphics.CopyFromScreen($origin.X, $origin.Y, 0, 0, $bitmap.Size); 'screenCopyClient' }
  $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}
[pscustomobject]@{ available = $true; source = 'windows'; width = $width; height = $height; path = $path; hwnd = $hWnd.ToInt64().ToString(); processId = [int]$process.Id; title = [string]$process.MainWindowTitle; visible = $visible; minimized = $minimized; captureMode = $mode; diagnostics = @($(if (-not $printOk) { 'RWMOD_VISUAL_WINDOWS_PRINTWINDOW_FALLBACK' })) } | ConvertTo-Json -Compress
`;

export interface VisualServerOptions {
  readonly port?: number;
  readonly host?: string;
  /** 项目配置路径或模组根目录；只读静态挂载。 */
  readonly projectRoot?: string;
  readonly projectId?: string;
  /** 大目录默认关闭递归 watcher；需要时显式打开。 */
  readonly watch?: boolean;
}

export interface VisualServerHandle {
  readonly server: Server;
  readonly serviceId: string;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly close: () => Promise<void>;
}

export interface NativeBrowserLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

/** 使用系统 URL 关联打开用户的原生浏览器；Playwright 只保留为独立测试通道。 */
export function nativeBrowserLaunch(url: string, platform: NodeJS.Platform = process.platform): NativeBrowserLaunch {
  if (!/^https?:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/u.test(url)) throw new Error("RWMOD_VISUAL_BROWSER_URL_INVALID：只允许打开本地 visual 地址");
  if (platform === "win32") {
    const command = `Start-Process -FilePath '${url.replaceAll("'", "''")}'`;
    return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")] };
  }
  if (platform === "darwin") return { command: "open", args: [url] };
  return { command: "xdg-open", args: [url] };
}

function openNativeBrowser(url: string): void {
  const launch = nativeBrowserLaunch(url);
  const child = spawn(launch.command, launch.args, { detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", (error) => { process.stderr.write(`无法自动打开原生浏览器：${error.message}，可访问 ${url}\n`); });
  child.once("exit", (code) => { if (code !== null && code !== 0) process.stderr.write(`原生浏览器启动器退出码 ${code}，可访问 ${url}\n`); });
  child.unref();
}

interface UploadRecord {
  readonly fileName: string;
  readonly mime: string;
  readonly bytes: number;
  readonly data: Buffer;
  readonly createdAt: number;
}

interface GuiSnapshotRecord {
  readonly id: string;
  readonly createdAt: string;
  readonly source: "user" | "agent";
  readonly label?: string;
  readonly mime: "image/png";
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly data: Buffer;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface GuiSnapshotWaiter {
  readonly resolve: (snapshot: GuiSnapshotRecord) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface ActivityEvent {
  readonly id: string;
  readonly at: string;
  readonly source: "ui" | "agent" | "system";
  readonly kind: "operation" | "scan";
  readonly phase: "started" | "progress" | "finished" | "error";
  readonly operation: string;
  readonly path?: string;
  readonly status?: "running" | "done" | "error";
  readonly durationMs?: number;
  readonly message?: string;
  readonly counts?: Readonly<Record<string, number>>;
  readonly details?: Readonly<Record<string, unknown>>;
}

interface ScanSummary {
  readonly projectId: string | null;
  readonly directories: readonly string[];
  readonly files: readonly string[];
  readonly assets: readonly Readonly<Record<string, unknown>>[];
  readonly counts: Readonly<Record<string, number>>;
  readonly excludedDirectories: readonly string[];
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

interface CoreVisualProject {
  readonly projectRoot: string;
  readonly projectId: string;
  readonly projectHash: string;
  unit(path: string): EffectiveVisualConfig;
}

interface CoreVisualBridge {
  openVisualProject(project: string): Promise<CoreVisualProject>;
  prepareVisualPlan(project: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
}

async function loadCoreBridge(): Promise<CoreVisualBridge | undefined> {
  const entry = process.env["RWMOD_VISUAL_CORE"] ?? new URL("../../../packages/core/dist/visual-bridge.js", import.meta.url).href;
  try { return await import(entry) as CoreVisualBridge; }
  catch (error) { if (process.env["RWMOD_VISUAL_CORE"] !== undefined) throw error; return undefined; }
}

function invalidateProject(state: ServerState, changedPath?: string, contentOnly = false): void {
  state.scanGeneration += 1;
  delete state.scan;
  // 原位修改贴图时复用单位与挂点，替换缓存对象防止旧帧的异步解码回填。新增、移除或重命名仍重查引用。
  if (contentOnly && state.projectRoot && changedPath && /\.(?:png|jpe?g|webp|gif|bmp)$/iu.test(changedPath)) {
    const prefix = resolve(state.projectRoot, changedPath).toLowerCase() + "\0";
    state.unitImages = new Map([...state.unitImages].filter(([key]) => !key.toLowerCase().startsWith(prefix)));
    return;
  }
  delete state.coreProject;
  state.unitDocuments.clear();
  state.animationDocuments.clear();
  state.unitImages = new Map();
  if (state.projectRoot !== undefined) {
    state.animationSessions.invalidateClean(state.projectRoot, changedPath);
    state.effectSessions.invalidateClean(state.projectRoot, changedPath);
  }
}

async function coreProject(state: ServerState): Promise<CoreVisualProject | undefined> {
  if (!state.bridge || !state.projectRoot) return undefined;
  if (state.coreProject) return state.coreProject;
  const pending = state.bridge.openVisualProject(state.projectRoot);
  state.coreProject = pending;
  try { return await pending; }
  catch (error) {
    if (state.coreProject === pending) delete state.coreProject;
    throw error;
  }
}

async function cachedUnit(state: ServerState, project: string, path: string): Promise<UnitDocumentLoad> {
  const key = JSON.stringify([project, path]);
  let document = state.unitDocuments.get(key);
  if (!document) {
    document = (async () => loadUnitDocument(project, path, (await coreProject(state))?.unit(path)))();
    state.unitDocuments.set(key, document);
    if (state.unitDocuments.size > 64) state.unitDocuments.delete(state.unitDocuments.keys().next().value!);
    document.catch(() => { if (state.unitDocuments.get(key) === document) state.unitDocuments.delete(key); });
  }
  return document;
}
interface ServerState {
  projectLifetime: AbortController;
  readonly effectSessions: EffectEditSessions;
  readonly animationSessions: AnimationEditSessions;
  readonly uploads: Map<string, UploadRecord>;
  uploadBytes: number;
  readonly serviceId: string;
  projectId: string | null;
  projectRoot?: string;
  readonly watchEnabled: boolean;
  readonly sockets: Set<Duplex>;
  readonly activities: ActivityEvent[];
  agentPaused: boolean;
  readonly snapshots: GuiSnapshotRecord[];
  snapshotBytes: number;
  readonly snapshotWaiters: Map<string, GuiSnapshotWaiter>;
  scan?: ScanSummary;
  scanPromise?: Promise<ScanSummary>;
  scanPromiseGeneration?: number;
  scanGeneration: number;
  bridge?: CoreVisualBridge;
  coreProject?: Promise<CoreVisualProject>;
  registryPath?: string;
  readonly unitDocuments: Map<string, Promise<UnitDocumentLoad>>;
  readonly animationDocuments: Map<string, Promise<AnimationDocument>>;
  unitImages: Map<string, RgbaImage>;
  handle?: VisualServerHandle;
  rebindWatchers?: () => void;
}

function guiSnapshotWire(snapshot: GuiSnapshotRecord): Readonly<Record<string, unknown>> {
  return {
    id: snapshot.id,
    createdAt: snapshot.createdAt,
    source: snapshot.source,
    ...(snapshot.label === undefined ? {} : { label: snapshot.label }),
    mime: snapshot.mime,
    width: snapshot.width,
    height: snapshot.height,
    bytes: snapshot.bytes,
    ...(snapshot.metadata === undefined ? {} : { metadata: snapshot.metadata }),
    data: snapshot.data.toString("base64"),
  };
}

function appendGuiSnapshot(state: ServerState, snapshot: GuiSnapshotRecord): void {
  state.snapshots.push(snapshot);
  state.snapshotBytes += snapshot.bytes;
  while (state.snapshots.length > MAX_GUI_SNAPSHOT_COUNT || state.snapshotBytes > MAX_GUI_SNAPSHOT_CACHE_BYTES) {
    const removed = state.snapshots.shift();
    if (removed === undefined) break;
    state.snapshotBytes = Math.max(0, state.snapshotBytes - removed.bytes);
  }
}

async function submitGuiSnapshot(request: IncomingMessage, state: ServerState): Promise<Readonly<Record<string, unknown>>> {
  if (request.headers["x-rwmod-client"] !== "ui") throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_FORBIDDEN：窗口截图只能由当前 GUI 提交");
  const parsed = JSON.parse((await readBody(request, Math.ceil(MAX_GUI_SNAPSHOT_BYTES * 4 / 3) + 64 * 1024)).toString("utf8")) as unknown;
  const value = activityValue(parsed);
  if (value["serviceId"] !== state.serviceId) throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_SERVICE_MISMATCH：服务 descriptor 已过期");
  if (value["mime"] !== "image/png" || typeof value["data"] !== "string") throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_INVALID：窗口截图必须是 PNG Base64");
  const width = value["width"];
  const height = value["height"];
  if (!Number.isInteger(width) || !Number.isInteger(height) || (width as number) < 1 || (height as number) < 1 || (width as number) > 16_384 || (height as number) > 16_384 || (width as number) * (height as number) > 64_000_000) {
    throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_SIZE_INVALID：窗口截图尺寸超出限制");
  }
  const data = Buffer.from(value["data"], "base64");
  if (data.length < 8 || data.length > MAX_GUI_SNAPSHOT_BYTES || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_INVALID：窗口截图不是有效 PNG");
  }
  const requestId = typeof value["requestId"] === "string" ? value["requestId"] : undefined;
  const waiter = requestId === undefined ? undefined : state.snapshotWaiters.get(requestId);
  if (requestId !== undefined && waiter === undefined) throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_STALE：截图请求已完成或过期");
  const label = typeof value["label"] === "string" && value["label"].length <= 256 ? value["label"] : undefined;
  const snapshot: GuiSnapshotRecord = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    source: waiter === undefined ? "user" : "agent",
    ...(label === undefined ? {} : { label }),
    mime: "image/png",
    width: width as number,
    height: height as number,
    bytes: data.length,
    data,
  };
  appendGuiSnapshot(state, snapshot);
  if (waiter !== undefined && requestId !== undefined) {
    clearTimeout(waiter.timer);
    state.snapshotWaiters.delete(requestId);
    waiter.resolve(snapshot);
  }
  publishActivity(state, { id: snapshot.id, at: snapshot.createdAt, source: "ui", kind: "operation", phase: "finished", operation: "gui-snapshot", status: "done", message: waiter === undefined ? "用户已发送窗口截图" : "GUI 已响应 agent 截图请求" });
  return { accepted: true, snapshot: { ...guiSnapshotWire(snapshot), data: undefined } };
}

async function requestGuiSnapshot(state: ServerState): Promise<GuiSnapshotRecord> {
  const native = await captureWindowsGuiSnapshot(state, "agent", "Windows 窗口");
  if (native !== undefined) return native;
  if (state.sockets.size === 0) throw new Error("RWMOD_VISUAL_GUI_NOT_CONNECTED：没有已连接的 GUI，无法获取当前窗口截图");
  const requestId = randomUUID();
  return new Promise<GuiSnapshotRecord>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      state.snapshotWaiters.delete(requestId);
      reject(new Error("RWMOD_VISUAL_GUI_SNAPSHOT_TIMEOUT：等待 GUI 截图超过 15 秒"));
    }, GUI_SNAPSHOT_TIMEOUT_MS);
    state.snapshotWaiters.set(requestId, { resolve: resolvePromise, reject, timer });
    const frame = wsFrame({ type: "next", payload: { data: { guiSnapshotRequested: { requestId, serviceId: state.serviceId } } } });
    for (const socket of state.sockets) {
      try { if (!socket.destroyed) socket.write(frame); } catch { socket.destroy(); }
    }
  });
}

async function readBody(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error("RWMOD_VISUAL_BODY_TOO_LARGE：请求体超过 256MiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function pruneUploadCache(state: ServerState, now = Date.now()): void {
  for (const [uploadId, record] of state.uploads) {
    if (now - record.createdAt <= UPLOAD_CACHE_TTL_MS) continue;
    state.uploads.delete(uploadId);
    state.uploadBytes = Math.max(0, state.uploadBytes - record.bytes);
  }
}

function releaseUpload(state: ServerState, uploadId: string): void {
  const record = state.uploads.get(uploadId);
  if (record === undefined) return;
  state.uploads.delete(uploadId);
  state.uploadBytes = Math.max(0, state.uploadBytes - record.bytes);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(value));
}

async function readWindowsWindowMetrics(serviceId?: string): Promise<Readonly<Record<string, unknown>>> {
  const selection = { requestedServiceId: serviceId ?? null, binding: "serviceId+hwnd+clientRect" };
  if (process.platform !== "win32") return { available: false, source: "unsupported", ...selection };
  const now = Date.now();
  if (windowsMetricsCache !== undefined && windowsMetricsCache.serviceId === serviceId && now - windowsMetricsCache.at < WINDOWS_METRICS_CACHE_MS) return windowsMetricsCache.value;
  try {
    const result = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_METRICS_SCRIPT], { timeout: 2_000, maxBuffer: 64 * 1024, windowsHide: true, encoding: "utf8", env: { ...process.env, ...(serviceId === undefined ? {} : { RWMOD_VISUAL_SERVICE_ID: serviceId }) } });
    const parsed = JSON.parse(String(result.stdout).trim()) as Record<string, unknown>;
    if (parsed["available"] !== true) return { ...parsed, ...selection, code: parsed["code"] ?? "RWMOD_VISUAL_WINDOWS_WINDOW_NOT_FOUND" };
    const enriched = { ...parsed, ...selection };
    windowsMetricsCache = { at: now, ...(serviceId === undefined ? {} : { serviceId }), value: enriched };
    return enriched;
  } catch {
    const value = { available: false, source: "windows", code: "RWMOD_VISUAL_WINDOWS_METRICS_UNAVAILABLE", ...selection };
    windowsMetricsCache = { at: now, ...(serviceId === undefined ? {} : { serviceId }), value };
    return value;
  }
}

async function captureWindowsWindow(serviceId?: string): Promise<Readonly<{ readonly width: number; readonly height: number; readonly data: Buffer; readonly metadata?: Readonly<Record<string, unknown>> }> | undefined> {
  if (process.platform !== "win32") return undefined;
  const result = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_CAPTURE_SCRIPT], { timeout: 5_000, maxBuffer: 64 * 1024, windowsHide: true, encoding: "utf8", env: { ...process.env, ...(serviceId === undefined ? {} : { RWMOD_VISUAL_SERVICE_ID: serviceId }) } });
  const parsed = JSON.parse(String(result.stdout).trim()) as Record<string, unknown>;
  if (parsed["available"] !== true || typeof parsed["path"] !== "string" || !Number.isInteger(parsed["width"]) || !Number.isInteger(parsed["height"])) return undefined;
  const path = await realpath(resolve(parsed["path"]));
  const tempRoot = await realpath(resolve(tmpdir()));
  if (!inside(tempRoot, path)) throw new Error("RWMOD_VISUAL_WINDOWS_CAPTURE_PATH_INVALID：原生窗口截图路径无效");
  let data: Buffer;
  try { data = await readFile(path); } finally { await unlink(path).catch(() => undefined); }
  const width = parsed["width"] as number;
  const height = parsed["height"] as number;
  if (width < 1 || height < 1 || width > 16_384 || height > 16_384 || width * height > 64_000_000 || data.length > MAX_GUI_SNAPSHOT_BYTES || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error("RWMOD_VISUAL_WINDOWS_CAPTURE_INVALID：原生窗口截图无效或超出限制");
  }
  const metadata = Object.fromEntries(["hwnd", "processId", "title", "visible", "minimized", "captureMode", "diagnostics"].filter((key) => parsed[key] !== undefined).map((key) => [key, parsed[key]]));
  return { width, height, data, ...(Object.keys(metadata).length === 0 ? {} : { metadata }) };
}

async function captureWindowsGuiSnapshot(state: ServerState, source: "user" | "agent", label: string): Promise<GuiSnapshotRecord | undefined> {
  const captured = await captureWindowsWindow(state.serviceId);
  if (captured === undefined) return undefined;
  const snapshot: GuiSnapshotRecord = { id: randomUUID(), createdAt: new Date().toISOString(), source, label, mime: "image/png", width: captured.width, height: captured.height, bytes: captured.data.length, data: captured.data, ...(captured.metadata === undefined ? {} : { metadata: captured.metadata }) };
  appendGuiSnapshot(state, snapshot);
  publishActivity(state, { id: snapshot.id, at: snapshot.createdAt, source: "system", kind: "operation", phase: "finished", operation: "gui-snapshot", status: "done", message: `${source === "agent" ? "agent" : "用户"}已读取 Windows 窗口截图` });
  return snapshot;
}

function inside(root: string, candidate: string): boolean {
  const value = relative(root, candidate);
  return value === "" || (value !== ".." && !value.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !value.startsWith("/"));
}

function forbiddenHistory(path: string): boolean {
  const segments = path.replaceAll("\\", "/").split("/").map((segment) => segment.toLocaleLowerCase("en"));
  return segments.some((segment, index) => segment === HISTORY_SEGMENT && segments[index + 1] === "history");
}

async function assertExistingParentInside(root: string, candidate: string): Promise<void> {
  let current = dirname(candidate);
  while (true) {
    try {
      const parentReal = await realpath(current);
      if (!inside(root, parentReal)) throw new Error("RWMOD_VISUAL_SYMLINK_ESCAPE：资源符号链接超出项目根目录");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const next = dirname(current);
      if (next === current) throw new Error("RWMOD_VISUAL_PATH_ESCAPE：无法解析资源父目录");
      current = next;
    }
  }
}

async function staticFile(response: ServerResponse, root: string, requestPath: string): Promise<boolean> {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(requestPath);
  } catch {
    return false;
  }
  const normalized = decodedPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.length === 0 || normalized.split("/").includes("..") || forbiddenHistory(normalized)) return false;
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    return false;
  }
  const candidate = resolve(rootReal, normalized);
  if (!inside(rootReal, candidate)) return false;
  let fileReal: string;
  try {
    fileReal = await realpath(candidate);
    const info = await lstat(fileReal);
    if (!info.isFile() || !inside(rootReal, fileReal) || forbiddenHistory(relative(rootReal, fileReal))) return false;
  } catch {
    return false;
  }
  const contentTypes: Record<string, string> = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".bmp": "image/bmp",
    ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".obj": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".rwanim": "application/json; charset=utf-8", ".ini": "text/plain; charset=utf-8", ".template": "text/plain; charset=utf-8",
    ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8",
  };
  const extension = fileReal.slice(fileReal.lastIndexOf(".")).toLocaleLowerCase("en");
  response.statusCode = 200;
  response.setHeader("content-type", contentTypes[extension] ?? "application/octet-stream");
  response.setHeader("cache-control", "no-store");
  response.end(await readFile(fileReal));
  return true;
}

async function projectAssetInfo(state: ServerState, requestPath: string): Promise<Readonly<Record<string, unknown>>> {
  if (state.projectRoot === undefined) throw new Error("RWMOD_VISUAL_PROJECT_REQUIRED：需要 projectRoot");
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/u.test(requestPath)) throw new Error("RWMOD_VISUAL_PATH_ESCAPE：目标路径必须是项目内相对路径");
  const normalized = requestPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.length === 0 || normalized.includes("\0") || normalized.split("/").some((part) => part.length === 0 || part === "." || part === "..") || forbiddenHistory(normalized)) throw new Error("RWMOD_VISUAL_PATH_ESCAPE：资源路径无效");
  const root = await realpath(state.projectRoot);
  const candidate = resolve(root, normalized);
  if (!inside(root, candidate)) throw new Error("RWMOD_VISUAL_PATH_ESCAPE：资源路径超出项目根目录");
  let file: string;
  try {
    file = await realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      await assertExistingParentInside(root, candidate);
      return { path: normalized, exists: false, sha256: null, bytes: 0 };
    }
    throw error;
  }
  if (!inside(root, file)) throw new Error("RWMOD_VISUAL_SYMLINK_ESCAPE：资源符号链接超出项目根目录");
  const info = await lstat(file);
  if (!info.isFile()) throw new Error("RWMOD_VISUAL_ASSET_NOT_FILE：目标不是普通文件");
  const content = await readFile(file);
  return { path: normalized, exists: true, sha256: createHash("sha256").update(content).digest("hex"), bytes: content.length };
}

function activitySource(request: IncomingMessage): ActivityEvent["source"] {
  const value = request.headers["x-rwmod-client"];
  return value === "ui" ? "ui" : value === "agent" ? "agent" : "agent";
}

function publishActivity(state: ServerState, event: ActivityEvent): void {
  state.activities.push(event);
  if (state.activities.length > 200) state.activities.splice(0, state.activities.length - 200);
  const frame = wsFrame({ type: "next", payload: { data: { agentActivity: event } } });
  for (const socket of state.sockets) {
    try {
      if (!socket.destroyed) socket.write(frame);
    } catch {
      socket.destroy();
    }
  }
}

async function serviceRegistryPath(projectRoot: string): Promise<string> {
  let canonical = resolve(projectRoot);
  try { canonical = await realpath(canonical); } catch { /* 项目路径可能在启动前尚不存在。 */ }
  const key = createHash("sha256").update(canonical.replaceAll("\\", "/").toLocaleLowerCase("en"), "utf8").digest("hex");
  return join(SERVICE_REGISTRY_DIR, `${key}.json`);
}

async function registerService(state: ServerState, handle: VisualServerHandle): Promise<string | undefined> {
  if (state.projectRoot === undefined) return undefined;
  const path = await serviceRegistryPath(state.projectRoot);
  const descriptor = {
    serviceId: state.serviceId,
    projectId: state.projectId,
    projectRoot: state.projectRoot,
    url: handle.url,
    port: handle.port,
    pid: process.pid,
    protocolVersion: "visual/1.0",
    schemaHash: "rwmod-visual-schema-1.0.0",
    startedAt: new Date().toISOString(),
  };
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(SERVICE_REGISTRY_DIR, { recursive: true });
    await writeFile(temporary, `${JSON.stringify(descriptor)}\n`, "utf8");
    await rename(temporary, path);
    return path;
  } catch {
    try { await unlink(temporary); } catch { /* 临时文件可能不存在 */ }
    return undefined;
  }
}

async function unregisterService(path: string | undefined, serviceId: string): Promise<void> {
  if (path === undefined) return;
  try {
    const descriptor = JSON.parse(await readFile(path, "utf8")) as { readonly serviceId?: unknown };
    if (descriptor.serviceId === serviceId) await unlink(path);
  } catch {
    // 服务退出时 descriptor 可能已经被新实例替换。
  }
}

function activityValue(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：活动事件必须是对象");
  return value as Record<string, unknown>;
}

async function readAgentActivity(request: IncomingMessage, state: ServerState): Promise<ActivityEvent> {
  if (request.headers["x-rwmod-client"] !== "agent") throw new Error("RWMOD_VISUAL_ACTIVITY_SOURCE_FORBIDDEN：活动回传必须来自 agent");
  const parsed = JSON.parse((await readBody(request, MAX_ACTIVITY_BODY_BYTES)).toString("utf8")) as unknown;
  const value = activityValue(parsed);
  if (value["serviceId"] !== state.serviceId) throw new Error("RWMOD_VISUAL_ACTIVITY_SERVICE_MISMATCH：服务 descriptor 已过期");
  if (value["projectId"] !== state.projectId) throw new Error("RWMOD_VISUAL_ACTIVITY_PROJECT_MISMATCH：项目不匹配");
  const operation = value["operation"];
  const phase = value["phase"];
  const kind = value["kind"] ?? "operation";
  if (typeof operation !== "string" || operation.length === 0 || operation.length > 128) throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：operation 无效");
  if (kind !== "operation" && kind !== "scan") throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：kind 无效");
  if (phase !== "started" && phase !== "progress" && phase !== "finished" && phase !== "error") throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：phase 无效");
  const status = value["status"];
  if (status !== undefined && status !== "running" && status !== "done" && status !== "error") throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：status 无效");
  const path = value["path"];
  if (path !== undefined && (typeof path !== "string" || path.length > 4096)) throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：path 无效");
  const message = value["message"];
  if (message !== undefined && (typeof message !== "string" || message.length > 4096)) throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：message 无效");
  const durationMs = value["durationMs"];
  if (durationMs !== undefined && (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0)) throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：durationMs 无效");
  const countsValue = value["counts"];
  let counts: Readonly<Record<string, number>> | undefined;
  if (countsValue !== undefined) {
    const countsRecord = activityValue(countsValue);
    const parsedCounts: Record<string, number> = {};
    for (const [key, count] of Object.entries(countsRecord)) {
      if (!/^[-A-Za-z0-9_]{1,64}$/u.test(key) || typeof count !== "number" || !Number.isFinite(count)) throw new Error("RWMOD_VISUAL_ACTIVITY_INVALID：counts 无效");
      parsedCounts[key] = count;
    }
    counts = parsedCounts;
  }
  const detailsValue = value["details"];
  const details = detailsValue === undefined ? undefined : activityValue(detailsValue);
  return {
    id: typeof value["requestId"] === "string" && value["requestId"].length > 0 ? value["requestId"] : randomUUID(),
    at: new Date().toISOString(),
    source: "agent",
    kind,
    phase,
    operation,
    ...(path === undefined ? {} : { path }),
    ...(status === undefined ? {} : { status }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(message === undefined ? {} : { message }),
    ...(counts === undefined ? {} : { counts }),
    ...(details === undefined ? {} : { details }),
  };
}

function normalizedPlanArtifactPath(planId: string, artifact: string): string {
  const normalized = artifact.replaceAll("\\", "/");
  const prefix = `.rwmod/plans/${planId}/assets/`;
  const suffix = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : "";
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(planId) || planId.endsWith(".") || /:|[. ](?:\/|$)/u.test(suffix) || normalized.includes("\0") || suffix.length === 0 || !normalized.startsWith(prefix) || suffix.split("/").some((part) => part.length === 0 || part === "." || part === "..")) {
    throw new Error("RWMOD_VISUAL_PLAN_ARTIFACT_INVALID：产物必须位于当前计划的 .rwmod/plans/<planId>/assets/ 下");
  }
  if (forbiddenHistory(normalized)) throw new Error("RWMOD_VISUAL_PLAN_ARTIFACT_INVALID：禁止写入 history");
  return normalized;
}

async function materializePlanArtifacts(input: unknown, state: ServerState): Promise<readonly VisualArtifact[]> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return [];
  const value = input as Record<string, unknown>;
  const rawAttachments = value["attachments"];
  if (rawAttachments === undefined) return [];
  if (!Array.isArray(rawAttachments) || rawAttachments.length > 256) throw new Error("RWMOD_VISUAL_PLAN_ATTACHMENTS_INVALID：attachments 必须是最多 256 项数组");
  if (state.projectRoot === undefined) throw new Error("RWMOD_VISUAL_PROJECT_REQUIRED：计划产物需要 projectRoot");
  const planId = value["planId"];
  if (typeof planId !== "string") throw new Error("RWMOD_VISUAL_PLAN_ID_REQUIRED：附件计划必须提供 planId");
  const operationByArtifact = new Map<string, Record<string, unknown>>();
  const optionsValue = value["options"];
  const options = typeof optionsValue === "object" && optionsValue !== null && !Array.isArray(optionsValue) ? optionsValue as Record<string, unknown> : undefined;
  const rawOperations = value["operations"] ?? options?.["operations"];
  if (!Array.isArray(rawOperations)) throw new Error("RWMOD_VISUAL_PLAN_ATTACHMENTS_INVALID：attachments 必须对应 operations");
  for (const rawOperation of rawOperations) {
    if (typeof rawOperation !== "object" || rawOperation === null || Array.isArray(rawOperation)) continue;
    const operation = rawOperation as Record<string, unknown>;
    if (operation["kind"] !== "replaceAsset" || typeof operation["artifact"] !== "string") continue;
    const normalizedArtifact = normalizedPlanArtifactPath(planId, operation["artifact"]);
    if (operationByArtifact.has(normalizedArtifact)) throw new Error("RWMOD_VISUAL_PLAN_ATTACHMENTS_INVALID：同一产物不能有多个 replaceAsset 操作");
    operationByArtifact.set(normalizedArtifact, operation);
  }
  const root = await realpath(state.projectRoot);
  const artifacts: VisualArtifact[] = [];
  const pending = new Map<string, Buffer>();
  for (const raw of rawAttachments) {
    const attachment = activityValue(raw);
    const uploadId = attachment["uploadId"];
    const artifact = attachment["artifact"];
    if (typeof uploadId !== "string" || typeof artifact !== "string") throw new Error("RWMOD_VISUAL_PLAN_ATTACHMENTS_INVALID：每项必须提供 uploadId/artifact");
    let record = state.uploads.get(uploadId);
    const relativeArtifact = normalizedPlanArtifactPath(planId, artifact);
    const operation = operationByArtifact.get(relativeArtifact);
    if (operation === undefined) throw new Error(`RWMOD_VISUAL_PLAN_ATTACHMENTS_INVALID：附件没有对应 replaceAsset 操作：${relativeArtifact}`);
    const declaredHash = operation["artifactHash"];
    if (record === undefined) {
      const existing = await realpath(resolve(root, relativeArtifact)).catch(() => undefined);
      if (existing === undefined || !inside(root, existing) || typeof operation["mime"] !== "string") throw new Error("RWMOD_VISUAL_UPLOAD_NOT_FOUND：计划附件不存在或已过期");
      const data = await readFile(existing);
      if (createHash("sha256").update(data).digest("hex") !== declaredHash) throw new Error("RWMOD_VISUAL_PLAN_ARTIFACT_HASH_MISMATCH：物化附件哈希不一致");
      record = { fileName: basename(relativeArtifact), bytes: data.length, createdAt: Date.now(), data, mime: operation["mime"] };
    }
    const declaredBytes = operation["bytes"];
    const declaredMime = operation["mime"];
    if (typeof declaredHash !== "string" || declaredHash !== createHash("sha256").update(record.data).digest("hex")) throw new Error(`RWMOD_VISUAL_PLAN_ARTIFACT_HASH_MISMATCH：附件哈希与 replaceAsset 声明不一致：${relativeArtifact}`);
    if (typeof declaredBytes !== "number" || !Number.isInteger(declaredBytes) || declaredBytes !== record.data.length) throw new Error(`RWMOD_VISUAL_PLAN_ARTIFACT_BYTES_MISMATCH：附件大小与 replaceAsset 声明不一致：${relativeArtifact}`);
    if (typeof declaredMime !== "string" || declaredMime !== record.mime) throw new Error(`RWMOD_VISUAL_PLAN_ARTIFACT_MIME_MISMATCH：附件 MIME 与 replaceAsset 声明不一致：${relativeArtifact}`);
    if (typeof operation["target"] !== "string" || typeof operation["overwrite"] !== "boolean" || (operation["expectedHash"] !== null && typeof operation["expectedHash"] !== "string")) throw new Error(`RWMOD_VISUAL_PLAN_ATTACHMENTS_INVALID：replaceAsset 字段无效：${relativeArtifact}`);
    await assertOutsideLibrary(resolve(root, operation["target"]));
    const targetInfo = await projectAssetInfo(state, operation["target"]);
    const exists = targetInfo["exists"] === true;
    if (exists && operation["overwrite"] !== true) throw new Error(`RWMOD_VISUAL_PLAN_TARGET_EXISTS：目标已存在但未声明 overwrite：${operation["target"]}`);
    if (exists && operation["expectedHash"] !== targetInfo["sha256"]) throw new Error(`RWMOD_VISUAL_PLAN_TARGET_HASH_MISMATCH：目标原始哈希不匹配：${operation["target"]}`);
    if (!exists && (operation["overwrite"] === true || operation["expectedHash"] !== null)) throw new Error(`RWMOD_VISUAL_PLAN_TARGET_STATE_MISMATCH：新建目标必须使用 overwrite=false 且 expectedHash=null：${operation["target"]}`);
    const absolute = resolve(root, relativeArtifact);
    if (!inside(root, absolute)) throw new Error("RWMOD_VISUAL_PLAN_ARTIFACT_ESCAPE：计划产物超出项目根目录");
    if (pending.has(absolute)) throw new Error("RWMOD_VISUAL_PLAN_ATTACHMENTS_INVALID：计划附件重复");
    pending.set(absolute, record.data);
    artifacts.push({ path: relativeArtifact, mime: record.mime, bytes: record.data.length, sha256: declaredHash });
  }

  // 先校验所有附件，再按文件独占发布。重试只能复用完全相同的内容。
  for (const [absolute, data] of pending) {
    if (state.projectRoot !== root) throw new Error("RWMOD_VISUAL_PROJECT_MISMATCH：项目已切换，请重新审核");
    await managedDirectory(root, relative(root, dirname(absolute)).replaceAll("\\", "/"));
    const temporary = `${absolute}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, data, { flag: "wx" });
      try {
        await link(temporary, absolute);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (!(await lstat(absolute)).isFile() || !data.equals(await readFile(absolute))) {
          throw new Error("RWMOD_VISUAL_PLAN_ARTIFACT_CONFLICT：计划产物路径已存在且内容不同");
        }
      }
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }
  return artifacts;
}

async function setAgentControl(request: IncomingMessage, state: ServerState): Promise<{ readonly paused: boolean }> {
  if (request.headers["x-rwmod-client"] !== "ui") throw new Error("RWMOD_VISUAL_AGENT_CONTROL_FORBIDDEN：控制请求必须来自 GUI");
  const value = activityValue(JSON.parse((await readBody(request, 8 * 1024)).toString("utf8")));
  if (value["serviceId"] !== state.serviceId) throw new Error("RWMOD_VISUAL_AGENT_CONTROL_SERVICE_MISMATCH：服务 descriptor 已过期");
  const action = value["action"];
  if (action !== "pause" && action !== "resume") throw new Error("RWMOD_VISUAL_AGENT_CONTROL_INVALID：action 必须是 pause 或 resume");
  const paused = action === "pause";
  state.agentPaused = paused;
  publishActivity(state, { id: randomUUID(), at: new Date().toISOString(), source: "ui", kind: "operation", phase: "finished", operation: "agent-control", status: "done", message: paused ? "agent 操作已暂停" : "agent 操作已恢复" });
  return { paused };
}

function scanMime(path: string): string {
  const lower = path.toLocaleLowerCase("en");
  if (lower.endsWith(".rwanim.json")) return "application/json";
  if (lower.endsWith(".glb")) return "model/gltf-binary";
  if (lower.endsWith(".gltf")) return "model/gltf+json";
  if (lower.endsWith(".obj")) return "text/plain";
  return "image/*";
}

async function normalizeProjectRoot(input: string): Promise<string> {
  const resolved = await realpath(input).catch(() => resolve(input));
  try {
    return (await stat(resolved)).isFile() ? dirname(resolved) : resolved;
  } catch {
    return resolved;
  }
}

const WINDOWS_FOLDER_PICKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Windows.Forms",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
  "$dialog.Description = '选择 RWMod 项目文件夹'",
  "$dialog.ShowNewFolderButton = $false",
  "$initial = [Environment]::GetEnvironmentVariable('RWMOD_VISUAL_FOLDER_INITIAL')",
  "if (-not [string]::IsNullOrWhiteSpace($initial)) { try { if (Test-Path -LiteralPath $initial -PathType Container) { $dialog.SelectedPath = $initial } } catch {} }",
  "try { if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($dialog.SelectedPath) } } finally { $dialog.Dispose() }",
].join("; ");

async function runWindowsFolderPicker(initialPath: string | undefined, signal?: AbortSignal): Promise<string | null> {
  if (process.platform !== "win32") throw new Error("RWMOD_VISUAL_FOLDER_PICKER_UNSUPPORTED：原生文件夹选择仅支持 Windows");
  if (signal?.aborted === true) throw new Error("RWMOD_VISUAL_FOLDER_PICKER_CANCELLED：文件夹选择请求已取消");
  const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
  const executable = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const environment = { ...process.env, RWMOD_VISUAL_FOLDER_INITIAL: initialPath ?? "" };
  let child;
  try {
    child = spawn(executable, ["-NoLogo", "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", WINDOWS_FOLDER_PICKER_SCRIPT], {
      windowsHide: true,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`RWMOD_VISUAL_FOLDER_PICKER_UNAVAILABLE：无法启动 Windows 文件夹选择器：${error instanceof Error ? error.message : String(error)}`);
  }
  return await new Promise<string | null>((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const abort = (): void => {
      try { child.kill(); } catch { /* 子进程可能已经退出 */ }
      finish(() => rejectPromise(new Error("RWMOD_VISUAL_FOLDER_PICKER_CANCELLED：文件夹选择请求已取消")));
    };
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      callback();
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* 子进程可能已经退出 */ }
      finish(() => rejectPromise(new Error(`RWMOD_VISUAL_FOLDER_PICKER_TIMEOUT：文件夹选择超过 ${FOLDER_PICKER_TIMEOUT_MS / 1000}s`)));
    }, FOLDER_PICKER_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => finish(() => rejectPromise(new Error(`RWMOD_VISUAL_FOLDER_PICKER_UNAVAILABLE：文件夹选择器启动失败：${error.message}`))));
    child.once("close", (code, signalName) => {
      if (code !== 0) {
        const detail = stderr.trim().replaceAll(/\s+/gu, " ").slice(0, 512);
        finish(() => rejectPromise(new Error(`RWMOD_VISUAL_FOLDER_PICKER_FAILED：文件夹选择器退出（code=${code ?? "null"}, signal=${signalName ?? "none"}）${detail.length === 0 ? "" : `：${detail}`}`)));
        return;
      }
      const selected = stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0).at(-1) ?? "";
      if (selected.length === 0) { finish(() => resolvePromise(null)); return; }
      void (async () => {
        try {
          const canonical = await realpath(selected);
          const info = await stat(canonical);
          if (!info.isDirectory()) throw new Error("选择结果不是文件夹");
          finish(() => resolvePromise(canonical));
        } catch (error) {
          finish(() => rejectPromise(new Error(`RWMOD_VISUAL_FOLDER_PICKER_INVALID_SELECTION：选择的路径不可用：${error instanceof Error ? error.message : String(error)}`)));
        }
      })();
    });
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function pickProjectFolder(request: IncomingMessage): Promise<Readonly<Record<string, unknown>>> {
  if (request.headers["x-rwmod-client"] !== "ui") throw new Error("RWMOD_VISUAL_FOLDER_PICKER_FORBIDDEN：文件夹选择请求必须来自 GUI");
  const body = await readBody(request, 16 * 1024);
  let parsed: unknown = {};
  if (body.length > 0) {
    try { parsed = JSON.parse(body.toString("utf8")) as unknown; } catch { throw new Error("RWMOD_VISUAL_FOLDER_PICKER_INVALID：请求 JSON 无效"); }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("RWMOD_VISUAL_FOLDER_PICKER_INVALID：请求必须是对象");
  const value = parsed as Record<string, unknown>;
  const rawInitial = value["initialPath"] ?? value["project"];
  if (rawInitial !== undefined && (typeof rawInitial !== "string" || rawInitial.length > 4096)) throw new Error("RWMOD_VISUAL_FOLDER_PICKER_INVALID：initialPath 无效");
  const controller = new AbortController();
  const onAborted = (): void => controller.abort();
  request.once("aborted", onAborted);
  try {
    const selected = await runWindowsFolderPicker(rawInitial as string | undefined, controller.signal);
    if (selected === null) return { selected: false, path: null };
    return { selected: true, path: selected, projectRoot: selected, projectId: selected };
  } finally {
    request.removeListener("aborted", onAborted);
  }
}

async function setProjectRoot(request: IncomingMessage, state: ServerState): Promise<{ readonly projectRoot: string; readonly projectId: string }> {
  if (request.headers["x-rwmod-client"] !== "ui") throw new Error("RWMOD_VISUAL_PROJECT_CONTROL_FORBIDDEN：项目切换请求必须来自 GUI");
  const parsed = JSON.parse((await readBody(request, 16 * 1024)).toString("utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>)["project"] !== "string") {
    throw new Error("RWMOD_VISUAL_PROJECT_CONTROL_INVALID：project 必须是路径字符串");
  }
  const requested = String((parsed as Record<string, unknown>)["project"]).trim();
  if (requested.length === 0 || requested.length > 4096) throw new Error("RWMOD_VISUAL_PROJECT_CONTROL_INVALID：项目路径长度无效");
  const projectRoot = await normalizeProjectRoot(requested);
  const info = await stat(projectRoot).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) throw new Error("RWMOD_VISUAL_PROJECT_NOT_FOUND：项目路径不是可读目录");
  const previousRegistry = state.registryPath;
  const core = state.bridge ? await state.bridge.openVisualProject(requested) : undefined;
  state.projectRoot = await realpath(core?.projectRoot ?? projectRoot);
  state.projectLifetime.abort();
  state.projectLifetime = new AbortController();
  state.projectId = core?.projectId ?? state.projectRoot;
  invalidateProject(state);
  if (core) state.coreProject = Promise.resolve(core);
  state.rebindWatchers?.();
  if (state.handle) {
    const registered = await registerService(state, state.handle);
    if (registered !== undefined) state.registryPath = registered; else delete state.registryPath;
    if (previousRegistry !== state.registryPath) await unregisterService(previousRegistry, state.serviceId);
  }
  for (const uploadId of [...state.uploads.keys()]) releaseUpload(state, uploadId);
  publishActivity(state, { id: randomUUID(), at: new Date().toISOString(), source: "ui", kind: "operation", phase: "finished", operation: "project-control", status: "done", message: `已切换项目：${state.projectRoot}` });
  return { projectRoot: state.projectRoot, projectId: state.projectId };
}

async function scanProject(state: ServerState, force = false): Promise<ScanSummary> {
  if (force && state.scanPromiseGeneration !== state.scanGeneration) invalidateProject(state);
  const generation = state.scanGeneration;
  if (!force && state.scan !== undefined) return state.scan;
  if (state.projectRoot === undefined) throw new Error("RWMOD_VISUAL_PROJECT_REQUIRED：需要 projectRoot");
  if (state.scanPromise !== undefined && state.scanPromiseGeneration === generation) return state.scanPromise;
  const scanRoot = state.projectRoot;
  const scanProjectId = state.projectId;
  const scanId = randomUUID();
  const startedAt = Date.now();
  publishActivity(state, { id: scanId, at: new Date().toISOString(), source: "system", kind: "scan", phase: "started", operation: "scan", status: "running", message: "开始扫描项目文件夹" });
  const task = (async (): Promise<ScanSummary> => {
    const rootReal = await realpath(scanRoot);
    const directories: string[] = [];
    const files: string[] = [];
    const assets: Readonly<Record<string, unknown>>[] = [];
    const excludedDirectories = new Set<string>();
    const pending: { directory: string; prefix: string }[] = [{ directory: rootReal, prefix: "" }];
    let visited = 0;
    let truncated = false;
    while (pending.length > 0 && !truncated) {
      const current = pending.pop()!;
      let entries;
      try {
        entries = await readdir(current.directory, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const relativePath = current.prefix.length === 0 ? entry.name : `${current.prefix}/${entry.name}`;
        if (entry.isDirectory() && SKIP_SCAN_DIRS.has(entry.name.toLocaleLowerCase("en"))) {
          excludedDirectories.add(relativePath.replaceAll("\\", "/"));
          continue;
        }
        visited += 1;
        if (visited > MAX_SCAN_ENTRIES) { truncated = true; break; }
        const normalized = relativePath.replaceAll("\\", "/");
        if (entry.isDirectory()) {
          directories.push(normalized);
          pending.push({ directory: join(current.directory, entry.name), prefix: normalized });
        } else if (entry.isFile()) {
          files.push(normalized);
          if (/\.(?:png|jpe?g|webp|bmp|rwanim\.json|glb|gltf|obj)$/iu.test(entry.name)) {
            try {
              const info = await lstat(join(current.directory, entry.name));
              assets.push({ path: normalized, bytes: info.size, mime: scanMime(entry.name) });
            } catch {
              assets.push({ path: normalized, bytes: 0, mime: scanMime(entry.name) });
            }
          }
        }
        if (visited % SCAN_YIELD_EVERY === 0) {
          publishActivity(state, { id: scanId, at: new Date().toISOString(), source: "system", kind: "scan", phase: "progress", operation: "scan", status: "running", message: `已扫描 ${visited} 项`, counts: { visited, directories: directories.length, files: files.length, assets: assets.length } });
          await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
        }
      }
    }
    directories.sort((left, right) => left.localeCompare(right, "zh-CN"));
    files.sort((left, right) => left.localeCompare(right, "zh-CN"));
    assets.sort((left, right) => String(left["path"]).localeCompare(String(right["path"]), "zh-CN"));
    const summary: ScanSummary = {
      projectId: scanProjectId,
      directories,
      files,
      assets,
      counts: { visited, directories: directories.length, files: files.length, assets: assets.length },
      excludedDirectories: [...excludedDirectories].sort((left, right) => left.localeCompare(right, "zh-CN")),
      truncated,
      elapsedMs: Date.now() - startedAt,
    };
    if (state.scanGeneration === generation && state.projectRoot === scanRoot && state.projectId === scanProjectId) state.scan = summary;
    publishActivity(state, { id: scanId, at: new Date().toISOString(), source: "system", kind: "scan", phase: "finished", operation: "scan", status: truncated ? "error" : "done", message: truncated ? `扫描达到 ${MAX_SCAN_ENTRIES} 项上限` : `扫描完成，共 ${visited} 项`, counts: summary.counts, durationMs: summary.elapsedMs });
    return summary;
  })();
  state.scanPromise = task;
  state.scanPromiseGeneration = generation;
  try {
    return await task;
  } finally {
    if (state.scanPromise === task) {
      delete state.scanPromise;
      delete state.scanPromiseGeneration;
    }
  }
}

function graphQlField(query: string): { readonly field: string; readonly responseField: string; readonly mutation: boolean } {
  const kind = /^\s*(query|mutation|subscription)\b/iu.exec(query)?.[1]?.toLocaleLowerCase("en");
  const brace = query.indexOf("{");
  if (brace < 0) throw new Error("RWMOD_VISUAL_GRAPHQL_QUERY_INVALID：无法解析 GraphQL 字段");
  const match = /^\s*(?:(?<alias>[A-Za-z_][A-Za-z0-9_]*)\s*:\s*)?(?<field>[A-Za-z_][A-Za-z0-9_]*)/u.exec(query.slice(brace + 1));
  const field = match?.groups?.["field"];
  if (field === undefined) throw new Error("RWMOD_VISUAL_GRAPHQL_QUERY_INVALID：无法解析 GraphQL 字段");
  return { field, responseField: match?.groups?.["alias"] ?? field, mutation: kind === "mutation" };
}

function graphQlError(message: string, code: string, details?: unknown): { readonly errors: readonly Readonly<Record<string, unknown>>[] } {
  return { errors: [{ message, extensions: { code, details: details ?? null } }] };
}

function assertAgentMutationAllowed(request: IncomingMessage, state: ServerState, editIntent: boolean): void {
  if (editIntent && state.agentPaused && request.headers["x-rwmod-client"] === "agent") {
    throw new Error("RWMOD_VISUAL_AGENT_PAUSED：agent 操作已被 GUI 暂停，请点击恢复后重试");
  }
}

function operationHasEditIntent(operation: string, input: unknown): boolean {
  if (operation === "pixel-board") return !["read", "list", "sample", "preview"].includes(String(activityValue(input)["action"]));
  if (["plan", "alpha-clean", "pixel-repair", "import-png"].includes(operation)) return true;
  if (operation === "animation-edit") return animationSessionHasEditIntent(input);
  if (operation !== "effect-edit" && operation !== "effect-atlas") return false;
  if (typeof input === "object" && input !== null && !Array.isArray(input) && typeof (input as Record<string, unknown>)["path"] !== "string") return effectSessionHasEditIntent({ ...input, source: undefined });
  return effectSessionHasEditIntent(input);
}

function envelopeResult<T>(field: string, result: VisualEnvelope<T>): Record<string, unknown> {
  const output: Record<string, unknown> = { data: { [field]: result } };
  if (!result.ok) output["errors"] = [{ message: result.diagnostics[0]?.message ?? "视觉操作失败", extensions: { code: result.diagnostics[0]?.code ?? "RWMOD_VISUAL_OPERATION_FAILED", details: result.diagnostics[0]?.details ?? null } }];
  return output;
}

async function upload(request: IncomingMessage, state: ServerState): Promise<Record<string, unknown>> {
  pruneUploadCache(state);
  const bytes = await readBody(request);
  const contentType = String(request.headers["content-type"] ?? "application/json").toLocaleLowerCase("en");
  let fileName = "upload.bin";
  let mime = "application/octet-stream";
  let data: Buffer;
  if (contentType.includes("application/json")) {
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")) as unknown; } catch { throw new Error("RWMOD_VISUAL_UPLOAD_JSON_INVALID：上传 JSON 无效"); }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("RWMOD_VISUAL_UPLOAD_INVALID：上传内容必须是对象");
    const record = value as Record<string, unknown>;
    if (record["project"] !== undefined) await scopeProjectInput(record, state);
    if (typeof record["data"] !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/u.test(record["data"])) throw new Error("RWMOD_VISUAL_UPLOAD_DATA_INVALID：data 必须是 Base64");
    data = Buffer.from(record["data"], "base64");
    if (typeof record["fileName"] === "string") fileName = record["fileName"].replaceAll("\\", "/").split("/").at(-1) ?? fileName;
    if (typeof record["mime"] === "string") mime = record["mime"];
  } else if (contentType.includes("multipart/form-data")) {
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/u.exec(contentType);
    if (boundaryMatch?.[1] === undefined && boundaryMatch?.[2] === undefined) throw new Error("RWMOD_VISUAL_UPLOAD_MULTIPART_INVALID：缺少 boundary");
    const boundary = `--${boundaryMatch[1] ?? boundaryMatch[2]}`;
    const bodyText = bytes.toString("latin1");
    const start = bodyText.indexOf("\r\n\r\n");
    if (start < 0) throw new Error("RWMOD_VISUAL_UPLOAD_MULTIPART_INVALID：缺少文件内容");
    const header = bodyText.slice(0, start);
    const disposition = /filename="([^"]*)"/iu.exec(header);
    const type = /content-type:\s*([^\r\n]+)/iu.exec(header);
    fileName = disposition?.[1] ?? fileName;
    mime = type?.[1]?.trim() ?? mime;
    const end = bodyText.indexOf(`\r\n${boundary}`, start + 4);
    data = bytes.subarray(start + 4, end < 0 ? bytes.length : end);
  } else {
    throw new Error("RWMOD_VISUAL_UPLOAD_MEDIA_UNSUPPORTED：只支持 application/json 或 multipart/form-data");
  }
  if (data.length === 0) throw new Error("RWMOD_VISUAL_UPLOAD_EMPTY：上传文件不能为空");
  if (mime.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/u.test(mime)) throw new Error(`RWMOD_VISUAL_UPLOAD_MIME_UNSUPPORTED：不支持 ${mime}`);
  if (data.length > MAX_UPLOAD_CACHE_BYTES) throw new Error("RWMOD_VISUAL_UPLOAD_CACHE_LIMIT：单个上传超过缓存上限");
  if (state.uploads.size >= MAX_UPLOAD_CACHE_ENTRIES || state.uploadBytes + data.length > MAX_UPLOAD_CACHE_BYTES) {
    throw new Error("RWMOD_VISUAL_UPLOAD_CACHE_LIMIT：上传缓存已达到总量上限，请先提交计划或重新启动服务");
  }
  const uploadId = randomUUID();
  state.uploads.set(uploadId, { fileName, mime, bytes: data.length, data, createdAt: Date.now() });
  state.uploadBytes += data.length;
  return { ok: true, data: { uploadId, fileName, mime, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") }, diagnostics: [], warnings: [], artifacts: [] };
}

async function resolveUploadedInput(input: unknown, state: ServerState): Promise<unknown> {
  pruneUploadCache(state);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const value = input as Record<string, unknown>;
  const modelUploadId = value["modelUploadId"];
  const textureUploadId = value["textureUploadId"];
  if (typeof modelUploadId === "string" || typeof textureUploadId === "string") {
    const result: Record<string, unknown> = { ...value };
    if (typeof modelUploadId === "string") {
      const model = state.uploads.get(modelUploadId);
      if (model === undefined) throw new Error("RWMOD_VISUAL_UPLOAD_NOT_FOUND：模型上传内容不存在或已过期");
      result["model"] = { fileName: model.fileName, data: new Uint8Array(model.data) };
    }
    if (typeof textureUploadId === "string") {
      const texture = state.uploads.get(textureUploadId);
      if (texture === undefined) throw new Error("RWMOD_VISUAL_UPLOAD_NOT_FOUND：贴图上传内容不存在或已过期");
      result["texture"] = { fileName: texture.fileName, data: new Uint8Array(texture.data) };
    }
    return result;
  }
  if (typeof value["uploadId"] !== "string") return input;
  const record = state.uploads.get(value["uploadId"]);
  if (record === undefined) throw new Error("RWMOD_VISUAL_UPLOAD_NOT_FOUND：上传内容不存在或已过期");
  if (record.mime === "application/json") return { ...value, document: record.data.toString("utf8") };
  const decoded = await decodeRasterBuffer(record.data);
  return { ...value, image: rgbaToWire(decoded.image) };
}

async function scopeProjectInput(input: unknown, state: ServerState): Promise<unknown> {
  if (state.projectRoot === undefined || typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const value = input as Record<string, unknown>;
  if (typeof value["project"] !== "string") return typeof value["path"] === "string" || typeof value["sessionId"] === "string" ? { ...value, project: state.projectRoot } : input;
  const configured = await realpath(resolve(value["project"]));
  const root = (await stat(configured)).isFile() ? dirname(configured) : configured;
  if (relative(root, state.projectRoot)) {
    throw new Error("RWMOD_VISUAL_PROJECT_MISMATCH：请求项目必须是当前 visual 服务项目");
  }
  return { ...value, project: state.projectRoot };
}

async function route(request: IncomingMessage, response: ServerResponse, state: ServerState): Promise<void> {
  const path = (request.url ?? "/").split("?", 1)[0] ?? "/";
  if (request.method === "GET" && path === "/health") {
    json(response, 200, { ok: true, service: "rwmod-visual", protocolVersion: "visual/1.0", effectEditing: "session/1", animationEditing: "session/1", serviceId: state.serviceId, projectId: state.projectId, projectRoot: state.projectRoot ?? null, watchEnabled: state.watchEnabled, agentPaused: state.agentPaused, snapshotCount: state.snapshots.length });
    return;
  }
  if (request.method === "GET" && path === "/capabilities") {
    json(response, 200, visualCapabilities());
    return;
  }
  if (request.method === "GET" && path === "/activity") {
    json(response, 200, { ok: true, data: { events: state.activities, effectSessions: state.effectSessions.summaries(state.projectRoot), animationSessions: state.animationSessions.summaries(state.projectRoot) } });
    return;
  }
  if (request.method === "GET" && path === "/agent-control") {
    json(response, 200, { ok: true, data: { serviceId: state.serviceId, projectId: state.projectId, paused: state.agentPaused } });
    return;
  }
  if (request.method === "GET" && path === "/gui-snapshots") {
    if (request.headers["x-rwmod-client"] !== "agent") {
      json(response, 200, graphQlError("窗口截图收件箱只能由 agent 读取", "RWMOD_VISUAL_GUI_SNAPSHOT_INBOX_FORBIDDEN"));
      return;
    }
    json(response, 200, { ok: true, data: { snapshots: state.snapshots.map(guiSnapshotWire) }, diagnostics: [], warnings: [], artifacts: [] });
    return;
  }
  if (request.method === "POST" && path === "/gui-window-snapshot") {
    try {
      if (request.headers["x-rwmod-client"] !== "ui") throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_FORBIDDEN：窗口截图只能由当前 GUI 提交");
      const parsed = JSON.parse((await readBody(request, MAX_ACTIVITY_BODY_BYTES)).toString("utf8")) as unknown;
      const value = activityValue(parsed);
      if (value["serviceId"] !== state.serviceId) throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_SERVICE_MISMATCH：服务 descriptor 已过期");
      const snapshot = await captureWindowsGuiSnapshot(state, "user", "Windows 窗口");
      if (snapshot === undefined) throw new Error("RWMOD_VISUAL_WINDOWS_CAPTURE_UNAVAILABLE：当前平台无法读取 Windows 窗口截图");
      json(response, 200, { ok: true, data: { accepted: true, snapshot: { ...guiSnapshotWire(snapshot), data: undefined } }, diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_GUI_SNAPSHOT_FAILED"));
    }
    return;
  }
  if (request.method === "POST" && path === "/gui-snapshot") {
    try {
      json(response, 200, { ok: true, data: await submitGuiSnapshot(request, state), diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_GUI_SNAPSHOT_FAILED"));
    }
    return;
  }
  if (request.method === "POST" && path === "/gui-snapshot-request") {
    try {
      if (request.headers["x-rwmod-client"] !== "agent") throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_REQUEST_FORBIDDEN：窗口截图请求只能来自 agent");
      const parsed = JSON.parse((await readBody(request, MAX_ACTIVITY_BODY_BYTES)).toString("utf8")) as unknown;
      const value = activityValue(parsed);
      if (value["serviceId"] !== state.serviceId) throw new Error("RWMOD_VISUAL_GUI_SNAPSHOT_SERVICE_MISMATCH：服务 descriptor 已过期");
      const snapshot = await requestGuiSnapshot(state);
      json(response, 200, { ok: true, data: { snapshot: guiSnapshotWire(snapshot) }, diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_GUI_SNAPSHOT_FAILED"));
    }
    return;
  }
  if (request.method === "POST" && path === "/folder-picker") {
    try {
      json(response, 200, { ok: true, data: await pickProjectFolder(request), diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_FOLDER_PICKER_FAILED"));
    }
    return;
  }
  if (request.method === "POST" && path === "/project-control") {
    try {
      json(response, 200, { ok: true, data: await setProjectRoot(request, state), diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_PROJECT_CONTROL_FAILED"));
    }
    return;
  }
  if (request.method === "GET" && path === "/project-review-state") {
    if (!state.bridge || !state.projectRoot) { json(response, 200, visualError("RWMOD_VISUAL_CORE_REQUIRED", "需要主工具包核心审核")); return; }
    const project = await state.bridge.openVisualProject(state.projectRoot);
    json(response, 200, visualOk({ projectId: project.projectId, projectHash: project.projectHash }));
    return;
  }
  if (request.method === "GET" && path === "/project-scan") {
    try {
      json(response, 200, { ok: true, data: await scanProject(state, new URL(request.url ?? "/", "http://localhost").searchParams.get("refresh") === "1"), diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), "RWMOD_VISUAL_SCAN_FAILED"));
    }
    return;
  }
  if (request.method === "GET" && path === "/visual-candidate") {
    try {
      if (!state.projectRoot) throw new Error("请先打开项目");
      const params = new URL(request.url!, "http://localhost").searchParams;
      if (params.has("project")) await scopeProjectInput({ project: params.get("project") }, state);
      const data = await candidateBytes(state.projectRoot, params.get("path") ?? "", params.get("sha256") ?? "");
      response.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store", "Content-Length": data.byteLength });
      response.end(data);
    } catch (error) {
      json(response, 404, visualError("RWMOD_VISUAL_CANDIDATE_INVALID", error instanceof Error ? error.message : String(error)));
    }
    return;
  }
  if (request.method === "GET" && path === "/project-asset-info") {
    try {
      const params = new URL(request.url ?? "/", "http://localhost").searchParams;
      if (params.has("project")) await scopeProjectInput({ project: params.get("project") }, state);
      const requestedPath = params.get("path") ?? "";
      json(response, 200, { ok: true, data: await projectAssetInfo(state, requestedPath), diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_ASSET_INFO_FAILED"));
    }
    return;
  }
  if (request.method === "GET" && path === "/window-metrics") {
    const serviceId = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("serviceId") ?? undefined;
    json(response, 200, { ok: true, data: await readWindowsWindowMetrics(serviceId), diagnostics: [], warnings: [], artifacts: [] });
    return;
  }
  const uiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../ui");
  if (request.method === "GET" && (path === "/history.js" || path === "/effect-time.js" || path === "/animation.js")) {
    if (await staticFile(response, dirname(fileURLToPath(import.meta.url)), path.slice(1))) return;
  }
  if (request.method === "GET" && path === "/") {
    if (await staticFile(response, uiRoot, "index.html")) return;
    response.statusCode = 200;
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end("<!doctype html><meta charset=utf-8><title>rwmod-visual</title><p>视觉服务已启动。</p>");
    return;
  }
  if (request.method === "GET" && (path === "/app.js" || path === "/app-helpers.js" || path === "/effect-raw-fields.js" || path === "/pseudo3d.js" || path === "/pixel-board.js" || path === "/sprite-workbench.js" || path === "/styles.css")) {
    if (await staticFile(response, uiRoot, path.slice(1))) return;
  }
  if (request.method === "GET" && path === "/vendor/three.module.js") {
    if (await staticFile(response, dirname(THREE_MODULE_PATH), basename(THREE_MODULE_PATH))) return;
  }
  if (request.method === "GET" && path === "/vendor/html2canvas.esm.js") {
    if (await staticFile(response, dirname(HTML2CANVAS_MODULE_PATH), basename(HTML2CANVAS_MODULE_PATH))) return;
  }
  if (request.method === "GET" && path.startsWith("/vendor/three/addons/")) {
    if (await staticFile(response, THREE_ADDONS_ROOT, path.slice("/vendor/three/addons/".length))) return;
  }
  if (request.method === "GET" && path.startsWith("/project/") && state.projectRoot !== undefined) {
    if (await staticFile(response, state.projectRoot, path.slice("/project/".length))) return;
  }
  if (request.method === "POST" && path === "/upload") {
    try { json(response, 200, await upload(request, state)); } catch (error) { json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_UPLOAD_FAILED")); }
    return;
  }
  if (request.method === "POST" && path === "/activity") {
    try {
      const event = await readAgentActivity(request, state);
      publishActivity(state, event);
      json(response, 200, { ok: true, data: { accepted: true, id: event.id }, diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_ACTIVITY_FAILED"));
    }
    return;
  }
  if (request.method === "POST" && path === "/agent-control") {
    try {
      json(response, 200, { ok: true, data: await setAgentControl(request, state), diagnostics: [], warnings: [], artifacts: [] });
    } catch (error) {
      json(response, 200, graphQlError(error instanceof Error ? error.message : String(error), error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_AGENT_CONTROL_FAILED"));
    }
    return;
  }
  if (request.method !== "POST" || path !== "/graphql") {
    json(response, 404, { ok: false, error: { code: "RWMOD_VISUAL_ROUTE_NOT_FOUND", message: "路由不存在" } });
    return;
  }
  const activityId = randomUUID();
  const activityStartedAt = Date.now();
  let activityOperation = "graphql";
  let activityPublished = false;
  let activityStatus: ActivityEvent["status"] = "done";
  let activityMessage: string | undefined;
  let activityPath: string | undefined;
  let activityDetails: Record<string, unknown> | undefined;
  const activitySourceValue = activitySource(request);
  try {
    const parsed = JSON.parse((await readBody(request)).toString("utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("GraphQL 请求必须是 JSON 对象");
    const value = parsed as Record<string, unknown>;
    let field: string;
    let responseField: string;
    let mutation = false;
    if (typeof value["operation"] === "string") {
      const operationName = value["operation"];
      activityOperation = operationName;
      field = GRAPHQL_OPERATION_FIELDS[operationName] ?? operationName;
      responseField = field;
      mutation = !["references", "frame-compare", "inspect", "assets", "unit", "animate", "effect-preview", "effectPreview", "visualEffectPreview", "effect-edit", "visualEffectEdit", "animation-edit", "animationEdit", "visualAnimationEdit", "motion-review", "visualMotionReview", "screenshot", "visualScreenshot"].includes(operationName);
    } else if (typeof value["query"] === "string") {
      const parsedField = graphQlField(value["query"]);
      field = parsedField.field;
      responseField = parsedField.responseField;
      activityOperation = field;
      mutation = parsedField.mutation;
    } else {
      throw new Error("GraphQL 请求缺少 query 或 operation");
    }
    publishActivity(state, { id: activityId, at: new Date().toISOString(), source: activitySourceValue, kind: "operation", phase: "started", operation: activityOperation, status: "running" });
    activityPublished = true;
    const operation = GRAPHQL_FIELD_OPERATIONS[field];
    if (operation === undefined) {
      activityStatus = "error";
      activityMessage = `未知 GraphQL 字段：${field}`;
      json(response, 200, graphQlError(activityMessage, "RWMOD_VISUAL_GRAPHQL_FIELD_UNKNOWN", { field }));
      return;
    }
    const variables = typeof value["variables"] === "object" && value["variables"] !== null && !Array.isArray(value["variables"]) ? value["variables"] as Record<string, unknown> : {};
    const lifetime = state.projectLifetime.signal;
    let input = await scopeProjectInput(await resolveUploadedInput(value["input"] ?? variables["input"] ?? variables, state), state);
    lifetime.throwIfAborted();
    const library = ["unit", "motion-review", "inspect"].includes(operation) && activityValue(input)["source"] === "library";
    const editIntent = operationHasEditIntent(operation, input);
    assertAgentMutationAllowed(request, state, editIntent);
    let effectContext: { project: string; path: string; file: string } | undefined;
    let sharedEffect: ReturnType<EffectEditSessions["current"]>;
    if (!library && ["effect-edit", "effect-atlas", "unit", "effect-preview", "effect-trace", "effect-scenario", "motion-review"].includes(operation) && typeof input === "object" && input !== null && !Array.isArray(input)) {
      const record = input as Record<string, unknown>;
      if (operation === "effect-edit" && typeof record["project"] === "string" && typeof record["sessionId"] === "string" && record["path"] === undefined) {
        const context = state.effectSessions.locate(record["project"], record["sessionId"]);
        if (!context) { activityStatus = "error"; json(response, 200, envelopeResult(responseField, visualError("RWMOD_VISUAL_EFFECT_SESSION_CHANGED", "编辑会话已变化，请指定文件重新 read"))); return; }
        record["path"] = context.path;
      }
      if (typeof record["project"] === "string" && typeof record["path"] === "string") {
        const file = await safeProjectFile(record);
        const project = await normalizeProjectRoot(record["project"]);
        const path = relative(project, file).replaceAll("\\", "/");
        effectContext = { project, path, file };
        input = { ...record, project, path };
        sharedEffect = state.effectSessions.current(project, path);
        if (operation !== "effect-edit" && record["source"] === undefined && record["effectSource"] === undefined && sharedEffect) input = { ...input as Record<string, unknown>, [operation === "unit" || operation === "motion-review" ? "effectSource" : "source"]: sharedEffect.source };
      }
    }
    let animationContext: { project: string; path: string; file: string } | undefined;
    let sharedAnimation: ReturnType<AnimationEditSessions["current"]>;
    if (!library && ["animation-edit", "unit", "animate", "motion-review"].includes(operation) && typeof input === "object" && input !== null && !Array.isArray(input)) {
      const record = input as Record<string, unknown>;
      if (operation === "animation-edit" && typeof record["project"] === "string" && typeof record["sessionId"] === "string" && record["path"] === undefined) {
        const context = state.animationSessions.locate(record["project"], record["sessionId"]);
        if (!context) { activityStatus = "error"; json(response, 200, envelopeResult(responseField, visualError("RWMOD_VISUAL_ANIMATION_SESSION_CHANGED", "动画编辑会话已变化，请指定文件重新 read"))); return; }
        record["path"] = context.path;
      }
      if (typeof record["project"] === "string" && typeof record["path"] === "string") {
        const file = await safeProjectFile(record);
        const project = await normalizeProjectRoot(record["project"]);
        const path = relative(project, file).replaceAll("\\", "/");
        animationContext = { project, path, file };
        input = { ...record, project, path };
        sharedAnimation = state.animationSessions.current(project, path);
        if (operation !== "animation-edit" && operation !== "unit" && operation !== "animate" && record["document"] === undefined && sharedAnimation) input = { ...input as Record<string, unknown>, document: sharedAnimation.document };
      }
    }
    if (typeof input === "object" && input !== null && typeof (input as Record<string, unknown>)["path"] === "string") activityPath = (input as Record<string, unknown>)["path"] as string;
    if (operation === "screenshot") {
      const inputRecord = typeof input === "object" && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : {};
      const action = inputRecord["action"] === "inbox" || inputRecord["mode"] === "inbox" ? "inbox" : "capture";
      const snapshots = action === "capture" ? [await requestGuiSnapshot(state)] : state.snapshots;
      json(response, 200, envelopeResult(responseField, visualOk({ action, snapshots: snapshots.map(guiSnapshotWire) })));
      return;
    }
    if (operation === "assets") {
      if (state.projectRoot === undefined) { json(response, 200, envelopeResult(responseField, visualError("RWMOD_VISUAL_PROJECT_REQUIRED", "visualAssets 需要 projectRoot"))); return; }
      const scan = await scanProject(state);
      const result = visualOk({ projectId: state.projectId, assets: scan.assets, scan: { counts: scan.counts, truncated: scan.truncated, elapsedMs: scan.elapsedMs }, capabilities: visualCapabilities() });
      if (!result.ok) { activityStatus = "error"; activityMessage = result.diagnostics[0]?.message ?? "素材扫描失败"; }
      json(response, 200, envelopeResult(responseField, result));
      return;
    }
    if (operation === "serve") {
      const inputRecord = typeof input === "object" && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : {};
      const action = inputRecord["action"] === "stop" ? "stop" : inputRecord["action"] === "start" ? "start" : "status";
      if (action === "start" && inputRecord["open"] === true && state.handle) openNativeBrowser(`${state.handle.url}/?serviceId=${encodeURIComponent(state.serviceId)}`);
      const result = visualOk({ action, serviceId: state.serviceId, projectId: state.projectId, url: state.handle?.url ?? null, port: state.handle?.port ?? null, running: state.handle !== undefined, mutation });
      if (!result.ok) { activityStatus = "error"; activityMessage = result.diagnostics[0]?.message ?? "服务操作失败"; }
      json(response, 200, envelopeResult(responseField, result));
      if (action === "stop" && state.handle !== undefined) void state.handle.close();
      return;
    }
    let result: VisualEnvelope<unknown>;
    if (animationContext && operation === "animation-edit") {
      const record = input as Record<string, unknown>;
      result = await state.animationSessions.execute(animationContext.project, animationContext.path, record, async () => {
        const { project, path, file } = animationContext!;
        for (;;) {
          const generation = state.scanGeneration;
          const source = await readFile(file, "utf8");
          const loaded = path.toLowerCase().endsWith(".json") ? undefined : await cachedUnit(state, project, path);
          if (state.projectRoot !== undefined && state.projectRoot !== project) throw new Error("RWMOD_VISUAL_PROJECT_CHANGED：视觉项目已切换");
          if (generation === state.scanGeneration) return loaded === undefined ? { source, document: parseAnimationSource(source, "json") } : { source, document: loaded.document, dependencies: loaded.dependencies };
        }
      }, () => assertAgentMutationAllowed(request, state, true));
      if (result.ok && typeof result.data === "object" && result.data !== null) {
        const data = result.data as Record<string, unknown>;
        if (record["action"] !== "read" && data["phase"] !== "read") activityDetails = { animationSession: data["session"], phase: data["phase"], previewId: data["previewId"] ?? record["previewId"] ?? null };
      }
    } else if (effectContext && (operation === "effect-edit" || operation === "effect-atlas" && editIntent)) {
      const record = input as Record<string, unknown>;
      const editInput = operation === "effect-atlas" ? { ...record, action: "preview" } : record;
      result = await state.effectSessions.execute(effectContext.project, effectContext.path, editInput, () => readFile(effectContext!.file, "utf8"), () => assertAgentMutationAllowed(request, state, true));
      if (result.ok && typeof result.data === "object" && result.data !== null) {
        const data = result.data as Record<string, unknown>;
        if (editInput["action"] !== "read" && data["phase"] !== "read") activityDetails = { effectSession: data["session"], phase: data["phase"], previewId: data["previewId"] ?? editInput["previewId"] ?? null };
        if (operation === "effect-atlas") {
          const atlas = await dispatchVisualOperation("effect-atlas", { ...record, source: data["updatedSource"], edit: undefined, edits: undefined, expectedHash: undefined, rejectUnknown: undefined });
          result = atlas.ok ? { ...result, data: { ...data, ...atlas.data as Record<string, unknown> }, diagnostics: [...result.diagnostics, ...atlas.diagnostics] } : atlas;
        }
      }
    } else if (operation === "plan") {
      if (!state.bridge || !state.projectRoot) result = visualError("RWMOD_VISUAL_CORE_REQUIRED", "ChangePlan 审核需要通过主工具包启动视觉服务");
      else {
        const planInput = activityValue(input);
        const project = state.projectRoot;
        const generation = state.scanGeneration;
        const artifacts = await materializePlanArtifacts(input, state);
        try {
          const plan = await state.bridge.prepareVisualPlan(project, planInput);
          if (project !== state.projectRoot || generation !== state.scanGeneration) throw new Error("项目已变化，请重新审核");
          result = visualOk({ plan, artifacts }, { artifacts });
          if (Array.isArray(planInput["attachments"])) for (const attachment of planInput["attachments"]) if (attachment && typeof attachment === "object" && "uploadId" in attachment && typeof attachment.uploadId === "string") releaseUpload(state, attachment.uploadId);
        } catch (error) {
          const details = error && typeof error === "object" ? ("preflight" in error ? { preflight: error.preflight } : "details" in error ? { preflight: error.details } : undefined) : undefined;
          result = visualError("RWMOD_VISUAL_PLAN_REJECTED", error instanceof Error ? error.message : String(error), details);
        }
      }
    } else {
      const loaded = animationContext && ["unit", "animate"].includes(operation) && !animationContext.path.toLowerCase().endsWith(".json") ? await cachedUnit(state, animationContext.project, animationContext.path) : undefined;
      let document = sharedAnimation?.document;
      if (document === undefined && animationContext && operation === "animate" && animationContext.path.toLowerCase().endsWith(".json")) {
        const key = animationContext.file;
        let parsed = state.animationDocuments.get(key);
        if (parsed === undefined) { parsed = readFile(key, "utf8").then((source) => parseAnimationSource(source, "json")); state.animationDocuments.set(key, parsed); if (state.animationDocuments.size > 64) state.animationDocuments.delete(state.animationDocuments.keys().next().value!); }
        document = await parsed;
      }
      if (effectContext && ["effect-preview", "effect-atlas", "effect-trace", "effect-scenario", "motion-review"].includes(operation)) {
        const effectiveConfig = (await coreProject(state))?.unit(effectContext.path);
        if (effectiveConfig !== undefined) input = { ...activityValue(input), effectiveConfig };
      }
      const controller = new AbortController();
      response.once("close", () => controller.abort());
      result = await dispatchVisualOperation(operation, input, { signal: AbortSignal.any([lifetime, controller.signal]),
        ...(operation === "pixel-board" && state.watchEnabled && state.bridge ? {cachedUnit:(root:string,path:string)=>{ lifetime.throwIfAborted(); return cachedUnit(state,root,path); }} : {}), ...(loaded === undefined ? {} : { loaded }), imageCache: state.unitImages, ...(document === undefined ? {} : { document }) });
      if (sharedEffect && result.ok && typeof result.data === "object" && result.data !== null && !Array.isArray(result.data)) result = { ...result, data: { ...result.data, effectSession: sharedEffect.session } };
      if (sharedAnimation && result.ok && typeof result.data === "object" && result.data !== null && !Array.isArray(result.data)) result = { ...result, data: { ...result.data, animationSession: sharedAnimation.session } };
    }
    if (!result.ok) { activityStatus = "error"; activityMessage = result.diagnostics[0]?.message ?? "视觉操作失败"; }
    json(response, 200, envelopeResult(responseField, result));
  } catch (error) {
    activityStatus = "error";
    activityMessage = error instanceof Error ? error.message : String(error);
    json(response, 200, graphQlError(activityMessage, error instanceof Error && error.message.includes("：") ? error.message.slice(0, error.message.indexOf("：")) : "RWMOD_VISUAL_GRAPHQL_ERROR"));
  } finally {
    if (activityPublished) publishActivity(state, { id: activityId, at: new Date().toISOString(), source: activitySourceValue, kind: "operation", phase: activityStatus === "error" ? "error" : "finished", operation: activityOperation, status: activityStatus, durationMs: Date.now() - activityStartedAt, ...(activityPath === undefined ? {} : { path: activityPath }), ...(activityDetails === undefined ? {} : { details: activityDetails }), ...(activityMessage === undefined ? {} : { message: activityMessage }) });
  }
}

function wsFrame(payload: unknown, opcode = 0x1): Buffer {
  const data = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
  if (data.length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, data.length]), data]);
  if (data.length <= 0xffff) { const header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(data.length, 2); return Buffer.concat([header, data]); }
  const header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(data.length), 2); return Buffer.concat([header, data]);
}

function parseWsFrames(buffer: Buffer<ArrayBufferLike>): { readonly frames: readonly { readonly opcode: number; readonly payload: Buffer }[]; readonly rest: Buffer<ArrayBufferLike> } {
  const frames: { opcode: number; payload: Buffer }[] = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset]!;
    const second = buffer[offset + 1]!;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let headerLength = 2;
    if (length === 126) { if (offset + 4 > buffer.length) break; length = buffer.readUInt16BE(offset + 2); headerLength = 4; }
    else if (length === 127) { if (offset + 10 > buffer.length) break; const value = buffer.readBigUInt64BE(offset + 2); if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("WebSocket frame 过大"); length = Number(value); headerLength = 10; }
    const maskLength = masked ? 4 : 0;
    if (offset + headerLength + maskLength + length > buffer.length) break;
    const mask = masked ? buffer.subarray(offset + headerLength, offset + headerLength + 4) : undefined;
    const start = offset + headerLength + maskLength;
    const payload = Buffer.from(buffer.subarray(start, start + length));
    if (mask !== undefined) for (let index = 0; index < payload.length; index += 1) payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
    frames.push({ opcode: first & 0x0f, payload });
    offset = start + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export async function startVisualServer(options: VisualServerOptions = {}): Promise<VisualServerHandle> {
  const host = options.host === "localhost" ? "127.0.0.1" : options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") throw new Error("RWMOD_VISUAL_HOST_FORBIDDEN：服务只能绑定 127.0.0.1");
  const watchEnabled = options.watch ?? process.env["RWMOD_VISUAL_WATCH"] === "1";
  const bridge = await loadCoreBridge();
  const requestedRoot = options.projectRoot === undefined ? undefined : await normalizeProjectRoot(options.projectRoot);
  let core: CoreVisualProject | undefined;
  if (options.projectRoot !== undefined && bridge !== undefined) {
    try {
      core = await bridge.openVisualProject(options.projectRoot);
    } catch {
      core = undefined;
    }
  }
  const projectRoot = core?.projectRoot ?? requestedRoot;
  const state: ServerState = { projectLifetime: new AbortController(), effectSessions: new EffectEditSessions(), animationSessions: new AnimationEditSessions(), uploads: new Map(), uploadBytes: 0, serviceId: randomUUID(), projectId: options.projectId ?? core?.projectId ?? projectRoot ?? null, scanGeneration: 0, ...(bridge === undefined ? {} : { bridge }), ...(core === undefined ? {} : { coreProject: Promise.resolve(core) }), unitDocuments: new Map(), animationDocuments: new Map(), unitImages: new Map(), watchEnabled, sockets: new Set(), activities: [], agentPaused: false, snapshots: [], snapshotBytes: 0, snapshotWaiters: new Map(), ...(projectRoot === undefined ? {} : { projectRoot }) };
  const server = createServer((request, response) => { void route(request, response, state).catch((error) => json(response, 500, { ok: false, error: { code: "RWMOD_VISUAL_SERVER_ERROR", message: error instanceof Error ? error.message : String(error) } })); });
  let watcher: FSWatcher | undefined;
  state.rebindWatchers = () => {
    watcher?.close(); watcher = undefined;
    const project = state.projectRoot;
    if (!state.watchEnabled || project === undefined) return;
    try {
      watcher = watch(project, { recursive: true, encoding: "buffer" }, (event, filename) => {
        if (state.projectRoot !== project) return;
        const path = String(filename).replaceAll("\\", "/");
        if ([".rwmod", ".git", ".codegraph", "node_modules"].includes(path.split("/")[0]!.toLowerCase())) return;
        invalidateProject(state, filename === null ? undefined : path, event === "change");
        const frame = wsFrame({ type: "next", payload: { data: { projectChanged: { path, projectId: state.projectId, generation: state.scanGeneration } } } });
        for (const socket of state.sockets) if (!socket.destroyed) socket.write(frame);
      });
      watcher.on("error", () => { watcher?.close(); watcher = undefined; });
    } catch { /* 文件系统不支持监听时可显式刷新。 */ }
  };
  state.rebindWatchers();
  server.on("upgrade", (request, socket) => {
    if ((request.url ?? "").split("?", 1)[0] !== "/graphql") { socket.destroy(); return; }
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") { socket.destroy(); return; }
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    state.sockets.add(socket);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let pending = Buffer.alloc(0) as Buffer<ArrayBufferLike>;
    const send = (value: unknown): void => { if (!socket.destroyed) socket.write(wsFrame(value)); };
    send({ type: "connection_ack" });
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      try {
        const parsed = parseWsFrames(pending);
        pending = parsed.rest;
        for (const frame of parsed.frames) {
          if (frame.opcode === 0x8) { socket.end(wsFrame("", 0x8)); return; }
          if (frame.opcode === 0x9) { socket.write(wsFrame(frame.payload, 0xA)); continue; }
          if (frame.opcode !== 0x1) continue;
          try {
            const message = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
            if (message["type"] === "subscribe" || message["type"] === "start") {
              for (const event of state.activities.slice(-30)) send({ type: "next", payload: { data: { agentActivity: event } } });
            }
            if (message["type"] === "connection_init") send({ type: "connection_ack" });
          } catch { send({ type: "error", payload: { message: "WebSocket 消息不是 JSON", extensions: { code: "RWMOD_VISUAL_WS_JSON_INVALID" } } }); }
        }
      } catch { socket.destroy(); }
    });
    const close = (): void => { state.sockets.delete(socket); };
    socket.once("close", close); socket.once("error", close);
  });
  const automaticPort = !options.port;
  const firstPort = automaticPort ? randomInt(49_152, 65_536) : options.port!;
  // 高位端口不在浏览器禁用列表；按序遍历可用范围，避免随机重试漏掉空闲端口。
  for (let attempt = 0; ; attempt += 1) {
    const port = automaticPort ? 49_152 + (firstPort - 49_152 + attempt) % 16_384 : firstPort;
    try {
      await new Promise<void>((resolvePromise, reject) => {
        const onError = (error: Error): void => reject(error);
        server.once("error", onError);
        server.listen(port, host, () => { server.off("error", onError); resolvePromise(); });
      });
      break;
    } catch (error) {
      if (!automaticPort || attempt >= 16_383 || !["EADDRINUSE", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  const address = server.address();
  if (address === null || typeof address === "string") { await new Promise<void>((resolvePromise) => server.close(() => resolvePromise())); throw new Error("无法读取视觉服务端口"); }
  const handle: VisualServerHandle = {
    server,
    serviceId: state.serviceId,
    host,
    port: address.port,
    url: `http://${host}:${address.port}`,
    close: async () => {
      watcher?.close(); watcher = undefined;
      delete state.rebindWatchers;
      for (const socket of state.sockets) socket.destroy();
      state.sockets.clear();
      state.uploads.clear();
      state.effectSessions.clear();
      state.animationSessions.clear();
      state.uploadBytes = 0;
      state.snapshots.length = 0;
      state.snapshotBytes = 0;
      for (const waiter of state.snapshotWaiters.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("RWMOD_VISUAL_GUI_SNAPSHOT_CLOSED：visual 服务已关闭"));
      }
      state.snapshotWaiters.clear();
      try {
        await new Promise<void>((resolvePromise, reject) => server.close((error) => error === undefined ? resolvePromise() : reject(error)));
      } finally {
        await unregisterService(state.registryPath, state.serviceId);
      }
    },
  };
  state.handle = handle;
  const registryPath = await registerService(state, handle);
  if (registryPath !== undefined) state.registryPath = registryPath;
  return handle;
}

if (process.argv[1]?.endsWith("/server.js") === true || process.argv[1]?.endsWith("\\server.js") === true) {
  const port = Number(process.env["PORT"] ?? 0);
  const projectRoot = process.env["RWMOD_VISUAL_PROJECT"];
  const projectId = process.env["RWMOD_VISUAL_PROJECT_ID"];
  const watchEnabled = process.env["RWMOD_VISUAL_WATCH"] === "1";
  void startVisualServer({ port: Number.isInteger(port) && port >= 0 ? port : 0, watch: watchEnabled, ...(projectRoot === undefined ? {} : { projectRoot }), ...(projectId === undefined ? {} : { projectId }) }).then((handle) => {
    process.stdout.write(`${JSON.stringify({ url: handle.url, port: handle.port, serviceId: handle.serviceId, projectId: projectId ?? null })}\n`);
    if (process.env["RWMOD_VISUAL_OPEN"] !== "0") openNativeBrowser(`${handle.url}/?project=${encodeURIComponent(projectRoot ?? "")}&serviceId=${encodeURIComponent(handle.serviceId)}`);
    let shuttingDown = false;
    const shutdown = (): void => { if (shuttingDown) return; shuttingDown = true; void handle.close().finally(() => process.exit(0)); };
    process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
  }).catch((error) => { process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); process.exitCode = 1; });
}
