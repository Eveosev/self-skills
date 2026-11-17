// 跑子进程：独立进程组（超时可以连同它派生的进程一起杀掉）、stdout/stderr 落盘、逐行回调。
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function runProcess({ cmd, args, cwd, input, env, timeoutMs, stdoutPath, stderrPath, onLine, onSpawn }) {
  return new Promise((resolvePromise) => {
    if (stdoutPath) mkdirSync(dirname(stdoutPath), { recursive: true });
    const out = stdoutPath ? createWriteStream(stdoutPath) : null;
    const err = stderrPath ? createWriteStream(stderrPath) : null;
    let stdout = "";
    let stderr = "";
    let buf = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    if (onSpawn) onSpawn(child.pid);
    const killGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* 已经退出 */
        }
      }
    };
    let timer = null;
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        setTimeout(() => killGroup("SIGKILL"), 10000).unref();
      }, timeoutMs);
    }
    child.stdout.on("data", (d) => {
      const s = d.toString();
      stdout += s;
      if (out) out.write(s);
      if (onLine) {
        buf += s;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            onLine(line);
          } catch {
            /* 回调出错不影响进程 */
          }
        }
      }
    });
    child.stderr.on("data", (d) => {
      const s = d.toString();
      stderr += s;
      if (err) err.write(s);
    });
    const finish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onLine && buf) {
        try {
          onLine(buf);
        } catch {
          /* 忽略 */
        }
      }
      if (out) out.end();
      if (err) err.end();
      resolvePromise({ exit: code, signal, timedOut, stdout, stderr, spawnError: spawnError || null, pid: child.pid });
    };
    child.on("error", (e) => finish(null, null, e.message));
    child.on("close", (code, signal) => {
      // 主进程退出后，它在同一进程组里留下的后台进程（dev server、watch 之类）一并清掉，
      // 免得它们在验收、提交时还在改文件
      killGroup("SIGTERM");
      finish(code, signal);
    });
    // 主进程退了但孙进程还拿着 stdout 不放：等 5 秒，清掉进程组，不再等 close
    child.on("exit", (code, signal) => {
      setTimeout(() => {
        if (settled) return;
        killGroup("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 5000).unref();
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

// 同步跑一条 shell 命令（验收用），带超时。
export function runShell(command, { cwd, env, timeoutMs }) {
  const r = spawnSync("/bin/bash", ["-c", command], {
    cwd,
    env: { ...process.env, ...(env || {}) },
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
  });
  const timedOut = r.error && r.error.code === "ETIMEDOUT";
  return { exit: timedOut ? null : r.status, timedOut, output: `${r.stdout || ""}${r.stderr ? (r.stdout ? "\n" : "") + r.stderr : ""}`, error: r.error && !timedOut ? r.error.message : null };
}

export function parseJsonLines(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* 不是 JSON 的行跳过 */
    }
  }
  return out;
}
