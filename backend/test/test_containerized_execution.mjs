import assert from 'assert';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { exec } from 'child_process';
import { promisify } from 'util';
import { STORAGE_ROOT } from '../src/config/workspaceConfig.js';
import { DOCKER_IMAGES } from '../src/config/dockerConfig.js';
import executionService from '../src/services/executionService.js';
import { getPreviewPort } from '../src/services/previewService.js';

const execAsync = promisify(exec);

const TEST_WS_PLAIN = 'test-container-plain-' + Date.now();
const TEST_WS_DEPS = 'test-container-deps-' + Date.now();
const DEPS_ROOT = path.join(STORAGE_ROOT, '.codesync-deps');

const wsPlainDir = path.join(STORAGE_ROOT, TEST_WS_PLAIN);
const wsDepsDir = path.join(STORAGE_ROOT, TEST_WS_DEPS);

let passed = 0;
let failed = 0;

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  PASS -- ${label}`);
    passed++;
  } else {
    console.error(`  FAIL -- ${label}${detail ? ` (${detail})` : ''}`);
    failed++;
  }
}

function cleanupDirs() {
  for (const dir of [
    wsPlainDir,
    wsDepsDir,
    path.join(DEPS_ROOT, TEST_WS_PLAIN),
    path.join(DEPS_ROOT, TEST_WS_DEPS),
  ]) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function runUnitChecks() {
  console.log('\n=== Part 1: Unit Tests (Dependency Mounts, Image Selection, Isolation) ===');

  // 1. Plain standalone files -> NO dependency mounts
  fs.mkdirSync(wsPlainDir, { recursive: true });
  fs.writeFileSync(path.join(wsPlainDir, 'hello.js'), "console.log('node plain');\n");
  fs.writeFileSync(path.join(wsPlainDir, 'hello.py'), "print('python plain')\n");
  fs.writeFileSync(
    path.join(wsPlainDir, 'Hello.java'),
    'public class Hello { public static void main(String[] a) { System.out.println("java plain"); } }\n'
  );

  for (const [ext, fileName] of [
    ['.js', 'hello.js'],
    ['.py', 'hello.py'],
    ['.java', 'Hello.java'],
  ]) {
    const dep = executionService.resolveProjectDependencies({
      workspaceId: TEST_WS_PLAIN,
      workspaceDir: wsPlainDir,
      mode: 'file',
      ecosystem: ext === '.py' ? 'python' : ext === '.java' ? 'java' : 'node',
      readOnly: true,
    });
    check(`Plain ${fileName}: zero dependency mounts`, dep.hasDependencies === false && dep.mounts.length === 0);

    const args = executionService._buildDockerArgs({
      workspaceId: TEST_WS_PLAIN,
      containerName: 'test-c',
      workspaceDir: wsPlainDir,
      containerWorkDir: '/workspace',
      fileName,
      ext,
    });
    const volCount = args.filter((a) => a === '--volume').length;
    check(`Plain ${fileName}: single workspace :ro mount only`, volCount === 1 && args.includes(`${wsPlainDir}:/workspace:ro`));
    check(`Plain ${fileName}: enforces --pids-limit & --cap-drop ALL`, args.includes('--pids-limit') && args.includes('ALL'));
  }

  const termPlainDep = executionService.resolveProjectDependencies({
    workspaceId: TEST_WS_PLAIN,
    workspaceDir: wsPlainDir,
    mode: 'terminal',
    ecosystem: 'auto',
    command: 'ls -la',
    readOnly: false,
  });
  check('Plain workspace terminal `ls -la`: zero dependency mounts', !termPlainDep.hasDependencies && termPlainDep.mounts.length === 0);

  // 2. Project workspace with Node, Python, Java dependencies
  fs.mkdirSync(path.join(wsDepsDir, 'node_modules', 'tiny-pkg'), { recursive: true });
  fs.writeFileSync(path.join(wsDepsDir, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
  fs.writeFileSync(
    path.join(wsDepsDir, 'node_modules', 'tiny-pkg', 'index.js'),
    "module.exports = { greet: () => 'hello-from-mounted-node-dep' };\n"
  );
  fs.writeFileSync(
    path.join(wsDepsDir, 'app.js'),
    "const pkg = require('tiny-pkg'); console.log(pkg.greet());\n"
  );
  fs.writeFileSync(path.join(wsDepsDir, 'requirements.txt'), '# python project\n');
  fs.mkdirSync(path.join(wsDepsDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(wsDepsDir, 'lib', 'dummy.jar'), '');
  fs.writeFileSync(path.join(wsDepsDir, 'pom.xml'), '<project></project>\n');

  const nodeFileArgs = executionService._buildDockerArgs({
    workspaceId: TEST_WS_DEPS,
    containerName: 'test-node-deps',
    workspaceDir: wsDepsDir,
    containerWorkDir: '/workspace',
    fileName: 'app.js',
    ext: '.js',
  });
  check(
    'Node project executeFile mounts /workspace/node_modules:ro',
    nodeFileArgs.includes(`${path.join(wsDepsDir, 'node_modules')}:/workspace/node_modules:ro`)
  );
  check(
    'Node project executeFile injects NODE_PATH',
    nodeFileArgs.some((a) => a.startsWith('NODE_PATH=/workspace/node_modules'))
  );

  const termProjectDep = executionService.resolveProjectDependencies({
    workspaceId: TEST_WS_DEPS,
    workspaceDir: wsDepsDir,
    mode: 'terminal',
    ecosystem: 'auto',
    command: 'node app.js',
    readOnly: false,
  });
  check(
    'Project terminal command gets node + python + java dependency mounts',
    termProjectDep.hasDependencies &&
      termProjectDep.mounts.some((m) => m.containerPath === '/workspace/node_modules' && !m.readOnly) &&
      termProjectDep.mounts.some((m) => m.containerPath === '/codesync-deps/python' && !m.readOnly) &&
      termProjectDep.mounts.some((m) => m.containerPath === '/codesync-deps/m2' && !m.readOnly) &&
      termProjectDep.mounts.some((m) => m.containerPath === '/codesync-deps/npm-cache' && !m.readOnly) &&
      termProjectDep.mounts.some((m) => m.containerPath === '/codesync-deps/pip-cache' && !m.readOnly)
  );

  // Plain Python script inside a Node-only dir should NOT attach Node deps
  const wsNodeOnly = path.join(wsDepsDir, 'node-only-sub');
  fs.mkdirSync(path.join(wsNodeOnly, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(wsNodeOnly, 'package.json'), '{}');
  fs.writeFileSync(path.join(wsNodeOnly, 'plain.py'), "print('isolated py')\n");
  // Temporarily remove requirements.txt from wsDepsDir to test Node-only parent
  fs.unlinkSync(path.join(wsDepsDir, 'requirements.txt'));
  if (fs.existsSync(path.join(DEPS_ROOT, TEST_WS_DEPS, 'python'))) {
    fs.rmSync(path.join(DEPS_ROOT, TEST_WS_DEPS, 'python'), { recursive: true, force: true });
  }
  const pyInNodeDep = executionService.resolveProjectDependencies({
    workspaceId: TEST_WS_DEPS,
    workspaceDir: wsDepsDir,
    targetSubDir: 'node-only-sub',
    mode: 'file',
    ecosystem: 'python',
    readOnly: true,
  });
  check('Plain .py inside Node project gets ZERO dependency mounts', !pyInNodeDep.hasDependencies && pyInNodeDep.mounts.length === 0);

  // Restore requirements.txt for live tests
  fs.writeFileSync(path.join(wsDepsDir, 'requirements.txt'), '# python project\n');

  // 3. Unique container names (BUG-021)
  const n1 = executionService._makeContainerName(TEST_WS_PLAIN, 42, false, 'run');
  const n2 = executionService._makeContainerName(TEST_WS_PLAIN, 42, false, 'run');
  check('Unique container names prevent exit-125 collisions', n1 !== n2);

  // 4. Cross-user stop isolation (BUG-020)
  let user1Killed = false;
  executionService.runningContainers.set(`${TEST_WS_PLAIN}:1`, {
    process: null,
    containerName: null,
    workspaceId: TEST_WS_PLAIN,
    userId: 1,
    isDocker: false,
    timeoutHandle: null,
    safeExit: () => { user1Killed = true; },
  });
  const stoppedNonExistent = executionService.stopExecution(`${TEST_WS_PLAIN}:2`);
  executionService.runningContainers.delete(`${TEST_WS_PLAIN}:1`);
  check('BUG-020: stopping user2 does NOT kill user1 in same workspace', !stoppedNonExistent && !user1Killed);

  // 5. Image selection across languages in any workspace
  const imgPy = await executionService._selectTerminalImage('python app.py', wsPlainDir, wsPlainDir);
  const imgJava = await executionService._selectTerminalImage('javac Hello.java && java Hello', wsPlainDir, wsPlainDir);
  const imgNode = await executionService._selectTerminalImage('node hello.js', wsPlainDir, wsPlainDir);
  check(
    'Terminal selects matching runtime images',
    (imgPy === DOCKER_IMAGES.python || imgPy === 'codesync-sandbox:latest') &&
      (imgJava === DOCKER_IMAGES.java || imgJava === 'codesync-sandbox:latest') &&
      (imgNode === DOCKER_IMAGES.node || imgNode === 'codesync-sandbox:latest')
  );

  // 6. Fail-closed when Docker is offline (no host fallback anywhere)
  const origCheck = executionService.isDockerRunning.bind(executionService);
  executionService.isDockerRunning = async () => false;

  let termOfflineErr = '';
  let termOfflineExit = null;
  await executionService.executeTerminalCommand({
    workspaceId: TEST_WS_PLAIN,
    userId: 'offline-test',
    command: 'echo host-should-not-run',
    onStdout: () => {},
    onStderr: (d) => { termOfflineErr += d; },
    onExit: (code) => { termOfflineExit = code; },
  });
  check(
    'Terminal refuses host execution when Docker is offline',
    termOfflineExit === -1 && termOfflineErr.includes('Docker engine is not running')
  );

  let judgeThrewDockerErr = false;
  try {
    await executionService.runCompetitiveTestCases(TEST_WS_PLAIN, {
      filePath: 'hello.js',
      testCases: [{ stdin: '', expectedOutput: 'node plain' }],
    });
  } catch (e) {
    judgeThrewDockerErr = e.message.includes('Docker engine is not running');
  }
  check('Competitive test runner refuses host execution when Docker is offline', judgeThrewDockerErr);

  executionService.isDockerRunning = origCheck;
  executionService._dockerCheckCache = null;
}

const runExecFile = (params) =>
  new Promise((resolve) => {
    let stdout = '', stderr = '';
    executionService.executeFile({
      ...params,
      onStdout: (c) => { stdout += c; },
      onStderr: (c) => { stderr += c; },
      onExit: (code) => resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code }),
    });
  });

const runTerminal = (params) =>
  new Promise((resolve) => {
    let stdout = '', stderr = '';
    executionService.executeTerminalCommand({
      ...params,
      onStdout: (c) => { stdout += c; },
      onStderr: (c) => { stderr += c; },
      onExit: (code) => resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code }),
    });
  });

async function runLiveDockerChecks() {
  console.log('\n=== Part 2: Live Docker Container Integration Tests ===');
  executionService._dockerCheckCache = null;
  const dockerUp = await executionService.isDockerRunning();
  if (!dockerUp) {
    console.log('  SKIP -- Docker Engine is not currently running on this machine (start Docker Desktop / daemon to run live container checks).');
    return { skippedLive: true };
  }

  // Seed custom Python module inside persistent dependency dir for TEST_WS_DEPS
  const pyDepsDir = path.join(DEPS_ROOT, TEST_WS_DEPS, 'python');
  fs.mkdirSync(pyDepsDir, { recursive: true });
  fs.writeFileSync(path.join(pyDepsDir, 'custom_mod.py'), "VALUE = 'hello-from-mounted-python-dep'\n");
  fs.writeFileSync(path.join(wsDepsDir, 'use_dep.py'), "import custom_mod\nprint(custom_mod.VALUE)\n");

  // 1. Plain files execute inside containers (Node, Python, Java)
  const rNode = await runExecFile({ workspaceId: TEST_WS_PLAIN, userId: 'u1', filePath: 'hello.js' });
  check('Live executeFile: plain Node.js', rNode.code === 0 && rNode.stdout === 'node plain', rNode.stderr);

  const rPy = await runExecFile({ workspaceId: TEST_WS_PLAIN, userId: 'u1', filePath: 'hello.py' });
  check('Live executeFile: plain Python', rPy.code === 0 && rPy.stdout === 'python plain', rPy.stderr);

  const rJava = await runExecFile({ workspaceId: TEST_WS_PLAIN, userId: 'u1', filePath: 'Hello.java' });
  check('Live executeFile: plain Java on :ro workspace', rJava.code === 0 && rJava.stdout === 'java plain', rJava.stderr);

  // 2. Terminal commands run inside Alpine Docker containers (never host)
  const tOs = await runTerminal({
    workspaceId: TEST_WS_PLAIN,
    userId: 'u1',
    command: 'cat /etc/os-release | grep -i alpine && node -v',
  });
  check('Live terminal runs inside Alpine container', tOs.code === 0 && tOs.stdout.toLowerCase().includes('alpine'), tOs.stderr || tOs.stdout);

  const tPy = await runTerminal({
    workspaceId: TEST_WS_PLAIN,
    userId: 'u1',
    command: 'python hello.py',
  });
  check('Live terminal executes `python hello.py` in Docker', tPy.code === 0 && tPy.stdout === 'python plain', tPy.stderr);

  // 3. Project runs mount dependencies into EVERY new container across both file & terminal
  const rDepNode = await runExecFile({ workspaceId: TEST_WS_DEPS, userId: 'u1', filePath: 'app.js' });
  check('Live executeFile finds mounted node_modules', rDepNode.code === 0 && rDepNode.stdout === 'hello-from-mounted-node-dep', rDepNode.stderr);

  const tDepNode = await runTerminal({ workspaceId: TEST_WS_DEPS, userId: 'u1', command: 'node app.js' });
  check('Live terminal finds mounted node_modules in new container', tDepNode.code === 0 && tDepNode.stdout === 'hello-from-mounted-node-dep', tDepNode.stderr);

  const rDepPy = await runExecFile({ workspaceId: TEST_WS_DEPS, userId: 'u1', filePath: 'use_dep.py' });
  check('Live executeFile finds mounted Python deps', rDepPy.code === 0 && rDepPy.stdout === 'hello-from-mounted-python-dep', rDepPy.stderr);

  const tDepPy = await runTerminal({ workspaceId: TEST_WS_DEPS, userId: 'u1', command: 'python use_dep.py' });
  check('Live terminal finds mounted Python deps in new container', tDepPy.code === 0 && tDepPy.stdout === 'hello-from-mounted-python-dep', tDepPy.stderr);

  // 4. Interactive stdin in containerized terminal
  let stdinOut = '';
  const stdinPromise = new Promise((resolve) => {
    executionService.executeTerminalCommand({
      workspaceId: TEST_WS_PLAIN,
      userId: 'stdin-user',
      command: 'node -e "process.stdin.once(\'data\', d => { console.log(\'GOT:\' + d.toString().trim()); process.exit(0); });"',
      onStdout: (c) => { stdinOut += c; },
      onStderr: () => {},
      onExit: (code) => resolve(code),
    });
  });
  await new Promise((r) => setTimeout(r, 800));
  const sent = executionService.sendTerminalStdin({
    workspaceId: TEST_WS_PLAIN,
    userId: 'stdin-user',
    input: 'docker_stdin_ok',
  });
  const stdinCode = await stdinPromise;
  check('Live terminal interactive stdin works inside container', sent && stdinCode === 0 && stdinOut.includes('GOT:docker_stdin_ok'), stdinOut);

  // 5. Preview server port forwarding & stopExecutionByContext cleanup
  let serverOut = '';
  let serverClosed = false;
  const serverPromise = new Promise((resolve) => {
    executionService.executeTerminalCommand({
      workspaceId: TEST_WS_DEPS,
      userId: 'srv-user',
      command: 'node -e "const h=require(\'http\'); h.createServer((req,res)=>res.end(\'DOCKER_PREVIEW_OK\')).listen(process.env.PORT, \'0.0.0.0\', ()=>console.log(\'listening on http://localhost:\'+process.env.PORT));"',
      onStdout: (c) => { serverOut += c; },
      onStderr: (c) => { serverOut += c; },
      onExit: (code) => { serverClosed = true; resolve(code); },
    });
  });

  // Poll up to 8s for preview port detection
  let previewInfo = null;
  for (let i = 0; i < 40; i++) {
    previewInfo = getPreviewPort(TEST_WS_DEPS);
    if (previewInfo?.port) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  check('Live container server port auto-detected', Boolean(previewInfo?.port), serverOut);

  if (previewInfo?.port) {
    const body = await new Promise((resolve) => {
      http.get(`http://127.0.0.1:${previewInfo.port}/`, (res) => {
        let data = '';
        res.on('data', (d) => { data += d; });
        res.on('end', () => resolve(data));
      }).on('error', (err) => resolve('ERR:' + err.message));
    });
    check('Host reaches containerized dev server via forwarded port', body === 'DOCKER_PREVIEW_OK', body);
  }

  executionService.stopExecutionByContext({ workspaceId: TEST_WS_DEPS, userId: 'srv-user' });
  await serverPromise;
  await new Promise((r) => setTimeout(r, 800));
  const { stdout: remaining } = await execAsync(`docker ps -a --filter "name=codesync-exec-${TEST_WS_DEPS}" --format "{{.Names}}"`).catch(() => ({ stdout: '' }));
  check('Container cleanly stopped and removed on kill', serverClosed && remaining.trim() === '', remaining.trim());

  return { skippedLive: false };
}

(async () => {
  try {
    await runUnitChecks();
    const { skippedLive } = await runLiveDockerChecks();
    console.log(`\nSummary: ${passed} passed, ${failed} failed${skippedLive ? ' (live Docker suite skipped: daemon offline)' : ''}`);
    process.exitCode = failed > 0 ? 1 : 0;
  } catch (err) {
    console.error('Test suite error:', err);
    process.exitCode = 1;
  } finally {
    cleanupDirs();
  }
})();
