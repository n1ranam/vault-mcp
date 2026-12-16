# vault-mcp

An MCP server that gives one AI assistant read and write access to a private
Markdown vault — without handing it a filesystem.

The vault is a tree of Markdown files: one folder per workstream, each holding a
few fixed documents for context, constraints, plan and archive. The server exposes
twelve tools over stdio or over HTTP on loopback.

## Design decisions

These are the parts worth looking at. Each one came out of a failure, not a
whiteboard.

**No path ever comes from the request.** The client sends a key — a project name
and a document name — and the server resolves it. A client that hallucinates, or
one that has been talked into something by its own input, cannot name a file
outside the vault, because it never names files at all.

**The allowlist is pattern-based, not a list.** Folders are matched by shape, so
adding a workstream does not mean editing the server.

**Every write carries the fingerprint of the state it was based on.** If the file
changed in between, the write is refused and nothing is touched. This is not
theoretical: two sessions have written to the same file minutes apart, and the
lock is the only reason neither lost work.

**There is no delete operation, anywhere.** Not restricted, not permission-gated —
absent. Deleting is a person's job.

**Writes go to a temporary file beside the target, then rename.** A failed write
leaves the original untouched.

**Search is literal.** Substring match across known files, no regular expressions,
no directory walk, output capped.

**Every configuration error is fatal.** Missing config, empty project list,
duplicate key, path traversal, reserved name — the process prints FATAL and exits
with status 1. There are no silent defaults.

## What this is not

This is not a general-purpose vault server. It is shaped around one particular
directory layout, and making that configurable was considered and deliberately
rejected: it would buy portability at the cost of the thing the server is good at.
Point it at an unfamiliar tree and it starts cleanly and shows you nothing.

Project keys live in `projects.json`, which is not tracked. See
`projects.example.json`.

## Running it

Install dependencies, then build with the TypeScript compiler. stdio is the
default path; the HTTP path needs the variables listed in `.env.example` and binds
to loopback only.

```sh
npm ci
npm run build
cp projects.example.json projects.json   # then enter your own keys

npm run start:stdio   # stdio (default)
npm start             # HTTP on 127.0.0.1, reads .env if present
```

## License

MIT, Copyright (c) 2026 narai. See [LICENSE](LICENSE).
