/* global ChromeUtils, Components */
"use strict";

// messages.import() refuses feed (RSS) accounts, but Thunderbird's own
// drag-and-drop of an .eml file uses MailServices.copy.copyFileMessage, which
// works for any locally stored folder. This experiment exposes exactly that,
// plus Message-ID lookups used to skip duplicates, answer "is it already
// there?" and double-check imports.

var { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
var { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
// No window here, so no global timers: import BOTH (a missing clearTimeout
// once made every finished copy fail silently).
var { setTimeout, clearTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
var { ExtensionUtils } = ChromeUtils.importESModule("resource://gre/modules/ExtensionUtils.sys.mjs");

// Errors that aren't ExtensionErrors reach the add-on only as "An unexpected
// error occurred". Rethrow with the real message.
const passError = (fn, name) => async (...args) => {
  try {
    const r = await fn(...args);
    if (name === "importEmlFile") expTrace(`  returning to add-on: ${JSON.stringify(r)}`);
    return r;
  } catch (e) {
    if (name === "importEmlFile") expTrace(`  throwing to add-on: ${e?.message || e}`);
    console.error("[g2t experiment]", e);
    throw new ExtensionUtils.ExtensionError(String(e?.message || e));
  }
};

function findFolder(accountId, folderPath) {
  const account = MailServices.accounts.getAccount(accountId);
  if (!account) throw new Error(`Thunderbird account ${accountId} not found`);
  try {
    return findFolderByName(account, folderPath);
  } catch (e) {
    // The API's folder path is the URI path, which stays English ("/Inbox")
    // even where the displayed name is localised.
    const byUri = MailServices.folderLookup.getFolderForURL(
      account.incomingServer.rootFolder.URI + String(folderPath).split("/").map(encodeURIComponent).join("/"));
    if (byUri) return byUri;
    throw e;
  }
}

function findFolderByName(account, folderPath) {
  let folder = account.incomingServer.rootFolder;
  for (const seg of String(folderPath).split("/").filter(Boolean)) {
    const names = [seg];
    try {
      names.push(decodeURIComponent(seg));
    } catch {}
    const next = [...folder.subFolders].find((f) =>
      names.includes(f.name) || names.includes(f.prettyName));
    if (!next) throw new Error(`Folder ${folderPath} not found in ${account.incomingServer.prettyName}`);
    folder = next;
  }
  return folder;
}

function localFile(filePath) {
  const file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
  file.initWithPath(filePath);
  if (!file.exists()) throw new Error(`File not found: ${filePath}`);
  return file;
}

// Message-ID from the header block, without the angle brackets (that is how
// Thunderbird's database stores it).
function readMessageId(file) {
  const stream = Components.classes["@mozilla.org/network/file-input-stream;1"]
    .createInstance(Components.interfaces.nsIFileInputStream);
  stream.init(file, 0x01, 0, 0);
  const sis = Components.classes["@mozilla.org/scriptableinputstream;1"]
    .createInstance(Components.interfaces.nsIScriptableInputStream);
  sis.init(stream);
  try {
    const head = sis.read(Math.min(sis.available(), 64 * 1024));
    const headers = head.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
    const m = headers.match(/^Message-ID:\s*<?([^>\s]+)>?/im);
    return m ? m[1] : "";
  } finally {
    sis.close();
  }
}

// A folder that was just created (or whose index is stale) has no usable
// message index yet. Copying into it then never reports back, so load or
// rebuild the index first.
// Optional step log from inside Thunderbird: <queue>\_debug\exp.log, written
// only when <queue>\_debug\enabled exists (see README, Troubleshooting).
let expLogPath = "";
function expTrace(msg) {
  try {
    if (!expLogPath) return;
    const line = `${new Date().toISOString()} ${msg}\n`;
    const f = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
    f.initWithPath(expLogPath);
    if (!f.parent.exists()) f.parent.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
    const os = Components.classes["@mozilla.org/network/file-output-stream;1"]
      .createInstance(Components.interfaces.nsIFileOutputStream);
    os.init(f, 0x02 | 0x08 | 0x10, 0o644, 0); // write | create | append
    // ASCII only: this scope has no TextEncoder.
    const bin = line.replace(/[^\x09\x0a\x20-\x7e]/g, "?");
    os.write(bin, bin.length);
    os.close();
  } catch {}
}

function ensureDatabase(folder) {
  try {
    if (folder.msgDatabase) {
      expTrace("ensureDatabase: db ready");
      return Promise.resolve();
    }
  } catch (e) {
    expTrace(`ensureDatabase: msgDatabase threw ${e.message || e}`);
  }
  expTrace("ensureDatabase: reparsing");
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      expTrace("ensureDatabase: 30 s limit");
      resolve();
    }, 30_000);
    const finish = () => {
      expTrace("ensureDatabase: reparse finished");
      clearTimeout(t);
      resolve();
    };
    try {
      folder.QueryInterface(Components.interfaces.nsIMsgLocalMailFolder).getDatabaseWithReparse({
        QueryInterface: ChromeUtils.generateQI(["nsIUrlListener"]),
        OnStartRunningUrl() {},
        OnStopRunningUrl: finish,
        onStartRunningUrl() {},
        onStopRunningUrl: finish,
      }, null);
      // Returned normally: the index was already usable.
      finish();
    } catch (e) {
      // NS_ERROR_NOT_INITIALIZED: a rebuild was started and the listener
      // reports when it's done, so keep waiting (30 s limit above).
      // Anything else (e.g. a rebuild already running without us): go on.
      if (e?.result !== Components.results.NS_ERROR_NOT_INITIALIZED) finish();
    }
  });
}

