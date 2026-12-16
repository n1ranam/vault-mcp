// allowlist.ts — die kompilierte Tabelle. Der EINZIGE Ort im Server, an dem
// Dateipfade stehen.
//
// Konstruktionsregel (Operator-Vorgabe): kein Pfad kommt je aus einem Request.
// Der Client sendet ein Schlüssel-Paar (projekt, datei), der Server schlägt es in
// dieser Tabelle nach. Unbekannter Schlüssel → Fehler, kein Fallback, kein
// path.join aus Eingabedaten. Neues Projekt = eine Zeile in projects.json, neue Datei
// = eine Zeile in PROJECT_FILES — beides Operator-Entscheid.
//
// Rein lesend. Dieses Modul importiert nichts, was schreiben kann.

import { homedir } from 'node:os'
import path from 'node:path'
import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { canonical, fingerprint } from './sections.js'
import { PROJECTS } from './projects.js'

const HOME = homedir()
// Vault-Wurzel. Seit Umbau Step 4 ist ~/ceo die reale Wurzel (kein Symlink mehr).
// DIES ist die eine Stelle, die den Wurzelpfad festlegt — alle Lese-/Schreibwege
// leiten daraus ab.
const VAULT_ROOT = path.join(HOME, 'ceo')
const CLAUDE_ROOT = path.join(HOME, '.claude')

/** Nur unterhalb dieser beiden Wurzeln darf überhaupt gelesen werden. */
const READ_ROOTS: readonly string[] = [VAULT_ROOT, CLAUDE_ROOT]

// Strukturell ausgeschlossen — auch wenn jemand versehentlich eine Zeile
// hinzufügt, die dort hinein zeigt. Der Boot bricht dann ab, statt es zu tun.
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.vercel', '.cache',
])
const FORBIDDEN_BASENAMES: ReadonlySet<string> = new Set([
  'settings.local.json', 'settings.json', '.env', '.env.local',
])
const FORBIDDEN_EXTENSIONS: ReadonlySet<string> = new Set(['.jsonl'])

/** Grösster Inhalt, den ein Tool-Call zurückgibt. Darüber wird abgeschnitten. */
export const MAX_BYTES = 1024 * 1024

// ---------- Roadmap-Muster ----------

// Das EINZIGE Muster im Server — ersetzt für genau diese eine Dateiklasse die
// Liste. Server enumeriert (readdir auf GENAU EIN Verzeichnis, ~/ceo/, keine
// Rekursion), Client wählt einen Namen daraus. NOTES.md/LOCKS.md/CLAUDE.md
// matchen dieses Muster nicht — das ist ihre Absicherung, kein Sonderfall.
const ROADMAP_RE = /^ROADMAP-[A-Z0-9-]{2,24}\.md$/

/** Quelltext des Musters für Schema-Beschreibungen (mcp.ts) — läuft nie auseinander. */
export const ROADMAP_PATTERN = ROADMAP_RE.source

/** Testet einen Basisnamen (kein Pfad) gegen das Roadmap-Muster. */
function isRoadmapName(d: string): boolean {
  return ROADMAP_RE.test(d)
}

// Namen, die das Roadmap-Muster zwar treffen, aber für einen anderen, festen
// Zweck reserviert sind — createRoadmap legt sie nie unter vault an, damit kein
// zweites, verwechselbares ~/ceo/ROADMAP-ARCHIV.md neben brain/ROADMAP-ARCHIV.md
// entsteht. Set statt einzelnem Vergleich, damit erweiterbar.
const RESERVED_ROADMAP_NAMES: ReadonlySet<string> = new Set(['ROADMAP-ARCHIV.md'])

// ---------- Projekt- und Datei-Muster (INFRA Step 13) ----------
//
// Zweite und dritte Anwendung derselben Konstruktion wie ROADMAP_RE: der Server
// enumeriert per readdir (GENAU EIN Verzeichnis, keine Rekursion, kein Pfad aus
// dem Request), der Client wählt einen Namen daraus. Ersetzt auf der Leseseite die
// eingefrorene Aufzählung — neuer Ordner statt Allowlist-Edit, kein Rebuild.

// Demo-Clients: ein Ordner unter clients/_demos/ = ein Projekt, Schlüssel
// demo-<name>. Der <name>-Teil ist streng begrenzt (ein Pfadsegment, kein Punkt,
// kein Slash, kein "..") — damit fällt .cockpit/.DS_Store beim Listing raus und
// kein Schlüssel kann aus der clients/_demos/-Wurzel herausführen. assertSafePath
// bleibt trotzdem zweite Schicht auf jedem konstruierten Pfad.
const DEMO_RE = /^demo-([a-z0-9][a-z0-9-]{0,40})$/
const DEMO_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/
const DEMOS_DIR = path.join('clients', '_demos') // relativ zu VAULT_ROOT

// Datei-Achse: jede rein-GROSSBUCHSTABEN-.md auf der Projektwurzel plus die drei
// festen .cockpit/-Dateien. Die Grossbuchstaben-Bedingung schliesst .env,
// settings.json und *.jsonl konstruktiv aus — keiner dieser Namen ist rein gross,
// keiner endet auf .md. Ersetzt PROJECT_FILES als Zugriffs-Gate; PROJECT_FILES
// lebt nur noch als Kanon-Boden (Boot-Selbsttest + Listing-Discoverability) weiter.
const PROJECT_MD_RE = /^[A-Z0-9][A-Z0-9-]*\.md$/
/** Quelltext des Datei-Musters für Schema-Beschreibungen (mcp.ts). */
export const PROJECT_MD_PATTERN = PROJECT_MD_RE.source
const COCKPIT_FILES: ReadonlySet<string> = new Set([
  '.cockpit/STATUS.md',
  '.cockpit/TODO.md',
  '.cockpit/BRIEFING.md',
])

/** Erlaubter Dateischlüssel eines Projekts: GROSSBUCHSTABEN-.md auf der Wurzel oder eine .cockpit-Datei. */
function isProjectFileName(datei: string): boolean {
  return PROJECT_MD_RE.test(datei) || COCKPIT_FILES.has(datei)
}

// ---------- Büro-Fronten (Umbau Step 3) ----------
//
// Eine Front ist ein Arbeitsraum unter buero/<front>/ mit vier festen Dateien.
// Vierte Anwendung derselben Muster-Konstruktion wie DEMO_RE: der Schlüssel
// front-<name> löst auf buero/<name>/ auf (resolveProjectRoot), der <name>-Teil ist
// streng ein Segment. RAUM/LOCKS/ROADMAP/ARCHIV matchen ohnehin PROJECT_MD_RE, die
// Leseseite erreicht sie damit ohne neue Datei-Regel; betreten() ist ein Aggregat
// obendrauf, kein zweiter Zugriffsweg. Schreibbar (isWritable) sind nur ROADMAP.md
// und ARCHIV.md einer Front — RAUM.md und LOCKS.md bleiben für A1 lesend.
const BUERO_DIR = 'buero'
const FRONT_KEY_RE = /^front-([a-z0-9][a-z0-9-]{0,40})$/
export const FRONT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/
export const FRONT_FILES = Object.freeze({
  RAUM: 'RAUM.md',
  LOCKS: 'LOCKS.md',
  ROADMAP: 'ROADMAP.md',
  ARCHIV: 'ARCHIV.md',
} as const)
/**
 * PLAN.md einer Front: betreten() liefert sie voll. Bewusst NICHT in FRONT_CANON —
 * sie bleibt material-Ziel (material/patch schreiben sie weiter).
 */
export const FRONT_PLAN = 'PLAN.md'
/** Die H2-Section der ROADMAP.md, die betreten() vollständig liefert. */
export const JETZT_SECTION = 'JETZT'
/**
 * Kontext-Budgets für betreten() — Richtwerte, keine harte Grenze (MAX_BYTES bleibt
 * die harte Grenze). Überschreitung ist eine Warnung, kein Abschnitt. Eine Stelle,
 * damit die Werte zentral verstellbar sind. Schlüssel `JETZT` ist die ROADMAP-Section.
 */
export const FRONT_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  'RAUM.md': 3 * 1024,
  'LOCKS.md': 2 * 1024,
  JETZT: 10 * 1024,
  'PLAN.md': 16 * 1024,
})

/** Die vier kanonischen Front-Dateien. Jede läuft über ihren eigenen Schreibweg
 *  (RAUM/LOCKS via vorschlag, ROADMAP/ARCHIV via Section-Tools) — material (freie
 *  Dokumente) nimmt sie deshalb ausdrücklich AUS. */
const FRONT_CANON: ReadonlySet<string> = new Set([
  FRONT_FILES.RAUM,
  FRONT_FILES.LOCKS,
  FRONT_FILES.ROADMAP,
  FRONT_FILES.ARCHIV,
])

/** Livedateien, für die ein Vorschlag (<stem>.vorschlag.md) zulässig ist. */
const VORSCHLAG_SOURCES: ReadonlySet<string> = new Set([FRONT_FILES.RAUM, FRONT_FILES.LOCKS])

/** RAUM.md → RAUM.vorschlag.md. Nur Suffix, nie ein Pfad aus dem Request. */
function vorschlagName(datei: string): string {
  return datei.replace(/\.md$/, '.vorschlag.md')
}

/** Normalisiert einen vom Client gelieferten Fingerprint für den Vergleich (Teil 7). */
function normalizeFingerprint(fp: string): string {
  return fp.trim().toLowerCase()
}

// ---------- Die drei Literale ----------

