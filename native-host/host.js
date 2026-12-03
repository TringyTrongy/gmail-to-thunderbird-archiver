// Native messaging host shared by the Chrome extension and the Thunderbird
// add-on. Both sides only exchange files in the queue folder through it (see
// "Queue layout" below), plus Chrome asks it to start Thunderbird.
//
// Protocol: every request is {id, cmd, ...}; every reply is {id, ok, ...}.
// With cmd "watch" the host also pushes {event: "changed"} whenever the
// queue folder changes, for as long as the caller keeps the port open.

const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const QUEUE = path.join(__dirname, "..", "queue");
fs.mkdirSync(QUEUE, { recursive: true });

// ---------- framing ----------

// Browsers drop any reply over 1 MB, so send an error the caller can show instead.
const MAX_REPLY = 1024 * 1024 - 64;

function send(obj) {
  let json = Buffer.from(JSON.stringify(obj), "utf8");
  if (json.length > MAX_REPLY) {
    json = Buffer.from(JSON.stringify({ id: obj.id, ok: false, error: "reply too large for the browser" }), "utf8");
  }
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([len, json]));
}

// Chunks are only joined once a whole message has arrived (joining on every
// chunk is quadratic for large emails).
let buf = Buffer.alloc(0);
let chunks = [];
let pendingLen = 0;
process.stdin.on("data", (chunk) => {
  chunks.push(chunk);
  pendingLen += chunk.length;
  if (buf.length >= 4 && buf.length + pendingLen < 4 + buf.readUInt32LE(0)) return;
  buf = Buffer.concat([buf, ...chunks]);
  chunks = [];
  pendingLen = 0;
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const body = buf.subarray(4, 4 + len).toString("utf8");
    buf = buf.subarray(4 + len);
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      send({ ok: false, error: "bad json" });
      continue;
    }
    handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));


// ---------- paths ----------
//
// Queue layout (all paths in the protocol are relative to QUEUE, "/"-separated):
//   <gmail address>/<batch id>/<subject>.eml           waiting to be imported
//   <gmail address>/<batch id>/<subject>.eml.result.json   what Thunderbird did with it
//   <gmail address>/<batch id>/_closed.json            Chrome: "no more emails coming"
//   <gmail address>/<batch id>/_summary.json           Thunderbird: final result of the batch
//   _checks/<id>.json, _checks/<id>.result.json         "which of these are in Thunderbird?"

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const REAL_QUEUE = fs.realpathSync.native(QUEUE);
const BATCH_RE = /^b\d{10,}$/;

// Resolve a relative path and make sure it stays inside the queue folder.
function queuePath(rel) {
  const parts = String(rel || "").split(/[\\/]/).filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.includes(":"))) {
    throw new Error("invalid path");
  }
  const full = path.resolve(QUEUE, ...parts);
  if (!full.startsWith(QUEUE + path.sep)) throw new Error("invalid path");
  // No links out of the queue: the deepest existing part must really be inside it.
  let probe = full;
  while (!fs.existsSync(probe) && probe.startsWith(QUEUE + path.sep)) probe = path.dirname(probe);
  const real = fs.realpathSync.native(probe);
  if (real !== REAL_QUEUE && !real.startsWith(REAL_QUEUE + path.sep)) throw new Error("invalid path");
  return full;
}

const rel = (full) => path.relative(QUEUE, full).split(path.sep).join("/");

function cleanTitle(s) {
  return (String(s || "")
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 120)
    .replace(/[\ud800-\udbff]$/, "")  // don't cut an emoji in half
    // Windows reserved device names (CON, NUL, COM1...) can't be file names.
    .replace(/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i, "_$1$2")) || "message";
}

function writeAtomic(full, data) {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full + ".part", data);
  try {
    fs.renameSync(full + ".part", full); // readers only ever see complete files
  } catch (e) {
    fs.rmSync(full + ".part", { force: true });
    throw e;
  }
}

