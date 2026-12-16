// oauth.ts — der Server ist sein eigener Authorization Server.
//
// Es gibt keinen Upstream-IdP: der Vault gehört genau einer Person, und ein
// Dritter im Consent-Pfad würde nur mitlesen, wann sie ihn öffnet. Also
// Passphrase-Consent, timing-safe verglichen und rate-limited.
//
// Client-Identifikation über CIMD (Client ID Metadata Document), nicht über DCR.
// Claude wählt CIMD nur, wenn die AS-Metadaten BEIDES melden:
// client_id_metadata_document_supported: true UND "none" in
// token_endpoint_auth_methods_supported — sonst sucht es ein registration_endpoint,
// das dieser Server nicht anbietet.
//
// Handgebaut statt mcpAuthRouter(): der SDK-Router (1.30.0) emittiert
// client_id_metadata_document_supported nicht, kann also kein CIMD.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import dns from 'node:dns/promises'
import net from 'node:net'
import type { Request, Response } from 'express'
import {
  ALLOWED_CLIENT_HOSTS,
  AUTH_CODE_TTL_SECONDS,
  AUTH_REQUEST_TTL_SECONDS,
  BASE_URL,
  PASSPHRASE,
  PRM_URL,
  RESOURCE_URL,
  SCOPE,
} from './config.js'
import { issueTokenPair, rotateRefreshToken, signAuthRequest, verifyAuthRequest } from './tokens.js'

const SUPPORTED_SCOPES = new Set([SCOPE, 'offline_access'])

// ---------- Metadaten ----------

/**
 * RFC 9728. Das resource-Feld muss exakt der URL entsprechen, die der Operator in
 * claude.ai einträgt — inklusive Pfad. Weicht es ab, findet der Client den AS nicht.
 */
function protectedResourceMetadata() {
  return {
    resource: RESOURCE_URL,
    authorization_servers: [BASE_URL],
    bearer_methods_supported: ['header'],
    scopes_supported: [SCOPE],
    resource_name: 'CEO Vault (read-only)',
  }
}

/** RFC 8414. offline_access steht drin, damit Claude ein Refresh-Token anfordert. */
function authorizationServerMetadata() {
  return {
    issuer: BASE_URL,
    authorization_endpoint: `${BASE_URL}/authorize`,
    token_endpoint: `${BASE_URL}/token`,
    scopes_supported: [SCOPE, 'offline_access'],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
  }
}

export function handleProtectedResourceMetadata(_req: Request, res: Response): void {
  res.set('Cache-Control', 'public, max-age=300').json(protectedResourceMetadata())
}

export function handleAuthorizationServerMetadata(_req: Request, res: Response): void {
  res.set('Cache-Control', 'public, max-age=300').json(authorizationServerMetadata())
}

// ---------- CIMD: das client_id-Dokument holen und prüfen ----------

interface ClientMetadata {
  client_id: string
  client_name?: string
  redirect_uris: string[]
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function isLoopbackUrl(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
}

/**
 * Verhindert, dass ein fremdes client_id den Server zum Port-Scanner im lokalen
 * Netz macht. Erste Linie ist ohnehin ALLOWED_CLIENT_HOSTS; das hier greift, wenn
 * der Operator diese Liste zum Testen aufweitet.
 */
function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const parts = address.split('.').map(Number)
    const [a = 0, b = 0] = parts
    if (a === 10 || a === 127 || a === 0) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true
    return false
  }
  const lower = address.toLowerCase()
  if (lower === '::1' || lower === '::') return true
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true
  if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7))
  return false
}

async function assertPublicHost(hostname: string): Promise<void> {
  if (net.isIP(hostname) !== 0) {
    if (isPrivateAddress(hostname)) throw new Error('client_id zeigt auf eine private Adresse.')
    return
  }
  const records = await dns.lookup(hostname, { all: true })
  if (records.length === 0) throw new Error('client_id-Host ist nicht auflösbar.')
  for (const record of records) {
    if (isPrivateAddress(record.address)) {
      throw new Error('client_id-Host löst auf eine private Adresse auf.')
    }
  }
}

