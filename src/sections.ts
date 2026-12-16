// sections.ts — H2-Sections finden, anhängen, ersetzen.
//
// Reine Textlogik, kein fs, kein Netz. Der Server enumeriert die vorhandenen
// H2-Überschriften und verlangt vom Client einen exakten Treffer aus dieser
// Liste — dieselbe Konstruktion wie der readdir-Weg bei L02: der Server zählt
// auf, der Client wählt aus. Kein Offset, kein Fuzzy-Match, kein Fallback.
//
// Invariante, auf der alles steht: ausserhalb der Ziel-Section wird kein Byte
// angefasst. Deshalb wird der Rumpf einer Section in `core` (Inhalt) und `tail`
// (die Leerzeilen bis zur nächsten Überschrift) zerlegt — `tail` bleibt immer
// unverändert stehen, damit der Abstand zur Folge-Section erhalten bleibt.

import { createHash } from 'node:crypto'

const H2 = /^## (.*)$/
const FENCE = /^\s*(```|~~~)/

/**
 * Fingerprint eines Textes für den Optimistic Lock (Umbau 2b, Teil 7): die ersten
 * 16 Hex von sha256 über den KANONISIERTEN Text. Derselbe Kanon wie der frühere
 * Volltext-Vergleich (NFC, kein Trailing-Whitespace, keine Leerzeilen aussen) — das
 * Verhalten des Locks ändert sich nicht, nur der Wert, den der Aufrufer reproduzieren
 * muss, schrumpft von der ganzen Section auf 16 Zeichen. 16 Hex = 64 Bit: gegen
 * versehentliche Kollision (Operator editiert parallel) weit jenseits des Nötigen;
 * ein Angriffsmodell gibt es hier nicht (A1 ist vertraut).
 */
export function fingerprint(text: string): string {
  return createHash('sha256').update(canonical(text), 'utf8').digest('hex').slice(0, 16)
}

/** Normalisiert einen vom Client gelieferten Fingerprint für den Vergleich. */
function normalizeFingerprint(fp: string): string {
  return fp.trim().toLowerCase()
}

/** Literale Teilstring-Zählung (kein Regex). Leeres `alt` zählt 0. */
function countLiteral(haystack: string, needle: string): number {
  if (needle === '') return 0
  return haystack.split(needle).length - 1
}

/**
 * Kanonisiert Text für den Vergleich: Unicode NFC, LF, keine Leerzeichen am
 * Zeilenende, keine Leerzeilen aussen.
 *
 * Das ist ausdrücklich KEIN Fuzzy-Match — zwei Texte, die identisch aussehen,
 * sollen identisch zählen. Ein unsichtbares Leerzeichen am Zeilenende darf einen
 * Optimistic Lock nicht scheitern lassen; sonst rät der Client blind nach.
 */
export function canonical(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '')
}

export interface Section {
  /** Überschriftentext ohne "## ". */
  readonly name: string
  /** Index der Überschriftenzeile. */
  readonly headingIndex: number
  /** Leerzeilen zwischen Überschrift und Inhalt. Struktur, kein Inhalt. */
  readonly head: readonly string[]
  /** Der Inhalt, ohne Leerzeilen aussen. Nur das hier ist ersetzbar. */
  readonly core: readonly string[]
  /** Leerzeilen bis zur nächsten Überschrift. Struktur, kein Inhalt. */
  readonly tail: readonly string[]
}

export interface ParsedDocument {
  readonly lines: readonly string[]
  readonly sections: readonly Section[]
}

/** Liest die H2-Struktur. Überschriften in Code-Fences zählen nicht. */
export function parseDocument(text: string): ParsedDocument {
  const lines = text.split('\n')
  const headingIndices: number[] = []
  let inFence = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (FENCE.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence && H2.test(line)) headingIndices.push(i)
  }

  const sections: Section[] = headingIndices.map((headingIndex, n) => {
    const name = (H2.exec(lines[headingIndex] ?? '')?.[1] ?? '').trim()
    const end = headingIndices[n + 1] ?? lines.length
    const body = lines.slice(headingIndex + 1, end)

    // Leerzeilen aussen sind Layout, nicht Inhalt — sie überleben jede Operation
    // unverändert, damit der Abstand zur Überschrift und zur Folge-Section bleibt.
    let from = 0
    while (from < body.length && (body[from] ?? '').trim() === '') from++
    let cut = body.length
    while (cut > from && (body[cut - 1] ?? '').trim() === '') cut--

    return {
      name,
      headingIndex,
      head: body.slice(0, from),
      core: body.slice(from, cut),
      tail: body.slice(cut),
    }
  })

  return { lines, sections }
}

export type SectionLookup =
  | { readonly ok: true; readonly section: Section }
  | { readonly ok: false; readonly reason: string }

/** Exakter Treffer nach Kanonisierung. Mehrdeutigkeit ist ein Fehler, keine Wahl. */
export function findSection(doc: ParsedDocument, wanted: string): SectionLookup {
  const target = canonical(wanted)
  const hits = doc.sections.filter(s => canonical(s.name) === target)

  if (hits.length === 1) return { ok: true, section: hits[0] as Section }

  const list = doc.sections.map(s => `"${s.name}"`).join(', ')
  if (hits.length > 1) {
    return {
      ok: false,
      reason:
        `Der Section-Name "${wanted}" kommt in dieser Datei ${hits.length}-mal vor und ist damit ` +
        'nicht eindeutig. Die Datei muss der Operator entzerren, bevor hier geschrieben werden kann.',
    }
  }
  return {
    ok: false,
    reason:
      `Unbekannte Section "${wanted}". Vorhandene H2-Sections dieser Datei: ${list}. ` +
      'Exakt einen dieser Namen verwenden — neue Sections legt der Operator an, nicht dieses Tool.',
  }
}

/** Nur die Namen, in Dateireihenfolge. */
export function sectionNames(doc: ParsedDocument): readonly string[] {
  return doc.sections.map(s => s.name)
}

/** Der aktuelle Inhalt einer Section, so wie ihn `erwartet` treffen muss. */
export function sectionContent(section: Section): string {
  return section.core.join('\n')
}

/** Setzt nur den `core` neu. `head` und `tail` werden immer wieder angelegt. */
function rebuild(doc: ParsedDocument, section: Section, newCore: readonly string[]): string {
  const end =
    section.headingIndex + 1 + section.head.length + section.core.length + section.tail.length
  return [
    ...doc.lines.slice(0, section.headingIndex + 1),
    ...section.head,
    ...newCore,
    ...section.tail,
    ...doc.lines.slice(end),
  ].join('\n')
}

/** Block-Text auf Kernzeilen normalisieren: keine Leerzeilen aussen, LF, NFC. */
function blockLines(block: string): readonly string[] {
  const cleaned = canonical(block)
  return cleaned === '' ? [] : cleaned.split('\n')
}

export type WriteOutcome =
  | { readonly ok: true; readonly text: string; readonly addedLines: number; readonly newFingerprint?: string }
  | { readonly ok: false; readonly reason: string; readonly current?: string }

/** Hängt einen Block ans Ende der Section, mit genau einer Leerzeile Abstand. */
export function appendToSection(doc: ParsedDocument, section: Section, block: string): WriteOutcome {
  const added = blockLines(block)
  if (added.length === 0) {
    return { ok: false, reason: 'Der Block ist leer — nichts zu schreiben.' }
  }
  const core = section.core.length === 0 ? [...added] : [...section.core, '', ...added]
  return { ok: true, text: rebuild(doc, section, core), addedLines: added.length }
}

/**
 * Ersetzt den Inhalt einer Section — nur wenn `erwartet` dem Ist entspricht.
 *
 * Die Überschrift selbst bleibt stehen: sie umzubenennen wäre Struktur schaffen,
 * und das ist in v1 bewusst zu.
 */
export function replaceSection(
  doc: ParsedDocument,
  section: Section,
  erwartet: string,
  neu: string,
): WriteOutcome {
  const current = sectionContent(section)
  // Umbau 2b, Teil 7: `erwartet` ist jetzt der Fingerprint (16 Hex), nicht mehr der
  // Volltext. Harter Schnitt, keine Doppelannahme — ein alter Volltext scheitert hier
  // laut und bekommt unten den Ist-Volltext PLUS den aktuellen Fingerprint zurück.
  if (normalizeFingerprint(erwartet) !== fingerprint(current)) {
    return {
      ok: false,
      reason:
        `Die Section "${section.name}" hat sich geändert oder der Fingerprint stimmt nicht — ` +
        '`erwartet` muss der 16-Hex-Fingerprint der Section sein (siehe read_vault_document / ' +
        'betreten), nicht der Volltext. Es wurde NICHTS geschrieben. Aktueller Inhalt und ' +
        `Fingerprint (${fingerprint(current)}) stehen unten: darauf aufsetzen und erneut versuchen.`,
      current,
    }
  }
  const replacement = blockLines(neu)
  if (replacement.length === 0) {
    return {
      ok: false,
      reason:
        'Der neue Inhalt ist leer. Eine Section zu leeren ist eine Löschung — dieses Tool löscht nicht.',
    }
  }
  return {
    ok: true,
    text: rebuild(doc, section, replacement),
    addedLines: replacement.length - section.core.length,
    // (2b/2c) neuer Fingerprint des Ziels, damit eine Folge-Operation nicht erst
    // neu lesen muss (Section-core nach dem Ersetzen = replacement).
    newFingerprint: fingerprint(replacement.join('\n')),
  }
}

export type PatchOutcome =
  | { readonly ok: true; readonly text: string; readonly delta: number; readonly newFingerprint: string }
  | { readonly ok: false; readonly reason: string; readonly count?: number }

/**
 * Patch innerhalb einer Section (Umbau 2b, Teil 8): ersetzt GENAU EIN Vorkommen des
 * literalen Teilstrings `alt` durch `neu`. 0 oder >1 Vorkommen → nichts, mit Zählung.
 *
 * Der Lock aus Teil 7 gilt ZUSÄTZLICH: `erwartet` (Fingerprint) muss zum Ist passen,
 * Eindeutigkeit von `alt` ersetzt keinen Versionsvergleich. Gesucht und ersetzt wird
 * im ROHTEXT der Section (das, was read/betreten zeigt) — nicht kanonisiert, damit
 * der vom Client kopierte `alt` byte-genau trifft. `neu` wird über eine Funktion
 * eingesetzt, damit `$`-Sequenzen darin NICHT als Ersetzungsmuster gedeutet werden.
 */
export function patchSection(
  doc: ParsedDocument,
  section: Section,
  erwartet: string,
  alt: string,
  neu: string,
): PatchOutcome {
  const current = sectionContent(section)
  if (normalizeFingerprint(erwartet) !== fingerprint(current)) {
    // (2c) patch gibt bei Abweichung KEINEN Volltext zurück — der aktuelle Fingerprint
    // plus die Fallbenennung reichen zum Wiederaufsetzen; der Volltext (15 KB) ist der
    // teure Teil, den Teil 7/8 gerade vermeiden sollen. (replace/vorschlag behalten ihn.)
    return {
      ok: false,
      reason:
        `FINGERPRINT-ABWEICHUNG in "${section.name}": \`erwartet\` passt nicht auf den Ist. ` +
        `NICHTS geschrieben. Aktueller Fingerprint: ${fingerprint(current)} — damit erneut lesen/patchen.`,
    }
  }
  const count = countLiteral(current, alt)
  if (count !== 1) {
    return {
      ok: false,
      reason:
        count === 0
          ? `KEIN TREFFER: der Teilstring kommt in "${section.name}" nicht vor — nichts geschrieben.`
          : `MEHRDEUTIG: der Teilstring kommt in "${section.name}" ${count}-mal vor — nichts geschrieben. ` +
            'Mehr Kontext in `alt` aufnehmen, bis es genau einmal passt.',
      count,
    }
  }
  const newCoreText = current.replace(alt, () => neu)
  const newCore = newCoreText.split('\n')
  return {
    ok: true,
    text: rebuild(doc, section, newCore),
    delta: newCore.length - section.core.length,
    newFingerprint: fingerprint(newCoreText),
  }
}