// Remove now-empty folders between `dir` and the queue root.
function prune(dir) {
  while (dir.startsWith(QUEUE + path.sep)) {
    try {
      fs.rmdirSync(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

// Classic installs have a real thunderbird.exe. The Microsoft Store version
// only has an "app execution alias" in WindowsApps, which fs.existsSync
// reports as missing (it is a special reparse point), so check with lstat.
function exists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function thunderbirdExe() {
  const candidates = [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Mozilla Thunderbird", "thunderbird.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Mozilla Thunderbird", "thunderbird.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WindowsApps", "thunderbird.exe"),
  ];
  return candidates.find(exists);
}

// ---------- commands ----------

const commands = {
  ping: () => ({ queue: QUEUE }),

  // Queue one email. Returns its relative path.
  save({ name, base64, account, batch }) {
    const data = Buffer.from(String(base64 || ""), "base64");
    if (!data.length) throw new Error("empty message");
    const parts = [];
    // Empty means "unknown"; anything else must be valid, never silently dropped.
    if (account && !EMAIL_RE.test(account)) throw new Error("invalid account");
    if (batch && !BATCH_RE.test(batch)) throw new Error("invalid batch");
    if (account) parts.push(account.toLowerCase());
    if (batch) parts.push(batch);
    const dir = parts.length ? path.join(QUEUE, ...parts) : QUEUE;
    fs.mkdirSync(dir, { recursive: true });
    // Same email twice in one batch: keep just one copy.
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      try {
        if (/\.eml$/i.test(f) && fs.statSync(p).size === data.length && fs.readFileSync(p).equals(data)) {
          return { name: rel(p) };
        }
      } catch {
        // removed meanwhile by Thunderbird: not a duplicate
      }
    }
    const title = cleanTitle(name);
    let file = `${title}.eml`;
    for (let i = 2; fs.existsSync(path.join(dir, file)); i++) file = `${title} (${i}).eml`;
    const final = path.join(dir, file);
    writeAtomic(final, data);
    return { name: rel(final) };
  },

  launch() {
    // Already running: leave its window alone (starting it again would bring
    // it to the front). The add-on picks up the queue on its own.
    try {
      const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq thunderbird.exe", "/NH"], {
        encoding: "utf8", windowsHide: true,
      });
      if (/thunderbird\.exe/i.test(out)) return { alreadyRunning: true };
    } catch {}
    const exe = thunderbirdExe();
    if (!exe) throw new Error("Thunderbird not found");
    // Not running: start it minimised. "start" goes through the Windows
    // shell, which knows how to open Store app aliases.
    const cmdLine = `cmd.exe /d /c start "" /min "${exe}"`;
    // Firefox-based browsers (Firefox, Zen...) run this helper inside a
    // Windows job that closes every process it started when the helper
    // exits, so Thunderbird would be killed right after starting. There, ask
    // Windows (WMI) to start it: such a process is not part of the job.
    // Chrome passes its "chrome-extension://..." origin as an argument.
    const fromChrome = process.argv.some((a) => a.startsWith("chrome-extension://"));
    if (!fromChrome) {
      try {
        const ps = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create ` +
          `-Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}' }; exit $r.ReturnValue`;
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
          windowsHide: true, stdio: "ignore", timeout: 20_000,
        });
        return { exe, via: "wmi" };
      } catch {
        // fall through to the direct start
      }
    }
    spawn("cmd.exe", ["/d", "/c", "start", '""', "/min", `"${exe}"`], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      windowsVerbatimArguments: true,
    }).unref();
    return { exe };
  },

  // Every file in the queue (except half-written ones), oldest first.
  // With `under`, only files below that folder.
  list({ under } = {}) {
    const files = [];
    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && !e.name.endsWith(".part")) {
          let st;
          try {
            st = fs.statSync(full); // may vanish meanwhile (Thunderbird removes imported emails)
          } catch {
            continue;
          }
          files.push({ path: rel(full), size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    walk(under ? queuePath(under) : QUEUE);
    return { files: files.sort((a, b) => a.mtime - b.mtime) };
  },

  readText({ path: p }) {
    const full = queuePath(p);
    return fs.existsSync(full) ? { exists: true, text: fs.readFileSync(full, "utf8") } : { exists: false };
  },

  writeText({ path: p, text }) {
    writeAtomic(queuePath(p), Buffer.from(String(text ?? ""), "utf8"));
    return {};
  },

  remove({ path: p }) {
    const full = queuePath(p);
    fs.rmSync(full, { force: true });
    prune(path.dirname(full));
    return {};
  },

  // Remove a finished batch folder (or a check file) completely.
  removeDir({ path: p }) {
    const full = queuePath(p);
    const parts = rel(full).split("/");
    const isBatch = parts.length === 2 && EMAIL_RE.test(parts[0]) && BATCH_RE.test(parts[1]);
    const isRootBatch = parts.length === 1 && BATCH_RE.test(parts[0]);
    if (!isBatch && !isRootBatch) throw new Error("only batch folders can be removed");
    fs.rmSync(full, { recursive: true, force: true });
    prune(path.dirname(full));
    return {};
  },

  // Which of these paths still exist?
  pending({ names = [] }) {
    return {
      pending: names.filter((n) => {
        try {
          return fs.existsSync(queuePath(n));
        } catch {
          return false;
        }
      }),
    };
  },

  watch() {
    let t;
    const w = fs.watch(QUEUE, { recursive: true }, () => {
      clearTimeout(t);
      t = setTimeout(() => send({ event: "changed" }), 300);
    });
    // E.g. the queue folder was deleted: exit, and the add-on reconnects
    // (which recreates the folder) a few seconds later.
    w.on("error", () => process.exit(1));
    return {};
  },
};

function handle(msg) {
  try {
    const cmd = msg && typeof msg === "object" && typeof msg.cmd === "string" ? msg.cmd : "";
    const fn = Object.hasOwn(commands, cmd) ? commands[cmd] : null;
    if (!fn) throw new Error(`unknown command ${cmd}`);
    send({ id: msg.id, ok: true, ...fn(msg) });
  } catch (e) {
    send({ id: msg?.id, ok: false, error: String(e.message || e) });
  }
}
