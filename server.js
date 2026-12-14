const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { attachCollaborationServer } = require('./collaboration-server');
const { createCodexService } = require('./codex-service');

const APP_ROOT = __dirname;
const PUBLIC_ROOT = path.join(APP_ROOT, 'public');
const APP_ASSETS_ROOT = path.join(APP_ROOT, 'assets');
const ACE_ASSETS_ROOT = path.join(APP_ROOT, 'node_modules', 'ace-builds', 'src-min-noconflict');
const PDFJS_ASSETS_ROOT = path.join(APP_ROOT, 'node_modules', 'pdfjs-dist');
const KATEX_ASSETS_ROOT = path.join(APP_ROOT, 'node_modules', 'katex', 'dist');
const DEFAULT_WORKSPACE_ROOT = path.resolve(
  process.env.NANOLEAF_WORKSPACE || path.join(APP_ROOT, 'workspace'),
);
const DATA_ROOT = path.resolve(process.env.NANOLEAF_DATA_ROOT || path.join(APP_ROOT, 'data'));
const PROJECTS_FILE = path.join(DATA_ROOT, 'projects.json');
const LAN_SETTINGS_FILE = path.join(DATA_ROOT, 'lan-settings.json');
const SERVICE_SETTINGS_FILE = path.join(DATA_ROOT, 'service-settings.json');
const PROFILE_SETTINGS_FILE = path.join(DATA_ROOT, 'profile-settings.json');
const CODEX_SETTINGS_FILE = path.join(DATA_ROOT, 'codex-settings.json');
const OVERLEAF_SYNC_ROOT = path.join(DATA_ROOT, 'overleaf-sync');
const OVERLEAF_AUTH_FILE = path.join(OVERLEAF_SYNC_ROOT, '.olauth');
const OVERLEAF_SYNC_EXE = path.join(OVERLEAF_SYNC_ROOT, 'venv', 'Scripts', 'ols.exe');
const OVERLEAF_SYNC_PYTHON = path.join(OVERLEAF_SYNC_ROOT, 'venv', 'Scripts', 'python.exe');
const SERVICE_PID_FILE = path.join(DATA_ROOT, 'nanoleaf.pid');
const HOST = process.env.NANOLEAF_HOST || '127.0.0.1';
const PORT = Number(process.env.NANOLEAF_PORT || 4177);
const NETWORK_CAPABLE = !['127.0.0.1', 'localhost', '::1'].includes(HOST);
const MAX_BODY_BYTES = 30 * 1024 * 1024;
const BUILD_DIRECTORY = '.tex-build';
const LOCAL_PICKER_RESULT_PREFIX = '__NANOLEAF_SELECTED_PATH__:';

const ignoredNames = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  BUILD_DIRECTORY,
]);

const generatedExtensions = new Set([
  '.aux',
  '.bbl',
  '.bcf',
  '.blg',
  '.fdb_latexmk',
  '.fls',
  '.lof',
  '.log',
  '.lot',
  '.nav',
  '.out',
  '.run.xml',
  '.snm',
  '.synctex.gz',
  '.toc',
]);

const textExtensions = new Set([
  '.bib',
  '.bst',
  '.cls',
  '.csv',
  '.json',
  '.md',
  '.sty',
  '.tex',
  '.txt',
  '.yaml',
  '.yml',
]);

const mimeTypes = {
  '.bcmap': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.tex': 'text/plain; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

let compileInProgress = false;
let browseInProgress = false;
const compileHistory = new Map();
const MAX_COMPILE_HISTORY = 24;
let projectRegistry = null;
let lanSettings = null;
let collaborationServer = null;
let serviceSettings = null;
let profileSettings = null;
let codexSettings = null;
let overleafLoginProcess = null;
let overleafLoginAuthFile = null;
const codexService = createCodexService({
  attachmentRoot: path.join(DATA_ROOT, 'codex-attachments'),
});

function isLoopbackAddress(address = '') {
  const normalized = String(address).toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

function isHostRequest(request) {
  return isLoopbackAddress(request.socket.remoteAddress);
}

function requestToken(request, url) {
  return String(request.headers['x-nanoleaf-token'] || url.searchParams.get('token') || '');
}

function tokenMatches(candidate) {
  if (!lanSettings?.token || !candidate) return false;
  const expected = Buffer.from(lanSettings.token);
  const received = Buffer.from(String(candidate));
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function isAuthorizedRequest(request, url) {
  return isHostRequest(request) || (isLanSharingEnabled() && tokenMatches(requestToken(request, url)));
}

function isLanSharingEnabled() {
  return NETWORK_CAPABLE && isWorkServiceActive() && lanSettings?.enabled === true;
}

function isWorkServiceActive() {
  return serviceSettings?.active !== false;
}

async function saveLanSettings() {
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  const temporaryFile = `${LAN_SETTINGS_FILE}.tmp`;
  await fsp.writeFile(temporaryFile, `${JSON.stringify(lanSettings, null, 2)}\n`, 'utf8');
  await fsp.rename(temporaryFile, LAN_SETTINGS_FILE);
}

async function saveServiceSettings() {
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  const temporaryFile = `${SERVICE_SETTINGS_FILE}.tmp`;
  await fsp.writeFile(temporaryFile, `${JSON.stringify(serviceSettings, null, 2)}\n`, 'utf8');
  await fsp.rename(temporaryFile, SERVICE_SETTINGS_FILE);
}

async function saveProfileSettings() {
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  const temporaryFile = `${PROFILE_SETTINGS_FILE}.tmp`;
  await fsp.writeFile(temporaryFile, `${JSON.stringify(profileSettings, null, 2)}\n`, 'utf8');
  await fsp.rename(temporaryFile, PROFILE_SETTINGS_FILE);
}

async function saveCodexSettings() {
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  const temporaryFile = `${CODEX_SETTINGS_FILE}.tmp`;
  await fsp.writeFile(temporaryFile, `${JSON.stringify(codexSettings, null, 2)}\n`, 'utf8');
  await fsp.rename(temporaryFile, CODEX_SETTINGS_FILE);
}

async function loadCodexSettings() {
  if (codexSettings) return codexSettings;
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  try {
    const saved = JSON.parse(await fsp.readFile(CODEX_SETTINGS_FILE, 'utf8'));
    const permissions = codexService.setPermissionMode(saved.permissionMode || 'read-only');
    const model = codexService.setModel(saved.model || '');
    const reasoningEffort = codexService.setReasoningEffort(saved.reasoningEffort || '');
    codexSettings = {
      permissionMode: permissions.mode,
      model,
      reasoningEffort,
      updatedAt: saved.updatedAt || null,
    };
    return codexSettings;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Could not read Codex settings: ${error.message}`);
  }
  const permissions = codexService.setPermissionMode('read-only');
  codexSettings = {
    permissionMode: permissions.mode,
    model: codexService.setModel(''),
    reasoningEffort: codexService.setReasoningEffort(''),
    updatedAt: null,
  };
  await saveCodexSettings();
  return codexSettings;
}

async function loadProfileSettings() {
  if (profileSettings) return profileSettings;
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  try {
    const saved = JSON.parse(await fsp.readFile(PROFILE_SETTINGS_FILE, 'utf8'));
    const collaboratorName = String(saved.collaboratorName || '').trim().slice(0, 32);
    profileSettings = {
      collaboratorName: collaboratorName || null,
      updatedAt: saved.updatedAt || null,
    };
    return profileSettings;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Could not read profile settings: ${error.message}`);
  }
  profileSettings = { collaboratorName: null, updatedAt: null };
  return profileSettings;
}

function profileView(hostRequest) {
  return hostRequest
    ? { collaboratorName: profileSettings?.collaboratorName || null }
    : null;
}

async function loadServiceSettings() {
  if (serviceSettings) return serviceSettings;
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  // A fresh controller launch always restores local editing. Pausing is only
  // for the lifetime of the current controller process.
  serviceSettings = { active: true };
  await saveServiceSettings();
  return serviceSettings;
}

function serviceView() {
  return {
    active: isWorkServiceActive(),
    controllerMode: 'background',
    canControl: true,
  };
}

async function loadLanSettings() {
  if (lanSettings) return lanSettings;
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  try {
    const saved = JSON.parse(await fsp.readFile(LAN_SETTINGS_FILE, 'utf8'));
    if (typeof saved.token === 'string' && saved.token.length >= 24) {
      lanSettings = {
        ...saved,
        // Sharing is deliberately never restored after a controller restart.
        // The host must explicitly enable it for every collaboration session.
        enabled: false,
      };
      if (saved.enabled !== false) await saveLanSettings();
      return lanSettings;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Could not read LAN settings: ${error.message}`);
  }

  lanSettings = {
    token: randomBytes(24).toString('base64url'),
    enabled: false,
    createdAt: new Date().toISOString(),
  };
  await saveLanSettings();
  return lanSettings;
}

function lanAddresses() {
  const candidates = [];
  for (const [interfaceName, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal || entry.address.startsWith('169.254.')) continue;
      const isVirtual = /tailscale|zerotier|hamachi|vpn|vEthernet|virtualbox|vmware|wsl|docker/i.test(interfaceName);
      const isPrivate = entry.address.startsWith('10.')
        || entry.address.startsWith('192.168.')
        || /^172\.(1[6-9]|2\d|3[01])\./.test(entry.address);
      const isCarrierGradeNat = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(entry.address);
      candidates.push({
        address: entry.address,
        priority: (isVirtual ? 100 : 0) + (isPrivate ? 0 : isCarrierGradeNat ? 20 : 40),
      });
    }
  }
  const bestPriority = new Map();
  for (const candidate of candidates) {
    bestPriority.set(
      candidate.address,
      Math.min(candidate.priority, bestPriority.get(candidate.address) ?? Number.POSITIVE_INFINITY),
    );
  }
  return [...bestPriority]
    .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0], 'en'))
    .map(([address]) => address);
}

function lanShareUrls() {
  if (!isLanSharingEnabled() || !lanSettings?.token) return [];
  return lanAddresses().map((address) => `http://${address}:${PORT}/?token=${encodeURIComponent(lanSettings.token)}`);
}

function lanView(hostRequest) {
  return {
    available: NETWORK_CAPABLE,
    enabled: isLanSharingEnabled(),
    isHost: hostRequest,
    shareUrls: hostRequest ? lanShareUrls() : [],
  };
}

function normalizeRelative(input = '') {
  return String(input).replaceAll('\\', '/').replace(/^\/+/, '');
}

function resolveInside(root, relativePath) {
  const normalized = normalizeRelative(relativePath);
  const absolute = path.resolve(root, normalized);
  const prefix = `${path.resolve(root)}${path.sep}`;

  if (absolute !== path.resolve(root) && !absolute.startsWith(prefix)) {
    throw new Error('Path is outside the configured workspace.');
  }

  return absolute;
}

function projectView(project) {
  return {
    ...project,
    exists: fs.existsSync(project.path),
    compilerChoice: ['auto', 'xelatex', 'lualatex', 'pdflatex'].includes(project.compilerChoice)
      ? project.compilerChoice
      : 'auto',
    overleaf: project.overleaf
      ? {
        projectName: String(project.overleaf.projectName || ''),
        projectId: String(project.overleaf.projectId || ''),
        projectUrl: String(project.overleaf.projectUrl || ''),
        lastSyncAt: project.overleaf.lastSyncAt || null,
        lastSyncDirection: project.overleaf.lastSyncDirection || null,
        lastSyncOk: project.overleaf.lastSyncOk === true,
      }
      : null,
  };
}

function overleafProjectId(value = '') {
  const match = String(value).match(/\/project\/([A-Za-z0-9]+)/i);
  return match ? match[1] : '';
}

function overleafProjectUrl(projectId = '') {
  return projectId ? `https://www.overleaf.com/project/${projectId}` : '';
}

function overleafStatus(project) {
  const configured = project?.overleaf?.projectName && fs.existsSync(OVERLEAF_AUTH_FILE);
  let authUpdatedAt = null;
  try {
    authUpdatedAt = fs.statSync(OVERLEAF_AUTH_FILE).mtime.toISOString();
  } catch {
    // The login file is not present yet.
  }
  return {
    configured: Boolean(project?.overleaf?.projectName),
    authenticated: fs.existsSync(OVERLEAF_AUTH_FILE),
    loginInProgress: Boolean(overleafLoginProcess),
    authUpdatedAt,
    ready: Boolean(configured && fs.existsSync(OVERLEAF_SYNC_EXE)),
    projectName: String(project?.overleaf?.projectName || ''),
    projectId: String(project?.overleaf?.projectId || ''),
    projectUrl: String(project?.overleaf?.projectUrl || ''),
    lastSyncAt: project?.overleaf?.lastSyncAt || null,
    lastSyncDirection: project?.overleaf?.lastSyncDirection || null,
    lastSyncOk: project?.overleaf?.lastSyncOk === true,
  };
}

function startOverleafLogin() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(OVERLEAF_SYNC_EXE)) {
      reject(new Error('尚未安装 overleaf-sync，请先完成 Overleaf 同步初始化。'));
      return;
    }
    if (overleafLoginProcess) {
      resolve({ started: false, alreadyRunning: true });
      return;
    }
    // ols asks for an interactive confirmation before overwriting an existing
    // auth file. The login window is detached from our server and has no stdin,
    // so use a fresh file and replace the active session only after success.
    const loginAuthFile = path.join(
      OVERLEAF_SYNC_ROOT,
      `.olauth.login-${process.pid}-${Date.now()}`,
    );
    try {
      fs.rmSync(loginAuthFile, { force: true });
    } catch {
      // The subsequent spawn will report a useful error if this path cannot be used.
    }
    const child = spawn(OVERLEAF_SYNC_EXE, [
      'login',
      '--auth-file', loginAuthFile,
    ], {
      cwd: OVERLEAF_SYNC_ROOT,
      windowsHide: false,
      stdio: 'ignore',
      detached: true,
    });
    overleafLoginProcess = child;
    overleafLoginAuthFile = loginAuthFile;
    child.once('error', () => {
      overleafLoginProcess = null;
      overleafLoginAuthFile = null;
      fs.rm(loginAuthFile, { force: true }, () => {});
    });
    child.once('close', (code) => {
      overleafLoginProcess = null;
      overleafLoginAuthFile = null;
      if (code === 0 && fs.existsSync(loginAuthFile)) {
        try {
          fs.copyFileSync(loginAuthFile, OVERLEAF_AUTH_FILE);
        } catch {
          // Keep the old session if replacing it fails.
        }
      }
      fs.rm(loginAuthFile, { force: true }, () => {});
    });
    child.unref();
    resolve({ started: true, alreadyRunning: false });
  });
}

