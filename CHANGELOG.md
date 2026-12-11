# Changelog

Newest first. Versions before 0.16.0 were released from the private repository this code was split from and are not listed here.

## 0.16.0

- The server, its skill and their history were split out of a larger private repository that also held literature-discovery skills, a database service and machine configuration. Those parts are not in this repository; the discovery skills are in the optional companion plugin `literature-scout`.
- **Breaking:** the macOS Keychain service name of the entry that holds the 1Password service account token is no longer built in. On macOS, `connect_readcube` requires the new argument `keychainServiceName` and fails with `credential_setting_missing` without it, so existing callers must add it (#3).
- The plugin installs from this repository: marketplace `readcube-mcp` in `.claude-plugin/marketplace.json` for Claude Code and `.agents/plugins/marketplace.json` for Codex, listing plugin `readcube` (#1).
- License: CC BY-NC-SA 4.0, in `LICENSE` and `plugins/readcube/LICENSE`, with `plugins/readcube/THIRD_PARTY_NOTICES.md` for the npm packages bundled in `dist/` (#1).
- Package and plugin metadata point at this repository; `.gitattributes` marks `dist/` and `package-lock.json` as generated (#1).
- The README is rewritten for a reader new to the project (#2).
