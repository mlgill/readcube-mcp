# ReadCube

Private source for the ReadCube MCP server, research skills, discovery client, and optional PocketBase service and backup tooling. Version 0.15.2 preserves the `plugins/readcube` package layout and relevant Git history extracted from `example/private-archive` at `e3808cc048387f289b9d539fb63d8dd33d508d83`.

The [agent-plugins repository](https://github.com/mlgill/mlgill-agent-plugins) remains the plugin catalog. The install identity stays **`readcube@mlgill-agent-plugins`**; its catalog entry points to a pinned release in this repository. Both repositories are private, so each computer needs normal authenticated GitHub read access to **both** `mlgill/mlgill-agent-plugins` and `mlgill/readcube`. Keep tokens out of URLs and commands.

## Install a research client

Install Node.js 22.18 or later and the 1Password CLI. Register the catalog and install its pinned release:

```sh
codex plugin marketplace add mlgill/mlgill-agent-plugins --ref main
codex plugin add readcube@mlgill-agent-plugins
codex plugin list --marketplace mlgill-agent-plugins
```

For Claude Code, use `claude plugin marketplace add mlgill/mlgill-agent-plugins` and `claude plugin install readcube@mlgill-agent-plugins`. A chat opened before an upgrade may still have the previous MCP process; check the active server status separately.

Provision credential access through that computer's approved native 1Password and macOS Keychain integration. Connect ReadCube with the explicitly selected login item and vault IDs, then verify `get_status` and `connect_readcube`. Complete local approval prompts there; do not transfer passwords, tokens or browser sessions between computers. The live ReadCube library stays in ReadCube.

Discovery can run on a client computer, including the second Mac, while using the existing PocketBase service on the service host. A client needs its own explicit private workflow settings: approved private HTTPS service URL, restricted workflow account references, local credential-reader paths, and private run/download/baseline paths. **Do not copy the service-host Mac's loopback URL or absolute paths onto another computer.** The installed discovery skill reads its adjacent `workflow-settings.json`; checkout commands require an explicit `READCUBE_WORKFLOW_SETTINGS`. There are no inferred settings or automatic file-storage fallbacks. See [client installation and remote service configuration](plugins/readcube/skills/readcube-discovery-intake/references/installation.md).

The minimal client uses this plugin and the catalog; it needs no other private repository. The discovery skill bundles its credential reader and a browser-only policy pinned to an immutable `agent-plugins` commit. Existing managed-computer settings, credentials and private state stay in place. Its explicit [remote-client preflight](plugins/readcube/skills/readcube-discovery-intake/references/installation.md#minimal-remote-client-including-a-managed-computer) verifies the installed package and settings offline without retrieving credentials or starting a service. Connectivity and native approvals must still be verified on that computer.

The named [service-host Mac configuration](plugins/readcube/config/example-mac/README.md) is preserved byte-for-byte for that host. Client setup does not host PocketBase on the second Mac, migrate databases, sync private receipts, provision accounts, or schedule discovery. Choose one primary scheduler only if scheduling is separately authorized. Authenticated web work on a managed computer uses the existing authenticated Edge profile under the user's access rules.

## Optional service host

`plugins/readcube/pocketbase-pilot` contains schema, hooks, explicit deployment/provisioning helpers, and backup/restore tooling for a separately selected service host. Follow [reproduction](plugins/readcube/pocketbase-pilot/REPRODUCING.md) and [backups](plugins/readcube/pocketbase-pilot/BACKUPS.md) before host setup or recovery. Installing the research client does not start these services. Keep databases, papers, credentials, receipts and backups outside Git.

## Develop and verify

```sh
cd plugins/readcube
npm ci
npm run check
npm run build
npm test
```

The comprehensive offline gate also needs the existing pinned PocketBase binary, Kopia, `uv`, and the locked Playwright Chromium browser:

```sh
READCUBE_KOPIA_TEST_BINARY=/ABSOLUTE/PATH/TO/kopia npm run verify -- /ABSOLUTE/PATH/TO/pocketbase /NEW/PRIVATE/VERIFICATION/DIRECTORY
```

It covers core MCP behavior, isolated installed artifacts, discovery clients, research briefs, migrations, fixture service APIs, backup/restore and Python helpers. It starts only disposable test services and does not need production credentials. Tests run locally; they do not establish second Mac installation, authenticated service-host connectivity, live provider/library behavior, scheduled runs or reboot recovery. Those remain separate live verification steps.

Implementation contracts and historical research evidence remain in [docs](docs/) and [package docs](plugins/readcube/docs/). Historical release links describe the original repository; all future ReadCube changes belong here. Marketplace schema/parity tests belong to the catalog repository.