// Feste Pfade (6). Drei Namensräume, keiner kollidiert mit einem Projekt-Key.
// Die sechs ROADMAP-*.md sind NICHT mehr hier gelistet — sie laufen über das
// Muster oben (lookup/listEntriesLive), nicht mehr über eine feste Zeile.
const FIXED: ReadonlyArray<readonly [projekt: string, datei: string, abs: string]> = [
  ['vault',   'LOCKS.md',             path.join(VAULT_ROOT, 'LOCKS.md')],
  ['vault',   'NOTES.md',             path.join(VAULT_ROOT, 'NOTES.md')],
  ['vault',   'CLAUDE.md',            path.join(VAULT_ROOT, 'CLAUDE.md')],
  ['harness', 'CLAUDE.md',            path.join(CLAUDE_ROOT, 'CLAUDE.md')],
  ['brain',   'HARNESS.md',           path.join(VAULT_ROOT, 'brain', 'HARNESS.md')],
  ['brain',   'ROADMAP-ARCHIV.md',    path.join(VAULT_ROOT, 'brain', 'ROADMAP-ARCHIV.md')],
]

// Statische Projekte (Schlüssel → Wurzel relativ zu ~/ceo) stehen NICHT im Code,
// sondern in projects.json (gitignored, Vorlage projects.example.json). Geladen
// und hart validiert in projects.ts — fehlt die Datei oder ist sie ungültig,
// startet der Server nicht. Die Demos laufen weiter über DEMO_RE.

/** Schlüssel → Wurzel, für die Projekt-Auflösung im Request-Pfad. */
const PROJECT_ROOTS: ReadonlyMap<string, string> = new Map(PROJECTS)

// Namensraum-Wurzeln, die dieselbe GROSSBUCHSTABEN-.md-Regel tragen wie ein
// Projekt (INFRA Step 13b). Drei Lesepfade waren nach Step 13 noch eingefroren:
//   · `vault` (~/ceo/ selbst) trug nur das ROADMAP-Muster → OPERATOR.md unlesbar.
//   · `brain` stand als FIXED mit genau zwei Dateien → neue brain-MDs unsichtbar.
//   · `clients` hatte gar keinen Lesepfad → clients/CLAUDE.md nicht auflösbar,
//     das Demo-Muster greift eine Ebene tiefer (clients/_demos/<name>).
// Keine neue Mechanik: gleicher Helfer (isProjectFileName/readMdNames), nur drei
// Wurzeln mehr in der Auflösung. `harness` (~/.claude/) bleibt bewusst FIXED —
// dort liegt settings.json u. a., die MD-Regel gehört nicht dorthin.
// Step 15 (21.08.) generalisiert dieselbe Zeile auf `products/` und `system/` —
// wie angekündigt nur zwei Namen mehr, kein neuer Mechanismus. products/ trägt die
// vier Eigen-Repos (eigene Schlüssel/Roots) plus künftig products/CLAUDE.md;
// system/ ist die Harness-Raumdatei (Step 16 schreibt system/CLAUDE.md; der
// Schlüssel `harness` zeigt weiter auf ~/.claude/, nicht hierher).
const NAMESPACE_ROOTS: ReadonlyMap<string, string> = new Map([
  ['vault', '.'],
  ['brain', 'brain'],
  ['clients', 'clients'],
  ['products', 'products'],
  ['system', 'system'],
])

// Discoverability-Boden eines Namensraums (INFRA Step 13b-Nachtrag). Ohne ihn
// erscheint ein leerer Namensraum GAR NICHT in list_vault_documents — er löst zwar
// in lookup auf (NOT_PRESENT), ist aber unsichtbar, weil das Listing rein
// readdir-getrieben ist und `clients/` noch keine .md trägt. Analog zum Cockpit-
// Triple der Demos und PROJECT_FILES der statischen Projekte: die Raumdatei
// `CLAUDE.md` wird als Slot IMMER gelistet (present/absent klärt statEntry). Damit
// ist `clients` sichtbar, bevor Step 14 clients/CLAUDE.md schreibt — und Step 15
// bekommt products/ und system/ gratis, sobald sie in NAMESPACE_ROOTS stehen.
// `vault/CLAUDE.md` ist bereits FIXED und wird dedupliziert.
const NAMESPACE_FLOOR: readonly string[] = ['CLAUDE.md']

// Kanon-Dateinamen (11). NICHT mehr das Zugriffs-Gate — das ist isProjectFileName
// (Muster). Diese Liste ist nur noch der Discoverability-Boden: die Namen, die im
// Listing eines statischen Projekts auch als NOT_PRESENT erscheinen sollen, und die
// Menge des Boot-Selbsttests. Auf der Projektwurzel und in .cockpit/.
const PROJECT_FILES: readonly string[] = [
  'CLAUDE.md',
  'CONTENT.md',
  'ASSETS.md',
  'SEO.md',
  'AEO.md',
  'DESIGN.md',
  'TECH-SPEC.md',
  'JOURNAL.md',
  '.cockpit/STATUS.md',
  '.cockpit/TODO.md',
  '.cockpit/BRIEFING.md',
]

// ---------- Kompilat ----------

export interface Entry {
  readonly projekt: string
  readonly datei: string
  readonly abs: string
}

/** Trenner, der in keinem legalen Schlüssel vorkommen kann. */
function tableKey(projekt: string, datei: string): string {
  return `${projekt}\u0000${datei}`
}

/**
 * Prüft eine Tabellenzeile beim Boot. Schlägt sie fehl, startet der Server nicht —
 * eine falsch eingetragene Zeile soll laut scheitern, nicht still Zugriff geben.
 */
function assertSafePath(abs: string, where: string): void {
  if (!path.isAbsolute(abs)) throw new Error(`${where}: Pfad ist nicht absolut: ${abs}`)
  const normalized = path.normalize(abs)
  if (normalized !== abs) throw new Error(`${where}: Pfad ist nicht normalisiert: ${abs}`)
  if (!isInsideReadRoot(normalized)) {
    throw new Error(`${where}: Pfad liegt ausserhalb der erlaubten Wurzeln: ${abs}`)
  }
  for (const segment of normalized.split(path.sep)) {
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      throw new Error(`${where}: verbotenes Pfadsegment "${segment}": ${abs}`)
    }
  }
  const base = path.basename(normalized)
  if (FORBIDDEN_BASENAMES.has(base)) {
    throw new Error(`${where}: verbotener Dateiname "${base}": ${abs}`)
  }
  if (FORBIDDEN_EXTENSIONS.has(path.extname(normalized).toLowerCase())) {
    throw new Error(`${where}: verbotene Dateiendung: ${abs}`)
  }
}

function isInsideReadRoot(abs: string): boolean {
  return READ_ROOTS.some(root => abs === root || abs.startsWith(root + path.sep))
}

function compile(): ReadonlyMap<string, Entry> {
  const table = new Map<string, Entry>()

  const add = (projekt: string, datei: string, abs: string, where: string): void => {
    assertSafePath(abs, where)
    const key = tableKey(projekt, datei)
    if (table.has(key)) throw new Error(`${where}: doppelter Schlüssel ${projekt}/${datei}`)
    table.set(key, Object.freeze({ projekt, datei, abs }))
  }

  for (const [projekt, datei, abs] of FIXED) {
    add(projekt, datei, abs, `FIXED[${projekt}/${datei}]`)
  }
  for (const [key, root] of PROJECTS) {
    for (const datei of PROJECT_FILES) {
      add(key, datei, path.join(VAULT_ROOT, root, datei), `PROJECTS[${key}/${datei}]`)
    }
  }
  return table
}

const TABLE = compile()

// ---------- Schreib-Territorium ----------

// Prädikat statt Liste: schreibbar ist ausschliesslich, was das Roadmap-Muster
// unter "vault" trifft, plus der eine explizite Extra-Eintrag brain/ROADMAP-ARCHIV.md.
// Das Muster ist die Absicherung, kein Nebeneffekt: NOTES.md/LOCKS.md/CLAUDE.md
// matchen ROADMAP_RE strukturell nicht und können darum nie beschreibbar werden.
//
// NICHT dabei und nicht nachtragen ohne Operator-Beschluss:
//   NOTES.md  — Operator-Notizblock, nicht A1s Ablage. Zudem als einzige der
//               Steuerungsdateien NICHT git-getrackt (~/ceo/.gitignore) — dort
//               gäbe es kein Recovery-Netz nach einem Fehlschreiben.
//   LOCKS.md  — kategorisch. Locks sind der Schutz GEGEN Drift; wer sie schreiben
//               kann, schreibt im Zweifel seine eigene Leine um. Vorschlagen ja,
//               aussprechen nur der Operator.
//   Layer-Files, Projekt-MDs, .cockpit/ — anderes Territorium.
export function isWritable(projekt: string, datei: string): boolean {
  return (
    (projekt === 'vault' && isRoadmapName(datei)) ||
    (projekt === 'brain' && datei === 'ROADMAP-ARCHIV.md') ||
    // Büro-Fronten (Step 3): nur ROADMAP.md und ARCHIV.md einer Front. RAUM.md und
    // LOCKS.md matchen hier bewusst NICHT — sie bleiben für A1 lesend, wie NOTES/LOCKS
    // auf der vault-Wurzel. NOTES.md-Anhängen läuft über appendNotes, nicht hierüber.
    (FRONT_KEY_RE.test(projekt) &&
      (datei === FRONT_FILES.ROADMAP || datei === FRONT_FILES.ARCHIV))
  )
}

/**
 * Projektschlüssel-Klassen, die beschreibbare Dateien haben. `front-<name>` ist ein
 * Muster, kein fester Schlüssel — darum hier nur als Hinweis geführt. Die echte
 * Grenze ist isWritable/lookupWritable, nicht diese Liste (das Schema lockert sich
 * entsprechend auf z.string, wie auf der Leseseite seit Step 13).
 */
export const WRITABLE_PROJECT_KEYS: readonly string[] = Object.freeze(['vault', 'brain'])

/**
 * Ist (projekt, datei) eine freie material-Datei einer Front? (front-<name> + eine
 * nicht-kanonische GROSSBUCHSTABEN-.md). Material wird per `material` geschrieben und
 * per `patch` ohne section gepatcht; für Teil 7 muss read_vault_document ihren
 * Datei-Fingerprint ausgeben, damit patch einen `erwartet`-Wert bekommt. (Rein
 * schlüsselbasiert, kein fs — Existenz klärt readEntry.)
 */