// The folder's mailbox file, worked out from the account's storage folder
// ("<dir>\All", nested folders inside "<parent>.sbd"). Used instead of the
// folder object's own idea of it, which is unreliable for brand-new accounts.
function mboxPathFor(accountId, folderPath) {
  try {
    const f = MailServices.accounts.getAccount(accountId).incomingServer.localPath.clone();
    const segs = String(folderPath).split("/").filter(Boolean).map((x) => {
      try {
        return decodeURIComponent(x);
      } catch {
        return x;
      }
    });
    segs.forEach((seg, i) => f.append(i < segs.length - 1 ? `${seg}.sbd` : seg));
    return f.path;
  } catch {
    return "";
  }
}

// Fallback for the double-check when Thunderbird's index can't be asked
// (brand-new account in this session): look for the Message-ID header in the
// mailbox file itself. Only for files up to 100 MB.
// Which of these Message-IDs appear as a "Message-ID:" header line in the
// mailbox file (not in References/In-Reply-To of replies)? Up to 100 MB.
function mboxHasMessageIds(path, messageIds) {
  const found = new Set();
  if (!path || sizeOf(path) < 0 || sizeOf(path) > 100 * 1024 * 1024) return found;
  const want = new Map(messageIds.filter(Boolean).map((id) => [cleanId(id).toLowerCase(), id]));
  if (!want.size) return found;
  const re = /^message-id:[ \t]*(?:\r?\n[ \t]+)?<([^>\r\n]+)>/gim;
  const stream = Components.classes["@mozilla.org/network/file-input-stream;1"]
    .createInstance(Components.interfaces.nsIFileInputStream);
  const file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
  file.initWithPath(path);
  stream.init(file, 0x01, 0, 0);
  const sis = Components.classes["@mozilla.org/scriptableinputstream;1"]
    .createInstance(Components.interfaces.nsIScriptableInputStream);
  sis.init(stream);
  try {
    let tail = "";
    while (sis.available() > 0) {
      // readBytes: read() would stop at a NUL byte.
      const chunk = tail + sis.readBytes(Math.min(sis.available(), 1024 * 1024));
      // Keep the last partial line for the next round.
      const cut = chunk.lastIndexOf("\n");
      const text = cut >= 0 ? chunk.slice(0, cut + 1) : "";
      tail = cut >= 0 ? chunk.slice(cut + 1) : chunk.slice(-4096);
      for (const m of text.matchAll(re)) {
        const id = want.get(m[1].trim().toLowerCase());
        if (id) found.add(id);
      }
      if (found.size === want.size) break;
    }
    for (const m of tail.matchAll(re)) {
      const id = want.get(m[1].trim().toLowerCase());
      if (id) found.add(id);
    }
    return found;
  } finally {
    sis.close();
  }
}

