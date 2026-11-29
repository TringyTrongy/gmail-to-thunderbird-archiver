// Keeps a connection open to the native helper and works through the queue
// folder whenever it changes (layout: see native-host/host.js):
//
//  1. Each queued .eml is imported into the folder for its Gmail account
//     (routing.js); a "<file>.eml.result.json" records what happened, then
//     the .eml is removed.
//  2. A batch is finished when Chrome has written "_closed.json" and every
//     email in it has a result. Then (optionally) every import is double-
//     checked, "_summary.json" is written, and ONE notification is shown.
//  3. "_checks/<id>.json" asks which Message-IDs are already in Thunderbird;
//     the answer goes to "_checks/<id>.result.json".

const HOST = "com.g2t.host";
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const BATCH_RE = /^b\d{10,}$/;

let port = null;
let queueDir = "";
let nextId = 1;
const waiting = new Map();

function connect() {
  port = messenger.runtime.connectNative(HOST);
  port.onMessage.addListener((msg) => {
    if (msg.event === "changed") return processQueue();
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    msg.ok ? w.resolve(msg) : w.reject(new Error(msg.error));
  });
  port.onDisconnect.addListener((p) => {
    const err = p.error?.message || "helper disconnected";
    console.warn("[g2t]", err);
    for (const w of waiting.values()) w.reject(new Error(err));
    waiting.clear();
    port = null;
    setTimeout(start, 10_000);
  });
}

// Every helper request has a time limit, so a lost reply can't freeze the queue.
function call(cmd, args = {}) {
  return new Promise((resolve, reject) => {
    if (!port) return reject(new Error("not connected"));
    const id = nextId++;
    const t = setTimeout(() => {
      if (waiting.delete(id)) reject(new Error(`helper didn't answer "${cmd}"`));
    }, 60_000);
    waiting.set(id, {
      resolve: (v) => (clearTimeout(t), resolve(v)),
      reject: (e) => (clearTimeout(t), reject(e)),
    });
    port.postMessage({ id, cmd, ...args });
  });
}

async function readJson(path) {
  const r = await call("readText", { path });
  return r.exists ? JSON.parse(r.text) : null;
}

const writeJson = (path, data) => call("writeText", { path, text: JSON.stringify(data) });

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Any Thunderbird API call that might not answer (seen with accounts created
// moments earlier) gets a time limit, so the queue can never hang on it.
function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => (t = setTimeout(() => reject(new Error(`${what} timed out`)), ms))),
  ]).finally(() => clearTimeout(t));
}

async function folderLabel(id) {
  try {
    const f = await withTimeout(messenger.folders.get(id), 5000, "folders.get");
    const acct = await withTimeout(messenger.accounts.get(f.accountId, false), 5000, "accounts.get");
    return `${acct.name} › ${f.name}`;
  } catch (e) {
    trace(`folderLabel(${id}): ${e.message}`);
    return "Thunderbird";
  }
}

// Optional step log for diagnosing imports: queue/_debug/trace.log (last 300
// lines), only when queue/_debug/enabled exists. Fire-and-forget.
const traceLines = [];
let debugOn = false;
function trace(msg) {
  if (!debugOn) return;
  traceLines.push(`${new Date().toISOString()} ${msg}`);
  if (traceLines.length > 300) traceLines.shift();
  if (port) call("writeText", { path: "_debug/trace.log", text: traceLines.join("\n") }).catch(() => {});
}
globalThis.g2tTrace = trace;

function notify(message) {
  messenger.notifications.create({
    type: "basic", title: "Gmail to Thunderbird", message, iconUrl: messenger.runtime.getURL("icons/icon-96.png"),
  });
}

// ---------- 1. importing ----------

// Path parts: "acct/batch/file.eml" -> {account, batch}
function partsOf(path) {
  const segs = path.split("/");
  const account = segs.length > 1 && EMAIL_RE.test(segs[0]) ? segs[0] : "";
  const batchSeg = account ? segs[1] : segs[0];
  const batch = segs.length > (account ? 2 : 1) && BATCH_RE.test(batchSeg) ? batchSeg : "";
  return { account, batch };
}

