// Service worker. Receives raw emails (base64) from the Gmail tab and either
//  - hands them to the native helper, which queues them for the Thunderbird
//    add-on and starts Thunderbird ("transfer" mode), or
//  - saves them as .eml files in Downloads (fallback when the helper is not
//    installed, or when "download only" is chosen in Options).

const HOST = "com.g2t.host";
const DEFAULTS = { folder: "Gmail to Thunderbird", mode: "transfer" };

function cleanSegment(s, max = 120) {
  return (s || "")
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, max) || "message";
}

function native(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(HOST, msg, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!res?.ok) return reject(new Error(res?.error || "helper error"));
      resolve(res);
    });
  });
}

async function download(name, base64) {
  const { folder } = await chrome.storage.sync.get(DEFAULTS);
  const sub = (folder || "")
    .split(/[\\/]+/)
    .map((p) => cleanSegment(p, 60))
    .filter((p) => p && p !== "message")
    .join("/");
  const file = cleanSegment(name) + ".eml";
  // Firefox's downloads API refuses data: URLs but has blob URLs (its
  // background is a page); Chrome's service worker has no createObjectURL.
  let url = "data:message/rfc822;base64," + base64;
  let blobUrl = "";
  if (typeof URL.createObjectURL === "function") {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    url = blobUrl = URL.createObjectURL(new Blob([bytes], { type: "message/rfc822" }));
  }
  try {
    await chrome.downloads.download({
      url,
      filename: sub ? `${sub}/${file}` : file,
      conflictAction: "uniquify",
      saveAs: false,
    });
  } finally {
    if (blobUrl) setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  }
  return file;
}

const handlers = {
  // One email. Returns {mode, name}.
  async "queue-eml"({ name, base64, account, batch }) {
    const { mode } = await chrome.storage.sync.get(DEFAULTS);
    if (mode === "transfer") {
      try {
        const res = await native({ cmd: "save", name, base64, account, batch });
        return { mode: "transfer", name: res.name };
      } catch (e) {
        // Chrome: "Specified native messaging host not found"; Firefox: "No such native application".
        if (!/native messaging host not found|no such native application|not found|forbidden/i.test(e.message)) throw e;
        // Helper not installed: fall back to a plain download.
      }
    }
    return { mode: "download", name: await download(name, base64) };
  },

  // Firefox-based browsers only (see gmailFetch in content.js): fetch a Gmail
  // URL with the user's session from here and return it as text or base64.
  async "gmail-fetch"({ url, binary }) {
    if (!String(url).startsWith("https://mail.google.com/")) throw new Error("not a Gmail URL");
    const res = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(230_000) });
    if (!res.ok) return { good: false, status: res.status };
    // Without the Gmail session, Google redirects to its sign-in page.
    if (!res.url.startsWith("https://mail.google.com/")) return { good: false, status: `redirected to ${new URL(res.url).host}` };
    if (!binary) return { good: true, status: res.status, text: await res.text() };
    const bytes = new Uint8Array(await res.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { good: true, status: res.status, base64: btoa(bin) };
  },

  async launch() {
    await native({ cmd: "launch" });
    return {};
  },

  async pending({ names }) {
    return native({ cmd: "pending", names });
  },

  // Is the helper installed? (shown in the popup's settings)
  async ping() {
    return native({ cmd: "ping" });
  },

  // Queue-folder file operations used for batches and checks.
  async host({ cmd, args }) {
    const allowed = ["list", "readText", "writeText", "remove", "removeDir"];
    if (!allowed.includes(cmd)) throw new Error(`helper command not allowed: ${cmd}`);
    return native({ cmd, ...args });
  },
};

// ---------- progress: kept for the popup, shown on the toolbar icon ----------

async function setStatus(status, tabId) {
  await chrome.storage.session.set({ status: { ...status, tabId } });
  const { state, phase, total = 0, fetched = 0, processed = 0 } = status;
  let text = "";
  let color = "#0b57d0";
  if (state === "running") {
    // One overall figure: fetching is the first half, importing the second.
    const pct = total ? Math.min(99, Math.floor(((fetched + processed) / (2 * total)) * 100)) : 0;
    text = phase === "collect" || !total ? "…" : `${pct}%`;
  } else if (state === "done") {
    text = "✓";
    color = "#188038";
  } else if (state === "error") {
    text = "!";
    color = "#b3261e";
  }
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
  if (state === "done") {
    // Clear the tick after a while; errors stay until the popup is opened.
    setTimeout(async () => {
      const { status: s } = await chrome.storage.session.get("status");
      if (s?.state === "done" && s.updatedAt === status.updatedAt) chrome.action.setBadgeText({ text: "" });
    }, 60_000);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "status") {
    setStatus(msg.status, sender.tab?.id);
    return;
  }
  const fn = handlers[msg?.type];
  if (!fn) return;
  fn(msg).then(
    (r) => sendResponse({ ok: true, ...r }),
    (e) => sendResponse({ ok: false, error: String(e?.message || e) })
  );
  return true;
});

// Keyboard shortcut: start a transfer without opening the popup.
async function trigger(tab) {
  if (!tab?.id || !tab.url?.startsWith("https://mail.google.com/")) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "transfer" });
  } catch {
    // Gmail tab opened before the extension was installed: needs a reload.
  }
}

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== "transfer") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  trigger(tab);
});
