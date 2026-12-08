import { spawn } from 'child_process';
import net from 'net';
import path from 'path';
import fs from 'fs';
import { getWorkspacePath, resolveSafePath } from '../utils/pathSandbox.js';
import { EXECUTION_TIMEOUT_MS, STORAGE_ROOT } from '../config/workspaceConfig.js';
import {
  DOCKER_IMAGES,
  DOCKER_SANDBOX_IMAGE,
  DOCKER_MEMORY_LIMIT,
  DOCKER_MEMORY_SWAP,
  DOCKER_CPU_LIMIT,
  DOCKER_PIDS_LIMIT,
  CONTAINER_NAME_PREFIX,
} from '../config/dockerConfig.js';
import { detectPortFromOutput, clearPreviewPort } from './previewService.js';
import { credentialBrokerService } from './credentialBrokerService.js';

const DEPS_ROOT = path.join(STORAGE_ROOT, '.codesync-deps');

const defaultWinDocker =
  process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Programs', 'DockerDesktop', 'resources', 'bin', 'docker.exe')
    : null;
const DOCKER_COMMAND =
  process.env.DOCKER_PATH ||
  (defaultWinDocker && fs.existsSync(defaultWinDocker) ? defaultWinDocker : 'docker');

class ExecutionService {
  constructor() {
    // Map<envKey, { process: ChildProcess, containerName: string|null, workspaceId: string, userId: string|number, username: string, isGlobal: boolean, filePath: string, isDocker: boolean, publishedPort?: number|null, timeoutHandle: NodeJS.Timeout, safeExit: Function, startedAt: number }>
    this.runningContainers = new Map();
    this.sessionCwd = new Map();
    this._dockerCheckCache = null;
    this._sandboxImageCache = null;
  }

  /**
   * Fast check if Docker daemon is running, with a 5-second TTL cache.
   * On Windows / Linux, checks the named pipe or socket file existence first (takes < 1ms),
   * completely avoiding hanging or slow CLI calls when Docker Desktop is closed.
   * @returns {Promise<boolean>}
   */
  async isDockerRunning() {
    const now = Date.now();
    if (this._dockerCheckCache && (now - this._dockerCheckCache.time < 5000)) {
      return this._dockerCheckCache.available;
    }

    // 1. Instant check: Named Pipe (Windows) or Unix Socket (Linux/macOS)
if (process.platform !== 'win32') {
  const sockExists = fs.existsSync('/var/run/docker.sock') ||
    (process.env.HOME && fs.existsSync(path.join(process.env.HOME, '.docker/run/docker.sock')));

  if (!sockExists) {
    this._dockerCheckCache = { available: false, time: now };
    return false;
  }
}

    // 2. Pipe exists, verify Docker server response with a tight 1.5s timeout
    return new Promise((resolve) => {
      let resolved = false;
      const child = spawn(DOCKER_COMMAND, ['version', '--format', '{{.Server.Version}}'], { shell: false });

      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          try {
            if (process.platform === 'win32' && child.pid) {
              spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false });
            } else {
              child.kill('SIGKILL');
            }
          } catch { /* ignore */ }
          this._dockerCheckCache = { available: false, time: Date.now() };
          resolve(false);
        }
      }, 5000);

      child.on('close', (code) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          const available = code === 0;
          this._dockerCheckCache = { available, time: Date.now() };
          resolve(available);
        }
      });

      child.on('error', () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          this._dockerCheckCache = { available: false, time: Date.now() };
          resolve(false);
        }
      });
    });
  }

  /**
   * Executes a code file. Uses isolated Docker container when Docker daemon is available;
   * automatically and gracefully falls back to the host runtime when Docker is offline.
   *
   * @param {Object}   params
   * @param {string}   params.workspaceId
   * @param {string|number} [params.userId='global']
   * @param {string}   [params.username='User']
   * @param {boolean}  [params.isGlobal=false]
   * @param {string}   params.filePath
   * @param {Function} params.onStdout
   * @param {Function} params.onStderr
   * @param {Function} params.onExit
   */
  async executeFile({ workspaceId, userId = 'global', username = 'User', isGlobal = false, filePath, onStdout, onStderr, onExit }) {
    // Validate path — throws on traversal attempts
    resolveSafePath(workspaceId, filePath);
    const workspaceDir = getWorkspacePath(workspaceId);

    const envKey = isGlobal ? `${workspaceId}:global` : `${workspaceId}:${userId}`;

    // Kill any currently running container or process for this environment
    this.stopExecution(envKey);

    const ext = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);
    const fileSubDir = path.dirname(filePath);
    const fullSubDir = fileSubDir === '.' || fileSubDir === ''
      ? workspaceDir
      : path.join(workspaceDir, fileSubDir);

  let exited = false;