async function importOne(path, account) {
  trace(`import ${path}`);
  let folderId;
  try {
    await withTimeout(rememberAccount(account), 10_000, "remembering the account");
    folderId = await withTimeout(resolveFolderId(account), 60_000, "choosing the folder");
  } catch (e) {
    trace(`  folder: ${e.message}`);
    return { result: "failed", error: `Couldn't choose a Thunderbird folder: ${e.message}` };
  }
  trace(`  folder: ${folderId}`);
  if (!folderId) {
    return { result: "failed", error: `No Thunderbird folder chosen for ${account || "this Gmail account"} (pick one in the add-on's Options)` };
  }
  try {
    // Same as dropping the .eml on the folder; works for feed accounts,
    // which messages.import() refuses.
    const folder = await withTimeout(messenger.folders.get(folderId), 10_000, "folders.get");
    const filePath = `${queueDir}\\${path.replace(/\//g, "\\")}`;
    trace(`  copying into ${folder.accountId} ${folder.path}`);
    let r;
    try {
      r = await withTimeout(messenger.g2t.importEmlFile(filePath, folder.accountId, folder.path), 330_000, "import");
    } catch (e) {
      if (debugOn) {
        const alive = await withTimeout(messenger.g2t.ping(), 10_000, "ping").catch((x) => x.message);
        trace(`  import call: ${e.message}; experiment ping: ${alive}`);
      }
      throw e;
    }
    trace(`  copy result: ${r.result}`);
    const label = await folderLabel(folderId);
    trace(`  label: ${label}`);
    return { ...r, folderId, folder: label };
  } catch (e) {
    trace(`  failed: ${e.message}`);
    console.error("[g2t] import failed", path, e);
    return { result: "failed", error: e.message, folderId };
  }
}

// Emails queued outside any batch (older extension versions): summarised
// after a quiet period, as before.
const loose = { imported: 0, duplicate: 0, failed: [], timer: null };
const looseGaveUp = new Set();

function looseNotifyLater() {
  clearTimeout(loose.timer);
  loose.timer = setTimeout(() => {
    const lines = [];
    if (loose.imported) lines.push(`Imported ${plural(loose.imported, "email")}.`);
    if (loose.duplicate) lines.push(`${loose.duplicate} already in Thunderbird.`);
    if (loose.failed.length) lines.push(`${loose.failed.length} failed (${loose.failed[0]}).`);
    loose.imported = loose.duplicate = 0;
    loose.failed = [];
    if (lines.length) notify(lines.join(" "));
  }, 8000);
}

// ---------- 2. finishing a batch ----------

async function finishBatch(dir, files) {
  const closed = await readJson(`${dir}/_closed.json`);
  const results = [];
  for (const f of files.filter((x) => x.path.startsWith(`${dir}/`) && x.path.endsWith(".eml.result.json"))) {
    const r = await readJson(f.path);
    if (r) results.push({ name: f.path.slice(dir.length + 1, -".result.json".length), ...r });
  }

  const imported = results.filter((r) => r.result === "imported");
  const duplicates = results.filter((r) => r.result === "duplicate");
  const failed = results.filter((r) => r.result === "failed").map((r) => ({ name: r.name, error: r.error }));

  // Optional double-check: every imported/already-there email must be in its
  // folder, and newly imported ones must be complete (size check).
  let verify = null;
  if (closed?.verify) {
    const toCheck = [...imported, ...duplicates];
    const problems = [];
    const byFolder = new Map();
    for (const r of toCheck) {
      if (!byFolder.has(r.folderId)) byFolder.set(r.folderId, []);
      byFolder.get(r.folderId).push(r);
    }
    for (const [folderId, list] of byFolder) {
      try {
        const folder = await messenger.folders.get(folderId);
        const checks = await messenger.g2t.verifyMessages(folder.accountId, folder.path, list.map((r) => ({
          messageId: r.messageId || "",
          size: r.size || 0,
          checkSize: r.result === "imported",
        })));
        checks.forEach((c, i) => {
          if (!c.ok) problems.push({ name: list[i].name, reason: c.reason });
        });
      } catch (e) {
        list.forEach((r) => problems.push({ name: r.name, reason: `could not check: ${e.message}` }));
      }
    }
    verify = { checked: toCheck.length, ok: toCheck.length - problems.length, problems };
  }

  const folders = [...new Set([...imported, ...duplicates].map((r) => r.folder).filter(Boolean))];
  const summary = {
    finishedAt: Date.now(),
    imported: imported.length,
    duplicates: duplicates.length,
    failed,
    verify,
    folders,
    fetchFailed: closed?.fetchFailed || 0,
    results: results.map(({ name, result, error }) => ({ name, result, error })),
  };
  await writeJson(`${dir}/_summary.json`, summary);

  // The one notification for this transfer.
  const lines = [];
  if (summary.imported || !summary.duplicates) {
    lines.push(`Imported ${plural(summary.imported, "email")}` + (folders.length ? ` into ${folders.join(", ")}.` : "."));
  }
  if (summary.duplicates) {
    lines.push(`${summary.duplicates} ${summary.duplicates === 1 ? "was" : "were"} already in Thunderbird.`);
  }
  const totalFailed = failed.length + summary.fetchFailed;
  if (totalFailed) lines.push(`${totalFailed} failed (details in the browser extension's popup).`);
  if (verify) {
    lines.push(verify.problems.length
      ? `Double-check: ${verify.problems.length} of ${verify.checked} have a problem.`
      : `Double-check: all ${verify.checked} confirmed.`);
  }
  notify(lines.join(" "));
}

