/**
 * Server lifecycle manager for test and benchmark runners.
 *
 * Starts a dev server, waits for it to become ready, spawns a test
 * runner, then cleans up the server process tree on exit.
 *
 * Cross-platform: process tree cleanup uses platform-appropriate methods
 * (POSIX process groups on Unix/macOS, taskkill on Windows).
 *
 * @see {@link run-benchmark.mjs} Benchmark CLI (uses this script)
 * @see {@link ../packages/lib/test/wdio-qunit.conf.ts} QUnit config
 */
import { spawn, execSync } from "node:child_process";
import { platform } from "node:os";

const args = process.argv.slice(2);

/**
 * Extract a named CLI argument value from process.argv.
 *
 * @param {string} name Flag name to look up (e.g. "--ready-url")
 * @returns {string | undefined} The value following the flag, or undefined if not present
 */
function getArg(name) {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
}

const readyUrl = getArg("--ready-url") || "http://localhost:8080";
const serverScript = getArg("--server-script") || "start:lib";
const testScript = getArg("--test-script") || "wdio:qunit";
const testBaseUrl = getArg("--test-base-url");

async function isReachable(url) {
  try {
    const res = await fetch(url);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForServer(url, serverProc, getDetectedUrl, waitForDetected, maxAttempts = 60) {
  let exitCode = null;
  let exitSignal = null;
  serverProc.once("exit", (code, signal) => {
    exitCode = code;
    exitSignal = signal;
  });
  for (let i = 0; i < maxAttempts; i++) {
    if (serverProc.exitCode !== null || serverProc.signalCode !== null) {
      throw new Error(
        `Server exited before becoming ready (code=${exitCode ?? serverProc.exitCode}, signal=${exitSignal ?? serverProc.signalCode})`,
      );
    }
    const targetUrl = getDetectedUrl() || (waitForDetected ? null : url);
    if (targetUrl && (await isReachable(targetUrl))) {
      return targetUrl;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Server not ready at ${getDetectedUrl() || url} after ${maxAttempts}s`);
}

/**
 * Kill a process and its entire child tree.
 *
 * Node's ChildProcess.kill() only kills the direct process, not its
 * children. When `npm run start:lib` spawns `ui5 serve`, killing npm
 * leaves ui5 running as an orphan (blocking the port on next run).
 *
 * This function handles tree killing on all platforms:
 * - **Windows**: `taskkill /T /F` kills the entire process tree.
 *   Process groups (detached) are not used because Windows does not
 *   propagate signals to child processes via groups.
 * - **Unix/macOS**: The process is started with `detached: true` to
 *   create a process group. `process.kill(-pid)` sends SIGTERM to
 *   the entire group (npm + ui5 serve + any children).
 *
 * @param {import("node:child_process").ChildProcess} proc Process to kill
 */
function killProcessTree(proc) {
  if (platform() === "win32") {
    try {
      execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: "ignore" });
    } catch {
      // Process may have already exited
    }
  } else {
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      // Fallback: kill the direct process if group kill fails
      // (e.g., process already exited or not a group leader)
      try {
        proc.kill();
      } catch {
        // Already dead — nothing to do
      }
    }
  }
}

const isWin = platform() === "win32";

/**
 * Spawn npm without `shell: true` (avoids Node DEP0190 deprecation warning).
 *
 * Uses Node's `npm_execpath` when invoked via npm, falling back to `cmd.exe`
 * on Windows or `npm` directly on Unix.
 *
 * @param {string[]} npmArgs Arguments to pass to npm
 * @param {import("node:child_process").SpawnOptions} options Spawn options
 * @returns {import("node:child_process").ChildProcess} Spawned child process
 */
function spawnNpm(npmArgs, options) {
  if (process.env.npm_execpath) {
    return spawn(process.execPath, [process.env.npm_execpath, ...npmArgs], options);
  }
  return isWin
    ? spawn("cmd.exe", ["/d", "/s", "/c", "npm", ...npmArgs], options)
    : spawn("npm", npmArgs, options);
}

const portOccupied = await isReachable(readyUrl);
let detectedUrl = null;

const server = spawnNpm(["run", serverScript], {
  stdio: "pipe",
  // On Unix/macOS, create a process group so killProcessTree can send
  // SIGTERM to the entire tree. Not needed on Windows where taskkill /T
  // handles tree killing without process groups.
  detached: !isWin,
});

let stdoutBuf = "";
server.stdout.on("data", (chunk) => {
  stdoutBuf += chunk.toString();
  const lines = stdoutBuf.split(/\r?\n/);
  stdoutBuf = lines.pop() ?? "";
  for (const line of lines) {
    const match = /URL:\s*(https?:\/\/\S+)/.exec(line);
    if (match) {
      detectedUrl = match[1].replace(/\/$/, "");
    }
  }
});
server.stdout.pipe(process.stdout);
server.stderr.pipe(process.stderr);

// On Unix, the server is detached (process group leader). Unref it so
// Node doesn't keep the event loop alive solely because of the server's
// stdio pipes — if killProcessTree fails, the parent should still exit.
if (!isWin) server.unref();

const onSignal = (signal) => {
  killProcessTree(server);
  process.exit(signal === "SIGINT" ? 130 : 143);
};
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);

try {
  const actualUrl = await waitForServer(readyUrl, server, () => detectedUrl, portOccupied);
  const effectiveBaseUrl = testBaseUrl || actualUrl;

  const testArgs = ["run", testScript];
  if (testBaseUrl) {
    testArgs.push("--", `--baseUrl=${testBaseUrl}`);
  }

  const testEnv = { ...process.env, TEST_BASE_URL: effectiveBaseUrl };
  const test = spawnNpm(testArgs, {
    stdio: "inherit",
    env: testEnv,
  });

  const code = await new Promise((resolve) => test.on("close", resolve));
  process.exitCode = code ?? 1;
} finally {
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  killProcessTree(server);
}
