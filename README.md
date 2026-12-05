# OSG Inventory

A website that lists every externally reachable endpoint defined in the OSG GitOps
repository ([tiger-osg-config](https://github.com/opensciencegrid/tiger-osg-config)),
across all clusters and namespaces. For each one it shows the important software behind
it, with versions, so the security team can answer "where are we running Tomcat < 9.0.90?"
in one search.

- **Endpoints** come from rendering the repository the way Flux does: Ingresses, Traefik
  IngressRoutes and IngressRouteTCPs, LoadBalancer Services, and hostNetwork/hostPort
  workloads (the OSDF Pelican/XRootD servers).
- **Software and versions** come from reading each container image (never running it):
  a syft SBOM, the image config, files inside the image, and the command, args, ports and
  config in the manifests. An NRP-hosted open-weight model picks out what matters (the
  server, framework and runtime, not openssl or tar) and must cite evidence for every
  version. Versions it cannot back up are marked unverified.

Design: [`docs/superpowers/specs/2026-11-19-osg-inventory-design.md`](docs/superpowers/specs/2026-11-19-osg-inventory-design.md).

## How it runs

One image, two processes sharing a SQLite database:

| Process | Command | Job |
| --- | --- | --- |
| web | `node server.js` (Next.js standalone) | The table, search and `/status`. Opens the database read-only. |
| worker | `node dist/worker/cli.cjs` | **Sync** every 10 minutes: pull the repo, render the configured entry points (kustomize, helm, Flux hops), record endpoints. **Scan** one endpoint every 5 minutes: resolve image digests, pull and catalogue images (crane, syft), ask the model, store the result. |

The worker needs `git`, `kustomize` (v5), `helm`, `syft` and `crane` on its `PATH`; the
Docker image pins all of them.

## Searching

Type into the search box:

- `tomcat<9.0.90`, `nginx:1.25` (prefix: any 1.25.x), `pelican>=7.10`, `xrootd!=5.7.1`:
  software with a version condition. Operators: `= != < <= > >= :`.
- Anything else (`osdf`, `hub.opensciencegrid.org`, `gracc-prod`) matches addresses,
  hosts, clusters, namespaces, images, summaries and software names.

Terms are combined with AND. Endpoints that run the software but whose version is unknown
are listed separately under "Running it, version unknown".

## Configuration

What gets inventoried is set by an entry-point file (`INVENTORY_CONFIG`), normally
[`config/inventory.yaml`](config/inventory.yaml):

- `entrypoints`: Flux roots (cluster, namespace, path). Flux Kustomizations and
  HelmReleases inside them are followed automatically, including `kubeConfig` hops to
  other clusters.
- `kubeconfigs`: maps a Flux `kubeConfig` secret name to a cluster label.
- `helmRepositories`: chart repositories defined outside tiger-osg-config (they live in
  CHTC/tiger-cluster-config).

Regenerate a starting point from a checkout with:

```bash
npm run seed-config -- ~/git/tiger-osg-config > config/inventory.yaml
```

Worker environment:

| Variable | Default | Purpose |
| --- | --- | --- |
| `INVENTORY_CONFIG` | (required) | Entry-point file |
| `GIT_SSH_KEY_PATH` | | Deploy key for cloning the repo |
| `REPO_PATH` | | Use an existing checkout instead of cloning (local development) |
| `SYNC_INTERVAL` | `10m` | How often to check the repo |
| `SCAN_INTERVAL` | `5m` | Time between endpoint scans |
| `RESCAN_AFTER` | `7d` | Refresh scans older than this |
| `NRP_API_BASE` | `https://ellm.nrp-nautilus.io/v1` | OpenAI-compatible NRP endpoint |
| `NRP_API_KEY` | | NRP token; scanning is off without it |
| `NRP_MODEL` | | Model name; scanning is off without it |
| `DB_PATH` | `data/inventory.db` | SQLite file (web reads the same variable) |
| `WORK_DIR` | `work` | Clone, chart cache, CycloneDX SBOMs (`sboms/`) |
| `TMP_DIR` | `$WORK_DIR/tmp` | Pulled image layouts (scratch space, emptied at startup) |
| `REGISTRY_AUTH` | | Docker config JSON for private registries |
| `DT_URL` | | Dependency-Track API server; with `DT_API_KEY`, the worker loads the inventory into it |
| `DT_API_KEY` | | API key of a Dependency-Track team (see [the prototype's README](prototypes/dependency-track/README.md)) |
| `DT_PUSH_INTERVAL` | `1h` | Time between pushes to Dependency-Track; only changed endpoints are sent |
| `BACKUP_S3_URL` | | S3-compatible bucket for snapshots, path-style: `https://host/bucket[/prefix]`. Backups are off without it (see [Backups](#backups)) |
| `BACKUP_S3_ACCESS_KEY_ID` | | Access key for that bucket (required with `BACKUP_S3_URL`) |
| `BACKUP_S3_SECRET_ACCESS_KEY` | | Secret key for that bucket (required with `BACKUP_S3_URL`) |
| `BACKUP_S3_REGION` | `us-east-1` | Region the requests are signed for |
| `BACKUP_INTERVAL` | `6h` | Time between snapshots |

## Backups

A lost database can be rebuilt from git, the registries and the model, but a full rescan takes one
`SCAN_INTERVAL` per endpoint, and the history (when an endpoint appeared or went away) is gone. With
`BACKUP_S3_URL` set, the worker uploads a snapshot every `BACKUP_INTERVAL`, once a sync has finished:

| Object | Contents |
| --- | --- |
| `latest/inventory.db.gz` | The SQLite database: a consistent copy that opens on its own (no `-wal` or `-shm` file) |
| `latest/inventory.json.gz` | The whole inventory as the JSON export gives it |
| `latest/manifest.json` | Time, commit, schema version, and the size and SHA-256 of the two files |
| `daily/YYYY-MM-DD/` | The same three files, from the last snapshot of that day (UTC) |

Nothing deletes `daily/`: give the bucket a lifecycle rule that expires it. Put the bucket somewhere
the inventory does not cover (not on tiger, so not Harbor's S3 either), and keep it private: a
snapshot lists the software versions of internet-facing services. `/status` shows when the last
snapshot was uploaded and the last error.

Read the inventory while the site is down:

```bash
aws s3 cp --endpoint-url https://HOST s3://BUCKET/PREFIX/latest/inventory.json.gz - | gunzip \
  | jq -r '.endpoints[] | "\(.address)\t\([.software[] | "\(.name) \(.version // "?")"] | join(", "))"'
```

Restore: stop the worker, write the gunzipped `latest/inventory.db.gz` to `DB_PATH` (removing any
`DB_PATH-wal` and `DB_PATH-shm` beside it), and start it again. The worker picks up where the
snapshot left off: the next sync brings the endpoints up to date, and scans older than
`RESCAN_AFTER` are redone.

## Local development

```bash
brew install kustomize syft crane helm
npm install
npm test
```

Sync a local checkout without scanning:

```bash
REPO_PATH=~/git/tiger-osg-config INVENTORY_CONFIG=config/inventory.yaml npm run worker
```

Then, in another terminal:

```bash
npm run dev
```

Add `NRP_API_KEY` and `NRP_MODEL` to the worker's environment to turn scanning on. Set
`INTEGRATION=1` to also run the crane/syft integration test, which needs network access.

## Run locally with Docker

`compose.yaml` runs the same image as production: the website on
http://localhost:3000 and the worker, which reads a local checkout of the GitOps repo
(read-only) and keeps its SQLite database in a named Docker volume.

```bash
cp .env.example .env
```

Put `NRP_API_KEY` and `NRP_MODEL` in `.env` to turn scanning on; leave them empty to
only sync and render. Then:

```bash
docker compose up --build
```

The worker inventories `../tiger-osg-config` by default. Point it somewhere else with
`GITOPS_REPO=/path/to/checkout docker compose up`, and change the web port with
`WEB_PORT`. The entry points come from `./config/inventory.yaml`, mounted live, so edits
there apply on the worker's next sync.

Run the test suite inside a container (same kustomize, helm, syft and crane versions
as production):

```bash
docker compose --profile test run --rm test
```

Start over with an empty database:

```bash
docker compose down --volumes
```

## Deployment

Example manifests for tiger are in [`deploy/`](deploy/). They run one pod (web +
worker, `strategy: Recreate`) on a ReadWriteOnce volume, behind oauth2-proxy with CILogon.
The access group, hostname and namespace are left as `CHANGE-ME`: the inventory lists
software versions of internet-facing services, so it must never ship open to every
CILogon account. [`deploy/sealed-secrets.README.md`](deploy/sealed-secrets.README.md)
lists the secrets to create. [`deploy/networkpolicy.yaml`](deploy/networkpolicy.yaml) fits a
namespace that denies all traffic by default, as osgdev does: only the login proxy may reach the
pod, and the worker may reach public addresses on ports 22 and 443 (GitHub, the NRP LLM API,
registries, chart repositories), plus OSG's Harbor and its S3 storage, which run on tiger itself.
These manifests run in tiger's `osgdev` namespace at https://osg-inventory.osgdev.chtc.io
(tiger-osg-config, `manifests/development/osg-inventory/`).

### Container image

[`.github/workflows/container.yml`](.github/workflows/container.yml) lints, type-checks and runs
the test suite (in the image's `test` target, with the pinned CLI tools), then publishes a
linux/amd64 image to `ghcr.io/djw8605/osg-inventory`. The package is public, so tiger
pulls it without a pull secret.

| Push | Tags |
|---|---|
| tag `vX.Y.Z` | `X.Y.Z`, `X.Y` |
| branch `main` | `main`, `latest`, `sha-<short>` |
| pull request | built and tested, not published |

To release: tag `main` (`git tag v0.1.1 && git push origin v0.1.1`), wait for the workflow, then
set the new tag on both containers in `deploy/deployment.yaml` in tiger-osg-config.
