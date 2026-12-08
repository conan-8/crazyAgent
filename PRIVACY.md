# Privacy

crazyAgent is a local developer tool with a remote model provider. It sends page content and user-supplied content to the configured provider when needed for a turn. This document describes what is captured, stored, and shared.

## Data flow

```text
Active tab / composer
  → side panel (extension memory)
  → local companion (127.0.0.1)
  → local DSH runtime
  → configured model provider (HTTPS)
```

The configured OpenRouter-compatible provider and the selected model’s upstream provider can receive:

- prompts, conversation history, assistant/tool data, and available reasoning;
- matching Diary entries (`Global` entries and entries for the active or newly navigated website) and compact turn digests sent to the configured provider when post-run Diary suggestions are enabled;
- viewport, full-page, or region screenshots and images pasted into the composer;
- rendered text, interactive-element labels, tab titles/URLs, and viewport/scroll metadata;
- explicit tool results, including find matches, table contents, personal destinations, and clipboard contents.

Provider retention and training policies apply. Do not use the agent on content you are not willing to send to those providers.

## Update checks

About every six hours the companion requests `https://api.github.com/repos/conan-8/crazyAgent/releases/latest` and, when a newer release exists, fetches that tag from GitHub with Git and runs `npm ci` (which downloads dependencies from the npm registry). These requests carry no token, key, prompt, page content, or identifier beyond what any HTTPS request reveals (your IP address) and a fixed client name, `crazyagent-updater`. Start the companion with `--no-auto-update` or `CRAZYAGENT_AUTO_UPDATE=0` to make none of them. The extension's part is local: it reads its own `manifest.json` from disk and contacts nothing.

## Capture behavior

With auto-view enabled, ordinary pages attach bounded rendered text and labels without a screenshot. Known canvas editors attach a viewport screenshot. Explicit screenshot tools can capture the viewport, a bounded full page, or an in-viewport region; full-page capture temporarily changes viewport metrics and then restores them.

crazyAgent does not continuously capture background tabs, other windows, or the side panel. Capture and page inspection happen for a user message or model tool call. Browser-internal pages and other protected surfaces may be inaccessible.

Pasted composer images are read after your paste gesture and sent only when their message is dispatched. Browser speech recognition starts only after you click the microphone; audio is handled by the browser/vendor speech service, not the crazyAgent companion. Recognized text is sent only if you send the draft.

## Phone remote access

The phone API is off unless the companion is started with `--remote`. It listens only on loopback and is intended to be reached through tailnet-only Tailscale Serve with its own bearer token. Phone prompts and replies enter the same DSH/model conversation as desktop prompts, so the configured model provider receives their text and images under the same rules above.

The companion keeps at most 12 bounded canonical transcripts in `browser-agent/remote-history.json` and push registrations in `browser-agent/push-devices.json`, both written with mode `0600`. The separate `browser-agent/remote-token` and optional FCM service-account key are also local-only secrets. Android stores the remote token encrypted with Android Keystore.

Mirrored screenshots are held in companion and app memory only, bounded to 24 images or 48 MiB on the companion, and cleared on a new chat or companion restart. They are fetched through authenticated opaque IDs, not file paths. Optional FCM notifications contain only turn type, turn ID, companion instance ID, and sequence—never prompt/assistant text, help reasons, page URLs, screenshots, or bearer tokens. Firebase delivery has its own provider terms.

## Clipboard

- **Virtual clipboard (default):** text or one captured PNG in `chrome.storage.session`, never `chrome.storage.local` or disk. It is session-scoped and size-bounded.
- **System clipboard (explicit):** `target:"system"` reads/writes the OS clipboard only for the requested operation. Rich paste may use trusted Ctrl+V.
- **Virtual image paste:** when the agent requests a page-image or Downloads-image copy/paste, the extension may fetch that image and temporarily stage the normalized PNG on the OS clipboard. The provider's `os-clipboard.js` helper uses the host's Wayland `wl-copy`/`wl-paste`, X11 `xclip`, macOS `osascript`, or Windows PowerShell commands as available. It first attempts to preserve previous formats in memory and restore them afterward; these preservation buffers are not model-facing. If host staging is unavailable, the side panel attempts its own clipboard path, then can deliver a PNG `File` through synthetic paste/drop without changing the OS clipboard.
- **Docs table creation:** the extension temporarily stages generated HTML and plain-text table data on the OS clipboard for one trusted paste. Previous clipboard formats are preserved in memory and restored afterward; restoration status is reported. This preservation buffer is not model-facing.

Clipboard contents returned to the model are provider-bound like other tool results. Preservation buffers are not returned to the model or written to logs. Treat system clipboard data as sensitive; it may contain secrets unrelated to the page.

## Shortcuts, bookmarks, history, and recently closed tabs

`browser_places` reads new-tab shortcuts, bookmarks, recent history, and recently closed tabs/windows (`recently_closed`) only when explicitly called. It returns bounded HTTP(S) results and has no write/delete operation. There is no startup sync, automatic history attachment, background read, or separate persistent copy. Returned titles, URLs, and visit/closed metadata enter the model conversation and local debug logs.

## Downloads and uploads

`browser_download` saves direct URLs/links or labelled Download controls through Chrome with unique names, waits for completion, and verifies the saved regular file. `browser_downloads` lists regular filenames, sizes, and modification times newest first, including bounded subfolders, with optional normalized search; it does not read file bytes. `browser_upload` accepts an exact relative filename only when its real path remains inside the configured Downloads folder (default `$HOME/Downloads`). Absolute paths, parent traversal, directories, and symlinks escaping that folder are refused. Uploads attach to labelled, named, or indexed file inputs, including hidden inputs, open shadow roots, and same-origin accessible frames; site-isolated cross-origin frames fail closed with `UPLOAD_FRAME_UNSUPPORTED`.

