# DATerm

A local SSH workspace for macOS, Windows and Linux, built with Rust, Tauri and xterm.js. Choose English, Vietnamese or Japanese using the language selector in the sidebar; the preference is saved locally and changes the interface and native menus without reconnecting SSH sessions.

DATerm starts with an empty workspace. Add your own hosts, groups, usernames and SSH keys. There are no preset connections, accounts or organization-specific settings. It does not import data from other apps.

## Features

- Saved hosts with searchable, collapsible nested groups (use `Customer/Production` in the Group field), favorites and the 20 most recently opened SSH/SFTP profiles. Search temporarily expands matching branches. The sidebar filter, collapsed branches, favorites and recent list persist locally; Clear history removes only the recent list. Recency includes failed connection attempts and does not prove successful authentication. These navigation preferences are not included in connection JSON exports.
- Quick Connect: enter `[user@]host[:port]` or `[user@][IPv6]:port` (optional `ssh://` prefix), review the normal SSH form, then connect. If the username is omitted, enter it in the review. Password auth is preselected; key/agent, gateway and advanced settings remain available. Profiles are temporary unless Save profile is selected. Temporary targets cannot read/write/forget vault credentials, are excluded from recent profiles and workspace restoration, and remain available for reconnect/duplicate/SFTP while any of their tabs are open. Saved gateway profiles retain their independent credential policy. Passwords and commands are not accepted in the destination field. Normal OpenSSH host-key checks still apply.
- Group menu (⋯): rename or move an entire branch, move it out of a parent while preserving subgroups, add a host with its group preselected, or open 1–20 explicitly selected SSH profiles. Review includes profiles hidden by search/favorites. Matching destination groups merge. Changes update all affected groups in one atomic save; concurrent membership changes require reopening the review. Profiles, credentials and existing sessions are preserved. Groups exist while they contain profiles; this does not create empty folders.
- Multiple SSH, SFTP and local terminal tabs, using Unix PTY / Windows ConPTY.
- SSH key or password authentication through the system OpenSSH client.
- Optional saved passwords in macOS Keychain, Windows Credential Manager or Linux Secret Service, reused on the next connection.
- SSH agent authentication, optional agent forwarding, compression, per-server keepalive, remote commands and environment variables.
- SSH gateway chains: select saved profiles as jump hosts, with independent usernames, ports and key/password authentication for each hop (up to 8 gateways).
- Local shell on macOS/Linux; PowerShell on Windows.
- Terminal workspace layouts with 1, 2 or 4 panes. Switch the session in a pane without reconnecting; visible sessions keep their own PTY and resize independently.
- Find in terminal scrollback (Cmd+F on macOS, Ctrl+Shift+F elsewhere), previous/next matches, case sensitivity and Unicode support.
- Multi-exec: enter a command and explicitly select its target shell/SSH sessions. Ordinary typing is never automatically broadcast.
- Choose System, Light or Dark using the **Appearance** selector in the sidebar. Changes apply immediately and are saved on this device. Terminal colors follow the app by default, with light, dark and high-contrast overrides in terminal settings.
- Terminal tools: rename or duplicate sessions, clear scrollback, export visible buffer/scrollback as UTF-8, and save font size, scrollback limit and cursor blinking.
- Named command snippets with local create/edit/delete, Unicode and multiline support. Selected Linux examples accept editable parameters and show a live command preview. Personal snippets can opt in to POSIX shell parameters using standalone arguments such as `grep -F -e {{pattern}} -- {{file}}`. Inserting a command leaves Enter to the user. Running a personal snippet opens multi-exec for review and explicit target selection.
- Quick search finds saved SSH servers, open tabs, SFTP and command snippets from one dialog. Selecting a snippet opens its preview.
- Timed keyboard macros: explicitly start/stop recording one terminal, review/edit the captured input and delays, name and save it locally, then select target sessions for playback. Playback has a stop button and stops on authentication requests or a target session closing. Recording is off by default and is discarded on authentication; never type passwords or tokens while recording. Macros retain raw keys (including Enter and control sequences) and are stored as plaintext, so review them before saving. Limits: 5 minutes, 2,000 steps, 65,536 input characters, 10 seconds per delay, 100 saved macros.
- Restore the previous session list, custom tab names, order and pane layout after restarting. Restoration requires confirmation and opens fresh connections; terminal output and old commands are not replayed. Drag a tab before or after another tab to reorder it while keeping the active terminal and pane layout. With a tab focused, Left/Right switches tabs and Home/End selects the first/last tab; hold Alt to reorder instead. Duplicate and Reopen retain custom names and temporary Quick Connect settings; temporary sessions remain excluded from restoration.
- Individual file upload/download and an SFTP console.
- Import/export saved connections as DATerm JSON, with a selectable preview before import. Imported profiles get new IDs and preserve existing servers; duplicate endpoints are unchecked by default. Passwords in the native vault and private key contents are excluded. Exports include usernames, key paths and notes, so review them before sharing. Key paths may need updating on another machine. The import picker also accepts static OpenSSH configuration files; MobaXterm session files are not supported yet.
- An SFTP file pane beside each SSH terminal: browse folders, enter a path, show hidden files, create empty files/folders, rename and delete files/folders, upload and download. On macOS/Linux it uses the same login as the terminal (OpenSSH multiplexing); on Windows, which has no multiplexing, the pane opens its own private SFTP connection on first use, so password or passphrase hosts may ask for credentials a second time. Folder deletion requires confirmation, removes its contents, and does not follow symlinks. Operations are limited to 10,000 entries and 32 nested levels.
- Choose multiple files or drop local files onto the SFTP pane to upload immediately into the displayed directory. Uploads run in order in the background, keep the current tab, and create no transfer tabs. Each destination is fixed when dropped. Existing files with the same name are overwritten. The pane reports completion and error details, including skipped symbolic links. Choose **Upload folder** or drop a directory to upload its tree. Directory transfers require an active SSH session with the SFTP pane.
- Native key picker and public-key viewer/copy.
- Confirmation before disconnecting or quitting running sessions.

