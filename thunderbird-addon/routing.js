// Shared by background.js and options.js: decides which Thunderbird folder an
// email from a given Gmail address goes into.
//
// Order:
//  1. A folder you picked for that address in Options.
//  2. Automatic: the Thunderbird account named after (or sending as) that
//     address -> its "All" folder, else "Inbox", else a new "From Gmail".
//     Accounts that sync to a server (IMAP, Exchange, news) are never picked
//     automatically, because importing there would upload the email back.
//  3. The fallback folder for other/unknown addresses, if you picked one.
// Otherwise null: the email stays queued until a folder is chosen.

const SERVER_TYPES = new Set(["imap", "nntp", "ews", "owl", "exchange"]);
const PREFERRED = ["all", "all mail", "inbox"];
const NEW_FOLDER = "From Gmail";

async function getSettings() {
  const s = await messenger.storage.local.get({ routes: {}, defaultFolderId: "", seen: [] });
  return s;
}

async function folderExists(id) {
  if (!id) return false;
  try {
    await messenger.folders.get(id);
    return true;
  } catch {
    return false;
  }
}

async function matchingAccount(email) {
  if (!email) return null;
  const accounts = await messenger.accounts.list(false);
  const e = email.toLowerCase();
  const matches = accounts.filter((a) =>
    (a.name || "").trim().toLowerCase() === e ||
    (a.identities || []).some((i) => (i.email || "").toLowerCase() === e));
  // A local archive wins over the live IMAP account with the same address.
  return matches.find((a) => !SERVER_TYPES.has(a.type)) || matches[0] || null;
}

// Returns {account, folder, existing} or null; does not create anything.
async function autoTarget(email) {
  const acct = await matchingAccount(email);
  if (!acct || SERVER_TYPES.has(acct.type)) return null;
  const subs = await messenger.folders.getSubFolders(acct.rootFolder.id, false);
  for (const want of PREFERRED) {
    const f = subs.find((s) => s.name.toLowerCase() === want);
    if (f) return { account: acct, folder: f, existing: true };
  }
  const f = subs.find((s) => s.name === NEW_FOLDER);
  return { account: acct, folder: f || null, existing: !!f };
}

// Setting value (per address, or for "any other Gmail account"): create a new
// local archive account named after the address, next to the others.
const CREATE_NEW = "__create__";

async function createArchiveFor(email) {
  const t = (m) => globalThis.g2tTrace?.(m);
  t(`  creating archive account for ${email}`);
  const made = await messenger.g2t.createArchiveAccount(email);
  t(`  created: ${JSON.stringify(made)}`);
  // The new account takes a moment to show up in the add-on APIs.
  for (let i = 0; i < 30; i++) {
    const auto = await autoTarget(email);
    if (auto?.folder) return auto.folder.id;
    await new Promise((r) => setTimeout(r, 200));
  }
  const auto = await autoTarget(email);
  if (auto) return (await messenger.folders.create(auto.account.rootFolder.id, NEW_FOLDER)).id;
  throw new Error(`Created an account for ${email}, but couldn't find it afterwards`);
}

// Like resolveFolderId, but never creates anything (used to answer "is it
// already there?").
async function existingFolderId(email) {
  const { routes, defaultFolderId } = await getSettings();
  if (email && (await folderExists(routes[email]))) return routes[email];
  const auto = await autoTarget(email);
  if (auto) return auto.folder?.id || null;
  if (await folderExists(defaultFolderId)) return defaultFolderId;
  return null;
}

// Returns a folder id, creating "From Gmail" or a whole new archive account
// if the settings ask for it.
async function resolveFolderId(email) {
  const { routes, defaultFolderId } = await getSettings();
  if (email && (await folderExists(routes[email]))) return routes[email];
  const auto = await autoTarget(email);
  if (auto) {
    if (auto.folder) return auto.folder.id;
    const created = await messenger.folders.create(auto.account.rootFolder.id, NEW_FOLDER);
    return created.id;
  }
  if (email && (routes[email] === CREATE_NEW || defaultFolderId === CREATE_NEW)) {
    return createArchiveFor(email);
  }
  if (await folderExists(defaultFolderId)) return defaultFolderId;
  return null;
}

async function rememberAccount(email) {
  if (!email) return;
  const { seen } = await getSettings();
  if (!seen.includes(email)) await messenger.storage.local.set({ seen: [...seen, email].sort() });
}
