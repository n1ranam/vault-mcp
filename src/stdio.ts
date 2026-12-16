// stdio.ts — Zweiter Einstieg: derselbe MCP-Server über stdio statt HTTP.
//
// Bewusst OHNE Import von config.js / oauth.js / tokens.js / express. Unter stdio
// gibt es keinen Tunnel, keine öffentliche URL und kein OAuth. Das Auth-Gate der
// HTTP-Welt entfällt hier nicht, weil es gelöscht wäre — es wird schlicht nicht
// geladen. Damit läuft auch die harte ENV-Validierung aus config.ts nicht: stdio
// braucht weder VAULT_MCP_BASE_URL noch PASSPHRASE noch SIGNING_KEY.
//
// Die Vertrauensgrenze ist stattdessen der lokale Prozess selbst: wer ihn startet
// — Claude Desktop auf diesem Rechner — darf lesen und dorthin schreiben, wo die
// Guards in allowlist.ts es zulassen: Roadmaps über das Muster in isWritable(),
// nicht über eine Aufzählung, dazu die schmalen Sonderpfade. buildMcpServer()
// bringt dieselben Tools mit denselben Allowlist- und Section-Guards wie der
// HTTP-Pfad; der Transport ist das Einzige, was wechselt.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { buildMcpServer } from './mcp.js'

// Unter stdio ist stdout der JSON-RPC-Kanal. Jede Diagnose gehört auf stderr,
// sonst zerschneidet sie den Protokoll-Stream.
const server = buildMcpServer()
const transport = new StdioServerTransport()

await server.connect(transport)
console.error(
  '[vault-mcp] stdio-Transport verbunden. Zwölf Tools bereit.',
)
