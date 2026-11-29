# Gmail to Thunderbird Archiver

Keep your Gmail inbox empty and your Google storage free, without losing the emails that matter.

Tick a few emails in Gmail, click **Transfer to Thunderbird**, and they're copied, complete with attachments, into a local Thunderbird archive on your PC. You can have them moved to Gmail's Trash automatically once they're safely in Thunderbird.

## Who this is for

You want Gmail to stay small and clean, but now and then an email arrives that you want to keep forever: a receipt, a contract, a ticket, a conversation.

The usual way to get emails out of Gmail is drag-and-drop through a desktop mail client, or a full Google Takeout. This tool covers the everyday case: **a few emails at a time, in two clicks, into the same archive you already have.**

A typical setup:

1. **Once:** export everything with [Google Takeout](https://takeout.google.com) (Mail → `.mbox`), import it into Thunderbird, and then clear out your Gmail. Importing an mbox works with the ImportExportTools NG add-on, or by copying the mbox into a local folder.
2. **From then on:** when an important email arrives, tick it in Gmail and transfer it with this tool. It lands in the same Thunderbird archive, and Gmail stays empty.

Your archive is plain files on your own disk, so it doesn't use any Google storage and doesn't depend on a Google account.

## What it does

- **Exact copies.** It fetches each email's original source from Gmail ("Show original"), so headers, attachments and formatting are kept byte for byte.
- **Whole conversations.** Tick a conversation and every message in it is transferred, including collapsed ones.
- **The right archive for each account.** Emails from `you@gmail.com` go to the Thunderbird account named `you@gmail.com`. With several Gmail accounts, each one gets its own archive. For a new address it can create a fresh archive account automatically.
- **No duplicates.** Emails already in the archive (same Message-ID) are skipped.
- **Optional double-check** after import: every email is looked up in Thunderbird, and its size is compared to the original.
- **Optional move to Gmail Trash**, but only for conversations whose emails are all confirmed in Thunderbird.
- **"Check what's already in Thunderbird"** lists which of the selected emails are missing, with a button to import only those.
- **Failed emails are listed,** with the reason and a **Retry** button.
- **Thunderbird can stay closed.** If it isn't running, it's started minimised. If it's already open, it isn't brought to the front. You get one notification when the whole transfer is done.

Nothing is sent anywhere except between your browser, a small helper program on your PC, and Thunderbird. No accounts, servers or tracking.

## Requirements

- **Windows 10 or 11.** The helper and installer are Windows-only for now.
- **Thunderbird 128 or newer.** The classic installer and the Microsoft Store version both work.
- **Chrome or Edge.** Firefox works too: see [Firefox](#firefox).
- **Node.js.** The installer offers to install it for you.

## Install

1. Download this repository: **Code → Download ZIP**, then unzip it somewhere permanent, for example `Documents\gmail-to-thunderbird`. The helper runs from this folder, so don't delete it afterwards.
2. Double-click **`Install.cmd`**. It:
   - installs Node.js if it's missing (after asking you),
   - registers the helper for Chrome, Edge, Firefox and Thunderbird (for your Windows user only, no admin needed),
   - builds the Thunderbird add-on and the Firefox extension into `dist\`,
   - then walks you through the two steps you have to click yourself:
3. **Browser extension (Chrome or Edge):**
   1. Open `chrome://extensions` (Edge: `edge://extensions`) and turn on **Developer mode**.
   2. Click **Load unpacked** and choose the `extension` folder (the installer puts its path on your clipboard).
   3. Pin the extension through the puzzle-piece menu.
4. **Thunderbird add-on:**
   1. Press **Ctrl+Shift+A**.
   2. Click the gear icon, choose **Install Add-on From File…**, and pick `dist\gmail-to-thunderbird.xpi`.
   3. Accept the "full access" warning. The add-on uses Thunderbird's own drag-and-drop import, which isn't in the normal add-on API.
5. Reload any open Gmail tabs.

To update later: replace the files, run `Install.cmd` again, reinstall the `.xpi` in Thunderbird, reload the extension, and **restart the browser and Thunderbird**, so neither keeps running an old copy.

### Firefox

The Firefox build is `dist\gmail-to-thunderbird-firefox.xpi`, with an unpacked copy in `dist\firefox\`.

- **Try it:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and pick `dist\firefox\manifest.json`. Firefox removes temporary add-ons when it restarts.
- **Keep it:** regular Firefox only installs signed add-ons. Sign your copy for free as an *unlisted* add-on on [addons.mozilla.org](https://addons.mozilla.org/developers/), then install the signed `.xpi`. Firefox Developer Edition and Nightly can install it unsigned instead, after you set `xpinstall.signatures.required` to `false` in `about:config`.
- **Zen and other Firefox-based browsers** work the same way. They read the same helper registration, so `Install.cmd` covers them. Zen, like Developer Edition, accepts unsigned add-ons once `xpinstall.signatures.required` is `false`. Then install `dist\gmail-to-thunderbird-firefox.xpi` permanently through **Add-ons → gear icon → Install Add-on From File…**.
- In **Add-ons → Gmail to Thunderbird → Permissions**, make sure access to `mail.google.com` is allowed.

## Using it

1. In Gmail, tick emails (in the inbox, a label or a search), or open a conversation.
2. Click the extension icon. The popup shows what's selected.
3. Click **Transfer to Thunderbird**.

You can close the popup while it works. The icon shows the progress, then ✓, or **!** if something failed. Open the popup again for details. **Alt+Shift+S** starts a transfer without opening the popup.

Options in the popup:

- **Double-check in Thunderbird after import**
- **Move to Gmail Trash once safely imported** (Gmail keeps Trash for 30 days)
- **Settings → Only save .eml files to Downloads** if you just want the files

### Where emails go

The Thunderbird add-on picks a folder for each Gmail address in this order:

1. **The folder you chose** for that address in the add-on's **Options**.
2. **Automatic:** the local Thunderbird account named exactly like the address (for example `you@gmail.com`). Emails go into its **All** folder, or **Inbox**, or else a new **From Gmail** folder.
3. **Any other address:** the fallback set in Options. You can choose a folder, **Create a new archive account** (a local account named after the address, stored next to your other archives, with an **All** folder), or **Don't import** (the emails wait until you pick a folder).

Accounts that sync with a server (IMAP, Exchange) are never chosen automatically, because importing into them would upload the email back to the server.

**Tip:** if your Takeout import created a local account or folder with a different name, either rename the account to your Gmail address, or pick its folder in the add-on's Options.

## How it works

```
Gmail tab ──▶ browser extension ──▶ helper (Node.js) ──▶ queue\<account>\<batch>\*.eml
             fetches originals          writes files,              │
                                        starts Thunderbird         ▼
                                                     Thunderbird add-on imports each file,
                                                     writes a result, deletes the .eml,
                                                     and reports when the batch is done
```

| Part | Folder | Role |
|---|---|---|
| Browser extension | `extension\` | Reads the selection in Gmail, fetches originals, shows the popup, and moves emails to Trash. |
| Helper | `native-host\` | A small Node.js program that both the browser and Thunderbird talk to (native messaging). It only reads and writes inside `queue\`, and it starts Thunderbird. |
| Thunderbird add-on | `thunderbird-addon\` | Watches the queue, imports each email into the right folder, and answers "is it already there?" checks. |

**Does the helper run all the time?** The browser starts it for each request, and it exits right away. While Thunderbird is open, the add-on keeps one idle copy running (about 0% CPU and 30–40 MB of memory). That copy closes with Thunderbird.

## Troubleshooting

- **"Specified native messaging host not found."** Run `Install.cmd` again. In Chrome, check that the extension ID is `jeklfoaidmogbofafihklhaljkjfnope`.
- **`Gmail returned 404 for "Show original"`.** Gmail changed where it keeps the account key. See `gmailIk()` in `extension/content.js`.
- **Nothing imports, and emails stay in `queue\`.** Check that the Thunderbird add-on is installed and enabled. Then look for `[g2t]` lines in Thunderbird's **Tools → Developer Tools → Error Console**.
- **"A folder needs choosing."** No Thunderbird account matches that Gmail address. Pick a folder or "Create a new archive account" in the add-on's Options.
- **Long conversations.** The extension briefly opens each ticked conversation and presses **Expand all** to find every message. This relies on Gmail's page layout and may need updating when Gmail changes.
- **Changes did nothing after an update.** Restart the browser and Thunderbird.
- **Step-by-step log.** Create an empty file `queue\_debug\enabled` and restart Thunderbird. Each import is then logged to `queue\_debug\trace.log`, and the Thunderbird side to `queue\_debug\exp.log`. Delete the `_debug` folder to switch it off again.

## Uninstall

Double-click **`Uninstall.cmd`**, then remove the extension and the add-on from their add-on pages. Your Thunderbird archive isn't touched.

## Privacy

Everything stays on your computer:

- The extension only talks to `mail.google.com`, using your existing Gmail session.
- It hands emails to the helper on your PC, and the helper only writes inside its own `queue\` folder.
- Nothing is collected or sent anywhere else.

## License

MIT. See [LICENSE](LICENSE).
