import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const metadata = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const releaseRoot = join(root, "release");
const temporaryRoot = await mkdtemp(join(root, ".release-"));
const requireFromRoot = createRequire(join(root, "package.json"));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: options.encoding ?? "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    shell: options.shell ?? false,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} 失败：${result.stderr || result.stdout || "子进程没有输出"}`);
  }
  return result.stdout;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha1(bytes) {
  return createHash("sha1").update(bytes).digest("hex");
}

async function filesUnder(directory, source = false) {
  if (!existsSync(directory)) return [];
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (source && (entry.isSymbolicLink() || !sourceAllowed(path))) continue;
    if (entry.isDirectory()) result.push(...await filesUnder(path, source));
    else if (entry.isFile()) result.push(path);
    else if (entry.isSymbolicLink()) {
      // pnpm 的 junction 需要跟随到真实目录，归档中不保留符号链接。
      const target = await realpath(path);
      const targetStat = await lstat(target);
      if (targetStat.isDirectory()) result.push(...await filesUnder(target));
      else if (targetStat.isFile()) result.push(path);
    }
  }
  return result;
}

function relativePath(path) {
  return relative(root, path).replaceAll("\\", "/");
}

function sourceAllowed(path) {
  const name = relativePath(path);
  if (!/^(?:(?:scripts|src|ui)(?:\/|$)|package\.json$|tsconfig\.json$|(?:README|MAINTENANCE)\.md$|LICENSE$|NOTICE$|\.gitignore$)/u.test(name)) return false;
  if (name.split("/").some((part) => [".git", ".local", ".codegraph", ".rwmod", "node_modules", "dist", "release", "native", ".vite", ".playwright-cli", "output"].includes(part))) return false;
  return !name.endsWith(".tsbuildinfo") && !name.endsWith(".zip") && !name.endsWith(".node");
}

async function copyFileEntry(source, destination) {
  await mkdir(dirname(destination), { recursive: true });
  const sourceStat = await lstat(source);
  if (sourceStat.isSymbolicLink()) {
    const target = await realpath(source);
    const targetStat = await lstat(target);
    if (targetStat.isDirectory()) return copyTree(target, destination);
    if (targetStat.isFile()) return copyFileEntry(target, destination);
  }
  if (sourceStat.isFile()) {
    const bytes = await readFile(source);
    await writeFile(destination, bytes);
  }
}

async function copyTree(source, destination, filter = () => true) {
  if (!existsSync(source)) return;
  const visited = new Set();
  const walk = async (current, prefix) => {
    const realCurrent = await realpath(current);
    if (visited.has(realCurrent)) return;
    visited.add(realCurrent);
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const sourcePath = join(current, entry.name);
      const relativeName = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (relativeName.split("/").includes(".bin")) continue;
      if (entry.isDirectory()) {
        await walk(sourcePath, relativeName);
      } else if (entry.isFile()) {
        if (filter(sourcePath)) await copyFileEntry(sourcePath, join(destination, relativeName));
      } else if (entry.isSymbolicLink()) {
        const target = await realpath(sourcePath);
        const targetStat = await lstat(target);
        if (targetStat.isDirectory()) await walk(target, relativeName);
        else if (targetStat.isFile() && filter(sourcePath)) await copyFileEntry(target, join(destination, relativeName));
      }
    }
  };
  await walk(source, "");
}

function createZip(artifact, parent, entry) {
  if (process.platform === "win32") run("tar", ["-a", "-cf", artifact, "-C", parent, entry]);
  else run("zip", ["-q", "-r", artifact, entry], { cwd: parent });
}

function sourceState(sourceFiles) {
  let top = "";
  try {
    top = String(run("git", ["rev-parse", "--show-toplevel"], { cwd: root })).trim();
  } catch {
    top = "";
  }
  if (top.length > 0 && resolve(top) === root) {
    const commit = String(run("git", ["rev-parse", "HEAD"], { cwd: root })).trim();
    const dirty = String(run("git", ["status", "--porcelain=v1"], { cwd: root })).trim().length > 0;
    return { commit, dirty, sourceMode: "git" };
  }
  const hash = createHash("sha1");
  for (const path of sourceFiles.sort((left, right) => relativePath(left).localeCompare(relativePath(right), "en"))) {
    const name = Buffer.from(relativePath(path), "utf8");
    const bytes = readFileSync(path);
    hash.update(name).update(Buffer.from([0])).update(bytes).update(Buffer.from([0]));
  }
  return { commit: hash.digest("hex"), dirty: false, sourceMode: "content-addressed" };
}

// 这里刻意使用同步读取：源码哈希只在发布启动时计算一次，避免异步排序带来不稳定结果。
function readFileSync(path) {
  return requireFromRoot("node:fs").readFileSync(path);
}