X11, RDP and built-in VPN are not implemented. Creating or renaming a file/folder rejects an existing destination and never truncates existing content.

## Use

Open DATerm, select **Thêm server**, enter your own connection details and select **SSH key**, **Mật khẩu** (password), or **SSH agent**. Agent mode uses keys already loaded in the OS agent and does not require a key path. Choose a private key for key authentication; password authentication does not require one. Password connections open a secure login dialog. Leave **Nhớ mật khẩu trong kho bảo mật của máy** checked to reuse the password on later connections, including after restarting DATerm. Uncheck it to remove any previously saved password. **Quên mật khẩu đã lưu** on the server page removes it explicitly. OTP responses are prompted separately and never saved; SSH-key passphrases are still entered in the terminal. Existing connections keep using SSH keys until you edit their authentication method. Verify the server fingerprint through a trusted channel before accepting a host key.

On macOS/Linux, the SFTP pane appears automatically beside an SSH terminal and opens the remote home directory after login. Click a folder to enter it, use ↑ for its parent, or type a path and press Enter. Click a file or its download icon to choose where to save it. **Upload** lets you select multiple local files (Command-click on macOS, Ctrl-click on Windows/Linux, or Shift-click for a range) and immediately queues them into the displayed folder. You can also drop files and folders onto the pane, or use **Upload folder**. Uploads keep the current tab open and refresh the file list when finished. The SFTP toolbar button hides/shows the pane. Its path is independent of shell `cd`; **Làm mới** refreshes the displayed folder. The server must enable its SFTP subsystem.

The compact toolbar keeps the path, name filter, refresh, upload and new-folder actions visible. Open **⋯** in the SFTP heading for Back/Forward, Home, breadcrumbs, directory history (up to 100 confirmed paths per tab), bookmarks, sorting, hidden files, folder upload, new files and the SFTP console. These options scroll separately so the file list remains usable in short terminal tiles. The name filter applies only to the current listing; sorting supports name, size, modified time and kind, with real directories first and unknown numeric metadata last. Changing folders clears the filter. If a listing is pending, the latest submitted path is queued; the displayed destination changes only after a successful response, and drops/uploads are disabled while navigating.

Use ☆ to bookmark a directory, the bookmark menu to revisit it, and ⋯ to remove bookmarks. Saved profiles retain up to 30 bookmarks each (500 total); temporary-session bookmarks disappear when their tab closes. Bookmarks and default sort/hidden-file/width preferences stay in this WebView’s local storage and are excluded from connection exports. History and filter text stay in memory. Drag the pane’s right edge to resize; when focused, the divider accepts Left/Right, Home/End, and Enter to reset (also double-click). The preferred width is 220–640 px and is capped by the workspace size. Damaged preferences are preserved until an explicit reset from the bookmark manager.

