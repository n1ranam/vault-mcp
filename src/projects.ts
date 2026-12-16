// projects.ts — die Zuordnung Schlüssel → Projektwurzel, gelesen aus
// projects.json neben package.json. Die Datei ist gitignored; getrackt ist nur
// projects.example.json mit erfundenen Namen (Muster .env.example).
//
// Hart wie config.ts: fehlt die Datei oder ist sie ungültig, startet der Server
// nicht. Kein Fallback auf eine leere Liste — ein still leerer Projektbestand
// wäre derselbe Fehler wie ein ungültiger Wert, der lautlos auf den Default fällt.
//
// Der Pfad zur Datei hängt am Modul (dist/../projects.json), nicht am cwd —
// Claude Desktop startet dist/stdio.js aus einem fremden Arbeitsverzeichnis.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PROJECTS_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'projects.json')

// Schlüssel: dieselbe Form wie demo-/front-<name>. Wurzel: relativer Pfad unter
// ~/ceo aus solchen Segmenten, getrennt durch "/". Damit sind "..", ".", absolute
// Pfade, Punkt-Ordner und Leerzeichen konstruktiv ausgeschlossen; die Boot-Prüfung
// in allowlist.ts (assertSafePath) läuft zusätzlich über jede abgeleitete Zeile.
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,40}$/
const ROOT_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_-]*)*$/

// Schlüssel, die schon anders belegt sind: feste Namensräume, und die Präfixe der
// Muster-Schlüssel. Ein statischer Eintrag würde sie sonst still überschatten.
const RESERVED_KEYS: ReadonlySet<string> = new Set(['vault', 'harness', 'brain', 'clients', 'products', 'system'])
const RESERVED_PREFIXES: readonly string[] = ['demo-', 'front-']

function fatal(msg: string): never {
  console.error(`[vault-mcp] FATAL: ${msg}`)
  console.error(
    `[vault-mcp] Erwartet: ${PROJECTS_FILE} — ein JSON-Array aus {"key": "...", "root": "..."}. ` +
      'Vorlage: projects.example.json. Start abgebrochen.',
  )
  process.exit(1)
}

function load(): ReadonlyArray<readonly [key: string, root: string]> {
  let raw: string
  try {
    raw = readFileSync(PROJECTS_FILE, 'utf8')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return fatal(`projects.json fehlt (${PROJECTS_FILE}).`)
    return fatal(`projects.json ist nicht lesbar (${code ?? String(e)}).`)
  }

  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (e) {
    return fatal(`projects.json ist kein gültiges JSON: ${(e as Error).message}`)
  }

  if (!Array.isArray(data)) return fatal('projects.json muss ein JSON-Array sein.')
  if (data.length === 0) return fatal('projects.json ist leer — mindestens ein Projekt erwartet.')

  const seen = new Set<string>()
  const out: Array<readonly [string, string]> = []
  data.forEach((item, i) => {
    const at = `projects.json[${i}]`
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      fatal(`${at} ist kein Objekt.`)
    }
    const extra = Object.keys(item).filter(k => k !== 'key' && k !== 'root')
    if (extra.length > 0) fatal(`${at}: unbekannte Felder ${extra.join(', ')} (erlaubt: key, root).`)
    const { key, root } = item as { key?: unknown; root?: unknown }
    if (typeof key !== 'string' || !KEY_RE.test(key)) {
      fatal(`${at}.key ungültig: ${JSON.stringify(key)} (Muster ${KEY_RE.source}).`)
    }
    if (RESERVED_KEYS.has(key) || RESERVED_PREFIXES.some(p => key.startsWith(p))) {
      fatal(`${at}.key "${key}" ist reserviert (Namensraum oder demo-/front-Muster).`)
    }
    if (seen.has(key)) fatal(`${at}.key "${key}" ist doppelt.`)
    if (typeof root !== 'string' || !ROOT_RE.test(root)) {
      fatal(`${at}.root ungültig: ${JSON.stringify(root)} (relativer Pfad unter ~/ceo, z. B. "products/name").`)
    }
    seen.add(key)
    out.push(Object.freeze([key, root] as const))
  })
  return Object.freeze(out)
}

/** Statische Projekte: Schlüssel → Wurzel relativ zu ~/ceo, in Dateireihenfolge. */
export const PROJECTS = load()
