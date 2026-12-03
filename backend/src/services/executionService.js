import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { getWorkspacePath, resolveSafePath } from '../utils/pathSandbox.js';
import { EXECUTION_TIMEOUT_MS } from '../config/workspaceConfig.js';
import {
  DOCKER_IMAGES,
  DOCKER_MEMORY_LIMIT,
  DOCKER_CPU_LIMIT,
  CONTAINER_NAME_PREFIX,
} from '../config/dockerConfig.js';
import { detectPortFromOutput, clearPreviewPort } from './previewService.js';
import { credentialBrokerService } from './credentialBrokerService.js';

const defaultWinDocker =
  process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Programs', 'DockerDesktop', 'resources', 'bin', 'docker.exe')
    : null;
const DOCKER_COMMAND =
  process.env.DOCKER_PATH ||
  (defaultWinDocker && fs.existsSync(defaultWinDocker) ? defaultWinDocker : 'docker');

class ExecutionService {
  constructor() {
    // Map<envKey, { process: ChildProcess, containerName: string|null, workspaceId: string, userId: string|number, username: string, isGlobal: boolean, filePath: string, isDocker: boolean, timeoutHandle: NodeJS.Timeout, safeExit: Function, startedAt: number }>
    this.runningContainers = new Map();
    this.sessionCwd = new Map();
    this._dockerCheckCache = null;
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
    const containerName = isGlobal
      ? `${CONTAINER_NAME_PREFIX}-${workspaceId}-global`
      : `${CONTAINER_NAME_PREFIX}-${workspaceId}-u${userId}`;

    const containerWorkDir = fileSubDir === '.' || fileSubDir === ''
      ? '/workspace'
      : `/workspace/${fileSubDir}`;

    const dockerArgs = this._buildDockerArgs({
      containerName,
      workspaceDir,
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
   * Executes an interactive shell command directly in the workspace directory.
   * Enables running npm install, npm run dev, pip install, python app.py, git, etc.
   * Streams stdout and stderr, supports bidirectional stdin, and handles termination.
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

    // Kill any existing running process for this environment
    this.stopExecution(envKey);

    let exited = false;
    const safeExit = (code) => {
      if (exited) return;
      exited = true;
      this.runningContainers.delete(envKey);
      onExit(code);
    };

    if (process.env.REQUIRE_DOCKER === 'true') {
      const dockerUp = await this.isDockerRunning();
      if (!dockerUp) {
        onStderr('[Security] Host shell execution is disabled (REQUIRE_DOCKER=true and Docker engine is offline).\n');
        safeExit(-1);
        return;
      }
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
      onStderr('[Security] Blocked potentially destructive host command.\n');
      safeExit(-1);
      return;
    }

    console.log(`[Terminal Engine] Running command in ${currentCwd}: ${command}`);

    // Prepare a clean environment for the terminal child process.
    // Explicitly delete host backend variables (PORT, secrets, db credentials)
    // so user applications do not collide with CodeSync's own server port (5000)
    // and cannot inspect server internal secrets.

    const childEnv = { ...process.env, FORCE_COLOR: '1' };

// Normalize Windows PATH to prevent case-related environment conflicts
if (process.platform === 'win32') {
  const systemPath = process.env.PATH || process.env.Path || '';
  childEnv.PATH = systemPath;
  childEnv.Path = systemPath;
}
    // Assign an isolated port per workspace (range 3100-3899)
    // so different workspaces never collide on the default port (3000)
    const portHash = Math.abs(workspaceId.split('').reduce((acc, c) => ((acc << 5) - acc) + c.charCodeAt(0), 0)) % 800;
    childEnv.PORT = String(3100 + portHash);

    // Clean up any lingering zombie processes from this specific workspace directory
    if (process.platform !== 'win32') {
      try {
        spawn('pkill', ['-9', '-f', workspaceId], { shell: false });
      } catch { /* ignore */ }
    }
    delete childEnv.JWT_SECRET;
    delete childEnv.JWT_EXPIRES_IN;
    delete childEnv.DB_STORAGE;
    delete childEnv.WORKSPACES_STORAGE_PATH;
    delete childEnv.GOOGLE_CLIENT_SECRET;
    delete childEnv.GOOGLE_CLIENT_ID;
    delete childEnv.GOOGLE_CALLBACK_URL;
    delete childEnv.GEMINI_API_KEY;
    delete childEnv.GOOGLE_API_KEY;
    delete childEnv.DATABASE_URL;

    // Inject active workspace ephemeral credentials from Cred Vault
    const vaultEnv = await credentialBrokerService.getActiveWorkspaceEnvVars(workspaceId);
    Object.assign(childEnv, vaultEnv);
    // Always force development environment in workspaces so `npm install`
    // installs all packages including devDependencies (vite, nodemon, etc.)
    childEnv.NODE_ENV = 'development';

    // Prepend workspace and current directory node_modules/.bin to PATH.
    // Case-insensitively retrieve the existing system PATH (Windows uses 'Path', Unix uses 'PATH').
    const cwdBin = path.join(currentCwd, 'node_modules', '.bin');
    const wsBin = path.join(workspaceDir, 'node_modules', '.bin');
    const nodeBinDir = path.dirname(process.execPath);
    const existingPathKey = Object.keys(childEnv).find((k) => k.toLowerCase() === 'path') || 'PATH';
    const existingPath = childEnv[existingPathKey] || '';
    const pathDelimiter = path.delimiter || (process.platform === 'win32' ? ';' : ':');
    const updatedPath = `${cwdBin}${pathDelimiter}${wsBin}${pathDelimiter}${nodeBinDir}${pathDelimiter}${existingPath}`;

    // Normalize PATH key across platforms to avoid duplicate/shadowing keys in libuv
    for (const k of Object.keys(childEnv)) {
      if (k.toLowerCase() === 'path') {
        delete childEnv[k];
      }
    }
    childEnv.PATH = updatedPath;
    if (process.platform === 'win32') {
      childEnv.Path = updatedPath;
    }

    // Spawn child process with currentCwd as working directory
    const child = spawn(command, {
      cwd: currentCwd,
      shell: true,
      env: childEnv,
      detached: process.platform !== 'win32',
    });

    this.runningContainers.set(envKey, {
      process: child,
      containerName: null,
      workspaceId,
      userId,
      username,
      isGlobal,
      command,
      filePath: command,
      isDocker: false,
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
      onStderr(`\n[Terminal Error]: ${err.message}\n`);
      safeExit(-1);
    });

    child.on('close', (code) => {
      clearPreviewPort(workspaceId);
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
   * Builds the `docker run` argument array for the given language/file.
   * @private
   */
  _buildDockerArgs({ containerName, workspaceDir, containerWorkDir, fileName, ext }) {
    const baseArgs = [
      'run', '--rm',
      '--name',    containerName,
      '--network', 'none',
      '--memory',  DOCKER_MEMORY_LIMIT,
      '--cpus',    DOCKER_CPU_LIMIT,
      '--workdir', containerWorkDir,
    ];

    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      return [
        ...baseArgs,
        '--volume', `${workspaceDir}:/workspace:ro`,
        DOCKER_IMAGES.node,
        'node', fileName,
      ];
    }

    if (ext === '.py') {
      return [
        ...baseArgs,
        '--volume', `${workspaceDir}:/workspace:ro`,
        DOCKER_IMAGES.python,
        'python', '-u', fileName,
      ];
    }

    if (ext === '.java') {
      return [
        ...baseArgs,
        '--volume', `${workspaceDir}:/workspace`,
        DOCKER_IMAGES.java,
        'sh', '-c', `javac *.java 2>/dev/null; java "${fileName}"`,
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
        if (k === envKey || v.workspaceId === envKey || (envKey && envKey.includes(v.workspaceId))) {
          targetKey = k;
          entry = v;
          break;
        }
      }
    }

    if (!entry) return false;

    const { process: child, containerName, timeoutHandle, safeExit, isDocker } = entry;
    console.log(`[Execution Engine] Stopping execution for ${targetKey}: ${containerName || 'Local Host Process'}`);

    if (timeoutHandle) clearTimeout(timeoutHandle);

    // 1. If it's a Docker container, stop it via docker kill
    if (isDocker && containerName && !skipDockerKill) {
      spawn(DOCKER_COMMAND, ['kill', containerName], { shell: false })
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



      // Ask Docker to stop the container and wait for the command to finish.
      if (isDocker && containerName) {
        await new Promise((resolve) => {
          const dockerStop = spawn(
            DOCKER_COMMAND,
            ['kill', containerName],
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
    if (!isDocker && process.env.REQUIRE_DOCKER === 'true') {
      throw new Error('Docker engine is offline and REQUIRE_DOCKER=true is enforced.');
    }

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

        let cmd;
        let args;
        let cwd = path.dirname(safeFilePath);

        if (isDocker) {
          const image = ext === '.py' ? DOCKER_IMAGES.python : ext === '.java' ? DOCKER_IMAGES.java : DOCKER_IMAGES.node;
          const containerWorkDir = fileSubDir === '.' || fileSubDir === '' ? '/workspace' : `/workspace/${fileSubDir}`;
          const innerCmd =
            ext === '.py'
              ? `python3 -u "${fileName}"`
              : ext === '.java'
              ? `javac "${fileName}" && java "${fileName.replace(/\.java$/, '')}"`
              : `node "${fileName}"`;

          cmd = 'docker';
          args = [
            'run',
            '--rm',
            '-i',
            '--network', 'none',
            '--memory', DOCKER_MEMORY_LIMIT,
            '--cpus', DOCKER_CPU_LIMIT,
            '-v', `${workspaceDir}:/workspace:rw`,
            '-w', containerWorkDir,
            image,
            'sh', '-c', innerCmd,
          ];
          cwd = workspaceDir;
        } else {
          if (ext === '.py') {
            cmd = process.platform === 'win32' ? 'python' : 'python3';
            args = ['-u', fileName];
          } else if (ext === '.java') {
            const className = fileName.replace(/\.java$/, '');
            cmd = process.platform === 'win32' ? 'cmd' : 'sh';
            args = process.platform === 'win32'
              ? ['/c', `javac "${fileName}" && java "${className}"`]
              : ['-c', `javac "${fileName}" && java "${className}"`];
          } else {
            cmd = process.execPath;
            args = [fileName];
          }
        }

        const child = spawn(cmd, args, {
          cwd,
          shell: false,
          env: {
            PATH: process.env.PATH,
            NODE_ENV: 'production',
          },
        });

        const timer = setTimeout(() => {
          timedOut = true;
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