async function ensureOverleafIgnore(projectRoot) {
  const ignorePath = path.join(projectRoot, '.olignore');
  if (fs.existsSync(ignorePath)) return;
  const defaults = [
    '*.aux', '*.bbl', '*.bcf', '*.blg', '*.fdb_latexmk', '*.fls', '*.lof',
    '*.log', '*.lot', '*.out', '*.run.xml', '*.synctex.gz', '*.toc',
    '.tex-build/*',
  ];
  await fsp.writeFile(ignorePath, `${defaults.join('\n')}\n`, 'utf8');
}

function resolveOverleafProjectName(project) {
  const configuredName = String(project.overleaf?.projectName || '').trim();
  const projectId = String(project.overleaf?.projectId || '').trim();
  if (!projectId || !fs.existsSync(OVERLEAF_SYNC_PYTHON)) return Promise.resolve(configuredName);
  const script = [
    'import sys',
    'from olsync.olsync import load_client',
    'client = load_client(sys.argv[1])',
    'project_id = sys.argv[2]',
    'matches = [item for item in client.all_projects() if item.get("id") == project_id]',
    'print(matches[0].get("name", "") if matches else "")',
  ].join('; ');
  return new Promise((resolve) => {
    const child = spawn(OVERLEAF_SYNC_PYTHON, [
      '-c', script,
      OVERLEAF_AUTH_FILE,
      projectId,
    ], { cwd: OVERLEAF_SYNC_ROOT, windowsHide: true });
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve(configuredName);
    }, 30000);
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(configuredName);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const resolvedName = output.trim().split(/\r?\n/).at(-1)?.trim();
      resolve(code === 0 ? resolvedName : configuredName);
    });
  });
}

async function runOverleafSync(project, direction) {
    if (!fs.existsSync(OVERLEAF_SYNC_EXE)) {
      throw new Error('尚未安装 overleaf-sync，请先完成 Overleaf 同步初始化。');
    }
    if (!fs.existsSync(OVERLEAF_AUTH_FILE)) {
      throw new Error('尚未登录 Overleaf，请先完成 Overleaf 登录。');
    }
    const projectName = await resolveOverleafProjectName(project);
    if (!projectName) throw new Error('当前 Overleaf 账号没有访问这个项目的权限，或项目链接已经失效。');
    if (project.overleaf.projectName !== projectName) project.overleaf.projectName = projectName;
    const args = [
      direction === 'push' ? '--local-only' : '--remote-only',
      '--name', projectName,
      '--path', project.path,
      '--auth-file', OVERLEAF_AUTH_FILE,
      '--olignore', '.olignore',
      '--verbose',
    ];
    return new Promise((resolve, reject) => {
      const child = spawn(OVERLEAF_SYNC_EXE, args, { cwd: project.path, windowsHide: true });
      let output = '';
      let promptBuffer = '';
      const handleOutput = (chunk) => {
      const text = chunk.toString();
      output += text;
      promptBuffer = `${promptBuffer}${text}`.slice(-2400);
      let answer = '';
      if (/Should the file be \[d\]eleted, \[r\]estored or \[i\]gnored\?/i.test(promptBuffer)) {
        // A pull keeps local-only metadata (for example AGENTS.md); a push
        // removes remote-only files so the selected local tree wins.
        answer = direction === 'pull' ? 'i\n' : 'd\n';
      } else if (/Overwrite it with the version from \[[^\]]+\]\?\s*\[y\/N\]:/i.test(promptBuffer)) {
        // The user chose a one-way operation, so the selected side wins.
        answer = 'y\n';
      }
      if (answer) {
        promptBuffer = '';
        try { child.stdin.write(answer); } catch {
          // The process may have exited between displaying the prompt and
          // writing the response.
        }
      }
      };
      child.stdout.on('data', handleOutput);
      child.stderr.on('data', handleOutput);
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('Overleaf 同步超时，请稍后重试。'));
      }, 180000);
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        const cleanOutput = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
        if (code === 0) resolve(cleanOutput);
        else reject(new Error(cleanOutput || `Overleaf 同步失败（退出码 ${code}）。`));
      });
    });
}