async function fetchClientMetadata(clientId: string): Promise<ClientMetadata> {
  let url: URL
  try {
    url = new URL(clientId)
  } catch {
    throw new Error('client_id ist keine gültige URL.')
  }
  if (url.protocol !== 'https:') throw new Error('client_id muss eine https-URL sein.')
  if (!ALLOWED_CLIENT_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(
      `client_id-Host "${url.hostname}" ist nicht freigegeben. ` +
        `Erlaubt: ${[...ALLOWED_CLIENT_HOSTS].join(', ')} (VAULT_MCP_ALLOWED_CLIENT_HOSTS).`,
    )
  }
  await assertPublicHost(url.hostname)

  const response = await fetch(url, {
    redirect: 'manual', // ein Redirect könnte an den Host-Checks vorbeiführen
    signal: AbortSignal.timeout(5000),
    headers: { accept: 'application/json' },
  })
  if (response.status !== 200) {
    throw new Error(`client_id-Dokument nicht abrufbar (HTTP ${response.status}).`)
  }

  const body = await response.text()
  if (body.length > 64 * 1024) throw new Error('client_id-Dokument ist zu gross.')

  let doc: unknown
  try {
    doc = JSON.parse(body)
  } catch {
    throw new Error('client_id-Dokument ist kein gültiges JSON.')
  }
  if (typeof doc !== 'object' || doc === null) throw new Error('client_id-Dokument ist kein Objekt.')

  const record = doc as Record<string, unknown>
  // Selbstreferenz: das Dokument muss sich zu der URL bekennen, unter der es liegt.
  if (record.client_id !== clientId) {
    throw new Error('client_id-Dokument ist nicht selbstreferenziell.')
  }
  const redirectUris = record.redirect_uris
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every(u => typeof u === 'string')) {
    throw new Error('client_id-Dokument enthält keine brauchbaren redirect_uris.')
  }

  return {
    client_id: clientId,
    client_name: typeof record.client_name === 'string' ? record.client_name : undefined,
    redirect_uris: redirectUris as string[],
  }
}

/**
 * Vergleicht die angefragte redirect_uri mit den im Dokument gelisteten.
 *
 * Zwei Regeln: Loopback-URIs werden portagnostisch verglichen (native Clients wie
 * Claude Code binden zur Laufzeit einen freien Port, RFC 8252 §7.3). Alle anderen
 * müssen exakt übereinstimmen UND same-origin zum client_id sein — sonst könnte ein
 * selbstbehauptetes Dokument den Code auf eine fremde Domain umleiten.
 */
function redirectUriAllowed(requested: string, metadata: ClientMetadata): boolean {
  let target: URL
  try {
    target = new URL(requested)
  } catch {
    return false
  }
  const clientOrigin = new URL(metadata.client_id).origin

  return metadata.redirect_uris.some(candidate => {
    let allowed: URL
    try {
      allowed = new URL(candidate)
    } catch {
      return false
    }
    if (isLoopbackUrl(allowed) && isLoopbackUrl(target)) {
      return (
        allowed.protocol === target.protocol &&
        allowed.hostname.toLowerCase() === target.hostname.toLowerCase() &&
        allowed.pathname === target.pathname
      )
    }
    if (allowed.origin !== clientOrigin) return false
    return allowed.href === target.href
  })
}

// ---------- Rate-Limit auf die Passphrase ----------

// Global statt pro IP: hinter einem Tunnel ist die Quell-IP entweder immer
// dieselbe oder frei fälschbar. Ein globaler Zähler deckelt die Gesamtzahl der
// Versuche und ist damit die härtere Grenze.
const ATTEMPT_LIMIT = 8
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000
let attempts = 0
let attemptWindowStart = 0

function rateLimitState(now: number): { blocked: boolean; retryAfterSeconds: number } {
  if (now - attemptWindowStart > ATTEMPT_WINDOW_MS) {
    attempts = 0
    attemptWindowStart = now
  }
  if (attempts < ATTEMPT_LIMIT) return { blocked: false, retryAfterSeconds: 0 }
  return {
    blocked: true,
    retryAfterSeconds: Math.ceil((attemptWindowStart + ATTEMPT_WINDOW_MS - now) / 1000),
  }
}