export function isMaterialTarget(projekt: string, datei: string): boolean {
  return FRONT_KEY_RE.test(projekt) && PROJECT_MD_RE.test(datei) && !FRONT_CANON.has(datei)
}

/** Wie `lookup`, weist aber alles ab, was nicht im Schreib-Territorium liegt. */
export function lookupWritable(projekt: string, datei: string): Lookup {
  const found = lookup(projekt, datei)
  if (!found.ok) return found
  if (!isWritable(projekt, datei)) {
    return {
      ok: false,
      reason:
        `"${projekt}/${datei}" ist lesbar, aber nicht beschreibbar. Schreibbar sind: ` +
        `vault/ROADMAP-*.md (Muster ${ROADMAP_RE.source}), brain/ROADMAP-ARCHIV.md ` +
        'sowie einer Front (front-<name>) ihre ROADMAP.md und ARCHIV.md. ' +
        'RAUM.md, LOCKS.md und NOTES.md sind nicht über die Section-Tools beschreibbar.',
    }
  }
  return found
}

/** Feste Namensräume (vault/harness/brain) — nicht projekt-, sondern tabellenbasiert. */
const FIXED_NAMESPACES: ReadonlySet<string> = new Set(FIXED.map(f => f[0]))

/** Statische Projektschlüssel (feste Namensräume + PROJECTS), für Fehlermeldungen. */
const STATIC_PROJECT_KEYS: readonly string[] = Object.freeze([
  ...new Set([...FIXED.map(f => f[0]), ...PROJECTS.map(p => p[0])]),
])

/**
 * Löst einen Projekt-/Namensraum-Schlüssel auf seine Wurzel (relativ zu ~/ceo) auf
 * — statische Projekte aus PROJECTS, Demos aus DEMO_RE, Namensräume (vault/brain/
 * clients) aus NAMESPACE_ROOTS. `null` = kein bekannter Schlüssel. Kein fs-Zugriff:
 * Existenz klärt readEntry/statEntry (NOT_PRESENT), wie beim Roadmap-Weg.
 *
 * `vault`/`brain` haben zusätzlich FIXED-Zeilen und (vault) den Roadmap-Zweig; die
 * fängt lookup VOR diesem Aufruf ab. Hier landet nur, was dort nicht getroffen hat
 * — z. B. `vault/OPERATOR.md` oder eine neue `brain/<NAME>.md`. `harness` steht
 * NICHT in NAMESPACE_ROOTS: es bleibt auf die eine FIXED-Zeile begrenzt.
 */
function resolveProjectRoot(projekt: string): string | null {
  const staticRoot = PROJECT_ROOTS.get(projekt)
  if (staticRoot !== undefined) return staticRoot
  const m = DEMO_RE.exec(projekt)
  if (m) return path.join(DEMOS_DIR, m[1] as string)
  const f = FRONT_KEY_RE.exec(projekt)
  if (f) return path.join(BUERO_DIR, f[1] as string)
  const nsRoot = NAMESPACE_ROOTS.get(projekt)
  if (nsRoot !== undefined) return nsRoot
  return null
}

export const ENTRY_COUNT = TABLE.size

// ---------- Nachschlagen ----------

export type Lookup =
  | { readonly ok: true; readonly entry: Entry }
  | { readonly ok: false; readonly reason: string }

/**
 * Schlägt ein Schlüssel-Paar nach. Kein Fallback: was nicht in der Tabelle steht,
 * gibt es für diesen Server nicht.
 */
export function lookup(projekt: string, datei: string): Lookup {
  const entry = TABLE.get(tableKey(projekt, datei))
  if (entry) return { ok: true, entry }

  // Roadmap-Muster statt Tabellenzeile: kein fs-Zugriff hier, Existenz klärt
  // readEntry/statEntry — ein noch nicht angelegter Name ist NOT_PRESENT, kein
  // Lookup-Fehler.
  if (projekt === 'vault' && isRoadmapName(datei)) {
    const abs = path.join(VAULT_ROOT, datei)
    assertSafePath(abs, `lookup[vault/${datei}]`)
    return { ok: true, entry: Object.freeze({ projekt: 'vault', datei, abs }) }
  }

  // Projekt-Muster (statisch oder demo) × Datei-Muster. Beides Muster, kein
  // Tabellen-Freeze: ein neuer clients/_demos/<name> oder eine neue GROSSBUCHSTABEN-.md
  // ist ohne Allowlist-Edit erreichbar. Der Zugriffsschutz bleibt: strenger
  // <name>-Zeichensatz (DEMO_RE), Datei-Whitelist per Muster (isProjectFileName),
  // assertSafePath auf dem konstruierten Pfad, resolveChecked vor jedem Lesen.
  const root = resolveProjectRoot(projekt)
  if (root === null) {
    return {
      ok: false,
      reason:
        `Unbekanntes projekt "${projekt}". Statisch/Namensraum: ` +
        `${[...new Set([...STATIC_PROJECT_KEYS, ...NAMESPACE_ROOTS.keys()])].join(', ')}. ` +
        'Demos nach dem Muster demo-<name> (clients/_demos/<name>). ' +
        'list_vault_documents zeigt alle vorhandenen Schlüssel.',
    }
  }
  if (!isProjectFileName(datei)) {
    return {
      ok: false,
      reason:
        `Unbekannte datei "${datei}" für projekt "${projekt}". Erlaubt sind GROSSBUCHSTABEN-.md ` +
        `auf der Projektwurzel (Muster ${PROJECT_MD_RE.source}) sowie ${[...COCKPIT_FILES].join(', ')}.`,
    }
  }
  const abs = path.join(VAULT_ROOT, root, datei)
  assertSafePath(abs, `lookup[${projekt}/${datei}]`)
  return { ok: true, entry: Object.freeze({ projekt, datei, abs }) }
}

/** Alle statischen Einträge, optional auf ein Projekt gefiltert. Reihenfolge ist stabil. */
export function listEntries(projekt?: string): readonly Entry[] {
  const all = [...TABLE.values()]
  return projekt === undefined ? all : all.filter(e => e.projekt === projekt)
}

/** Baut einen Live-Eintrag und prüft seinen Pfad — für alles, was nicht aus der Tabelle kommt. */
function liveEntry(projekt: string, datei: string, root: string): Entry {
  const abs = path.join(VAULT_ROOT, root, datei)
  assertSafePath(abs, `listEntriesLive[${projekt}/${datei}]`)
  return Object.freeze({ projekt, datei, abs })
}

/**
 * Vorhandene GROSSBUCHSTABEN-.md eines Verzeichnisses (readdir, keine Rekursion).
 * Verzeichnisse werden ausgeschlossen — ein Ordner namens `FOO.md` ist kein
 * lesbarer Eintrag und würde in readEntry/grep_project einen Fehler werfen.
 * Symlinks bleiben drin: ihr Ziel prüft resolveChecked vor jedem Lesen. Fehlt das
 * Verzeichnis: leer.
 */
