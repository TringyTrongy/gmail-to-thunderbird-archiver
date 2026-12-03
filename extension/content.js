// Runs inside Gmail, but draws nothing on the page. The toolbar popup asks it
// what is selected ("get-state") and tells it to start ("transfer"); progress
// is sent back to the service worker ("status").
// Each email is fetched through Gmail's own "Download original", so
// Thunderbird receives the exact message with headers and attachments.

(() => {
  // ---------- Gmail ids ----------

  function accountPath() {
    const m = location.pathname.match(/\/mail\/u\/(\d+)/);
    return `/mail/u/${m ? m[1] : 0}/`;
  }

  // Gmail stores ids as hex in data-legacy-*-id and as decimal in
  // data-*-id="#msg-f:123" / "#thread-f:123". We need the decimal form.
  function decId(el, kind /* "message" | "thread" */) {
    const legacy = el.getAttribute(`data-legacy-${kind}-id`);
    if (legacy && /^[0-9a-f]+$/i.test(legacy)) return BigInt("0x" + legacy).toString();
    const v = el.getAttribute(`data-${kind}-id`);
    const m = v && v.match(/-f:(\d+)/);
    return m ? m[1] : null;
  }

  const visible = (el) => !!(el && el.offsetParent !== null);

  // Which Gmail account is this tab signed in to? Gmail puts the address in
  // the tab title ("Inbox - me@gmail.com - Gmail") and in the account button.
  function gmailAccount() {
    const re = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
    // The account is the LAST address in the title; a subject can contain others.
    const inTitle = document.title.match(new RegExp(re.source, "gi"));
    if (inTitle) return inTitle[inTitle.length - 1].toLowerCase();
    for (const el of document.querySelectorAll('a[aria-label*="@"], [data-email]')) {
      const m = (el.getAttribute("data-email") || el.getAttribute("aria-label")).match(re);
      if (m) return m[0].toLowerCase();
    }
    return "";
  }

  // ---------- fetching the original message ----------

  function toBase64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  function looksLikeEmail(bytes) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2000));
    return /^[\x21-\x39\x3b-\x7e]+:/m.test(head) && !/^\s*<(!doctype|html)/i.test(head);
  }

  // Gmail's per-account key ("ik"), required by "Show original" (404 without
  // it). It is the 10th entry of the GLOBALS array in an inline page script.
  let ikCache = "";
  function gmailIk() {
    if (ikCache) return ikCache;
    for (const s of document.scripts) {
      const m = s.textContent.match(/GLOBALS\s*=\s*\[(?:[^,]*,){9}\s*"([0-9a-f]{6,})"/);
      if (m) return (ikCache = m[1]);
    }
    return "";
  }

  function decodeEntities(s) {
    return s
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
  }

  // A request to Gmail with the user's session. Returns {ok, status, text, bytes}.
  //
  // Chrome: the content script's own fetch behaves like the page's.
  //
  // Firefox-based browsers (served from moz-extension://): the content
  // script's fetch isn't treated as the page by Gmail, and page objects can't
  // be used directly ("Permission denied to access property"). So:
  //  1. the background page fetches it (plain extension request), else
  //  2. the page's own XMLHttpRequest, reached through an Xray wrapper (the
  //     supported way: only strings cross over; binary is read as a
  //     "x-user-defined" string, one char per byte).
  // Both have a time limit, and errors say what each route got.
  const IS_GECKO = chrome.runtime.getURL("").startsWith("moz-extension:");
  // Generous: a 40 MB email over a slow link takes a while.
  const TIMEOUT = 240_000;

  function bytesFromBase64(b64) {
    const bin = atob(b64 || "");
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function withTimeout(promise, what) {
    let t;
    return Promise.race([
      promise,
      new Promise((_, reject) => (t = setTimeout(() => reject(new Error(`${what} timed out`)), TIMEOUT))),
    ]).finally(() => clearTimeout(t));
  }

  function pageXHRClass() {
    try {
      const raw = typeof content !== "undefined" && content?.XMLHttpRequest
        ? content.XMLHttpRequest
        : window.wrappedJSObject?.XMLHttpRequest;
      // eslint-disable-next-line no-undef
      return raw && typeof XPCNativeWrapper === "function" ? XPCNativeWrapper(raw) : null;
    } catch {
      return null;
    }
  }

  async function gmailFetch(url, binary = false) {
    if (!IS_GECKO) return chromeFetch(url, binary);
    const notes = [];
    try {
      const r = await withTimeout(send({ type: "gmail-fetch", url: String(url), binary }), "background request");
      if (!r?.ok) throw new Error(r?.error || "no answer");
      // A "Show original" page without its download link or source means the
      // background used another Google session (e.g. a container tab):
      // fall back to the page's own request, which uses the tab's session.
      const usable = binary || /view=att|raw_message_text/.test(r.text || "");
      if (r.good && usable) {
        return {
          ok: true, status: r.status, text: r.text || "",
          bytes: binary ? bytesFromBase64(r.base64) : null,
        };
      }
      notes.push(r.good ? "background got a page without the email" : `background got HTTP ${r.status}`);
    } catch (e) {
      notes.push(`background: ${e.message}`);
    }
    try {
      const res = await withTimeout(pageXHR(url, binary), "page request");
      if (res.ok) return res;
      notes.push(`page got HTTP ${res.status}`);
    } catch (e) {
      notes.push(`page: ${e.message}`);
    }
    throw new Error(notes.join("; "));
  }

  async function chromeFetch(url, binary) {
    const res = await fetch(String(url), { credentials: "include" });
    return {
      ok: res.ok,
      status: res.status,
      text: res.ok && !binary ? await res.text() : "",
      bytes: res.ok && binary ? new Uint8Array(await res.arrayBuffer()) : null,
    };
  }

  function pageXHR(url, binary) {
    const XHR = pageXHRClass();
    if (!XHR) return Promise.reject(new Error("page XMLHttpRequest not available"));
    return new Promise((resolve, reject) => {
      const xhr = new XHR();
      xhr.open("GET", String(url));
      xhr.withCredentials = true;
      xhr.timeout = TIMEOUT;
      if (binary) xhr.overrideMimeType("text/plain; charset=x-user-defined");
      xhr.onload = () => {
        try {
          const status = Number(xhr.status);
          const ok = status >= 200 && status < 300;
          const raw = ok ? String(xhr.responseText) : "";
          let bytes = null;
          if (ok && binary) {
            bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
          }
          resolve({ ok, status, text: binary ? "" : raw, bytes });
        } catch (e) {
          reject(e);
        }
      };
      xhr.onerror = () => reject(new Error("network error"));
      xhr.ontimeout = () => reject(new Error("timed out"));
      xhr.send();
    });
  }

  // Gmail enforces Trusted Types, so DOMParser is off limits: the "Show
  // original" page is read with plain text matching instead.
  async function fetchRaw(id) {
    const ik = gmailIk();
    const omUrl = new URL(`${accountPath()}?${ik ? `ik=${ik}&` : ""}view=om&permmsgid=msg-f:${id}`, location.origin);
    const res = await gmailFetch(omUrl);
    if (!res.ok) throw new Error(`Gmail returned ${res.status} for "Show original"`);
    const html = res.text;

    // Preferred: the "Download original" link gives the exact bytes.
    const href = [...html.matchAll(/href="([^"]+)"/g)]
      .map((m) => decodeEntities(m[1]))
      .find((h) => /view=att/.test(h) && /disp=comp/.test(h));
    let dlNote = "no download link on the page";
    if (href) {
      const dl = await gmailFetch(new URL(href, omUrl), true);
      if (dl.ok) {
        const bytes = dl.bytes;
        if (looksLikeEmail(bytes)) return bytes;
        dlNote = `download returned ${bytes.length} bytes that are not an email`;
      } else {
        dlNote = `download returned ${dl.status}`;
      }
    }
    // Fallback: the source shown on the page itself.
    const pre = html.match(/<pre[^>]*raw_message_text[^>]*>([\s\S]*?)<\/pre>/i);
    if (pre && pre[1].trim()) {
      return new TextEncoder().encode(decodeEntities(pre[1]).replace(/\r?\n/g, "\r\n"));
    }
    if (!href && html.length < 2000) {
      throw new Error("Gmail has no message with this ID (it may be a draft's ID). " +
        "Open the conversation and transfer it from there.");
    }
    const title = (html.match(/<title>([^<]*)<\/title>/i)?.[1] || "").trim();
    throw new Error(`Gmail did not give the original (${dlNote}` +
      `${title ? `; page: "${decodeEntities(title).slice(0, 60)}"` : ""}).`);
  }

  // Gmail sometimes refuses briefly when many messages are fetched in a row,
  // so try each one up to 3 times, pausing a little longer each time.
  async function fetchRawWithRetry(id) {
    let lastError;
    for (const wait of [0, 2000, 5000]) {
      if (wait) await sleep(wait);
      try {
        return await fetchRaw(id);
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(test, timeout = 8000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = test();
      if (v) return v;
      await sleep(200);
    }
    return test();
  }

  // Collapsed messages in a conversation carry no id until expanded, so press
  // Gmail's own "Expand all" and wait for the messages to load.
  // Measured on a 59-message thread: the button appears ~0.2 s after the first
  // message, and the rest arrive in one go after 2-3 s of no visible change.
  async function expandAll(expected = 0) {
    if (expected && openMessageEls().length >= expected) return;
    const findBtn = () => [...document.querySelectorAll("button[aria-label], [role=button][aria-label]")]
      .find((b) => visible(b) && /expand all/i.test(b.getAttribute("aria-label")));
    const btn = await waitFor(findBtn, 4000);
    if (!btn) return; // single-message conversations have no such button
    const before = openMessageEls().length;
    if (expected && before >= expected) return;
    for (const t of ["mousedown", "mouseup", "click"]) btn.dispatchEvent(new MouseEvent(t, { bubbles: true }));

    const start = Date.now();
    let last = before;
    let changedAt = 0;
    while (Date.now() - start < 30000) {
      await sleep(200);
      const n = openMessageEls().length;
      if (expected && n >= expected) return;
      if (n !== last) {
        last = n;
        changedAt = Date.now();
      }
      // Without a known count: done once messages arrived and then 3 s of calm,
      // or if nothing at all happened for 10 s.
      if (!expected && changedAt && Date.now() - changedAt > 3000) return;
      if (!changedAt && Date.now() - start > 10000) return;
      // With a known count (drafts can make it overshoot): allow 4 s of calm.
      if (expected && changedAt && Date.now() - changedAt > 4000) return;
    }
  }

  // A ticked conversation with 3+ messages: open it, expand it, read the ids,
  // then go back to where we were.
  async function idsByOpening(threadHex, count) {
    const back = location.hash;
    const base = "#all";
    // Gmail rewrites the URL to a different token once the thread opens, so
    // check the subject heading, which carries the thread's legacy id.
    const isOpen = () => openMessageEls().length > 0 &&
      [...document.querySelectorAll(`h2[data-legacy-thread-id="${threadHex}"]`)].some(visible);
    // Clicking the row opens every thread; "#inbox/<id>" URLs silently fail
    // for some threads, so they are only the fallback.
    const row = await waitFor(() => [...document.querySelectorAll("tr.zA")].find((tr) =>
      visible(tr) && tr.querySelector(`[data-legacy-thread-id="${threadHex}"]`)), 3000);
    let ok = false;
    if (row) {
      const target = row.querySelector("td.xY.a4W, td.a4W") || row;
      for (const t of ["mousedown", "mouseup", "click"]) {
        target.dispatchEvent(new MouseEvent(t, { bubbles: true, view: window }));
      }
      ok = await waitFor(isOpen, 6000);
    }
    if (!ok) {
      location.hash = `${base}/${threadHex}`;
      ok = await waitFor(isOpen, 6000);
    }
    let ids = [];
    if (ok) {
      await expandAll(count);
      ids = openMessageEls().map((el) => decId(el, "message"));
    }
    location.hash = back;
    await waitFor(() => !openMessageEls().length, 4000);
    return ids;
  }

  // ---------- file names ----------

  function decodeWords(s) {
    s = s.replace(/(=\?[^?]+\?[bq]\?[^?]*\?=)\s+(?==\?)/gi, "$1");
    return s.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, cs, enc, txt) => {
      try {
        let bytes;
        if (enc.toLowerCase() === "b") {
          bytes = Uint8Array.from(atob(txt), (c) => c.charCodeAt(0));
        } else {
          const t = txt.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_, h) =>
            String.fromCharCode(parseInt(h, 16)));
          bytes = Uint8Array.from(t, (c) => c.charCodeAt(0));
        }
        return new TextDecoder(cs).decode(bytes);
      } catch {
        return txt;
      }
    });
  }

  function header(bytes, name) {
    const text = new TextDecoder("latin1").decode(bytes.subarray(0, 64 * 1024));
    const headers = text.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
    const m = headers.match(new RegExp(`^${name}:[ \\t]*(.*)$`, "im"));
    return m ? decodeWords(m[1].trim()) : "";
  }

  function fileName(bytes) {
    const subject = header(bytes, "Subject") || "(no subject)";
    const d = new Date(header(bytes, "Date"));
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = isNaN(d)
      ? "undated"
      : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
    return `${stamp} - ${subject}`;
  }

  // ---------- what to transfer ----------

  function openMessageEls() {
    const seen = new Set();
    return [...document.querySelectorAll("div.adn[data-message-id], div.adn[data-legacy-message-id]")]
      .filter(visible)
      .filter((el) => {
        const id = decId(el, "message");
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
  }

  function selectedRows() {
    return [...document.querySelectorAll("tr.zA")].filter(
      (tr) => visible(tr) && (tr.classList.contains("x7") ||
        tr.querySelector('[role="checkbox"][aria-checked="true"]'))
    );
  }

  function rowThread(tr) {
    const el = tr.querySelector("[data-legacy-thread-id], [data-thread-id]");
    if (!el) return null;
    const id = decId(el, "thread");
    if (!id) return null;
    const hex = el.getAttribute("data-legacy-thread-id") || BigInt(id).toString(16);
    const lastHex = el.getAttribute("data-legacy-last-non-draft-message-id") ||
      el.getAttribute("data-legacy-last-message-id");
    const last = lastHex && /^[0-9a-f]+$/i.test(lastHex) ? BigInt("0x" + lastHex).toString() : id;
    // Gmail shows a small count next to the sender when a thread has >1 message.
    const count = parseInt(tr.querySelector(".bx0")?.textContent || "1", 10) || 1;
    const subject = tr.querySelector(".bog")?.textContent?.trim() || "(no subject)";
    return { id, hex, last, count, subject };
  }

  // ---------- progress reporting ----------
  // Nothing is drawn on the Gmail page. Progress goes to the service worker,
  // which keeps it for the toolbar popup and shows a counter on the icon.

  let status = null;

  function report(patch) {
    status = { ...status, ...patch, updatedAt: Date.now() };
    chrome.runtime.sendMessage({ type: "status", status }).catch(() => {});
  }

  // ---------- what is selected (for the popup) ----------

  // Ticked rows win over a conversation shown in the reading pane.
  const conversationMode = () => !selectedRows().length && openMessageEls().length > 0;

  function pageState() {
    const open = conversationMode() ? openMessageEls().length : 0;
    const threads = open ? [] : selectedRows().map(rowThread).filter(Boolean);
    let subject = "";
    if (open) subject = [...document.querySelectorAll("h2.hP")].find(visible)?.textContent?.trim() || "";
    return {
      account: gmailAccount(),
      view: open ? "conversation" : "list",
      openMessages: open,
      // A collapsed conversation shows only some messages; Gmail's count
      // isn't on the page then, so the popup says "all messages".
      subject,
      selectedThreads: threads.length,
      selectedEmails: threads.reduce((n, t) => n + t.count, 0),
      busy,
    };
  }

  // ---------- collecting ids ----------

  // Returns [{id, subject, thread}], one per email; `thread` is the
  // conversation's legacy hex id (used to trash whole conversations later).
  async function collectItems() {
    const items = [];
    const add = (ids, subject, thread, count = 0) => {
      for (const id of ids) if (id && !items.some((x) => x.id === id)) items.push({ id, subject, thread, count });
    };
    if (conversationMode()) {
      report({ phase: "collect", text: "Expanding the conversation…" });
      await expandAll();
      const h2 = [...document.querySelectorAll("h2.hP")].find(visible);
      add(openMessageEls().map((el) => decId(el, "message")).filter(Boolean),
        h2?.textContent?.trim() || "(no subject)", h2?.getAttribute("data-legacy-thread-id") || "");
      return items;
    }
    const threads = selectedRows().map(rowThread).filter(Boolean);
    const long = threads.filter((t) => t.count > 1);
    let k = 0;
    report({ phase: "collect", text: `Reading ${threads.length} selected conversation${threads.length === 1 ? "" : "s"}…` });
    for (const t of threads) {
      if (t.count === 1) {
        // A single email: the row's "last non-draft message" id is that email.
        // (The thread id is NOT always a message id: for conversations you
        // started, it can be the id of the original draft, which has no source.)
        add([t.last], t.subject, t.hex, 1);
      } else {
        report({ text: `Expanding conversation ${++k} of ${long.length} (${t.count} messages)…` });
        const found = await idsByOpening(t.hex, t.count);
        if (found.length < t.count) {
          console.warn(`[g2t] conversation ${t.hex}: found ${found.length} of ${t.count} messages`);
        }
        add(found.length ? found : [t.last], t.subject, t.hex, t.count);
      }
    }
    return items;
  }

  // ---------- helpers ----------

  const send = (msg) => chrome.runtime.sendMessage(msg);
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  async function host(cmd, args) {
    const res = await send({ type: "host", cmd, args });
    if (!res?.ok) throw new Error(res?.error || `helper ${cmd} failed`);
    return res;
  }

  async function readJson(path) {
    const r = await host("readText", { path });
    return r.exists ? JSON.parse(r.text) : null;
  }

  async function launchThunderbird() {
    const res = await send({ type: "launch" });
    if (!res?.ok) throw new Error(`Could not start Thunderbird: ${res?.error}`);
  }

  const getOptions = () => chrome.storage.sync.get({ mode: "transfer", verify: false, trashAfter: false });

  // ---------- transfer ----------

  // givenItems: [{id, subject, thread}] (retry / "import missing"); otherwise
  // the current selection or open conversation is collected.
  async function transfer(givenItems) {
    const opts = await getOptions();
    const account = gmailAccount();
    status = null;
    report({
      kind: "transfer", state: "running", phase: "collect", text: "Starting…",
      account, accountPath: accountPath(), verifyOn: opts.verify && opts.mode === "transfer",
      total: 0, fetched: 0, processed: 0, imported: 0, duplicates: 0, failures: [],
      startedAt: Date.now(),
    });

    const items = givenItems?.length ? givenItems : await collectItems();
    if (!items.length) {
      report({ state: "error", phase: "done", text: "Nothing selected. Tick some emails or open a conversation first." });
      return;
    }

    // Everything from this click goes into one batch folder, so Thunderbird
    // knows when the whole transfer is finished (one notification).
    const batch = `b${Date.now()}`;
    const dir = account ? `${account}/${batch}` : batch;

    report({
      phase: "fetch", total: items.length,
      text: `Fetching ${plural(items.length, "email")} from Gmail…`,
    });
    const byName = new Map(); // queued file name -> item
    let downloaded = 0;
    const failures = []; // [{id, subject, thread, error}]
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      let step = "Gmail";
      try {
        const bytes = await fetchRawWithRetry(item.id);
        step = "Saving";
        const res = await send({
          type: "queue-eml", name: fileName(bytes), base64: toBase64(bytes), account, batch,
        });
        if (!res?.ok) throw new Error(res?.error || "save failed");
        if (res.mode === "transfer") byName.set(res.name.split("/").pop(), item);
        else downloaded++;
      } catch (e) {
        failures.push({ ...item, error: `${step}: ${e.message}` });
      }
      report({ fetched: i + 1, failures });
    }

    if (!byName.size) {
      report({
        state: downloaded && !failures.length ? "done" : "error", phase: "done", imported: downloaded,
        text: downloaded
          ? `Saved ${plural(downloaded, ".eml file")} to Downloads` + (failures.length ? `; ${failures.length} failed.` : ".")
          : `Nothing transferred: ${plural(failures.length, "email")} could not be fetched.`,
      });
      return;
    }

    // Tell Thunderbird no more emails are coming for this batch.
    await host("writeText", {
      path: `${dir}/_closed.json`,
      text: JSON.stringify({ total: byName.size, verify: opts.verify, fetchFailed: failures.length }),
    });
    report({ phase: "import", text: "Starting Thunderbird…" });
    await launchThunderbird();

    const summary = await waitForSummary(dir, byName.size);
    if (!summary) {
      report({
        state: "error", phase: "done",
        text: "Thunderbird hasn't finished. The emails stay queued and import as soon as " +
          "Thunderbird is running with the add-on.",
      });
      return;
    }

    // Per-email outcome -> failures list (Thunderbird failures and
    // double-check problems are retryable like Gmail ones).
    const ok = new Set();
    for (const r of summary.results) {
      const item = byName.get(r.name);
      if (!item) continue;
      if (r.result === "failed") failures.push({ ...item, error: `Thunderbird: ${r.error}` });
      else ok.add(item.id);
    }
    for (const p of summary.verify?.problems || []) {
      const item = byName.get(p.name);
      if (!item) continue;
      ok.delete(item.id);
      failures.push({ ...item, error: `Double-check: ${p.reason}` });
    }

    let trashed = null;
    if (opts.trashAfter) trashed = await trashConfirmed(items, ok);

    // Leave nothing behind in the queue.
    await host("removeDir", { path: dir }).catch(() => {});

    const parts = [`${summary.imported} imported`];
    if (summary.duplicates) parts.push(`${summary.duplicates} were already there`);
    if (failures.length) parts.push(`${failures.length} failed`);
    let text = parts.join(", ") + ".";
    if (summary.verify) {
      text += summary.verify.problems.length
        ? ` Double-check found ${plural(summary.verify.problems.length, "problem")}.`
        : ` Double-check: all ${summary.verify.checked} confirmed in Thunderbird.`;
    }
    if (trashed) {
      const why = Object.entries(trashed.reasons || {}).map(([r, n]) => `${n}: ${r}`).join("; ");
      text += ` Moved ${plural(trashed.done, "conversation")} to Gmail Trash` +
        (trashed.kept ? `, kept ${trashed.kept} in Gmail (${why}).` : ".");
    }
    report({
      state: failures.length ? "error" : "done", phase: "done",
      processed: byName.size, imported: summary.imported, duplicates: summary.duplicates,
      verify: summary.verify ? { checked: summary.verify.checked, ok: summary.verify.ok } : null,
      folders: summary.folders, failures, trashed, text,
    });
  }

  // Wait for Thunderbird's _summary.json; show per-email progress meanwhile.
  async function waitForSummary(dir, total) {
    let lastCount = -1;
    let lastProgress = Date.now();
    while (Date.now() - lastProgress < 90_000) {
      const summary = await readJson(`${dir}/_summary.json`).catch(() => null);
      if (summary) return summary;
      const { files } = await host("list", { under: dir }).catch(() => ({ files: [] }));
      const processed = files.filter((f) => f.path.endsWith(".eml.result.json")).length;
      if (processed !== lastCount) {
        lastCount = processed;
        lastProgress = Date.now();
      }
      report({
        processed,
        text: processed < total ? "Importing into Thunderbird…" : "Finishing up in Thunderbird…",
      });
      await sleep(1500);
    }
    return null;
  }

  // ---------- moving to Gmail Trash ----------

  // Gmail marks its Delete action with act="10" (any UI language). In an open
  // conversation the one in the main toolbar (gh="mtb") deletes it.
  function deleteButton() {
    const all = [...document.querySelectorAll('[act="10"]')].filter((b) => visible(b) && !b.closest("tr.zA"));
    return all.find((b) => b.closest('[gh="mtb"]')) || all[0];
  }

  // Untick every row first: with ticked rows (and in split-pane view) Gmail's
  // Delete acts on the ticked rows, not on the one open conversation.
  async function clearSelection() {
    for (const tr of selectedRows()) {
      const box = tr.querySelector('[role="checkbox"]');
      if (box) for (const t of ["mousedown", "mouseup", "click"]) box.dispatchEvent(new MouseEvent(t, { bubbles: true }));
    }
    return !!(await waitFor(() => !selectedRows().length, 3000));
  }

  // Trash only conversations whose every email is confirmed in Thunderbird.
  async function trashConfirmed(items, okIds) {
    const threads = new Map();
    for (const it of items) {
      if (!it.thread) continue;
      if (!threads.has(it.thread)) threads.set(it.thread, []);
      threads.get(it.thread).push(it);
    }
    let done = 0;
    let kept = 0;
    let i = 0;
    const reasons = {}; // why conversations were kept -> how many
    const keep = (why) => {
      kept++;
      reasons[why] = (reasons[why] || 0) + 1;
    };
    const eligible = [...threads.values()].some((list) => list.every((it) => okIds.has(it.id)));
    // Only touch the user's ticks if something can actually be trashed.
    if (!eligible) return { done: 0, kept: threads.size, reasons: { "not all confirmed": threads.size } };
    if (!(await clearSelection())) {
      return { done: 0, kept: threads.size, reasons: { "couldn't untick the selected rows": threads.size } };
    }
    const home = location.hash;
    for (const [hex, list] of threads) {
      if (!list.every((it) => okIds.has(it.id))) {
        keep("not all confirmed");
        continue;
      }
      report({ text: `Moving to Gmail Trash… ${++i}` });
      const expected = Math.max(...list.map((it) => it.count || 0));
      // Start each one from the list the user was on (Gmail may have moved on
      // to the next conversation after the previous delete).
      if (location.hash !== home) {
        location.hash = home;
        await waitFor(() => !openMessageEls().length, 4000);
      }
      const why = await trashThread(hex, okIds, expected);
      if (!why) done++;
      else keep(why);
    }
    if (location.hash !== home) location.hash = home;
    return { done, kept, reasons };
  }

  // Opens the conversation, expands it and checks that EVERY message in it is
  // confirmed in Thunderbird (so a partly read thread, or a reply that arrived
  // meanwhile, is never trashed). Then deletes it.
  async function trashThread(hex, okIds, expected) {
    const back = location.hash;
    const isOpen = () => [...document.querySelectorAll(`h2[data-legacy-thread-id="${hex}"]`)].some(visible);
    if (!isOpen()) {
      const row = await waitFor(() => [...document.querySelectorAll("tr.zA")].find((tr) =>
        visible(tr) && tr.querySelector(`[data-legacy-thread-id="${hex}"]`)), 3000);
      if (!row) return "conversation not found in the list";
      const target = row.querySelector("td.xY.a4W, td.a4W") || row;
      clickLikeUser(target);
      if (!(await waitFor(isOpen, 6000))) return "conversation didn't open";
    }
    // The newest message is always shown expanded, so a reply that arrived
    // meanwhile has an id here that isn't confirmed, and the thread is kept.
    await expandAll(expected);
    const ids = openMessageEls().map((el) => decId(el, "message")).filter(Boolean);
    // Never trash while some messages may still be collapsed: their ids
    // can't be seen, so they can't be confirmed.
    const stillCollapsed = [...document.querySelectorAll("button[aria-label], [role=button][aria-label]")]
      .some((b) => visible(b) && /expand all/i.test(b.getAttribute("aria-label")));
    let why = "";
    if (!ids.length) why = "couldn't read the conversation's messages";
    else if (stillCollapsed || ids.length < expected) why = "some messages stayed collapsed";
    else if (!ids.every((id) => okIds.has(id))) why = "it has messages that weren't transferred";
    else if (selectedRows().length) why = "other rows were still ticked";
    const btn = !why && (await waitFor(deleteButton, 3000));
    if (!why && !btn) why = "Gmail's Delete button wasn't found";
    if (why) {
      location.hash = back;
      await waitFor(() => !isOpen(), 4000);
      return why;
    }
    clickLikeUser(btn, false);
    // Gmail returns to the list once the conversation is trashed.
    return (await waitFor(() => !isOpen(), 6000)) ? "" : "Gmail didn't delete it";
  }

  // mousedown/mouseup/click as Gmail expects. Passing `view` makes Gmail's row
  // handlers happy in Chrome; if a browser refuses it (wrapped window objects
  // in Firefox-based browsers), send the events without it.
  function clickLikeUser(el, withView = true) {
    for (const t of ["mousedown", "mouseup", "click"]) {
      let ev;
      try {
        ev = new MouseEvent(t, withView ? { bubbles: true, cancelable: true, view: window } : { bubbles: true, cancelable: true });
      } catch {
        ev = new MouseEvent(t, { bubbles: true, cancelable: true });
      }
      el.dispatchEvent(ev);
    }
  }

  // ---------- "what's already in Thunderbird?" ----------

  async function checkInThunderbird() {
    const account = gmailAccount();
    status = null;
    report({
      kind: "check", state: "running", phase: "collect", text: "Starting…",
      account, accountPath: accountPath(), total: 0, fetched: 0, failures: [], missing: [],
      startedAt: Date.now(),
    });
    const items = await collectItems();
    if (!items.length) {
      report({ state: "error", phase: "done", text: "Nothing selected. Tick some emails or open a conversation first." });
      return;
    }

    // Reading each email's Message-ID needs its source from Gmail.
    report({ phase: "fetch", total: items.length, text: `Reading ${plural(items.length, "email")} from Gmail…` });
    const withId = [];
    const failures = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const bytes = await fetchRawWithRetry(items[i].id);
        const mid = header(bytes, "Message-ID").replace(/^<|>$/g, "").trim();
        withId.push({ ...items[i], mid });
      } catch (e) {
        failures.push({ ...items[i], error: `Gmail: ${e.message}` });
      }
      report({ fetched: i + 1, failures });
    }

    report({ phase: "import", text: "Asking Thunderbird…" });
    const id = `c${Date.now()}`;
    await host("writeText", {
      path: `_checks/${id}.json`,
      text: JSON.stringify({ account, messageIds: withId.map((x) => x.mid).filter(Boolean) }),
    });
    await launchThunderbird();
    let answer = null;
    for (const end = Date.now() + 90_000; !answer && Date.now() < end;) {
      answer = await readJson(`_checks/${id}.result.json`).catch(() => null);
      if (!answer) await sleep(1000);
    }
    await host("remove", { path: `_checks/${id}.result.json` }).catch(() => {});
    await host("remove", { path: `_checks/${id}.json` }).catch(() => {});

    if (!answer || answer.error) {
      report({
        state: "error", phase: "done",
        text: answer?.error || "Thunderbird didn't answer. Is it running with the add-on?",
      });
      return;
    }
    const found = new Set(answer.found);
    const missing = withId.filter((x) => !x.mid || !found.has(x.mid)).map(({ id, subject, thread, count }) => ({ id, subject, thread, count }));
    const present = withId.length - missing.length;
    report({
      state: "done", phase: "done", missing, present, folder: answer.folder,
      text: missing.length
        ? `${present} of ${items.length} are already in ${answer.folder}. ${missing.length} missing.`
        : `All ${present} are already in ${answer.folder}.`,
    });
  }

  // ---------- messages from the popup ----------

  let busy = false;
  function run(fn) {
    if (busy) return "busy";
    busy = true;
    fn()
      .catch((e) => report({ state: "error", phase: "done", text: String(e.message || e) }))
      .finally(() => (busy = false));
    return true;
  }

  const started = (r) => (r === "busy"
    ? { started: false, error: "Already working on a transfer in this tab. Wait for it to finish." }
    : { started: r });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "get-state") {
      sendResponse(pageState());
    } else if (msg?.type === "transfer") {
      sendResponse(started(run(() => transfer())));
    } else if (msg?.type === "check") {
      sendResponse(started(run(() => checkInThunderbird())));
    } else if (msg?.type === "transfer-items") {
      // Retry failed / import missing. Message ids belong to one Gmail
      // account, so refuse if this tab is signed in to another.
      if (msg.account && gmailAccount() && msg.account !== gmailAccount()) {
        sendResponse({ started: false, error: `Switch to ${msg.account} in Gmail first.` });
      } else {
        sendResponse(started(run(() => transfer(msg.items))));
      }
    }
  });
})();