async function saveProjectRegistry() {
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  const temporaryFile = `${PROJECTS_FILE}.tmp`;
  await fsp.writeFile(temporaryFile, `${JSON.stringify(projectRegistry, null, 2)}\n`, 'utf8');
  await fsp.rename(temporaryFile, PROJECTS_FILE);
}

async function loadProjectRegistry() {
  if (projectRegistry) return projectRegistry;

  await fsp.mkdir(DEFAULT_WORKSPACE_ROOT, { recursive: true });
  await fsp.mkdir(DATA_ROOT, { recursive: true });
  try {
    const stored = JSON.parse(await fsp.readFile(PROJECTS_FILE, 'utf8'));
    projectRegistry = Array.isArray(stored) ? stored : [];
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Could not read project registry: ${error.message}`);
    projectRegistry = [];
  }

  await saveProjectRegistry();
  return projectRegistry;
}

async function getProject(projectId) {
  const projects = await loadProjectRegistry();
  const requestedId = String(projectId || '');
  const project = requestedId
    ? projects.find((item) => item.id === requestedId)
    : projects[0];
  if (!project) throw new Error('Project not found.');
  if (!fs.existsSync(project.path)) throw new Error('The project folder is no longer available.');
  return project;
}

async function projectFromRequest(request, url) {
  const projectId = String(
    request.headers['x-nanoleaf-project']
    || url?.searchParams.get('project')
    || '',
  );
  return getProject(projectId);
}

async function findMainDocument(projectRoot, preferredFile = '') {
  if (preferredFile) {
    const preferred = normalizeRelative(preferredFile);
    const preferredPath = resolveInside(projectRoot, preferred);
    if (fs.existsSync(preferredPath) && path.extname(preferredPath).toLowerCase() === '.tex') {
      return preferred;
    }
  }

  const candidates = [];
  async function visit(directory, relativeBase = '', depth = 0) {
    if (depth > 4 || candidates.length > 300) return;
    const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (ignoredNames.has(entry.name) || entry.name.startsWith('.')) continue;
      const relativePath = normalizeRelative(path.join(relativeBase, entry.name));
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath, relativePath, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.tex')) {
        candidates.push(relativePath);
      }
    }
  }
  await visit(projectRoot);

  candidates.sort((left, right) => {
    const leftName = path.basename(left).toLowerCase();
    const rightName = path.basename(right).toLowerCase();
    if ((leftName === 'main.tex') !== (rightName === 'main.tex')) return leftName === 'main.tex' ? -1 : 1;
    const depthDifference = left.split('/').length - right.split('/').length;
    return depthDifference || left.localeCompare(right, 'en');
  });

  for (const candidate of candidates) {
    const content = await fsp.readFile(resolveInside(projectRoot, candidate), 'utf8').catch(() => '');
    if (/\\documentclass(?:\[[^\]]*\])?\{/.test(content)) return candidate;
  }
  return candidates[0] || '';
}

async function addProject(projectPath, preferredFile = '') {
  const absolutePath = path.resolve(String(projectPath || ''));
  const stat = await fsp.stat(absolutePath);
  if (!stat.isDirectory()) throw new Error('The selected project path is not a folder.');

  const projects = await loadProjectRegistry();
  let project = projects.find((item) => path.resolve(item.path).toLowerCase() === absolutePath.toLowerCase());
  if (!project) {
    project = {
      id: randomUUID(),
      name: path.basename(absolutePath) || absolutePath,
      path: absolutePath,
      mainFile: '',
      createdAt: new Date().toISOString(),
      lastOpenedAt: null,
    };
    projects.push(project);
  }

  project.mainFile = await findMainDocument(absolutePath, preferredFile || project.mainFile);
  project.lastOpenedAt = new Date().toISOString();
  await saveProjectRegistry();
  return project;
}

function parseLocalPickerOutput(output) {
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith(LOCAL_PICKER_RESULT_PREFIX)) {
      return line.slice(LOCAL_PICKER_RESULT_PREFIX.length);
    }
  }
  return '';
}

function browseLocalPath(mode) {
  if (process.platform !== 'win32') throw new Error('Native file browsing is currently available on Windows only.');

  const modernFolderPickerSource = path.join(APP_ROOT, 'tools', 'picker', 'ModernFolderPicker.cs').replaceAll("'", "''");
  const ownerScript = [
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Windows.Forms; public sealed class NanoleafWindowWrapper : IWin32Window { public NanoleafWindowWrapper(IntPtr handle) { Handle = handle; } public IntPtr Handle { get; private set; } } public static class NanoleafNativeWindow { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); }' -ReferencedAssemblies System.Windows.Forms",
    '$foregroundHandle = [NanoleafNativeWindow]::GetForegroundWindow()',
    '$owner = [NanoleafWindowWrapper]::new($foregroundHandle)',
  ];
  const folderScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `Add-Type -Path '${modernFolderPickerSource}'`,
    "$selected = [Nanoleaf.NativeDialogs.ModernFolderPicker]::Pick('选择 LaTeX 项目文件夹', '选择文件夹')",
    `if (-not [string]::IsNullOrWhiteSpace($selected)) { Write-Output ('${LOCAL_PICKER_RESULT_PREFIX}' + $selected) }`,
  ].join('; ');
  const fileScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    ...ownerScript,
    '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
    "$dialog.Title = '选择 LaTeX 主文档'",
    "$dialog.Filter = 'LaTeX files (*.tex)|*.tex|All files (*.*)|*.*'",
    '$dialog.Multiselect = $false',
    '$result = if ($foregroundHandle -eq [IntPtr]::Zero) { $dialog.ShowDialog() } else { $dialog.ShowDialog($owner) }',
    `if ($result -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ('${LOCAL_PICKER_RESULT_PREFIX}' + $dialog.FileName) }`,
  ].join('; ');

  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoLogo',
      '-NoProfile',
      '-STA',
      '-Command',
      mode === 'file' ? fileScript : folderScript,
    ], {
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));

    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('The local file picker timed out.'));
    }, 10 * 60 * 1000);

    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      const output = parseLocalPickerOutput(Buffer.concat(stdout).toString('utf8'));
      const errorOutput = Buffer.concat(stderr).toString('utf8').trim();
      if (code !== 0) {
        reject(new Error(errorOutput || 'Could not open the local file picker.'));
        return;
      }
      resolve(output);
    });
  });
}

function sendJson(response, statusCode, value) {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function sendText(response, statusCode, value) {
  response.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(value),
    'Cache-Control': 'no-store',
  });
  response.end(value);
}

function sendServerEvent(response, event) {
  response.write(`id: ${event.sequence}\n`);
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

async function readJsonBody(request) {
  const chunks = [];
  let total = 0;

  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Request body is too large.');
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function commandPath(command) {
  const executable = command.toLowerCase().endsWith('.exe') ? command : `${command}.exe`;

  if (process.platform === 'win32') {
    const portable = path.join(
      APP_ROOT,
      'tools',
      'miktex',
      'texmfs',
      'install',
      'miktex',
      'bin',
      'x64',
      executable,
    );
    if (fs.existsSync(portable)) return portable;
  }

  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = spawnSync(locator, [command], {
    encoding: 'utf8',
    windowsHide: true,
  });

  if (result.status === 0) {
    const discovered = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (discovered) return discovered;
  }

  if (process.platform === 'win32') {
    const candidates = [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64', executable),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'MiKTeX', 'miktex', 'bin', 'x64', executable),
    ].filter(Boolean);
    const bundled = candidates.find((candidate) => fs.existsSync(candidate));
    if (bundled) return bundled;
  }

  return null;
}

function texFontEnvironment() {
  const fontRoots = [
    process.env.WINDIR && path.join(process.env.WINDIR, 'Fonts'),
    path.join(APP_ROOT, 'tools', 'miktex', 'texmfs', 'install', 'fonts', 'opentype'),
    path.join(APP_ROOT, 'tools', 'miktex', 'texmfs', 'install', 'fonts', 'truetype'),
  ].filter((directory) => directory && fs.existsSync(directory));
  if (fontRoots.length === 0) return {};
  return {
    // XeTeX/fontspec uses this search path for system and bundled fonts. The
    // recursive `//` suffix is required by kpathsea on Windows.
    OSFONTDIR: fontRoots.map((directory) => `${directory}//`).join(path.delimiter),
  };
}

function detectCompiler(preferred = 'auto') {
  if (preferred === 'xelatex') {
    const command = commandPath('xelatex');
    return command ? { kind: 'xelatex', command, label: 'XeLaTeX' } : null;
  }
  if (preferred === 'lualatex') {
    const command = commandPath('lualatex');
    return command ? { kind: 'lualatex', command, label: 'LuaLaTeX' } : null;
  }
  if (preferred === 'pdflatex') {
    const command = commandPath('pdflatex');
    return command ? { kind: 'pdflatex', command, label: 'pdfLaTeX' } : null;
  }
  const pdflatex = commandPath('pdflatex');
  if (pdflatex) return { kind: 'pdflatex', command: pdflatex, label: 'pdfLaTeX' };

  const xelatex = commandPath('xelatex');
  if (xelatex) return { kind: 'xelatex', command: xelatex, label: 'XeLaTeX' };

  const lualatex = commandPath('lualatex');
  if (lualatex) return { kind: 'lualatex', command: lualatex, label: 'LuaLaTeX' };

  const tectonic = commandPath('tectonic');
  if (tectonic) return { kind: 'tectonic', command: tectonic, label: 'Tectonic' };

  return null;
}

