# Gmail to Thunderbird Archiver

Keep Gmail empty and your Google storage free without losing the emails that matter. Tick emails in Gmail, click **Transfer to Thunderbird**, and exact copies (attachments included) land in a local Thunderbird archive. Optionally, they're moved to Gmail Trash once confirmed.

**Typical use:** export everything once with [Google Takeout](https://takeout.google.com) into Thunderbird, clear out Gmail, then use this for the occasional email worth keeping.

<table>
  <tr>
    <td align="center"><img src="docs/images/popup-selected.png" width="260" alt="Popup with 3 conversations selected"><br><sub>Pick emails in Gmail</sub></td>
    <td align="center"><img src="docs/images/popup-done.png" width="260" alt="Popup after a transfer: imported, double-checked, moved to Trash"><br><sub>Imported, double-checked, trashed</sub></td>
    <td align="center"><img src="docs/images/popup-check.png" width="260" alt="Popup listing emails not yet in Thunderbird"><br><sub>Find what's not archived yet</sub></td>
  </tr>
</table>

## Features

- Exact originals from Gmail's "Show original", including whole conversations.
- Each Gmail address goes to the Thunderbird account named after it (or a folder you choose). It can create a new local archive account for new addresses.
- No duplicates. Optional double-check after import.
- Optional move to Gmail Trash, only for conversations fully confirmed in Thunderbird.
- "Check what's already in Thunderbird", failed-email list with **Retry**, one notification per transfer.
- Thunderbird can stay closed or in the background.

Everything stays on your PC. No servers, no tracking.

## Requirements

Windows 10/11, Thunderbird 128+, Chrome/Edge or Firefox 140+/Zen. Node.js is installed for you if missing.

## Install

1. Download the source zip from the [latest release](https://github.com/TringyTrongy/gmail-to-thunderbird-archiver/releases/latest) and unzip it somewhere permanent. The helper runs from this folder.
2. Double-click **`Install.cmd`**. It registers the helper and builds the add-ons into `dist\`.
3. **Browser:**
   - *Chrome / Edge:* open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose the `extension` folder.
   - *Firefox / Zen:* install `gmail-to-thunderbird-firefox-signed-*.xpi` from the release via **Add-ons → gear → Install Add-on From File…**.
4. **Thunderbird:** press Ctrl+Shift+A, then **gear → Install Add-on From File…**, and pick `dist\gmail-to-thunderbird.xpi`. Accept the "full access" prompt (it's needed to import into local archive folders).
5. Reload Gmail.

After updating, run `Install.cmd` again and restart the browser and Thunderbird.

## Use

Tick emails (or open a conversation), click the extension icon, and click **Transfer to Thunderbird**. The icon shows progress. **Alt+Shift+S** starts a transfer without opening the popup.

**Where emails go** (set in the Thunderbird add-on's Options):
1. a folder you picked for that address,
2. otherwise the local account named like the address (its **All** or **Inbox** folder),
3. otherwise the fallback: a folder, a new archive account, or "don't import".

Server accounts (IMAP, Exchange) are never picked automatically.

<img src="docs/images/addon-options.png" width="560" alt="Thunderbird add-on options: where each Gmail account's emails go">

## Troubleshooting

- **"Native messaging host not found":** run `Install.cmd` again.
- **Nothing imports:** make sure the Thunderbird add-on is enabled, then check `[g2t]` lines in **Tools → Developer Tools → Error Console**.
- **Step-by-step log:** create an empty file `queue\_debug\enabled` and restart Thunderbird. Logs then appear in `queue\_debug\`.

To uninstall, run `Uninstall.cmd` and remove the extension and add-on. Your archive isn't touched.

## License

MIT