function pnpmPackageRoot(name) {
  const encoded = name.replace("/", "+");
  let current = root;
  for (;;) {
    const store = join(current, "node_modules", ".pnpm");
    if (existsSync(store)) {
      const entries = requireFromRoot("node:fs").readdirSync(store).filter((entry) => entry.startsWith(`${encoded}@`)).sort();
      for (const entry of entries) {
        const candidate = join(store, entry, "node_modules", ...name.split("/"));
        if (existsSync(join(candidate, "package.json"))) return candidate;
      }
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function writePackageReadme(directory, kind) {
  const text = kind === "source"
    ? `# rwmod-visual ${metadata.version} 源码包\n\n此包包含可审计源码、测试、构建脚本、许可证和第三方通知。\n`
    : `# rwmod-visual ${metadata.version} Windows x64\n\n此包包含 dist、UI、three、html2canvas、已通过 native self-check 的 sharp 与 Rust N-API 原生视觉计算核。需要 Node.js >=22。\n`;
  await writeFile(join(directory, "PACKAGE-README.md"), text, "utf8");
}

async function sourceArtifact(sourceFiles) {
  const stage = join(temporaryRoot, "source", "rwmod-visual");
  await mkdir(stage, { recursive: true });
  for (const path of sourceFiles.filter(sourceAllowed)) {
    await copyFileEntry(path, join(stage, relativePath(path)));
  }
  await writePackageReadme(stage, "source");
  const artifact = join(releaseRoot, `rwmod-visual-${metadata.version}-source.zip`);
  await rm(artifact, { force: true });
  createZip(artifact, join(temporaryRoot, "source"), "rwmod-visual");
  return artifact;
}

function resolvedPackageRoot(request, name) {
  try {
    return dirname(request.resolve(`${name}/package.json`));
  } catch {
    try {
      let current = dirname(request.resolve(name));
      for (;;) {
        const manifest = join(current, "package.json");
        if (existsSync(manifest) && JSON.parse(String(readFileSync(manifest))).name === name) return current;
        const parent = dirname(current);
        if (parent === current) return undefined;
        current = parent;
      }
    } catch { return undefined; }
  }
}

function packageRoot(name) {
  return resolvedPackageRoot(requireFromRoot, name) ?? pnpmPackageRoot(name);
}

function packageRootFrom(name, directory) {
  try {
    const request = createRequire(join(directory, "package.json"));
    const resolved = resolvedPackageRoot(request, name);
    if (resolved !== undefined) return resolved;
  } catch { /* 继续使用直接路径和工作区依赖回退。 */ }
  const direct = join(directory, ...name.split("/"));
  return existsSync(join(direct, "package.json")) ? direct : packageRoot(name);
}

async function copyPackageClosure(name, fromDirectory, destination, copied = new Set()) {
  if (copied.has(name)) return;
  const packagePath = packageRootFrom(name, fromDirectory);
  if (packagePath === undefined) throw new Error(`visual 运行时缺少依赖：${name}`);
  copied.add(name);
  await copyTree(packagePath, join(destination, ...name.split("/")), (path) => !relative(packagePath, path).split(/[\\/]/u).includes("node_modules"));
  const packageJson = JSON.parse(await readFile(join(packagePath, "package.json"), "utf8"));
  const dependencies = {
    ...(packageJson.dependencies ?? {}),
    ...(process.platform === "win32" && process.arch === "x64" ? (packageJson.optionalDependencies ?? {}) : {}),
  };
  for (const dependency of Object.keys(dependencies)) {
    // sharp 的可选包按平台裁剪，避免把其他系统的 native binary 带入 Windows 包。
    if (dependency.startsWith("@img/") && !dependency.includes("win32-x64")) continue;
    await copyPackageClosure(dependency, dirname(packagePath), destination, copied);
  }
}

async function portableArtifact() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("rwmod-visual Release 只允许在 Windows x64 上生成便携 artifact");
  }
  const stage = join(temporaryRoot, "windows-x64", "rwmod-visual");
  await mkdir(stage, { recursive: true });
  for (const name of ["package.json", "README.md", "LICENSE", "NOTICE"]) {
    await copyFileEntry(join(root, name), join(stage, name));
  }
  await copyTree(join(root, "dist"), join(stage, "dist"));
  await copyTree(join(root, "ui"), join(stage, "ui"));
  const nativeAddonName = "rwmod-visual-native.win32-x64.node";
  const nativeAddonSource = join(root, "native", nativeAddonName);
  let rustNativeBundled = false;
  if (existsSync(nativeAddonSource)) {
    await copyFileEntry(nativeAddonSource, join(stage, "native", nativeAddonName));
    rustNativeBundled = true;
  }
  for (const dependency of ["sharp", "three", "html2canvas"]) {
    const dependencyRoot = packageRoot(dependency);
    if (dependencyRoot === undefined) throw new Error(`找不到 ${dependency}，不能生成 Windows x64 artifact`);
    await copyPackageClosure(dependency, dirname(dependencyRoot), join(stage, "node_modules"));
  }
  await writePackageReadme(stage, "windows-x64");

  // 同时验证 native binary 能在即将发布的目录中加载，避免只验证开发工作区。
  run(process.execPath, ["-e", "const sharp=require('sharp'); if(!sharp.versions||!sharp.versions.vips) process.exit(2)"], { cwd: stage });
  run(process.execPath, ["-e", `import(${JSON.stringify(pathToFileURL(join(stage, "dist", "codec.js")).href)}).then((module) => { if (!module.hasSharp()) process.exit(2); })`], { cwd: stage, env: { RWMOD_VISUAL_SELF_CHECK: "1" } });
  run(process.execPath, ["-e", `import(${JSON.stringify(pathToFileURL(join(stage, "dist", "server.js")).href)})`], { cwd: stage, env: { RWMOD_VISUAL_SELF_CHECK: "1", RWMOD_VISUAL_OPEN: "0" } });
  if (rustNativeBundled) {
    run(process.execPath, ["-e", `import(${JSON.stringify(pathToFileURL(join(stage, "dist", "native.js")).href)}).then((m) => { const k = m.getNativeVisualKernel(); if (!k) process.exit(2); const png = k.encodePngRgba(new Uint8Array([255,0,0,255]), 1, 1, 6); const dec = k.decodePngRgba(png); if (dec.width !== 1 || dec.height !== 1 || dec.data[0] !== 255) process.exit(3); })`], { cwd: stage });
  }

  const artifact = join(releaseRoot, `rwmod-visual-${metadata.version}-windows-x64.zip`);
  await rm(artifact, { force: true });
  createZip(artifact, join(temporaryRoot, "windows-x64"), "rwmod-visual");
  return { artifact, rustNativeBundled };
}

async function rejectMachinePaths(directory) {
  const candidates = [root, dirname(root), process.env.USERPROFILE]
    .filter((value) => typeof value === "string" && value.length > 3)
    .map((value) => value.toLocaleLowerCase("en"));
  for (const path of await filesUnder(directory)) {
    const text = (await readFile(path)).toString("latin1").toLocaleLowerCase("en");
    if (candidates.some((candidate) => text.includes(candidate) || text.includes(candidate.replaceAll("\\", "/")))) {
      throw new Error(`发布包包含本机路径：${relative(directory, path)}`);
    }
  }
}

try {
  if (metadata.name !== "@rwmod/visual" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(metadata.version) || metadata.license !== "AGPL-3.0-only") {
    throw new Error("visual package.json 必须使用有效语义版本并保持 AGPL-3.0-only");
  }
  for (const path of ["ui/app.js", "ui/app-helpers.js", "ui/pseudo3d.js", "ui/sprite-workbench.js", "ui/pixel-board.js"]) run(process.execPath, ["--check", path], { cwd: root });
  await rm(releaseRoot, { recursive: true, force: true });
  await mkdir(releaseRoot, { recursive: true });
  const sourceFiles = await filesUnder(root, true);
  const state = sourceState(sourceFiles);
  if (state.dirty && process.env.RWMOD_ALLOW_DIRTY_RELEASE !== "1") {
    throw new Error("visual 源码存在未提交修改；仅本地验收可设置 RWMOD_ALLOW_DIRTY_RELEASE=1");
  }
  run(process.execPath, ["-e", `import(${JSON.stringify(pathToFileURL(join(root, "dist", "codec.js")).href)}).then((module) => { if (!module.hasSharp()) process.exit(2); })`], { cwd: root, env: { RWMOD_VISUAL_SELF_CHECK: "1" } });
  const sourceZip = await sourceArtifact(sourceFiles);
  const portable = await portableArtifact();
  const paths = [sourceZip, portable.artifact];
  await rejectMachinePaths(join(temporaryRoot, "source"));
  await rejectMachinePaths(join(temporaryRoot, "windows-x64"));
  const artifacts = paths.map((path) => {
    const bytes = readFileSync(path);
    return {
      role: path.endsWith("-source.zip") ? "source-audit" : "windows-x64",
      artifact: basename(path),
      mediaType: "application/zip",
      platform: path.endsWith("-source.zip") ? "source" : "windows-x64",
      bytes: bytes.length,
      sha256: sha256(bytes),
    };
  });
  const manifest = {
    schemaVersion: "1.0.0",
    name: "rwmod-visual",
    version: metadata.version,
    archiveRoot: "rwmod-visual",
    entrypoints: { worker: "dist/worker.js", server: "dist/server.js", ui: "ui/index.html" },
    commit: state.commit,
    dirty: state.dirty,
    sourceMode: state.sourceMode,
    license: "AGPL-3.0-only",
    capabilities: [
      "visual-worker", "visual-server", "animation", "render", "effects", "atlas", "sobel", "png", "jpeg", "webp", "bmp", "sharp-native",
      ...(portable.rustNativeBundled ? ["rust-native"] : []),
    ],
    protocol: { version: "visual/1.0", schemaHash: "rwmod-visual-schema-1.0.0", selfCheck: true },
    nativeBuild: {
      platform: "windows-x64",
      package: "sharp@0.33.5",
      verifiedInArtifact: true,
      loadSelfCheck: true,
      ...(portable.rustNativeBundled ? { rustNativeKernel: "native/rwmod-visual-native.win32-x64.node" } : {}),
    },
    artifacts,
  };
  await writeFile(join(releaseRoot, "release.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(join(releaseRoot, "SHA256SUMS.txt"), `${artifacts.map((item) => `${item.sha256}  ${item.artifact}`).join("\n")}\n`, "ascii");
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 });
}
