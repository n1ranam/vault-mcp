// tokens.ts — Access- und Refresh-Token als signierte JWTs (HS256, jose).
//
// Bewusst ohne Datenbank und ohne State-File: der Server schreibt nichts, auch
// nicht neben den Vault. Der Rotations-State der Refresh-Tokens liegt deshalb im
// Speicher. Preis: ein Neustart entwertet Refresh-Tokens, der Operator gibt die
// Passphrase einmal neu ein. Für einen Single-User-Server der richtige Tausch.
//
// Zwei getrennte Audiences, damit ein Refresh-Token nie als Access-Token
// durchgeht: Access → RESOURCE_URL, Refresh → BASE_URL (der AS selbst).

import { SignJWT, jwtVerify, type JWTPayload } from 'jose'
import { randomUUID } from 'node:crypto'
import {
  ACCESS_TOKEN_TTL_SECONDS,
  BASE_URL,
  REFRESH_TOKEN_TTL_SECONDS,
  RESOURCE_URL,
  SCOPE,
  SIGNING_KEY,
} from './config.js'

const SECRET = new TextEncoder().encode(SIGNING_KEY)

/** Aktive Refresh-Token-IDs. Rotation heisst: alte ID raus, neue rein. */
const activeRefreshJtis = new Set<string>()

interface TokenClaims extends JWTPayload {
  typ?: string
  scope?: string
  client_id?: string
}

async function sign(
  claims: Record<string, unknown>,
  audience: string,
  ttlSeconds: number,
  jti: string,
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(BASE_URL)
    .setAudience(audience)
    .setSubject('operator')
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .setJti(jti)
    .sign(SECRET)
}

export interface TokenPair {
  accessToken: string
  refreshToken: string
  expiresIn: number
  scope: string
}

export async function issueTokenPair(clientId: string, scope: string = SCOPE): Promise<TokenPair> {
  const accessToken = await sign(
    { typ: 'access', scope, client_id: clientId },
    RESOURCE_URL,
    ACCESS_TOKEN_TTL_SECONDS,
    randomUUID(),
  )

  const refreshJti = randomUUID()
  const refreshToken = await sign(
    { typ: 'refresh', scope, client_id: clientId },
    BASE_URL,
    REFRESH_TOKEN_TTL_SECONDS,
    refreshJti,
  )
  activeRefreshJtis.add(refreshJti)

  return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, scope }
}

/**
 * Prüft einen Bearer vom /mcp-Endpunkt.
 *
 * Signatur allein reicht nicht: die Audience muss exakt die eigene Resource-URL
 * sein (RFC 8707). Ein Token, das für einen anderen Server ausgestellt wurde,
 * wird abgewiesen, auch wenn es korrekt signiert ist.
 */
export async function verifyAccessToken(token: string): Promise<boolean> {
  try {
    const { payload } = await jwtVerify<TokenClaims>(token, SECRET, {
      issuer: BASE_URL,
      audience: RESOURCE_URL,
      algorithms: ['HS256'],
    })
    if (payload.typ !== 'access') return false
    const scopes = (payload.scope ?? '').split(' ').filter(Boolean)
    return scopes.includes(SCOPE)
  } catch {
    return false
  }
}

export type RefreshResult =
  | { ok: true; pair: TokenPair }
  | { ok: false; error: 'invalid_grant'; description: string }

/**
 * Tauscht ein Refresh-Token gegen ein neues Paar und entwertet das alte
 * (Rotation — für Public Clients Pflicht laut MCP-Auth-Spec).
 */
export async function rotateRefreshToken(token: string): Promise<RefreshResult> {
  let payload: TokenClaims
  try {
    const verified = await jwtVerify<TokenClaims>(token, SECRET, {
      issuer: BASE_URL,
      audience: BASE_URL,
      algorithms: ['HS256'],
    })
    payload = verified.payload
  } catch {
    return { ok: false, error: 'invalid_grant', description: 'Refresh-Token ungültig oder abgelaufen.' }
  }

  if (payload.typ !== 'refresh' || typeof payload.jti !== 'string') {
    return { ok: false, error: 'invalid_grant', description: 'Kein Refresh-Token.' }
  }
  if (!activeRefreshJtis.has(payload.jti)) {
    // Entweder schon benutzt (Replay) oder der Prozess wurde neu gestartet.
    // Beides führt zur erneuten Consent-Runde — bewusst.
    return {
      ok: false,
      error: 'invalid_grant',
      description: 'Refresh-Token wurde bereits eingelöst oder der Server wurde neu gestartet.',
    }
  }
  activeRefreshJtis.delete(payload.jti)

  const clientId = typeof payload.client_id === 'string' ? payload.client_id : 'unknown'
  const scope = typeof payload.scope === 'string' && payload.scope !== '' ? payload.scope : SCOPE
  return { ok: true, pair: await issueTokenPair(clientId, scope) }
}

// ---------- Kurzlebiges Request-Token für die Consent-Seite ----------

// Bindet den geprüften Authorization-Request an das Formular. Beim POST wird
// dieses Token geprüft, nicht die Formularfelder — so kann zwischen GET und POST
// kein Parameter ausgetauscht werden.

export interface AuthRequest extends Record<string, unknown> {
  client_id: string
  redirect_uri: string
  code_challenge: string
  scope: string
  state?: string
}

export async function signAuthRequest(req: AuthRequest, ttlSeconds: number): Promise<string> {
  return sign({ typ: 'authreq', ...req }, `${BASE_URL}/authorize`, ttlSeconds, randomUUID())
}

export async function verifyAuthRequest(token: string): Promise<AuthRequest | null> {
  try {
    const { payload } = await jwtVerify<TokenClaims & AuthRequest>(token, SECRET, {
      issuer: BASE_URL,
      audience: `${BASE_URL}/authorize`,
      algorithms: ['HS256'],
    })
    if (payload.typ !== 'authreq') return null
    const { client_id, redirect_uri, code_challenge, scope, state } = payload
    if (
      typeof client_id !== 'string' ||
      typeof redirect_uri !== 'string' ||
      typeof code_challenge !== 'string' ||
      typeof scope !== 'string'
    ) {
      return null
    }
    return { client_id, redirect_uri, code_challenge, scope, state: typeof state === 'string' ? state : undefined }
  } catch {
    return null
  }
}