async function listWorkspace(directory, relativeBase = '') {
  const entries = await fsp.readdir(directory, { withFileTypes: true });
  const result = [];

  entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
    return left.name.localeCompare(right.name, 'en');
  });

  for (const entry of entries) {
    if (ignoredNames.has(entry.name)) continue;

    const relativePath = normalizeRelative(path.join(relativeBase, entry.name));
    const absolutePath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      result.push({ path: relativePath, type: 'directory' });
      result.push(...await listWorkspace(absolutePath, relativePath));
      continue;
    }

    if (!entry.isFile()) continue;
    const extension = path.extname(entry.name).toLowerCase();
    if (generatedExtensions.has(extension)) continue;

    const stat = await fsp.stat(absolutePath);
    result.push({
      path: relativePath,
      type: 'file',
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      editable: textExtensions.has(extension) || extension === '',
    });
  }

  return result;
}

function runProcess(command, args, cwd, environment = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...texFontEnvironment(), ...environment },
      windowsHide: true,
    });

    const output = [];
    let outputBytes = 0;
    const maxOutputBytes = 4 * 1024 * 1024;

    const collect = (chunk) => {
      if (outputBytes >= maxOutputBytes) return;
      outputBytes += chunk.length;
      output.push(chunk);
    };

    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    const timeout = setTimeout(() => child.kill(), 120_000);

    child.on('error', (error) => {
      clearTimeout(timeout);
      resolve({
        code: -1,
        durationMs: Date.now() - startedAt,
        output: `${output.join('')}\n${error.message}`.trim(),
      });
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      resolve({
        code: code ?? -1,
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(output).toString('utf8').trim(),
      });
    });
  });
}

function extractDiagnostics(output) {
  const diagnostics = [];
  const seen = new Set();
  const lines = output.split(/\r?\n/);

  for (const line of lines) {
    const fileLine = line.match(/^(.*?\.tex):(\d+):\s*(.+)$/i);
    const latexError = line.match(/^!\s*(.+)$/);
    const warning = line.match(/^(?:LaTeX|Package\s+\S+) Warning:\s*(.+)$/i);
    const match = fileLine || latexError || warning;
    if (!match) continue;

    const item = fileLine
      ? { file: normalizeRelative(fileLine[1]), line: Number(fileLine[2]), message: fileLine[3], level: 'error' }
      : { message: match[1], level: latexError ? 'error' : 'warning' };
    const key = JSON.stringify(item);
    if (!seen.has(key)) {
      diagnostics.push(item);
      seen.add(key);
    }
    if (diagnostics.length >= 30) break;
  }

  return diagnostics;
}

function parseSynctexOutput(output) {
  const records = [];
  const numericFields = new Set(['page', 'x', 'y', 'h', 'v', 'width', 'height', 'line', 'column', 'offset']);
  let current = null;
  let insideResult = false;

  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === 'SyncTeX result begin') {
      insideResult = true;
      continue;
    }
    if (line === 'SyncTeX result end') break;
    if (!insideResult) continue;

    const field = line.match(/^([A-Za-z]+):(.*)$/);
    if (!field) continue;
    const rawKey = field[1];
    const key = rawKey === 'W' ? 'width' : rawKey === 'H' ? 'height' : rawKey.toLowerCase();
    const value = field[2].trim();
    if (key === 'output' && current && Object.keys(current).length > 0) {
      records.push(current);
      current = null;
    }
    if (!current) current = {};
    current[key] = numericFields.has(key) ? Number(value) : value;
  }

  if (current && Object.keys(current).length > 0) records.push(current);
  return records;
}

function compiledArtifact(projectId, mainFile) {
  const normalizedMain = normalizeRelative(mainFile);
  const record = compileHistory.get(`${projectId}:${normalizedMain}`);
  if (!record?.pdfPath || !fs.existsSync(record.pdfPath)) return null;
  const stem = record.pdfPath.replace(/\.pdf$/i, '');
  const synctexPath = [`${stem}.synctex.gz`, `${stem}.synctex`].find((candidate) => fs.existsSync(candidate));
  return { mainFile: normalizedMain, pdfPath: record.pdfPath, synctexPath };
}

function rememberCompileRecord(key, record) {
  compileHistory.delete(key);
  compileHistory.set(key, record);
  while (compileHistory.size > MAX_COMPILE_HISTORY) {
    const oldestKey = compileHistory.keys().next().value;
    if (oldestKey === undefined) break;
    compileHistory.delete(oldestKey);
  }
}

async function prepareCleanBuildArea(buildParentDirectory, mainStem, stableBuildDirectory) {
  const runPrefix = `.${mainStem}.run-`;
  const previousPrefix = `.${mainStem}.previous-`;
  const entries = await fsp.readdir(buildParentDirectory, { withFileTypes: true });
  const runDirectories = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(runPrefix))
    .map((entry) => path.join(buildParentDirectory, entry.name));
  const previousDirectories = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(previousPrefix))
    .map((entry) => path.join(buildParentDirectory, entry.name));

  if (!fs.existsSync(stableBuildDirectory) && previousDirectories.length > 0) {
    const recoveryDirectory = previousDirectories.shift();
    await fsp.rename(recoveryDirectory, stableBuildDirectory);
  }

  await Promise.all(
    [...runDirectories, ...previousDirectories]
      .map((directory) => fsp.rm(directory, { recursive: true, force: true })),
  );
}

