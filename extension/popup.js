// Toolbar popup: shows what is selected in the active Gmail tab, starts a
// transfer or a "what's already in Thunderbird?" check, and shows live
// progress, failures (with retry) and missing emails (with import).
// The work itself runs in the Gmail tab, so closing this popup does not stop
// it; progress comes from chrome.storage.session, written by the service worker.

const DEFAULTS = { folder: "Gmail to Thunderbird", mode: "transfer", verify: false, trashAfter: false };
const $ = (id) => document.getElementById(id);

let tab = null;
let page = null; // last answer from the Gmail tab
let status = null;
let mode = "transfer";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- the Gmail tab ----------

async function readPage() {
  if (!tab?.url?.startsWith("https://mail.google.com/")) {
    page = { kind: "no-gmail" };
  } else {
    try {
      page = { kind: "gmail", ...(await chrome.tabs.sendMessage(tab.id, { type: "get-state" })) };
    } catch {
      page = { kind: "stale" }; // tab opened before the extension (re)loaded
    }
  }
  render();
}

// A new Transfer/Check works on what's ticked, so it always goes to the tab
// you're looking at. Retry / "import missing" carry their own email list and
// prefer the tab that ran the last job (it's signed in to the right account),
// falling back to the active tab.
async function sendToGmail(msg) {
  const usesSelection = msg.type === "transfer" || msg.type === "check";
  const targets = (usesSelection ? [tab?.id] : [status?.tabId, tab?.id])
    .filter((v, i, a) => v && a.indexOf(v) === i);
  for (const id of targets) {
    try {
      const res = await chrome.tabs.sendMessage(id, msg);
      if (res?.started || res?.error) return res;
    } catch {
      // tab closed or not Gmail: try the next one
    }
  }
  return { started: false, error: `Open Gmail (${status?.account || "the same account"}) in this window first.` };
}

function showNote(text) {
  $("note").textContent = text || "";
  $("note").hidden = !text;
}

// ---------- rendering ----------

function render() {
  const running = status?.state === "running";
  const gmail = page?.kind === "gmail";
  $("open-gmail").hidden = page?.kind !== "no-gmail";
  $("reload-gmail").hidden = page?.kind !== "stale";
  $("actions").hidden = !gmail;

  let main = "";
  let sub = "";
  let canRun = false;
  if (!page) {
    main = "Checking Gmail…";
  } else if (page.kind === "no-gmail") {
    main = "Open Gmail to transfer emails";
    sub = "Then tick emails, or open a conversation.";
  } else if (page.kind === "stale") {
    main = "This Gmail tab needs a reload";
    sub = "It was open before the extension was installed or updated.";
  } else if (page.view === "conversation") {
    main = "This conversation";
    sub = page.subject || "All messages in it are included.";
    canRun = true;
  } else if (page.selectedThreads) {
    main = page.selectedThreads === page.selectedEmails
      ? plural(page.selectedEmails, "email")
      : `${plural(page.selectedThreads, "conversation")} · ${plural(page.selectedEmails, "email")}`;
    sub = "selected in Gmail";
    canRun = true;
  } else {
    main = "Nothing selected";
    sub = "Tick emails in Gmail, or open a conversation.";
  }
  $("sel-main").textContent = main;
  $("sel-sub").textContent = sub;
  $("account").textContent = page?.account || "";

  const busy = running || page?.busy;
  const importMode = mode === "transfer";
  $("run-options").hidden = !importMode;
  $("check").hidden = !importMode;
  $("transfer").disabled = !canRun || busy;
  $("check").disabled = !canRun || busy;
  $("transfer").textContent = busy && status?.kind !== "check"
    ? "Working…"
    : importMode ? "Transfer to Thunderbird" : "Save as .eml files";
  $("check").textContent = busy && status?.kind === "check" ? "Checking…" : "Check what's already in Thunderbird";

  renderProgress();
  renderMissing();
  renderFailures();
}

function renderProgress() {
  const box = $("progress");
  // Show the current run, or the last one if it finished in the last 10 min.
  if (!status || (status.state !== "running" && Date.now() - status.updatedAt > 10 * 60_000)) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.classList.toggle("done", status.state === "done");
  box.classList.toggle("error", status.state === "error");

  const isCheck = status.kind === "check";
  $("step-3").textContent = isCheck ? "Compare" : "Import";
  const order = ["collect", "fetch", "import"];
  const at = status.phase === "done" ? 3 : Math.max(0, order.indexOf(status.phase));
  for (const li of box.querySelectorAll(".steps li")) {
    const i = order.indexOf(li.dataset.step);
    li.classList.toggle("done", i < at);
    li.classList.toggle("active", i === at && status.state === "running");
  }

  const total = status.total || 0;
  const fetched = status.fetched || 0;
  const processed = status.processed || 0;
  let pct = 0;
  if (status.state !== "running") pct = 100;
  else if (total) pct = isCheck ? (fetched / total) * 95 : ((fetched + processed) / (2 * total)) * 100;
  $("bar-fill").style.width = `${pct}%`;

  const counts = $("counts");
  counts.textContent = "";
  const span = (t) => {
    const s = document.createElement("span");
    s.textContent = t;
    counts.appendChild(s);
  };
  if (total) {
    span(`${isCheck ? "Read" : "Fetched"} ${fetched} / ${total}`);
    if (!isCheck) span(status.phase === "done" ? `Imported ${status.imported || 0}` : `Imported ${processed} / ${total}`);
  }
  $("status-text").textContent = status.text || "";
}

