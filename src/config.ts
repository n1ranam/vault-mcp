// config.ts — ENV einlesen und hart validieren. Der Prozess startet nicht mit
// halber Konfiguration: eine fehlende Passphrase oder ein zu kurzer Signing-Key
// wäre ein still offener Vault, kein Schönheitsfehler.
//
// Alles hier ist beim Import fertig. Kein Lazy-Load, kein Default für Secrets.

function fatal(msg: string): never {
  console.error(`[vault-mcp] FATAL: ${msg}`)
  console.error('[vault-mcp] Siehe .env.example. Start abgebrochen.')
  process.exit(1)
}

function required(name: string, minLength = 1): string {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') fatal(`${name} ist nicht gesetzt.`)
  const value = raw.trim()
  if (value.length < minLength) {
    fatal(`${name} ist zu kurz (${value.length} Zeichen, mindestens ${minLength}).`)
  }
  return value
}

// ---------- Basis-URL ----------

// Muss exakt der URL entsprechen, die der Operator in claude.ai einträgt —
// minus dem /mcp-Pfad. Trailing Slash wird abgeschnitten, damit `${BASE_URL}/mcp`
// nie ein doppeltes // erzeugt.
function parseBaseUrl(): string {
  const raw = required('VAULT_MCP_BASE_URL')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return fatal(`VAULT_MCP_BASE_URL ist keine gültige URL: "${raw}"`)
  }
  const isLoopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !isLoopback) {
    fatal(`VAULT_MCP_BASE_URL muss https sein (Ausnahme: localhost zum Testen). Ist: "${raw}"`)
  }
  if (url.search !== '' || url.hash !== '') {
    fatal('VAULT_MCP_BASE_URL darf keine Query und keinen Fragment-Teil haben.')
  }
  return (url.origin + url.pathname).replace(/\/+$/, '')
}

export const BASE_URL = parseBaseUrl()

/** Die MCP-Endpunkt-URL. Muss 1:1 der Connector-Eintragung in claude.ai entsprechen. */
export const RESOURCE_URL = `${BASE_URL}/mcp`

/** Wohin der 401 den Client für die Discovery schickt. */
export const PRM_URL = `${BASE_URL}/.well-known/oauth-protected-resource/mcp`

// ---------- Secrets ----------

export const PASSPHRASE = required('VAULT_MCP_PASSPHRASE', 12)
export const SIGNING_KEY = required('VAULT_MCP_SIGNING_KEY', 32)

if (PASSPHRASE === SIGNING_KEY) {
  fatal('VAULT_MCP_PASSPHRASE und VAULT_MCP_SIGNING_KEY dürfen nicht identisch sein.')
}

// ---------- Netz ----------

function parsePort(): number {
  const raw = process.env.VAULT_MCP_PORT?.trim()
  if (!raw) return 4320
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fatal(`VAULT_MCP_PORT ist kein gültiger Port: "${raw}"`)
  }
  if (port === 4310) {
    fatal('Port 4310 gehört dem Cockpit-Reader. Anderen Port wählen.')
  }
  return port
}

export const PORT = parsePort()

/** Nur an Loopback binden. TLS und Erreichbarkeit macht der Tunnel davor. */
export const BIND_HOST = '127.0.0.1'

// ---------- OAuth-Client-Pinning ----------

// Ein CIMD-client_id ist eine vom Client selbst behauptete URL. Ohne Einschränkung
// würde der Server beim /authorize eine beliebige fremde URL abrufen. Default ist
// deshalb genau der Host, der ihn benutzen soll.
export const ALLOWED_CLIENT_HOSTS: ReadonlySet<string> = new Set(
  (process.env.VAULT_MCP_ALLOWED_CLIENT_HOSTS?.trim() || 'claude.ai')
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean),
)

// ---------- Konstanten ----------

export const SCOPE = 'vault:read'
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60
export const AUTH_CODE_TTL_SECONDS = 60
/** Wie lange das signierte Consent-Formular gültig ist. */
export const AUTH_REQUEST_TTL_SECONDS = 10 * 60