function sizeOf(path) {
  try {
    const f = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
    f.initWithPath(path);
    return f.exists() && f.isFile() ? f.fileSize : -1;
  } catch {
    return -1;
  }
}

const cleanId = (id) => String(id || "").trim().replace(/^<|>$/g, "");

function lookup(folder, messageId) {
  return lookupEx(folder, messageId).hdr;
}

// {hdr, indexOk}: indexOk is false when Thunderbird's index couldn't be read.
function lookupEx(folder, messageId) {
  if (!messageId) return { hdr: null, indexOk: true };
  try {
    return { hdr: folder.msgDatabase.getMsgHdrForMessageID(cleanId(messageId)) || null, indexOk: true };
  } catch {
    return { hdr: null, indexOk: false };
  }
}

// Is the email in the folder? Thunderbird's index decides; the mailbox file
// is searched only if the index can't be read.
function inFolder(folder, messageId, mboxPath) {
  const { hdr, indexOk } = lookupEx(folder, messageId);
  if (hdr) return true;
  return !indexOk && mboxHasMessageIds(mboxPath, [messageId]).size > 0;
}

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

// Where the user's other Gmail archive accounts live: accounts named after an
// email address whose folders are in "<base>\<address>\Mail". Returns <base>
// (e.g. Documents\Gmail), or null to use Thunderbird's default location.
function archiveBaseDir() {
  for (const account of MailServices.accounts.accounts) {
    const server = account.incomingServer;
    if (!server || !["rss", "none"].includes(server.type) || !EMAIL_RE.test(server.prettyName || "")) continue;
    try {
      const dir = server.localPath; // ...\<address>\Mail
      if (dir.leafName.toLowerCase() === "mail" && dir.parent?.parent) return dir.parent.parent.clone();
    } catch {}
  }
  return null;
}

function waitForChild(folder, name, timeoutMs = 5000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      let child = null;
      try {
        child = [...folder.subFolders].find((f) => f.name === name) || null;
      } catch {}
      if (child || Date.now() - start > timeoutMs) return resolve(child);
      setTimeout(tick, 100);
    };
    tick();
  });
}

