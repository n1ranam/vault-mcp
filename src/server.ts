// server.ts — HTTP-Wiring.
//
// Der Import von config.js steht bewusst zuerst: er validiert die ENV und bricht
// den Start ab, wenn etwas fehlt. Lieber gar nicht laufen als halb konfiguriert.

import { BASE_URL, BIND_HOST, PORT, RESOURCE_URL } from './config.js'

import express, { type NextFunction, type Request, type Response } from 'express'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { ENTRY_COUNT, listEntries, statEntry } from './allowlist.js'
import { buildMcpServer } from './mcp.js'
import {
  challenge,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleAuthorizationServerMetadata,
  handleProtectedResourceMetadata,
  handleToken,
} from './oauth.js'
import { verifyAccessToken } from './tokens.js'

const app = express()
app.disable('x-powered-by')

// ---------- Health ----------

// Getrennt von /mcp, damit Uptime-Checks nicht am Auth-Gate hängen. Gibt nur
// Zählwerte aus, nie Dateinamen oder Inhalte.
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', entries: ENTRY_COUNT })
})

// ---------- OAuth-Discovery ----------

// Beide Varianten: die pfad-suffigierte zuerst (RFC 9728 §3.1), weil die
// Resource-URL einen Pfad hat.
app.get('/.well-known/oauth-protected-resource/mcp', handleProtectedResourceMetadata)
app.get('/.well-known/oauth-protected-resource', handleProtectedResourceMetadata)
app.get('/.well-known/oauth-authorization-server', handleAuthorizationServerMetadata)
app.get('/.well-known/oauth-authorization-server/mcp', handleAuthorizationServerMetadata)

// ---------- OAuth-Flow ----------

// /token verlangt form-urlencoded (RFC 6749 §4.1.3) — ein JSON-only-Parser würde
// hier 415 liefern und den Flow sprengen. /authorize postet das Consent-Formular,
// also dasselbe Format.
const form = express.urlencoded({ extended: false, limit: '64kb' })

app.get('/authorize', handleAuthorizeGet)
app.post('/authorize', form, handleAuthorizePost)
app.post('/token', form, handleToken)

// ---------- /mcp ----------

/** Spec-MUST gegen DNS-Rebinding: ein Browser-Origin, das nicht der eigene ist, fliegt raus. */
function checkOrigin(req: Request, res: Response, next: NextFunction): void {
  const origin = req.get('origin')
  if (origin === undefined) {
    next() // Server-zu-Server (so kommt Claude), kein Origin-Header
    return
  }
  if (origin === new URL(BASE_URL).origin) {
    next()
    return
  }
  res.status(403).json({ error: 'forbidden_origin', error_description: `Origin "${origin}" ist nicht erlaubt.` })
}

function checkProtocolVersion(req: Request, res: Response, next: NextFunction): void {
  const version = req.get('mcp-protocol-version')
  if (version === undefined || SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    next()
    return
  }
  res.status(400).json({
    error: 'unsupported_protocol_version',
    error_description: `MCP-Protocol-Version "${version}" wird nicht unterstützt.`,
    supported: SUPPORTED_PROTOCOL_VERSIONS,
  })
}

/**
 * Das Auth-Gate. Es sitzt vor dem MCP-Layer, weil die Absage ein Transport-401
 * sein muss — ein 200 mit isError löst in Claude keinen Connect-Flow aus, sondern
 * landet als Text beim Modell.
 *
 * Gegated wird alles, auch initialize: dieser Server hat keine öffentlichen Tools,
 * jedes Dokument darin ist privat.
 */
async function requireToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.get('authorization') ?? ''
  const match = /^Bearer (.+)$/i.exec(header.trim())
  if (!match?.[1] || !(await verifyAccessToken(match[1]))) {
    challenge(res)
    return
  }
  next()
}

app.post(
  '/mcp',
  checkOrigin,
  checkProtocolVersion,
  requireToken,
  express.json({ limit: '1mb' }),
  async (req: Request, res: Response) => {
    // Stateless: frischer Server und Transport je Request. Die Tools halten keinen
    // Zustand, es gibt also nichts über Requests hinweg zu teilen.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    res.on('close', () => {
      void transport.close()
    })
    const server = buildMcpServer()
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  },
)

// Stateless heisst: kein SSE-Stream und keine Session zum Beenden.
app.all('/mcp', checkOrigin, requireToken, (_req, res) => {
  res.status(405).set('Allow', 'POST').json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Nur POST. Der Server läuft stateless, ohne SSE-Stream.' },
    id: null,
  })
})

// ---------- Fehler ----------

app.use((_req, res) => {
  res.status(404).json({ error: 'not_found' })
})

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[vault-mcp] Request-Fehler:', err)
  if (res.headersSent) return
  res.status(500).json({
    jsonrpc: '2.0',
    error: { code: -32603, message: 'Internal error' },
    id: null,
  })
})

// ---------- Start ----------

const present = (
  await Promise.all(listEntries().map(async entry => (await statEntry(entry)).present))
).filter(Boolean).length

app.listen(PORT, BIND_HOST, () => {
  console.log(`[vault-mcp] lauscht auf http://${BIND_HOST}:${PORT}`)
  console.log(`[vault-mcp] Lesen: ${ENTRY_COUNT} Schlüssel, ${present} davon mit Datei.`)
  console.log(
    '[vault-mcp] Schreiben: vault/ROADMAP-*.md (Muster) + brain/ROADMAP-ARCHIV.md, nur in ' +
      'vorhandene H2-Sections, keine Lösch-Operation. Jeder Schreibvorgang wird hier protokolliert.',
  )
  console.log(`[vault-mcp] Öffentliche Basis: ${BASE_URL}`)
  console.log(`[vault-mcp] Connector-URL für claude.ai: ${RESOURCE_URL}`)
})