async function readMdNames(absRoot: string): Promise<string[]> {
  let dirents: import('node:fs').Dirent[]
  try {
    dirents = await readdir(absRoot, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  return dirents
    .filter(d => !d.isDirectory() && PROJECT_MD_RE.test(d.name))
    .map(d => d.name)
    .sort((a, b) => a.localeCompare(b))
}

/** Ergänzt eine Basisliste um die live vorhandenen ~/ceo/ROADMAP-*.md (readdir auf GENAU EIN Verzeichnis). */
async function withLiveRoadmaps(base: readonly Entry[]): Promise<Entry[]> {
  const baseKeys = new Set(base.map(e => tableKey(e.projekt, e.datei)))
  const extra: Entry[] = []
  for (const name of await readMdRoadmapNames()) {
    const key = tableKey('vault', name)
    if (baseKeys.has(key)) continue
    extra.push(liveEntry('vault', name, '.'))
  }
  extra.sort((a, b) => a.datei.localeCompare(b.datei))
  return [...base, ...extra]
}

async function readMdRoadmapNames(): Promise<string[]> {
  let dirents: import('node:fs').Dirent[]
  try {
    dirents = await readdir(VAULT_ROOT, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  return dirents.filter(d => !d.isDirectory() && isRoadmapName(d.name)).map(d => d.name)
}

/**
 * Alle sichtbaren Einträge eines DEMO-Projekts: die vorhandenen GROSSBUCHSTABEN-.md
 * (readdir) plus die drei .cockpit-Schlüssel (present/absent klärt statEntry im
 * mcp-Layer). Rein disk-getrieben — kein Kanon-Boden, weil Demos keinen festen
 * Dateisatz haben.
 */
async function demoProjectEntries(projekt: string, root: string): Promise<Entry[]> {
  const out: Entry[] = (await readMdNames(path.join(VAULT_ROOT, root))).map(n => liveEntry(projekt, n, root))
  for (const c of COCKPIT_FILES) out.push(liveEntry(projekt, c, root))
  return out
}

/** Extra-MDs eines statischen Projekts, die nicht schon im Kanon-Boden stehen. */
async function staticProjectExtras(projekt: string, root: string): Promise<Entry[]> {
  const canon = new Set<string>(PROJECT_FILES)
  const mds = await readMdNames(path.join(VAULT_ROOT, root))
  return mds.filter(n => !canon.has(n)).map(n => liveEntry(projekt, n, root))
}

/**
 * Alle über die 13b-Namensregel sichtbaren Einträge einer Namensraum-Wurzel
 * (vault/brain/clients), OHNE den bereits bekannten Boden `base` (FIXED-Zeilen,
 * vault-Roadmaps): (1) vorhandene GROSSBUCHSTABEN-.md per readdir, plus (2) der
 * NAMESPACE_FLOOR (`CLAUDE.md`), damit ein leerer Namensraum überhaupt im Listing
 * erscheint. Beides gegen `base` und gegeneinander dedupliziert. `liveEntry` prüft
 * jeden Pfad (assertSafePath) — dieselben fünf Schichten wie überall.
 */
async function namespaceEntries(projekt: string, root: string, base: readonly Entry[]): Promise<Entry[]> {
  const seen = new Set(base.map(e => e.datei))
  const out: Entry[] = []
  for (const name of await readMdNames(path.join(VAULT_ROOT, root))) {
    if (seen.has(name)) continue
    seen.add(name)
    out.push(liveEntry(projekt, name, root))
  }
  for (const name of NAMESPACE_FLOOR) {
    if (seen.has(name)) continue
    seen.add(name)
    out.push(liveEntry(projekt, name, root))
  }
  return out
}

/**
 * Alle Fronten: EIN readdir auf buero/, jeder passende Unterordner = eine Front
 * (Schlüssel front-<name>). Dieselbe Konstruktion wie listDemoProjects — der
 * Server enumeriert, der Client wählt. OHNE diese Zeile zählte der Alles-Zweig von
 * listEntriesLive zwar Roadmaps, statische Extras und Demos auf, aber nie die
 * Fronten — list_vault_documents lieferte keine einzige front-<name>-Zeile (Umbau 2a).
 */
async function listFrontProjects(): Promise<Array<{ key: string; root: string }>> {
  let dirents: import('node:fs').Dirent[]
  try {
    dirents = await readdir(path.join(VAULT_ROOT, BUERO_DIR), { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const out: Array<{ key: string; root: string }> = []
  for (const d of dirents) {
    if (!d.isDirectory()) continue
    if (!FRONT_NAME_RE.test(d.name)) continue
    out.push({ key: `front-${d.name}`, root: path.join(BUERO_DIR, d.name) })
  }
  out.sort((a, b) => a.key.localeCompare(b.key))
  return out
}

/** Sichtbare Einträge einer Front: die vorhandenen GROSSBUCHSTABEN-.md (readdir),
 *  keine .cockpit-Phantome (Fronten haben kein .cockpit-Konzept). */
async function frontProjectEntries(projekt: string, root: string): Promise<Entry[]> {
  return (await readMdNames(path.join(VAULT_ROOT, root))).map(n => liveEntry(projekt, n, root))
}

/** Alle Demo-Projekte: EIN readdir auf clients/_demos/, jeder passende Unterordner = ein Projekt. */
async function listDemoProjects(): Promise<Array<{ key: string; root: string }>> {
  let dirents: import('node:fs').Dirent[]
  try {
    dirents = await readdir(path.join(VAULT_ROOT, DEMOS_DIR), { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const out: Array<{ key: string; root: string }> = []
  for (const d of dirents) {
    if (!d.isDirectory()) continue
    if (!DEMO_NAME_RE.test(d.name)) continue // schliesst .cockpit/.DS_Store aus
    out.push({ key: `demo-${d.name}`, root: path.join(DEMOS_DIR, d.name) })
  }
  out.sort((a, b) => a.key.localeCompare(b.key))
  return out
}

/**
 * Wie `listEntries`, aber musterbasiert live ergänzt: vault-Roadmaps (readdir),
 * Extra-MDs statischer Projekte, und die Demo-Projekte komplett (readdir auf
 * clients/_demos/ und je Ordner ein readdir). Alles GENAU EIN Verzeichnis tief,
 * keine Rekursion, kein Pfad aus dem Request. So sieht list_vault_documents/
 * grep_project neue Ordner und neue GROSSBUCHSTABEN-.md, ohne dass die Tabelle sie
 * kennen muss.
 */
export async function listEntriesLive(projekt?: string): Promise<Entry[]> {
  if (projekt !== undefined) {
    // Namensraum mit Muster (vault/brain/clients, Step 13b): FIXED-Boden (soweit
    // vorhanden) + vault-Roadmaps + readdir-Extras der Wurzel, dedupliziert.
    if (NAMESPACE_ROOTS.has(projekt)) {
      const nsRoot = NAMESPACE_ROOTS.get(projekt) as string
      const fixedBase = FIXED_NAMESPACES.has(projekt) ? listEntries(projekt) : []
      const withRm = projekt === 'vault' ? await withLiveRoadmaps(fixedBase) : [...fixedBase]
      return [...withRm, ...(await namespaceEntries(projekt, nsRoot, withRm))]
    }
    // harness bleibt reines FIXED (keine Muster-Erweiterung, s. NAMESPACE_ROOTS).
    if (FIXED_NAMESPACES.has(projekt)) {
      return [...listEntries(projekt)]
    }
    const root = resolveProjectRoot(projekt)
    if (root === null) return [] // unbekannt → leer; lookup liefert die Fehlermeldung
    // Statisch: Kanon-Boden (present+absent) + vorhandene Extra-MDs. Demo: nur Vorhandenes.
    if (PROJECT_ROOTS.has(projekt)) {
      return [...listEntries(projekt), ...(await staticProjectExtras(projekt, root))]
    }
    // Fronten haben kein .cockpit-Konzept: nur die vorhandenen GROSSBUCHSTABEN-.md
    // (RAUM/LOCKS/ROADMAP/ARCHIV), keine drei Phantom-.cockpit-Zeilen wie bei Demos.
    if (FRONT_KEY_RE.test(projekt)) {
      return frontProjectEntries(projekt, root)
    }
    return demoProjectEntries(projekt, root)
  }

  // Alles: Tabelle (FIXED + statics×Kanon) + vault-Roadmaps + statische Extras +
  // Namensraum-Extras (vault-Wurzel OPERATOR.md, brain-/clients-MDs, Step 13b) + Demos.
  let out = await withLiveRoadmaps(listEntries())
  for (const [key, root] of PROJECTS) {
    out = [...out, ...(await staticProjectExtras(key, root))]
  }
  for (const [ns, nsRoot] of NAMESPACE_ROOTS) {
    const base = out.filter(e => e.projekt === ns)
    out = [...out, ...(await namespaceEntries(ns, nsRoot, base))]
  }
  for (const demo of await listDemoProjects()) {
    out = [...out, ...(await demoProjectEntries(demo.key, demo.root))]
  }
  // Fronten (Umbau 2a): dieselbe Behandlung wie Demos — ein readdir auf buero/,
  // je Front ein readdir auf ihre Wurzel. Erst damit erscheint front-<name> im Listing.
  for (const front of await listFrontProjects()) {
    out = [...out, ...(await frontProjectEntries(front.key, front.root))]
  }
  return out
}

// ---------- Lesen ----------

export interface FileState {
  readonly present: boolean
  readonly bytes: number | null
  readonly mtime: string | null
}

export type ReadResult =
  | { readonly status: 'ok'; readonly text: string; readonly bytes: number; readonly mtime: string; readonly truncated: boolean }
  | { readonly status: 'not_present' }

/**
 * Zweite Verteidigungslinie: der Pfad steht zwar schon fest, aber ein Symlink
 * könnte seit dem Boot aus den Wurzeln herausführen. Also vor jedem Lesen den
 * aufgelösten Realpfad prüfen.
 *
 * Seit Step 13 ist die Lesemenge musterbasiert und disk-getrieben (readdir auf
 * clients/_demos/ und Projektwurzeln) statt operator-kuratierte Literale. Damit
 * wird ein Symlink relevant, der INNERHALB der Wurzeln auf eine ausgeschlossene
 * Datei zeigt: `foo/SECRET.md → ~/ceo/vault-mcp/.env` liegt in einer Wurzel und
 * trifft kein verbotenes Segment. Deshalb hier zusätzlich Basename und Endung des
 * REALpfads gegen dieselben Ausschlusslisten wie assertSafePath — erst damit gilt
 * die „doppelt ausgeschlossen"-Zusage (.env/settings.json/*.jsonl) auch für die
 * live enumerierten Einträge, nicht nur für die Boot-Tabelle.
 */
async function resolveChecked(entry: Entry): Promise<string | null> {
  let real: string
  try {
    real = await realpath(entry.abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  if (!isInsideReadRoot(real)) {
    throw new Error(
      `${entry.projekt}/${entry.datei}: aufgelöster Pfad liegt ausserhalb der erlaubten Wurzeln.`,
    )
  }
  for (const segment of real.split(path.sep)) {
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      throw new Error(`${entry.projekt}/${entry.datei}: aufgelöster Pfad trifft "${segment}".`)
    }
  }
  const realBase = path.basename(real)
  if (FORBIDDEN_BASENAMES.has(realBase)) {
    throw new Error(`${entry.projekt}/${entry.datei}: aufgelöster Pfad trifft verbotenen Dateinamen "${realBase}".`)
  }
  if (FORBIDDEN_EXTENSIONS.has(path.extname(real).toLowerCase())) {
    throw new Error(`${entry.projekt}/${entry.datei}: aufgelöster Pfad trifft verbotene Dateiendung.`)
  }
  return real
}

/** Existenz + Grösse + mtime, ohne den Inhalt zu lesen. */
export async function statEntry(entry: Entry): Promise<FileState> {
  const real = await resolveChecked(entry)
  if (real === null) return { present: false, bytes: null, mtime: null }
  const info = await stat(real)
  if (!info.isFile()) return { present: false, bytes: null, mtime: null }
  return {
    present: true,
    bytes: info.size,
    mtime: info.mtime.toISOString(),
  }
}

/** Liest den Inhalt. Nicht vorhanden ist ein Zustand, kein Fehler. */
export async function readEntry(entry: Entry): Promise<ReadResult> {
  const real = await resolveChecked(entry)
  if (real === null) return { status: 'not_present' }

  const info = await stat(real)
  if (!info.isFile()) {
    throw new Error(
      `${entry.projekt}/${entry.datei}: Ziel ist keine reguläre Datei — Tabelleneintrag prüfen.`,
    )
  }

  const raw = await readFile(real)
  const truncated = raw.byteLength > MAX_BYTES
  const slice = truncated ? raw.subarray(0, MAX_BYTES) : raw
  const text = slice.toString('utf8')

  return {
    status: 'ok',
    text: truncated ? `${text}\n\n[... abgeschnitten bei ${MAX_BYTES} Bytes ...]` : text,
    bytes: raw.byteLength,
    mtime: info.mtime.toISOString(),
    truncated,
  }
}

// ---------- Schreiben ----------

// Ein Schreibvorgang ist read-modify-write. Zwei gleichzeitige Tool-Calls auf
// dieselbe Datei würden sonst einander überschreiben (lost update), obwohl beide
// ihren Optimistic Lock bestanden haben. Also je Datei serialisieren.
const writeChains = new Map<string, Promise<unknown>>()

function withFileLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = writeChains.get(key) ?? Promise.resolve()
  const next = previous.then(task, task) // läuft, egal wie der Vorgänger endete
  writeChains.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

export interface MutationPlan<T> {
  /** Der vollständige neue Dateiinhalt, oder null für „nicht schreiben". */
  readonly write: string | null
  /** Was der Aufrufer zurückbekommt — auch im Nicht-Schreiben-Fall. */
  readonly result: T
}

/**
 * Liest, lässt den Aufrufer entscheiden, schreibt gegebenenfalls — alles unter
 * einer Sperre je Datei.
 *
 * Geschrieben wird über eine temporäre Datei daneben plus `rename`. Das ist auf
 * demselben Dateisystem atomar: entweder steht der alte Inhalt oder der neue, nie
 * ein halber. Ein Absturz mitten im Schreiben kann eine Roadmap nicht kürzen.
 */
export async function mutateEntry<T>(
  entry: Entry,
  plan: (currentText: string) => MutationPlan<T>,
): Promise<T> {
  if (!isWritable(entry.projekt, entry.datei)) {
    // Zweite Schicht: selbst wenn ein Aufrufer den Lookup umgeht.
    throw new Error(`${entry.projekt}/${entry.datei} liegt nicht im Schreib-Territorium.`)
  }

  return withFileLock(entry.abs, async () => {
    const real = await resolveChecked(entry)
    if (real === null) {
      throw new Error(`${entry.projekt}/${entry.datei}: Datei existiert nicht — Anlegen ist nicht vorgesehen.`)
    }
    const info = await stat(real)
    if (!info.isFile()) {
      throw new Error(`${entry.projekt}/${entry.datei}: Ziel ist keine reguläre Datei.`)
    }
    const raw = await readFile(real)
    if (raw.byteLength > MAX_BYTES) {
      throw new Error(
        `${entry.projekt}/${entry.datei} ist grösser als ${MAX_BYTES} Bytes — hier wird nicht geschrieben, ` +
          'weil nur ein abgeschnittener Stand vorläge.',
      )
    }

    const outcome = plan(raw.toString('utf8'))
    if (outcome.write === null) return outcome.result

    const next = Buffer.from(outcome.write, 'utf8')
    if (next.byteLength > MAX_BYTES) {
      throw new Error(`Ergebnis wäre grösser als ${MAX_BYTES} Bytes — abgebrochen, nichts geschrieben.`)
    }

    const temp = `${real}.vault-mcp.tmp`
    try {
      await writeFile(temp, next, { mode: info.mode & 0o777 })
      await rename(temp, real)
    } catch (err) {
      await unlink(temp).catch(() => undefined)
      throw err
    }

    // Auf stderr, nicht stdout: unter dem stdio-Transport ist stdout der
    // JSON-RPC-Kanal, ein Log dorthin würde den Stream zerschneiden. Für den
    // HTTP-Pfad ist stderr gleichwertig.
    console.error(
      `[vault-mcp] SCHREIBVORGANG ${entry.projekt}/${entry.datei}: ` +
        `${raw.byteLength} → ${next.byteLength} Bytes.`,
    )
    return outcome.result
  })
}

// ---------- Anlegen (nur Roadmaps, nur Vorlage, nie überschreiben) ----------

export type CreateResult =
  | { readonly ok: true; readonly abs: string }
  | { readonly ok: false; readonly reason: string }

/**
 * Legt eine neue `~/ceo/ROADMAP-<SUFFIX>.md` aus einer festen Fünf-H2-Vorlage an.
 * `wx` (O_EXCL) macht Überschreiben strukturell unmöglich — existiert die Datei,
 * bricht der Schreibversuch mit EEXIST ab, bevor irgendetwas berührt wird. Nur
 * "vault" (VAULT_ROOT); "brain" bekommt keine neuen Dateien über dieses Tool.
 */
export async function createRoadmap(datei: string): Promise<CreateResult> {
  if (!isRoadmapName(datei)) {
    return { ok: false, reason: `Name muss dem Muster ${ROADMAP_RE.source} entsprechen.` }
  }
  if (RESERVED_ROADMAP_NAMES.has(datei)) {
    return {
      ok: false,
      reason:
        `Der Name ${datei} ist für brain/${datei} reserviert und wird nicht als vault-Roadmap ` +
        'angelegt.',
    }
  }
  const abs = path.join(VAULT_ROOT, datei)
  assertSafePath(abs, 'createRoadmap')

  const suffix = datei.slice('ROADMAP-'.length, -'.md'.length)
  const template =
    `# ROADMAP — ${suffix}\n\n` +
    '## ZIEL\n\n' +
    'STATUS: AKTIV\n\n' +
    '## NÄCHSTE STEPS\n\n' +
    '## ENTSCHIEDEN\n\n' +
    '## VERWORFEN — nicht wieder aufmachen\n\n' +
    '## OFFEN\n'

  return withFileLock(abs, async (): Promise<CreateResult> => {
    try {
      await writeFile(abs, template, { flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return { ok: false, reason: 'Existiert bereits — wird nie überschrieben.' }
      }
      throw err
    }
    console.error(`[vault-mcp] ANGELEGT vault/${datei}: ${Buffer.byteLength(template, 'utf8')} Bytes.`)
    return { ok: true, abs }
  })
}

// ---------- NOTES.md anhängen (Step 3) ----------
//
// NOTES.md ist der Operator-Scratchpad an der Vault-Wurzel: gitignored (kein Git-
// Netz) und vom Operator regelmässig gelöscht. Darum ein eigener, schmaler
// Schreibpfad statt des Section-Territoriums (isWritable): nur ANHÄNGEN ans
// Dateiende, kein replace, kein delete, keine H2-Logik. Fehlt die Datei, wird sie
// angelegt (Operator-Entscheid) — deshalb toleriert dieser Pfad ENOENT, anders als
// mutateEntry. Der Pfad ist fix (VAULT_ROOT/NOTES.md), kommt nie aus dem Request.
export async function appendNotes(block: string): Promise<CreateResult> {
  // Einzeilig (Operator-Entscheid ROADMAP-UMBAU 16.09.): NOTES.md ist ein Log, eine
  // Zeile je Eintrag. Alle Zeilenumbrüche und Whitespace-Läufe werden zu einem
  // Leerzeichen kollabiert. Die 4-Feld-Konvention (Datum · Front · was · wer) wird
  // NICHT hart geparst — bewusst, das wäre zu brittle.
  const clean = block.replace(/\s+/g, ' ').trim()
  if (clean === '') {
    return { ok: false, reason: 'Der Block ist leer — nichts anzuhängen.' }
  }
  // NOTES.md ist ein FIXED-Eintrag (vault/NOTES.md) — Pfad aus der Tabelle, nie
  // aus dem Request. So läuft appendNotes durch dieselbe assertSafePath-geprüfte
  // Zeile wie jeder Lesezugriff.
  const found = lookup('vault', 'NOTES.md')
  if (!found.ok) return { ok: false, reason: found.reason }
  const entry = found.entry
  const abs = entry.abs

  return withFileLock(abs, async (): Promise<CreateResult> => {
    // Zweite Verteidigungslinie (wie statEntry/readEntry/mutateEntry): Realpfad vor
    // dem Schreiben prüfen — fängt einen nach dem Boot untergeschobenen Symlink ab.
    // null = Datei fehlt (ENOENT) → anlegen an der Tabellen-Zeile abs. Zeigt ein
    // vorhandener Symlink aus den Wurzeln heraus, wirft resolveChecked und es wird
    // nichts geschrieben.
    const real = await resolveChecked(entry)
    const target = real ?? abs

    let current = ''
    let mode = 0o644
    if (real !== null) {
      const info = await stat(real)
      if (!info.isFile()) {
        return { ok: false, reason: 'NOTES.md ist keine reguläre Datei.' }
      }
      if (info.size > MAX_BYTES) {
        return { ok: false, reason: `NOTES.md ist grösser als ${MAX_BYTES} Bytes — hier wird nicht angehängt.` }
      }
      mode = info.mode & 0o777
      current = (await readFile(real)).toString('utf8')
    }

    // Eine Zeile je Eintrag, direkt untereinander (Log-Stil, kein Leerzeilen-Abstand).
    const base = current.replace(/\n+$/, '')
    const next = Buffer.from(base === '' ? `${clean}\n` : `${base}\n${clean}\n`, 'utf8')
    if (next.byteLength > MAX_BYTES) {
      return { ok: false, reason: `Ergebnis wäre grösser als ${MAX_BYTES} Bytes — abgebrochen, nichts geschrieben.` }
    }

    const temp = `${target}.vault-mcp.tmp`
    try {
      await writeFile(temp, next, { mode })
      await rename(temp, target)
    } catch (err) {
      await unlink(temp).catch(() => undefined)
      throw err
    }
    console.error(
      `[vault-mcp] NOTES-ANHANG: ${Buffer.byteLength(current, 'utf8')} → ${next.byteLength} Bytes` +
        (current === '' ? ' (neu angelegt).' : '.'),
    )
    return { ok: true, abs }
  })
}

// ---------- vorschlag: RAUM/LOCKS einer Front vorschlagen (Umbau 2a) ----------
//
// RAUM.md und LOCKS.md einer Front sind für A1 lesend (wie LOCKS/NOTES auf der
// Vault-Wurzel). Ein Vorschlag landet NIE auf der Livedatei, sondern auf
// buero/<front>/<stem>.vorschlag.md — eine Datei, die PROJECT_MD_RE bewusst NICHT
// trifft (der Punkt vor "vorschlag"), also über read_vault_document unsichtbar ist
// und nur über betreten zurückkommt. Der Operator kanonisiert sie von Hand in die
// Livedatei. Die Sperre sitzt im Server (VORSCHLAG_SOURCES + fester Suffix), nicht
// in einer Zusage des Aufrufers.
//
// `erwartet` ist derselbe Optimistic Lock wie replace_vault_section, nur gegen den
// Ist-Inhalt der .vorschlag.md (leer, wenn es noch keine gibt). Bei Abweichung wird
// nichts geschrieben und der Ist-Inhalt zurückgegeben — A1s einziger Weg, auf einen
// fremd geänderten Vorschlag aufzusetzen, weil die Datei sonst unlesbar ist.
export type VorschlagResult =
  | { readonly ok: true; readonly abs: string }
  | { readonly ok: false; readonly reason: string; readonly current?: string }

export async function writeVorschlag(
  front: string,
  datei: string,
  neu: string,
  erwartet: string,
): Promise<VorschlagResult> {
  if (!FRONT_NAME_RE.test(front)) {
    return { ok: false, reason: `Ungültiger Front-Name "${front}". Erlaubt: ${FRONT_NAME_RE.source} (ein Segment, klein).` }
  }
  if (!VORSCHLAG_SOURCES.has(datei)) {
    return {
      ok: false,
      reason: `vorschlag schreibt nur Vorschläge zu ${[...VORSCHLAG_SOURCES].join(' / ')} (als .vorschlag.md). "${datei}" ist keine davon.`,
    }
  }
  const neuClean = canonical(neu)
  if (neuClean === '') return { ok: false, reason: 'Der Vorschlag ist leer — nichts zu schreiben.' }

  const target = vorschlagName(datei)
  const abs = path.join(VAULT_ROOT, BUERO_DIR, front, target)
  assertSafePath(abs, `writeVorschlag[${front}/${target}]`)

  return withFileLock(abs, async (): Promise<VorschlagResult> => {
    // Front-Ordner muss existieren (front_anlegen legt ihn an). Sonst klare Meldung
    // statt eines rohen ENOENT aus dem writeFile.
    const dir = path.join(VAULT_ROOT, BUERO_DIR, front)
    try {
      const d = await stat(dir)
      if (!d.isDirectory()) return { ok: false, reason: `buero/${front}/ ist kein Verzeichnis.` }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, reason: `buero/${front}/ existiert nicht — zuerst front_anlegen.` }
      }
      throw err
    }

    // Realpfad-Guard wie appendNotes: null = fehlt (ENOENT) → anlegen.
    let real: string | null
    try {
      real = await realpath(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') real = null
      else throw err
    }
    if (real !== null && !isInsideReadRoot(real)) {
      throw new Error(`${front}/${target}: aufgelöster Pfad liegt ausserhalb der erlaubten Wurzeln.`)
    }
    const targetPath = real ?? abs

    let current = ''
    let mode = 0o644
    if (real !== null) {
      const info = await stat(real)
      if (!info.isFile()) return { ok: false, reason: `${target} ist keine reguläre Datei.` }
      if (info.size > MAX_BYTES) return { ok: false, reason: `${target} ist grösser als ${MAX_BYTES} Bytes.` }
      mode = info.mode & 0o777
      current = (await readFile(real)).toString('utf8')
    }

    // Umbau 2b, Teil 7: `erwartet` ist der Fingerprint (16 Hex) der .vorschlag.md,
    // nicht mehr der Volltext. betreten liefert ihn je offener .vorschlag.md mit.
    if (normalizeFingerprint(erwartet) !== fingerprint(current)) {
      return {
        ok: false,
        reason:
          `Der Vorschlag ${target} hat sich geändert oder der Fingerprint stimmt nicht — ` +
          `\`erwartet\` muss der 16-Hex-Fingerprint sein (betreten zeigt ihn), nicht der Volltext. ` +
          `NICHTS geschrieben. Aktueller Fingerprint (${fingerprint(current)}) und Inhalt stehen unten.`,
        current,
      }
    }

    const next = Buffer.from(neuClean.endsWith('\n') ? neuClean : `${neuClean}\n`, 'utf8')
    if (next.byteLength > MAX_BYTES) {
      return { ok: false, reason: `Ergebnis wäre grösser als ${MAX_BYTES} Bytes — abgebrochen, nichts geschrieben.` }
    }

    const temp = `${targetPath}.vault-mcp.tmp`
    try {
      await writeFile(temp, next, { mode })
      await rename(temp, targetPath)
    } catch (err) {
      await unlink(temp).catch(() => undefined)
      throw err
    }
    console.error(
      `[vault-mcp] VORSCHLAG ${front}/${target}: ${Buffer.byteLength(current, 'utf8')} → ${next.byteLength} Bytes.`,
    )
    return { ok: true, abs: targetPath }
  })
}

// ---------- front_anlegen: eine neue Front anlegen (Umbau 2a) ----------
//
// Legt buero/<name>/ an plus die vier Startdateien. Live sind nur ROADMAP.md (mit
// leerer Section JETZT) und ARCHIV.md (mit Section ARCHIV); RAUM.md und LOCKS.md
// entstehen NICHT als Livedatei — nur als .vorschlag.md, die der Operator
// kanonisiert. Jede Datei mit wx/O_EXCL: eine bestehende Front wird nie umgebaut.
export type CreateFrontResult =
  | { readonly ok: true; readonly abs: string; readonly files: readonly string[] }
  | { readonly ok: false; readonly reason: string }

export async function createFront(name: string): Promise<CreateFrontResult> {
  if (!FRONT_NAME_RE.test(name)) {
    return { ok: false, reason: `Name muss dem Muster ${FRONT_NAME_RE.source} entsprechen (ein Segment, klein).` }
  }
  const root = path.join(VAULT_ROOT, BUERO_DIR, name)
  assertSafePath(root, `createFront[${name}]`)

  try {
    await mkdir(root, { recursive: false })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST') {
      return { ok: false, reason: `buero/${name}/ existiert bereits — front_anlegen baut keine bestehende Front um.` }
    }
    if (code === 'ENOENT') return { ok: false, reason: 'buero/ existiert nicht.' }
    throw err
  }

  // ARCHIV.md trägt dieselbe Form wie der Bestand-Nachzug (Umbau 2a): H1 + Section
  // ARCHIV, damit section "ARCHIV" über alle Fronten der eine Schlüssel ist.
  const files: ReadonlyArray<readonly [string, string]> = [
    [FRONT_FILES.ROADMAP, `# ROADMAP — ${name}\n\n## JETZT\n`],
    [FRONT_FILES.ARCHIV, `# ARCHIV — ${name}\n\n## ARCHIV\n`],
    [
      vorschlagName(FRONT_FILES.RAUM),
      `---\nwerkstatt: keine\n---\n\n# RAUM — ${name}\n\n(Vorschlag — der Operator kanonisiert diese Datei nach RAUM.md.)\n`,
    ],
    [
      vorschlagName(FRONT_FILES.LOCKS),
      `# LOCKS — ${name}\n\n(Vorschlag — Locks spricht der Operator aus, nicht A1.)\n`,
    ],
  ]

  for (const [datei, content] of files) {
    const abs = path.join(root, datei)
    assertSafePath(abs, `createFront[${name}/${datei}]`)
    await writeFile(abs, content, { flag: 'wx' })
  }
  console.error(`[vault-mcp] FRONT ANGELEGT buero/${name}/ (${files.length} Dateien).`)
  return { ok: true, abs: root, files: files.map(f => f[0]) }
}

// ---------- material: freie Büro-Dokumente (Umbau 2a) ----------
//
// A1 darf unter buero/<front>/ eigene GROSSBUCHSTABEN-.md anlegen und ändern
// (MENU.md, SKRIPT.md, STRATEGIE.md …) — direkt, ohne Vorschlagsweg, kein Lock,
// keine Vorlage. Die vier kanonischen Front-Dateien sind ausgenommen (FRONT_CANON),
// sie laufen über ihre eigenen Wege. GROSSBUCHSTABEN-.md ist Pflicht, sonst wäre die
// Datei für die Leseseite (PROJECT_MD_RE) unsichtbar. Einziger Schreiber heisst nicht
// fehlerfreier Schreiber: material gibt alte und neue Grösse zurück, damit ein
// Schrumpfen im Antworttext sichtbar wird (Patch-Weg kommt in 2b).
export type MaterialResult =
  | { readonly ok: true; readonly abs: string; readonly oldBytes: number; readonly newBytes: number; readonly created: boolean }
  | { readonly ok: false; readonly reason: string }

export async function writeMaterial(front: string, datei: string, inhalt: string): Promise<MaterialResult> {
  if (!FRONT_NAME_RE.test(front)) {
    return { ok: false, reason: `Ungültiger Front-Name "${front}". Erlaubt: ${FRONT_NAME_RE.source} (ein Segment, klein).` }
  }
  if (!PROJECT_MD_RE.test(datei)) {
    return {
      ok: false,
      reason: `datei muss GROSSBUCHSTABEN-.md sein (Muster ${PROJECT_MD_RE.source}) — sonst ist sie für die Leseseite unsichtbar.`,
    }
  }
  if (FRONT_CANON.has(datei)) {
    return {
      ok: false,
      reason:
        `${datei} ist eine kanonische Front-Datei und läuft über ihren eigenen Weg ` +
        '(RAUM/LOCKS via vorschlag, ROADMAP/ARCHIV via append/replace_vault_section). ' +
        'material schreibt nur freie Dokumente.',
    }
  }
  if (inhalt.trim() === '') {
    return { ok: false, reason: 'Inhalt leer — material schreibt keinen leeren Inhalt (Leeren wäre Löschen).' }
  }

  const root = path.join(VAULT_ROOT, BUERO_DIR, front)
  const abs = path.join(root, datei)
  assertSafePath(abs, `writeMaterial[${front}/${datei}]`)

  return withFileLock(abs, async (): Promise<MaterialResult> => {
    try {
      const d = await stat(root)
      if (!d.isDirectory()) return { ok: false, reason: `buero/${front}/ ist kein Verzeichnis.` }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, reason: `buero/${front}/ existiert nicht — zuerst front_anlegen.` }
      }
      throw err
    }

    let real: string | null
    try {
      real = await realpath(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') real = null
      else throw err
    }
    if (real !== null && !isInsideReadRoot(real)) {
      throw new Error(`${front}/${datei}: aufgelöster Pfad liegt ausserhalb der erlaubten Wurzeln.`)
    }
    const targetPath = real ?? abs

    let oldBytes = 0
    let mode = 0o644
    const created = real === null
    if (real !== null) {
      const info = await stat(real)
      if (!info.isFile()) return { ok: false, reason: `${datei} ist keine reguläre Datei.` }
      oldBytes = info.size
      mode = info.mode & 0o777
    }

    const next = Buffer.from(inhalt.endsWith('\n') ? inhalt : `${inhalt}\n`, 'utf8')
    if (next.byteLength > MAX_BYTES) {
      return { ok: false, reason: `Ergebnis wäre grösser als ${MAX_BYTES} Bytes — abgebrochen, nichts geschrieben.` }
    }

    const temp = `${targetPath}.vault-mcp.tmp`
    try {
      await writeFile(temp, next, { mode })
      await rename(temp, targetPath)
    } catch (err) {
      await unlink(temp).catch(() => undefined)
      throw err
    }
    console.error(
      `[vault-mcp] MATERIAL ${front}/${datei}: ${oldBytes} → ${next.byteLength} Bytes${created ? ' (neu)' : ''}.`,
    )
    return { ok: true, abs: targetPath, oldBytes, newBytes: next.byteLength, created }
  })
}

// ---------- patch material: ein Vorkommen in einer freien Datei (Umbau 2b, Teil 8) ----------
//
// Wie writeMaterial, aber chirurgisch: ersetzt GENAU EIN Vorkommen von `alt`. Datei
// muss existieren (material legt an, patch ändert nur Vorhandenes). Lock aus Teil 7
// gilt zusätzlich (Fingerprint der ganzen Datei). Rohtext-Suche, `neu` als Funktion
// eingesetzt (keine $-Deutung). Byte-faithful: kein erzwungenes Trailing-Newline.
export type PatchMaterialResult =
  | { readonly ok: true; readonly abs: string; readonly oldBytes: number; readonly newBytes: number; readonly newFingerprint: string }
  | { readonly ok: false; readonly reason: string; readonly count?: number }

export async function patchMaterial(
  front: string,
  datei: string,
  erwartet: string,
  alt: string,
  neu: string,
): Promise<PatchMaterialResult> {
  if (!FRONT_NAME_RE.test(front)) {
    return { ok: false, reason: `Ungültiger Front-Name "${front}". Erlaubt: ${FRONT_NAME_RE.source}.` }
  }
  if (!PROJECT_MD_RE.test(datei)) {
    return { ok: false, reason: `datei muss GROSSBUCHSTABEN-.md sein (Muster ${PROJECT_MD_RE.source}).` }
  }
  if (FRONT_CANON.has(datei)) {
    return {
      ok: false,
      reason: `${datei} ist eine kanonische Front-Datei — patch über material ist nur für freie Dokumente. ` +
        'ROADMAP/ARCHIV patcht man per patch mit section; RAUM/LOCKS laufen über vorschlag.',
    }
  }
  if (alt === '') return { ok: false, reason: '`alt` ist leer — nichts zu suchen.' }

  const abs = path.join(VAULT_ROOT, BUERO_DIR, front, datei)
  assertSafePath(abs, `patchMaterial[${front}/${datei}]`)

  return withFileLock(abs, async (): Promise<PatchMaterialResult> => {
    let real: string | null
    try {
      real = await realpath(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') real = null
      else throw err
    }
    if (real === null) {
      return { ok: false, reason: `${front}/${datei} existiert nicht — material legt an, patch ändert nur Vorhandenes.` }
    }
    if (!isInsideReadRoot(real)) {
      throw new Error(`${front}/${datei}: aufgelöster Pfad liegt ausserhalb der erlaubten Wurzeln.`)
    }
    const info = await stat(real)
    if (!info.isFile()) return { ok: false, reason: `${datei} ist keine reguläre Datei.` }
    if (info.size > MAX_BYTES) return { ok: false, reason: `${datei} ist grösser als ${MAX_BYTES} Bytes.` }
    const current = (await readFile(real)).toString('utf8')

    if (normalizeFingerprint(erwartet) !== fingerprint(current)) {
      // (2c) kein Volltext zurück — nur Fingerprint + Fall.
      return {
        ok: false,
        reason:
          `FINGERPRINT-ABWEICHUNG in ${datei}: \`erwartet\` passt nicht auf den Ist. NICHTS geschrieben. ` +
          `Aktueller Fingerprint: ${fingerprint(current)} — damit erneut lesen/patchen.`,
      }
    }
    const count = current.split(alt).length - 1
    if (count !== 1) {
      return {
        ok: false,
        reason:
          count === 0
            ? `KEIN TREFFER: der Teilstring kommt in ${datei} nicht vor — nichts geschrieben.`
            : `MEHRDEUTIG: der Teilstring kommt in ${datei} ${count}-mal vor — nichts geschrieben.`,
        count,
      }
    }

    const newContent = current.replace(alt, () => neu)
    const next = Buffer.from(newContent, 'utf8')
    if (next.byteLength > MAX_BYTES) {
      return { ok: false, reason: `Ergebnis wäre grösser als ${MAX_BYTES} Bytes — abgebrochen.` }
    }
    const mode = info.mode & 0o777
    const temp = `${real}.vault-mcp.tmp`
    try {
      await writeFile(temp, next, { mode })
      await rename(temp, real)
    } catch (err) {
      await unlink(temp).catch(() => undefined)
      throw err
    }
    console.error(`[vault-mcp] PATCH ${front}/${datei}: ${info.size} → ${next.byteLength} Bytes (1 Vorkommen).`)
    // (2c) Datei-Fingerprint des neuen Inhalts mitgeben.
    return { ok: true, abs: real, oldBytes: info.size, newBytes: next.byteLength, newFingerprint: fingerprint(newContent) }
  })
}

// ---------- Backup-Loch: HEAD vs origin, NUR aus Refs, ohne Netz (Umbau 2b, Teil 11) ----------
//
// Bewusste, schmale .git-Ausnahme: FORBIDDEN_SEGMENTS sperrt `.git` für den
// request-getriebenen Lesepfad — HIER wird nicht aus einem Request gelesen, sondern
// aus festen Dateien unter ~/ceo/.git. Nur REFS (40-Hex-SHAs), nie Objektinhalt.
// KEIN child_process, KEIN fetch: ein Netzaufruf würde bei DNS-Ausfall (seit 25.09.)
// jeden betreten-Call hängen lassen. Gelesen werden höchstens .git/HEAD,
// .git/refs/heads/<b>, .git/refs/remotes/origin/<b> und .git/packed-refs.
const GIT_DIR = path.join(VAULT_ROOT, '.git')

async function readGitRef(refPath: string): Promise<string | null> {
  // 1) loses Ref
  try {
    const loose = (await readFile(path.join(GIT_DIR, refPath), 'utf8')).trim()
    if (/^[0-9a-f]{40}$/i.test(loose)) return loose.toLowerCase()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  // 2) packed-refs
  try {
    const packed = await readFile(path.join(GIT_DIR, 'packed-refs'), 'utf8')
    for (const line of packed.split('\n')) {
      if (line === '' || line.startsWith('#') || line.startsWith('^')) continue
      const sp = line.indexOf(' ')
      if (sp < 0) continue
      if (line.slice(sp + 1).trim() === refPath) {
        const sha = line.slice(0, sp).trim()
        if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase()
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  return null
}

export interface PushState {
  readonly pending: boolean
  readonly detail: string | null
}

/** true, wenn der lokale Branch-Ref vom origin-Tracking-Ref abweicht (ungepushte Commits).
 *  Lässt sich etwas nicht feststellen (detached HEAD, origin-Ref fehlt), ist pending=false —
 *  lieber keine Zeile als ein Fehlalarm. */
export async function gitPushPending(): Promise<PushState> {
  let headRef: string
  try {
    const head = (await readFile(path.join(GIT_DIR, 'HEAD'), 'utf8')).trim()
    const m = /^ref:\s*(refs\/[^\s]+)$/.exec(head)
    if (!m) return { pending: false, detail: null } // detached HEAD → nichts behaupten
    headRef = m[1] as string
  } catch {
    return { pending: false, detail: null }
  }
  const branch = headRef.replace(/^refs\/heads\//, '')
  const local = await readGitRef(headRef)
  const origin = await readGitRef(`refs/remotes/origin/${branch}`)
  if (local === null || origin === null) return { pending: false, detail: null }
  if (local === origin) return { pending: false, detail: null }
  return {
    pending: true,
    detail: `lokaler ${branch} (${local.slice(0, 7)}) ≠ origin/${branch} (${origin.slice(0, 7)}) — ungepushte Commits, Push prüfen.`,
  }
}

// ---------- betreten(): eine Front als ein Aggregat lesen (Step 3) ----------

/** Auflösung des werkstatt-Feldes aus dem RAUM.md-Frontmatter. */
export type Werkstatt =
  | { readonly status: 'missing' } // Feld fehlt → betreten meldet FEHLT
  | { readonly status: 'none' } // werkstatt: keine
  | { readonly status: 'keys'; readonly items: ReadonlyArray<WerkstattItem> }

export interface WerkstattItem {
  readonly key: string
  /** Aufgelöste Repo-MDs (GROSSBUCHSTABEN-.md der Werkstatt-Wurzel) mit Grösse; null = Schlüssel unbekannt. */
  readonly mds: ReadonlyArray<{ datei: string; bytes: number }> | null
}

/**
 * Liest das `werkstatt:`-Feld aus einem YAML-Frontmatter-Block (--- … ---) am
 * Dateianfang. Akzeptiert einen Schlüssel (`werkstatt: kurzname`), eine Liste
 * (`werkstatt: [a, b]`) oder `keine`. Fehlt Frontmatter oder Feld → 'missing'
 * (betreten meldet das ausdrücklich, kein stilles "keine"). Kein YAML-Parser:
 * eine Zeile, bewusst eng.
 */
type WerkstattField =
  | { readonly status: 'missing' }
  | { readonly status: 'none' }
  | { readonly status: 'keys'; readonly keys: string[] }

function parseWerkstattField(raumText: string): WerkstattField {
  const fmMatch = /^---\n([\s\S]*?)\n---/.exec(raumText.replace(/\r\n?/g, '\n'))
  if (!fmMatch) return { status: 'missing' }
  const line = fmMatch[1]!.split('\n').find(l => /^\s*werkstatt\s*:/.test(l))
  if (line === undefined) return { status: 'missing' }
  const raw = line.slice(line.indexOf(':') + 1).trim()
  if (raw === '') return { status: 'missing' }
  if (raw.toLowerCase() === 'keine') return { status: 'none' }
  // Nur Inline-Syntax: ein Schlüssel oder `[a, b]`. YAML-Blocklisten (werkstatt:\n
  // - foo) werden hier NICHT geparst — sie fielen auf 'missing' und würden von
  // betreten als fehlendes Feld gemeldet. Bewusst eng (kein YAML-Parser), in
  // CLAUDE.md dokumentiert.
  const wasBracket = raw.startsWith('[') && raw.endsWith(']')
  const inner = wasBracket ? raw.slice(1, -1) : raw
  const keys = inner
    .split(',')
    .map(s => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
  // Explizit leere Liste `[]` ist eine bewusste Angabe „keine", kein fehlendes Feld.
  if (keys.length === 0) return { status: wasBracket ? 'none' : 'missing' }
  return { status: 'keys', keys }
}

/**
 * Repo-MDs einer Werkstatt mit Grösse; null = kein Werkstatt-Schlüssel.
 * Eine Werkstatt ist ein echtes Projekt-Repo (PROJECT_ROOTS) — NICHT vault/brain,
 * nicht eine andere Front, nicht ein Demo. So bleibt „Werkstatt = Repo" (Operator-
 * Entscheid): eine Front kann nicht die Datei-Inventur eines Namensraums oder einer
 * fremden Front in ihr betreten-Output ziehen.
 */
async function werkstattMds(key: string): Promise<ReadonlyArray<{ datei: string; bytes: number }> | null> {
  const root = PROJECT_ROOTS.get(key)
  if (root === undefined) return null
  const out: Array<{ datei: string; bytes: number }> = []
  for (const name of await readMdNames(path.join(VAULT_ROOT, root))) {
    const state = await statEntry(liveEntry(key, name, root))
    if (state.present) out.push({ datei: name, bytes: state.bytes ?? 0 })
  }
  return out
}

export interface FrontFile {
  readonly datei: string
  readonly abs: string
  readonly present: boolean
  readonly bytes: number | null
  readonly mtime: string | null
  /** Voller Text — nur für RAUM/LOCKS/ROADMAP gefüllt, nie für ARCHIV. null = fehlt/nicht gelesen. */
  readonly text: string | null
}

export interface FrontDoc {
  readonly front: string
  readonly raum: FrontFile
  readonly locks: FrontFile
  readonly roadmap: FrontFile
  readonly archiv: FrontFile // nur State, text immer null (nie Inhalt)
  /** PLAN.md — voll gelesen (readEntry, derselbe Weg wie read_vault_document → identischer fp). */
  readonly plan: FrontFile
  readonly werkstatt: Werkstatt
  /** Offene Vorschläge (RAUM.vorschlag.md, LOCKS.vorschlag.md) — text gefüllt, wenn vorhanden. */
  readonly vorschlaege: readonly FrontFile[]
  /** Freie Dokumente (GROSSBUCHSTABEN-.md ausser den vier kanonischen) — nur Name+Grösse, nie Inhalt. */
  readonly material: readonly { readonly datei: string; readonly bytes: number }[]
  /** NOTES.md-Zeilen, die die Front als ganzes Token nennen (rein lesend; present=false → Datei fehlt). */
  /** NOTES-Zeilen der Front. `fehler` gesetzt = Datei da, aber unlesbar (Zustand, kein Abbruch). */
  readonly notes: {
    readonly present: boolean
    readonly abs: string
    readonly total: number
    readonly lines: readonly string[]
    readonly fehler: string | null
  }
}

/** Deckel für die NOTES-Zeilen in betreten: die LETZTEN so viele Treffer. */
export const FRONT_NOTES_MAX = 25

/**
 * Reine Funktion: Zeilen aus NOTES-Text, die den Frontnamen als ganzes Token nennen.
 * Token-Grenze = alles, was nicht Buchstabe/Ziffer ist; Gross/Klein egal; nackte und
 * "front-"-Form zählen. Reihenfolge wie in der Datei; Deckel = die letzten FRONT_NOTES_MAX.
 */
export function filterNotesForFront(text: string, front: string): { total: number; lines: string[] } {
  const escaped = front.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:front-)?${escaped}(?![\\p{L}\\p{N}])`, 'iu')
  const hits = text
    .split('\n')
    .map(l => l.replace(/\r$/, ''))
    .filter(l => l.trim() !== '' && re.test(l))
  return { total: hits.length, lines: hits.slice(-FRONT_NOTES_MAX) }
}

/** Liest eine Front als Aggregat. Rein fs-seitig; Section-/Budget-Logik macht mcp.ts. */
export async function readFront(front: string): Promise<{ ok: false; reason: string } | { ok: true; doc: FrontDoc }> {
  if (!FRONT_NAME_RE.test(front)) {
    return {
      ok: false,
      reason: `Ungültiger Front-Name "${front}". Erlaubt: ${FRONT_NAME_RE.source} (ein Segment, klein).`,
    }
  }
  const root = path.join(BUERO_DIR, front)

  const readOne = async (datei: string, withText: boolean): Promise<FrontFile> => {
    const entry = liveEntry(`front-${front}`, datei, root)
    if (!withText) {
      const state = await statEntry(entry)
      return { datei, abs: entry.abs, present: state.present, bytes: state.bytes, mtime: state.mtime, text: null }
    }
    const r = await readEntry(entry)
    if (r.status === 'not_present') {
      return { datei, abs: entry.abs, present: false, bytes: null, mtime: null, text: null }
    }
    return { datei, abs: entry.abs, present: true, bytes: r.bytes, mtime: r.mtime, text: r.text }
  }

  const raum = await readOne(FRONT_FILES.RAUM, true)
  const locks = await readOne(FRONT_FILES.LOCKS, true)
  const roadmap = await readOne(FRONT_FILES.ROADMAP, true)
  const archiv = await readOne(FRONT_FILES.ARCHIV, false)
  const plan = await readOne(FRONT_PLAN, true)

  // Offene Vorschläge VOLLSTÄNDIG lesen (Umbau 2a, Korrektur B): .vorschlag.md ist
  // über read_vault_document unsichtbar, also ist betreten der einzige Rückleseweg.
  const vorschlaege: FrontFile[] = []
  for (const live of [FRONT_FILES.RAUM, FRONT_FILES.LOCKS]) {
    vorschlaege.push(await readOne(vorschlagName(live), true))
  }

  // Freies Material: vorhandene GROSSBUCHSTABEN-.md ausser den vier kanonischen —
  // nur Name+Grösse, NIE geladen. (.vorschlag.md trifft PROJECT_MD_RE nicht.)
  const material: Array<{ datei: string; bytes: number }> = []
  for (const name of await readMdNames(path.join(VAULT_ROOT, root))) {
    if (FRONT_CANON.has(name) || name === FRONT_PLAN) continue // PLAN.md kommt voll, nicht doppelt
    const st = await statEntry(liveEntry(`front-${front}`, name, root))
    if (st.present) material.push({ datei: name, bytes: st.bytes ?? 0 })
  }

  // NOTES.md über den festen Eintrag (vault/NOTES.md) — rein lesend, kein Pfad aus dem Request.
  let notes: FrontDoc['notes']
  const nFound = lookup('vault', 'NOTES.md')
  if (!nFound.ok) {
    notes = { present: false, abs: path.join(VAULT_ROOT, 'NOTES.md'), total: 0, lines: [], fehler: null }
  } else {
    // NOTES.md ist EINE Datei für alle Fronten: ein Lesefehler darf betreten nicht für
    // jede Front abbrechen — er wird als Zustand gemeldet.
    try {
      const nr = await readEntry(nFound.entry)
      if (nr.status === 'not_present') {
        notes = { present: false, abs: nFound.entry.abs, total: 0, lines: [], fehler: null }
      } else {
        notes = { present: true, abs: nFound.entry.abs, ...filterNotesForFront(nr.text, front), fehler: null }
      }
    } catch (err) {
      const fehler = err instanceof Error ? err.message : String(err)
      notes = { present: true, abs: nFound.entry.abs, total: 0, lines: [], fehler }
    }
  }

  let werkstatt: Werkstatt
  if (!raum.present || raum.text === null) {
    werkstatt = { status: 'missing' }
  } else {
    const parsed = parseWerkstattField(raum.text)
    if (parsed.status === 'missing') werkstatt = { status: 'missing' }
    else if (parsed.status === 'none') werkstatt = { status: 'none' }
    else {
      const items: WerkstattItem[] = []
      for (const key of parsed.keys) items.push({ key, mds: await werkstattMds(key) })
      werkstatt = { status: 'keys', items }
    }
  }

  return { ok: true, doc: { front, raum, locks, roadmap, archiv, plan, werkstatt, vorschlaege, material, notes } }
}