Select SFTP entries with their checkboxes, Cmd/Ctrl-click a name, or Shift-click to select a range in the current sorted order. The header checkbox selects all visible supported entries (up to 1000); **Clear selection** clears them. Selection stays in this tab’s memory, clears when the confirmed directory changes, and drops entries hidden by filtering/hidden-file settings or removed/changed in type by a refresh. Normal name clicks retain their open/download behavior.

**Download selected** reviews the exact source paths, then asks for one local destination folder. Files and folders run sequentially in the background queue with uploads, reuse the SSH login, retain source names and keep the current terminal tab. Deselect symbolic links before batch download. Matching directories merge and matching regular files overwrite; invalid local names, destination links/type collisions and changed source types fail that item and the queue continues. Local filesystem name/case rules apply. **Stop transfers** cancels the active process and discards queued entries; partial copies remain. Completion counts distinguish uploaded/downloaded, failed and cancelled entries.

**Delete selected** reviews the full list before deleting each entry (folders include all contents). It keeps the reviewed directory and names even if a path is typed later, continues after individual errors, and retains failed/unprocessed selections for review. **Stop after current entry** prevents the next deletion; it cannot undo or interrupt a deletion request already sent. Results show deleted, failed and unprocessed counts. Deletion is disabled during this pane’s transfer queue. Batch operations are not atomic; the per-tree traversal limits apply separately to each selected folder.

Use a folder’s download icon to copy its tree into a selected local directory. The source folder name is retained in both directions. Existing folders are merged, matching files are overwritten, and unrelated destination files are retained. Hidden files and empty folders are included regardless of the pane’s visibility filter. Symbolic links encountered inside the source tree are skipped; selecting a symlink as the tree root is rejected. Preflight rejects special files, incompatible destination types and existing destination symlinks at paths to be written. It checks up to 10,000 entries / 32 levels before starting; stalled SFTP preflight requests time out after 20 seconds of inactivity. The check and copy are separate operations, so do not change either tree during a transfer. Failed or interrupted transfers may leave partially copied files; transfers are not transactional. Per-byte progress, resume/retry and a consolidated transfer manager are still planned.

Use an entry’s **Properties and permissions** icon to inspect its type, exact byte size, numeric UID/GID, access/modification times and symbolic-link target. Files and directories support owner/group/others rwx checkboxes, setuid/setgid/sticky bits, and synchronized 3/4-digit octal input. Apply changes only after reviewing them; changes affect one entry, without recursion. Directory size is the filesystem-reported size, not a recursive contents total. The server must advertise `lsetstat@openssh.com` v1 for permission changes; other servers and links/special files remain read only. Permission changes preserve file identity and contents, including hard-link relationships, and may affect ACL interpretation according to the server filesystem. DATerm checks current metadata against the displayed snapshot before applying and verifies the returned mode. This is an optimistic check, without an atomic lock: concurrent replacements can still race, parent path components can change, and a lost response can leave the outcome uncertain. Reopen properties after an error or conflict. Owner/group changes, recursive chmod, ACL editing and name lookup for UID/GID remain planned.

Use a regular file’s **Edit contents** icon in the macOS/Linux SFTP pane to edit UTF-8 text in the current workspace, without opening another terminal tab. The editor supports files up to 2 MiB, preserves UTF-8 BOM and consistent LF/CRLF line endings, and rejects binary data, mixed/lone-CR newlines, symlinks and special permission bits. **Save to server** (Cmd/Ctrl+S) checks the original contents and size/owner/group/mode/mtime before writing and again before replacement. A conflict or transfer failure retains the draft. **Copy draft** remains available after disconnect; closing a changed draft requires an explicit discard. Drafts are held in memory and are not recovered after a crash or force quit.

Saving requires the server’s `posix-rename@openssh.com` v1 extension and permission to create a temporary file in the same directory. It writes an exclusive temporary file, preserves owner/group and rwx permissions, then replaces the original. ACLs, extended attributes and hard-link relationships are not preserved; use another tool for files that require those properties. Failed writes attempt to remove the temporary file, but a lost connection can leave `.daterm-edit-*.tmp` on the server. Revision checks are optimistic: SFTP has no atomic compare-and-swap here, so another writer can still race between the final check and rename. A disconnect during rename can leave the save outcome uncertain; inspect the remote file before retrying. Saving is not a crash-durability guarantee. Syntax highlighting, encoding conversion, multiple editor buffers and automatic recovery are still planned.

