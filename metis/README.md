# Metis development preview

This branch starts at Zotero 10.0.2, commit `d9e553b60cf0a06aac3029e7117c5666b6cc1e6a`. The original desktop client remains at the repository root. Its Git tree pins the translators, reader, editor, styles and locales. The upstream test corpus includes `test/tests/data/book_and_child_note.ris`, `journalArticle.js`, `apa.csl`, annotated PDF samples and RTF scan documents. The Metis service lives in this directory.

## Standalone desktop

The Electron desktop client starts the same API and a private MySQL instance in the user profile. MySQL listens on a Unix socket or Windows named pipe. The library, database credentials and attachment store survive application restarts. The window signs in through Electron's isolated preload bridge. The packaged Linux app includes Electron, MySQL, the API and CSL bundles and runs without Node, Docker or an external database installation.

Metis protects its local API token and MySQL credentials with macOS Keychain, Windows DPAPI, or a Linux Secret Service provider. On first open with an available provider it upgrades older settings in place, preserving the library ID, port and credentials. A failed unlock leaves the saved profile intact. Linux sessions without a system provider keep credentials in the user-only settings file and can migrate when a provider becomes available. Protected profiles depend on the original OS account and its credential store. [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)

To transfer a desktop library, sync pending edits, then choose **File → Back Up Library…** and select the parent folder for the new archive. Copy the entire archive to the other machine. In an empty Metis profile, choose **File → Restore Library…**, select that archive folder, and let Metis restart. The archive keeps the original library and reference IDs, member records, notes, annotations, managed PDFs and retry history. The new profile uses its own local API token and MySQL credentials. Keep the archive with your private research files. [Service backup and restore commands](#back-up-or-migrate-a-library)

### Connect the desktop to a shared library

Open **Library connection** and enter the server's HTTPS origin, the library ID, and a reader, editor, or owner access token. Loopback HTTP also works for a server running on the same machine. **Remember this connection** reopens the selected shared library at startup and stores the token with the system credential store. **Use local library** switches back to the private desktop library.

For a library that uses institutional sign-in, enter its public server address and library ID, then choose **Sign in with your institution**. Complete the sign-in in your system browser and return to Metis. Remembering the connection keeps the desktop session in the system credential store for up to eight hours. Sign in again with the same account to resume pending drafts after session expiry or reauthorization. [Institutional sign-in](#institutional-sign-in)

The desktop saves recent reference and collection views for the selected shared library. Open a reference once while connected to make its details and shared note snapshot available offline. Use **Keep offline** beside a PDF or in its reader to store its verified bytes. The reader can save the exact PDF opened through a transferred link, including when a related reference holds the file. Each shared library connection can keep eight PDFs of up to 32 MiB each. Metis preserves their reference details, recent annotation pages, and resolved PDF and annotation links separately from ordinary browsing. Open the link and its annotation page online to save its location before reopening it offline. This also fills in the viewing context for PDFs kept with an older desktop version. Removing an offline PDF also removes its kept viewing context. When a startup view is missing from the cache, pending drafts remain available to download and the desktop opens the library automatically when the gateway recovers. [Electron credential storage](https://www.electronjs.org/docs/latest/api/safe-storage)

When the desktop receives an annotation deletion, it removes the annotation from saved pages and links. The offline copy of the PDF and its other saved annotations remain available. When the desktop reconnects after closing, it resumes the shared library’s change feed from its last saved position and applies missed deletions.

The shared desktop library keeps up to four recently read pages of research history and sixteen completed finding views for offline use, with a 512 KiB limit per view. Open a finding and its cited page while connected, and keep a copy of the PDF, to return to the evidence or a saved page note offline. Research history indicates when it is showing a saved copy. Starting research, reviewing metadata proposals, and saving a finding as a page note require a connection.

Editors can stage new references, update saved references, attach PDFs, edit shared notes and PDF annotations, and organize collections while disconnected. Metis replays those drafts when the server reconnects, using revision checks for bibliographic fields, annotations and collections and CRDT updates for shared notes. Drafts are scoped to the server, library ID, and credential. [Offline reference edits](#offline-reference-edits)

Build a Linux desktop package on the target architecture from the checkout root. Install `uv` and `objdump` to bundle the Zotero importer. On Debian and Ubuntu, `binutils` provides `objdump`. The installed app includes the importer and its Python runtime. [uv installation](https://docs.astral.sh/uv/getting-started/installation/) · [PyInstaller platform support](https://pyinstaller.org/en/stable/usage.html)

```sh
git submodule update --init styles chrome/content/zotero/locale/csl
cd metis
npm ci
desktop/linux-mysql.sh build-mysql
METIS_MYSQL_HOME="$PWD/build-mysql" npm run package:desktop
desktop/debian.sh "build/desktop/Metis-linux-$(node -p 'process.arch')" build/metis.deb
```

The staging script uses Docker at build time to extract the MySQL Community Server files and licenses. METIS_MYSQL_IMAGE can pin the official image by digest. A clean MySQL distribution with its server binary, shared libraries, message resources and licenses can also be supplied through METIS_MYSQL_HOME. Install the resulting Debian package to register Metis in the application menu and install its Chromium sandbox helper. Development launches can use `METIS_MYSQL_HOME=/path/to/mysql npm run desktop`. METIS_DESKTOP_PROFILE selects a separate profile for testing.

The Debian builder sets the package architecture from the bundled Linux executable and checks that the sandbox, Chromium crash handler, MySQL server, and bundled Zotero importer match. Package inspection can run on either host architecture. Run the installed desktop tests on the architecture being released.

Once `.github/workflows/metis.yml` is present on the fork's default branch, dispatch **Metis database and API contracts** from the candidate ref to build the Debian installers on native AMD64 and ARM64 runners. Each job installs its own package, checks the installed application against the checkout, and exercises the private database, transferred PDF links, and shared library. Download the corresponding `metis-linux-<arch>-installer-<commit>` artifact and run `sha256sum --check Metis-linux-<arch>.deb.sha256` in the extracted artifact directory before using that installer. [GitHub manual workflow requirements](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)

Run the same installer and desktop checks on a disposable native Debian or Ubuntu host with the candidate checkout, initialized citation submodules, Node dependencies, and `uv`. Install `xvfb` and `gnome-keyring`, then run `npx playwright install --with-deps chromium` from `metis`. Set `DATABASE_URL` to a disposable PostgreSQL database. As a regular user with `sudo`, pass the candidate archive to the verifier. It installs the archive under `/opt/metis`, checks that a reinstall repairs older directory modes, and runs the desktop tests with a fresh keyring.

```sh
deploy/verify-debian.sh /path/to/Metis-linux-amd64.deb
```

Feature-branch pushes run the contract job. Pull requests, default-branch pushes, tags, and manual dispatches also run the native installer and hosted failover matrices.

On an Apple Silicon Mac, stage the pinned MySQL distribution, build the `.app` and create a disk image with an Applications shortcut. Run these commands from `metis` after setting up its npm dependencies, `uv` and the CSL submodules above.

```sh
node desktop/fetch-mysql.mjs build/mysql
METIS_MYSQL_HOME="$PWD/build/mysql" npm run package:desktop
node desktop/installer.mjs
```

On Windows x64, install Inno Setup 6.3 or newer and the Microsoft Visual C++ v14 x64 Redistributable. Use PowerShell from `metis` after setting up the same npm dependencies, `uv` and CSL submodules. Setup installs Metis into the current user's Programs directory and registers a Start menu entry. On upgrade, Setup copies the replacement files before removing obsolete files from the installed application payload. The user profile lives separately from the installation. [Microsoft Visual C++ Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist/)

```powershell
node desktop/fetch-mysql.mjs build/mysql
$env:METIS_MYSQL_HOME = Join-Path $PWD 'build\mysql'
npm run package:desktop
node desktop/installer.mjs
```

Run the Windows installer check on a disposable account using the candidate checkout, initialized citation submodules, Node dependencies, and `uv`. From `metis`, pass the setup executable to the same verifier used in CI. It installs Metis for the current user, checks the installed payload, and tests that reinstalling preserves the private library and removes obsolete application files.

```powershell
.\deploy\verify-windows.ps1 -Installer .\build\installers\Metis-0.1.0-x64-setup.exe
```

Installers are written to `metis/build/installers`. MySQL 8.4.13.1 archives are verified against pinned SHA-256 digests before extracting server binaries, libraries, messages and license notices. The staging script also accepts an existing copy as its third argument after `darwin-arm64` or `win32-x64`. [MySQL Community Server downloads](https://dev.mysql.com/downloads/mysql/8.4.html)

For Mac release builds, set `METIS_MAC_SIGN_IDENTITY` before packaging and creating the disk image. Set `METIS_MAC_NOTARY_PROFILE` to an Xcode `notarytool` Keychain profile to submit the signed image and staple the ticket. For Windows release builds, set `METIS_WIN_CERT_THUMBPRINT` to an installed Authenticode certificate before creating the installer. A Windows SDK SignTool on `PATH` is used by default. `METIS_WIN_SIGNTOOL` and `METIS_ISCC` accept explicit tool paths. [Apple notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) · [Microsoft SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)

Use `node desktop/installer.mjs --signed-release` when preparing an installer for distribution. On macOS set the signing identity and notarization profile. On Windows set the Authenticode certificate thumbprint. The builder checks the app payload against the checkout before signing. It moves the finished installer into `build/signed-installers` after its native checks pass, including Gatekeeper assessment for the notarized Mac image and timestamp verification for the Windows application and setup program.

### Verify a signed desktop upgrade

On a disposable native desktop test account, check out the source used to build the candidate, initialize the citation submodules, and run this from `metis` with `npm ci` already complete. Pass the previous release's installer and then the candidate's installer. Use `.dmg` files on Apple Silicon or `-setup.exe` files on Windows x64. On Windows, install the Visual C++ runtime and make Windows SDK SignTool available on `PATH` or through `METIS_WIN_SIGNTOOL`. The Windows setup updates the Metis application registration for the signed-in user.

```sh
node desktop/native-upgrade.mjs /path/to/previous-installer /path/to/candidate-installer
```

The test checks Apple's notarization ticket and Gatekeeper assessment or Windows Authenticode signatures and timestamps. It installs the two releases in the same location and uses one private test profile. Before launching the candidate, it compares the installed application source, browser bundle, citation styles, and citation locales with the checkout. The candidate must be newer and its version must match the checkout. The test checks that the protected credentials, library and reference IDs, shared note, page annotation, and complete PDF bytes survive the upgrade. The candidate's installed link handler must select the exact saved annotation in the existing window. The candidate must also accept edits and reopen the library after a restart. [Apple disk image assessment](https://developer.apple.com/library/archive/technotes/tn2206/_index.html) · [Microsoft SignTool verification](https://learn.microsoft.com/en-us/windows/win32/seccrypto/using-signtool-to-verify-a-file-signature)

Local verification covers Ubuntu ARM64 library creation, clean restart, busy API port, recovery after killing the private database, and upgrading an older packaged build to GNOME Keyring. The native CI jobs cover installation from the Mac disk image and Windows setup program, including Windows reinstall. Verification with signed release artifacts on both native platforms remains open.

### Verify signed upgrades in GitHub Actions

Once the **Metis signed release upgrade** workflow is on the default branch, dispatch it from the candidate release tag. The previous and candidate GitHub Releases must each expose one matching signed asset to the workflow. It looks for `Metis-*-arm64.dmg`, `Metis-*-x64-setup.exe`, or `*.xpi`, depending on the target. The native runners verify the installer signatures before installation. The Firefox runner starts its own disposable PostgreSQL database and verifies a permanent connector upgrade with a queued capture. [Manually running a GitHub workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) · [GitHub release asset download](https://cli.github.com/manual/gh_release_download)

Run the workflow once per target. Set `CANDIDATE_TAG` and `PREVIOUS_TAG` to the corresponding source release tags and `METIS_RELEASE_REPO` to the Metis fork that hosts both releases, such as `reubenduncan/metis`.

```sh
gh workflow run metis-signed-upgrade.yml --repo "$METIS_RELEASE_REPO" --ref "$CANDIDATE_TAG" \
  -f target=macos-arm64 -f previous_release="$PREVIOUS_TAG" -f candidate_release="$CANDIDATE_TAG"
```

Use `windows-x64` or `firefox` for the other targets.

## Run the single-library service

Use Node 22 or later and a dedicated database. Startup applies versioned migrations. The database account needs permission to create tables and, on MySQL, to create triggers under the server's binary logging policy.

```sh
cd metis
git submodule update --init ../styles ../chrome/content/zotero/locale/csl
npm ci
export DATABASE_URL='mysql://metis:password@127.0.0.1:3306/metis'
export METIS_LIBRARY_ID="$(node -p 'crypto.randomUUID()')"
export METIS_TOKEN="$(node -p 'crypto.randomBytes(32).toString("hex")')"
npm start
```

Open http://127.0.0.1:8091 in a browser and enter the library ID and token. Use the library to search titles, organize collections and tags, download managed files, and generate an APA citation.

Keep the library ID and token for subsequent launches. PostgreSQL accepts a connection URL beginning with `postgresql://`. The service listens on loopback port 8091 by default. The token grants read and write access to the configured library.

## Self-host with Compose

From the checkout root, initialize the pinned citation bundles and create installation credentials once.

```sh
git submodule update --init styles chrome/content/zotero/locale/csl
node metis/deploy/init.mjs
docker compose -f metis/deploy/compose.yaml up -d --build --wait
```

Open http://127.0.0.1:8091 and sign in using the library ID and token in the private `metis/deploy/.env` file. Compose runs PostgreSQL and the application in separate containers with persistent database and file volumes. Set METIS_PORT to choose another loopback port. For an internal network, put an HTTPS reverse proxy with WebSocket upgrade support in front of the API. The installation token grants owner access. Issue separate credentials to collaborators and agents from **Team access**.

## Shared gateway for multiple libraries

Hosted mode routes library requests and live connections through a SQL placement directory. Each placement binds a library UUID to a shard. Use `METIS_TOPOLOGY_FILE` to configure the directory connection, each shard’s database and attachment storage, region label, and SQL pool size. Database connections come from environment variables named in the topology. The gateway shares one pool per configured shard. Every replica uses the same topology and can reach the same attachment store for each shard.

From the repository root, use the sample Compose topology to run two PostgreSQL shards locally. The directory, the two databases, and the managed files have separate persistent volumes.

```sh
git submodule update --init styles chrome/content/zotero/locale/csl
node metis/deploy/hosted-init.mjs
set -a
. ./metis/deploy/.env.hosted
set +a
hosted() { docker compose --env-file metis/deploy/.env.hosted -f metis/deploy/hosted.compose.yaml "$@"; }
hosted build api worker
hosted run --rm api node service/hosted.mjs migrate
METIS_TOKEN="$METIS_WEST_OWNER_TOKEN" hosted run --rm -e METIS_TOKEN api node service/hosted.mjs provision "$METIS_WEST_LIBRARY" west
METIS_TOKEN="$METIS_EAST_OWNER_TOKEN" hosted run --rm -e METIS_TOKEN api node service/hosted.mjs provision "$METIS_EAST_LIBRARY" east
hosted up -d --wait
```

Open http://127.0.0.1:8092 and sign in with either library ID and its matching owner token. Protect the generated settings and directory backups. The placement directory stores a digest for each owner credential. Provisioning reserves a library before creating its shard entry and publishes it once complete. Repeat the same provision command to finish an interrupted reservation. The command rejects using the same owner token for two placements. Hosted gateway readiness checks the directory. A failed shard can affect its own library requests while other shards remain routable. Run migrations before deploying a new application version.

The sample uses a local Docker network. Use the HA fixture to exercise automatic PostgreSQL writer recovery.

When upgrading a shard across migration 016 or 017, pause writes to that shard until the migrations finish and its gateways are running the updated version. These migrations build the ISBN and reference search indexes from existing records. Library restores rebuild both indexes from the archive.

### Deploy gateways and workers on separate hosts

The regional configuration uses Docker Compose 2.30 or later. It runs the gateway and background worker against an existing placement directory, library shards, and shared object stores. The **Metis database and API contracts** workflow builds and tests the server image on native Linux AMD64 and ARM64 runners. Dispatch the workflow from the candidate ref to download both tested images. Each archive comes with its SHA-256 checksum and a file listing the Docker image ID, platform, and Git commit. [Regional Compose configuration](deploy/hosted-region.compose.yaml) · [Compose runtime environment files](https://docs.docker.com/reference/compose-file/container-spec/#env_file)

Verify and load the archive for each architecture you deploy. This example uses AMD64.

```sh
sha256sum --check metis-server-amd64.tar.gz.sha256
docker image load --input metis-server-amd64.tar.gz
```

The loaded tag is `metis-server:<commit>-amd64` or `metis-server:<commit>-arm64`. Check its image ID against the supplied `.image` file. Publish the loaded image to your registry and set `METIS_REGION_IMAGE` to its registry digest. For mixed-architecture hosts, publish both images to the same repository and use `docker buildx imagetools create` with the two published digest references to create a multi-platform index. Deploy that index by digest so each host selects its tested image. [Docker image load](https://docs.docker.com/reference/cli/docker/image/load/) · [Docker image index creation](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/)

For a local build, initialize the CSL submodules and run `docker build -f metis/deploy/Dockerfile -t metis-server .` from the repository root. For a clean release checkout, pass `--build-arg METIS_BUILD_REVISION="$(git rev-parse HEAD)"` to record the source commit in the image. From `metis`, run `METIS_HA_IMAGE=metis-server npm run test:ha` to rehearse failover using that image. The fixture checks the running gateway and worker image IDs and verifies the source revision over HTTP when the image has one.

Put per-host settings in `/etc/metis/region.compose.env`. The gateway binds to loopback by default for a local HTTPS proxy. Use `METIS_REGION_LISTEN_IP` and `METIS_REGION_LISTEN_PORT` to listen on a different private address or port.

```dotenv
METIS_REGION_IMAGE=registry.example.org/metis/server@sha256:IMAGE_DIGEST
METIS_REGION_TOPOLOGY=/etc/metis/topology.json
METIS_REGION_RUNTIME_ENV=/etc/metis/runtime.env
METIS_GATEWAY_REGION=west
```

The topology file is mounted read-only and must be readable by the image's `node` user. Use `objectStorage` on every shard so files written by one gateway are available to the other gateways and workers. Use the same shard IDs, directory, and storage destinations in each region. The database and storage environment variables can point to region-local routers for those same resources. This example defines one shard. Use replicated storage and a write quorum to accept uploads during a store outage. [Shared object storage configuration](#shared-object-storage-for-hosted-attachments)

```json
{
  "directoryEnv": "METIS_DIRECTORY_URL",
  "shards": [{
    "id": "west",
    "region": "west",
    "databaseEnv": "METIS_WEST_URL",
    "objectStorage": {
      "bucket": "metis-attachments",
      "region": "us-west-2",
      "prefix": "west",
      "endpointEnv": "METIS_OBJECT_ENDPOINT"
    }
  }]
}
```

Put the database URLs, storage endpoints and credentials, and any AI or identity settings in the private `runtime.env` file. Compose passes these values literally, so use unquoted `KEY=value` lines. Give each region a distinct gateway label and use the same public `METIS_MCP_ORIGIN` at the edge. Include the shard in the worker configuration for each region that should continue indexing and research after a failover.

From the repository root, run migrations once against the deployment before starting the new image in each region. Set `LIBRARY_ID` and `OWNER_TOKEN` to the UUID and a random 64-character hexadecimal owner token if creating a new library.

```sh
regional() { docker compose --env-file /etc/metis/region.compose.env -f metis/deploy/hosted-region.compose.yaml "$@"; }
regional run --rm api node service/hosted.mjs migrate
METIS_TOKEN="$OWNER_TOKEN" regional run --rm -e METIS_TOKEN api node service/hosted.mjs provision "$LIBRARY_ID" west
regional up -d --wait
```

The HA test starts two independent Compose app projects on one host using this configuration. It stops one app project’s gateway, verifies the other can read the uploaded PDF and index it, and replays an acknowledged edit through the returning gateway. The regional drill exercises the infrastructure on separate hosts. [Regional drill](#regional-gateway-failover)

For a rolling update, remove one gateway at a time from new edge traffic and let the edge preserve active requests while it reroutes. On `SIGTERM`, the gateway returns HTTP 503 from both readiness endpoints and refuses new WebSocket upgrades and MCP requests. It closes subscriptions so clients can reconnect, acknowledges note edits already queued, and finishes active MCP calls before closing its HTTP listener. HTTP requests already accepted can finish while it closes. Clients resume from the last applied cursor and retry interrupted writes with their original idempotency keys.

For the upgrade through migration `038_specialist_search.cjs`, drain writes from older gateways before migrating each shard. Resume writes on the upgraded gateways after the migration so subsequent reference edits use the expanded index.

### Attachment upload capacity

Each hosted gateway reserves staging space before it reads an attachment body. The same limits cover raw blob uploads, PDF imports, PDFs attached to references, and browser captures. Reservations remain active until validation, publication, and temporary-file cleanup finish. Uploads with a known `Content-Length` reserve that many bytes. Uploads without a length reserve the smaller of the endpoint size limit and the configured staging budgets.

| Gateway environment variable | Hosted default |
| --- | ---: |
| `METIS_UPLOAD_CONCURRENCY` | 16 uploads per gateway |
| `METIS_LIBRARY_UPLOAD_CONCURRENCY` | 4 uploads per library on each gateway |
| `METIS_UPLOAD_STAGING_BYTES` | 2 GiB per gateway |
| `METIS_LIBRARY_UPLOAD_STAGING_BYTES` | 512 MiB per library on each gateway |

These limits apply to uploads in progress. A busy library or gateway returns HTTP 429 with `Retry-After`. Retry after that interval using the same attachment digest and, for PDF imports and attachments, the same idempotency key. A body larger than the endpoint limit or a configured staging budget returns HTTP 413. Tune each gateway for its available scratch space, especially when several gateways share a filesystem. In Compose, pass overrides to the `api` service. Setting any of these variables also enables admission limits for a single-library service. [HTTP contract](openapi.yaml)

### Live connection capacity

Each hosted gateway shares a connection budget across the library event feed, shared note sockets, MCP HTTP subscriptions, and held HTTP requests for library and note changes.

| Setting | Default |
| --- | ---: |
| `METIS_LIVE_CONNECTIONS` | 4,000 open connections per gateway |
| `METIS_LIVE_PENDING_CONNECTIONS` | 128 waiting for authentication per gateway |
| `METIS_LIBRARY_LIVE_CONNECTIONS` | 256 authenticated connections per library per gateway |

When the gateway or authentication pool is full, a WebSocket upgrade or MCP subscription request returns HTTP 429 with `Retry-After: 1`. If a library reaches its allowance, the gateway closes a newly authenticated WebSocket with code 1013 or returns HTTP 429 before acknowledging the MCP subscription. An HTTP change request that needs to wait also returns HTTP 429 when the live allowance is full. Already available change pages return immediately. Retry with backoff and resume the events feed from the last applied cursor. Note clients can reconnect for a fresh snapshot and merge pending local updates. A closed connection releases its slot. An authentication attempt whose connection closes holds its pending slot until the outstanding check finishes. In Compose, set overrides on the gateway. Setting any of the limits enables shared admission control for a single-library service as well.

#### Measure live connection capacity

Run `npm run bench:hosted-live` from `metis` with `DATABASE_URL` set to a disposable PostgreSQL or MySQL server account that can create and drop databases. The fixture creates three temporary databases for the directory and two shards, starts two gateway processes on loopback, provisions 64 test libraries, and removes its databases when the run finishes. The default run fills each gateway to 4,000 authenticated WebSockets and starts a round of edits in eight libraries every second for 36 rounds. It mixes shared-note and change subscriptions and verifies that every subscriber in the edited libraries receives the right note or reference change. It also checks that admission refuses extra connections at each limit, that existing connections stay open, and that a returning client can replay an event or load the current note at capacity.

Use `METIS_BENCH_LIBRARIES`, `METIS_BENCH_READERS_PER_LIBRARY`, `METIS_BENCH_ROUNDS`, `METIS_BENCH_ACTIVE_LIBRARIES`, and `METIS_BENCH_ROUND_INTERVAL_MS` to size the fixture. The gateway capacity settings above also apply. For a quick local run, use four libraries, 40 connections per gateway, a per-library cap of 16, and three rounds. The report includes p50, p95, and p99 across edit pairs, measured from submission to delivery to the last relevant subscriber. Authentication timings cover the handshake through the first ready frame or note snapshot.

On one Linux ARM64 host with Node 24.14, both PostgreSQL 17 and MySQL 8.4 sustained 8,000 authenticated connections across the two gateways for about 35 seconds. Each run verified 289 pairs of note and reference edits across all 64 libraries, and both gateways enforced their limits and accepted reconnects. PostgreSQL measured 45 ms p95 for change delivery and 50 ms for note delivery. A paired MySQL run reduced change delivery from 253 ms to 112 ms p95 and note delivery from 224 ms to 113 ms p95 with batched polling. These timings use loopback clients and databases on the same host.

To run the same workload against a dedicated staging deployment, run `node bench/hosted-live.mjs path/to/targets.json`. The workload creates a synthetic reference and note in each supplied library. Use test libraries with no other activity and gateways with no existing live clients. Store the JSON privately because it contains credentials.

- `gateways` contains two entries with `origin`, `metricsOrigin`, and `metricsToken`. The workload reads each gateway's configured admission limits from its metrics endpoint.
- `libraries` contains entries with `id`, `shard`, and `ownerToken`. The benchmark confirms owner access on both gateways, checks that a newly issued editor credential works on both, and issues one reader for each pair of connections it will open. It revokes the credentials it creates through the surviving gateway after failover. Temporary credentials expire after 30 minutes by default. Set `credentialLifetimeMs` for a longer drill. To run with delegated access, supply a pre-issued `editorToken` and `readerTokens` for the library.
- Use the shard names reported by the operator inventory. Provide enough libraries on at least two shards to fill both gateways, with room for at least two connections in each neighboring library after the benchmark fills the first library to its limit. The synthetic records and revoked membership history stay in those test libraries.
- `rounds`, `roundIntervalMs`, `concurrentLibraries`, and `connectConcurrency` are optional. The last option defaults to 48 parallel handshakes per gateway. The initial ramp also keeps parallel handshakes within each gateway's pending-authentication limit.

Set `METIS_BENCH_HTTP_WAITS=1` in the local fixture or `"verifyHttpWaits": true` in staging to add three rounds at mixed capacity. In each library on each gateway, the test replaces half the event WebSockets and half the note WebSockets, rounded down, with HTTP waits from the same readers. It verifies that the shared gateway limit rejects an extra wait of either type. Reference waits resume from their saved cursors and must receive the exact edit receipt. Note waits send a saved revision and state vector and must receive an incremental Yjs update that reconstructs the edited note. The remaining WebSockets deliver both types of update during the same rounds. `mixedHttp` reports the transport counts, verified deliveries, and p50, p95, and p99 from edit submission to the last subscriber receiving each update.

On one Linux ARM64 host with Node 24.14, both engines held 2,018 WebSockets, 973 reference waits, and 1,009 note waits per gateway across 64 libraries. Each run verified 5,838 HTTP receipts and 6,054 HTTP note deltas. Delivery to the last relevant HTTP waiter took 83 ms p95 for references and 82 ms for notes on MySQL 8.4, and 50 ms for references and 48 ms for notes on PostgreSQL 17.

Set `METIS_BENCH_FAILOVER=1` to add a gateway loss to the local capacity fixture. The run first measures both gateways at their connection limits. It then releases enough connections for the surviving gateway to accept every displaced client, within its gateway and per-library limits. The fixture kills the first gateway and switches a loopback edge to the survivor. It commits reference and note edits during the outage, resumes displaced change feeds from their original cursors, checks current note snapshots, and verifies that both sets of clients continue receiving edits at capacity. The report includes replay and snapshot counts, retries and authentication admission rejections, and the elapsed time from the first failed readiness probe until the survivor has authenticated every displaced client. Set `METIS_BENCH_CONNECT_CONCURRENCY` or `METIS_BENCH_FAILOVER_WAIT_MS` to adjust concurrency and time limits in the local fixture.

When both options are enabled, the drill reserves reference and note HTTP waits on both gateways before taking the first one offline. The surviving waits receive the outage edit. Interrupted waiters retry through the edge with their original cursors or note state vectors and must receive the missed receipt or note delta. Both groups then hold new requests on the survivor alongside the restored WebSockets, returning it to full capacity before another round of edits. `failover.httpChanges` and `failover.httpNotes` report the interruption and delivery counts and per-client replay latency percentiles for each transport.

In those mixed failover runs, both engines replayed 473 interrupted reference waits and 473 interrupted note waits, replayed 500 WebSocket change feeds, and restored 536 note sockets. Per-client HTTP note replay took 16 ms p95 on MySQL 8.4 and 20 ms p95 on PostgreSQL 17. The survivor returned to 4,000 live connections in 4.64 seconds on MySQL and 4.46 seconds on PostgreSQL. Both runs verified the next edit for all 946 reference waits and 982 note waits alongside the restored WebSockets.

Set `METIS_BENCH_MANAGED_CREDENTIALS=1` to exercise the staging credential workflow in the local fixture. The report includes the numbers issued and revoked and their expiry time. The fixture verifies revocation in the disposable database before tearing it down. With 8,000 connections across 64 libraries, the fixture issued and revoked 4,036 reader credentials and 64 editor credentials through the gateways on both SQL engines.

On one Linux ARM64 host, the failover runs started with 8,000 connections across two gateways with application heartbeats enabled. The drill reserved headroom before stopping the first gateway. The survivor finished with 4,000 connections after replaying 973 displaced change feeds and restoring 1,009 note sessions. PostgreSQL recovered in 1.37 seconds with 102 ms p95 per-client replay latency. MySQL recovered in 1.75 seconds with 116 ms p95. Both runs verified live updates across 64 libraries after recovery.

To exercise the same phase on a dedicated staging deployment, add `failoverOrigin` to the benchmark's JSON configuration. Use an HTTPS edge that starts on the first configured gateway and moves to the second after the operator takes the first offline at the prompt. Configure distinct `METIS_GATEWAY_REGION` labels and forward WebSocket upgrades and the region header. The default `failoverWaitMs` is 120000 for each of the outage and recovery windows. During recovery, `connectConcurrency` bounds the number of parallel reconnecting clients. Clients retry temporary admission failures and honor the gateway's `Retry-After` header. The metrics endpoint verifies that the surviving gateway accepted the full load.

### Automate hosted provisioning

Run the hosted migrations and update the deployment's provisioning commands before starting the operator service. With the Compose configuration above, start it on `127.0.0.1:8093` with the command below. New deployments have a dedicated `METIS_HOSTED_ADMIN_TOKEN` in their private settings. For an existing deployment, supply a separate token generated with `node -p 'crypto.randomBytes(32).toString("hex")'`.

```sh
hosted --profile operator up -d --build --wait operator
```

Outside Compose, run `node service/hosted-admin.mjs` with the hosted topology and database environment variables, plus `METIS_HOSTED_ADMIN_TOKEN`. It listens on loopback by default. `METIS_HOSTED_ADMIN_BIND` and `METIS_HOSTED_ADMIN_PORT` configure its listener. For remote orchestration, keep this listener on the operator network behind an HTTPS proxy. The tenant gateway stays on its own listener and uses library credentials.

Use the operator bearer token to list shard IDs and regions at `GET /v1/hosted/shards`. To provision, generate and keep a library UUID and a separate random 32-byte owner token encoded as lowercase hexadecimal. Send the chosen `shard` and `ownerToken` in a JSON `PUT /v1/hosted/libraries/{id}`. The response contains the library ID, shard and region. Retry with the same ID, shard and token after an interruption. A reservation remains invisible to library clients until its shard entry is verified.

Inspect a reservation or a move with `GET /v1/hosted/libraries/{id}`. The inventory at `GET /v1/hosted/libraries` accepts `shard`, `limit`, and an `after` cursor from the previous page. Inventory responses contain placement details and omit credential digests. [Operator OpenAPI contract](hosted-admin.openapi.yaml)

### Hosted research workers

The Compose deployment starts a research worker that shares two job slots across the configured shards. It can extract and index PDFs without a model. Set the same model and Crossref options on the gateway and workers for model-assisted jobs. To add capacity, use `hosted up -d --scale worker=3` or run more worker processes with the same topology. Leases coordinate claims across processes and replicas.

Outside Compose, run `node service/worker.mjs` with `METIS_TOPOLOGY_FILE` and its database and storage settings. Set `METIS_WORKER_SHARDS` to a comma-separated list of shard IDs to place workers near their databases, and set `METIS_WORKER_CONCURRENCY` to the number of active jobs per process, from 1 to 16. With no shard list the worker covers the entire topology. Setting `METIS_LIBRARY_ID` runs a dedicated worker for that library and follows it across shard moves.

Run `node service/hosted.mjs migrate` with the hosted topology before starting workers that use migration 028. This builds each shard's worker index from the placement directory. Provisioning and shard cutover maintain the index. Research jobs, webhooks, and attachment repairs use it to find work and verify the library's current placement before claiming. In a rolling upgrade, rerun the command after replacing any older provisioning or move processes that ran during the upgrade.

The pool rotates between shards and looks for libraries with ready jobs. A busy library or a failed shard check leaves other work eligible. A graceful shutdown returns in-flight jobs to the queue. If a process is killed, a replacement can reclaim work after its lease expires.

Hosted libraries default to one active research lease each, shared across worker replicas and dedicated workers. Both user jobs and automatic PDF indexing count toward the limit. Set `METIS_LIBRARY_RESEARCH_CONCURRENCY` to a positive integer on all workers to change it. Use the same value across the deployment and upgrade all workers to apply the limit consistently. Standalone services can opt in by setting the same variable. Excess jobs remain queued, and workers can claim jobs from other libraries during the wait.

The shard database supplies the clock for claiming, renewing, and expiring research leases. Cancellation changes the job status immediately and holds the slot until the worker stops or the lease expires. A retry waits for the same slot to clear. Expiry closes the lease to further renewals and result writes and makes interrupted work eligible for a fresh claim. Shard moves requeue interrupted attempts on the destination. [PostgreSQL date and time functions](https://www.postgresql.org/docs/17/functions-datetime.html) · [MySQL date and time functions](https://dev.mysql.com/doc/refman/8.4/en/date-and-time-functions.html)

The Compose HA drill kills a research worker after its local inference fixture receives a PDF passage. The surviving worker waits for the database lease to expire, then claims the same job and produces a summary with evidence from the pinned PDF. The drill checks that the two inference requests produce one completed result and that resubmitting the original request returns it. A reader resolves the saved evidence note to the original PDF page through the surviving gateway, through the returning gateway before traffic switches, and through the edge after failback. The drill also checks the original note write receipt at each stage. The `researchRecovery` report records the recovery time, job attempts, inference requests, and saved evidence checks.

### Monitor API gateways

Set `METIS_METRICS_PORT` and a separate 64-character hexadecimal `METIS_METRICS_TOKEN` in the API process to enable a Prometheus listener. It listens on `127.0.0.1` by default. Set `METIS_METRICS_BIND` to reach it from a scraper on a private network. For Compose, pass these variables to the `api` service in an override and attach the scraper to that network. Use the same settings for a single-library service.

Scrape `GET /metrics` on the monitoring listener with the metrics bearer token. Give each replica its own Prometheus target so aggregation preserves instance health and counter resets. Store the token in the file referenced by `credentials_file`. [Prometheus scrape configuration](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#scrape_config)

```yaml
scrape_configs:
  - job_name: metis-gateways
    authorization:
      credentials_file: /run/secrets/metis-metrics-token
    static_configs:
      - targets: [gateway-a.internal:9093, gateway-b.internal:9093]
```

The listener exports HTTP request outcomes and response-duration histograms by route group, open and authenticated WebSockets by channel, and used, idle, and pending SQL connections by configured pool. The latency histogram covers completed responses. Aborted requests have their own counter outcome. With shared capacity limits enabled, the `metis_live_*` metrics report connections by transport, authentication slots in use, and admission rejections by transport and scope. The listener also reports upload staging reservations. The HA fixture verifies request failures, authenticated connections, and traffic through the surviving replica using these metrics. [Prometheus exposition format](https://prometheus.io/docs/instrumenting/exposition_formats/)

For HTTP 500 responses from the library API, use `X-Metis-Error-Id` to find the corresponding `metis_http_error` entry in the gateway's standard error log. The entry records the route group, method, configured region, and available error code and source location. Gateway logs omit request URLs, credentials, request bodies, and raw database errors from these entries. Preserve the error ID header through the edge so a client can report it.

### PostgreSQL writer failover

Run `npm run test:ha` from `metis` with Docker Compose and the CSL submodules available. The test creates its own project and removes its temporary volumes when finished. The [Compose fixture](deploy/hosted-ha.compose.yaml) runs separate three-node PostgreSQL clusters for the placement directory and one shard, with three etcd witnesses. A second shard uses an independent database. The replicated shard requires two verified attachment copies across three independent S3-compatible services.

Patroni uses quorum-based synchronous replication and requires an eligible synchronous standby for writes. HAProxy sends PostgreSQL connections to the holder of the writable leader lock and closes sessions when that endpoint loses leadership. Metis reconnects through the same writer endpoint. A request that reaches a closed SQL connection or a write that reaches a read-only session can receive HTTP 503 with `Retry-After` during recovery. Resubmit journaled mutations with their original idempotency keys and reconnect WebSocket feeds from their last applied cursor. [Patroni replication modes](https://patroni.readthedocs.io/en/latest/replication_modes.html), [Patroni health checks](https://patroni.readthedocs.io/en/latest/rest_api.html), [HAProxy server options](https://docs.haproxy.org/3.2/configuration.html#5.2)

The drill kills the active shard primary and one etcd witness. It checks that another shard continues serving traffic, that the affected shard preserves acknowledged writes and note updates, and that its former leader rejoins as a replica. It isolates a writable primary from the network and checks its local PostgreSQL endpoint loses write access. It also kills the directory primary and verifies recovery through the original gateway process.

For an HA deployment, give the directory and each shard a stable writable endpoint that follows the current primary. Place database replicas, consensus members, and gateways across independent failure domains. Configure durable, reachable attachment storage separately.

### Regional gateway failover

Set `METIS_GATEWAY_REGION` to a distinct location name in each region. The gateway returns that name in `X-Metis-Gateway-Region`. Configure the public edge to check `/ready`, preserve this header, and forward WebSocket upgrades. Give each region its own database routers and network routes to the placement directory, library shards, and attachment storage. The directory and each shard need a writable quorum after the loss of a region. [HAProxy configuration](https://docs.haproxy.org/3.2/configuration.html)

For an edge backend serving a known shard, check `GET /ready/shards/{shard}` on each eligible gateway. The route checks the placement directory and that shard's SQL writer through the gateway's own connections. It verifies that both have every migration required by the running image and accepts histories with additional migrations. It shares concurrent checks and limits the wait for a result to one second. It reports HTTP 503 when a required migration is missing or either writer is unreachable or read-only. An unknown shard returns HTTP 404. Other shard backends can continue to use the same gateway. Unscoped `/ready` checks whether the gateway can read the compatible placement directory. [Knex migration history](https://knexjs.org/guide/migrations.html) · [PostgreSQL transaction settings](https://www.postgresql.org/docs/17/runtime-config-client.html) · [MySQL server variables](https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html)

Run migrations before sending traffic to the candidate. Hosted API requests return HTTP 503 for libraries whose shard or directory still needs migrations, and workers wait before claiming jobs from those shards. Gateway and worker database accounts need read access to `metis_placement_migrations` in the directory and `metis_migrations` on each shard.

Migration 034 protects transferred reference IDs while gateways from different versions are serving the same library. It stops if a saved reference has already reused a reserved ID and reports the library and reference UUIDs for review. On MySQL the migration account needs permission to create triggers under the server's binary logging policy. Use the updated tools for library moves and backups so their archives include transfer aliases. [MySQL trigger permissions](https://dev.mysql.com/doc/refman/8.4/en/create-trigger.html)

The single-host fixture also stops just the west gateway's route to the west shard. The edge moves west shard requests and reconnecting sockets to the other gateway, while an existing east shard event stream continues through the original gateway. This exercise checks recovery with the same SQL writer and running gateway after restoring the path.

The regional part of `npm run test:ha` starts two gateways with separate database routers and an HTTP edge. The secondary gateway reaches SQL and object storage through a delayed Docker link. `METIS_HA_LINK_DELAY_MS` sets the delay per direction, default 30. The test stops the primary gateway and router, both current PostgreSQL writers, one consensus witness, and one attachment store together. It checks that the surviving gateway uses promoted writers, preserves acknowledged data, and resumes writes, live collaboration, and attachment traffic. It then rejoins the former writers as caught-up standbys, verifies outage data through the returning gateway, and only then routes the edge back. The surviving research worker resumes analysis of a directly imported PDF, and the survivor and returning gateway preserve the import receipt and the cited finding. The Compose fixture runs on one Docker host. [HAProxy administrative states](https://docs.haproxy.org/3.2/management.html) · [Patroni health endpoints](https://patroni.readthedocs.io/en/latest/rest_api.html)

The storage drill verifies that a full staging budget or the loss of a write quorum leaves a one-step PDF import without a reference or receipt. After quorum recovers, the same upload creates one reference and returns the same receipt on retry. The drill measures repair time and verifies the PDF bytes directly in the restored replica.

The packaged-image CI drill opens a PDF in Chromium through the primary gateway using a temporary reader credential. During the outage it requests an uncached page and verifies that the reader renders it with its existing annotation through the surviving gateway. After the edge routes back, a fresh browser context verifies the same page through the returning gateway. To include this browser check locally, install Chromium with `npx playwright install chromium` from `metis` and set `METIS_HA_BROWSER=1`.

For an HTTPS rehearsal, set `METIS_HA_EDGE_TLS_PEM` to the absolute path to a PEM containing the certificate and its private key. The certificate must be valid for `127.0.0.1`. If using a private CA, set `NODE_EXTRA_CA_CERTS` to its certificate and trust the CA in the Chromium user's certificate store when running the browser check. The fixture then serves both edge listeners over TLS and uses secure WebSockets for collaboration. [Node.js CA configuration](https://nodejs.org/api/cli.html#node_extra_ca_certsfile) · [Chromium certificate management](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/cert_management.md)

To run the regional probe against a staging deployment in separate regions, provision a dedicated test library on a shard with regional SQL and attachment access. Set `METIS_REGION_EDGE_URL`, `METIS_REGION_PRIMARY_URL`, and `METIS_REGION_SECONDARY_URL` to the three HTTPS origins, and set `METIS_REGION_LIBRARY_ID` and `METIS_REGION_TOKEN` to the test library UUID and owner token. Start `npm run test:regions` from `metis`. When it prompts, take the primary region offline. The edge must route to the primary before the outage and to the secondary afterward. The probe writes test records and attachments to that library.

Run `npm run test:regions -- --release` from `metis` for the complete staging drill. This enables failback, browser PDF recovery, MCP subscriptions, reference transfers, attachment reuse, and model-backed research. Install Playwright Chromium on the operator machine and configure the library for research. The command requires the candidate revision and a dependency inventory with direct storage access for every replica.

For release verification, set `METIS_REGION_EXPECT_REVISION` to the full Git commit SHA recorded in the candidate's `.image` file. The server image sends its built-in commit in `X-Metis-Build-Revision`. Preserve this header and `X-Metis-Gateway-Region` on HTTP responses and WebSocket upgrades through the edge. The drill verifies the candidate build on the direct gateways and on library API, WebSocket, and enabled MCP traffic through recovery and failback. A missing or different revision fails verification. The result records the commit under `buildRevision`. Use the registry image digest when deploying to pin the exact artifact.

Set `METIS_REGION_VERIFY_BROWSER=1` to run the Chromium PDF reader check through the staging edge as part of `npm run test:regions`. A research worker must finish indexing the fixture PDF before the outage. The PDF byte-range responses must come from the expected regions and, when configured, the candidate build. The `browserReader` report records the initial region, time to render the uncached page and its annotation after outage detection, and number of page-range requests. An edge that switches quickly can serve the new page on the first attempt. Enable failback verification to also check the same page through the returning gateway.

Set `METIS_REGION_VERIFY_FAILBACK=1` to include the return to the former primary. Keep it offline until the restoration prompt, then restore it while the edge continues serving the surviving gateway. The probe checks the final note, reference, replayed write receipts, attachment bytes, and access changes made during the outage through the returning gateway's direct origin. Read probes through the edge continue during these checks and must still reach the surviving gateway. At the routing prompt, return the edge to the former primary. The probe checks that clients connected to the surviving gateway receive a new reference edit and note update written after the switch. `METIS_REGION_RESTORE_WAIT_MS` allows up to 180000 ms by default for each of the restoration and routing steps. The failback editor credential expires after both windows plus two minutes. With failback disabled, keep the primary offline until the drill finishes.

The drill discards the body of the first acknowledged edit through the surviving gateway and recovers the committed result with `GET /receipts/{idempotencyKey}` through the edge. `receiptRecoveryMs` measures the time from the failed primary health probe to that lookup within `METIS_REGION_MAX_RECOVERY_MS`. During failback, an editor issued during the outage checks the original receipts through the returning gateway. After routing traffic back, the drill also looks up the outage edit through the edge and the new edit through the other gateway. `failback.receiptLookupsVerified` records those checks.

For a Patroni and etcd deployment, set `METIS_REGION_DEPENDENCIES_FILE` to an inventory with this shape. Run the drill from an operator network that can observe every member directly and stays reachable during the outage. Match `region` to the gateway region labels, use the Patroni origin for each database member, and give each witness and object store its own health URL. Set `attachmentWriteQuorum` to the shard's configured `writeQuorum`. [Patroni health endpoints](https://patroni.readthedocs.io/en/latest/rest_api.html) · [etcd readiness endpoints](https://etcd.io/docs/v3.6/op-guide/monitoring/#health-check)

```json
{
  "directory": [
    {"id": "directory-west", "region": "west", "url": "https://directory-west.example.org"},
    {"id": "directory-east", "region": "east", "url": "https://directory-east.example.org"},
    {"id": "directory-third", "region": "third", "url": "https://directory-third.example.org"}
  ],
  "shard": [
    {"id": "shard-west", "region": "west", "url": "https://shard-west.example.org"},
    {"id": "shard-east", "region": "east", "url": "https://shard-east.example.org"},
    {"id": "shard-third", "region": "third", "url": "https://shard-third.example.org"}
  ],
  "witnesses": [
    {"id": "consensus-west", "region": "west", "url": "https://consensus-west.example.org/readyz"},
    {"id": "consensus-east", "region": "east", "url": "https://consensus-east.example.org/readyz"},
    {"id": "consensus-third", "region": "third", "url": "https://consensus-third.example.org/readyz"}
  ],
  "objectStores": [
    {"id": "objects-west", "region": "west", "url": "https://objects-west.example.org/health/live"},
    {"id": "objects-east", "region": "east", "url": "https://objects-east.example.org/health/live"},
    {"id": "objects-third", "region": "third", "url": "https://objects-third.example.org/health/live"}
  ],
  "attachmentWriteQuorum": 2
}
```

List every cluster member, including any additional synchronous PostgreSQL standbys. The drill checks that both writers initially run in the primary region. After loss it verifies that the listed primary-region dependencies are unavailable, that both PostgreSQL clusters have promoted writers, and that the surviving witness and storage health checks meet quorum. With failback enabled, it waits for the original PostgreSQL members to rejoin as caught-up replicas while the promoted members retain leadership. The `dependencies` report records the observed status of each member at baseline, during the outage, and before the edge returns. The single-host Compose fixture runs the same checks.

For release verification, add `storage` to every `objectStores` entry. Use the corresponding shard store's bucket, signing region, prefix, and endpoint settings, such as `{"bucket":"metis-west","region":"us-west-2","prefix":"research","endpointEnv":"METIS_WEST_PROBE_S3"}`. Resolve endpoint variables to the direct store addresses from the operator network. Use the drill's AWS credentials or specify `accessKeyEnv`, `secretKeyEnv`, and optionally `sessionTokenEnv` per store. Grant read access to the drill library's `libraries/<UUID>/` prefix under each configured storage prefix. [S3 GetObject permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html)

The drill downloads and hashes its original attachment directly from every store before the outage. It verifies a write quorum of copies of the new attachment and, when transfer verification is enabled, the transferred PDF while the primary region is down. Before returning traffic, it verifies all of these attachments on every restored and surviving store within `METIS_REGION_RESTORE_WAIT_MS`. A surviving attachment-repair worker must be running. `attachmentReplicas` records the checks at each stage, including which stores could not return verified bytes. The single-host Compose fixture also runs these checks.

Set `METIS_REGION_VERIFY_MCP=1` to check agent subscriptions in staging. After running `npm ci` for the drill, set `METIS_MCP_ORIGIN` on both gateways to the public edge origin and forward server-sent events through that edge. A temporary library reader subscribes before the outage, reconnects through the surviving gateway, and replays the exact missed write from its saved cursor within the configured recovery limit. With failback enabled, the reader subscribes through the returning gateway and checks that a new notification leads to the correct write receipt. The report includes notification and recovery times under `mcp`. The local Compose HA fixture always runs these checks.

The drill also checks the HTTP change feed. A temporary library reader waits for a new receipt through the edge, then opens a wait on the primary gateway before the outage. After that connection closes or returns a retryable response, the reader resumes from the same cursor through the surviving edge and verifies the exact missed receipt. On failback, a wait on the surviving gateway receives a write acknowledged by the returning gateway. `httpChanges` records the interruption and the receipt delivery times.

The same reader checks shared notes over HTTP. It holds a request through the primary edge, then saves the note revision and Yjs state vector before the outage. After the primary wait is interrupted, it resumes from that checkpoint through the surviving edge and applies the missed delta to verify the exact note text within the recovery deadline. On failback, waits through the edge and directly on the surviving gateway both receive the next edit. `httpNotes` records the interruption, replayed revision, and delivery times.

Set `METIS_REGION_VERIFY_TRANSFERS=1` to capture a test reference before the outage and import a reference package through the surviving edge. The package must match the captured record by DOI and preserve its title, the original and earlier reference UUIDs, the exact PDF, and its page annotation. The surviving deployment needs a worker that can index the PDF. The drill verifies its `pdf-index` change within `METIS_REGION_MAX_RECOVERY_MS` of import, then checks both operation receipts, the links, and full and ranged PDF reads on the surviving gateway. It uses an earlier DOI from the package to resolve a PDF link and a portable citation whose original UUID is missing. It then captures that earlier DOI through the surviving edge and verifies that the exact PDF confirms the retained reference. With failback enabled, it repeats the transfer checks and replays the capture and upload receipts through the returning gateway. The `referenceTransfer` report records which steps passed and the transferred PDF digest. The local Compose HA fixture always runs these checks.

Set `METIS_REGION_VERIFY_ATTACHMENT_REUSE=1` to verify that `POST /blobs/{sha256}/reuse` reports an unwritten file as unavailable before the outage and accepts the exact stored copies on a write quorum during recovery. The drill checks the original and outage attachments, plus the transferred PDF when transfer verification is enabled. With failback enabled, it repeats the checks before routing traffic back and through the edge after the switch. The `attachmentReuse` report records the digest, byte length, gateway region, and reuse result at each stage. The local Compose HA fixture always runs these checks.

Set `METIS_REGION_VERIFY_RESEARCH=1` to run an evidence-backed summary before the outage and a second summary through the surviving region against the same bundled Zotero test PDF. Enable summaries for the drill library, reserve quota for at least two model requests, and include the primary region's research workers in the outage. The surviving worker needs access to the configured model and the original PDF. The probe uses a reader credential to check both saved findings and their links to the exact PDF page. It also verifies the original job submissions and annotation receipts. With failback enabled, it checks these through the returning gateway before switching traffic and through the edge afterward. `METIS_REGION_RESEARCH_WAIT_MS` gives indexing and each summary their own deadline, default 120000. The `research` report lists both jobs, their completion times, and the regions where the evidence was verified.

Independent probes start reading one reference and one attachment byte range through the edge before the outage and continue through the concurrent editing workload. They target one read every 250 ms per route and allow 2.5 seconds for each response. `readContinuity` reports failures by outcome, when a newly started read first succeeds on the surviving gateway after primary loss was observed, and the longest sampled interval without a valid read. It also counts failures that began after writes resumed. Reference reads must preserve the full acknowledged record, and reads started after each write acknowledgement must return the new revision. Range reads must return the original bytes and expected headers. From outage detection until the routing prompt, successful reads must use the survivor. With failback enabled, both probes continue through the switch and must read successfully after the failback edit. Successful reads started after the edge confirms the switch must use the returning gateway. Each route's `failback` report counts attempts, interruptions, and successful reads on the returned gateway and records the time to the first such read. Failed drills retain the observations collected before they stopped.

Before the outage prompt, the drill splits the editors across both direct regional gateways and runs six rounds of concurrent HTTP and WebSocket edits. It verifies matching snapshots through both gateways. The `preOutageCollaboration` report includes editor and write counts by region, p95 read latency by region, and p95 note convergence. A successful drill also reports the exact revision preserved after failover. The baseline measurements are available even if a later stage fails.

In a single-host rehearsal with 20 editors and 60 ms of simulated delay per direction, each gateway served ten editors while both were active. The drill preserved all 120 edits from that phase and verified 120 more on the surviving gateway, including 20 offline edits replayed during recovery. It confirmed a new edit reached the surviving gateway after failback.

The report also measures write recovery from the first failed primary health probe, p95 for 24 sequential reads, and p95 for reads and note convergence during six rounds of concurrent editing after recovery. `METIS_REGION_COLLABORATORS` sets the number of independent editors in either drill, from two to twenty, with a default of four. Each editor stages an edit after the primary outage and replays it on reconnect before continuing with live edits. The drill verifies every acknowledgement, each editor's converged note, and the state stored in the surviving shard. It checks complete attachment hashes before and after recovery. Collaboration workload credentials expire after ten minutes with the default deadlines. The probe revokes them on exit when the edge is reachable.

In paired single-host runs with `METIS_REGION_COLLABORATORS=20` and `METIS_HA_LINK_DELAY_MS=60`, p95 note convergence during concurrent editing fell from 2,927 ms to 2,338 ms after combining the note and access reads and sharing overlapping placement lookups. Concurrent reference reads fell from 968 ms to 852 ms p95. Both runs verified all 120 edits and the return to the primary gateway.

Gateways also batch simultaneous bearer credential lookups on each shard. Each batch uses one SQL statement to check its library and credential pairs for expiry and revocation. In a new pair of runs with 20 collaborators and the same delayed link, concurrent reference reads fell from 855 ms to 739 ms p95 and note convergence fell from 2,340 ms to 2,178 ms p95. Both runs verified all 120 edits and failback. In a separate authentication check with a ten-connection pool and 120 ms simulated database round-trip time, a burst of 20 credentials used one statement. The p95 time for the full burst fell from 247 ms to 123 ms on MySQL and from 248 ms to 123 ms on PostgreSQL, over 12 measured bursts per path and engine.

`METIS_REGION_MAX_RECOVERY_MS` sets the write recovery limit, default 45000. `METIS_REGION_OUTAGE_WAIT_MS` sets the time allowed to observe the outage, default 120000. Include the affected SQL, consensus, and object-store members in the staging outage to exercise the full failure domain. Run this drill on independently deployed regions to verify the staging network and infrastructure. [AWS multi-region data reconciliation guidance](https://docs.aws.amazon.com/pdfs/prescriptive-guidance/latest/aws-multi-region-fundamentals/aws-multi-region-fundamentals.pdf#page=13)

### Shared object storage for hosted attachments

Replace a shard’s `blobRoot` with `objectStorage` to use a private S3 or S3-compatible bucket. All gateways and workers serving that shard use the same set of buckets and prefixes. Desktop and filesystem-backed installations continue to use their local or mounted file roots.

```json
{
  "bucket": "metis-library-data",
  "region": "eu-west-2",
  "prefix": "metis/west",
  "endpointEnv": "METIS_OBJECT_ENDPOINT"
}
```

Omit `endpointEnv` for standard AWS endpoints. The SDK can use workload credentials. For a custom credential pair, set `accessKeyEnv` and `secretKeyEnv` to the names of environment variables in the gateway, worker, and maintenance processes. Set `sessionTokenEnv` if the credentials include a session token. Custom endpoints use path-style addressing by default. Set `forcePathStyle` if your provider requires a different address style.

Keep the bucket private. Grant the service identity bucket listing and read/write access to the configured prefix, plus delete permission for its `staging/` keys. Configure expiration for staging keys and keep published `libraries/` keys outside that rule. Metis verifies SHA-256 before it stages an upload, publishes only after the library write check, and streams authorized byte ranges through the gateway. The uploader uses temporary disk space for each in-flight attachment.

Add a `replicas` array to a shard's `objectStorage` for additional copies. Each entry accepts the same bucket, region, prefix, endpoint and credential settings. Use independent storage endpoints or buckets in separate failure domains. Put a gateway's closest store first and configure the same destination set and write quorum on every gateway and worker that can write to the shard. Metis stages the bytes in parallel and requires every copy by default. Existing files remain readable through a surviving store. A client can retry a range read if its connection breaks after streaming begins. [Amazon S3 copy semantics](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CopyObject.html)

With a healthy store, a full or partial download uses one `GetObject` call. The gateway validates the interval the store returns and uses `HeadObject` for metadata-only requests or to check the file size when a range is rejected. [Amazon S3 GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html)

After a store times out or returns a retryable service error, that gateway sends subsequent reads to healthy replicas first for five seconds. One request then probes the preferred store while other requests can keep using healthy replicas. If those replicas cannot serve an attachment, the gateway still tries the deferred store because it may hold the only copy. The gateway tracks metadata and download failures independently.

To keep accepting uploads during a storage outage, set `writeQuorum` alongside `replicas`. It must be an integer greater than half the total number of destinations, including the primary. For example, set it to `2` with two replicas in addition to the primary. Metis verifies at least two published copies before acknowledging an upload. A stall in an optional copy can delay each write stage by up to two seconds after quorum, plus staging cleanup. If fewer than two copies can publish, Metis returns a retryable error. Retry the same digest after recovery.

Apply migration 026 on each shard before upgrading the gateways and workers. When publication succeeds at quorum with missing copies, Metis records a repair in the shard database before acknowledging the request. Restores and shard moves also register missing destination copies. Hosted workers verify an existing copy and stream its bytes to missing replicas as they recover. Workers coordinate through expiring leases and retry with backoff while a store is unavailable. Checksum conflicts leave repairs pending and appear in worker logs.

Run `node service/hosted.mjs reconcile-attachments LIBRARY_UUID` with every store reachable to verify historical attachments, repair writes from older gateways, or populate an added replica. Keeping the existing store in the topology lets gateways serve historical attachments while reconciliation runs. A successful rerun with `repaired: 0` verifies that every listed attachment has a copy in each configured store.

### Move a hosted library between shards

Run the hosted migrations and upgrade every gateway and worker that writes to a shard before using the move command. Use the same SQL and file storage as the gateways. The mover needs enough private temporary disk space for a full library archive, including attachments.

```sh
hosted run --rm api node service/hosted.mjs move "$METIS_WEST_LIBRARY" east
```

The source serves reads and writes while the mover copies a snapshot and replays subsequent writes. Run `hosted run --rm api node service/hosted.mjs prepare-move "$METIS_WEST_LIBRARY" east` to stage and catch up a destination ahead of a scheduled cutover. Each catch-up pass replays through the source checkpoint it sees at the start. A later pass or the final handoff copies writes committed after that checkpoint. The library remains on the source until `move` completes the handoff.

The final handoff pauses requests to the affected library while the service fences the old shard and applies the remaining edits. Other libraries continue serving traffic. Existing note and event connections reconnect on WebSocket close code 1012. Reuse the original idempotency keys when retrying HTTP writes that receive 503. Change cursors, note history, member credentials, and attachment digests carry over. The mover transfers active institutional session hashes directly between the shards, preserving each session's issuer and expiration. The source remains available to operators for backup with its write fence in place.

An HTTP change request held on the source returns 503 with `Retry-After` during the handoff. The source MCP subscription closes. Reconnect to the same library URL and replay from the last applied cursor. The packaged HA test verifies that a reader can replay the last source edit with its existing token, then receive a new destination edit through HTTP waits on both gateways and through an MCP subscription on the edge.

An HTTP note wait on the source also returns 503 during the handoff. Resume with the last note revision and state vector. The packaged test checks that both gateways deliver a delta on the destination which reconstructs the same note as the WebSocket snapshot.

Repeat the same move command after an interruption. The directory remembers the destination and the mover can publish a committed, verified copy even when the source shard is offline. During replay the mover verifies attachment checksums and reaches the destination's configured write quorum before advancing. If storage verification failed, recover the affected files or replicas before retrying. An existing library row at the destination, including a retained source copy from an earlier move, prevents reuse of that destination.

Include the destination shard in a research worker's topology. The destination queues claims that were running at the time of the move. Cutover time depends on the records and attachments committed after the last replay, the number of active institutional sessions, and the latency of the shard and directory writes.

The `npm run test:ha` fixture stages a library move against the packaged server, then writes a reference edit, a shared note, and a PDF before cutover. It checks that both gateways can resume the change feed and collaborative editing, replay the original write receipt, and read the transferred attachment.

## Back up or migrate a library

Using the service environment, run `node service/backup.mjs backup /path/to/new-archive` from the package directory. Keep the entire archive together. It contains private library data including note text and files. Copy it off the service host along with a separately protected copy of the installation settings. For the Compose installation, create the archive under /data, then copy it to the host:

```sh
docker compose -f metis/deploy/compose.yaml exec -T api node service/backup.mjs backup /data/library-backup
docker compose -f metis/deploy/compose.yaml cp api:/data/library-backup ./library-backup
```

Restore with `node service/backup.mjs restore /path/to/archive` using a destination database URL, writable blob root, and the archived library ID. In hosted mode, run the same backup and restore commands with `METIS_TOPOLOGY_FILE` and `METIS_LIBRARY_ID` to access the library’s configured shard storage. Provision an empty destination library with the archive’s UUID before restoring. The operation verifies record and file checksums before committing library metadata and refuses to overwrite existing records. A failed restore can leave verified, unreferenced file bytes that a retry can reuse. The archive covers items, scoped Zotero IDs, collections, memberships, tags, change cursors, idempotency receipts, Yjs notes and managed files. Use the hosted move command for migrations with online catch-up. For an offline migration using an archive, stop writers before taking the final backup.

## Import a library

In the desktop app's local library, choose **File → Import Zotero Library…** and select a copy of `zotero.sqlite` from a backup made with Zotero closed. Keep the backed-up `storage` folder beside the database. Choose the source library and use **Preview import** to check the records and report missing or unsupported files before importing.

Under **Profile identity and linked files**, you can select the copied linked files folder and map old absolute folders to their new locations. Metis remembers the source profile UUID for each selected database path. Copy this UUID into the import dialog when opening a relocated backup of the same profile. Reusing the UUID keeps reference IDs stable and lets a repeat import repair missing files. If you cancel an import, Metis keeps records already committed and can resume when you run it again with the same UUID.

Preview checks which attachment files can be opened. Import computes and verifies their digests. If the gateway is temporarily unavailable or a reply is lost, the importer retries the same request with its original idempotency key or attachment digest.

The importer creates the collection hierarchy first, then processes up to four independent references at a time. Each import sends one file upload at a time to leave room in the gateway's upload staging budget. References keep their stable Zotero-derived IDs across retries.

On repeat imports, Metis hashes each source file and reuses a destination copy after verifying its length and digest. Hosted storage verifies the configured write quorum and queues repairs for any remaining replicas. Missing copies are uploaded, and checksum conflicts appear in the import report. Earlier gateways use the regular upload path. [Attachment reuse contract](openapi.yaml)

### Import from the command line

Make a consistent profile backup with Zotero closed. Assign the source profile a UUID and reuse it across imports, including after moving the backup to another machine. List source libraries with `python3 importers/zotero.py /path/to/copy/zotero.sqlite --list-libraries`.

```sh
python3 importers/zotero.py /path/to/copy/zotero.sqlite \
  --origin "$SOURCE_PROFILE_UUID" --library 1 --destination "$METIS_LIBRARY_ID" --dry-run
```

Remove `--dry-run` to submit records. The importer uses the pinned Zotero schema to map bibliographic types to CSL, including cases, patents, software and broadcasts. It uses type-specific fields such as case names and patent numbers, keeps mapped creator roles in their original order, and uses Zotero's normalized date parts where available. Original field values remain in the import archive. The import also preserves scoped Zotero keys, collection hierarchy and membership, manual and automatic tag provenance, child notes and attachment annotations. Managed attachments are streamed into the library blob store and verified by SHA-256. Put the copied storage directory beside `zotero.sqlite`. Open **Imported notes and annotations** in the reference inspector to read the imported text. Metis saves both the original note HTML and a plain-text version. The inspector renders the plain text. Annotation records retain the original attachment key, file digest when the file is available, page label, and Zotero position. Missing files and unsupported item types appear in the report. `METIS_BLOB_ROOT` configures the managed storage directory. Unmodified retries reuse the same item and request IDs. A changed source record that collides with an existing record produces a conflict for review.

Standalone Zotero notes and attachments become individual library records and keep their tags and collection membership. A standalone note starts with its imported plain text in **Shared note**, where collaborators can edit it. The import preserves existing shared edits on subsequent runs. Embedded images are available as managed attachments, and original note content remains available in **Imported notes and annotations**. A standalone PDF stays searchable by title and retains its imported annotations. [Zotero standalone notes](https://www.zotero.org/support/notes#standalone_notes) · [Zotero standalone attachments](https://www.zotero.org/support/attaching_files#child_versus_standalone_attachment_files)

To include linked files, add `--linked-root /path/to/copied-files` for files stored relative to Zotero's linked attachment base directory. For a recorded absolute path that changed when you moved machines, add `--map-linked-root 'D:\Research\Papers' /path/to/copied-papers`. Repeat the option for other recorded roots. A more specific mapping takes precedence. Metis reads files beneath the selected folders and stores each verified copy by digest. The original paths stay on the import machine. [Zotero linked file documentation](https://www.zotero.org/support/attaching_files#linked_files)

If files arrive later, run the importer again with the same source profile UUID and library IDs. The importer repairs unresolved attachments in place and keeps the reference's local edits and existing files. Different bytes for an already imported attachment produce a conflict for review. The library's **Attachments** section shows unresolved entries with their Zotero key.

If the destination rejects a file for size or checksum, or the importer loses the upload confirmation after retrying, the reference and its confirmed files still import. The unresolved attachment keeps its Zotero key and annotation metadata. The CLI reports the failed file and exits with a failure status even when it saved the reference. Reimporting with the same identity repairs the attachment once the destination confirms the file.

Zotero highlights and notes with compatible page positions become shared PDF annotations when their original PDF is available. They retain their annotation IDs and open in the PDF reader on the original page. Editors can edit them and include them when transferring a reference package. The original Zotero annotation metadata stays on the reference, including other annotation types and annotations whose files are missing. A reimport preserves edits and deletions made in Metis.

To materialize annotations for an existing Zotero import, call `POST /items/{id}/annotations/zotero` with an `Idempotency-Key` UUID. Use an editor or owner credential. The receipt reports added, existing and skipped annotations. Use a new key after repairing a missing PDF. Older gateways still accept the archived annotations. Run the import again with the same source identity after updating the gateway to add the shared annotations. [HTTP contract](openapi.yaml)

## HTTP contract

Prefix all routes with `/v1/libraries/{METIS_LIBRARY_ID}`. Send a bearer token. JSON requests use `Content-Type: application/json`.

| Method and path | Request and response |
| --- | --- |
| GET /items | Search with `q` and page with `after`. Use `mode=metadata` for indexed reference details. Returns items and next. |
| PUT /items/{uuid} | Send an Idempotency-Key UUID, baseRevision and data with CSL type and title. Use revision zero to create. Returns id, revision and change cursor. Conflicts return HTTP 409. |
| PATCH /items/{uuid} | Send `baseRevision`, an object named `fields`, and an Idempotency-Key UUID. Use `removeFields` to delete optional fields. Concurrent edits to separate fields merge. A conflicting field returns HTTP 409 with the current revision and proposed and stored values. |
| POST /items/{uuid}/metadata-approval | Send `baseRevision`, `jobId`, selected zero-based `findings` indices, and an Idempotency-Key UUID. Returns the item revision and the approved job and findings. |
| PUT /items/{uuid}/trash | Send `baseRevision`, `trashed`, and an Idempotency-Key UUID. Use `true` to move to Trash or `false` to restore. |
| GET /duplicates | Page groups of active references sharing a DOI, book ISBN, or URL. Use `kind` and `after`. Fetch `/duplicates/{key}` to page the members of one group. |
| PUT /items/{uuid}/duplicate | Send `baseRevision`, `target`, `targetRevision`, and an Idempotency-Key UUID. Archives the selected copy and redirects citation relinking to the retained reference. |
| GET /items/{uuid} | Returns id, revision and complete item data. |
| GET /bibliography | Returns active CSL JSON records in `items` and a `next` cursor. Pass `next` as `after` until it is null. |
| GET /bibliography/export/{format} | Choose `ris` or `bibtex`. Concatenate the returned `parts` and inspect the conversion `report`. |
| POST /bibliography/parse/{format} | Send up to 16 MiB as UTF-8 `text/plain`, with `ris` or `bibtex` as the format. Returns converted `items` and a `report`. |
| POST /bibliography/import | Send up to 100 CSL JSON references in `items` with an Idempotency-Key UUID. Returns an `imported`, `present`, or `trashed` status per reference. |
| GET /changes?after=0 | Returns up to 100 change receipts in cursor order. Supply an inclusive `through` checkpoint to page through a fixed window with `next`. A `bibliography-import` receipt groups a batch's reference IDs and statuses. |
| GET /receipts/{idempotencyKey} | Returns the committed library change receipt for the original `Idempotency-Key`. Owners and editors can look up receipts in their library. A capture credential can look up its own receipts. |
| POST /citations/export | Send version 1, style, styleVersion, locale, localeVersion and clusters. Each cluster has an occurrence id and ordered references to item IDs. Returns a portable ASCII marker with bibliographic snapshots. |
| GET /citations/styles | Discover the installed CSL styles, locales and bundle revisions. |
| POST /citations/render | Send a transfer marker with installed bundle revisions and receive ordered citation strings and bibliography entries. |
| POST /citations/refresh | Send document-ordered markers with one citation occurrence each. Returns rendered citations, an updated bibliography, and repaired duplicate occurrence IDs. |
| POST /citations/relink | Send the same markers to the receiving library. Returns updated markers and a status for each source. |
| PUT or GET /blobs/{sha256} | Upload or download immutable attachment bytes in this library. |
| POST /citations/decode | Send a marker. Returns its validated manifest without fetching source items. |

Look up a receipt after losing a write response, including when a library restore replaces the owner credential that signed a discovery offer. HTTP 404 means no committed receipt is visible to the caller at the time of the lookup. An in-flight write may still commit. When retrying the original request, reuse its key and supply any evidence it still requires. Use `GET /jobs/{id}` for the current status of a research job.

### Search references

Choose **Reference details** under **Search in** to find titles, creators, publishers, publication dates, identifiers, and tags. You can also search by specialist fields such as a film director, a case docket number and court, or a conference venue. A text query matches all its words across those fields. The last word can be a prefix while you type. Enter a full DOI, ISBN, or URL to look up that identifier. Latin accents are optional in text searches. Collection and tag filters apply in this mode, and **Titles** searches for a literal substring.

Press Tab from the search field to enter the results. Use Up and Down to move one row, Page Up and Page Down to move a screenful, and Home and End to reach the first or last loaded result. Press Enter to inspect the reference or open its matching PDF page. **Back to results** returns focus to the list. **Load more** retrieves the next page and moves keyboard focus to its first result. The browser keeps only the visible rows and a short buffer mounted, while exposing each row's position to assistive technology. [WAI-ARIA grid pattern](https://www.w3.org/WAI/ARIA/apg/patterns/grid/)

A packaged Linux check with Orca 46.1 verified the updated table total after adding a result, the row positions and reference titles, and focus returning from the inspector. In a 55-reference library, **Load more** moved focus to reference 51 and Orca announced the final total and row position.

### Transfer a bibliography

Open **Bibliography** in the library to import or export CSL JSON, RIS or BibTeX. Readers can export. Editors and owners can import CSL JSON files up to 64 MiB and RIS or BibTeX files up to 16 MiB. Export includes citation metadata such as creators, dates, DOI, ISBN, and public web links. Use a library backup to move the complete library with its collections, credentials, files, Trash, notes, and annotations. [CSL JSON schema](https://github.com/citation-style-language/schema/blob/master/schemas/input/csl-data.json)

RIS and BibTeX conversions report skipped records and metadata the format drops or changes. RIS keeps Metis UUIDs in `ID`. BibTeX keeps them in `metisid` and preserves usable citation keys. If a key is reused, the first reference in UUID order keeps it and later references receive unique keys. Keep these identifiers when editing exported files if you want citation markers to reconnect by ID. [Citation.js](https://citation.js.org/)

Metis keeps UUIDs from the file so portable citation markers relink by ID in the receiving library. For other records Metis assigns IDs from the normalized citation metadata. Repeating an import reports existing references and leaves their edits and Trash state intact. A batch commits as a unit. If a later batch fails, the dialog reports how much was processed and the same file can be imported again.

### Transfer a reference with its files

Open a saved reference and choose **Export reference package**. In the receiving library, open **Bibliography → Import reference package** and select the downloaded ZIP. The package carries the reference UUID, earlier UUIDs, CSL metadata, catalogue links, and up to 64 managed attachments in 128 MiB. Metis verifies each file's SHA-256 before importing the reference. Use a library backup to transfer the complete collection and collaboration history.

Metis queues the ZIP on this device before uploading it. **Pending reference packages** shows imports waiting to sync and lets you retry, download, or discard the ZIP. Reconnect after a browser restart or sign in again with the same institutional account after a session expires. Metis keeps the original request key and checks for its receipt before sending the ZIP again. If the server already committed the import, Metis uses that receipt to confirm it.

Metis first looks for a saved UUID or an earlier UUID from a transfer. When those IDs are missing, it can reuse a unique active reference by DOI, book ISBN, or normalized URL and item type. If only one reference has a DOI, a shared normalized URL and verified PDF digest can also connect an earlier generic capture with its more specific citation. The receiving record keeps its metadata, and the package adds distinct files and compatible catalogue links. Conflicting matches require duplicate review. If only a trashed matching reference exists, restore it before importing. Earlier UUIDs resolve in reference links and portable citation markers. They travel in later packages, library archive version 13, and shard moves.

Both package versions can carry `referenceAliasIdentifiers` for earlier UUIDs. The manifest records fingerprints of earlier DOIs and normalized URLs, the type for each URL, and validated book ISBNs. This lets the receiving library recover a saved link or citation from an independent copy whose UUID is missing. Import stores the first available identifier snapshot for each alias and uses it for link recovery. Active matches take precedence, and an identifier that leads to multiple retained references requires review. Backups from archive version 15 onward and shard moves preserve these snapshots. Apply migration 036 and update the gateways and backup and move tools before exchanging packages with earlier identifiers.

If the receiving reference already has the exact bytes of a verified PDF, Metis can make that attachment readable as a PDF using its local filename. This also restores PDF links when a package contains files alone.

Select **Include PDF annotations** to export up to 1,000 active Metis highlights and page notes with their attachment digests and page numbers. If an annotated PDF moved to another active reference, the export includes the exact PDF version from that reference. The receiving library keeps edits and deletions for existing IDs on the same PDF and page. If an ID already belongs to a different PDF or page, the import returns HTTP 409 with the saved annotation ID, digest and page. The import reports how many annotations it added and how many existing records it kept. Annotation packages use version 2.

Select **Include PDFs from archived duplicates** on a retained reference to add earlier PDF versions. Select **Include PDF annotations** as well to include highlights and page notes whose exact PDF is packaged, including marks on a duplicate that no longer holds its own copy. The ZIP uses the retained reference's metadata and includes each exact PDF once. The same file, annotation, and size limits apply to the full package.

Agents can download the ZIP with `GET /items/{id}/package`. Pass `annotations=true` to select version 2, and `archivedPdfs=true` to include the earlier PDFs. The server confirms the latter option with `X-Metis-Reference-Package-Archived-Pdfs: true`. To transfer the ZIP to another library, send `POST /reference-packages` with `Content-Type: application/zip` and an `Idempotency-Key` UUID. After a lost response, look up the key with `GET /receipts/{idempotencyKey}`. The TypeScript and Python SDKs expose the import outcome and the file and annotation counts. If the lookup returns HTTP 404, retry with the original ZIP and key. [OpenAPI contract](openapi.yaml)

### Share a reference, PDF page, or annotation link

Choose **Copy reference link** from a saved reference, **Copy PDF page link** in the reader, or **Copy annotation link** on a saved highlight or page note. Opening the link resumes at the saved reference, exact PDF page, or selected annotation after sign-in. The URL carries library and reference IDs and, for a PDF page, its digest and page number. Annotation links also carry the annotation ID. Recipients use their own library access.

The standalone desktop library copies `metis://` links that can reopen an installed Metis app from another application. Shared libraries still copy web links. Choose **Open in Metis Desktop** on a shared link to use an existing desktop connection. Metis opens a matching connection or asks you to connect to the linked library. When the shared library is temporarily unavailable, Metis retries the link automatically. Selecting a different reference cancels the pending open. The Linux Debian package, macOS app bundle, and Windows installer declare the protocol handler. [Electron protocol links](https://www.electronjs.org/docs/latest/tutorial/launch-app-from-url-in-another-app) · [Desktop Entry specification](https://specifications.freedesktop.org/desktop-entry/latest-single/)

After transferring a reference or file, sign into the receiving library and paste the original link under **Open reference link**. Metis uses saved UUIDs and follows duplicate redirects. A PDF link checks the original reference, the retained reference, and related archived copies for the exact digest before looking at other active references with those bytes. It can use another active reference when that copy is unique. Include annotations in the export to retain annotation links. The receiving library matches the annotation ID and its PDF digest even when multiple references contain that PDF. A deleted or missing annotation is reported as unavailable. The paste action resolves the link within the library you are using, including when the URL came from another server.

**Open reference link** also accepts Zotero `zotero://select` and `zotero://open-pdf` links from personal and group libraries. A PDF link opens the exact imported attachment and the saved annotation when the link includes one. If multiple imported copies match, Metis reports the ambiguity. Reimport a group library with the same profile UUID to record its public Zotero group ID if it was imported before this feature.

Reference packages carry fingerprints for these Zotero links. PDF and annotation links travel with their corresponding files and marks. Apply migration 037 on each shard to index existing imports. Library backups and shard moves rebuild the index from the saved metadata. Agents can call `GET /zotero-links` with a `url` query parameter or use `resolve_zotero_link` in MCP, then pass the returned reference and optional attachment and annotation to the usual Metis link resolver. [HTTP contract](openapi.yaml)

Imported Zotero PDF page and annotation links keep their fingerprints when the PDF is removed from its original reference. If the same PDF is attached elsewhere in the library, the link can reopen the saved page or annotation using those bytes. A matching Zotero binding that still has its attachment takes precedence. Migration 039 restores lookup entries for detached PDFs whose fingerprints were already saved in reference packages. An older import that lost its source keys before this update needs a new import from the same Zotero profile to recover them.

Newly copied reference and PDF page links can include the reference's DOI and a book's validated ISBNs. For works identified only by a web link, Metis includes a fingerprint of the normalized URL and the reference type. When the original UUID is missing, the receiving library checks active references first. It can then follow reviewed duplicates or earlier identifiers from an imported package to a single active reference. URL fingerprints are matched within the reference type, and ISBN matches respect known editions. An earlier URL-only link can still find a reference that now has a DOI. To open a PDF page, the receiving copy must contain the exact saved bytes. When several references contain those bytes, a unique bibliographic match can select the right copy. Annotation links use the original annotation ID and PDF digest.

Agents can resolve these links with `GET /items/{id}/link` or the MCP tool `resolve_reference_link`. Pass the `attachment` digest for a PDF link and both `attachment` and `annotation` for an annotation link. For an annotation link, `id` remains the reference that owns the mark. If the PDF moved to another active reference in the library, `attachmentItem` identifies the reference supplying the exact bytes. The reader opens the original annotation at its saved page, even when several references hold a copy of that PDF. [OpenAPI contract](openapi.yaml)

### Move references to Trash

Choose **Move to Trash** in the reference inspector. The **Trash** view lists recoverable references and offers **Restore reference**. Active library and PDF searches exclude references in Trash. Agents can list them with `GET /items?view=trash`. Moving or restoring a reference creates a change receipt with its current `trashed` state.

Trash preserves the reference UUID, collections, notes, annotations, and attachments. Direct lookups and citations that already use the UUID can still resolve it. Identifier-based relinking searches active references and can follow reviewed duplicate redirects to an active reference. Library archive version 8 introduced Trash state. Version 9 also preserves duplicate links.

In a hosted deployment, apply migration 018 and update every gateway for a shard before using Trash there. Older gateways still include trashed references in active lists.

### Review duplicate references

Open **Duplicates** to compare references that share a DOI, book ISBN, or web link. Choose the reference to keep and archive the other copy. Its original record, notes, annotations, collections, and PDFs remain in Trash. Use **Open retained reference** to follow the link, or **Restore reference** to bring the archived copy back with its original UUID and remove its redirect.

Relinking a portable citation follows duplicate links to the retained reference and retains the original locator and citation options. The API reports `matchedBy: duplicate`, including when an earlier identifier is found on an archived copy. If the identifiers point to multiple retained references, the API reports an ambiguous source. Apply migration 020 and update the gateways on each shard before using duplicate review in a hosted deployment.

In MCP, call `list_duplicate_groups` by DOI, ISBN, or URL, then use the returned key and the same kind with `list_duplicate_group_references`. Editors and owners can choose which copy to retain and call `archive_duplicate` with both references' current revisions. Use `search_references` with `view` set to `trash` to find archived copies. To restore a copy and remove its citation redirect, call `set_reference_trash` with `trashed` set to `false` and its current revision.

### Relink citations after transfer

Generate a citation in the reference inspector and open **Portable citation marker** to copy the marker. In the receiving library, choose **Relink citations** and paste one marker per line in document order. Copy the updated markers back to the document using the same order.

Agents can send `{"markers":[...]}` to `POST /citations/relink` using a reader or editor credential for the receiving library. Metis checks the stable reference ID first, then looks for a normalized DOI. For books it also tries a validated ISBN if the DOI has no match. A conflicting DOI prevents that ISBN match. An exact normalized URL and CSL type can match sources that have neither a DOI nor an applicable ISBN. ISBN-10 and its ISBN-13 equivalent match the same edition. If a book lists several ISBNs, every matching ISBN must point to the same record. [ISBN conversion](https://www.isbn.org/about_ISBN_standard) · [Library of Congress cataloguing guidance](https://www.loc.gov/marc/bibliographic/bd020.html)

Linked sources use the receiving record's bibliographic fields and ID. Missing or ambiguous sources keep the embedded citation snapshot. Locators, notes about the citation such as prefixes and suffixes, and occurrence order travel with the marker. The response identifies linked, embedded and ambiguous sources. If unresolved markers contain conflicting snapshots for the same source ID, the API identifies the conflict for review.

## Read and annotate PDFs

Choose **Import PDF** in the library to create a reference from a local PDF of up to 64 MiB. Metis uses the filename as the initial title, saves the reference and file together, and queues local text indexing. You can edit the title, read the PDF, and use it in research from the new reference. The shared desktop app can queue the entire import while offline. Pending imports survive restarts and appear in **Pending PDF uploads** until the reference and PDF sync.

Agents can create the reference with `PUT /pdf-imports/{id}/{sha256}` using a new reference UUID, the original PDF bytes, an `Idempotency-Key` UUID, and an optional URI-encoded `X-Metis-Filename` header. Use the same UUIDs, filename, and bytes when retrying. The MCP tool `import_pdf` accepts PDFs up to 1.5 MiB before encoding and returns the reference ID and digest for `start_research`. [HTTP contract](openapi.yaml)

Attach a PDF from a reference’s inspector or open one imported from Zotero with **Read**. The reader loads PDF.js and its worker from Metis on demand. Use the page controls and zoom, select text to highlight it, or add a page note. The desktop application serves its own files and annotation database, so reading and annotating a local PDF work without internet access. On a shared server, readers can view annotations and editors can create, edit and delete them. The reader applies live changes within the annotation range you have loaded. During a brief outage, the reader retries the interrupted portion of the PDF and keeps the page and linked annotation selected.

On desktop, **Attach PDF** queues files up to 64 MiB for a shared library. Save a new offline reference before adding its PDF. The file survives app restarts and uploads after the reference has synced. Use **Pending PDF uploads** to download a queued file or retry an upload. When the gateway asks the app to wait before retrying, that deadline survives a restart and also applies to manual retries. The server adds each distinct PDF to the current attachment list, keeping files that other editors added in the meantime. Update hosted gateways to a version that supports the PDF attachment endpoint before syncing queued files.

Agents and clients can use `PUT /items/{id}/pdf/{sha256}` with `Content-Type: application/pdf`, the PDF bytes, and an `Idempotency-Key` UUID. An optional `X-Metis-Filename` header supplies the URI-encoded filename. Use the same key and bytes when retrying a failed response. The server verifies the digest and returns the attachment receipt. [OpenAPI contract](openapi.yaml)

An annotation records the reference, immutable attachment digest, and one-based page number. Highlights also carry selected text and PDF-space coordinates. Replacing a file does not move the annotations to the replacement. Backups include the annotation records and their attachment bytes. A Zotero annotation with a stored page index can open the corresponding page from the inspector. Research evidence opens the cited page by exact PDF digest, including when the file moves to another reference in the library.

In the desktop's shared library, keep a PDF offline and open pages while connected to save a recent copy of their annotations. You can add highlights or page notes, edit comments, and queue deletions while disconnected. **Pending PDF annotations** opens affected pages and downloads drafts. If someone changes the same annotation first, compare the comments and choose **Keep server version** or **Apply my comment**. Applying your comment keeps the server's current highlight geometry. Deleting a changed annotation requires a separate confirmation. When someone deletes the annotation you edited, **Save as new annotation** keeps your draft on the same page under a new ID. An offline deletion clears from the queue if the server has already deleted that same annotation.

Agents can list page annotations with GET /items/{id}/annotations and the attachment and optional page query parameters. Send a UUID, Idempotency-Key, baseRevision and annotation data to PUT /items/{id}/annotations/{annotation}. Send the current revision to DELETE on the same path. Conflict responses can include the current annotation for review. Authenticated blob responses support HEAD and a single HTTP byte range. [PDF.js API](https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib.html)

## Organize a library

Use **Manage collections** to create a collection, rename it, or move it under another collection. Add or remove the selected reference from its inspector. A reference may appear in several collections. The collection filter uses direct membership. Move or remove child collections and references before deleting a collection.

In the shared desktop app, collection changes and membership changes are saved on the device before syncing. You can create a child under a pending parent or add a pending reference to a collection. The unfiltered collection view includes pending additions, and saved results omit pending removals. Open **Pending collection changes** to resolve a revision conflict, retry a blocked change, or download a draft. Applying a pending edit preserves any name or parent change you left untouched. Each collection and each reference membership can have one pending change at a time.

Enter tags one per line in the inspector. Tag filters ignore case and Unicode composition. You can combine title, tag, and collection filters. Tags are included in pending offline reference edits and use the same field conflict review.

Agents can manage collections through GET /collections and PUT or DELETE /collections/{id}. Send the current baseRevision and an Idempotency-Key UUID for a mutation. A revision conflict returns the current collection in details.current, or null if the collection is unavailable. PUT and DELETE /collections/{id}/items/{item} add or remove an association. GET /tags lists tag labels. Use collection and tag query parameters on GET /items to filter results. The change feed includes collection and collection-membership receipts with their kind.

## Browser capture and source discovery

In **Team access**, create a **Browser capture** credential and install the connector for your browser.

- **Chromium.** Turn on Developer mode on the extensions page and load the `metis/connector` directory as an unpacked extension.
- **Firefox 128 or later.** Run `npm run build:connector:firefox` from `metis`. Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `metis/build/connector-firefox/manifest.json`. Pin Metis from the Extensions menu for toolbar access. The temporary installation ends when Firefox closes. A persistent installation requires a signed release. [Firefox temporary installation](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)

To prepare a Firefox release, run `npm run package:connector:firefox` from `metis`. Upload the versioned ZIP in `build/connector-firefox-release` to Mozilla Add-ons for desktop signing. The release runs in standard Firefox windows and requires Firefox 140 or later for built-in data consent. Its manifest declares the data categories for the capture token, page URL, metadata, and available PDF sent to the connected library. Use the same add-on ID for upgrades and advance the version in `connector/manifest.json` before submitting another release. [Mozilla Add-ons submission](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/) · [Mozilla add-on data policy](https://extensionworkshop.com/documentation/publish/add-on-policies/#62-user-consent-and-control)

Verify the returned XPI from the checkout used to build it. Set `DATABASE_URL` to a disposable Metis database and use a release Firefox browser with Geckodriver. The test compares the packaged files to the checkout and lets Firefox verify the signature. It permanently installs the add-on in a fresh profile, queues a capture during a service outage, restarts Firefox, then verifies that the same connection can sync the queued reference and PDF. Pass an older signed XPI as the second argument to test upgrading an installed connector with a queued capture. [Firefox add-on signing](https://support.mozilla.org/en-US/kb/add-on-signing-in-firefox)

```sh
npm run test:connector:firefox:signed -- /path/to/metis-connector.xpi
```

Open the connector settings, enter the Metis server origin, library ID and issued capture token, then choose **Connect library**. Settings tabs share the active connection and keep any values you are still editing. The toolbar button captures the active page. It displays **OK** when the reference is saved, **…** when it accepts a capture into the queue, or **!** when the capture needs attention. Hover over the button for details. The token can verify the connection, submit captures, and attach PDFs through its own capture receipts. Reading library contents requires separate access.

The connector keeps up to 16 pending captures and 128 MiB of downloaded PDFs in the browser profile. It retries when Metis becomes reachable, including after a browser restart with the extension still installed. You can close the source tab after the toolbar confirms the capture is queued. Before resending an interrupted capture or PDF upload, the connector looks up its original receipt. When it finds a committed receipt, it finishes the queued action without resending the PDF. Pending captures stay bound to their original server, library, and token. In the connector settings, use **Retry connected library** to retry pending captures for that connection, or **Discard** to remove a draft from the browser. A server retry deadline pauses capture writes to that library across library switches, browser restarts, and manual retries. Captures to other libraries continue independently.

If a collaborator archives the captured reference as a duplicate before the PDF upload commits, the queued PDF follows the retained reference in the same library. The upload response keeps the original capture ID and reports the attachment's owner as `attachmentItem`. Replaying a committed upload returns the same receipt even if the reference is archived again later.

A verified upload can also confirm a match to a transferred reference. When the captured identifier matches an earlier identifier from a reference package and that reference already holds the exact PDF, Metis moves the untouched capture to recoverable Trash and reuses the existing attachment. The same PDF can confirm a newly identified DOI at the saved page URL even when the earlier DOI-free reference has a different title. Captures with edits, notes, collection assignments, or reviewed redirects stay independent, as do captures with competing matches. The upload receipt connects the original capture ID to the retained attachment.

The connector reads the page’s embedded citation metadata, authors, date and identifiers, with the page title as a fallback. It queues that metadata before asking Zotero for more detail or downloading a publisher PDF. If the browser closes during translation, the connector can sync the metadata it already saved. If the PDF download is interrupted, you can attach a saved copy later. Downloads omit publisher cookies and credentials and accept files up to 32 MiB. Metis verifies the SHA-256 and stores the original bytes as a managed attachment, which the reader and text index can use even after the publisher URL changes. Different byte versions remain separate attachments.

If a publisher adds a DOI, Metis looks for that DOI first. It can then reuse a single DOI-free reference at the same normalized URL. A matching reference type takes priority. Metis can also match a generic capture to a more specific citation type when the titles agree. When both book records have validated ISBNs, they need at least one ISBN in common. If the identifier matches only archived duplicates, the capture follows them to a single active retained reference. A URL match through an archived duplicate checks the retained reference's type and ISBN. When the capture supplies a new DOI, this fallback also requires the retained reference to have no DOI. The connector keeps the existing metadata and attaches any newly captured PDF to the saved reference. Multiple eligible references require review. If the matching reference and any retained copy are all in Trash, restore the reference before capturing it.

For a PDF opened directly in Firefox's built-in viewer, the connector saves the title and URL. It can also attach the bytes when the publisher allows the cross-origin download or the extension has permission for that origin. Saving from the publisher's article page allows the usual same-origin download. [Firefox activeTab permissions](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/activeTab_permission)

When the publisher PDF can't be downloaded, open **Metis Connector settings → PDFs to attach** and choose a PDF you've already saved. If the reference is still queued, choose the file beside it under **Pending captures**. Metis uses the original capture to attach the file to the same reference and queues the upload if the library is offline. The connector remembers the 16 most recent requests for a PDF across restarts, separately from pending uploads. A file can be attached only through the original server, library, and credential.

PDF requests show the captured page and time. Different publisher page or download URLs get separate requests even when they share a reference and filename. Recapturing the same page with the same download URL refreshes its existing request. The connector uses a local fingerprint to distinguish URL parameters and leaves them out of the displayed page address.

On an arXiv abstract page, the connector saves the stable preprint DOI and article URL, then uses the selected revision in the PDF link and filename. It reads the revision from the submission history when the page URL omits it. Repeated captures of different revisions share a reference and retain each distinct PDF. An older URL-only capture of the preprint can receive the PDFs with its existing metadata intact. [arXiv identifier guide](https://info.arxiv.org/help/arxiv_identifier.html)

The translation API uses the same stable DOI and article URL for arXiv abstract pages, including when Zotero falls back to embedded metadata. A version in the requested abstract URL selects that version's PDF in the preview. [arXiv DOI guide](https://info.arxiv.org/help/doi.html)

Set `METIS_ZOTERO_TRANSLATOR_URL` to enable the Zotero web translator catalogue. This optional setting works in the desktop service and the server deployments. For desktop, a translator on the same machine can listen on `http://127.0.0.1:1969`. For Compose, use an origin that the Metis API container can reach over a private network. Run a maintained Translation Server with private-address and redirect checks and access limited to public destinations. The pinned upstream revision below reproduces development verification with Node 24.15. Its dependency audit reports unresolved advisories. [Zotero Translation Server setup](https://github.com/zotero/translation-server/tree/35d54072bf14a5be674640696a20e4e4095b590a)

```sh
git clone https://github.com/zotero/translation-server.git
cd translation-server
git checkout 35d54072bf14a5be674640696a20e4e4095b590a
git submodule update --init
npm ci --omit=dev
NODE_CONFIG='{"host":"127.0.0.1","allowPrivateAddresses":false}' npm start
```

Reconnect the browser extension after enabling the service. When a user saves a page, Metis sends the public HTTPS URL to the translator after removing the query and fragment. For PLOS journal articles, it keeps the validated DOI in the query because the DOI identifies the article. Web translation shares the offline Zotero importer's field map, so captures can retain a film's credits, a court case's docket and reporter, or a presentation's venue. The extension keeps the embedded page metadata when translation is unavailable or yields several choices. The browser downloads any PDF it can retrieve from the original page origin. Agent and capture credentials can use `POST /capture/translate` with `{ "url": "https://…" }` to preview a reference. Send the preview's `reference` to `POST /capture` to save it. The preview returns `result: null` for pages with zero or multiple references.

The connector can fill missing citation fields from inline Schema.org JSON-LD for supported works such as articles, films, datasets, and legislation. It selects a work through the page's `mainEntity`, a matching URL, or a single unambiguous inline work. Publisher citation tags take priority. A film page can supply its director and cast when Zotero translation is unavailable. [Schema.org main entity](https://schema.org/mainEntity) · [Schema.org movie credits](https://schema.org/Movie)

Enable `METIS_CROSSREF_ENABLED=1` for Crossref and `METIS_DATACITE_ENABLED=1` for DataCite. Each works independently in **Discover sources**. DataCite includes datasets, software and preprints such as arXiv records. Optionally set `METIS_CROSSREF_EMAIL` or `METIS_DATACITE_EMAIL` to identify the installation to the corresponding provider. When both are enabled, DOI lookup returns the first verified exact match. Bibliographic search interleaves the two ranked lists, combines duplicate DOIs and reports a provider outage alongside any available results. Each candidate links to its catalogue record. [Crossref REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) · [DataCite REST API](https://support.datacite.org/docs/rest-api)

Metis shares one Crossref request at a time between gateways and research workers through the directory database, or the library database for standalone installations. Search and DOI lookup have separate start intervals. A Crossref rate-limit response pauses both until the upstream retry interval elapses. Keep the same Crossref contact configuration across the installation and apply the database migrations before starting the updated gateways and workers. [Crossref request limits](https://www.crossref.org/documentation/retrieve-metadata/rest-api/access-and-authentication/)

Choose **Save to library**, then **Open reference** to see the saved record and its attachments. The reference keeps links to each catalogue that returned its DOI. A unique match keeps the existing bibliographic metadata and adds any new catalogue links. Multiple matches return a conflict. Catalogue evidence follows an archived duplicate only if the retained reference has the same DOI or has no DOI.

Agents can use `GET /discovery` with either `doi` or `q`, or call `find_sources` over MCP. Send the selected candidate with its `offer` to `POST /discovery/save` with an `Idempotency-Key` UUID. The MCP equivalent is `save_discovery_result`. Offers are scoped to the library and last one hour. Saving makes no further catalogue request. Reuse the original idempotency key to retrieve a committed receipt after a lost response, even after the offer expires. Use `POST /capture` for ordinary CSL metadata capture. [OpenAPI contract](openapi.yaml)

With a research model and at least one catalogue enabled, editors can enter a research question in **Discover sources**. The model receives the question and proposes up to three searches. The configured catalogues receive those search terms. Metis merges matching DOIs, ranks them using the returned order, and shows which searches ran. You choose which references to save.

Agents can submit `{"mode":"discover","question":"…"}` to `POST /jobs` with an `Idempotency-Key` UUID. Poll `GET /jobs/{id}` for ranked candidates, the queries that returned each record, and any unavailable searches or providers. The usual job cancellation and retry endpoints apply. `GET /research/capabilities` includes `discover` when both a model and a catalogue are available. In hosted mode, configure the same model and catalogue settings on the API and workers that serve the library's shard. Upgrade the workers before enabling a new catalogue so manual and model-assisted searches have the same coverage.

Agents can attach PDF bytes with PUT /capture/{receiptId}/pdf/{sha256}. Use the metadata request's idempotency key as `receiptId`, and send a separate idempotency key for the upload. A repeat upload of identical bytes keeps a single attachment.

Set `METIS_PMC_EMAIL` to the installation maintainer's email address to enable PubMed Central PDF lookup. Open a reference with a saved DOI and choose **Find PDFs in PubMed Central** under **Attachments**. Metis sends the DOI and the installation contact to the PMC ID Converter. It shows versions with a PDF and an explicit reuse license that permits commercial redistribution of the original article. Choose a version to save its original PDF. The managed attachment records its version, license and source, and is available to the reader, PDF search and research workspace. The library's external discovery policy applies to both lookup and import. [PMC ID Converter](https://pmc.ncbi.nlm.nih.gov/tools/id-converter-api/) · [PMC Article Datasets](https://pmc.ncbi.nlm.nih.gov/tools/pmcaws/)

Agents can call `GET /items/{id}/pmc-pdfs` or MCP `find_pmc_pdfs`. To import a selected result, use `POST /items/{id}/pmc-pdfs` with the lookup's `doi`, `versionedId` and `checksum` and a new idempotency key. The MCP equivalent is `import_pmc_pdf`. The returned SHA-256 identifies the attached PDF in research jobs. Repeat the same request and key if the response was lost. If the provider changes the file, look up the versions again. [HTTP contract](openapi.yaml)

Set `METIS_ARXIV_EMAIL` to the installation maintainer's email address to enable arXiv lookup and import. Under **Attachments** on a saved arXiv reference, choose **Find arXiv PDF**. Metis uses the edition from the saved URL or DOI, or resolves the current edition when the identifier has no version. Enter a version number to choose another edition. Metis checks the exact abstract page and offers import for CC0, CC BY, CC BY-SA and CC BY-ND editions. The PDF keeps its edition, source URL and license in the reference and in exported reference packages. Identical bytes are stored once even when several editions share them. [arXiv permissions and reuse](https://info.arxiv.org/help/license/reuse.html)

Agents can call `GET /items/{id}/arxiv-pdf` with an optional `version` query, then send the returned `offer` to `POST /items/{id}/arxiv-pdf` with an idempotency key. MCP exposes `find_arxiv_pdf` and `import_arxiv_pdf`. An offer allows an import for ten minutes. Retries of a committed import return the original receipt even after the offer expires. Both lookup and import apply the library's external discovery policy. Allow at least 15 seconds between upstream requests, including lookup and PDF retrieval. On HTTP 429, honor `Retry-After` and reuse the offer and idempotency key. Gateways in a hosted deployment coordinate requests using the shared placement directory. Run `node service/hosted.mjs migrate` before enabling the integration in hosted mode. [HTTP contract](openapi.yaml) · [arXiv crawler policy](https://info.arxiv.org/help/robots.html)

## Research jobs

An open analysis, AI-assisted source search, or research workspace resumes reading job status after a temporary gateway outage. A submission retries with its original job ID if the response is lost. You can reopen a submitted job from **Research workspace → Shared history** after closing a view or restarting the app.

A model provider response of HTTP 408, 429, 502, 503, or 504 requeues the same job and frees its worker slot. Metis retries up to twice, after at least two seconds and then eight seconds, and honors longer `Retry-After` delays up to one day. While waiting, the job API reports `retryAt` and the workspace shows that the model will be retried. Each inference request counts toward the library's daily limit. Archive version 14 and shard moves preserve the deadline and retry count. Apply migration 035 before deploying the updated gateways, workers, and archive tools.

In the desktop app, open **Research workspace → Local model settings** to connect the private library to a model running on your machine. Enter its full chat completions endpoint, such as `http://127.0.0.1:11434/v1/chat/completions`, and the model name. If the provider supports reasoning controls, you can also choose a reasoning effort. If the model server requires an API key, Metis encrypts it with the system credential store. Save to enable the research tasks allowed by the library's policy. Settings persist in the desktop profile. An already running job can finish with its current model. For a shared library, the server administrator configures its provider.

Configure a chat-completions-compatible model with METIS_AI_URL (the full completions endpoint) and METIS_AI_MODEL. A loopback provider keeps PDF text on the machine. A remote endpoint requires HTTPS and METIS_AI_ALLOW_REMOTE=true. METIS_AI_KEY supplies the provider credential when required. The application makes inference requests only after a library user submits a job.

For a model that supports Chat Completions reasoning controls, set `METIS_AI_REASONING_EFFORT` to a supported value such as `low`. The completion budget includes reasoning tokens, so lower effort can give the model more room for the answer and reduce latency. The setting applies to chat requests on the gateway and workers. [OpenAI reasoning controls](https://developers.openai.com/api/docs/guides/reasoning?api-mode=chat) · [vLLM reasoning controls](https://docs.vllm.ai/en/stable/features/reasoning_outputs/)

Metis can request one correction when the final answer contains incomplete JSON, invalid search queries, or unsupported PDF citations. The correction uses the original question and source passages and counts as a second inference request. Both calls share a 120-second deadline. A failed correction publishes no findings and starts no catalogue searches. Metis requires a final answer from the provider to publish results. If the provider returns reasoning alone, the job reports that the model's reasoning setting needs review.

### Research policy and usage

Library owners can open **Team access → Research policy** to use the installation's inference provider, allow only a loopback provider, or disable inference. The same settings can turn off external discovery, including catalogue searches, AI-assisted discovery and PubMed Central PDF import. Local PDF text extraction and OCR continue to work under these restrictions.

Set `METIS_AI_DAILY_REQUESTS` on every gateway and worker to impose a per-library request cap across the installation. The library owner can set a lower cap. A blank setting inherits the installation limit, and zero blocks new inference requests. Upgrade all gateways and workers before enabling the setting. Requests are counted when admitted to the provider, including attempts that return an error or are later cancelled. An already admitted request may finish after a policy change. Workers check the policy before sending each new inference request or an AI-generated Crossref query.

The counter resets at midnight UTC. When the daily cap is reached, new submissions and retries receive HTTP 429 with `Retry-After`. A queued job can also fail with the same limit message if another worker uses the remaining capacity first. The limit measures inference requests. Provider billing is tracked separately by the provider. Archive version 11 and shard moves preserve the policy and that day's count.

Use `GET /research/policy` to read the policy and effective usage or `PUT /research/policy` with the owner credential and an `Idempotency-Key` UUID to replace the settings. `GET /research/capabilities` shows the currently permitted operations. The live feed emits `research-policy` changes after saves. [OpenAPI contract](openapi.yaml)

### Work with PDFs

Select a managed PDF in the inspector to summarise it, extract proposed fields or answer a question. To work across sources, choose **Add PDF to research workspace** for up to eight PDFs, then open **Research workspace** to submit them together. The workspace opens evidence at the cited page of the pinned attachment version.

If a pinned PDF moves before submission, the workspace can follow its exact SHA-256 to the retained reference or the sole active reference holding that version. If multiple copies are eligible, replace the old pin with the intended reference. Metadata extraction in the workspace requires the PDF to remain on the selected reference. REST and MCP callers can opt in to following moved PDFs with `resolveMovedSources` on jobs with explicitly pinned sources.

To analyse PDFs across the library, choose **Analyse → Search indexed PDFs** in the workspace. Enter focused PDF search terms and a research question. Metis ranks distinct attachments by the number and rarity of terms on their strongest indexed page. The job pins the chosen attachment versions and shows links to their matching pages. A late match shifts the extraction window so the matching page is included. Search terms also help rank passages for the original question. Source selection uses the local index and the analysis uses the configured model under the library's research policy.

Agents can submit the same job via `POST /jobs` or MCP `start_research`. Send `sourceSearch` with `query` and optional `collection`, `tag`, and `limit`. The limit defaults to four PDFs and can be raised to eight. Metis searches indexed text from active references and samples up to 4,096 matching postings per term. Matching sources and attachment digests are returned in `input.sources`. Retrying the same submission key or requeuing the job keeps that selection even after the index changes.

```json
{
  "mode": "analyse",
  "question": "What changes in sediment stability did the field studies report?",
  "sourceSearch": {"query": "seagrass estuary sediment", "limit": 4}
}
```

**Shared history** shows manually submitted jobs and their current status to library readers, editors and owners. Results remain available after reload. Editors and owners can cancel or retry jobs from the workspace. Agents can page through summaries with GET /jobs and fetch results with GET /jobs/{id}. The live feed emits `research-job` changes when a visible job changes state.

For extraction status, use `GET /jobs/{id}?includePageText=false` to get each source's index, page count, and page range. Read page text from the original job with `GET /jobs/{id}/pages?sourceIndex=0&limit=4`. Keep the source index fixed and pass each `next` value as `after` until `next` is null. The MCP tools `get_research_job` and `read_extracted_pages` use these reads. [API contract](openapi.yaml)

POST /jobs takes an Idempotency-Key UUID, a mode (find, parse, summarise or analyse), an optional question and an ordered sources array of objects with itemId and sha256. Cancel with DELETE /jobs/{id}, and retry a failed or cancelled job with POST /jobs/{id}/retry.

Use a fresh `Idempotency-Key` UUID for each cancellation or retry, then reuse it if the connection drops. The MCP tools `cancel_research_job` and `retry_research_job` accept the same key as `idempotencyKey`. A repeat returns the current job without applying the command again, even if the first request was a no-op or another editor started a newer attempt. The change feed records keyed commands that produced no public state transition as `research-job-control` receipts. Upgrade all gateways before relying on keyed commands during retries.

A worker reads the PDF text layer and runs local OCR on pages that have little or no embedded text. English trained data ships with Metis. Set `METIS_OCR_DATA_DIR` to an absolute directory containing local `.traineddata.gz` files and `METIS_OCR_LANGUAGES` to up to three comma-separated language codes to use other languages. OCR makes no inference requests. [Tesseract language data](https://github.com/naptha/tessdata)

Choose **Extract text** in the reference inspector or submit a job with `mode: "extract"` to obtain normalized page text without a chat model. Results label each page’s extraction method and include the original attachment digest. The worker examines up to 200 pages per source and attempts OCR on up to 12 of them. Use an inclusive `pageRange` with `from` and `to` on each API source to process a later section of a long scan. Coverage reports pages examined, pages recovered by OCR, unreadable pages, and text omitted due to limits.

For model jobs, the worker selects passages and checks each quote against its cited passage. Results include the item ID, immutable attachment digest, page, offsets in normalized page text, extraction method, model, input hash, prompt version, and coverage. Opening evidence highlights the passage when its quote and offsets agree with the PDF text layer. An OCR finding can include `ocrRects` for the quoted words when the OCR text and word positions agree. The reader shows the quote beside the scan and marks that location when available. Compare the result with the original image to check the transcription. [Tesseract OCR word coordinates](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html#tsv-output)

If a model cites an unknown passage or returns an inexact quote, the worker can ask it to regenerate the answer once using the same passages. Both calls share a two-minute inference deadline. The second call counts toward the library's daily limit and must pass the same citation checks before the worker saves a result.

Choose **Save as page note** beside a finding's evidence to copy the finding and quoted passage to that version of the PDF. The note records the originating job, model, extraction method, and any OCR locations. It appears for collaborators in the PDF reader and travels with the annotation when you export a reference package. Choose **Show cited passage** in the note when Metis has a location for the quote. If the original reference and its retained duplicate lack the cited PDF, a unique active reference holding the exact file can receive the new page note. The note keeps the original reference ID in its provenance. When the receiving library already has the original job, its research history can reopen the transferred note. Saving uses the completed result and takes no inference quota. Saving the same evidence again keeps the existing note, including edits or deletion.

Collaborators can choose **Open saved page note** from the finding in research history. The reader focuses the saved annotation and shows its cited passage. If a reviewed duplicate holds the same PDF, the reader follows that copy while keeping the original annotation. Research history shows when a collaborator has deleted the note.

Editors and owners can save the same note with `POST /jobs/{id}/annotations`, an `Idempotency-Key` UUID, and zero-based `findingIndex` and `evidenceIndex` fields from `GET /jobs/{id}`. Job details include `savedEvidence` with the matching annotation anchors and any deletion state. MCP exposes `save_research_evidence_note` and returns the anchors from `get_research_job`. [HTTP contract](openapi.yaml)

Passage selection ranks question matches across the extracted pages and uses overlapping text windows to preserve evidence across chunk boundaries. Question-free summaries sample pages throughout each source. The worker sends up to 16 passages to the chat model, sharing those slots across the selected PDFs. [Robertson and Zaragoza on BM25](https://www.ccs.neu.edu/home/vip/teach/IRcourse/IR_surveys/robertson_foundations.pdf)

For optional semantic reranking, set `METIS_AI_EMBEDDINGS_URL` to an OpenAI-compatible embeddings endpoint and `METIS_AI_EMBEDDINGS_MODEL` to its model. `METIS_AI_EMBEDDINGS_KEY` is a separate optional credential. For a question-bearing PDF job with more candidate passages than fit in the chat prompt, the embedding provider receives the question, any PDF search terms, and up to 64 shortlisted passages in one request. Metadata extraction and question-free jobs use lexical selection. The library's inference policy applies to each provider, and remote providers require `METIS_AI_ALLOW_REMOTE=true`. [Embeddings API format](https://developers.openai.com/api/reference/resources/embeddings/methods/create)

An embedding request counts toward the daily inference limit. The worker skips reranking when the policy bars the provider or only one inference request remains, and uses lexical selection if the endpoint fails. Completed PDF inference jobs report the actual selection method in `result.retrieval.method` and include `embeddingModel` when reranking was applied.

After **Extract fields**, choose **Review extracted fields** to compare proposals with the current reference, read their evidence, and approve individual fields. Proposals can include credited roles such as director and script writer, court and jurisdiction, event venue, and medium when the PDF gives those details. Metis checks for concurrent edits to the chosen fields before saving and records the job and approved findings in the edit history. Agents can read `result.metadataProposals` on completed parse jobs and use the metadata approval endpoint with the reference revision they reviewed.

When a model omits its quote for a title, publisher or identifier, Metis can link an exact text match in the supplied passages of a single reference. The review labels these matches so you can check the field against the page.

Jobs persist in both SQL engines. A local API process can run the worker. Set `METIS_AI_WORKER=external` to run it separately with `node service/worker.mjs` and the same library, storage, and OCR configuration. A worker without a chat model claims extraction jobs. Hosted mode runs workers separately. Competing workers lease jobs. A cancelled or superseded worker cannot commit its result. Restoring a library requeues interrupted jobs.

### Signed research webhooks

An installation operator can configure named destinations in `METIS_RESEARCH_WEBHOOKS` as a JSON array, or set `METIS_RESEARCH_WEBHOOKS_FILE` to a file containing the array. Each destination belongs to one library. Set the same configuration and signing secret on the gateway and research workers. With Compose, pass the named signing variables into their containers through an override or secret-management configuration. If using a file, mount it read-only at the configured path in each container. Hosted workers deliver webhooks for the shards they serve.

```json
[
  {
    "id": "research-inbox",
    "library": "b08c9427-ecd2-48e4-a144-4e5e95637919",
    "url": "https://research.example.org/hooks/metis",
    "secretEnv": "METIS_INBOX_SIGNING_KEY"
  }
]
```

Use a `whsec_` prefix followed by 32 random bytes encoded in base64 for the signing secret. Use an HTTPS destination. Loopback HTTP addresses are available for local tests. The sender retries redirects as delivery failures.

With the owner credential, call `GET /webhooks` to see eligible destinations. Enable a destination with `PUT /webhooks/{target}`, an `Idempotency-Key` UUID, and `{"enabled":true}`. Delivery begins with subsequent job changes. Set `enabled` to `false` to stop delivery. Re-enabling starts at the current library cursor. A request already underway can reach its destination after disabling.

The `research.job.completed` event identifies the library, job, status and change cursor. It includes succeeded, failed and cancelled user jobs. Fetch result details from `GET /jobs/{id}` with a library credential. The receiver verifies `webhook-signature` against the raw request body, `webhook-id` and `webhook-timestamp` before accepting it. Check the timestamp and deduplicate by `webhook-id`. A retry or interrupted shard move can deliver the same event again with the same ID and a newly signed timestamp. [Standard Webhooks specification](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)

The destination acknowledges receipt with HTTP 2xx. After a failure, retries begin at five seconds and increase to six hours. The sender can wait longer when the destination returns `Retry-After`. Seven unsuccessful attempts pause that destination at the pending event. Inspect delivery progress with `GET /webhooks` and resume with `POST /webhooks/{target}/retry` and an `Idempotency-Key` UUID. Archive version 12 and shard moves preserve subscription progress. Signing keys and URLs stay in the installation configuration. [OpenAPI contract](openapi.yaml)

## Team access

Use **Team access** in the owner session to create reader and editor credentials. Share each library ID and its token over a private channel. Readers can browse, download sources, render citations and view live notes. Editors can also edit records and notes, upload files and submit research jobs. The owner can manage credentials and review the item write receipts. Capture credentials accept new references through the connector.

The API exposes identity at GET /session. The owner can use GET and POST /members, DELETE /members/{id}, and GET /audit?after=0. The issue response contains a new bearer token once. For expiring credentials send expiresAt as Unix epoch milliseconds. Tokens are stored as hashes. Backups restore the membership state from the time of the archive. Review membership after restoring an older archive and revoke any credentials that should remain retired.

Revocation and item or note commits serialize at the library. Live note sessions recheck membership and disconnect expired or revoked users. An editor can download pending note drafts using the original credential. Copies that a collaborator already downloaded remain on their device.

### Institutional sign-in

Register Metis as a confidential OpenID Connect web client. Use the authorization code flow with PKCE and register the exact redirect URI `https://metis.example.org/auth/callback` for your public origin. The reverse proxy forwards HTTP requests and WebSocket upgrades to Metis. Apply migration 022 to each library shard before upgrading the gateways. [OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html) · [OAuth security best practice](https://www.rfc-editor.org/rfc/rfc9700)

| Setting | Value |
| --- | --- |
| `METIS_PUBLIC_ORIGIN` | The browser-facing HTTPS origin, such as `https://metis.example.org`. |
| `METIS_OIDC_ISSUER` | The exact issuer identifier advertised by the identity provider. |
| `METIS_OIDC_CLIENT_ID` and `METIS_OIDC_CLIENT_SECRET` | The registered confidential client credentials. |
| `METIS_OIDC_CLIENT_AUTH` | `client_secret_basic` by default. Use `client_secret_post` when configured by the provider. |
| `METIS_OIDC_COOKIE_KEY` | 64 hexadecimal characters from `openssl rand -hex 32`. Use the same value on all gateways serving this origin. |

Set these values in the service environment or the Compose environment file. For local development, Metis accepts HTTP loopback origins. Use HTTPS for shared installations.

In **Team access**, enter the person's exact `sub` value from the registered client and choose **Reader** or **Editor**. The scoped subject can differ from their username or email. Metis matches the issuer and subject against the library's membership. Each collaborator enters their library ID and chooses **Sign in with your institution**. Owners can also send `subject` to `POST /members`. That response contains the member ID and role. Agents and browser capture continue to use issued bearer tokens.

Desktop sign-in uses the same registered HTTPS callback at `/auth/callback`. After verifying the institution's response, Metis redirects the system browser to a temporary loopback listener in the desktop app with a 90-second, one-use code. The desktop redeems the code with its local proof and sends library requests through its existing relay. Gateways share the OIDC encryption key, and the library database consumes the code exactly once. For hosted deployments, apply migration 027 on each shard and update all gateways. If a shard moves during sign-in, start sign-in again from the desktop. **Use local library** clears the saved desktop session and ends it on the server when reachable. [RFC 8252 on native sign-in](https://datatracker.ietf.org/doc/html/rfc8252)

Institutional sessions last up to eight hours. **Disconnect** ends the web session. Changes made at the identity provider take effect the next time the user signs in. To end active library access immediately, revoke the member in **Team access**. Revocation reaches all gateways, including open note and change streams. While a session cookie still exists, revoked collaborators can download pending drafts from that browser. Reissuing access for the same institutional account preserves its member ID and local drafts. Active web and desktop sessions continue after a shard move. Restoring a backup requires institutional users to sign in again. Archive version 10 preserves institutional memberships.

## Connect an agent over MCP

In **Team access**, open **Agent connection** to find the API origin and library ID. Issue a reader credential for a research assistant that only needs to look things up, or an editor credential for a workflow that will save references or run research jobs.

### Streamable HTTP

Set `METIS_MCP_ORIGIN` on each gateway to its public HTTPS origin. An HTTP loopback origin works for local testing. Use a listener reachable over loopback and preserve the original `Host` through the HTTPS reverse proxy. If a request supplies `Origin`, it must match the configured origin. The Compose configurations pass this setting to the API process.

In **Agent connection**, copy the MCP endpoint, or read `mcpEndpoint` from `GET /session`. Use that address in a Streamable HTTP client that can send `Authorization: Bearer …` on every request. The endpoint is scoped to the library at `/v1/libraries/{library}/mcp`. Either protocol generation can use any gateway for the next request. [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [MCP protocol versions](https://ts.sdk.modelcontextprotocol.io/v2/protocol-versions)

Readers, editors, and owners can find the `metis://libraries/{library}/changes` resource with `resources/list`. A client using MCP 2026-07-28 can pass that URI in `subscriptions/listen` under `notifications.resourceSubscriptions`. After acknowledgement, read the resource for the current checkpoint and call `list_library_changes` with the last applied cursor as `after` and the checkpoint as `through`. Keep `through` fixed and pass each `next` as `after` until `next` is null. On `notifications/resources/updated`, read a fresh checkpoint and repeat. If an HTTP stream ends, open a new one and catch up from the saved cursor. Each HTTP subscription counts as one live connection to the library. An HTTP client using the 2025 protocol can call `list_library_changes` with `after` and `wait` to receive the next page as it arrives. [MCP subscriptions](https://ts.sdk.modelcontextprotocol.io/v2/servers/notifications)

### Stdio

Have the MCP host launch `node` with the absolute path to `metis/agents/stdio.mjs`. For a source checkout, run `npm ci` in the `metis` directory first. The installed desktop bundle includes the entry point and dependencies under its `app/metis` resource directory. In desktop mode, keep Metis open while the agent connects to its loopback API. [MCP stdio transport](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/stdio.md)

Set these environment variables for the launched process.

| Variable | Value |
| --- | --- |
| `METIS_API_ORIGIN` | The origin shown under **Agent connection**, such as `http://127.0.0.1:8091` or `https://metis.example.org`. |
| `METIS_LIBRARY_ID` | The UUID of that library. |
| `METIS_TOKEN` | The issued credential. Supply it through the host's secret or environment configuration. |

Stdio clients using MCP 2026-07-28 can use the same `subscriptions/listen` resource. Clients using the 2025 protocol can use `resources/subscribe` and `resources/unsubscribe` on the same URI. The stdio process shares one live connection across its subscriptions and signals clients to catch up after a temporary API disconnect. Losing library access ends a subscribed stdio connection. [MCP resource subscriptions](https://ts.sdk.modelcontextprotocol.io/v2/servers/resources)

Agents can search references and PDFs, read shared notes and page annotations, render or relink citations, and inspect research history. Editor tools also capture or edit references, add them to collections, append to shared notes, start research and apply reviewed metadata proposals. Tool calls return structured results. Writers reuse the same idempotency key if the same request needs a retry. Use `library_info` to discover which research modes the installation supports.

To follow a shared note from either MCP transport, call `read_shared_note` once for its text and revision. Pass that revision as `sinceRevision` and a `wait` of up to 25 seconds to receive the first page after an edit or revision reset. When the note stays unchanged, the call returns `unchanged: true` with the same revision. To read more pages, pass the latest `next` as `after` and the page's `revision` as `atRevision`. If another edit changes the revision during paging, the tool reports a conflict and the current revision. Start again at the first page to read a consistent version.

Call `get_write_receipt` with the original `idempotencyKey` to recover a committed library change after a lost response. Owners and editors can look up receipts in their library. Capture credentials can look up their own receipts.

Editors and owners can save a finding on a PDF page with `write_page_annotation`. Use the reference ID, attachment SHA-256, and page returned by `search_pdf_text` or the research job. Create a page note with `content.kind` set to `page-note`, `content.comment`, a new `annotationId` UUID, and `baseRevision` set to `0`. To edit a mark or call `delete_page_annotation`, use its ID and current revision from `list_page_annotations`. Changes appear in the shared PDF reader and library change feed.

With either MCP transport, use `attach_pdf` to add a PDF you already have. Pass the PDF bytes as padded base64, a new upload idempotency key, and optionally the original filename. Editors and owners can select an existing reference by `itemId`. A capture credential uses `captureReceiptId`, the idempotency key it sent to `capture_reference`. Pass the returned `id` as `itemId` and reuse its `sha256` when calling `start_research`.

The MCP tool accepts PDFs up to 1.5 MiB before encoding. For larger files, send the binary REST request `PUT /items/{id}/pdf/{sha256}` as an editor or owner, or `PUT /capture/{receiptId}/pdf/{sha256}` with the credential that captured the reference. [HTTP contract](openapi.yaml)

## Use the CLI and SDKs

The CLI uses the same connection settings as MCP. From `metis`, inspect the operations defined in the HTTP contract and run them with your library credential.

```sh
npm run -s cli -- --list
npm run -s cli -- listItems --query mode=metadata --query q=ecology
npm run -s cli -- patchItemFields --help
npm run -s cli -- patchItemFields --path id="$ITEM_ID" --header Idempotency-Key="$REQUEST_ID" --json edit.json
npm run -s cli -- downloadBlob --path sha256="$SHA256" --output source.pdf
```

The CLI writes responses to standard output unless you set `--output`. Use `--json -` or `--input -` to read a JSON or binary request body from standard input. A failed request exits with status 1 and writes a JSON error to standard error. For retryable writes, pass the original request body and `Idempotency-Key` again.

Run `npm run build:sdks` from `metis` to generate the npm archive and Python wheel in `build/sdks`. The Python build requires `uv` and Java. Pass `-- typescript` or `-- python` to build one client. These packages are also workflow artifacts when the contract job runs. [TypeScript generation](https://openapi-ts.dev/introduction) · [Python generation](https://openapi-generator.tech/docs/generators/python/)

Install the npm archive with `npm install /path/to/metis-reference-client-0.1.0.tgz`. It includes the `metis` command, which you can run with `npm exec -- metis --list` from the installation project. The client types cover the paths, methods, parameters and responses in `openapi.yaml`.

```ts
import {createMetisClient} from "@metis-reference/client";

const client = createMetisClient({origin, library, token});
const {data, error, response} = await client.GET("/items", {params: {query: {q: "ecology", mode: "metadata"}}});
```

For binary requests pass a `Blob` and the documented `Content-Type`. Use `parseAs: "blob"` for a blob download. The HTTP response allows callers to read headers such as `Retry-After`.

Install the wheel with `python -m pip install /path/to/metis_client-0.1.0-py3-none-any.whl`. `connect()` reads the connection environment variables and returns the generated API inside a context manager.

```python
from metis_client import connect

with connect() as api:
    references = api.list_items(q="ecology", mode="metadata")
```

The generated Python methods use snake_case operation names. Call the corresponding `_with_http_info` method to read response headers and status alongside the parsed result. Run `npm run test:sdks` with a disposable `DATABASE_URL` after building the packages to verify their installation and shared workflow.

## Offline reference edits

In the reference inspector, open **Creators** to add or reorder names. Existing roles appear automatically. To add a director, producer, or another role, choose it under **Creator role** and select **Add creator**. Use **Bibliographic details** for publication information, dates, court and jurisdiction, event venue, and medium. Use **Identifiers and link** for DOI, ISBN, ISSN, and URL. Dates accept a year, a partial or full date such as `2024-06-01`, a range such as `2020 / 2024`, or text. Clear an optional field and save to remove it from the reference.

**Save reference** stores the edit in IndexedDB before attempting to sync. The **Pending reference edits** list shows queued or blocked drafts. The app retries after reconnecting or signing in with the same credential from the same browser profile. Each retry uses the original idempotency key, including when a server committed an edit and the response was lost. Independent changes merge on replay. Open a conflicting draft to review its staged fields against the displayed revision or discard it and load the current reference.

**Save to library** in source discovery adds the save to **Pending reference edits**. If the save response is lost, Metis can recover a committed save with its original key after a restart. An unsent catalogue save still needs a valid offer. If the offer expired, the save stays in the pending list for download or discard. Run the catalogue search again or reopen the research result for a fresh offer.

Open windows using the same browser profile, library, and credential share pending references, collections, reference packages, PDF uploads, and annotation drafts. Saving or discarding a draft updates the other windows even during an outage. Fields you are editing in another window keep their unsaved values.

An expired institutional session pauses queued writes. Sign in again with the same account to resume them with their original request keys.

A rejected draft stays on the device. To recover it after access is revoked, enter the original library ID and credential and download the draft from the sign-in screen. The browser stores the edit and a credential digest for lookup. It keeps the bearer token in memory. Opening the web library after a restart requires reaching the server. Offline editing of an already open reference, and restoring its queued changes after a restart, are covered by the browser tests.

## Live library changes

Connect to `/v1/libraries/{library}/events` over WebSocket and send one JSON message with type `auth`, a member or owner token, and optional `after`. Streams without `after` start at the current head. A `ready` frame gives the starting cursor. Subsequent `changes` frames carry ordered receipts and the last cursor. Persist the last successfully applied cursor and send it as `after` when reconnecting. Cursors are decimal strings. Use GET /changes/head to start from the current cursor and GET /changes to replay receipts over HTTP.

When reconnecting WebSockets need overlapping receipts from the same library, the gateway can read one verified page and send each client the receipts after its own cursor. A client whose cursor falls outside that page can receive a newer page while older subscribers continue their replay.

For a finite HTTP replay while edits continue, read `GET /changes/head` and use its cursor as `through` in `GET /changes`. Pass your saved cursor as `after` and check that each response echoes the checkpoint before applying its changes. Reuse the same `through` with each `next` value. A null `next` means the checkpoint was reached. The API returns HTTP 409 if either requested cursor is ahead of the library or a receipt is missing from the page. WebSocket clients with the affected cursor receive close code 1012 and can reconnect from their last applied cursor.

To follow live changes over ordinary HTTP, pass your last applied cursor as `after` and set `wait` to 1–25 seconds. Use `listChanges --query after="$CURSOR" --query wait=25` in the CLI, the `wait` query parameter in the TypeScript SDK, or `list_changes(after=cursor, wait=25)` in Python. Supply either `wait` or `through`. A backlog returns immediately, and an idle wait returns an empty `changes` array. Apply the receipts in order and save the last applied cursor before requesting more. Reuse that cursor after an empty page or a disconnect. Hosted gateways count held requests against the same live connection limits as WebSocket and MCP subscriptions. A full gateway returns HTTP 429, and a draining gateway returns HTTP 503. Retry after the number of seconds in `Retry-After`. Configure the HTTP client's timeout above the requested wait.

For a continuous feed, the CLI writes one JSON receipt per line. Stop it with Ctrl+C.

```sh
npm run -s cli -- listChanges --follow --query after="$CURSOR"
```

The TypeScript and Python packages expose `watchChanges` and `watch_changes` as iterators. These retry temporary connection and gateway failures from the last delivered cursor, honor `Retry-After`, and verify whole pages before delivering receipts. Access errors and missing cursors stop iteration. Save each cursor after applying its receipt so the next process can resume there.

```ts
import {watchChanges} from "@metis-reference/client";

for await (const receipt of watchChanges({origin, library, token}, {after: cursor, signal})) {
  await applyChange(receipt);
  await saveCursor(receipt.cursor);
}
```

```python
from metis_client import connect, watch_changes

with connect() as api:
    for change in watch_changes(api, after=cursor):
        receipt = change.actual_instance
        apply_change(receipt)
        save_cursor(receipt.cursor)
```

Abort the TypeScript signal to cancel a held wait. In Python, pass a `threading.Event` as `stop` to end iteration when the current HTTP request completes.

The browser uses receipts to refresh the reference list, collections, open reference and PDF annotation page. Reference and PDF search results stay live after **Load more**. An edit refreshes the pages it affects, followed by any pages whose starting cursor changed. The browser keeps the reader’s scroll position and keyboard focus when the displayed reference still matches. A clean metadata form picks up bibliographic changes alongside its ongoing shared-note session. The shared desktop app saves the refreshed reference with its kept PDFs. If another window receives an older response from a request already in progress, the saved copy keeps the newer revision. An open draft retains its edits and follows the ordinary conflict workflow. Capture credentials cannot subscribe. Expired and revoked members are disconnected. Use GET /events.schema.json for the frame schema and GET /openapi.yaml for the HTTP contract.

When the library WebSocket cannot connect, the browser and shared desktop use HTTP change waits from the last applied cursor. They cancel the held HTTP request when the socket returns and apply each receipt once, including receipts that arrive during socket sign-in. Presence uses the library WebSocket.

Include `"heartbeat":true` in the auth frame on either live channel to receive `{"type":"heartbeat","intervalMs":15000}` on authentication and about every 15 seconds afterward. The browser starts monitoring for silence when it receives this frame from the gateway. After 35 seconds without an application frame, it schedules reconnection and resumes the last applied change cursor once connected. Reconnection attempts use randomized backoff so clients recover at different times after a gateway outage.

PostgreSQL gateways share one notification session per shard with active WebSocket subscribers. Database commits wake the affected library's event stream or note room. The gateway reads receipts and snapshots from SQL, and checks for missed updates about every two seconds while the listener is connected. It polls at the normal rate while the listener reconnects. Use a direct writer endpoint or a session-mode pool for PostgreSQL notifications. Set `METIS_POSTGRES_NOTIFICATIONS=0` on gateways that use transaction-mode pooling. [PostgreSQL LISTEN](https://www.postgresql.org/docs/17/sql-listen.html) · [PgBouncer feature map](https://www.pgbouncer.org/features.html)

MySQL gateways check subscribed libraries in batches of up to 250 per shard. Each gateway polls their change cursors, shard fences, and committed hints for notes, member access, and presence. A single note hint refreshes the affected room. When several hints arrive between polls, the gateway checks the library's active rooms. The gateway also checks durable state about every two seconds to recover missed updates. A failed hint check falls back to per-library polling. Run migration 029 on MySQL shards to enable this path. `METIS_MYSQL_NOTIFICATIONS=0` keeps per-library polling on the selected gateway.

### See who is viewing a reference

The inspector shows the names of other credentials viewing the same reference, across gateways. Selecting a different reference or hiding the tab changes your presence. A disconnected gateway's entries expire within 45 seconds of their last renewal. Presence stays outside saved changes and library archives.

Clients can include `"presence":true` in the event socket's auth frame. When the ready frame confirms support, send `{"type":"focus","item":"…"}` for the displayed reference or use `null` when leaving it. The server sends presence snapshots for that reference, with one entry per other credential and a flag when more names are available. Resume focus after reconnecting. Hosted installations need migration 021 on each library shard.

## Search inside PDFs

Choose **PDF text** from **Search in**. All query words must occur on the same page. Results show an excerpt and open the matching page of the original attachment. The collection and tag filters apply to the reference linking that page.

New managed PDF attachments are queued for local indexing. The worker uses embedded text and OCR with the same page and byte limits as extraction jobs. Extracting a specific page range can add further pages to the index. Existing extraction results are indexed during upgrade. To queue older attachments, call POST /search/index with an editor credential and follow its `next` cursor through the library. The API returns job IDs for newly queued work.

PDF research can reuse text and OCR locations from a completed extraction when the library, file digest, starting page, covered pages, and extraction settings match. The worker checks that the attachment remains available before sending the passages to a model. An old or incompatible extraction falls back to reading the PDF. New extraction jobs and automatic indexing record the information needed for reuse, which travels with the library's job history in backups and shard moves.

Agents can call GET /search with `q`, `collection`, `tag`, and `after`. Results include the item ID, attachment digest, page, and extraction method. A `pdf-index` change signals that the result set may have changed. Backups and shard moves rebuild search data from stored extraction results. Removing a PDF from a reference hides its matches for that reference.

## Live notes

The browser saves each shared note edit in IndexedDB before sending it. It retries pending edits after sign-in and reconnection, including for notes that stay closed. When an open note reconnects, the browser combines the new snapshot with its saved edits and retries their delivery. Open an older cached note once to bring its local edits into the queue. **Pending shared notes** offers plain-text downloads. If access was revoked, enter the original library ID and credential to recover drafts stored in that browser profile. Server acknowledgments clear the queued updates.

When a note WebSocket cannot connect, the browser and shared desktop follow the same note over HTTP and keep merging remote and local edits. The held HTTP request closes when the note socket returns. Both transports share the gateway's connection limits and stop delivering updates when access ends.

Use `GET /notes/{id}/changes` for an HTTP snapshot frame. Then pass its `revision` as `after` and set `wait` to any whole number of seconds from 1 to 25. The server returns HTTP 204 when the revision stays unchanged. Supply the corresponding Yjs state vector as unpadded base64url in `vector` to receive a smaller delta when available. Apply each delta to its `baseRevision`. A revision reset or a smaller full snapshot returns a snapshot frame. Continue sending local updates through `PUT /notes/{id}` and retry interrupted writes with the same update bytes.

When you use an input method editor, Metis waits for you to finish composing before saving the text and merging incoming edits.

If device storage temporarily fails, you can switch references and reopen the note while Metis retries in the same window. If storage remains unavailable, use **Download note** in **Pending shared notes** before reloading or closing the window.

Agents can read a snapshot with GET /notes/{id} and merge a base64-encoded Yjs v1 update with PUT /notes/{id}. A successful merge returns the durable revision. Resending the same bytes after a lost response is safe. A single update can contain up to 256 KiB of decoded data. [Yjs document updates](https://docs.yjs.dev/api/document-updates)

To append plain text, POST `{"text":"\nA finding to review."}` to /notes/{id}/append with an Idempotency-Key UUID and an editor credential. Metis adds the text through Yjs, so concurrent and offline edits can merge. The receipt identifies the note revision and appears in the library change feed with kind `note-append`.

Connect to `/v1/libraries/{library}/notes/{noteUUID}` over WebSocket. Send a JSON frame with type `auth` and the bearer credential in `token`. Apply received `snapshot` frames using `Y.applyUpdate` on their base64-decoded `snapshot` field. Send base64 Yjs updates in frames with type `update` and an `update` field. Keep unacknowledged updates locally and send one at a time. After reconnect, combine the authoritative snapshot with local edits. The server acknowledges after durable storage and distributes changes to connected clients across service instances.

Each gateway can commit up to 32 queued updates to the same note in one transaction. It rechecks each editor's access, acknowledges each accepted update with its revision, and publishes the combined state. Receivers can advance across several revisions in one frame.

Include `"deltas":true` in the auth frame to receive smaller incremental updates. Each connection starts with a complete `snapshot`. Later frames can be `snapshot` or `delta`. A delta carries `baseRevision`, `revision`, and a base64 `update` to apply with `Y.applyUpdate`. Check that `baseRevision` matches the last applied snapshot or delta, then advance to `revision`. Reconnect to get a full snapshot if the base is missing.

## Run tests

`npm test` exercises the codec and starts real HTTP servers against the configured test database. Use a dedicated disposable database. CI runs the same contract on MySQL 8.4 and PostgreSQL 17. The standalone codec suite runs with `node --test citations/manifest.test.mjs` and requires no service. Use npm run test:browser with Chromium installed via Playwright to exercise the UI. The codec is an early exchange format. Word and Google Docs round trips require separate host verification.

With `DATABASE_URL`, `METIS_AI_URL`, and `METIS_AI_MODEL` set, run `METIS_TEST_LIVE_AI=1 node --test --test-concurrency=1 --test-name-pattern='configured live model' service/research.test.mjs`. The test sends synthetic PDF fixtures to the configured model. It checks summary evidence, a comparison that cites dates from OCR and digital text, a collaborator's access to a saved evidence note, and explicit approval of a proposed title. Run the database configurations sequentially when sharing one inference server.

Run `METIS_TEST_LIVE_AI=1 METIS_TEST_LIVE_CROSSREF=1 node --test --test-name-pattern='live model discovery' service/capture.test.mjs` to check model-generated searches against Crossref. With `DATABASE_URL` set, the test also submits the discovery job with an editor credential and verifies that saving the result preserves catalogue provenance and returns the same receipt on retry.

Run `npm run test:connector:firefox` with `DATABASE_URL` set, OpenSSL on PATH, and Firefox 138 or later with GeckoDriver 0.36 or later. The test uses a disposable Firefox profile and clicks the connector's toolbar button. Set `METIS_GECKODRIVER` and `METIS_FIREFOX` to use specific binaries. If Firefox runs in a sandboxed package, set `METIS_FIREFOX_TEST_ROOT` to a directory accessible to both Firefox and GeckoDriver. [GeckoDriver flags](https://source.firefox.dev/docs/testing/geckodriver/Flags.html)

To exercise the object storage contract, set `METIS_TEST_S3_ENDPOINT` and the SDK credentials for a disposable S3-compatible service. Set `METIS_TEST_S3_REPLICA_ENDPOINT` and `METIS_TEST_S3_TERTIARY_ENDPOINT` to two more independent services to exercise mirrored writes and quorum faults. The tests create and remove their own buckets. Set `DATABASE_URL` and `RESTORE_DATABASE_URL` to test hosted moves between object storage and a filesystem alongside the bucket contract.

## Large-library performance

Run `node bench/library.mjs` with `DATABASE_URL` pointing to a disposable database. The script seeds 100,000 journal articles, films, and court records and measures 80 sequential searches per query after warmup. The queries include director prefixes, director and medium together, and court and docket number together. The script measures 30 edits to a 134 kB note among 20 independently authenticated peers. Two API instances share the database, and a TCP proxy adds 25 ms in each direction for collaboration traffic. The script measures another 40 edits while 20 clients search through both APIs and wait 150 ms between responses and their next requests. It reports search latency through response decoding, time until the last peer applies each edit, and average frame size. The benchmark removes its test library and exits with an error if search exceeds 250 ms p95, note delivery exceeds 300 ms p95, or an average edit frame exceeds 1% of the initial note size.

To include browser timings, install Playwright Chromium, run `npm run build:client`, then run `METIS_BENCH_BROWSER=1 node bench/library.mjs`. This measures title and specialist metadata searches from the input event through the result rows' first rendering opportunity. It also measures keystroke feedback in the shared note and metadata title editors while the browser is offline. The thresholds are 250 ms p95 for each browser search workload and 50 ms p95 for editor feedback.

The mixed-library runs on Linux ARM64 with Node 24.14.0 measured the following p95 latencies. The API column shows the slowest of the ten queries during collaboration. Browser measurements follow the concurrent API workload on the same seeded library.

| Database | Slowest API search under load | Note visible to all peers under load | Browser title search | Browser specialist search | Offline note typing | Offline title typing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MySQL 8.4 | 96.51 ms | 127.55 ms | 177.0 ms | 128.3 ms | 32.3 ms | 23.7 ms |
| PostgreSQL 17 | 62.77 ms | 64.48 ms | 159.3 ms | 127.8 ms | 23.0 ms | 26.3 ms |

The specialist API queries recorded these p95 latencies during concurrent editing.

| Database | Director prefix | Director and medium | Court and docket |
| --- | ---: | ---: | ---: |
| MySQL 8.4 | 10.24 ms | 7.44 ms | 4.66 ms |
| PostgreSQL 17 | 8.85 ms | 9.97 ms | 10.86 ms |

An earlier journal-only run on Linux ARM64 with Node 24.14.0 produced these measurements. A full frame for the initial note was 178,738 bytes.

| Database | Common title search p95 | Rare title search p95 | No title match p95 | Note visible to all peers p95 | Mean bytes per edit frame |
| --- | ---: | ---: | ---: | ---: | ---: |
| MySQL 8.4 | 1.74 ms | 67.22 ms | 67.32 ms | 188.88 ms | 88 |
| PostgreSQL 17 | 22.20 ms | 21.24 ms | 21.51 ms | 72.89 ms | 92 |

The following indexed reference search measurements also use the 100,000-reference journal corpus.

| Database | Common name prefix | Selective query | Many-word query | No match |
| --- | ---: | ---: | ---: | ---: |
| MySQL 8.4 | 7.08 ms | 3.04 ms | 5.65 ms | 1.76 ms |
| PostgreSQL 17 | 6.78 ms | 1.57 ms | 4.24 ms | 1.92 ms |

These baseline measurements use local database containers. Regional performance requires a separate deployment and drill.

A separate run on PostgreSQL 17 compared the two live delivery paths using the same 20 peers and 50 ms simulated round-trip latency. Note propagation to the last peer measured 98.82 ms p95 with `METIS_POSTGRES_NOTIFICATIONS=0` and 66.71 ms p95 with notifications enabled.

Run `node bench/pdf-search.mjs` against a disposable database to measure HTTP search and research source selection across 100,000 indexed PDF pages. The fixture seeds text and postings directly and measures retrieval before PDF extraction or model inference. It exits with an error if either retrieval path exceeds 250 ms p95.

| Database | Common term | Selective two-word query | No match |
| --- | ---: | ---: | ---: |
| MySQL 8.4 | 100.35 ms | 17.24 ms | 3.15 ms |
| PostgreSQL 17 | 30.85 ms | 9.85 ms | 3.33 ms |

These measurements come from local containers on one Linux ARM64 host. Search samples term postings and reads matching pages in one repeatable-read snapshot. When the rarest term fits within the sample limit, its posting list is selected before checking other terms, collection and tag filters, or Trash state.

Research source selection shortlists up to 4,096 linked pages per query word. It checks the query words on every shortlisted page, then ranks each PDF by its strongest page. The same local run measured p95 latency for selecting four PDFs.

| Database | One common word | Common and selective words | Two common words |
| --- | ---: | ---: | ---: |
| MySQL 8.4 | 33.09 ms | 61.87 ms | 89.71 ms |
| PostgreSQL 17 | 10.07 ms | 23.79 ms | 33.57 ms |

### Research evidence selection

Run `node bench/research-retrieval.mjs /path/to/qasper-test-v0.3.json` with the extracted QASPER v0.3 test file. Append a loopback embeddings URL and its model name to measure semantic reranking on the same questions. The script treats paragraphs as page units and uses questions with at least one answer whose annotated evidence maps entirely to text. For each question it scores recall against the best-matching eligible annotation. This measures evidence passed to the model before answer generation or PDF extraction. [QASPER dataset](https://allenai.org/data/qasper)

On 1,228 questions across the 416-paper test split, the previous selection reached 76.9% mean evidence recall. Lexical ranking reached 80.3%, and hybrid ranking with local `sentence-transformers/all-MiniLM-L6-v2` reached 86.9%. The average chat context was 10,125 characters with the previous selector, 9,084 with lexical ranking, and 8,950 with hybrid ranking. [MiniLM model card](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2)
