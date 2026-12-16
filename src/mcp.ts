// mcp.ts — der MCP-Server selbst. Zwölf Tools: vier lesend (list_vault_documents,
// read_vault_document, grep_project, betreten), acht schreibend (append_vault_section,
// replace_vault_section, create_roadmap, notiz, vorschlag, front_anlegen, material, patch).
//
// Schreiben bleibt eng, nicht allgemein: die Section-Tools schreiben nur auf das
// WRITABLE-Territorium aus allowlist.ts (mutateEntry → isWritable), create_roadmap
// legt nur Roadmaps aus Vorlage an, notiz hängt nur an NOTES.md an. vorschlag schreibt
// nur .vorschlag.md einer Front, front_anlegen nur eine neue Front aus Vorlage,
// material nur freie GROSSBUCHSTABEN-.md unter einer Front, patch ersetzt genau ein
// Vorkommen in einer Section oder material-Datei. Der Optimistic Lock (replace/patch/
// vorschlag) vergleicht seit Umbau 2b einen 16-Hex-Fingerprint statt des Volltexts;
// den Wert geben read_vault_document und betreten je Section/Vorschlag aus.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  ENTRY_COUNT,
  FRONT_BUDGETS,
  FRONT_NAME_RE,
  JETZT_SECTION,
  PROJECT_MD_PATTERN,
  ROADMAP_PATTERN,
  WRITABLE_PROJECT_KEYS,
  appendNotes,
  createFront,
  createRoadmap,
  gitPushPending,
  isMaterialTarget,
  isWritable,
  listEntriesLive,
  lookup,
  lookupWritable,
  mutateEntry,
  patchMaterial,
  readEntry,
  readFront,
  statEntry,
  writeMaterial,
  writeVorschlag,
  type Entry,
  type FrontDoc,
  FRONT_NOTES_MAX,
  type MutationPlan,
} from './allowlist.js'
import {
  appendToSection,
  fingerprint,
  findSection,
  parseDocument,
  patchSection,
  replaceSection,
  sectionContent,
  sectionNames,
} from './sections.js'

const SERVER_INSTRUCTIONS = `Lesender Zugriff auf eine feste Auswahl von Markdown-Dokumenten \
aus dem CEO-Vault des Operators: Portfolio-Roadmaps, Locks, Notizen, die Layer-CLAUDE.md \
und je Projekt die Projektdatei CLAUDE.md oder AGENTS.md (existieren beide, gilt CLAUDE.md) \
sowie CONTENT.md/ASSETS.md/SEO.md/AEO.md/JOURNAL.md und die \
.cockpit-Dateien STATUS.md/TODO.md/BRIEFING.md.

Ein Dokument wird über das Schlüssel-Paar (projekt, datei) angesprochen, nie über einen Pfad. \
Die Schlüssel sind nicht ratbar — zuerst list_vault_documents aufrufen, dann gezielt lesen. \
Nicht jedes gültige Schlüssel-Paar hat eine Datei; fehlende melden sich als NOT_PRESENT, \
das ist ein normaler Zustand und kein Fehler. read_vault_document nimmt optional section: \
liefert dann nur den Rumpf dieser einen H2-Section statt der ganzen Datei, spart Kontext bei \
grossen Dokumenten. grep_project sucht einen oder mehrere Literal-Substrings (ODER, kein Regex) \
über die Tabellendateien eines Projekts, optional mit ±N Kontextzeilen, und zeigt je Treffer den \
aufgelösten Pfad und die Zeilennummer.

Projekte und Dateinamen sind musterbasiert, nicht mehr fest aufgezählt: Demo-Clients haben den \
Schlüssel demo-<name> (ein Ordner unter clients/_demos/), lesbare Dateien sind GROSSBUCHSTABEN-.md \
auf der Projektwurzel plus .cockpit/STATUS.md|TODO.md|BRIEFING.md. Ein neuer Ordner oder eine neue \
solche Datei erscheint ohne Konfigurationsänderung — list_vault_documents zeigt, was vorhanden ist. \
Dieselbe GROSSBUCHSTABEN-.md-Regel tragen auch die Namensräume "vault" (die ~/ceo-Wurzel, u. a. \
OPERATOR.md), "brain" und "clients" — auch dort erscheinen neue solche Dateien ohne Konfiguration. \
Roadmaps unter projekt "vault" sind ebenso musterbasiert \
(ROADMAP-*.md, per readdir auf ~/ceo/ enumeriert, nicht mehr als feste Liste) — geschrieben \
werden darf dort nur in eine bereits vorhandene H2-Section: append_vault_section hängt an, \
replace_vault_section ersetzt eine ganze Section, patch ersetzt GENAU EIN Vorkommen eines \
literalen Teilstrings. replace und patch verlangen als erwartet den 16-Hex-Fingerprint der \
Section (read_vault_document und betreten geben ihn als fp=… aus), nicht den Volltext; passt er \
nicht, wird nichts geschrieben und Ist-Inhalt + aktueller Fingerprint kommen zurück. \
create_roadmap legt eine neue ROADMAP-*.md \
aus einer festen Fünf-H2-Vorlage an, überschreibt nie eine vorhandene. Zusätzlich beschreibbar: \
brain/ROADMAP-ARCHIV.md, gleiche zwei Schreib-Tools. Es gibt keine Lösch-Operation und keinen \
Weg, eine Section umzubenennen. NOTES.md, LOCKS.md und alle Projekt-MDs sind lesbar, aber nicht \
beschreibbar — Änderungen daran laufen über den Operator bzw. Claude Code.

Büro-Fronten (buero/<front>/): betreten("<front>" oder "front-<front>") liefert in EINER Antwort \
RAUM.md und LOCKS.md voll, aus ROADMAP.md nur die Section "JETZT", direkt danach PLAN.md voll mit \
Datei-fp (FEHLT, wenn sie nicht existiert; Budget-Warnung ab 16 KB, nie abgeschnitten), dann die \
NOTES.md-Zeilen, die die Front als ganzes Token nennen (letzte 25, Gesamtzahl; 0 Treffer wird gemeldet), dann ein \
Inhaltsverzeichnis der übrigen Sections und der Werkstatt-Repo-MDs (nur Grössen), ARCHIV.md nur als Grösse, offene Vorschläge voll \
und freies Material (nur Grössen). Der Schlüssel "front-<name>" gilt über alle Tools (betreten, \
read_vault_document, grep_project, append/replace, vorschlag, material) — der nackte Projektname (z. B. \
"musterkunde") zeigt dagegen auf ein etwaiges gleichnamiges Kunden-Repo, nicht auf die Front. \
Geschrieben wird in eine Front so: append_vault_section/replace_vault_section (front-<name>, ROADMAP.md \
oder ARCHIV.md; jede ARCHIV.md trägt die Section "ARCHIV" als letzte H2). RAUM.md und LOCKS.md sind \
lesend — Änderungen daran schlägt vorschlag(front, datei, neu, erwartet) als buero/<front>/<datei>.vorschlag.md \
vor, der Operator kanonisiert. front_anlegen(name) legt eine neue Front aus Vorlage an. material(front, \
datei, inhalt) schreibt freie GROSSBUCHSTABEN-.md der Front (nicht die vier kanonischen), anlegen oder \
überschreiben. notiz(block) hängt an NOTES.md an (legt sie bei Bedarf an).`