// ---------- 3. "already in Thunderbird?" checks ----------

async function answerCheck(path) {
  const out = path.replace(/\.json$/, ".result.json");
  try {
    const req = await readJson(path);
    const folderId = await existingFolderId(req.account);
    if (!folderId) throw new Error(`No Thunderbird folder chosen for ${req.account || "this Gmail account"}`);
    const folder = await messenger.folders.get(folderId);
    const found = await messenger.g2t.findMessageIds(folder.accountId, folder.path, req.messageIds || []);
    await writeJson(out, { found, folder: await folderLabel(folderId) });
  } catch (e) {
    await writeJson(out, { error: e.message });
  }
  await call("remove", { path });
}

// ---------- the loop ----------

let running = false;
let again = false;

async function processQueue() {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      let files = (await call("list")).files;
      const have = new Set(files.map((f) => f.path));

      // Checks first: they are quick and someone is waiting for the answer.
      // Each item is handled on its own: one bad file never blocks the rest.
      for (const f of files) {
        if (f.path.startsWith("_checks/") && f.path.endsWith(".json") && !f.path.endsWith(".result.json")) {
          await withTimeout(answerCheck(f.path), 60_000, "answering a check")
            .catch((e) => console.error("[g2t] check", f.path, e));
        }
      }

      for (const f of files) {
        if (!f.path.endsWith(".eml")) continue;
        try {
          // Result already written but the delete failed last time (file
          // was busy, or Thunderbird closed in between): just retry the delete.
          if (have.has(`${f.path}.result.json`)) {
            await call("remove", { path: f.path });
            continue;
          }
          const { account, batch } = partsOf(f.path);
          if (!batch && looseGaveUp.has(f.path)) continue;
          const r = await importOne(f.path, account);
          if (batch) {
            await writeJson(`${f.path}.result.json`, r);
            await call("remove", { path: f.path });
            trace(`  result written`);
          } else if (r.result === "failed") {
            looseGaveUp.add(f.path);
            loose.failed.push(r.error);
            looseNotifyLater();
          } else {
            await call("remove", { path: f.path });
            loose[r.result]++;
            looseNotifyLater();
          }
        } catch (e) {
          trace(`  error: ${e.message}`);
          console.error("[g2t]", f.path, e);
        }
      }

      // Finished batches; batches finished over a week ago are cleaned up
      // (normally the browser removes them as soon as it has read the summary).
      files = (await call("list")).files;
      for (const f of files) {
        if (!f.path.endsWith("/_closed.json")) continue;
        const dir = f.path.slice(0, -"/_closed.json".length);
        const inDir = files.filter((x) => x.path.startsWith(`${dir}/`));
        const pending = inDir.some((x) => x.path.endsWith(".eml"));
        const summary = inDir.find((x) => x.path.endsWith("/_summary.json"));
        try {
          if (!pending && !summary) await withTimeout(finishBatch(dir, inDir), 120_000, "finishing the batch");
          else if (summary && Date.now() - (summary.mtime || Date.now()) > 7 * 86_400_000) {
            await call("removeDir", { path: dir });
          }
        } catch (e) {
          console.error("[g2t] batch", dir, e);
        }
      }
    } while (again);
  } catch (e) {
    console.error("[g2t]", e);
  } finally {
    running = false;
  }
}

// Options page asks us to retry after a folder was chosen.
messenger.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "settings-changed") {
    looseGaveUp.clear();
    processQueue();
  }
});

// Safety net: look at the queue now and then even if no change event came.
setInterval(() => port && processQueue(), 60_000);

let warnedNoHelper = false;

async function start() {
  if (port) return;
  try {
    connect();
    queueDir = (await call("ping")).queue;
    debugOn = (await call("readText", { path: "_debug/enabled" }).catch(() => ({}))).exists === true;
    await call("watch");
    await processQueue();
  } catch (e) {
    console.warn("[g2t] could not start:", e.message);
    if (!warnedNoHelper && /native|not found|no such/i.test(e.message)) {
      warnedNoHelper = true;
      notify("Can't reach the Gmail to Thunderbird helper. Run Install.cmd again, then restart Thunderbird.");
    }
  }
}

start();
