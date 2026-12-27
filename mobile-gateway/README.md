# Alma mobile gateway

Alma owns the desktop end of the mobile.v1 connection. Build, test and package
it from the Alma checkout. The phone still uses the existing pairing URI,
TLS trust, session protocol and Android update channel.

## Ownership

- `protocol/` contains the TypeScript contract, JSON schema and compatibility
  tests for mobile.v1 up to minor 37. Keep the phone's Dart implementation
  compatible. Coordinate changes to the wire format with the mobile client.
- `src/alma-host.ts` starts the local HTTP service and TLS listener.
  `src/integrations/alma/` uses Alma's HTTP and WebSocket APIs. Alma owns
  threads, provider credentials, model selection and native DSH ACP execution.
  Building the gateway needs no DSH installation. Running a native DSH turn
  still requires the configured agent on the desktop.
- `desktop-native/internal/mobilehost/` supervises one process per enabled
  profile. The MyGo settings page owns pairing. The existing loopback panel
  and ZCode ACP entry remain available for compatibility.
- The original mobile.v1 sources came from the dsh-remote and mobile-protocol
  packages of dsh-mobile, based on `105b8779163eef1828d57d1ad930c2b76d2f863a`
  with local Alma integration changes. See [LICENSE](LICENSE). The Alma
  manifest fingerprints the actual build inputs, including uncommitted files.

## New DSH conversations

From 0.28.8, Alma reads the selected DSH profile when the gateway starts.
The profile reports its configured model route, default permission and
selectable presets without starting a conversation. An enabled DSH model
selected in Alma takes precedence over the profile route. The desktop
shares concurrent reads for up to one minute and invalidates the result
when the launch configuration or a provider patch changes.

Paired devices with both session read and control scopes receive these
choices in `hello.new_session`. If the read fails or the model is unavailable,
the gateway omits the preview. It never invents a preset or silently
selects another Agent. A fresh create receipt can include
`initial_permissions` for that model. Reusing a thread or changing its
settings never updates the desktop default. These values are for display only.
The phone checks the created session and confirms explicit choices before
sending the first prompt. Older phones can ignore both optional fields.

## Windows folders and titles

Starting with 0.28.5, devices with full control and access to all workspaces
can browse local drives, create a folder and register it from the phone.
Selected-workspace, chat-only and read-only grants cannot use these operations.
The gateway uses the local Windows PowerShell drive list to exclude mapped
shares, rejects junctions and UNC paths, and uses Alma's folder and workspace
APIs for listing, creation and registration. An existing folder can be selected
again without creating a second workspace. The phone refreshes capabilities
on reconnect.

New threads use Alma's `New Chat` marker. The phone shows a short preview
after the first confirmed send while Alma generates the title. An older
`新会话` draft asks Alma for a title on its first confirmed mobile message.
Manual titles take precedence.

For an existing Windows profile, preview an offline repair from the repo root
with Node 24.11.1. Quit Alma and wait for its server to exit before applying
or rolling back. Use a new private undo filename for each repair.

```powershell
$db = Join-Path $env:APPDATA 'Alma/chat_threads.db'
$undo = Join-Path $env:APPDATA 'Alma/mobile-host-v2/title-repair-0285-undo.json'
node mobile-gateway/scripts/repair-titles.mjs preview $db
node mobile-gateway/scripts/repair-titles.mjs apply $db $undo
# Only if the repair needs to be reversed
node mobile-gateway/scripts/repair-titles.mjs rollback $db $undo
```

The repair uses the first nonblank mobile user text locally, capped at
48 characters. It skips empty, manually named, generating, private, deleted
and child threads. It changes only the title and saves IDs and title hashes
for rollback. Rollback skips titles that have since changed.

## Build and verify

Use Node 24.11.1 for Windows packaging. Run these commands at the Alma root.
The peer setting matches the checked-in lockfile even on machines configured
to disable automatic peer installation globally.

```powershell
pnpm install --frozen-lockfile
pnpm check:gateway
pnpm test:gateway
pnpm build
Push-Location desktop-native
go test -count=1 ./cmd/almapack ./internal/mobilehost
go vet ./cmd/almapack ./internal/mobilehost
Pop-Location
pnpm package -target windows/amd64 -installer=false -skip-feed -self-test -out D:\alma-check
```

`pnpm dev` and `pnpm build` rebuild the gateway. `pnpm build:gateway` alone
emits `dist/lib/`, package metadata, checksums and a manifest. Keep `dist/`
out of version control. The packager runs a fresh build and verifies the
manifest, file digests and entry points before staging `alma-server/mobile-host/`.
It probes the bundled Windows Node runtime for SQLite, TLS, WebSocket and
module loading. A short output path avoids legacy Windows tool path limits.

For an explicit build of a previously reviewed artifact, supply all three
environment variables `ALMA_MOBILE_GATEWAY_DIR`, `ALMA_MOBILE_GATEWAY_VERSION`
and `ALMA_MOBILE_GATEWAY_SHA256` (the SHA-256 of manifest.json from the trusted
build record). A partial pin fails packaging. Clear these variables for a
source build. Development overrides `ALMA_MOBILE_HOST_CMD` and
`ALMA_MOBILE_HOST_SCRIPT` do not select the packaged runtime.

## Upgrade and rollback

1. Keep the previous app directory intact. Set `ALMA_GATEWAY_PREVIOUS_DIR`
   to its `alma-server/mobile-host` folder and run `pnpm test:gateway`.
   The CLI test pairs a temporary device, sends a message, kills the old
   process, starts the new gateway, then starts the old gateway again.
   It checks the same CA, port, access grant, history, command receipt,
   owner isolation and revocation. With the variable unset it tests restarts
   of the current build only.
2. Check the local build using a disposable phone binding. Verify the native
   agent, four permission options, model and reasoning changes, first and
   follow-up replies, and matching trace IDs without message text. Verify the
   authenticated APK against the existing feed digest. Publishing the phone
   app is a separate operation.
3. Let active turns finish. Quit Alma, wait for the gateway to exit and launch
   the new app. Keep the existing data directory. On Windows the default is
   `%APPDATA%\Alma\mobile-host-v2`. It includes the opt-in, paired devices,
   delivery database, TLS authority and LAN port. The loopback port and owner
   token are ephemeral. Never attach a test process to this directory.
4. Check the gateway's loopback `/health` using the current `host-port`.
   Expect the packaged version, connected upstream, ready TLS and matching
   Alma server identity. Confirm previous grants and history are visible.
   If the check fails, quit the new app and start the saved app directory
   against the same profile. Never clear the profile or rotate the CA as
   part of a binary rollback.