The app calls existing `ssh` and `sftp` executables. Windows requires **OpenSSH Client** in Optional Features; Linux requires `openssh-client` or equivalent. macOS includes the client. Remembering passwords on Linux requires an unlocked Secret Service provider (for example GNOME Keyring or KWallet with its Secret Service enabled); a missing or locked vault reports an error while manual login remains available. Your existing SSH configuration and known-hosts files still apply.

In the server editor, **SSH gateway / jump host** selects a saved server to connect through. That gateway can itself use another gateway. The server page shows the complete route; cycles, missing gateways and chains longer than 8 gateways are rejected. Change dependent servers before deleting a gateway. Each hop uses its own authentication settings and host-key checks. SSH, SFTP console and transfers follow the same route; the macOS/Linux file pane reuses the established SSH connection. If a password prompt cannot uniquely identify a hop (for example the same user/hostname on different ports, or a generic keyboard-interactive prompt), DATerm asks manually and neither retrieves nor saves a password for that prompt. Gateway key passphrases use the login dialog. Destination settings can still read OpenSSH configuration; generated gateway aliases use only their saved profile settings.

Expand **Thiết lập SSH nâng cao** (Advanced SSH settings) in the server editor to set compression, keepalive interval (0 disables it) and maximum missed replies. Defaults remain 30 seconds / 3 replies, compression off. Agent forwarding is off by default; enable it only for a trusted server, since it can use the forwarded agent to authenticate elsewhere during that session. These choices are independent of the authentication method. Compression and keepalive also apply to gateway hops using each gateway’s own profile.

SSH tunnel rules are configured per server under **SSH tunnel**. Add local (`-L`), remote (`-R`) or SOCKS (`-D`) listeners with an explicit address and port. Local connections reach the destination from the SSH server; remote connections reach it from this device; SOCKS clients choose their destination through the SSH server. Loopback (`127.0.0.1`) is the initial listen address. You can explicitly bind an IP, `localhost` or `*`; a non-loopback address may expose the listener to other devices, and remote listening also depends on the server’s `GatewayPorts` policy. Up to 20 rules are allowed per profile, with ports 1–65535; overlapping listeners in the same local/remote namespace are rejected. IPv6 addresses are entered without brackets. Unix-domain socket forwarding, remote dynamic SOCKS and automatically allocated remote ports are not implemented yet.

Configured rules start with an SSH terminal, including reconnect, duplicate or explicitly restored sessions. **Open tunnel only** starts a separate tab without a remote shell, startup command, environment or agent forwarding. Authentication and host-key confirmation use the normal dialog, including key passphrases. These tabs are read-only output views; use Disconnect/close to stop them. SFTP and intermediate gateways do not start the profile’s forwarding rules. Each SSH/tunnel session owns its listeners: opening another session with the same ports may fail with an address-in-use error. OpenSSH exits when initial forwarding setup fails; it cannot prove that a destination is reachable or will remain reachable. Process-running status is not a tunnel health check. Disconnecting the owner closes its listeners. Rules are included in DATerm JSON v4 exports and shown in import previews; import itself never opens listeners. A separate global tunnel dashboard, live health indicators and per-rule start/stop within a running session remain planned.

A saved SSH command replaces the default interactive shell; the session ends when it finishes. To keep a POSIX shell after a command, explicitly end your command with `exec "$SHELL" -l`. Commands run only for SSH terminals, including newly duplicated/restored/reconnected terminals. They do not run for SFTP or intermediate gateways. Environment variables use one `NAME=value` per line, preserve spaces/quotes/Unicode, and require the server’s `AcceptEnv` policy to allow them. Names must be unique, with up to 50 variables / 8192 bytes. Control characters and `${` local expansion are rejected; `%` is sent literally across supported OpenSSH versions. Commands and environment values are plain text in local configuration and JSON exports; do not put credentials there. Import previews show them without running them.

Use **Import connections** / **Export JSON** above the sidebar server list to move saved connection settings between installations. DATerm JSON uses `format: "daterm-connections"` and a `hosts` array of settings. Exports use `version: 1` for direct connections, or `version: 2` when gateways are present; profiles with agent authentication or advanced settings use `version: 3`; profiles with SSH tunnel rules use `version: 4`. For gateway profiles, optional `jumpHost` values are zero-based indexes into that array. Older DATerm versions reject unsupported format versions. Import assigns fresh IDs and preserves the gateway relationships; select all gateway dependencies along with their target connections. Files are limited to 16 MB and the resulting workspace to 2,000 servers. Review each imported entry and select the ones to add. Import never starts a connection; existing profiles and active tabs are retained. Invalid documents and unsupported format versions are rejected before saving. The exported file is unencrypted and includes notes and local key paths; passwords must be entered again after import.