function emailItem(item, detail) {
  const li = document.createElement("li");
  const row = document.createElement("div");
  row.className = "fail-row";
  const subject = document.createElement("span");
  subject.className = "fail-subject";
  subject.textContent = item.subject || "(no subject)";
  subject.title = item.subject || "";
  const link = document.createElement("a");
  // Open the conversation (its id always works; a message id may not).
  const hex = item.thread || BigInt(item.id).toString(16);
  link.href = `https://mail.google.com${status.accountPath || "/mail/u/0/"}#all/${hex}`;
  link.target = "_blank";
  link.textContent = "Open";
  link.title = "Open in Gmail";
  row.append(subject, link);
  li.appendChild(row);
  if (detail) {
    const d = document.createElement("div");
    d.className = "fail-error";
    d.textContent = detail;
    li.appendChild(d);
  }
  return li;
}

// After a check: the emails Thunderbird doesn't have yet.
function renderMissing() {
  const missing = status?.kind === "check" && status.state !== "running" ? status.missing || [] : [];
  $("missing").hidden = !missing.length;
  if (!missing.length) return;
  $("missing-title").textContent = `${plural(missing.length, "email")} not in Thunderbird`;
  $("import-missing").textContent = `Import ${missing.length} missing`;
  $("import-missing").disabled = page?.busy;
  const list = $("missing-list");
  list.textContent = "";
  for (const m of missing) list.appendChild(emailItem(m));
}

// Emails that failed (Gmail, Thunderbird or double-check), with retry.
function renderFailures() {
  const failures = status?.failures || [];
  $("failures").hidden = !failures.length;
  if (!failures.length) return;
  $("fail-title").textContent = `${plural(failures.length, "email")} failed`;
  const running = status.state === "running";
  $("retry").disabled = running;
  $("retry").textContent = running ? "Wait…" : "Retry failed";
  const list = $("fail-list");
  list.textContent = "";
  for (const f of failures) list.appendChild(emailItem(f, f.error));
}

// ---------- actions ----------

async function start(msg) {
  showNote("");
  $("transfer").disabled = $("check").disabled = true;
  const res = await sendToGmail(msg);
  if (!res.started && res.error) showNote(res.error);
}

$("transfer").addEventListener("click", () => start({ type: "transfer" }));
$("check").addEventListener("click", () => start({ type: "check" }));

const itemsOf = (list) => list.map(({ id, subject, thread, count }) => ({ id, subject, thread, count }));
$("retry").addEventListener("click", () =>
  start({ type: "transfer-items", items: itemsOf(status.failures), account: status.account }));
$("import-missing").addEventListener("click", () =>
  start({ type: "transfer-items", items: itemsOf(status.missing), account: status.account }));

$("open-gmail").addEventListener("click", () => {
  chrome.tabs.create({ url: "https://mail.google.com/" });
  window.close();
});

$("reload-gmail").addEventListener("click", async () => {
  await chrome.tabs.reload(tab.id);
  page = null;
  render();
  setTimeout(readPage, 2500);
});

// ---------- settings ----------

async function loadSettings() {
  const s = await chrome.storage.sync.get(DEFAULTS);
  mode = s.mode;
  $("folder").value = s.folder;
  document.querySelector(`input[name=mode][value=${s.mode}]`).checked = true;
  $("opt-verify").checked = s.verify;
  $("opt-trash").checked = s.trashAfter;
  render();

  const res = await chrome.runtime.sendMessage({ type: "ping" });
  $("helper").textContent = res?.ok
    ? "✓ Helper installed: Thunderbird transfers are available."
    : "Helper not found: run install.ps1. Until then, emails are saved to Downloads.";
}

for (const r of document.querySelectorAll("input[name=mode]")) {
  r.addEventListener("change", () => {
    mode = r.value;
    chrome.storage.sync.set({ mode });
    render();
  });
}
$("folder").addEventListener("change", () => chrome.storage.sync.set({ folder: $("folder").value.trim() }));
$("opt-verify").addEventListener("change", (e) => chrome.storage.sync.set({ verify: e.target.checked }));
$("opt-trash").addEventListener("change", (e) => chrome.storage.sync.set({ trashAfter: e.target.checked }));

// ---------- start ----------

chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.status) {
    status = changes.status.newValue;
    render();
  }
});

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  ({ status } = await chrome.storage.session.get("status"));
  // A job whose Gmail tab was closed or reloaded never reports "done": after
  // 3 quiet minutes, stop showing it as running so the buttons work again.
  // Only if the job's tab really isn't working any more (a single large email
  // can take minutes without a progress update).
  const jobAlive = status?.state === "running" && status.tabId
    ? await chrome.tabs.sendMessage(status.tabId, { type: "get-state" }).then((s) => !!s?.busy, () => false)
    : false;
  if (status?.state === "running" && !jobAlive && Date.now() - (status.updatedAt || 0) > 180_000) {
    status = { ...status, state: "error", phase: "done",
      text: "The last run was interrupted (the Gmail tab was closed or reloaded). Emails already queued still import." };
    await chrome.storage.session.set({ status });
  }
  // Seeing a finished result clears the tick/! on the icon.
  if (status && status.state !== "running") chrome.action.setBadgeText({ text: "" });
  await loadSettings();
  await readPage();
  // Selection can change while the popup is open.
  setInterval(readPage, 1000);
})();