const safeExit = (code, reason = null) => {
  if (exited) return;
  exited = true;
  this.runningContainers.delete(envKey);
  onExit(code, { reason });
};

    const isDocker = await this.isDockerRunning();

    if (!isDocker) {
      onStderr('[Error] Runtime environment not available. Docker engine is not running.\nPlease start Docker Desktop to execute code.\n');
      safeExit(-1);
      return;
    }

    // ── Docker Containerized Execution ──────────────────────────────────────
    const containerName = this._makeContainerName(workspaceId, userId, isGlobal, 'run');

    const containerWorkDir = fileSubDir === '.' || fileSubDir === ''
      ? '/workspace'
      : `/workspace/${fileSubDir.replace(/\\/g, '/')}`;

    const dockerArgs = this._buildDockerArgs({
      workspaceId,
      containerName,
      workspaceDir,
      fileSubDir,
      containerWorkDir,
      fileName,
      ext,
    });

    console.log(`[Docker Engine] Launching container for ${envKey}: ${containerName}`);
    const child = spawn(DOCKER_COMMAND, dockerArgs, { shell: false });

    const timeoutHandle = setTimeout(() => {
      if (this.runningContainers.has(envKey)) {
        onStderr(`\n[Server] Execution timed out (${EXECUTION_TIMEOUT_MS / 1000}s limit reached).\n`);
        this.stopExecution(envKey, 'timeout');
      }
    }, EXECUTION_TIMEOUT_MS);

    this.runningContainers.set(envKey, {
      process: child,
      containerName,
      workspaceId,
      userId,
      username,
      isGlobal,
      filePath,
      isDocker: true,
      timeoutHandle,
      safeExit,
      startedAt: Date.now(),
    });

    child.stdout.on('data', (data) => onStdout(credentialBrokerService.redactOutput(data.toString())));
    child.stderr.on('data', (data) => onStderr(credentialBrokerService.redactOutput(data.toString())));

    child.on('error', (err) => {
      clearTimeout(timeoutHandle);
      onStderr(`[Docker Engine] Error: ${err.message}\n`);
      safeExit(-1);
    });

    child.on('close', (code) => {
      clearTimeout(timeoutHandle);
      safeExit(code ?? 0);
    });
  }

  /**
   * Executes an interactive shell command strictly inside an isolated Docker container.
   * Mounts the workspace and any detected project dependency directories cleanly,
   * streams stdout/stderr, supports bidirectional stdin, and forwards assigned preview ports.
   */
  async executeTerminalCommand({
    workspaceId,
    userId = 'global',
    username = 'User',
    isGlobal = false,
    command,
    onStdout,
    onStderr,
    onExit,
  }) {
    if (!command || !command.trim()) {
      onStderr('Cannot execute empty command.\n');
      onExit(-1);
      return;
    }

    const workspaceDir = getWorkspacePath(workspaceId);
    if (!fs.existsSync(workspaceDir)) {
      onStderr(`[Error] Workspace directory does not exist: ${workspaceId}\n`);
      onExit(-1);
      return;
    }

    const envKey = isGlobal ? `${workspaceId}:global` : `${workspaceId}:${userId}`;

    // Resolve or restore current working directory for this terminal session
    let currentCwd = this.sessionCwd.get(envKey) || workspaceDir;
    if (!fs.existsSync(currentCwd)) {
      currentCwd = workspaceDir;
      this.sessionCwd.set(envKey, workspaceDir);
    }

    const trimmed = command.trim();

    // ── Built-in `cd` command support ──
    if (trimmed === 'cd' || trimmed.startsWith('cd ') || trimmed.startsWith('cd\t')) {
      const arg = trimmed.slice(2).trim();
      let targetPath;

      if (!arg || arg === '~' || arg === '/' || arg === '.') {
        targetPath = workspaceDir;
      } else {
        targetPath = path.resolve(currentCwd, arg);
      }

      // Security check: strictly cannot escape workspace boundary
      const relativeFromRoot = path.relative(workspaceDir, targetPath);
      if (relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
        onStderr(`cd: Access denied: cannot navigate outside workspace directory\n`);
        onExit(1);
        return;
      }

      if (!fs.existsSync(targetPath)) {
        onStderr(`cd: no such file or directory: ${arg}\n`);
        onExit(1);
        return;
      }

      const stat = fs.statSync(targetPath);
      if (!stat.isDirectory()) {
        onStderr(`cd: not a directory: ${arg}\n`);
        onExit(1);
        return;
      }

      this.sessionCwd.set(envKey, targetPath);
      // Silent on success, exactly like real bash/zsh/cmd terminal
      onExit(0);
      return;
    }

    // ── Built-in `pwd` command support ──
    if (trimmed === 'pwd') {
      const relativeFromRoot = path.relative(workspaceDir, currentCwd);
      const displayRel = relativeFromRoot ? `~/${relativeFromRoot.replace(/\\/g, '/')}` : '~';
      onStdout(`${displayRel}\n`);
      onExit(0);
      return;
    }

    // Kill any existing running process/container for this environment
    this.stopExecution(envKey);

    let exited = false;
    let publishedPort = null;
    const safeExit = (code) => {
      if (exited) return;
      exited = true;
      this.runningContainers.delete(envKey);
      onExit(code);
    };

    const dockerUp = await this.isDockerRunning();
    if (!dockerUp) {
      onStderr('[Error] Runtime environment not available. Docker engine is not running or accessible.\nPlease start the Docker daemon to execute commands.\n');
      safeExit(-1);
      return;
    }

    const dangerousPatterns = [
      /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|--recursive)\s+(\/|~|\*|\.\.)/i,
      /\b(mkfs|dd\s+if=|shutdown|reboot|halt|poweroff|diskpart)\b/i,
      /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/,
      /\b(curl|wget)\b.*\|\s*(sh|bash|zsh|pwsh|powershell)/i,
      /\b(Invoke-Expression|iex)\s*\(/i,
      /\breg\s+delete\b/i,
    ];
    if (dangerousPatterns.some(rx => rx.test(command))) {
      onStderr('[Security] Blocked potentially destructive command.\n');
      safeExit(-1);
      return;
    }

    const relCwd = path.relative(workspaceDir, currentCwd).replace(/\\/g, '/');
    const containerWorkDir = relCwd ? `/workspace/${relCwd}` : '/workspace';
    const containerName = this._makeContainerName(workspaceId, userId, isGlobal, 'term');
    const image = await this._selectTerminalImage(command, workspaceDir, currentCwd);
    const { port: allocatedPort, publish } = await this._allocateTerminalPort(workspaceId);
    publishedPort = publish ? allocatedPort : null;

    const depConfig = this.resolveProjectDependencies({
      workspaceId,
      workspaceDir,
      targetSubDir: relCwd,
      mode: 'terminal',
      ecosystem: 'auto',
      command,
      readOnly: false,
    });

    // Fetch active workspace ephemeral vault credentials without leaking host secrets
    const vaultEnv = await credentialBrokerService.getActiveWorkspaceEnvVars(workspaceId);

    const dockerArgs = [
      'run', '--rm', '-i',
      '--name', containerName,
      '--memory', DOCKER_MEMORY_LIMIT,
      '--memory-swap', DOCKER_MEMORY_SWAP,
      '--cpus', DOCKER_CPU_LIMIT,
      '--pids-limit', DOCKER_PIDS_LIMIT,
      '--security-opt', 'no-new-privileges',
      '--cap-drop', 'ALL',
    ];

    this._appendUserIsolationArgs(dockerArgs);

    if (publish) {
      dockerArgs.push('--publish', `127.0.0.1:${allocatedPort}:${allocatedPort}`);
    }

    dockerArgs.push(
      '-e', `PORT=${allocatedPort}`,
      '-e', 'HOST=0.0.0.0',
      '-e', 'NODE_ENV=development',
      '-e', 'FORCE_COLOR=1',
      '-e', 'TERM=xterm-256color',
      '-e', 'COLORTERM=truecolor',
    );

    if (vaultEnv && typeof vaultEnv === 'object') {
      for (const [k, v] of Object.entries(vaultEnv)) {
        if (k && v !== undefined && v !== null) {
          dockerArgs.push('-e', `${k}=${String(v)}`);
        }
      }
    }

    for (const envEntry of depConfig.envVars) {
      dockerArgs.push('-e', envEntry);
    }

    dockerArgs.push('--volume', `${workspaceDir}:/workspace:rw`);

    for (const mount of depConfig.mounts) {
      dockerArgs.push('--volume', `${mount.hostPath}:${mount.containerPath}:${mount.readOnly ? 'ro' : 'rw'}`);
    }

    dockerArgs.push('--workdir', containerWorkDir, image, '/bin/sh', '-c', command);

    console.log(
      `[Docker Terminal] Container=${containerName} Image=${image} Cwd=${containerWorkDir} Deps=${depConfig.hasDependencies ? depConfig.ecosystems.join(',') : 'none'} Cmd=${command}`
    );

    const child = spawn(DOCKER_COMMAND, dockerArgs, { shell: false });

    this.runningContainers.set(envKey, {
      process: child,
      containerName,
      workspaceId,
      userId,
      username,
      isGlobal,
      command,
      filePath: command,
      isDocker: true,
      publishedPort,
      timeoutHandle: null,
      safeExit,
      startedAt: Date.now(),
    });

    child.stdout.on('data', (data) => {
      const chunk = data.toString();
      detectPortFromOutput(workspaceId, chunk);
      onStdout(credentialBrokerService.redactOutput(chunk));
    });

    child.stderr.on('data', (data) => {
      const chunk = data.toString();
      detectPortFromOutput(workspaceId, chunk);
      onStderr(credentialBrokerService.redactOutput(chunk));
    });

    child.on('error', (err) => {
      onStderr(`\n[Docker Terminal Error]: ${err.message}\n`);
      safeExit(-1);
    });

    child.on('close', (code) => {
      const hasOtherServer = [...this.runningContainers.entries()].some(
        ([k, v]) => k !== envKey && v.workspaceId === workspaceId && v.publishedPort
      );
      if (!hasOtherServer) {
        clearPreviewPort(workspaceId);
      }
      safeExit(code ?? 0);
    });
  }


  /**
   * Sends user input into standard input (stdin) of the running process.
   */
  sendTerminalStdin({ workspaceId, userId = null, isGlobal = false, input }) {
    let targetEntry = null;

    if (isGlobal) {
      targetEntry = this.runningContainers.get(`${workspaceId}:global`);
    } else if (userId !== null && userId !== undefined) {
      targetEntry = this.runningContainers.get(`${workspaceId}:${userId}`);
    }

    if (!targetEntry) {
      for (const [k, v] of this.runningContainers.entries()) {
        if (v.workspaceId === workspaceId) {
          targetEntry = v;
          break;
        }
      }
    }

    if (!targetEntry || !targetEntry.process || !targetEntry.process.stdin || targetEntry.process.stdin.destroyed) {
      return false;
    }

    try {
      const data = input.endsWith('\n') ? input : `${input}\n`;
      targetEntry.process.stdin.write(data);
      return true;
    } catch (err) {
      console.error('[Terminal stdin error]:', err);
      return false;
    }
  }

  /**
   * Returns display-friendly relative current working directory for this terminal session.
   */
  getCwd(envKey, workspaceId) {
    const workspaceDir = getWorkspacePath(workspaceId);
    let currentCwd = this.sessionCwd.get(envKey);
    if (!currentCwd) {
      for (const [k, v] of this.sessionCwd.entries()) {
        if (k.startsWith(`${workspaceId}:`)) {
          currentCwd = v;
          break;
        }
      }
    }
    currentCwd = currentCwd || workspaceDir;
    const rel = path.relative(workspaceDir, currentCwd);
    return rel ? `~/${rel.replace(/\\/g, '/')}` : '~';
  }

  /**
   * Generates a unique collision-free container name for every execution.
   * @private
   */
  _makeContainerName(workspaceId, userId = 'global', isGlobal = false, tag = 'exec') {
    const scope = isGlobal ? 'global' : `u${userId ?? 'anon'}`;
    const safeWs = String(workspaceId || 'ws').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 32);
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    return `${CONTAINER_NAME_PREFIX}-${safeWs}-${scope}-${tag}-${suffix}`;
  }

  /**
   * Checks whether the optional unified multi-runtime sandbox image is built locally.
   * Cached for 30 seconds to avoid repeated daemon calls.
   * @private
   */
  async _hasSandboxImage() {
    const now = Date.now();
    if (this._sandboxImageCache && (now - this._sandboxImageCache.time < 30000)) {
      return this._sandboxImageCache.available;
    }
    return new Promise((resolve) => {
      let settled = false;
      const child = spawn(DOCKER_COMMAND, ['image', 'inspect', DOCKER_SANDBOX_IMAGE], { shell: false });
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          this._sandboxImageCache = { available: false, time: Date.now() };
          resolve(false);
        }
      }, 2000);
      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const available = code === 0;
          this._sandboxImageCache = { available, time: Date.now() };
          resolve(available);
        }
      });
      child.on('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this._sandboxImageCache = { available: false, time: Date.now() };
          resolve(false);
        }
      });
    });
  }

  /**
   * Walks upward from targetDir to workspaceDir inclusive (without escaping workspaceDir).
   * @private
   */
  _walkProjectDirs(targetDir, workspaceDir) {
    const rootResolved = path.resolve(workspaceDir);
    let current = path.resolve(targetDir || workspaceDir);
    const relFromRoot = path.relative(rootResolved, current);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      return [rootResolved];
    }
    const dirs = [];
    while (true) {
      dirs.push(current);
      if (current === rootResolved) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return dirs;
  }

  /**
   * Selects the best container image for a terminal command (prefers unified sandbox
   * image if available; otherwise matches runtime by command or project manifests).
   * @private
   */
  async _selectTerminalImage(command, workspaceDir, currentCwd) {
    if (await this._hasSandboxImage()) {
      return DOCKER_SANDBOX_IMAGE;
    }

    const cmd = command || '';
    if (/\b(python3?|pip3?|pytest|flask|uvicorn|gunicorn|django|poetry|pipenv)\b/i.test(cmd) || /\.py\b/i.test(cmd)) {
      return DOCKER_IMAGES.python;
    }
    if (/\b(javac?|mvn|mvnw|gradle|gradlew|jar)\b/i.test(cmd) || /\.java\b/i.test(cmd)) {
      return DOCKER_IMAGES.java;
    }
    if (/\b(node|npm|npx|yarn|pnpm|vite|nodemon|tsx?)\b/i.test(cmd) || /\.(js|mjs|cjs)\b/i.test(cmd)) {
      return DOCKER_IMAGES.node;
    }

    const dirs = this._walkProjectDirs(currentCwd, workspaceDir);
    for (const dir of dirs) {
      if (
        fs.existsSync(path.join(dir, 'pom.xml')) ||
        fs.existsSync(path.join(dir, 'build.gradle')) ||
        fs.existsSync(path.join(dir, 'build.gradle.kts'))
      ) {
        return DOCKER_IMAGES.java;
      }
      if (
        fs.existsSync(path.join(dir, 'requirements.txt')) ||
        fs.existsSync(path.join(dir, 'pyproject.toml')) ||
        fs.existsSync(path.join(dir, 'Pipfile')) ||
        fs.existsSync(path.join(dir, 'setup.py'))
      ) {
        return DOCKER_IMAGES.python;
      }
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        return DOCKER_IMAGES.node;
      }
    }

    return DOCKER_IMAGES.node;
  }

  /**
   * Probes whether 127.0.0.1:<port> is free on the host for preview publishing.
   * @private
   */
  _isHostPortFree(port) {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => {
        server.close(() => resolve(true));
      });
      server.listen(port, '127.0.0.1');
    });
  }

  /**
   * Allocates an isolated host->container preview port (range 3100-3899) without
   * colliding with already-running terminal containers in the same workspace.
   * @private
   */
  async _allocateTerminalPort(workspaceId) {
    const portHash = Math.abs(
      String(workspaceId).split('').reduce((acc, c) => ((acc << 5) - acc) + c.charCodeAt(0), 0)
    ) % 800;
    const basePort = 3100 + portHash;

    const usedPorts = new Set(
      [...this.runningContainers.values()]
        .map(v => v.publishedPort)
        .filter(Boolean)
    );

    if (!usedPorts.has(basePort) && await this._isHostPortFree(basePort)) {
      return { port: basePort, publish: true };
    }

    for (let offset = 1; offset < 800; offset++) {
      const candidate = 3100 + ((portHash + offset) % 800);
      if (!usedPorts.has(candidate) && await this._isHostPortFree(candidate)) {
        return { port: candidate, publish: true };
      }
    }

    return { port: basePort, publish: false };
  }

  /**
   * Resolves project dependency mounts & environment variables.
   * When a project needs dependencies (e.g. package.json / node_modules, requirements.txt /
   * pip packages, pom.xml / Maven cache / lib jars), every container created for that project
   * receives explicit dependency mounts so packages persist and are found across containers.
   * Plain standalone code files without dependency markers receive zero extra mounts.
   */
  resolveProjectDependencies({
    workspaceId,
    workspaceDir,
    targetSubDir = '',
    mode = 'file',
    ecosystem = 'auto',
    command = '',
    readOnly = true,
  }) {
    const safeWsId = String(workspaceId || 'ws').replace(/[^a-zA-Z0-9_.-]/g, '');
    const wsDepsBase = path.join(DEPS_ROOT, safeWsId);
    const targetDir = targetSubDir && targetSubDir !== '.'
      ? path.resolve(workspaceDir, targetSubDir)
      : workspaceDir;
    const dirsToCheck = this._walkProjectDirs(targetDir, workspaceDir);

    const mounts = [];
    const envVars = [];
    const ecosystems = [];
    const binDirs = [];
    const mountSet = new Set();
    let javaClasspath = '';

    const addMount = (hostPath, containerPath, isRo) => {
      const key = `${path.resolve(hostPath)}->${containerPath}`;
      if (mountSet.has(key)) return;
      mountSet.add(key);
      mounts.push({ hostPath, containerPath, readOnly: isRo });
    };

    // ── 1. Node.js dependencies ─────────────────────────────────────────────
    if (ecosystem === 'node' || ecosystem === 'auto') {
      const hasNodeManifest = dirsToCheck.some((dir) =>
        fs.existsSync(path.join(dir, 'package.json')) ||
        fs.existsSync(path.join(dir, 'package-lock.json')) ||
        fs.existsSync(path.join(dir, 'yarn.lock')) ||
        fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))
      );

      const workspaceNodeModules = [];
      for (const dir of dirsToCheck) {
        const nm = path.join(dir, 'node_modules');
        if (fs.existsSync(nm) && fs.statSync(nm).isDirectory()) {
          workspaceNodeModules.push(nm);
        }
      }

      const extNodeModules = path.join(wsDepsBase, 'node_modules');
      const hasExtNodeModules = fs.existsSync(extNodeModules) && fs.statSync(extNodeModules).isDirectory();
      const isNodePkgCmd = mode === 'terminal' && /\b(npm|npx|yarn|pnpm)\b/.test(command || '');

      if (hasNodeManifest || workspaceNodeModules.length > 0 || hasExtNodeModules || isNodePkgCmd) {
        ecosystems.push('node');
        const nodePaths = [];

        for (const nmHost of workspaceNodeModules) {
          const relNm = path.relative(workspaceDir, nmHost).replace(/\\/g, '/');
          const containerNm = relNm ? `/workspace/${relNm}` : '/workspace/node_modules';
          addMount(nmHost, containerNm, readOnly);
          nodePaths.push(containerNm);
          binDirs.push(`${containerNm}/.bin`);
        }

        if (hasExtNodeModules) {
          addMount(extNodeModules, '/codesync-deps/node_modules', readOnly);
          nodePaths.push('/codesync-deps/node_modules');
          binDirs.push('/codesync-deps/node_modules/.bin');
        }

        if (!readOnly && mode === 'terminal') {
          const npmCacheDir = path.join(wsDepsBase, 'npm-cache');
          fs.mkdirSync(npmCacheDir, { recursive: true });
          addMount(npmCacheDir, '/codesync-deps/npm-cache', false);
          envVars.push('npm_config_cache=/codesync-deps/npm-cache');
        }

        if (nodePaths.length > 0) {
          envVars.push(`NODE_PATH=${[...new Set(nodePaths)].join(':')}`);
        }
      }
    }

    // ── 2. Python dependencies ──────────────────────────────────────────────
    if (ecosystem === 'python' || ecosystem === 'auto') {
      const hasPyManifest = dirsToCheck.some((dir) =>
        fs.existsSync(path.join(dir, 'requirements.txt')) ||
        fs.existsSync(path.join(dir, 'pyproject.toml')) ||
        fs.existsSync(path.join(dir, 'Pipfile')) ||
        fs.existsSync(path.join(dir, 'setup.py')) ||
        fs.existsSync(path.join(dir, 'environment.yml'))
      );

      const extPyDir = path.join(wsDepsBase, 'python');
      const hasExtPyDir = fs.existsSync(extPyDir) && fs.statSync(extPyDir).isDirectory();

      const existingVenvs = [];
      for (const dir of dirsToCheck) {
        for (const venvName of ['.venv', 'venv']) {
          const vp = path.join(dir, venvName);
          if (fs.existsSync(vp) && fs.statSync(vp).isDirectory()) {
            existingVenvs.push(vp);
          }
        }
      }

      const isPyPkgCmd = mode === 'terminal' && /\b(pip3?\s+(install|uninstall|freeze|list|download|show)|poetry\b|pipenv\b)/.test(command || '');

      if (hasPyManifest || hasExtPyDir || existingVenvs.length > 0 || isPyPkgCmd) {
        ecosystems.push('python');
        fs.mkdirSync(extPyDir, { recursive: true });
        addMount(extPyDir, '/codesync-deps/python', readOnly);

        const pyPaths = ['/codesync-deps/python'];
        binDirs.push('/codesync-deps/python/bin');

        for (const vp of existingVenvs) {
          const relVenv = path.relative(workspaceDir, vp).replace(/\\/g, '/');
          const containerVenv = relVenv ? `/workspace/${relVenv}` : '/workspace/.venv';
          addMount(vp, containerVenv, readOnly);
          binDirs.push(`${containerVenv}/bin`);
          const libDir = path.join(vp, 'lib');
          if (fs.existsSync(libDir)) {
            for (const sub of fs.readdirSync(libDir)) {
              const sp = path.join(libDir, sub, 'site-packages');
              if (fs.existsSync(sp)) {
                pyPaths.push(`${containerVenv}/lib/${sub}/site-packages`);
              }
            }
          }
        }

        if (!readOnly && mode === 'terminal') {
          const pipCacheDir = path.join(wsDepsBase, 'pip-cache');
          fs.mkdirSync(pipCacheDir, { recursive: true });
          addMount(pipCacheDir, '/codesync-deps/pip-cache', false);
          envVars.push('PIP_CACHE_DIR=/codesync-deps/pip-cache');
        }

        envVars.push(`PYTHONPATH=${[...new Set(pyPaths)].join(':')}`);
        envVars.push('PIP_TARGET=/codesync-deps/python');
        envVars.push('PIP_DISABLE_PIP_VERSION_CHECK=1');
      }
    }

    // ── 3. Java / JVM dependencies ──────────────────────────────────────────
    if (ecosystem === 'java' || ecosystem === 'auto') {
      const hasJavaManifest = dirsToCheck.some((dir) =>
        fs.existsSync(path.join(dir, 'pom.xml')) ||
        fs.existsSync(path.join(dir, 'build.gradle')) ||
        fs.existsSync(path.join(dir, 'build.gradle.kts')) ||
        fs.existsSync(path.join(dir, 'settings.gradle')) ||
        fs.existsSync(path.join(dir, 'settings.gradle.kts'))
      );

      const existingLibDirs = [];
      for (const dir of dirsToCheck) {
        const libDir = path.join(dir, 'lib');
        if (fs.existsSync(libDir) && fs.statSync(libDir).isDirectory()) {
          existingLibDirs.push(libDir);
        }
      }

      const extM2Dir = path.join(wsDepsBase, 'm2');
      const hasExtM2Dir = fs.existsSync(extM2Dir) && fs.statSync(extM2Dir).isDirectory();
      const isJavaBuildCmd = mode === 'terminal' && /\b(mvn|mvnw|gradle|gradlew)\b/.test(command || '');

      if (hasJavaManifest || existingLibDirs.length > 0 || hasExtM2Dir || isJavaBuildCmd) {
        ecosystems.push('java');

        if (hasJavaManifest || hasExtM2Dir || isJavaBuildCmd) {
          fs.mkdirSync(extM2Dir, { recursive: true });
          addMount(extM2Dir, '/codesync-deps/m2', readOnly);
          envVars.push('MAVEN_OPTS=-Dmaven.repo.local=/codesync-deps/m2');
          envVars.push('GRADLE_USER_HOME=/codesync-deps/m2');
        }

        const cpParts = ['.', '/tmp/classes'];
        for (const libHost of existingLibDirs) {
          const relLib = path.relative(workspaceDir, libHost).replace(/\\/g, '/');
          const containerLib = relLib ? `/workspace/${relLib}` : '/workspace/lib';
          addMount(libHost, containerLib, readOnly);
          cpParts.push(`${containerLib}/*`);
        }

        if (existingLibDirs.length > 0) {
          javaClasspath = cpParts.join(':');
          envVars.push(`CLASSPATH=${javaClasspath}`);
        }
      }
    }

    if (binDirs.length > 0) {
      const uniqueBins = [...new Set(binDirs)];
      envVars.push(`PATH=${uniqueBins.join(':')}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`);
    }

    return {
      hasDependencies: mounts.length > 0 || ecosystems.length > 0,
      ecosystems,
      mounts,
      envVars,
      javaClasspath,
    };
  }

  /**
   * Maps container UID/GID to the host Node user on POSIX and redirects caches/bytecode
   * to /tmp so containers never leave root-owned files in workspaces or .codesync-deps.
   * @private
   */
  _appendUserIsolationArgs(args) {
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      args.push('--user', `${process.getuid()}:${process.getgid()}`);
    } else {
      // Non-POSIX Docker Desktop: keep standard package-manager filesystem capabilities
      args.push('--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER');
    }
    args.push('-e', 'HOME=/tmp', '-e', 'PYTHONPYCACHEPREFIX=/tmp/pycache');
  }

  /**
   * Builds the `docker run` argument array for single-file execution.
   * Uses strict read-only workspace mounting, zero network, resource caps,
   * and attaches dependency mounts ONLY when project dependencies exist.
   * @private
   */
  _buildDockerArgs({ workspaceId, containerName, workspaceDir, fileSubDir = '', containerWorkDir, fileName, ext }) {
    const ecosystem = ext === '.py' ? 'python' : ext === '.java' ? 'java' : 'node';
    const depConfig = this.resolveProjectDependencies({
      workspaceId,
      workspaceDir,
      targetSubDir: fileSubDir,
      mode: 'file',
      ecosystem,
      readOnly: true,
    });

    const baseArgs = [
      'run', '--rm',
      '--name',          containerName,
      '--network',       'none',
      '--memory',        DOCKER_MEMORY_LIMIT,
      '--memory-swap',   DOCKER_MEMORY_SWAP,
      '--cpus',          DOCKER_CPU_LIMIT,
      '--pids-limit',    DOCKER_PIDS_LIMIT,
      '--cap-drop',      'ALL',
      '--security-opt',  'no-new-privileges',
      '--workdir',       containerWorkDir,
      '--volume',        `${workspaceDir}:/workspace:ro`,
    ];

    this._appendUserIsolationArgs(baseArgs);

    for (const mount of depConfig.mounts) {
      baseArgs.push('--volume', `${mount.hostPath}:${mount.containerPath}:ro`);
    }

    for (const envEntry of depConfig.envVars) {
      baseArgs.push('-e', envEntry);
    }

    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      return [
        ...baseArgs,
        DOCKER_IMAGES.node,
        'node', fileName,
      ];
    }

    if (ext === '.py') {
      return [
        ...baseArgs,
        DOCKER_IMAGES.python,
        'python', '-u', fileName,
      ];
    }

    if (ext === '.java') {
      const className = fileName.replace(/\.java$/, '');
      const cpArg = depConfig.javaClasspath ? `-cp "${depConfig.javaClasspath}"` : '-cp "/tmp/classes"';
      const compileCp = depConfig.javaClasspath ? `-cp "${depConfig.javaClasspath}"` : '';
      return [
        ...baseArgs,
        DOCKER_IMAGES.java,
        'sh', '-c', `mkdir -p /tmp/classes && ((javac ${compileCp} -d /tmp/classes *.java 2>/dev/null) || javac ${compileCp} -d /tmp/classes "${fileName}") && java ${cpArg} "${className}"`,
      ];
    }

    throw new Error(`Unsupported file extension for execution: ${ext}`);
  }

  /**
   * Stops a running Docker container or local process by environment key.
   * Forcefully kills process trees on Windows via taskkill to guarantee instant termination.
   *
   * @param {string} envKey
   * @returns {boolean}
   */
  stopExecution(envKey, reason = 'stopped', { skipDockerKill = false } = {}) {
    let targetKey = envKey;
    let entry = this.runningContainers.get(targetKey);

    if (!entry) {
      for (const [k, v] of this.runningContainers.entries()) {
        if (k === envKey || v.workspaceId === envKey) {
          targetKey = k;
          entry = v;
          break;
        }
      }
    }

    if (!entry) return false;

    const { process: child, containerName, timeoutHandle, safeExit, isDocker } = entry;
    console.log(`[Execution Engine] Stopping execution for ${targetKey}: ${containerName || 'Container Process'}`);

    if (timeoutHandle) clearTimeout(timeoutHandle);

    // 1. Force-remove the Docker container so running OR Created containers never linger
    if (isDocker && containerName && !skipDockerKill) {
      spawn(DOCKER_COMMAND, ['rm', '-f', containerName], { shell: false })
        .on('error', () => { /* container may already be stopped */ });
    }

    // 2. Kill the host child process and all descendants
    if (child && child.pid) {
      if (process.platform === 'win32') {
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false })
            .on('error', () => {
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            });
        } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      } else {
        // On Linux / POSIX: kill the entire process group (negative PID)
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            spawn('pkill', ['-9', '-P', String(child.pid)], { shell: false });
            process.kill(child.pid, 'SIGKILL');
          } catch {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }
        }
      }
    }

    this.runningContainers.delete(targetKey);
    if (safeExit) safeExit(-1, reason);
    return true;
  }

  /**
   * Context-aware stop execution: searches for running executions by workspaceId,
   * userId, and/or isGlobal flag.
   */
  stopExecutionByContext({ workspaceId, userId = null, isGlobal = false }) {
    // 1. Check global execution if requested
    if (isGlobal) {
      const globalKey = `${workspaceId}:global`;
      if (this.runningContainers.has(globalKey)) {
        const entry = this.runningContainers.get(globalKey);
        this.stopExecution(globalKey);
        return { isGlobal: true, entry };
      }
    }

    // 2. Check user's specific execution
    if (userId !== null && userId !== undefined) {
      const userKey = `${workspaceId}:${userId}`;
      if (this.runningContainers.has(userKey)) {
        const entry = this.runningContainers.get(userKey);
        this.stopExecution(userKey);
        return { isGlobal: false, entry };
      }

      // Check string vs number match
      for (const [k, v] of this.runningContainers.entries()) {
        if (v.workspaceId === workspaceId && String(v.userId) === String(userId)) {
          this.stopExecution(k);
          return { isGlobal: v.isGlobal, entry: v };
        }
      }
    }

    // 3. Fallback: Stop ANY execution in this workspace
    for (const [k, v] of this.runningContainers.entries()) {
      if (v.workspaceId === workspaceId) {
        this.stopExecution(k);
        return { isGlobal: v.isGlobal, entry: v };
      }
    }

    return null;
  }

  /**
   * Stops execution for a specific user within a workspace.
   */
  stopUserExecution(workspaceId, userId) {
    return Boolean(this.stopExecutionByContext({ workspaceId, userId }));
  }

  /**
   * Stops all running containers or processes associated with a workspace.
   */
    /**
   * Stops all executions associated with a workspace and waits for shutdown.
   * Used during workspace hibernation.
   */
  async stopWorkspaceExecutions(workspaceId) {
    const executions = [...this.runningContainers.entries()]
      .filter(([, entry]) => entry.workspaceId === workspaceId);

    if (executions.length === 0) return false;

    await Promise.all(executions.map(async ([key, entry]) => {
      const { process: child, containerName, isDocker } = entry;



      // Ask Docker to force-remove the container and wait for completion.
      if (isDocker && containerName) {
        await new Promise((resolve) => {
          const dockerStop = spawn(
            DOCKER_COMMAND,
            ['rm', '-f', containerName],
            { shell: false }
          );

          const timeout = setTimeout(() => {
            try {
              dockerStop.kill();
            } catch {
              // Ignore an already-exited Docker CLI process.
            }
            resolve();
          }, 10000);

          dockerStop.once('error', () => {
            clearTimeout(timeout);
            resolve();
          });

          dockerStop.once('close', () => {
            clearTimeout(timeout);
            resolve();
          });
        });
      }

      // Preserve the existing cleanup and execution callbacks.
      this.stopExecution(key, 'stopped', { skipDockerKill: true });
      // Wait for the host process to close, but never wait indefinitely.
      const waitForClose = child
        ? new Promise((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve();
              return;
            }

            const timeout = setTimeout(resolve, 5000);
            child.once('close', () => {
              clearTimeout(timeout);
              resolve();
            });
          })
        : Promise.resolve();

      await waitForClose;
    }));

    return true;
  }

  /**
   * Lists all running execution environments for a workspace.
   */
  listEnvironments(workspaceId) {
    const list = [];
    for (const [envKey, entry] of this.runningContainers.entries()) {
      if (entry.workspaceId === workspaceId) {
        list.push({
          envKey,
          userId: entry.userId,
          username: entry.username,
          isGlobal: entry.isGlobal,
          containerName: entry.containerName || `local-host-${entry.userId}`,
          filePath: entry.filePath,
          startedAt: entry.startedAt,
          uptimeSec: Math.round((Date.now() - entry.startedAt) / 1000),
          status: 'running',
        });
      }
    }
    return list;
  }

  /**
   * Competitive I/O Test Case Runner: runs Stdin -> Expected Stdout test cases with AC/WA/TLE/RE verdicts
   */
  async runCompetitiveTestCases(workspaceId, { filePath, testCases = [], timeoutMs = 5000 }) {
    if (!filePath) throw new Error('filePath is required');
    if (!Array.isArray(testCases) || testCases.length === 0) {
      throw new Error('At least one test case is required');
    }

    const safeFilePath = resolveSafePath(workspaceId, filePath);
    if (!fs.existsSync(safeFilePath)) {
      throw new Error(`File not found: ${filePath}`);
    }

    const workspaceDir = getWorkspacePath(workspaceId);
    const fileSubDir = path.dirname(path.relative(workspaceDir, safeFilePath)).replace(/\\/g, '/');
    const fileName = path.basename(safeFilePath);
    const ext = path.extname(fileName).toLowerCase();

    if (!['.js', '.mjs', '.cjs', '.py', '.java'].includes(ext)) {
      throw new Error(`Unsupported language extension '${ext}'. Supported: .js, .py, .java`);
    }

    const isDocker = await this.isDockerRunning();
    if (!isDocker) {
      throw new Error('Runtime environment not available. Docker engine is not running.');
    }

    const ecosystem = ext === '.py' ? 'python' : ext === '.java' ? 'java' : 'node';
    const depConfig = this.resolveProjectDependencies({
      workspaceId,
      workspaceDir,
      targetSubDir: fileSubDir,
      mode: 'file',
      ecosystem,
      readOnly: true,
    });

    const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || 5000, 500), 15000);
    const normalizeOut = (str = '') =>
      str
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(line => line.replace(/\s+$/, ''))
        .join('\n')
        .trim();

    const runSingleCase = (tc, idx) =>
      new Promise((resolve) => {
        const startTime = Date.now();
        let stdout = '';
        let stderr = '';
        let timedOut = false;

        const caseContainerName = this._makeContainerName(workspaceId, 'judge', true, `tc${idx + 1}`);
        const image = ext === '.py' ? DOCKER_IMAGES.python : ext === '.java' ? DOCKER_IMAGES.java : DOCKER_IMAGES.node;
        const containerWorkDir = fileSubDir === '.' || fileSubDir === '' ? '/workspace' : `/workspace/${fileSubDir}`;
        const className = fileName.replace(/\.java$/, '');
        const cpArg = depConfig.javaClasspath ? `-cp "${depConfig.javaClasspath}"` : '-cp "/tmp/classes"';
        const compileCp = depConfig.javaClasspath ? `-cp "${depConfig.javaClasspath}"` : '';
        const innerCmd =
          ext === '.py'
            ? `python -u "${fileName}"`
            : ext === '.java'
            ? `mkdir -p /tmp/classes && ((javac ${compileCp} -d /tmp/classes *.java 2>/dev/null) || javac ${compileCp} -d /tmp/classes "${fileName}") && java ${cpArg} "${className}"`
            : `node "${fileName}"`;

        const args = [
          'run',
          '--rm',
          '-i',
          '--name', caseContainerName,
          '--network', 'none',
          '--memory', DOCKER_MEMORY_LIMIT,
          '--memory-swap', DOCKER_MEMORY_SWAP,
          '--cpus', DOCKER_CPU_LIMIT,
          '--pids-limit', DOCKER_PIDS_LIMIT,
          '--cap-drop', 'ALL',
          '--security-opt', 'no-new-privileges',
          '-v', `${workspaceDir}:/workspace:ro`,
        ];

        this._appendUserIsolationArgs(args);

        for (const mount of depConfig.mounts) {
          args.push('-v', `${mount.hostPath}:${mount.containerPath}:ro`);
        }
        for (const envEntry of depConfig.envVars) {
          args.push('-e', envEntry);
        }

        args.push('-w', containerWorkDir, image, 'sh', '-c', innerCmd);

        const child = spawn(DOCKER_COMMAND, args, {
          cwd: workspaceDir,
          shell: false,
        });

        const timer = setTimeout(() => {
          timedOut = true;
          spawn(DOCKER_COMMAND, ['rm', '-f', caseContainerName], { shell: false })
            .on('error', () => {});
          try {
            if (process.platform === 'win32' && child.pid) {
              spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false });
            } else {
              child.kill('SIGKILL');
            }
          } catch { /* ignore */ }
        }, clampedTimeout);

        child.stdout.on('data', (d) => {
          if (stdout.length < 64000) stdout += d.toString();
        });
        child.stderr.on('data', (d) => {
          if (stderr.length < 64000) stderr += d.toString();
        });

        try {
          if (tc.stdin) {
            child.stdin.write(String(tc.stdin));
          }
          child.stdin.end();
        } catch { /* ignore */ }

        child.on('error', (err) => {
          clearTimeout(timer);
          resolve({
            id: tc.id || `case-${idx + 1}`,
            name: tc.name || `Case #${idx + 1}`,
            verdict: 'RE',
            durationMs: Date.now() - startTime,
            actualOutput: '',
            expectedOutput: tc.expectedOutput ?? '',
            stderr: err.message,
          });
        });

        child.on('close', (code) => {
          clearTimeout(timer);
          const durationMs = Date.now() - startTime;
          const actualNorm = normalizeOut(stdout);
          const expectedNorm = normalizeOut(tc.expectedOutput || '');

          let verdict = 'AC';
          if (timedOut) {
            verdict = 'TLE';
          } else if (code !== 0) {
            verdict = 'RE';
          } else if (actualNorm !== expectedNorm) {
            verdict = 'WA';
          }

          resolve({
            id: tc.id || `case-${idx + 1}`,
            name: tc.name || `Case #${idx + 1}`,
            verdict,
            durationMs,
            actualOutput: stdout.replace(/\r\n/g, '\n').trimEnd(),
            expectedOutput: (tc.expectedOutput || '').replace(/\r\n/g, '\n').trimEnd(),
            stderr: this._redactOrTrim(stderr),
          });
        });
      });

    const results = [];
    for (let i = 0; i < testCases.slice(0, 20).length; i++) {
      results.push(await runSingleCase(testCases[i], i));
    }

    const passed = results.filter(r => r.verdict === 'AC').length;
    return {
      success: true,
      filePath,
      executionMode: isDocker ? 'docker' : 'host',
      summary: {
        total: results.length,
        passed,
        failed: results.length - passed,
      },
      results,
    };
  }

  _redactOrTrim(str = '') {
    return credentialBrokerService.redactOutput(str).slice(0, 4000);
  }

  /**
   * Returns metadata about all supported and depended execution environments.
   */
  async getSupportedEnvironments() {
    const isDocker = await this.isDockerRunning();
    const statusText = isDocker ? 'Docker Sandbox Ready' : 'Runtime env not available';

    return [
      {
        id: 'node',
        name: 'Node.js',
        runtime: 'Node.js 20.x (Alpine Linux)',
        image: DOCKER_IMAGES.node,
        extensions: ['.js', '.mjs', '.cjs'],
        memoryLimit: DOCKER_MEMORY_LIMIT,
        cpuLimit: DOCKER_CPU_LIMIT,
        status: statusText,
        description: isDocker
          ? 'V8 JavaScript runtime with sandboxed execution.'
          : 'Runtime env not available (Docker engine is offline).',
      },
      {
        id: 'python',
        name: 'Python',
        runtime: 'Python 3.11 (Alpine Linux)',
        image: DOCKER_IMAGES.python,
        extensions: ['.py'],
        memoryLimit: DOCKER_MEMORY_LIMIT,
        cpuLimit: DOCKER_CPU_LIMIT,
        status: statusText,
        description: isDocker
          ? 'CPython 3.11 interpreter with unbuffered I/O.'
          : 'Runtime env not available (Docker engine is offline).',
      },
      {
        id: 'java',
        name: 'Java',
        runtime: 'OpenJDK 17 (Alpine Linux)',
        image: DOCKER_IMAGES.java,
        extensions: ['.java'],
        memoryLimit: DOCKER_MEMORY_LIMIT,
        cpuLimit: DOCKER_CPU_LIMIT,
        status: statusText,
        description: isDocker
          ? 'Full JDK containerized compilation and runtime.'
          : 'Runtime env not available (Docker engine is offline).',
      },
    ];
  }
}

export default new ExecutionService();