OpenSSH import reads a selected file without invoking `ssh`, executing directives or reading private-key contents. It discovers explicit `Host` aliases, applies matching `*` / `?` / negated Host patterns and first-value precedence, and maps `HostName`, `User` (defaulting to the current local username), `Port`, one `IdentityFile`, named `ProxyJump`, compression, agent forwarding and keepalive into profiles under the **OpenSSH** group. Missing keepalive retains OpenSSH’s disabled default. A single named `ProxyJump` can refer to another imported alias with its own gateway, up to DATerm’s route limit. Missing, cyclic, unsupported or omitted gateway dependencies exclude their dependent hosts too. The selectable preview lists omitted hosts and their reasons; it never connects automatically. DATerm profiles use one fixed authentication mode: a key path maps to SSH key, `IdentityFile none` to agent, and explicit password-only configuration to password. Authentication fallback is not preserved; check the preview before importing. An unspecified authentication mode, multiple identities, unsupported directives/values, multi-entry or inline `user@host:port` ProxyJump expressions are reported rather than guessed. `Include` and `Match` currently reject the whole file, including `Match exec`; use a static Host file. `%n`, `%h`, `%r`, `%p`, and `%%` are expanded in supported fields; other tokens and environment substitutions are rejected. Imports are limited to 16 MB, 20,000 lines, 64 KB per line, 256 KB of Host patterns and 2,000 explicit aliases. JSON exports remain DATerm JSON, not OpenSSH config.

There is no backend service, cloud sync, analytics or telemetry. Host configuration is **unencrypted local JSON**, including hostnames, usernames, notes and key paths. Private-key contents and passphrases are not stored in that JSON. Terminal scrollback remains in memory; shells and the operating system can retain their own history and diagnostics. See [SECURITY.md](SECURITY.md).

| OS | Host configuration |
| --- | --- |
| macOS | `~/Library/Application Support/DATerm/hosts.json` |
| Windows | `%APPDATA%/DATerm/hosts.json` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/DATerm/hosts.json` |

On Unix, directory/file modes are `0700`/`0600`. Windows inherits the profile ACL. Writes are atomic; invalid configurations are preserved. Saved user connections remain local and are never included in source exports.

## Development

Use Node.js 22+ and Rust stable, with the native [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for each OS: Apple Command Line Tools on macOS, Microsoft C++ Build Tools and WebView2 on Windows, or GTK3/WebKitGTK 4.1 development libraries on Linux.

```sh
npm ci
npm run dev
npm run check
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run build
```

Build on each target OS; executables are not interchangeable. `.github/workflows/desktop.yml` (continuous integration) and `.github/workflows/release.yml` (releases) build each OS separately.

## Releases

Two workflows build DATerm. Neither commits, bumps a version or pushes to `main`.

- `.github/workflows/desktop.yml` is continuous integration for pushes to `main`, pull requests and manual runs. It builds, tests and scans the installers, has no access to signing secrets and publishes nothing. To reduce Actions usage it builds only Windows x64 and macOS Apple Silicon by default; enable **Build all platforms** in **Actions → DATerm desktop → Run workflow** to add macOS Intel and Linux x64.
- `.github/workflows/release.yml` builds, signs and publishes a release. It runs only for a pushed tag named `v<version>` whose commit is already on the default branch, and it builds every supported platform:
  - Windows x64: NSIS `.exe` installer.
  - macOS Apple Silicon (arm64) and macOS Intel (x64): `.dmg` installer and `.app` in `.zip`.
  - Linux x64: `.deb` and `.AppImage`.
  - Allowlisted source archive and SHA-256 checksums.

To publish a version:

1. On a branch run `npm run version:patch` (or `version:minor` / `version:major`), review the synchronized manifest changes and merge them through a pull request. `npm run check` rejects inconsistent versions.
2. Tag the merged commit on the default branch and push the tag:

   ```sh
   tag="v$(node -p "require('./package.json').version")"
   git tag "$tag" && git push origin "$tag"
   ```

   The workflow rejects a tag that differs from `v` plus the app version and a commit that is not on the default branch.
3. Approve the run for the `release` environment when GitHub asks. It asks before the build jobs, which receive the signing key, and again before the publish job, which receives the update-repository token and write access to releases.

Releases stay in draft until every build job and asset upload succeeds. Rerunning the publish job resumes a draft and replaces same-name assets, avoiding duplicate-name upload failures. Already published releases are left unchanged; use the next version for a correction.

CI scans the source archive, packaged frontend, extracted installers and signed updates before uploading build artifacts. A finding or scan failure blocks the release. The publish job verifies the uploaded files against the successful scans before sending them to GitHub Releases. The GitHub settings that protect the signing key (environment, tag and branch rules) are listed in [SECURITY.md](SECURITY.md#release-pipeline).

The packages use ad-hoc macOS signing and have no Developer ID notarization or Windows Authenticode signature. Linux retains the upstream GTK dependency warnings described in `SECURITY.md`; the separate audit workflow continues to report them.

### In-app updates

Choose **DATerm → Check for Updates…** or use the matching button at the bottom of the sidebar. DATerm checks for a newer version, downloads and verifies the signed package, installs it, and reopens automatically. Close running terminals and SSH sessions and let file transfers finish first. Depending on the install location and platform, the operating system may request permission to install.

In-app updates use the macOS application archive, Windows NSIS installer, or matching Linux AppImage or Debian package. Install macOS DATerm into Applications before updating. Release builds also cover macOS Intel and Linux, so every supported platform receives the update.

To enable signed updates in GitHub Actions:

1. Generate a Tauri updater key outside the checkout with `npm exec -- tauri signer generate --write-keys "$HOME/.tauri/daterm.key"`. Back up the private key and reuse it for future releases.
2. Create a GitHub environment named `release` (**Settings → Environments**), add required reviewers, and limit its deployments to the tag rule `v*`. Add the secrets `TAURI_SIGNING_PRIVATE_KEY` (the contents of `daterm.key`), `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (if you chose a password) and `DATERM_UPDATE_REPO_TOKEN` to that environment, not to the repository.
3. Initialize a separate public GitHub repository with a default branch for the update feed. Set the repository Actions variables `DATERM_UPDATE_REPO` to its `owner/name` and `DATERM_UPDATE_PUBLIC_KEY` to the contents of `daterm.key.pub`. Make `DATERM_UPDATE_REPO_TOKEN` a fine-grained token with Contents write access to that one repository and an expiry date. The workflow publishes only signed update packages and their metadata there; installers, the source archive and checksums stay in the DATerm repository's release.
4. Push a release tag as described above and approve it. Install the first build with updates enabled manually. That build can install subsequent compatible releases using the in-app button.

