const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const routesTable = document.getElementById("routes");
const fallback = document.getElementById("fallback");
const status = document.getElementById("status");

function option(value, text, selected) {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = text;
  o.selected = !!selected;
  return o;
}

async function load() {
  const accounts = await messenger.accounts.list(false);
  const byId = Object.fromEntries(accounts.map((a) => [a.id, a]));
  const folders = (await messenger.folders.query({}))
    .filter((f) => !f.isRoot && f.path !== "/" && byId[f.accountId])
    .map((f) => {
      const a = byId[f.accountId];
      const warn = SERVER_TYPES.has(a.type) ? "  (server account: uploads back to it)" : "";
      return { id: f.id, label: `${a.name} › ${f.path.replace(/^\//, "").replace(/\//g, " › ")}${warn}` };
    })
    .sort((x, y) => x.label.localeCompare(y.label));

  const { routes, defaultFolderId, seen } = await getSettings();
  const emails = [...new Set([
    ...seen,
    ...accounts.map((a) => (a.name || "").trim().toLowerCase()).filter((n) => EMAIL_RE.test(n)),
  ])].sort();

  for (const email of emails) {
    const auto = await autoTarget(email);
    const autoText = auto
      ? `Automatic → ${auto.account.name} › ${auto.folder ? auto.folder.name : "From Gmail (new)"}`
      : "Automatic → no matching account (uses the fallback below)";
    const select = document.createElement("select");
    select.dataset.email = email;
    select.appendChild(option("", autoText, !routes[email]));
    if (!auto) {
      select.appendChild(option(CREATE_NEW, `Create a new archive account "${email}" (local archive)`,
        routes[email] === CREATE_NEW));
    }
    for (const f of folders) select.appendChild(option(f.id, f.label, routes[email] === f.id));

    const tr = routesTable.insertRow();
    tr.insertCell().textContent = email;
    tr.insertCell().appendChild(select);
    // Addresses only remembered from earlier transfers (no account) can be forgotten.
    const cell = tr.insertCell();
    if (!auto && seen.includes(email)) {
      const forget = document.createElement("button");
      forget.textContent = "Forget";
      forget.title = "Remove this address from the list";
      forget.addEventListener("click", async () => {
        const s = await getSettings();
        delete s.routes[email];
        await messenger.storage.local.set({ seen: s.seen.filter((x) => x !== email), routes: s.routes });
        tr.remove();
      });
      cell.appendChild(forget);
    }
  }

  fallback.appendChild(option(CREATE_NEW,
    "Create a new archive account named after the address (local archive)",
    defaultFolderId === CREATE_NEW));
  fallback.appendChild(option("", "Don't import: report \"no folder chosen\" so I can pick one and retry", !defaultFolderId));
  for (const f of folders) fallback.appendChild(option(f.id, f.label, defaultFolderId === f.id));
}

document.getElementById("save").addEventListener("click", async () => {
  const routes = {};
  for (const s of routesTable.querySelectorAll("select")) if (s.value) routes[s.dataset.email] = s.value;
  await messenger.storage.local.set({ routes, defaultFolderId: fallback.value });
  messenger.runtime.sendMessage({ type: "settings-changed" }).catch(() => {});
  status.textContent = "Saved";
  setTimeout(() => (status.textContent = ""), 1500);
});

load();