/** Formatiert die Übersicht kompakt: ein Block je Projekt, eine Zeile je Datei. */
function formatListing(
  rows: ReadonlyArray<{ entry: Entry; present: boolean; bytes: number | null; mtime: string | null }>,
): string {
  const byProject = new Map<string, typeof rows>()
  for (const row of rows) {
    const bucket = byProject.get(row.entry.projekt)
    byProject.set(row.entry.projekt, bucket ? [...bucket, row] : [row])
  }

  const blocks: string[] = []
  for (const [projekt, entries] of byProject) {
    const present = entries.filter(e => e.present).length
    const lines = entries.map(row => {
      const name = row.entry.datei.padEnd(20)
      if (!row.present) return `  ${name}  ${'—'.padStart(7)}            ${row.entry.abs}`
      const kb = ((row.bytes ?? 0) / 1024).toFixed(1)
      return `  ${name}  ${kb.padStart(7)} KB   ${row.mtime?.slice(0, 10) ?? ''}   ${row.entry.abs}`
    })
    blocks.push(`${projekt}  (${present}/${entries.length} vorhanden)\n${lines.join('\n')}`)
  }
  return blocks.join('\n\n')
}

export function buildMcpServer(): McpServer {
  const server = new McpServer(
    { name: 'ceo-vault', version: '0.1.0' },
    { instructions: SERVER_INSTRUCTIONS },
  )

  server.registerTool(
    'list_vault_documents',
    {
      title: 'Vault-Dokumente auflisten',
      description:
        'Listet alle lesbaren Dokumente als Schlüssel-Paare (projekt, datei) mit Grösse und ' +
        'Änderungsdatum. Zuerst aufrufen — die Schlüssel sind nicht ratbar. Ein "—" bedeutet: ' +
        'gültiger Schlüssel, Datei existiert derzeit nicht.',
      inputSchema: {
        projekt: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe(
            'Optionaler Filter auf ein Projekt (z. B. "nordlicht" oder "demo-probekunde"). ' +
              'Ohne Angabe werden alle gelistet. Kein Enum mehr: Demos laufen musterbasiert.',
          ),
      },
      annotations: {
        title: 'Vault-Dokumente auflisten',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ projekt }) => {
      const entries = await listEntriesLive(projekt)
      const rows = await Promise.all(
        entries.map(async entry => {
          const state = await statEntry(entry)
          return { entry, present: state.present, bytes: state.bytes, mtime: state.mtime }
        }),
      )
      const present = rows.filter(r => r.present).length
      const header =
        `${rows.length} Schlüssel, ${present} davon mit Datei` +
        (projekt
          ? ` (Filter: projekt="${projekt}")`
          : ` (${ENTRY_COUNT} statischer Boden + live enumerierte Roadmaps, Extra-MDs und Demos)`)
      return {
        content: [{ type: 'text' as const, text: `${header}\n\n${formatListing(rows)}` }],
      }
    },
  )

  server.registerTool(
    'read_vault_document',
    {
      title: 'Vault-Dokument lesen',
      description:
        'Liest ein Dokument über sein Schlüssel-Paar. projekt und datei müssen exakt so ' +
        'angegeben werden, wie list_vault_documents sie ausgibt — es gibt keine Pfadangabe und ' +
        'keine Näherung. Existiert die Datei nicht, kommt NOT_PRESENT zurück, kein Fehler.',
      inputSchema: {
        projekt: z
          .string()
          .min(1)
          .max(120)
          .describe(
            'Projektschlüssel aus list_vault_documents, z. B. "vault", "nordlicht" oder ein Demo ' +
              'nach dem Muster demo-<name> (z. B. "demo-probekunde").',
          ),
        datei: z
          .string()
          .min(1)
          .max(120)
          .describe('Dateischlüssel aus list_vault_documents, z. B. "LOCKS.md" oder ".cockpit/STATUS.md".'),
        section: z
          .string()
          .min(1)
          .max(300)
          .optional()
          .describe(
            'Optional: exakter H2-Name ohne "## ". Liefert dann nur den Rumpf dieser einen ' +
              'Section statt der ganzen Datei. Unbekannter Name scheitert mit der Liste der ' +
              'vorhandenen H2-Sections dieser Datei.',
          ),
      },
      annotations: {
        title: 'Vault-Dokument lesen',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ projekt, datei, section }) => {
      const found = lookup(projekt, datei)
      if (!found.ok) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: found.reason }],
        }
      }

      const result = await readEntry(found.entry)
      if (result.status === 'not_present') {
        return {
          content: [
            {
              type: 'text' as const,
              text:
                `NOT_PRESENT — projekt="${projekt}" datei="${datei}" ist ein gültiger Schlüssel, ` +
                'aber die Datei existiert derzeit nicht. Das ist kein Fehler: nicht jedes Projekt ' +
                'führt jede Datei.',
            },
          ],
        }
      }

      // (13) Beschriften: diese KB ist die DATEI-Grösse (betreten misst die Section).
      const meta =
        `# ${projekt}/${datei} — ${(result.bytes / 1024).toFixed(1)} KB (Datei), geändert ${result.mtime}` +
        (result.truncated ? ' (abgeschnitten)' : '')

      if (section !== undefined) {
        const doc = parseDocument(result.text)
        const hit = findSection(doc, section)
        if (!hit.ok) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: hit.reason }],
          }
        }
        const h2List = sectionNames(doc)
          .map(n => `"${n}"`)
          .join(' | ')
        const body = sectionContent(hit.section)
        // (7) Fingerprint der Section — genau der Wert, den replace/patch als `erwartet` erwarten.
        const head =
          `${meta}\n# H2-Sections: ${h2List}\n# Section: "${hit.section.name}" — ` +
          `${(Buffer.byteLength(body, 'utf8') / 1024).toFixed(1)} KB (Section) · fp=${fingerprint(body)}`
        return {
          content: [{ type: 'text' as const, text: `${head}\n\n${body}` }],
        }
      }

      // Bei beschreibbaren Dateien die H2-Namen MIT Fingerprint mitgeben — der exakte
      // Name UND der `erwartet`-Wert für replace/patch, beide ohne Abschreiben aus
      // dem Fliesstext.
      let sections = ''
      if (isWritable(projekt, datei)) {
        const lines = parseDocument(result.text).sections.map(
          s => `#   "${s.name}"  fp=${fingerprint(sectionContent(s))}`,
        )
        sections = `\n# schreibbar · H2-Sections (fp = \`erwartet\` für replace/patch):\n${lines.join('\n')}`
      } else if (isMaterialTarget(projekt, datei)) {
        // (7) material-Datei: Datei-Fingerprint, damit patch (ohne section) einen
        // `erwartet`-Wert hat — die einzige Leseseiten-Quelle dafür.
        sections = `\n# material · Datei-Fingerprint (fp = \`erwartet\` für patch): fp=${fingerprint(result.text)}`
      }

      return {
        content: [{ type: 'text' as const, text: `${meta}${sections}\n\n${result.text}` }],
      }
    },
  )

  server.registerTool(
    'grep_project',
    {
      title: 'Vault-Dateien eines Projekts nach Text durchsuchen',
      description:
        'Durchsucht die bekannten Dateien eines Projekts (aus listEntriesLive — kein Verzeichnis-Walk, ' +
        'kein Pfad-Parameter) zeilenweise nach einem oder mehreren literalen Substrings (ODER-verknüpft, ' +
        'kein Regex). Optional ±N Kontextzeilen je Treffer. Liefert Treffer gruppiert nach Datei mit dem ' +
        'aufgelösten absoluten Pfad und der Zeilennummer; die Ausgabemenge ist bei 64 KB gedeckelt.',
      inputSchema: {
        projekt: z
          .string()
          .min(1)
          .max(120)
          .describe('Projektschlüssel aus list_vault_documents (statisch oder demo-<name>).'),
        muster: z
          .union([z.string().min(1).max(200), z.array(z.string().min(1).max(200)).min(1).max(20)])
          .describe(
            'Literal-Substring(s), KEIN Regex. Ein String oder eine Liste — mehrere Muster sind ' +
              'ODER-verknüpft (eine Zeile zählt als Treffer, wenn sie IRGENDEINS enthält).',
          ),
        ignoreCase: z
          .boolean()
          .optional()
          .describe('Optional: Gross-/Kleinschreibung beim Vergleich ignorieren.'),
        kontext: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe('Optional: ±N Kontextzeilen je Treffer (Default 0, max 5). Kontextzeilen tragen kein ">".'),
        dateien: z
          .array(z.string())
          .min(1)
          .optional()
          .describe(
            'Optionaler Filter auf bekannte Dateinamen des Projekts. Ohne Angabe werden alle ' +
              'vorhandenen Dateien des Projekts durchsucht. Unbekannte Namen matchen einfach nichts.',
          ),
      },
      annotations: {
        title: 'Vault-Dateien eines Projekts nach Text durchsuchen',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ projekt, muster, ignoreCase, kontext, dateien }) => {
      let entries = await listEntriesLive(projekt)
      if (dateien !== undefined) {
        const wanted = new Set(dateien)
        entries = entries.filter(e => wanted.has(e.datei))
      }

      const patterns = Array.isArray(muster) ? muster : [muster]
      const needles = patterns.map(p => (ignoreCase ? p.toLowerCase() : p))
      const N = kontext ?? 0
      const MAX_OUT = 64 * 1024 // Deckel auf die AUSGABEMENGE, nicht die Trefferzahl (Teil 9)

      const blocks: string[] = []
      let outBytes = 0
      let truncated = false

      outer: for (const entry of entries) {
        // readEntry kann werfen (adversarialer Symlink, von resolveChecked abgewiesen).
        // Eine einzelne solche Datei darf den Lauf nicht kippen — überspringen, Grund
        // nach stderr (dort läuft NICHT der JSON-RPC-Kanal).
        let result: Awaited<ReturnType<typeof readEntry>>
        try {
          result = await readEntry(entry)
        } catch (err) {
          console.error(
            `[vault-mcp] grep_project überspringt ${entry.projekt}/${entry.datei}: ${(err as Error).message}`,
          )
          continue
        }
        if (result.status === 'not_present') continue

        const lines = result.text.split('\n')
        // Trefferzeilen finden (ODER über alle Muster).
        const hitSet = new Set<number>()
        for (let i = 0; i < lines.length; i++) {
          const hay = ignoreCase ? (lines[i] ?? '').toLowerCase() : lines[i] ?? ''
          if (needles.some(nd => hay.includes(nd))) hitSet.add(i)
        }
        if (hitSet.size === 0) continue

        // ±N Kontext: Fenster je Treffer, überlappende verschmolzen.
        const show = new Set<number>()
        for (const h of hitSet) {
          for (let j = Math.max(0, h - N); j <= Math.min(lines.length - 1, h + N); j++) show.add(j)
        }
        const sorted = [...show].sort((a, b) => a - b)

        const rendered: string[] = []
        let prev: number | null = null
        for (const j of sorted) {
          if (prev !== null && j > prev + 1) rendered.push('  --') // Lücke zwischen Fenstern
          const mark = hitSet.has(j) ? '>' : ' '
          const ln = lines[j] ?? ''
          rendered.push(`  ${mark} L${j + 1}: ${ln.length > 200 ? ln.slice(0, 200) : ln}`)
          prev = j
        }

        const block = `${entry.abs}\n${rendered.join('\n')}`
        const addBytes = Buffer.byteLength(block, 'utf8') + 2
        if (outBytes + addBytes > MAX_OUT) {
          truncated = true
          break outer
        }
        blocks.push(block)
        outBytes += addBytes
      }

      const label = patterns.map(p => `"${p}"`).join(' | ')
      if (blocks.length === 0) {
        return { content: [{ type: 'text' as const, text: `Keine Treffer für ${label} in ${projekt}.` }] }
      }
      const footer = truncated ? '\n\n... Ausgabe bei 64 KB abgeschnitten — Muster enger fassen oder dateien einschränken.' : ''
      return {
        content: [{ type: 'text' as const, text: `${blocks.join('\n\n')}${footer}` }],
      }
    },
  )

  // ---------- Schreiben ----------

  const WRITE_TARGET = {
    projekt: z
      .string()
      .min(1)
      .max(120)
      .describe(
        `Projektschlüssel der Zieldatei: "${WRITABLE_PROJECT_KEYS.join('", "')}" oder eine Front ` +
          '("front-<name>"). Kein Enum mehr — die Grenze trägt lookupWritable, nicht das Schema ' +
          '(wie auf der Leseseite seit Step 13).',
      ),
    datei: z
      .string()
      .min(1)
      .max(120)
      .describe(
        `Dateiname der Zieldatei. Bei projekt "vault": ROADMAP-*.md nach dem Muster ` +
          `${ROADMAP_PATTERN} — list_vault_documents zeigt die vorhandenen. Bei "brain": ` +
          'ausschliesslich ROADMAP-ARCHIV.md. Bei einer Front ("front-<name>"): ROADMAP.md oder ' +
          'ARCHIV.md. Unbekannte/unpassende Namen scheitern an lookupWritable, nicht am Schema.',
      ),
    section: z
      .string()
      .min(1)
      .max(300)
      .describe(
        'Exakter Name einer vorhandenen H2-Section, ohne "## ". Die gültigen Namen listet ' +
          'read_vault_document im Kopf der Ausgabe. Unbekannte Namen werden abgewiesen.',
      ),
  }

  const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] })
  const done = (text: string) => ({ content: [{ type: 'text' as const, text }] })

  type AppendResult =
    | { readonly ok: false; readonly reason: string }
    | { readonly ok: true; readonly name: string; readonly lines: number }

  type ReplaceResult =
    | { readonly ok: false; readonly reason: string; readonly current?: string }
    | { readonly ok: true; readonly name: string; readonly delta: number; readonly newFingerprint: string }

  server.registerTool(
    'append_vault_section',
    {
      title: 'Block an eine Roadmap-Section anhängen',
      description:
        'Hängt einen Markdown-Block ans Ende einer bestehenden H2-Section an — vault/ROADMAP-*.md ' +
        '(Muster) oder brain/ROADMAP-ARCHIV.md. Ausserhalb dieser Section bleibt die Datei ' +
        'byte-identisch. Legt keine neue Section an, ändert keine Überschrift, löscht nichts und ' +
        'ersetzt nichts — zum Überschreiben eines Section-Inhalts dient replace_vault_section, zum ' +
        'Anlegen einer neuen Roadmap create_roadmap. NOTES.md und LOCKS.md sind nicht erreichbar.',
      inputSchema: {
        ...WRITE_TARGET,
        block: z
          .string()
          .min(1)
          .max(65536)
          .describe('Markdown-Block, der ans Ende der Section kommt. Wird mit einer Leerzeile abgesetzt.'),
      },
      annotations: {
        title: 'Block an eine Roadmap-Section anhängen',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ projekt, datei, section, block }) => {
      const found = lookupWritable(projekt, datei)
      if (!found.ok) return fail(found.reason)

      try {
        const outcome = await mutateEntry<AppendResult>(
          found.entry,
          (current): MutationPlan<AppendResult> => {
            const doc = parseDocument(current)
            const hit = findSection(doc, section)
            if (!hit.ok) return { write: null, result: { ok: false, reason: hit.reason } }

            const written = appendToSection(doc, hit.section, block)
            if (!written.ok) return { write: null, result: { ok: false, reason: written.reason } }

            return {
              write: written.text,
              result: { ok: true, name: hit.section.name, lines: written.addedLines },
            }
          },
        )

        if (!outcome.ok) return fail(outcome.reason)
        return done(
          `Angehängt: ${outcome.lines} Zeile(n) ans Ende von "${outcome.name}" in ${projekt}/${datei}. ` +
            'Ausserhalb dieser Section wurde nichts geändert.',
        )
      } catch (err) {
        return fail(`Schreiben fehlgeschlagen, es wurde nichts geändert: ${(err as Error).message}`)
      }
    },
  )

  server.registerTool(
    'replace_vault_section',
    {
      title: 'Roadmap-Section ersetzen (mit Ist-Vergleich)',
      description:
        'Ersetzt den Inhalt einer bestehenden H2-Section — vault/ROADMAP-*.md (Muster) oder ' +
        'brain/ROADMAP-ARCHIV.md — aber nur, wenn `erwartet` dem aktuellen Inhalt der Section ' +
        'entspricht (Optimistic Lock). Weicht er ab, wird nichts geschrieben und der aktuelle ' +
        'Inhalt zurückgegeben. Die Überschrift selbst bleibt stehen; eine Section umzubenennen, ' +
        'neu anzulegen oder zu leeren ist nicht möglich. Zum blossen Hinzufügen ohne Ersetzen dient ' +
        'append_vault_section, zum Anlegen einer neuen Roadmap create_roadmap.',
      inputSchema: {
        ...WRITE_TARGET,
        erwartet: z
          .string()
          .min(1)
          .max(128)
          .describe(
            'Der 16-Hex-Fingerprint der Section (NICHT mehr der Volltext), so wie ihn ' +
              'read_vault_document (fp=…) und betreten ausgeben. Stimmt er nicht mit dem Ist überein, ' +
              'wird nichts geschrieben und der Ist-Inhalt samt aktuellem Fingerprint zurückgegeben.',
          ),
        neu: z
          .string()
          .min(1)
          .max(65536)
          .describe('Der neue Inhalt der Section, ohne die "## "-Überschrift.'),
      },
      annotations: {
        title: 'Roadmap-Section ersetzen (mit Ist-Vergleich)',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ projekt, datei, section, erwartet, neu }) => {
      const found = lookupWritable(projekt, datei)
      if (!found.ok) return fail(found.reason)

      try {
        const outcome = await mutateEntry<ReplaceResult>(
          found.entry,
          (current): MutationPlan<ReplaceResult> => {
            const doc = parseDocument(current)
            const hit = findSection(doc, section)
            if (!hit.ok) return { write: null, result: { ok: false, reason: hit.reason } }

            const written = replaceSection(doc, hit.section, erwartet, neu)
            if (!written.ok) {
              return {
                write: null,
                result: { ok: false, reason: written.reason, current: written.current },
              }
            }
            return {
              write: written.text,
              result: { ok: true, name: hit.section.name, delta: written.addedLines, newFingerprint: written.newFingerprint ?? '' },
            }
          },
        )

        if (!outcome.ok) {
          const body =
            outcome.current === undefined
              ? outcome.reason
              : `${outcome.reason}\n\n--- aktueller Inhalt von "${section}" ---\n${outcome.current}`
          return fail(body)
        }

        const delta = outcome.delta === 0 ? 'gleich viele' : `${outcome.delta > 0 ? '+' : ''}${outcome.delta}`
        return done(
          `Ersetzt: Section "${outcome.name}" in ${projekt}/${datei} (${delta} Zeilen). ` +
            `Neuer Fingerprint: ${outcome.newFingerprint}. Überschrift und alles ausserhalb unverändert.`,
        )
      } catch (err) {
        return fail(`Schreiben fehlgeschlagen, es wurde nichts geändert: ${(err as Error).message}`)
      }
    },
  )

  server.registerTool(
    'create_roadmap',
    {
      title: 'Neue Roadmap aus Vorlage anlegen',
      description:
        'Legt eine neue ~/ceo/ROADMAP-*.md aus einer festen Fünf-H2-Vorlage an (ZIEL/NÄCHSTE ' +
        'STEPS/ENTSCHIEDEN/VERWORFEN/OFFEN, ZIEL trägt STATUS: AKTIV). Existiert der Name bereits, ' +
        'wird NICHTS überschrieben — der Aufruf scheitert. Kein Freitext-Inhalt, keine andere ' +
        'Vorlage, kein Ziel ausserhalb ~/ceo/.',
      inputSchema: {
        name: z
          .string()
          .min(13)
          .max(120)
          .describe(
            'Dateiname der neuen Roadmap, Muster ROADMAP-[A-Z0-9-]{2,24}.md. Legt aus Vorlage an ' +
              '(fünf H2), überschreibt nie.',
          ),
      },
      annotations: {
        title: 'Neue Roadmap aus Vorlage anlegen',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const r = await createRoadmap(name)
      if (!r.ok) return fail(r.reason)
      return done(
        `Angelegt: ${name} → ${r.abs}. Fünf H2 (ZIEL/NÄCHSTE STEPS/ENTSCHIEDEN/VERWORFEN/OFFEN), ` +
          'ZIEL trägt STATUS: AKTIV. Nichts überschrieben.',
      )
    },
  )

  // ---------- betreten: eine Front als ein Aggregat ----------

  const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`
  const budgetNote = (name: string, bytes: number): string => {
    const limit = FRONT_BUDGETS[name]
    if (limit === undefined || bytes <= limit) return ''
    return `  ⚠ BUDGET: ${name} ist ${kb(bytes)} > Richtwert ${kb(limit)} — kürzen erwägen.`
  }

  function formatFront(doc: FrontDoc, backupLine: string | null): string {
    const out: string[] = [`# Front betreten: ${doc.front}`]
    // (11) Backup-Loch: eine Zeile, nur wenn lokaler HEAD vom origin-Ref abweicht.
    // Rein aus Refs ermittelt, kein Netz — steht nichts aus, steht hier nichts.
    if (backupLine) out.push(`⚠ BACKUP: ${backupLine}`)
    const warnings: string[] = []

    // RAUM.md + LOCKS.md — voll oder FEHLT.
    for (const f of [doc.raum, doc.locks]) {
      if (!f.present || f.text === null) {
        out.push(`\n## ${f.datei} — FEHLT\n(Datei ${f.abs} existiert nicht.)`)
        continue
      }
      const w = budgetNote(f.datei, f.bytes ?? 0)
      if (w) warnings.push(w.trim())
      out.push(`\n## ${f.datei} — ${kb(f.bytes ?? 0)}${w}\n\n${f.text}`)
    }

    // ROADMAP.md → nur Section JETZT voll; Rest ins Inhaltsverzeichnis.
    let tocRoadmap: string[] = []
    if (!doc.roadmap.present || doc.roadmap.text === null) {
      out.push(`\n## ROADMAP.md → ${JETZT_SECTION} — FEHLT\n(Datei ${doc.roadmap.abs} existiert nicht.)`)
    } else {
      const parsed = parseDocument(doc.roadmap.text)
      const hit = findSection(parsed, JETZT_SECTION)
      if (!hit.ok) {
        out.push(
          `\n## ROADMAP.md → ${JETZT_SECTION} — FEHLT\n` +
            `Die Section "${JETZT_SECTION}" gibt es in ROADMAP.md nicht. Vorhandene H2: ` +
            `${sectionNames(parsed).map(n => `"${n}"`).join(', ') || '(keine)'}.`,
        )
      } else {
        const body = sectionContent(hit.section)
        const bytes = Buffer.byteLength(body, 'utf8')
        const w = budgetNote(JETZT_SECTION, bytes)
        if (w) warnings.push(w.trim())
        // (13) „(Section)" beschriftet, dass dies die Section-Grösse ist; (7) fp = `erwartet`.
        out.push(`\n## ROADMAP.md → ${JETZT_SECTION} — ${kb(bytes)} (Section) · fp=${fingerprint(body)}${w}\n\n${body}`)
      }
      // übrige Sections mit Grösse + Fingerprint (fürs gezielte replace/patch)
      tocRoadmap = parsed.sections
        .filter(s => !(hit.ok && s === hit.section))
        .map(s => {
          const sb = sectionContent(s)
          return `  ROADMAP.md › ${s.name}  —  ${kb(Buffer.byteLength(sb, 'utf8'))} · fp=${fingerprint(sb)}`
        })
    }

    // PLAN.md — Volltext, ungefiltert, nie abgeschnitten. Der fp ist der Datei-fp, den
    // read_vault_document für material ausgibt (= `erwartet` für patch ohne section).
    if (!doc.plan.present || doc.plan.text === null) {
      out.push(`\n## ${doc.plan.datei} — FEHLT\n(Datei ${doc.plan.abs} existiert nicht.)`)
    } else {
      const w = budgetNote(doc.plan.datei, doc.plan.bytes ?? 0)
      if (w) warnings.push(w.trim())
      out.push(
        `\n## ${doc.plan.datei} — ${kb(doc.plan.bytes ?? 0)} · fp=${fingerprint(doc.plan.text)}${w}\n\n${doc.plan.text}`,
      )
    }

    // NOTES.md — nur die Zeilen, die die Front als ganzes Token nennen (letzte 25, Gesamtzahl).
    // Kein fp (NOTES ist nicht über patch/replace beschreibbar), kein Budget (Deckel ersetzt es).
    if (!doc.notes.present) {
      out.push(`\n## NOTES.md — FEHLT\n(Datei ${doc.notes.abs} existiert nicht.)`)
    } else if (doc.notes.fehler !== null) {
      out.push(`\n## NOTES.md — UNLESBAR\n(Datei ${doc.notes.abs}: ${doc.notes.fehler})`)
    } else if (doc.notes.total === 0) {
      out.push(
        `\n## NOTES.md → Zeilen zu „${doc.front}" — 0 Treffer\n(Keine Zeile in NOTES.md nennt die Front als ganzes Token.)`,
      )
    } else {
      const cut = doc.notes.total > FRONT_NOTES_MAX ? `, gekürzt auf die letzten ${FRONT_NOTES_MAX}` : ''
      out.push(
        `\n## NOTES.md → Zeilen zu „${doc.front}" — ${doc.notes.total} Treffer${cut}\n\n${doc.notes.lines.join('\n')}`,
      )
    }

    // Inhaltsverzeichnis
    const toc: string[] = ['\n## Inhaltsverzeichnis (nur Grössen, kein Inhalt)']
    if (tocRoadmap.length > 0) toc.push(...tocRoadmap)
    toc.push(
      doc.archiv.present
        ? `  ARCHIV.md  —  ${kb(doc.archiv.bytes ?? 0)}  (nie automatisch geliefert)`
        : '  ARCHIV.md  —  FEHLT',
    )
    // Werkstatt
    if (doc.werkstatt.status === 'missing') {
      toc.push('  Werkstatt: FEHLT — RAUM.md trägt kein `werkstatt:`-Feld (Schlüssel, Liste oder "keine").')
    } else if (doc.werkstatt.status === 'none') {
      toc.push('  Werkstatt: keine (bewusst).')
    } else {
      for (const item of doc.werkstatt.items) {
        if (item.mds === null) {
          toc.push(`  Werkstatt "${item.key}": kein Repo-Schlüssel (nur Projekt-Repos sind Werkstätten).`)
        } else if (item.mds.length === 0) {
          toc.push(`  Werkstatt "${item.key}": keine Repo-MDs gefunden.`)
        } else {
          toc.push(`  Werkstatt "${item.key}":`)
          for (const m of item.mds) toc.push(`    ${m.datei}  —  ${kb(m.bytes)}`)
        }
      }
    }
    out.push(toc.join('\n'))

    // Vorschläge (Korrektur B + Teil 7). Pflichtzeile: IMMER eine Aussage je Datei.
    // Offener Vorschlag → voll + fp. Noch keiner → eine Zeile mit dem Leer-Fingerprint,
    // denn genau DEN braucht A1 als `erwartet` für den allerersten vorschlag-Aufruf
    // (betreten ist der einzige Ort, der ihn liefert). Budget wie die Livedatei.
    out.push('\n## Vorschläge (fp = `erwartet` für vorschlag)')
    let anyOffen = false
    for (const v of doc.vorschlaege) {
      const liveName = v.datei.replace('.vorschlag', '') // RAUM.vorschlag.md → RAUM.md
      if (v.present && v.text !== null) {
        anyOffen = true
        const w = budgetNote(liveName, v.bytes ?? 0)
        if (w) warnings.push(w.trim())
        out.push(`\n### ${v.datei} (offen) — ${kb(v.bytes ?? 0)} · fp=${fingerprint(v.text)}${w}\n\n${v.text}`)
      } else {
        out.push(`  ${v.datei}: noch keiner · fp=${fingerprint('')} (dieser fp als \`erwartet\` für den ersten)`)
      }
    }
    if (!anyOffen) out.push('  (keiner offen)')

    // Freies Material — nur Name+Grösse, nie Inhalt.
    if (doc.material.length > 0) {
      out.push('\n## Material (nur Grössen, nie Inhalt)')
      for (const m of doc.material) out.push(`  ${m.datei}  —  ${kb(m.bytes)}`)
    }

    if (warnings.length > 0) out.push(`\n## ⚠ Budget-Warnungen\n${warnings.map(w => `- ${w}`).join('\n')}`)
    return out.join('\n')
  }

  server.registerTool(
    'betreten',
    {
      title: 'Eine Front im Büro betreten',
      description:
        'Betritt eine Front (buero/<front>/) und liefert in EINER Antwort alles zum Arbeiten: ' +
        'RAUM.md und LOCKS.md vollständig, aus ROADMAP.md nur die H2-Section "JETZT", dazu ein ' +
        'Inhaltsverzeichnis der übrigen ROADMAP-Sections (nur Grösse), PLAN.md vollständig mit ' +
        'Datei-fp (derselbe wie bei read_vault_document), danach die NOTES.md-Zeilen, die die Front als ganzes ' +
        'Token nennen (letzte 25, Gesamtzahl; 0 Treffer wird gemeldet), dann von ARCHIV.md nur die Grösse ' +
        '(nie den Inhalt) und die Repo-MDs der zugehörigen Werkstatt (nur Grösse). Überschreitet ' +
        'RAUM.md, LOCKS.md, JETZT oder PLAN.md (16 KB) ihr Kontext-Budget, wird das als Warnung ausgewiesen, nicht ' +
        'abgeschnitten. Fehlt eine der Dateien oder die Section JETZT, wird das ausdrücklich als ' +
        'FEHLT gemeldet, nicht still übersprungen. Rein lesend — geschrieben wird mit ' +
        'append_vault_section / replace_vault_section (front-<name>, ROADMAP.md oder ARCHIV.md) ' +
        'bzw. notiz (NOTES.md).',
      inputSchema: {
        front: z
          .string()
          .min(1)
          .max(48)
          .describe(
            'Name der Front, mit oder ohne "front-"-Präfix — "musterkunde" wie "front-musterkunde" ' +
              'treffen dieselbe Front (buero/<front>/). Ein Segment, klein.',
          ),
      },
      annotations: {
        title: 'Eine Front im Büro betreten',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ front }) => {
      // Ein Schlüssel über alle Tools (Umbau 2a, 5b): "front-musterkunde" wird hier
      // auf den nackten Front-Namen normalisiert, mit dem readFront arbeitet.
      const name = front.startsWith('front-') ? front.slice('front-'.length) : front
      const r = await readFront(name)
      if (!r.ok) return fail(r.reason)
      // (11) Backup-Loch rein aus Refs, ohne Netz — hängt auch bei DNS-Ausfall nicht.
      const push = await gitPushPending()
      return done(formatFront(r.doc, push.pending ? push.detail : null))
    },
  )

  server.registerTool(
    'notiz',
    {
      title: 'Notiz an NOTES.md anhängen',
      description:
        'Hängt eine Notiz ans Ende von NOTES.md an der Vault-Wurzel an — der Operator-Scratchpad. ' +
        'Nur Anhängen: kein Ersetzen, kein Löschen, keine Section-Logik. Eine Zeile je Eintrag ' +
        '(Zeilenumbrüche werden zu Leerzeichen kollabiert); Konvention: "Datum · Front · was ' +
        'schieflief · wer bemerkt". Fehlt NOTES.md, wird sie angelegt. Bewusst nicht git-getrackt.',
      inputSchema: {
        block: z
          .string()
          .min(1)
          .max(65536)
          .describe('Die Notiz. Wird auf eine Zeile kollabiert und ans Dateiende gehängt.'),
      },
      annotations: {
        title: 'Notiz an NOTES.md anhängen',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ block }) => {
      try {
        const r = await appendNotes(block)
        if (!r.ok) return fail(r.reason)
        return done(`Angehängt an NOTES.md (${r.abs}). Nur ergänzt, nichts ersetzt.`)
      } catch (err) {
        return fail(`Schreiben fehlgeschlagen, es wurde nichts geändert: ${(err as Error).message}`)
      }
    },
  )

  // ---------- Front-Schreibwege (Umbau 2a) ----------

  server.registerTool(
    'vorschlag',
    {
      title: 'Vorschlag für RAUM.md/LOCKS.md einer Front',
      description:
        'Schreibt einen Vorschlag für RAUM.md oder LOCKS.md einer Front nach ' +
        'buero/<front>/<datei>.vorschlag.md — NIE auf die Livedatei. RAUM.md und LOCKS.md selbst ' +
        'bleiben lesend; der Operator kanonisiert den Vorschlag von Hand. Optimistic Lock wie ' +
        'replace_vault_section: `erwartet` muss dem aktuellen Inhalt der .vorschlag.md entsprechen ' +
        '(leer, wenn noch keine existiert); weicht er ab, wird nichts geschrieben und der Ist-Inhalt ' +
        'zurückgegeben. betreten zeigt offene Vorschläge vollständig.',
      inputSchema: {
        front: z
          .string()
          .min(1)
          .max(41)
          .describe(`Front-Name, ein Segment, klein (Muster ${FRONT_NAME_RE.source}), z. B. "musterkunde".`),
        datei: z
          .enum(['RAUM.md', 'LOCKS.md'])
          .describe('Welche Livedatei der Vorschlag betrifft. Geschrieben wird die zugehörige .vorschlag.md.'),
        neu: z.string().min(1).max(65536).describe('Der vollständige vorgeschlagene Inhalt der Datei.'),
        erwartet: z
          .string()
          .min(1)
          .max(128)
          .describe(
            'Der 16-Hex-Fingerprint der aktuellen .vorschlag.md (betreten zeigt ihn als fp=…). Für die ' +
              'allererste, noch nicht existierende .vorschlag.md ist es der Fingerprint des leeren Inhalts — ' +
              'bei Abweichung schreibt der Server nichts und gibt Ist-Inhalt + aktuellen Fingerprint zurück.',
          ),
      },
      annotations: {
        title: 'Vorschlag für eine Front',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ front, datei, neu, erwartet }) => {
      try {
        const r = await writeVorschlag(front, datei, neu, erwartet)
        if (!r.ok) {
          const body =
            r.current === undefined
              ? r.reason
              : `${r.reason}\n\n--- aktueller Inhalt von ${datei.replace(/\.md$/, '.vorschlag.md')} ---\n${r.current}`
          return fail(body)
        }
        return done(
          `Vorschlag geschrieben: ${r.abs}. Die Livedatei ${datei} ist unverändert — der Operator ` +
            'kanonisiert ihn von Hand.',
        )
      } catch (err) {
        return fail(`Schreiben fehlgeschlagen, es wurde nichts geändert: ${(err as Error).message}`)
      }
    },
  )

  server.registerTool(
    'front_anlegen',
    {
      title: 'Neue Büro-Front anlegen',
      description:
        'Legt buero/<name>/ an: ROADMAP.md mit leerer Section "JETZT", ARCHIV.md mit Section "ARCHIV", ' +
        'dazu RAUM.vorschlag.md und LOCKS.vorschlag.md als Vorschlags-Skelette. RAUM.md und LOCKS.md ' +
        'werden NICHT als Livedatei angelegt — die kanonisiert der Operator aus den Vorschlägen. ' +
        'Existiert die Front bereits, scheitert der Aufruf, nichts wird überschrieben.',
      inputSchema: {
        name: z
          .string()
          .min(1)
          .max(41)
          .describe(`Front-Name, ein Segment, klein (Muster ${FRONT_NAME_RE.source}).`),
      },
      annotations: {
        title: 'Neue Büro-Front anlegen',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const r = await createFront(name)
      if (!r.ok) return fail(r.reason)
      return done(
        `Front angelegt: buero/${name}/ → ${r.files.join(', ')}. ROADMAP.md (## JETZT), ARCHIV.md ` +
          '(## ARCHIV), RAUM/LOCKS nur als .vorschlag.md. Keine Live-RAUM/LOCKS.',
      )
    },
  )

  server.registerTool(
    'material',
    {
      title: 'Freies Büro-Dokument schreiben',
      description:
        'Schreibt ein freies Markdown-Dokument einer Front (buero/<front>/<DATEI>.md) — anlegen oder ' +
        'vollständig überschreiben, ohne Vorschlagsweg, kein Optimistic Lock. Für A1s eigenes Material ' +
        '(z. B. MENU.md, SKRIPT.md, STRATEGIE.md). Der Dateiname muss GROSSBUCHSTABEN-.md sein. Die vier ' +
        'kanonischen Front-Dateien (RAUM/LOCKS/ROADMAP/ARCHIV) sind ausgenommen — sie laufen über ihre ' +
        'eigenen Wege. Schrumpft die Datei gegenüber dem Vorstand, steht das im Antworttext.',
      inputSchema: {
        front: z
          .string()
          .min(1)
          .max(41)
          .describe(`Front-Name, ein Segment, klein (Muster ${FRONT_NAME_RE.source}).`),
        datei: z
          .string()
          .min(1)
          .max(120)
          .describe(`GROSSBUCHSTABEN-.md auf der Front-Wurzel (Muster ${PROJECT_MD_PATTERN}), nicht RAUM/LOCKS/ROADMAP/ARCHIV.`),
        inhalt: z
          .string()
          .min(1)
          .max(1024 * 1024)
          .describe('Der vollständige neue Inhalt der Datei. Überschreibt einen vorhandenen Inhalt komplett.'),
      },
      annotations: {
        title: 'Freies Büro-Dokument schreiben',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ front, datei, inhalt }) => {
      try {
        const r = await writeMaterial(front, datei, inhalt)
        if (!r.ok) return fail(r.reason)
        const sizes = r.created
          ? `neu angelegt, ${kb(r.newBytes)}`
          : `war ${kb(r.oldBytes)}, ist ${kb(r.newBytes)}`
        const shrink =
          !r.created && r.newBytes < r.oldBytes
            ? `  ⚠ GESCHRUMPFT um ${kb(r.oldBytes - r.newBytes)} — war das beabsichtigt?`
            : ''
        return done(`material ${front}/${datei}: ${sizes}.${shrink}`)
      } catch (err) {
        return fail(`Schreiben fehlgeschlagen, es wurde nichts geändert: ${(err as Error).message}`)
      }
    },
  )

  type SectionPatchResult =
    | { readonly ok: false; readonly reason: string }
    | { readonly ok: true; readonly name: string; readonly delta: number; readonly newFingerprint: string }

  server.registerTool(
    'patch',
    {
      title: 'Ein Vorkommen eines Teilstrings ersetzen',
      description:
        'Chirurgischer Schreibweg: ersetzt GENAU EIN Vorkommen des literalen Teilstrings `alt` durch ' +
        '`neu`. Kommt `alt` null- oder mehrfach vor, wird NICHTS geschrieben und die Zahl gemeldet. ' +
        'Mit `section`: innerhalb dieser H2-Section einer schreibbaren Datei (front-ROADMAP/ARCHIV, ' +
        'vault-/brain-Roadmap). Ohne `section`: eine freie material-Datei einer Front ' +
        '(projekt "front-<name>", nicht RAUM/LOCKS/ROADMAP/ARCHIV). Der Fingerprint-Lock (`erwartet`) ' +
        'gilt ZUSÄTZLICH — Eindeutigkeit von `alt` ersetzt keinen Versionsvergleich. Bei Erfolg kommt ' +
        'der NEUE Fingerprint des Ziels zurück (für die nächste Operation ohne Zwischen-Read). Bei ' +
        'Fingerprint-Abweichung gibt patch KEINEN Volltext zurück, nur den aktuellen Fingerprint und ' +
        'den Fall — zum Neulesen genügt das.',
      inputSchema: {
        projekt: z
          .string()
          .min(1)
          .max(120)
          .describe(
            'Mit section: Schlüssel der schreibbaren Datei (z. B. "vault", "front-infra"). Ohne section: ' +
              'die Front als "front-<name>" (freie material-Datei).',
          ),
        datei: z.string().min(1).max(120).describe('Dateiname (z. B. "ROADMAP.md", "ROADMAP-INFRA.md", "MENU.md").'),
        section: z
          .string()
          .min(1)
          .max(300)
          .optional()
          .describe('Exakter H2-Name (ohne "## "). Weggelassen → freie material-Datei der Front.'),
        erwartet: z
          .string()
          .min(1)
          .max(128)
          .describe('16-Hex-Fingerprint des Ziels (Section bzw. ganze Datei), wie read_vault_document/betreten ihn zeigen. Bei Abweichung: nichts geschrieben, aktueller fp im Fehlertext, kein Volltext.'),
        alt: z.string().min(1).max(65536).describe('Der zu ersetzende literale Teilstring. Muss GENAU einmal vorkommen.'),
        neu: z.string().max(65536).describe('Die Ersetzung (darf leer sein = Teilstring entfernen).'),
      },
      annotations: {
        title: 'Ein Vorkommen eines Teilstrings ersetzen',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ projekt, datei, section, erwartet, alt, neu }) => {
      // --- Section-Patch (schreibbare Section) ---
      if (section !== undefined) {
        const found = lookupWritable(projekt, datei)
        if (!found.ok) return fail(found.reason)
        try {
          const outcome = await mutateEntry<SectionPatchResult>(
            found.entry,
            (current): MutationPlan<SectionPatchResult> => {
              const doc = parseDocument(current)
              const hit = findSection(doc, section)
              if (!hit.ok) return { write: null, result: { ok: false, reason: hit.reason } }
              const p = patchSection(doc, hit.section, erwartet, alt, neu)
              if (!p.ok) return { write: null, result: { ok: false, reason: p.reason } }
              return { write: p.text, result: { ok: true, name: hit.section.name, delta: p.delta, newFingerprint: p.newFingerprint } }
            },
          )
          // (2c) patch gibt bei Abweichung keinen Volltext zurück — reason trägt den fp.
          if (!outcome.ok) return fail(outcome.reason)
          const delta = outcome.delta === 0 ? 'gleich viele' : `${outcome.delta > 0 ? '+' : ''}${outcome.delta}`
          return done(
            `Patch: 1 Vorkommen in "${outcome.name}" (${projekt}/${datei}) ersetzt (${delta} Zeilen). ` +
              `Neuer Fingerprint: ${outcome.newFingerprint}. Ausserhalb der Stelle byte-identisch.`,
          )
        } catch (err) {
          return fail(`Schreiben fehlgeschlagen, es wurde nichts geändert: ${(err as Error).message}`)
        }
      }

      // --- Material-Patch (freie Datei, ohne section) ---
      const front = projekt.startsWith('front-') ? projekt.slice('front-'.length) : projekt
      try {
        const r = await patchMaterial(front, datei, erwartet, alt, neu)
        if (!r.ok) return fail(r.reason) // (2c) kein Volltext, reason trägt den fp
        return done(
          `Patch: 1 Vorkommen in ${front}/${datei} ersetzt (war ${kb(r.oldBytes)}, ist ${kb(r.newBytes)}). ` +
            `Neuer Datei-Fingerprint: ${r.newFingerprint}.`,
        )
      } catch (err) {
        return fail(`Schreiben fehlgeschlagen, es wurde nichts geändert: ${(err as Error).message}`)
      }
    },
  )

  return server
}