On macOS, `bash build.sh --bundles app --ci` uses Command Line Tools and ad-hoc signs the `.app`. `bash test.sh` runs JavaScript/Rust checks. Scripts use the optional isolated toolchain in `.build/` if present, otherwise Rust in PATH. No shell profile or system Xcode selection is changed. `DATERM_DEVELOPER_DIR` overrides the developer-tools directory.

## Open-source distribution

Original DATerm code and icon use [MIT](LICENSE). Dependencies retain their own licenses. Preserve [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt), [DEPENDENCIES.json](DEPENDENCIES.json) and `licenses/` when distributing. Exact, unmodified MPL-2.0 dependency sources are included under `licenses/sources/`, checked against Cargo-lock checksums.

```sh
npm ci
npm run licenses
npm run export:source
```

`dist/DATerm-<version>-source.tar.gz` contains allowlisted app source, notices, tests and the CI, release and security workflows. It excludes Git history, parent projects, local hosts, SSH files, toolchains, caches and binaries. The release workflow attaches this archive and its SHA-256 checksum to the GitHub Release.

See [OPEN_SOURCE_REVIEW.md](OPEN_SOURCE_REVIEW.md) for review scope and unresolved warnings. macOS Apple Silicon has been built/run locally. Windows/Linux installers are built and tested on their respective GitHub runners; they are not run on the local Mac. Local binaries are not Developer ID/notarized or Authenticode releases.

## Shortcuts

| Action | macOS | Windows/Linux |
| --- | --- | --- |
| Add host | ⌘N | Ctrl+N |
| Local terminal | ⌘T | Ctrl+Shift+T |
| Close tab | ⌘W | Ctrl+Shift+W |
| Search hosts | ⌘K | Ctrl+Shift+K |
| Quick search | ⌘⇧P | Ctrl+Shift+P |
| Copy/paste | ⌘C / ⌘V | Ctrl+Shift+C / Ctrl+Shift+V; Windows also supports Ctrl+V |

Ctrl+C sends an interrupt to the terminal process.