this.g2t = class extends ExtensionCommon.ExtensionAPI {
  getAPI() {
    return {
      g2t: Object.fromEntries(Object.entries({
        // Returns {result: "imported" | "duplicate", messageId, size}.
        async importEmlFile(filePath, accountId, folderPath) {
          // Step log only when switched on (an "enabled" file in queue\_debug).
          const debugDir = String(filePath).split(/[\\/]queue[\\/]/)[0] + "\\queue\\_debug";
          expLogPath = sizeOf(`${debugDir}\\enabled`) >= 0 ? `${debugDir}\\exp.log` : "";
          expTrace(`importEmlFile ${accountId} ${folderPath}`);
          const folder = findFolder(accountId, folderPath);
          expTrace(`  folder: ${folder.URI}`);
          if (folder.filePath?.isDirectory?.() && folder.server?.getStringValue?.("storeContractID")?.includes("berkeley")) {
            throw new Error(`"${folder.prettyName}" in ${folder.server.prettyName} is a directory on disk instead ` +
              `of a mailbox file, so Thunderbird can't add emails to it.`);
          }
          const file = localFile(filePath);
          const messageId = readMessageId(file);
          const size = file.fileSize;

          await ensureDatabase(folder);
          expTrace("  database step done");
          // Skip emails the folder already has (same Message-ID), so sending
          // a conversation twice never creates duplicates.
          const mboxPath = mboxPathFor(accountId, folderPath);
          if (inFolder(folder, messageId, mboxPath)) {
            return { result: "duplicate", messageId, size };
          }

          const sizeBefore = mboxPath ? sizeOf(mboxPath) : -1;
          expTrace(`  not a duplicate; mbox ${mboxPath} size ${sizeBefore}`);
          return new Promise((resolve, reject) => {
            // Never hang the queue if Thunderbird doesn't report back (e.g.
            // the folder is locked while being compacted).
            // What the completion check saw, reported if it times out.
            const diag = { path: mboxPath, before: sizeBefore, size, now: null, checks: 0, error: "" };
            const timer = setTimeout(() => {
              finished = true;
              clearTimeout(poll);
              expTrace(`  copy timed out ${JSON.stringify(diag)}`);
              reject(new Error("Thunderbird didn't finish copying within 5 minutes"));
            }, 5 * 60_000);
            let finished = false;
            const done = (status) => {
              expTrace(`  done(${status}) finished=${finished}`);
              if (finished) return;
              finished = true;
              clearTimeout(timer);
              clearTimeout(poll);
              // Answer on a later tick: Thunderbird may report success while
              // still inside copyFileMessage (seen with brand-new folders).
              setTimeout(() => {
                if (Components.isSuccessCode(status)) resolve({ result: "imported", messageId, size });
                else reject(new Error(`Copy failed (0x${(status >>> 0).toString(16)})`));
              }, 0);
            };
            // Don't rely only on the copy listener (it can stay silent): the
            // email is also done once it shows up in the folder's index, or
            // once the mailbox file has grown by its size and stopped growing.
            let poll;
            let lastSize = -1;
            let stableTicks = 0;
            const check = () => {
              if (finished) return;
              diag.checks++;
              if (diag.checks <= 3 || diag.checks % 20 === 0) expTrace(`  check #${diag.checks} size ${sizeOf(mboxPath)}`);
              try {
                const now = sizeOf(mboxPath);
                diag.now = now;
                if (sizeBefore >= 0 && now >= sizeBefore + size) {
                  stableTicks = now === lastSize ? stableTicks + 1 : 0;
                  if (stableTicks >= 4) return done(0);
                }
                lastSize = now;
                if (lookup(folder, messageId)) return done(0);
              } catch (e) {
                diag.error = String(e?.message || e);
              }
              poll = setTimeout(check, 500);
            };
            poll = setTimeout(check, 1000);
            // Both casings: the listener methods were renamed in recent releases.
            const listener = {
              QueryInterface: ChromeUtils.generateQI(["nsIMsgCopyServiceListener"]),
              onStartCopy() {},
              onProgress() {},
              setMessageKey() {},
              getMessageId() { return null; },
              onStopCopy: done,
              OnStartCopy() {},
              OnProgress() {},
              SetMessageKey() {},
              GetMessageId() { return null; },
              OnStopCopy: done,
            };
            expTrace("  starting copy");
            MailServices.copy.copyFileMessage(
              file, folder, null, false,
              Components.interfaces.nsMsgMessageFlags.Read, "", listener, null
            );
            expTrace("  copy call returned");
          });
        },

        // Which of these Message-IDs does the folder already contain?
        async findMessageIds(accountId, folderPath, messageIds) {
          const folder = findFolder(accountId, folderPath);
          return messageIds.filter((id) => lookup(folder, id));
        },

        // Creates a local Feeds-type account named after the Gmail address,
        // stored next to the other archives (<base>\<address>\Mail), with an
        // "All" folder - the same setup as the existing Gmail archives.
        // Feeds accounts are purely local: nothing is synced anywhere.
        async createArchiveAccount(email) {
          if (!EMAIL_RE.test(email)) throw new Error(`Not an email address: ${email}`);
          // Reuse a local archive with this name, but never a server account
          // (e.g. the live IMAP account Thunderbird also names after the address).
          const existing = [...MailServices.accounts.accounts]
            .find((a) => (a.incomingServer?.prettyName || "").toLowerCase() === email.toLowerCase() &&
              ["rss", "none"].includes(a.incomingServer?.type));
          let server = existing?.incomingServer;

          if (!server) {
            // Unique host name, like Thunderbird's own "Feeds", "Feeds-2", ...
            let host = "Feeds";
            for (let i = 2; MailServices.accounts.findServer("nobody", host, "rss"); i++) host = `Feeds-${i}`;
            server = MailServices.accounts.createIncomingServer("nobody", host, "rss");
            // Same one-file-per-folder (mbox) storage as the existing archives.
            (server.setStringValue || server.setCharValue).call(server,
              "storeContractID", "@mozilla.org/msgstore/berkeleystore;1");
            server.prettyName = email;

            const base = archiveBaseDir();
            if (base) {
              const dir = base.clone();
              dir.append(email);
              dir.append("Mail");
              if (!dir.exists()) dir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755);
              // Lay out the folders exactly like the other archives (an empty
              // mailbox file per folder) before Thunderbird looks at the
              // directory, so it discovers them instead of creating its own.
              for (const name of ["All", "Trash"]) {
                const f = dir.clone();
                f.append(name);
                if (!f.exists()) f.create(Components.interfaces.nsIFile.NORMAL_FILE_TYPE, 0o644);
              }
              server.localPath = dir;
            }
            const account = MailServices.accounts.createAccount();
            account.incomingServer = server;
            server.valid = true;
          }

          const root = server.rootFolder;
          let all = [...root.subFolders].find((f) => f.name === "All") || await waitForChild(root, "All", 2000);
          if (!all) {
            root.createSubfolder("All", null);
            all = await waitForChild(root, "All");
          }
          if (all) await ensureDatabase(all);
          if (all?.filePath?.isDirectory()) {
            throw new Error(`"${email} › All" is a directory on disk, not a mailbox file, so emails can't be ` +
              `copied into it. Close Thunderbird and replace ${all.filePath.path} with an empty file.`);
          }
          MailServices.accounts.saveAccountInfo?.();
          return {
            accountKey: [...MailServices.accounts.accounts].find((a) => a.incomingServer === server)?.key || "",
            path: server.localPath?.path || "",
            created: !existing,
            hasAll: !!all,
          };
        },

        // Double-check: each item {messageId, size, checkSize}. A message is
        // "ok" when it is in the folder and, if checkSize, its stored size is
        // within a small margin of the original (Thunderbird adds a few status
        // headers), so a truncated message or lost attachment shows up.
        async verifyMessages(accountId, folderPath, items) {
          const folder = findFolder(accountId, folderPath);
          await ensureDatabase(folder);
          const mboxPath = mboxPathFor(accountId, folderPath);
          // One file scan for everything the index can't answer.
          const unindexed = items.filter((x) => x.messageId && !lookupEx(folder, x.messageId).indexOk)
            .map((x) => x.messageId);
          const inFile = unindexed.length ? mboxHasMessageIds(mboxPath, unindexed) : new Set();
          return items.map(({ messageId, size, checkSize }) => {
            if (!messageId) return { messageId, ok: false, reason: "has no Message-ID, so it can't be checked" };
            const hdr = lookup(folder, messageId);
            if (!hdr) {
              return inFile.has(messageId)
                ? { messageId, ok: true }
                : { messageId, ok: false, reason: "not found in Thunderbird" };
            }
            if (checkSize && size) {
              const stored = hdr.messageSize;
              if (stored + Math.max(2048, size * 0.02) < size) {
                return { messageId, ok: false, reason: `incomplete in Thunderbird (${stored} of ${size} bytes)` };
              }
            }
            return { messageId, ok: true };
          });
        },
        async ping() {
          return "pong";
        },
      }).map(([name, fn]) => [name, passError(fn, name)])),
    };
  }
};