async function publishCleanBuild(stagingDirectory, stableBuildDirectory, previousDirectory) {
  const hadStableBuild = fs.existsSync(stableBuildDirectory);
  if (hadStableBuild) await fsp.rename(stableBuildDirectory, previousDirectory);

  try {
    await fsp.rename(stagingDirectory, stableBuildDirectory);
  } catch (error) {
    if (hadStableBuild && !fs.existsSync(stableBuildDirectory) && fs.existsSync(previousDirectory)) {
      await fsp.rename(previousDirectory, stableBuildDirectory);
    }
    throw error;
  }

  if (hadStableBuild) {
    await fsp.rm(previousDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

async function compileTex(mainFile, workspaceRoot, projectId, preferredCompiler = 'auto') {
  const normalizedMain = normalizeRelative(mainFile);
  if (path.extname(normalizedMain).toLowerCase() !== '.tex') {
    throw new Error('The main document must be a .tex file.');
  }

  const sourcePath = resolveInside(workspaceRoot, normalizedMain);
  const sourceStat = await fsp.stat(sourcePath);
  if (!sourceStat.isFile()) throw new Error('The selected main document does not exist.');

  const compiler = detectCompiler(preferredCompiler);
  if (!compiler) {
    const message = [
      `The selected compiler is unavailable: ${preferredCompiler}.`,
      'Choose another compiler or install the selected MiKTeX/TeX Live engine.',
    ].join('\n');
    return {
      ok: false,
      compiler: null,
      output: message,
      diagnostics: [{ level: 'error', message }],
    };
  }

  const sourceDirectory = path.dirname(sourcePath);
  const mainName = path.basename(sourcePath);
  const mainStem = path.basename(sourcePath, '.tex');
  const relativeDirectory = path.dirname(normalizedMain) === '.' ? '' : path.dirname(normalizedMain);
  const buildParentDirectory = resolveInside(
    workspaceRoot,
    path.join(BUILD_DIRECTORY, relativeDirectory),
  );
  const stableBuildDirectory = path.join(buildParentDirectory, mainStem);
  const runId = randomUUID();
  const buildDirectory = path.join(buildParentDirectory, `.${mainStem}.run-${runId}`);
  const previousDirectory = path.join(buildParentDirectory, `.${mainStem}.previous-${runId}`);
  await fsp.mkdir(buildParentDirectory, { recursive: true });
  await prepareCleanBuildArea(buildParentDirectory, mainStem, stableBuildDirectory);
  await fsp.mkdir(buildDirectory);

  try {
    let result;
    let commandDescription;
    let buildSteps = 1;
    let bibliographyTool = '';

    if (compiler.kind === 'latexmk-xelatex') {
      const args = [
        '-xelatex',
        '-pdf',
        '-interaction=nonstopmode',
        '-halt-on-error',
        '-file-line-error',
        '-synctex=1',
        `-outdir=${buildDirectory}`,
        mainName,
      ];
      commandDescription = `latexmk ${args.join(' ')}`;
      result = await runProcess(compiler.command, args, sourceDirectory);
    } else if (compiler.kind === 'tectonic') {
      const args = ['-X', 'compile', mainName, '--outdir', buildDirectory, '--synctex'];
      commandDescription = `tectonic ${args.join(' ')}`;
      result = await runProcess(compiler.command, args, sourceDirectory);
    } else if (compiler.kind === 'xelatex' || compiler.kind === 'lualatex' || compiler.kind === 'pdflatex') {
      const engineName = compiler.kind;
      const args = [
        '-interaction=nonstopmode',
        '-halt-on-error',
        '-file-line-error',
        '-synctex=1',
        `-output-directory=${buildDirectory}`,
        mainName,
      ];
      commandDescription = `${engineName} ${args.join(' ')}`;
      const runs = [await runProcess(compiler.command, args, sourceDirectory)];

      const auxPath = path.join(buildDirectory, `${mainStem}.aux`);
      const bibtex = commandPath('bibtex');
      if (bibtex && fs.existsSync(auxPath)) {
        const auxContents = await fsp.readFile(auxPath, 'utf8').catch(() => '');
        if (auxContents.includes('\\bibdata')) {
          bibliographyTool = 'BibTeX';
          runs.push(await runProcess(bibtex, [mainStem], buildDirectory, {
            BIBINPUTS: `${sourceDirectory}${path.delimiter}`,
            BSTINPUTS: `${sourceDirectory}${path.delimiter}`,
          }));
        }
      }

      if (runs.every((run) => run.code === 0)) {
        runs.push(await runProcess(compiler.command, args, sourceDirectory));
        runs.push(await runProcess(compiler.command, args, sourceDirectory));
      }

      buildSteps = runs.length;
      result = {
        code: runs.find((run) => run.code !== 0)?.code ?? 0,
        durationMs: runs.reduce((sum, run) => sum + run.durationMs, 0),
        output: runs.map((run, index) => `--- pass ${index + 1} ---\n${run.output}`).join('\n\n'),
      };
    }

    const stagedPdfPath = path.join(buildDirectory, `${mainStem}.pdf`);
    const succeeded = result.code === 0 && fs.existsSync(stagedPdfPath);
    const cleanBuildSummary = [
      '[Nanoleaf] 干净编译：本次未读取上一次的辅助文件。',
      `[Nanoleaf] 构建步骤：${buildSteps}${bibliographyTool ? `（包含 ${bibliographyTool}）` : ''}。`,
    ].join('\n');
    const output = `${cleanBuildSummary}\n$ ${commandDescription}\n\n${result.output}`;

    if (succeeded) {
      await publishCleanBuild(buildDirectory, stableBuildDirectory, previousDirectory);
    }

    const pdfPath = succeeded ? path.join(stableBuildDirectory, `${mainStem}.pdf`) : '';
    const record = {
      ok: succeeded,
      compiler: compiler.label,
      command: commandDescription,
      durationMs: result.durationMs,
      output,
      diagnostics: extractDiagnostics(output),
      pdfAvailable: succeeded,
      cleanBuild: true,
      buildSteps,
      bibliographyTool: bibliographyTool || null,
      compiledAt: new Date().toISOString(),
      sourceMtimeMs: sourceStat.mtimeMs,
      sourceSize: sourceStat.size,
    };

    rememberCompileRecord(`${projectId}:${normalizedMain}`, { ...record, pdfPath });
    return record;
  } finally {
    await fsp.rm(buildDirectory, { recursive: true, force: true }).catch(() => {});
    await prepareCleanBuildArea(buildParentDirectory, mainStem, stableBuildDirectory).catch(() => {});
  }
}

async function serveFile(response, absolutePath, cache = false) {
  const stat = await fsp.stat(absolutePath);
  if (!stat.isFile()) throw new Error('Not a file.');

  response.writeHead(200, {
    'Content-Type': mimeTypes[path.extname(absolutePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cache ? 'public, max-age=300' : 'no-store',
  });
  fs.createReadStream(absolutePath).pipe(response);
}

async function handleApi(request, response, url) {
  if (request.method === 'PUT' && url.pathname === '/api/service/state') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: '只有主机可以控制 Nanoleaf 工作服务。' });
    }
    const body = await readJsonBody(request);
    if (typeof body.active !== 'boolean') {
      return sendJson(response, 400, { error: '工作服务状态必须是布尔值。' });
    }
    serviceSettings.active = body.active;
    await saveServiceSettings();
    if (!body.active) {
      lanSettings.enabled = false;
      lanSettings.updatedAt = new Date().toISOString();
      await saveLanSettings();
      collaborationServer?.disconnectAll(4002, '主机已暂停 Nanoleaf 工作服务');
    }
    return sendJson(response, 200, { service: serviceView(), lan: lanView(true) });
  }

  if (request.method === 'PUT' && url.pathname === '/api/lan') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: '只有主机可以控制局域网分享。' });
    }
    if (!NETWORK_CAPABLE) {
      return sendJson(response, 409, { error: '当前服务只监听本机，请使用 Nanoleaf 启动器重新打开。' });
    }
    const body = await readJsonBody(request);
    if (typeof body.enabled !== 'boolean') {
      return sendJson(response, 400, { error: '分享状态必须是布尔值。' });
    }
    lanSettings.enabled = body.enabled;
    lanSettings.updatedAt = new Date().toISOString();
    await saveLanSettings();
    if (!body.enabled) collaborationServer?.disconnectAll(4001, '主机已关闭局域网分享');
    return sendJson(response, 200, { lan: lanView(true) });
  }

  if (request.method === 'PUT' && url.pathname === '/api/profile') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: '只有主机可以修改主机默认显示名称。' });
    }
    const body = await readJsonBody(request);
    const collaboratorName = String(body.collaboratorName || '').trim().slice(0, 32);
    if (!collaboratorName) {
      return sendJson(response, 400, { error: '显示名称不能为空。' });
    }
    profileSettings.collaboratorName = collaboratorName;
    profileSettings.updatedAt = new Date().toISOString();
    await saveProfileSettings();
    return sendJson(response, 200, { profile: profileView(true) });
  }

  if (request.method === 'GET' && url.pathname === '/api/projects') {
    const projects = await loadProjectRegistry();
    const sorted = [...projects].sort((left, right) => {
      const leftTime = left.lastOpenedAt ? Date.parse(left.lastOpenedAt) : 0;
      const rightTime = right.lastOpenedAt ? Date.parse(right.lastOpenedAt) : 0;
      return rightTime - leftTime || left.name.localeCompare(right.name, 'zh-CN');
    });
    return sendJson(response, 200, { projects: sorted.map(projectView) });
  }

  if (request.method === 'POST' && url.pathname === '/api/projects/browse') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: '只有主机可以打开本机文件夹选择器。' });
    }
    if (browseInProgress) {
      return sendJson(response, 409, { error: 'A local file picker is already open.' });
    }
    const body = await readJsonBody(request);
    const mode = body.mode === 'file' ? 'file' : 'folder';
    browseInProgress = true;
    try {
      const selectedPath = await browseLocalPath(mode);
      if (!selectedPath) return sendJson(response, 200, { cancelled: true });
      const project = mode === 'file'
        ? await addProject(path.dirname(selectedPath), path.basename(selectedPath))
        : await addProject(selectedPath);
      return sendJson(response, 201, { project: projectView(project) });
    } finally {
      browseInProgress = false;
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/projects/add') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: '只有主机可以添加本地路径。' });
    }
    const body = await readJsonBody(request);
    if (!body.path) return sendJson(response, 400, { error: 'A project folder path is required.' });
    const project = await addProject(body.path, body.mainFile || '');
    if (body.name) project.name = String(body.name).trim() || project.name;
    await saveProjectRegistry();
    return sendJson(response, 201, { project: projectView(project) });
  }

  if (request.method === 'POST' && url.pathname === '/api/projects/select') {
    const body = await readJsonBody(request);
    const project = await getProject(String(body.id || ''));
    project.lastOpenedAt = new Date().toISOString();
    if (!project.mainFile) project.mainFile = await findMainDocument(project.path);
    await saveProjectRegistry();
    return sendJson(response, 200, { project: projectView(project) });
  }

  if (request.method === 'PUT' && url.pathname === '/api/projects') {
    const body = await readJsonBody(request);
    const project = await getProject(String(body.id || ''));
    if (typeof body.name === 'string' && body.name.trim()) project.name = body.name.trim();
    if (typeof body.compilerChoice === 'string') {
      const compilerChoice = body.compilerChoice.trim().toLowerCase();
      if (!['auto', 'xelatex', 'lualatex', 'pdflatex'].includes(compilerChoice)) {
        return sendJson(response, 400, { error: 'Unsupported LaTeX compiler.' });
      }
      project.compilerChoice = compilerChoice;
    }
    if (typeof body.mainFile === 'string') {
      const mainFile = normalizeRelative(body.mainFile);
      if (mainFile) {
        const mainPath = resolveInside(project.path, mainFile);
        if (!fs.existsSync(mainPath) || path.extname(mainPath).toLowerCase() !== '.tex') {
          return sendJson(response, 400, { error: 'The selected main document is not an existing .tex file.' });
        }
      }
      project.mainFile = mainFile;
    }
    await saveProjectRegistry();
    return sendJson(response, 200, { project: projectView(project) });
  }

  if (request.method === 'DELETE' && url.pathname === '/api/projects') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: '只有主机可以管理项目列表。' });
    }
    const projectId = String(url.searchParams.get('id') || '');
    const projects = await loadProjectRegistry();
    const index = projects.findIndex((project) => project.id === projectId);
    if (index < 0) return sendJson(response, 404, { error: 'Project not found.' });
    projects.splice(index, 1);
    await saveProjectRegistry();
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === 'GET' && url.pathname === '/api/config') {
    const projects = await loadProjectRegistry();
    const requestedId = String(
      request.headers['x-nanoleaf-project']
      || url.searchParams.get('project')
      || '',
    );
    const project = requestedId
      ? projects.find((item) => item.id === requestedId)
      : projects[0] || null;
    const compiler = detectCompiler(project?.compilerChoice || 'auto');
    const hostRequest = isHostRequest(request);
    return sendJson(response, 200, {
      workspace: project?.path || DEFAULT_WORKSPACE_ROOT,
      project: project ? projectView(project) : null,
      compiler: compiler ? compiler.label : null,
      compilerPath: compiler ? compiler.command : null,
      localOnly: !NETWORK_CAPABLE,
      port: PORT,
      lan: lanView(hostRequest),
      service: serviceView(),
      profile: profileView(hostRequest),
      codex: codexService.status(hostRequest),
    });
  }

  const project = await projectFromRequest(request, url);
  const workspaceRoot = project.path;

  if (url.pathname === '/api/overleaf') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: 'Overleaf 同步只允许在 Nanoleaf 主机上使用。' });
    }
    if (request.method === 'GET') {
      return sendJson(response, 200, { overleaf: overleafStatus(project) });
    }
    if (request.method === 'PUT') {
      const body = await readJsonBody(request);
      const projectName = String(body.projectName || '').trim().slice(0, 160);
      if (!projectName) return sendJson(response, 400, { error: '请输入 Overleaf 项目名称。' });
      const projectUrlInput = String(body.projectUrl || '').trim();
      const projectId = overleafProjectId(projectUrlInput || body.projectId || project.overleaf?.projectId || '');
      if (!projectId) return sendJson(response, 400, { error: '请粘贴有效的 Overleaf 项目链接。' });
      project.overleaf = {
        ...(project.overleaf || {}),
        projectName,
        projectId,
        projectUrl: overleafProjectUrl(projectId),
      };
      await saveProjectRegistry();
      return sendJson(response, 200, { overleaf: overleafStatus(project) });
    }
    return sendJson(response, 405, { error: '不支持的 Overleaf 操作。' });
  }

  if (url.pathname === '/api/overleaf/login' && request.method === 'POST') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: 'Overleaf 登录只允许在 Nanoleaf 主机上使用。' });
    }
    try {
      const result = await startOverleafLogin();
      return sendJson(response, 202, {
        ...result,
        overleaf: overleafStatus(project),
      });
    } catch (error) {
      return sendJson(response, 400, { error: error.message || '无法启动 Overleaf 登录窗口。' });
    }
  }

  if (url.pathname === '/api/overleaf/sync' && request.method === 'POST') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: 'Overleaf 同步只允许在 Nanoleaf 主机上使用。' });
    }
    if (!project.overleaf?.projectName) {
      return sendJson(response, 400, { error: '请先配置 Overleaf 项目。' });
    }
    const body = await readJsonBody(request);
    const direction = body.direction === 'push' ? 'push' : 'pull';
    try {
      await ensureOverleafIgnore(workspaceRoot);
      const output = await runOverleafSync(project, direction);
      const conflicts = /Warning: file <[^>]+> was changed/i.test(output);
      project.overleaf.lastSyncAt = new Date().toISOString();
      project.overleaf.lastSyncDirection = direction;
      project.overleaf.lastSyncOk = true;
      await saveProjectRegistry();
      return sendJson(response, 200, {
        overleaf: overleafStatus(project),
        conflicts,
        output: output.slice(-12000),
      });
    } catch (error) {
      project.overleaf.lastSyncAt = new Date().toISOString();
      project.overleaf.lastSyncDirection = direction;
      project.overleaf.lastSyncOk = false;
      await saveProjectRegistry();
      return sendJson(response, 502, { error: error.message || 'Overleaf 同步失败。' });
    }
  }

  if (url.pathname.startsWith('/api/codex/')) {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: '当前 Codex 功能只允许 Nanoleaf 主机使用。' });
    }

    if (request.method === 'GET' && url.pathname === '/api/codex/settings') {
      return sendJson(response, 200, { codex: codexService.status(true) });
    }

    if (request.method === 'GET' && url.pathname === '/api/codex/models') {
      try {
        return sendJson(response, 200, await codexService.listModels());
      } catch (error) {
        return sendJson(response, 502, { error: error.message || '无法读取 Codex 模型列表。' });
      }
    }

    if (request.method === 'PUT' && url.pathname === '/api/codex/settings') {
      const body = await readJsonBody(request);
      try {
        let changed = false;
        if (Object.prototype.hasOwnProperty.call(body, 'permissionMode')) {
          const permissions = codexService.setPermissionMode(body.permissionMode);
          codexSettings.permissionMode = permissions.mode;
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(body, 'model')) {
          codexSettings.model = codexService.setModel(body.model);
          changed = true;
        }
        if (Object.prototype.hasOwnProperty.call(body, 'reasoningEffort')) {
          codexSettings.reasoningEffort = codexService.setReasoningEffort(body.reasoningEffort);
          changed = true;
        }
        if (!changed) throw new Error('没有可更新的 Codex 设置。');
        codexSettings.updatedAt = new Date().toISOString();
        await saveCodexSettings();
        return sendJson(response, 200, { codex: codexService.status(true) });
      } catch (error) {
        return sendJson(response, 400, { error: error.message || '无法更新 Codex 设置。' });
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/codex/attachments') {
      const body = await readJsonBody(request);
      try {
        return sendJson(response, 201, { attachment: await codexService.storeAttachment(body) });
      } catch (error) {
        return sendJson(response, 400, { error: error.message || '图片附件无效。' });
      }
    }

    const attachmentMatch = url.pathname.match(/^\/api\/codex\/attachments\/([^/]+)$/);
    if (request.method === 'DELETE' && attachmentMatch) {
      await codexService.releaseAttachments([decodeURIComponent(attachmentMatch[1])]);
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'GET' && url.pathname === '/api/codex/threads') {
      try {
        const result = await codexService.listThreads({
          cursor: url.searchParams.get('cursor') || '',
          cwd: url.searchParams.get('cwd') || '',
          limit: url.searchParams.get('limit') || 60,
          searchTerm: url.searchParams.get('search') || '',
        });
        return sendJson(response, 200, result);
      } catch (error) {
        return sendJson(response, 502, { error: error.message || '无法读取 Codex 历史。' });
      }
    }

    const threadMatch = url.pathname.match(/^\/api\/codex\/threads\/([^/]+)$/);
    if (request.method === 'GET' && threadMatch) {
      try {
        const thread = await codexService.readThread(decodeURIComponent(threadMatch[1]));
        return sendJson(response, 200, { thread });
      } catch (error) {
        return sendJson(response, 400, { error: error.message || '无法读取 Codex 对话。' });
      }
    }

    const threadNameMatch = url.pathname.match(/^\/api\/codex\/threads\/([^/]+)\/name$/);
    if (request.method === 'PUT' && threadNameMatch) {
      const body = await readJsonBody(request);
      try {
        const thread = await codexService.renameThread(
          decodeURIComponent(threadNameMatch[1]),
          body.name,
        );
        return sendJson(response, 200, { thread });
      } catch (error) {
        return sendJson(response, 400, { error: error.message || '无法重命名 Codex 对话。' });
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/codex/runs') {
      const body = await readJsonBody(request);
      const mainFile = normalizeRelative(body.mainFile || project.mainFile || '');
      const compileRecord = compileHistory.get(`${project.id}:${mainFile}`);
      try {
        const run = await codexService.start(project, body, compileRecord?.output || '');
        return sendJson(response, 202, { run });
      } catch (error) {
        return sendJson(response, error.code === 'CODEX_BUSY' ? 409 : 400, {
          error: error.message || '无法启动 Codex。',
        });
      }
    }

    const runMatch = url.pathname.match(/^\/api\/codex\/runs\/([^/]+)$/);
    if (request.method === 'GET' && runMatch) {
      try {
        const snapshot = codexService.snapshot(
          decodeURIComponent(runMatch[1]),
          project.id,
          url.searchParams.get('after') || 0,
        );
        return sendJson(response, 200, snapshot);
      } catch (error) {
        return sendJson(response, 404, { error: error.message || 'Codex 任务不存在。' });
      }
    }

    const eventsMatch = url.pathname.match(/^\/api\/codex\/runs\/([^/]+)\/events$/);
    if (request.method === 'GET' && eventsMatch) {
      const runId = decodeURIComponent(eventsMatch[1]);
      codexService.getJob(runId, project.id);
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders?.();
      let keepAlive;
      let subscription;
      const forwardEvent = (event) => {
        sendServerEvent(response, event);
        if (event.type === 'done' || event.type === 'error') {
          setImmediate(() => {
            clearInterval(keepAlive);
            subscription?.unsubscribe();
            response.end();
          });
        }
      };
      subscription = codexService.subscribe(
        runId,
        project.id,
        url.searchParams.get('after') || request.headers['last-event-id'],
        forwardEvent,
      );
      keepAlive = setInterval(() => response.write(': keep-alive\n\n'), 20_000);
      response.once('close', () => {
        clearInterval(keepAlive);
        subscription?.unsubscribe();
      });
      return;
    }

    const cancelMatch = url.pathname.match(/^\/api\/codex\/runs\/([^/]+)\/cancel$/);
    if (request.method === 'POST' && cancelMatch) {
      const run = codexService.cancel(decodeURIComponent(cancelMatch[1]), project.id);
      return sendJson(response, 200, { run });
    }

    return sendJson(response, 404, { error: 'Unknown Codex endpoint.' });
  }

  if (request.method === 'GET' && url.pathname === '/api/files') {
    return sendJson(response, 200, { files: await listWorkspace(workspaceRoot) });
  }

  if (request.method === 'POST' && url.pathname === '/api/open-folder') {
    if (!isHostRequest(request)) {
      return sendJson(response, 403, { error: 'Only the Nanoleaf host can open local folders.' });
    }
    const body = await readJsonBody(request);
    const relativePath = normalizeRelative(body.path || '');
    const targetPath = resolveInside(workspaceRoot, relativePath);
    if (!fs.existsSync(targetPath)) {
      return sendJson(response, 404, { error: 'The requested local path does not exist.' });
    }
    if (process.platform !== 'win32') {
      return sendJson(response, 501, { error: 'Opening folders in the system file manager is only supported on Windows.' });
    }
    const stats = await fsp.stat(targetPath);
    const windowsRoot = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
    const explorerPath = path.join(windowsRoot, 'explorer.exe');
    const powershellPath = path.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const powerShellLiteral = (value) => `'${String(value).replaceAll("'", "''")}'`;
    const explorerArgument = stats.isDirectory()
      ? targetPath
      : `/select,"${targetPath}"`;
    const powerShellCommand = [
      '$ErrorActionPreference = "Stop"',
      `Start-Process -FilePath ${powerShellLiteral(explorerPath)} -ArgumentList @(${powerShellLiteral(explorerArgument)}) | Out-Null`,
    ].join('; ');
    await new Promise((resolve, reject) => {
      const launcher = spawn(powershellPath, [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        powerShellCommand,
      ], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      let errorOutput = '';
      launcher.stderr.on('data', (chunk) => { errorOutput += String(chunk); });
      launcher.once('error', reject);
      launcher.once('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(errorOutput.trim() || `Windows Explorer launcher exited with code ${code}.`));
      });
    });
    return sendJson(response, 200, { ok: true, path: relativePath });
  }

  if (request.method === 'GET' && url.pathname === '/api/file') {
    const relativePath = url.searchParams.get('path') || '';
    const absolutePath = resolveInside(workspaceRoot, relativePath);
    const extension = path.extname(absolutePath).toLowerCase();
    if (!textExtensions.has(extension) && extension !== '') {
      return sendJson(response, 415, { error: 'This file is not editable as text.' });
    }
    const content = await fsp.readFile(absolutePath, 'utf8');
    return sendJson(response, 200, { path: normalizeRelative(relativePath), content });
  }

  if (request.method === 'PUT' && url.pathname === '/api/file') {
    const body = await readJsonBody(request);
    const relativePath = normalizeRelative(body.path);
    if (!relativePath) return sendJson(response, 400, { error: 'A file path is required.' });
    const absolutePath = resolveInside(workspaceRoot, relativePath);
    await fsp.mkdir(path.dirname(absolutePath), { recursive: true });
    await fsp.writeFile(absolutePath, String(body.content ?? ''), 'utf8');
    return sendJson(response, 200, { ok: true, path: relativePath });
  }

  if (request.method === 'POST' && url.pathname === '/api/file/new') {
    const body = await readJsonBody(request);
    const relativePath = normalizeRelative(body.path);
    if (!relativePath) return sendJson(response, 400, { error: 'A file path is required.' });
    const absolutePath = resolveInside(workspaceRoot, relativePath);
    await fsp.mkdir(path.dirname(absolutePath), { recursive: true });
    const handle = await fsp.open(absolutePath, 'wx');
    await handle.writeFile(String(body.content ?? ''), 'utf8');
    await handle.close();
    return sendJson(response, 201, { ok: true, path: relativePath });
  }

  if (request.method === 'POST' && url.pathname === '/api/file/rename') {
    const body = await readJsonBody(request);
    const from = normalizeRelative(body.from);
    const to = normalizeRelative(body.to);
    if (!from || !to) return sendJson(response, 400, { error: 'Both source and destination paths are required.' });
    await fsp.rename(resolveInside(workspaceRoot, from), resolveInside(workspaceRoot, to));
    return sendJson(response, 200, { ok: true, path: to });
  }

    if (request.method === 'POST' && url.pathname === '/api/file/move') {
      const body = await readJsonBody(request);
      const from = normalizeRelative(body.from);
      const targetDirectory = normalizeRelative(body.targetDirectory || '');
      if (!from) return sendJson(response, 400, { error: 'A source path is required.' });
      const sourcePath = resolveInside(workspaceRoot, from);
      const sourceStat = await fsp.stat(sourcePath).catch(() => null);
      if (!sourceStat) return sendJson(response, 404, { error: 'The source file or folder does not exist.' });
      const destination = normalizeRelative(path.join(targetDirectory, path.basename(from)));
      const destinationPath = resolveInside(workspaceRoot, destination);
      if (destination === from) return sendJson(response, 200, { ok: true, path: destination });
      if (sourceStat.isDirectory() && (destination === from || destination.startsWith(`${from}/`))) {
        return sendJson(response, 400, { error: 'A folder cannot be moved into itself.' });
      }
      if (fs.existsSync(destinationPath)) {
        return sendJson(response, 409, { error: 'A file or folder with the same name already exists there.' });
      }
      await fsp.rename(sourcePath, destinationPath);
      return sendJson(response, 200, { ok: true, path: destination });
    }

  if (request.method === 'DELETE' && url.pathname === '/api/file') {
    const relativePath = normalizeRelative(url.searchParams.get('path'));
    if (!relativePath) return sendJson(response, 400, { error: 'A file path is required.' });
    await fsp.rm(resolveInside(workspaceRoot, relativePath), { recursive: true, force: false });
    return sendJson(response, 200, { ok: true, path: relativePath });
  }

  if (request.method === 'POST' && url.pathname === '/api/upload') {
    const body = await readJsonBody(request);
    const relativePath = normalizeRelative(body.path);
    if (!relativePath || typeof body.data !== 'string') {
      return sendJson(response, 400, { error: 'A file path and base64 data are required.' });
    }
    const absolutePath = resolveInside(workspaceRoot, relativePath);
    await fsp.mkdir(path.dirname(absolutePath), { recursive: true });
    await fsp.writeFile(absolutePath, Buffer.from(body.data, 'base64'));
    return sendJson(response, 201, { ok: true, path: relativePath });
  }

  if (request.method === 'POST' && url.pathname === '/api/compile') {
    if (compileInProgress) {
      return sendJson(response, 409, { error: 'A compile is already running.' });
    }

    const body = await readJsonBody(request);
    compileInProgress = true;
    try {
      const result = await compileTex(body.mainFile, workspaceRoot, project.id, project.compilerChoice || 'auto');
      return sendJson(response, result.ok ? 200 : 422, result);
    } finally {
      compileInProgress = false;
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/synctex/view') {
    const body = await readJsonBody(request);
    const artifact = compiledArtifact(project.id, body.mainFile);
    if (!artifact) {
      return sendJson(response, 404, { error: 'Compile the main document before using source-to-PDF positioning.' });
    }
    if (!artifact.synctexPath) {
      return sendJson(response, 404, { error: 'The latest compile did not produce SyncTeX position data.' });
    }

    const sourceFile = normalizeRelative(body.sourceFile);
    const sourcePath = resolveInside(workspaceRoot, sourceFile);
    const line = Number(body.line);
    const column = Number(body.column);
    const pageHint = Number(body.pageHint);
    if (!sourceFile || !Number.isInteger(line) || line < 1) {
      return sendJson(response, 400, { error: 'A source file and a positive source line are required.' });
    }
    const sourceStat = await fsp.stat(sourcePath);
    if (!sourceStat.isFile()) return sendJson(response, 400, { error: 'The SyncTeX source is not a file.' });

    const synctex = commandPath('synctex');
    if (!synctex) return sendJson(response, 501, { error: 'The local SyncTeX utility is unavailable.' });
    // Omitting the optional page hint avoids a Windows drive-letter ambiguity in SyncTeX 1.5.
    const input = `${line}:${Number.isInteger(column) && column > 0 ? column : 1}:${sourcePath}`;
    const result = await runProcess(synctex, ['view', '-i', input, '-o', artifact.pdfPath], workspaceRoot);
    const positions = parseSynctexOutput(result.output)
      .filter((item) => Number.isInteger(item.page) && Number.isFinite(item.x) && Number.isFinite(item.y))
      .map((item) => ({
        page: item.page,
        x: item.x,
        y: item.y,
        h: Number.isFinite(item.h) ? item.h : item.x,
        v: Number.isFinite(item.v) ? item.v : item.y,
        width: Number.isFinite(item.width) ? item.width : 0,
        height: Number.isFinite(item.height) ? Math.abs(item.height) : 0,
      }));
    if (Number.isInteger(pageHint) && pageHint > 0) {
      positions.sort((left, right) => Math.abs(left.page - pageHint) - Math.abs(right.page - pageHint));
    }
    if (!positions.length) {
      return sendJson(response, 404, {
        error: 'No PDF position was found for this source line. Recompile and try a nearby line.',
      });
    }
    return sendJson(response, 200, { positions });
  }

  if (request.method === 'POST' && url.pathname === '/api/synctex/edit') {
    const body = await readJsonBody(request);
    const artifact = compiledArtifact(project.id, body.mainFile);
    if (!artifact) {
      return sendJson(response, 404, { error: 'Compile the main document before using PDF-to-source positioning.' });
    }
    if (!artifact.synctexPath) {
      return sendJson(response, 404, { error: 'The latest compile did not produce SyncTeX position data.' });
    }

    const page = Number(body.page);
    const x = Number(body.x);
    const y = Number(body.y);
    if (!Number.isInteger(page) || page < 1 || !Number.isFinite(x) || x < 0 || !Number.isFinite(y) || y < 0) {
      return sendJson(response, 400, { error: 'A valid PDF page and position are required.' });
    }

    const synctex = commandPath('synctex');
    if (!synctex) return sendJson(response, 501, { error: 'The local SyncTeX utility is unavailable.' });
    const outputPoint = `${page}:${x.toFixed(3)}:${y.toFixed(3)}:${artifact.pdfPath}`;
    const result = await runProcess(synctex, ['edit', '-o', outputPoint], workspaceRoot);
    const target = parseSynctexOutput(result.output)
      .find((item) => item.input && Number.isFinite(item.line));
    if (!target) {
      return sendJson(response, 404, {
        error: 'No source position was found at this PDF point. Try clicking directly on typeset text.',
      });
    }

    const mainSourcePath = resolveInside(workspaceRoot, artifact.mainFile);
    const absoluteInput = path.isAbsolute(target.input)
      ? path.resolve(target.input)
      : path.resolve(path.dirname(mainSourcePath), target.input);
    const sourceFile = normalizeRelative(path.relative(workspaceRoot, absoluteInput));
    const verifiedInput = resolveInside(workspaceRoot, sourceFile);
    const extension = path.extname(verifiedInput).toLowerCase();
    if (!textExtensions.has(extension) && extension !== '') {
      return sendJson(response, 415, { error: 'The mapped source file is not editable text.' });
    }
    return sendJson(response, 200, {
      sourceFile,
      line: Math.max(1, Math.trunc(target.line)),
      column: Number.isFinite(target.column) ? Math.trunc(target.column) : -1,
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/compile/latest') {
    const mainFile = normalizeRelative(url.searchParams.get('main') || '');
    const record = compileHistory.get(`${project.id}:${mainFile}`);
    if (!record) return sendJson(response, 404, { error: 'No compile result is available.' });
    const sourcePath = resolveInside(workspaceRoot, mainFile);
    const sourceStat = await fsp.stat(sourcePath).catch(() => null);
    const upToDate = Boolean(
      record.ok
      && record.pdfPath
      && fs.existsSync(record.pdfPath)
      && sourceStat?.isFile()
      && record.sourceMtimeMs === sourceStat.mtimeMs
      && record.sourceSize === sourceStat.size
    );
    const { pdfPath: _pdfPath, ...publicRecord } = record;
    return sendJson(response, 200, { ...publicRecord, upToDate });
  }

  if (request.method === 'GET' && url.pathname === '/api/pdf') {
    const mainFile = normalizeRelative(url.searchParams.get('main') || '');
    const record = compileHistory.get(`${project.id}:${mainFile}`);
    if (!record?.pdfPath || !fs.existsSync(record.pdfPath)) {
      return sendJson(response, 404, { error: 'Compile the document before opening its PDF.' });
    }
    return serveFile(response, record.pdfPath);
  }

  if (request.method === 'GET' && url.pathname === '/api/asset') {
    const relativePath = url.searchParams.get('path') || '';
    return serveFile(response, resolveInside(workspaceRoot, relativePath), true);
  }

  return sendJson(response, 404, { error: 'Unknown API endpoint.' });
}

async function requestHandler(request, response) {
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    const hostRequest = isHostRequest(request);

    if (!hostRequest && !isLanSharingEnabled()) {
      if (url.pathname.startsWith('/api/')) {
        return sendJson(response, 403, { error: 'Nanoleaf 主机当前没有开启局域网分享。' });
      }
      return sendText(response, 403, 'Nanoleaf LAN sharing is currently disabled by the host.');
    }

    if (url.pathname.startsWith('/api/')) {
      if (!isAuthorizedRequest(request, url)) {
        return sendJson(response, 401, { error: '需要有效的 Nanoleaf 局域网访问链接。' });
      }
      const controllerEndpoint = url.pathname === '/api/config' || url.pathname === '/api/service/state';
      if (hostRequest && !isWorkServiceActive() && !controllerEndpoint) {
        return sendJson(response, 423, { error: 'Nanoleaf 工作服务已由主机暂停。' });
      }
      return await handleApi(request, response, url);
    }

    if (request.method === 'GET' && url.pathname.startsWith('/vendor/ace/')) {
      const requestedAsset = url.pathname.slice('/vendor/ace/'.length);
      return await serveFile(response, resolveInside(ACE_ASSETS_ROOT, requestedAsset), true);
    }

    if (request.method === 'GET' && url.pathname.startsWith('/vendor/pdfjs/')) {
      const requestedAsset = url.pathname.slice('/vendor/pdfjs/'.length);
      return await serveFile(response, resolveInside(PDFJS_ASSETS_ROOT, requestedAsset), true);
    }

    if (request.method === 'GET' && url.pathname.startsWith('/vendor/katex/')) {
      const requestedAsset = url.pathname.slice('/vendor/katex/'.length);
      return await serveFile(response, resolveInside(KATEX_ASSETS_ROOT, requestedAsset), true);
    }

    if (request.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const requestedAsset = url.pathname.slice('/assets/'.length);
      return await serveFile(response, resolveInside(APP_ASSETS_ROOT, requestedAsset), true);
    }

    const requestedPath = url.pathname === '/' ? 'index.html' : url.pathname;
    const absolutePath = resolveInside(PUBLIC_ROOT, requestedPath);
    return await serveFile(response, absolutePath, false);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return sendJson(response, 404, { error: 'File not found.' });
    }
    if (error.code === 'EEXIST') {
      return sendJson(response, 409, { error: 'The file already exists.' });
    }
    if (error instanceof SyntaxError) {
      return sendJson(response, 400, { error: 'Invalid JSON request.' });
    }
    if (error.message === 'Path is outside the configured workspace.') {
      return sendJson(response, 400, { error: error.message });
    }

    console.error(error);
    return sendJson(response, 500, { error: error.message || 'Internal server error.' });
  }
}

async function resolveCollaborationDocument(projectId, relativePath) {
  const project = await getProject(projectId);
  const normalizedPath = normalizeRelative(relativePath);
  const absolutePath = resolveInside(project.path, normalizedPath);
  const extension = path.extname(absolutePath).toLowerCase();
  if (!textExtensions.has(extension) && extension !== '') {
    throw new Error('This file is not editable as collaborative text.');
  }
  const stat = await fsp.stat(absolutePath);
  if (!stat.isFile()) throw new Error('The collaborative document is not a file.');
  return {
    key: `${project.id}:${normalizedPath}`,
    projectId: project.id,
    path: normalizedPath,
    absolutePath,
    initialContent: await fsp.readFile(absolutePath, 'utf8'),
  };
}

async function saveCollaborationDocument(context, content) {
  await fsp.writeFile(context.absolutePath, content, 'utf8');
}

async function loadCollaborationDocument(context) {
  return fsp.readFile(context.absolutePath, 'utf8');
}

async function createAppServer() {
  await loadProjectRegistry();
  await loadLanSettings();
  await loadServiceSettings();
  await loadProfileSettings();
  await loadCodexSettings();
  await codexService.resetAttachments();
  const server = http.createServer(requestHandler);
  const collaboration = attachCollaborationServer(server, {
    authenticate: (request, url) => isWorkServiceActive() && isAuthorizedRequest(request, url),
    resolveDocument: resolveCollaborationDocument,
    loadDocument: loadCollaborationDocument,
    saveDocument: saveCollaborationDocument,
  });
  collaborationServer = collaboration;
  server.collaboration = collaboration;
  server.on('close', () => {
    if (collaborationServer === collaboration) collaborationServer = null;
    collaboration.close().catch(() => {});
    codexService.shutdown();
  });
  return server;
}

async function start() {
  const server = await createAppServer();
  await fsp.writeFile(SERVICE_PID_FILE, `${process.pid}\n`, 'ascii');
  process.once('exit', () => {
    try {
      const recordedPid = Number(fs.readFileSync(SERVICE_PID_FILE, 'utf8').trim());
      if (recordedPid === process.pid) fs.rmSync(SERVICE_PID_FILE, { force: true });
    } catch {
      // The launcher or stop script may already have removed the PID file.
    }
  });

  server.listen(PORT, HOST, () => {
    const compiler = detectCompiler();
    const localUrl = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
    console.log(`Nanoleaf is running at ${localUrl}`);
    console.log(`Project registry: ${PROJECTS_FILE}`);
    console.log(`Compiler: ${compiler ? compiler.label : 'not found'}`);
    console.log(`Work service: ${isWorkServiceActive() ? 'active' : 'paused'}`);
    if (NETWORK_CAPABLE) {
      const shareUrls = lanShareUrls();
      console.log(`LAN sharing is ${isLanSharingEnabled() ? 'enabled' : 'disabled'}.`);
      for (const shareUrl of shareUrls) console.log(`Share URL: ${shareUrl}`);
    }

    if (process.env.NANOLEAF_OPEN_BROWSER === '1') {
      const opener = process.platform === 'win32'
        ? { command: 'cmd.exe', args: ['/c', 'start', '', localUrl] }
        : process.platform === 'darwin'
          ? { command: 'open', args: [localUrl] }
          : { command: 'xdg-open', args: [localUrl] };
      const child = spawn(opener.command, opener.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    }
  });
}

if (require.main === module) {
  start().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { createAppServer, parseLocalPickerOutput };
