# Installing Tuffcode

## Build the installer

Requirements: Node 24, pnpm 11.3.0, and a Windows x64 host.

```sh
pnpm install --frozen-lockfile
pnpm --filter @tuffcode/desktop run build:win
```

The script builds the server bundle, the Electron main/preload/renderer output, and then
packages the NSIS installer. Artifacts land in `apps/desktop/dist/`:

- `Tuffcode-Setup-<version>.exe`
- `latest.yml`
- `Tuffcode-Setup-<version>.exe.blockmap`

`build:win:publish` runs the same build with `--publish always`, which uploads the three
files to the GitHub release for the current tag.

## Install

Run `Tuffcode-Setup-<version>.exe`. The installer is a per-user NSIS installer (`perMachine:
false`), so it does not require elevation, and it lets you choose the installation directory.

Silent install into a custom directory (the `/D=` argument must come last and must not be
quoted):

```bat
Tuffcode-Setup-0.0.0.exe /S /D=C:\Temp\Tuffcode
```

Uninstall silently with the generated uninstaller:

```bat
"%LOCALAPPDATA%\Programs\Tuffcode\Uninstall Tuffcode.exe" /S
```

## Code signing

Signing is environment-driven and optional. When `CSC_LINK` (a certificate path, URL, or
base64 blob) and `CSC_KEY_PASSWORD` are set, electron-builder signs the executable and the
installer. When they are absent the build completes unsigned. The release workflow reads both
from repository secrets, so an unsigned build only happens when the secrets are unset.

## Runtime layout

The packaged app keeps its mutable state outside the install directory:

- `~/.tuffcode/` holds `server.json`, the auth token, brain data, and secrets.
- `%LOCALAPPDATA%\Tuffcode\` holds logs, `tuffcode.db`, and worktrees.

The server bundle and the renderer build are shipped as extra resources under
`resources/server` and `resources/web`. `node-pty` is unpacked next to the server bundle so its
native prebuilds load outside the asar archive.

## Troubleshooting

### The server fails to start

Tuffcode shows an error dialog and quits when the bundled server cannot start. The dialog names
the failure: `Tuffcode server not found`, `Tuffcode could not start`, or `Tuffcode could not read
the server connection`.

- `server not found` means the bundle is missing. In a source checkout run `pnpm build:server`;
  for a packaged build, confirm `resources/server/server.js` exists next to the executable.
- `could not start` usually means the process exited early or missed the 10 second ready
  deadline. Read `%LOCALAPPDATA%\Tuffcode\logs\server.log` and `main.log` for the exit code and
  stderr.
- A locked `tuffcode.db`, a full disk, or another instance using the same `userData` directory
  can also stop startup. Close every Tuffcode window and retry.
- `could not read the server connection` means `~/.tuffcode/server.json` was unreadable or held a
  stale port. Close Tuffcode, delete that file, and start again.

`pnpm smoke:server` boots the bundle against temporary directories and reports the same
handshake failure without the UI.

### Windows SmartScreen

Unsigned builds trigger "Windows protected your PC" on first launch. Choose More info, then Run
anyway, or sign the build with `CSC_LINK` and `CSC_KEY_PASSWORD`. The warning means the
certificate is missing, not that the app is known to be unsafe.

### Logs and data

- `%LOCALAPPDATA%\Tuffcode\logs\`: `main.log`, `server.log`, and `adapter.log`, rotated at 2 MB
  with five files per channel. Secrets are redacted before writing.
- `%LOCALAPPDATA%\Tuffcode\tuffcode.db`: SQLite state for projects, threads, messages, events,
  brain entries, checkpoints, and providers.
- `%LOCALAPPDATA%\Tuffcode\worktrees\`: one worktree per thread under the configured worktree
  root, which defaults to this directory.
- `~/.tuffcode\`: `server.json`, `token`, `secrets.bin`, and `brain\`.
- Settings > About > Export diagnostics writes a redacted JSON snapshot with versions, counts,
  paths, settings, and warnings to the logs directory.

Set `TUFFCODE_HOME` to move the home directory. `TUFFCODE_USER_DATA` moves the Electron profile
and its single-instance lock; `LOCALAPPDATA` moves the database, logs, and worktrees.

## Linux

This section describes the round 9 release. The build command, the Linux target in
`electron-builder.yml` and the icon set arrive with the Linux packaging pull request (#50), so a
checkout of `main` alone does not have `build:linux` yet. Merge this document after that one.

### Build

Requirements: Node 24, pnpm 11.3.0, and Ubuntu 24.04 x64. No compiler is needed because
`node-pty` ships a linux-x64 prebuild.

```sh
pnpm install --frozen-lockfile
pnpm build:server
pnpm --filter @tuffcode/desktop run build:linux
```

Artifacts land in `apps/desktop/dist/`:

- `Tuffcode-<version>-x86_64.AppImage`
- `Tuffcode_<version>_amd64.deb`
- `latest-linux.yml`

The AppImage carries an embedded block map, so no `.AppImage.blockmap` file exists; the deb has
neither. Windows keeps its `Tuffcode-Setup-<version>.exe`, `latest.yml` and `.exe.blockmap`.

### Install

```sh
sudo apt install ./Tuffcode_<version>_amd64.deb
```

The deb installs to `/opt/Tuffcode`, adds `/usr/bin/tuffcode`, a desktop entry at
`/usr/share/applications/tuffcode.desktop`, icons under `/usr/share/icons/hicolor`, and, when
AppArmor is enabled, a userns profile at `/etc/apparmor.d/tuffcode`. Remove it with
`sudo apt remove tuffcode`; `sudo apt purge tuffcode` also drops the profile.

The AppImage needs no install:

```sh
chmod +x Tuffcode-<version>-x86_64.AppImage
./Tuffcode-<version>-x86_64.AppImage
```

If FUSE2 is unavailable, run it with `APPIMAGE_EXTRACT_AND_RUN=1`.

### Sandbox

The deb keeps `chrome-sandbox` at 0755 and relies on the AppArmor profile, because Ubuntu 24.04
restricts unprivileged user namespaces. The AppImage ships no profile and falls back to
`--no-sandbox` from its `AppRun` when `unshare` is unavailable. Running the app as root requires
`--no-sandbox`; that is a development workaround, never a supported configuration.

### State and logs

- `${XDG_DATA_HOME:-~/.local/share}/Tuffcode/tuffcode.db`: SQLite state.
- The same directory holds `logs/` and `worktrees/`.
- `~/.tuffcode/`: `server.json`, `token`, `secrets.bin`, `brain/`.
- Set `TUFFCODE_HOME` to move the home directory, `TUFFCODE_USER_DATA` for the Electron profile,
  and `XDG_DATA_HOME` for the database, logs and worktrees.

### Updates

AppImage builds update themselves through `latest-linux.yml`; deb builds update through the package
manager. `TUFFCODE_UPDATE_URL` points a packaged build at a different feed, which is how a local
`N` to `N+1` update is tested. The channel selector offers stable, beta and nightly, and only the
latter two accept a prerelease or a downgrade.

### Notifications and secrets

Notifications need a running notification daemon; without one the app reports that the daemon did
not show the message instead of claiming success. Provider keys use the OS secret store, so a
session with no unlocked keyring (GNOME Keyring or KWallet) reports the backend and refuses to
store credentials rather than writing them in plaintext.