The companion checks file metadata; it does not send local file bytes to the model provider. Filenames, sizes, source URLs, target metadata, and local paths in tool arguments/results may enter the model conversation and debug logs. Chrome reads the file for attachment, and the destination site receives its contents when the page submits them. Input name/size readback proves attachment, not submission or server persistence.

The extension cannot change Chrome's download directory. Point Chrome's download location at the confined folder (default `$HOME/Downloads`) and disable "Ask where to save"; set `CRAZYAGENT_DOWNLOADS_DIR` to that same absolute path before starting the companion to select a different folder. Test fixtures use isolated temporary folders and browser profiles.

## Local storage

Generated state is under ignored `.dsh-home/`:

| Path | Contents |
|---|---|
| `sessions/` | DSH JSONL conversations, tool calls, and attachment references |
| `attachments/v1/` | Screenshot and pasted-image bytes; not automatically garbage-collected |
| `browser-agent/token` | Loopback pairing token, mode `0600` |
| `browser-agent/remote-token` | Separate optional phone pairing token, mode `0600` |
| `browser-agent/remote-history.json` | Bounded phone/desktop canonical transcripts, mode `0600` |
| `browser-agent/push-devices.json` | Bounded FCM device registrations, mode `0600` |
| `browser-agent/fcm-service-account.json` | Optional local FCM credential; never committed |
| `browser-agent/api-key` | Optional remembered API key, mode `0600` |
| `browser-agent/llm.json`, `llm.patch.yml` | Non-secret model/base-URL/reasoning configuration |
| `browser-agent/usage.json` | Aggregate lifetime agent-token counts, tracked turn count/date, and recent turn IDs for duplicate prevention; no prompts or page content, mode `0600` |
| `browser-agent/diary.json` | User-saved Diary entries (personal facts, preferred emails, site workflows, standing rules) and dismissed suggestion fingerprints; rejects likely secrets (passwords, API keys, OTP literals, SSNs, card numbers), mode `0600` |
| `browser-agent/logs/<runId>/` | Events, screenshots, summaries, and exported debug bundles |
| `profiles/sdk-minimal/` | Generated DSH profile and package links |

The extension stores bridge settings, pairing token, capture preferences, auto-view preference, and the saved provider list (base URLs, API keys, optional display names, and manual model ids) in `chrome.storage.local`. The virtual clipboard uses `chrome.storage.session`.

A provider API key entered in **Settings → Providers** is stored in that browser profile's `chrome.storage.local` under `crazyagent.providers`, is sent to the companion over the loopback WebSocket, remains in companion memory, and enters DSH through `CRAZYAGENT_API_KEY`. It is never logged, never included in a debug-log export, and never sent to the remote API; the panel renders only a masked tail. It is also not written to generated model configuration. A key may instead come from `CRAZYAGENT_API_KEY`, `OPENROUTER_API_KEY`, or the configured DSH credential store, in which case it is not stored in the browser profile at all. Removing the provider in Settings deletes the stored key.

## Debug logs and sharing

Debug logs can contain prompts, assistant text and reasoning, tool arguments/results, page text, tab and personal-destination URLs, and screenshot metadata. Screenshots are separate JPEG files. Raw DSH sessions can contain the full model conversation.

Before writing JSONL, the companion redacts pairing tokens, API-key-shaped strings, authorization headers, secret-named fields, sensitive URL query parameters, and inline base64 image data. **It does not redact page content, prompts, reasoning, assistant text, tool results, or screenshot pixels.** Image offload and exact model-side dedupe do not delete local attachments or captured debug images.

The side-panel export dialog can omit screenshots and the raw DSH session. Bundles are still written locally under `browser-agent/logs/<runId>/exports/`. Review every bundle before sharing.

## Permissions

- `sidePanel`, `tabs`, `scripting`, `storage` — panel UI, active-tab operations, and local settings.
- `alarms` — wake and reconnect the background executor when no panel is open.
- `debugger`, `webNavigation` — trusted surface input, coordinate mapping, frame ownership, and file-input assignment.
- `downloads` — explicit direct-URL/link downloads and completion/path inspection.
- `clipboardRead`, `clipboardWrite` — explicit system clipboard operations and temporary virtual-image staging/restoration.
- `topSites`, `bookmarks`, `history`, `sessions` — explicit read-only `browser_places` lookups (shortcuts, bookmarks, history, and recently closed tabs).
- `<all_urls>` — capture and script sites visited by the user; this does not imply continuous reading of every page.

## Controls

- Disable **Attach a fresh view to every message** to turn off auto-view; explicit screenshot tools remain available.
- Closing the side panel hands browser execution back to the extension's background worker; closing Edge stops browser execution.
- Uninstalling the extension clears its extension storage.
- `npm run clean -- --yes` deletes `.dsh-home`, including sessions, attachments, logs, token, remembered key, saved Diary entries, and lifetime token usage; run `npm run setup` afterward.
- Incognito and `file://` access require explicit browser permission and may still be restricted.

Clicking, typing, navigation, semantic table edits, Docs operations, downloads, and uploads can change real pages, documents, your Downloads folder, and destination sites. Page text is treated as untrusted instructions, but that does not make hostile pages safe. Protected-page errors, Downloads confinement, and process isolation limit access; they do not replace careful use.