function passphraseMatches(candidate: string): boolean {
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(PASSPHRASE, 'utf8')
  // timingSafeEqual verlangt gleiche Länge — über den Hash vergleichen, damit die
  // Länge der echten Passphrase nicht über die Laufzeit durchsickert.
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

// ---------- Authorization Codes ----------

interface AuthCode {
  clientId: string
  redirectUri: string
  codeChallenge: string
  scope: string
  expiresAt: number
}

const codes = new Map<string, AuthCode>()

function sweepCodes(now: number): void {
  for (const [code, record] of codes) {
    if (record.expiresAt <= now) codes.delete(code)
  }
}

function issueCode(record: Omit<AuthCode, 'expiresAt'>): string {
  const now = Date.now()
  sweepCodes(now)
  const code = randomBytes(32).toString('base64url')
  codes.set(code, { ...record, expiresAt: now + AUTH_CODE_TTL_SECONDS * 1000 })
  return code
}

// ---------- HTML ----------

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;',
  )
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, sans-serif;
         max-width: 30rem; margin: 12vh auto; padding: 0 1.5rem; }
  h1 { font-size: 1.15rem; margin: 0 0 1.25rem; }
  .host { font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-weight: 600; word-break: break-all; }
  dl { margin: 0 0 1.5rem; padding: .9rem 1rem; border: 1px solid currentColor;
       border-radius: .5rem; opacity: .95; }
  dt { font-size: .75rem; text-transform: uppercase; letter-spacing: .05em; opacity: .6; }
  dd { margin: .15rem 0 .8rem; }
  dd:last-child { margin-bottom: 0; }
  label { display: block; font-size: .8rem; margin-bottom: .35rem; opacity: .75; }
  input { width: 100%; padding: .6rem .7rem; font-size: 1rem; box-sizing: border-box;
          border: 1px solid currentColor; border-radius: .4rem; background: transparent;
          color: inherit; }
  button { margin-top: 1rem; padding: .6rem 1.2rem; font-size: .95rem; cursor: pointer;
           border-radius: .4rem; border: 1px solid currentColor; background: transparent;
           color: inherit; }
  .err { padding: .7rem .9rem; border-radius: .4rem; border: 1px solid currentColor; margin-bottom: 1rem; }
  small { display: block; margin-top: 1.5rem; opacity: .55; }
</style></head><body>${body}</body></html>`
}

function errorPage(res: Response, status: number, title: string, detail: string): void {
  res
    .status(status)
    .type('html')
    .send(page(title, `<h1>${escapeHtml(title)}</h1><div class="err">${escapeHtml(detail)}</div>`))
}

function consentPage(metadata: ClientMetadata, requestToken: string, error?: string): string {
  const host = new URL(metadata.client_id).host
  return page(
    'Vault-Zugriff freigeben',
    `<h1>Zugriff auf den Vault freigeben</h1>
${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
<dl>
  <dt>Anfragende Anwendung</dt><dd class="host">${escapeHtml(host)}</dd>
  <dt>Berechtigung</dt><dd>Lesender Zugriff auf die freigegebenen Vault-Dokumente. Kein Schreibzugriff.</dd>
</dl>
<form method="post" action="/authorize">
  <input type="hidden" name="request_token" value="${escapeHtml(requestToken)}">
  <label for="passphrase">Vault-Passphrase</label>
  <input id="passphrase" name="passphrase" type="password" autocomplete="current-password"
         autofocus required>
  <button type="submit">Freigeben</button>
</form>
<small>Der Host oben ist die Identität, die das anfragende Programm über sein
Client-Dokument behauptet. Steht dort nicht claude.ai, nicht freigeben.</small>`,
  )
}

// ---------- GET /authorize ----------

function firstValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

function redirectWithError(res: Response, redirectUri: string, error: string, description: string, state?: string): void {
  const url = new URL(redirectUri)
  url.searchParams.set('error', error)
  url.searchParams.set('error_description', description)
  if (state) url.searchParams.set('state', state)
  res.redirect(302, url.href)
}

export async function handleAuthorizeGet(req: Request, res: Response): Promise<void> {
  const clientId = firstValue(req.query.client_id)
  const redirectUri = firstValue(req.query.redirect_uri)
  const responseType = firstValue(req.query.response_type)
  const codeChallenge = firstValue(req.query.code_challenge)
  const codeChallengeMethod = firstValue(req.query.code_challenge_method)
  const state = firstValue(req.query.state)
  const requestedScope = firstValue(req.query.scope)

  if (!clientId || !redirectUri) {
    errorPage(res, 400, 'Ungültige Anfrage', 'client_id und redirect_uri sind erforderlich.')
    return
  }

  // Erst die Client-Identität klären. Vor dieser Prüfung darf nirgendwohin
  // umgeleitet werden — die redirect_uri ist bis dahin unbelegt behauptet.
  let metadata: ClientMetadata
  try {
    metadata = await fetchClientMetadata(clientId)
  } catch (err) {
    errorPage(res, 400, 'Client nicht akzeptiert', (err as Error).message)
    return
  }
  if (!redirectUriAllowed(redirectUri, metadata)) {
    errorPage(
      res,
      400,
      'redirect_uri nicht akzeptiert',
      'Die angefragte redirect_uri steht nicht im Client-Dokument oder ist nicht same-origin dazu.',
    )
    return
  }

  // Ab hier ist die redirect_uri belegt — Fehler gehen den OAuth-Weg zurück.
  if (responseType !== 'code') {
    redirectWithError(res, redirectUri, 'unsupported_response_type', 'Nur response_type=code.', state)
    return
  }
  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    redirectWithError(res, redirectUri, 'invalid_request', 'PKCE mit code_challenge_method=S256 ist erforderlich.', state)
    return
  }

  const granted = (requestedScope ?? SCOPE).split(/\s+/).filter(Boolean)
  const unknown = granted.filter(s => !SUPPORTED_SCOPES.has(s))
  if (unknown.length > 0) {
    redirectWithError(res, redirectUri, 'invalid_scope', `Unbekannter Scope: ${unknown.join(', ')}`, state)
    return
  }
  if (!granted.includes(SCOPE)) granted.push(SCOPE)

  // Der geprüfte Request wandert signiert ins Formular. Beim POST wird dieses
  // Token geprüft, nicht die Formularfelder — so kann zwischen GET und POST kein
  // Parameter ausgetauscht werden.
  const requestToken = await signAuthRequest(
    { client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge, scope: granted.join(' '), state },
    AUTH_REQUEST_TTL_SECONDS,
  )
  res.type('html').send(consentPage(metadata, requestToken))
}

// ---------- POST /authorize ----------

export async function handleAuthorizePost(req: Request, res: Response): Promise<void> {
  const body = req.body as Record<string, unknown>
  const requestToken = typeof body.request_token === 'string' ? body.request_token : ''
  const passphrase = typeof body.passphrase === 'string' ? body.passphrase : ''

  const authRequest = await verifyAuthRequest(requestToken)
  if (!authRequest) {
    errorPage(res, 400, 'Anfrage abgelaufen', 'Die Freigabe-Anfrage ist abgelaufen oder ungültig. Bitte in Claude neu verbinden.')
    return
  }

  const now = Date.now()
  const limit = rateLimitState(now)
  if (limit.blocked) {
    res.set('Retry-After', String(limit.retryAfterSeconds))
    errorPage(
      res,
      429,
      'Zu viele Versuche',
      `Zu viele Fehlversuche. Nächster Versuch in ${Math.ceil(limit.retryAfterSeconds / 60)} Minuten.`,
    )
    return
  }

  if (!passphraseMatches(passphrase)) {
    attempts += 1
    console.warn(`[vault-mcp] Consent abgelehnt: falsche Passphrase (${attempts}/${ATTEMPT_LIMIT}).`)
    let metadata: ClientMetadata
    try {
      metadata = await fetchClientMetadata(authRequest.client_id)
    } catch {
      errorPage(res, 400, 'Client nicht akzeptiert', 'Das Client-Dokument ist nicht mehr abrufbar.')
      return
    }
    res.status(401).type('html').send(consentPage(metadata, requestToken, 'Passphrase stimmt nicht.'))
    return
  }

  attempts = 0
  const code = issueCode({
    clientId: authRequest.client_id,
    redirectUri: authRequest.redirect_uri,
    codeChallenge: authRequest.code_challenge,
    scope: authRequest.scope,
  })

  const target = new URL(authRequest.redirect_uri)
  target.searchParams.set('code', code)
  if (authRequest.state) target.searchParams.set('state', authRequest.state)
  console.log(`[vault-mcp] Consent erteilt für ${new URL(authRequest.client_id).host}.`)
  res.redirect(302, target.href)
}

// ---------- POST /token ----------

function tokenError(res: Response, status: number, error: string, description: string): void {
  res.status(status).set('Cache-Control', 'no-store').json({ error, error_description: description })
}

function pkceMatches(verifier: string, challenge: string): boolean {
  const computed = createHash('sha256').update(verifier).digest('base64url')
  const a = Buffer.from(computed)
  const b = Buffer.from(challenge)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export async function handleToken(req: Request, res: Response): Promise<void> {
  const body = req.body as Record<string, unknown>
  const grantType = typeof body.grant_type === 'string' ? body.grant_type : ''

  if (grantType === 'authorization_code') {
    const code = typeof body.code === 'string' ? body.code : ''
    const verifier = typeof body.code_verifier === 'string' ? body.code_verifier : ''
    const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : ''
    const clientId = typeof body.client_id === 'string' ? body.client_id : ''

    const now = Date.now()
    sweepCodes(now)
    const record = codes.get(code)
    if (!record) {
      tokenError(res, 400, 'invalid_grant', 'Code unbekannt, abgelaufen oder bereits eingelöst.')
      return
    }
    codes.delete(code) // einmalig, egal wie es weitergeht

    if (record.redirectUri !== redirectUri || (clientId !== '' && record.clientId !== clientId)) {
      tokenError(res, 400, 'invalid_grant', 'Code passt nicht zu client_id/redirect_uri.')
      return
    }
    if (!verifier || !pkceMatches(verifier, record.codeChallenge)) {
      tokenError(res, 400, 'invalid_grant', 'PKCE-Prüfung fehlgeschlagen.')
      return
    }

    const pair = await issueTokenPair(record.clientId, record.scope)
    res.set('Cache-Control', 'no-store').json({
      access_token: pair.accessToken,
      token_type: 'Bearer',
      expires_in: pair.expiresIn,
      refresh_token: pair.refreshToken,
      scope: record.scope,
    })
    return
  }

  if (grantType === 'refresh_token') {
    const token = typeof body.refresh_token === 'string' ? body.refresh_token : ''
    const result = await rotateRefreshToken(token)
    if (!result.ok) {
      tokenError(res, 400, result.error, result.description)
      return
    }
    res.set('Cache-Control', 'no-store').json({
      access_token: result.pair.accessToken,
      token_type: 'Bearer',
      expires_in: result.pair.expiresIn,
      refresh_token: result.pair.refreshToken,
      scope: result.pair.scope,
    })
    return
  }

  tokenError(res, 400, 'unsupported_grant_type', `grant_type "${grantType}" wird nicht unterstützt.`)
}

// ---------- 401-Challenge ----------

/**
 * Die Form ist streng: nur ein transportnaher 401 löst in Claude den Connect-Flow
 * aus. Ein 200 mit isError landet stattdessen als Text beim Modell.
 */
export const WWW_AUTHENTICATE =
  `Bearer error="invalid_token", ` +
  `error_description="Authentication required", ` +
  `resource_metadata="${PRM_URL}", ` +
  `scope="${SCOPE}"`

export function challenge(res: Response): void {
  res
    .status(401)
    .set('WWW-Authenticate', WWW_AUTHENTICATE)
    .json({ error: 'invalid_token', error_description: 'Authentication required' })
}
