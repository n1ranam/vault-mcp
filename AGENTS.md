# vault-mcp — AGENTS.md

## MISSION

MCP-Server, über den A1 (claude.ai) den Vault erreicht: **lesend** auf eine
musterdefinierte Auswahl von Vault-Markdown (Namensräume, statische Projekte,
`demo-<name>`, `front-<name>`; je Projekt GROSSBUCHSTABEN-.md + `.cockpit/`-Triple),
**schreibend** nur auf eigenes Territorium — `ROADMAP-*.md` (Muster) +
`brain/ROADMAP-ARCHIV.md`, je Front ROADMAP.md/ARCHIV.md, NOTES.md (anhängen),
Front-Vorschläge (`.vorschlag.md`) und freies Front-Material. Custom Connector in
claude.ai; A1 liest Roadmaps/LOCKS/NOTES/Layer/Projekt-MDs selbst und pflegt seinen
Denk-/Entscheidungsspeicher direkt, statt alles in den Chat zu kopieren.

**Territorien (Operator-Entscheid 30.07.):** A1 die ROADMAP-Dateien · A2
`.cockpit/TODO.md` je Projekt · Operator `NOTES.md`, `LOCKS.md`, Layer-Files. Der
Server setzt nur die erste Zeile durch. Eigener Prozess/Codebase, **nicht der
Cockpit-Reader** (bleibt auf `127.0.0.1:4310`, L01/L02); `vault-mcp` erscheint selbst
im Cockpit, bis es `.cockpit/`-Daten trägt.

## DESIGN-INTENT

Der Server ist eine Tür mit genau einem Schlüsselbund, keine Dateisystem-Brücke.

- **Kein Pfad kommt je aus einem Request.** Der Client sendet ein Schlüssel-Paar
  `(projekt, datei)` bzw. einen Front-Namen; der Server schlägt in einer beim Boot
  kompilierten Tabelle nach oder enumeriert per `readdir`. Unbekannt → Fehler mit
  Liste, kein Fallback, kein `path.join` aus Eingabedaten. Ein `../../.ssh/id_rsa`
  steht schlicht nicht in der Tabelle und matcht kein Muster.
- **Schreiben ist eng, nicht allgemein.** Section-Tools schreiben nur in eine
  vorhandene H2 (Ist-Vergleich); Vorschläge landen nie auf der Livedatei; Material
  ist der eine Freitext-Weg, bewusst auf A1s eigene GROSSBUCHSTABEN-.md unter einer
  Front begrenzt. **Keine Lösch-Operation, nirgends.**
- **Alles hinter Auth** (Gate vor dem MCP-Layer, auch für `initialize`).
- **Fehlend ist ein Zustand, kein Fehler** (`NOT_PRESENT`). Das Listing enumeriert
  primär, was real auf der Platte liegt.

## STOP-KRITERIEN / NON-GOALS

- **Schreibpfad bleibt eng.** Neue `ROADMAP-*.md` nur über `create_roadmap`
  (O_EXCL), neue Fronten nur über `front_anlegen` (O_EXCL). Weiterhin kein Löschen,
  keine neuen Sections, kein Überschriften-Rename.
- **`LOCKS.md` niemals über Section-Tools beschreibbar** — Vault-Wurzel wie Front.
  Locks sind der Schutz GEGEN Drift; A1 schlägt vor (Front: `vorschlag`), der
  Operator spricht aus.
- **`RAUM.md` einer Front nur lesend.** Änderungen laufen über `vorschlag` →
  `RAUM.vorschlag.md`, der Operator kanonisiert.
- **`NOTES.md` append-only, einzeilig** (`notiz`/`appendNotes`, eigener Guard). Als
  einzige Steuerungsdatei nicht git-getrackt, wird bei Bedarf angelegt.
- **Keine Pfad-Parameter, keine Rekursion.** `readdir` immer EIN Verzeichnis je
  Ebene: vault-Roadmaps aus `~/ceo/`, Demos aus `clients/_demos/`, Fronten aus
  `buero/`, je Projekt-/Front-Wurzel ein `readdir`. `.cockpit/` wird nicht
  enumeriert (feste Schlüssel).
- **Kein Vercel-Deployment** (Cloud-Function kann `~/ceo` nicht lesen), **kein DCR**
  solange CIMD trägt, **kein Anfassen** von `cockpit/server/reader.mjs`, Cockpit-
  Frontend, `.cockpit/`-Dateien, L01, L02.

---

## ALLOWLIST — was der Server liest

Alles in [src/allowlist.ts](src/allowlist.ts), dem einzigen Ort mit Dateipfaden.
**Feste Pfade (6)**, drei Namensräume, plus Muster:

| projekt | datei | Ziel |
|---|---|---|
| `vault` | LOCKS.md, NOTES.md, CLAUDE.md (fest) + `ROADMAP-*.md` (Muster `^ROADMAP-[A-Z0-9-]{2,24}\.md$`, `readdir`) | `~/ceo/` |
| `harness` | CLAUDE.md | `~/.claude/CLAUDE.md` |
| `brain` | HARNESS.md, ROADMAP-ARCHIV.md (letztere zusätzlich beschreibbar) | `~/ceo/brain/` |

**Projekte & Räume — Muster statt Aufzählung:**

| projekt | Wurzel | Auflösung |
|---|---|---|
| z. B. `beispiel-tool` | `~/ceo/system/<root>/` | statisch aus `projects.json` (gitignored, Vorlage `projects.example.json`; fehlt/ungültig → FATAL, kein leerer Start) |
| z. B. `nordlicht`, `kurzname` | `~/ceo/products/<root>/` | statisch. Eigen-Repos, seit Step 15 (21.08.) hier. Schlüssel darf vom Ordner abweichen (`kurzname` → `products/langer-ordnername`) |
| z. B. `musterkunde` | `~/ceo/clients/<root>/` | statisch, NICHT unter `_demos/` (Operator-Entscheid 22.08.): Kundenordner ohne eigenes Repo (getrackt im Vault, kein eigenes Remote) und aus `_demos/` gehobene Kunden, die keine Pitch-Ordner mehr sind — statischer Schlüssel, trifft `demo-<name>` nicht |
| `demo-<name>` | `~/ceo/clients/_demos/<name>/` | Muster `^demo-([a-z0-9][a-z0-9-]{0,40})$` |
| `front-<name>` | `~/ceo/buero/<name>/` | Muster `^front-([a-z0-9][a-z0-9-]{0,40})$` |
| `vault`/`brain`/`clients`/`products`/`system` | Namensraum-Wurzeln | GROSSBUCHSTABEN-.md auf der Wurzel |

Fronten (`front-<name>`) sind wie Demos ein Muster-Namespace (ein Ordner unter
`buero/` = eine Front), ohne `.cockpit/`-Triple. **Der Schlüssel `front-<name>` gilt
über alle Tools**; `betreten` nimmt ihn mit oder ohne `front-`-Präfix. Der NACKTE
Projektname (z. B. `musterkunde`) zeigt dagegen auf ein etwaiges gleichnamiges
Kunden-Repo (`clients/musterkunde`), NICHT auf die Front.

**Dateien — musterbasiert:** lesbar ist jede **GROSSBUCHSTABEN-.md**
(`^[A-Z0-9][A-Z0-9-]*\.md$`) auf der Projekt-/Front-Wurzel plus die drei
`.cockpit/`-Dateien. Die Grossbuchstaben-Bedingung schliesst `.env`,
`settings.json`, `*.jsonl` und die Front-`*.vorschlag.md` (Punkt vor „vorschlag")
konstruktiv aus. `PROJECT_FILES` (11 Kanon-Namen) ist nur noch
Discoverability-Boden, NICHT das Zugriffs-Gate.

**Ausgeschlossen** — doppelt (nicht in der Tabelle *und* `assertSafePath` bricht den
Boot ab): `settings*.json`, `.env`, `.jsonl`, `.git/`, `node_modules/`, `dist/`, …
**Zweite Linie** (`resolveChecked`, vor jedem Zugriff): der Realpfad muss unter
`~/ceo` oder `~/.claude` bleiben (fängt nachträgliche Symlinks ab), Limit 1 MiB.

---

## TOOLS

Zwölf Tools, lesen und schreiben getrennt. Lese- und Schreib-Tools nehmen `projekt`
als String (kein `z.enum`); die Grenze trägt `lookup`/`lookupWritable`/`isWritable`,
nicht das Schema.

| Tool | Params | readOnly | destructive |
|---|---|---|---|
| `list_vault_documents` | `projekt?` | ✔ | – |
| `read_vault_document` | `projekt`, `datei`, `section?` | ✔ | – |
| `grep_project` | `projekt`, `muster`, `ignoreCase?`, `dateien?` | ✔ | – |
| `betreten` | `front` (mit/ohne `front-`) | ✔ | – |
| `append_vault_section` | `projekt`, `datei`, `section`, `block` | – | – |
| `replace_vault_section` | `projekt`, `datei`, `section`, `erwartet`, `neu` | – | ✔ |
| `create_roadmap` | `name` | – | – |
| `notiz` | `block` | – | – |
| `vorschlag` | `front`, `datei` (RAUM/LOCKS), `neu`, `erwartet` | – | ✔ |
| `front_anlegen` | `name` | – | – |
| `material` | `front`, `datei`, `inhalt` | – | ✔ |
| `patch` | `projekt`, `datei`, `section?`, `erwartet`, `alt`, `neu` | – | ✔ |

**Optimistic Lock = Fingerprint (Teil 7, Regel 04.10.).** `erwartet` bei `replace`/`patch`/
`vorschlag` ist der **16-Hex-Fingerprint** (`sha256(canonical)[:16]`), nicht der Volltext,
und wird **nur ausgegeben, wo A1 schreiben kann**: `read_vault_document` je schreibbarer
Section bzw. Datei-fp bei material, `betreten` für JETZT/TOC/Vorschläge — RAUM/LOCKS ohne
`section` führen bewusst KEINEN (nur lesend, Änderung via `vorschlag`). **Erfolg:** `replace`
und `patch` liefern den neuen Ziel-fp (keine Zwischen-Reads in einer Patch-Kette, Teil 2c).
**Abweichung:** `patch` nennt nur fp + Fall (KEIN Volltext), `replace`/`vorschlag` geben
Ist-Volltext **plus** fp (dort baut A1 neu — das Netz aus Teil 7).

`read_vault_document` liefert fehlend `NOT_PRESENT`; bei beschreibbaren Dateien trägt
der Kopf die H2-Liste mit fp je Section, optionales `section` nur den H2-Rumpf
(`findSection`). KB als **(Datei)** beschriftet (betreten misst die **(Section)**, Teil
13). `grep_project` sucht nur in `listEntriesLive` — ein/mehrere Literal-Substrings
(ODER, kein Regex), optional ±N Kontext (max 5), kein Pfad-Parameter; Ausgabe bei 64 KB
gedeckelt (Teil 9).

`betreten` (Aggregat einer Front): RAUM.md + LOCKS.md voll, aus ROADMAP.md nur die H2
`JETZT` (mit fp), **PLAN.md voll mit Datei-fp** (= material-fp/`erwartet` für patch; fehlt →
`FEHLT`; nie `FRONT_CANON`, nicht doppelt unter Material), danach NOTES-Zeilen der Front (ganzes Token, letzte 25, 0 gemeldet), TOC der übrigen Sections (mit fp) +
Werkstatt-Repo-MDs (nur Grössen), ARCHIV.md nur als Grösse, **Vorschläge VOLLSTÄNDIG mit fp** (auch der Leer-fp, wenn noch
keiner — für den ersten `vorschlag`), **freies Material nur als Name+Grösse** (nie
geladen). Steht der lokale HEAD vor origin: eine **Backup-Zeile** (aus Refs, kein Netz,
Teil 11). Budget-Warnung (weich) via `FRONT_BUDGETS` (RAUM 3 / LOCKS 2 / JETZT 10 / PLAN 16 KB),
auch für `.vorschlag.md`. Werkstatt aus dem `werkstatt:`-Feld im RAUM-Frontmatter
(Inline-Schlüssel/-Liste/`keine`/`[]`; fehlt → `FEHLT`), nur echte Projekt-Repos — ihre
Repo-MDs liest A1 regulär per `read_vault_document` (Werkstatt-Leserecht, Teil 10).

`create_roadmap` legt `~/ceo/ROADMAP-*.md` aus fester Fünf-H2-Vorlage an (O_EXCL).

---

## SCHREIBWEG

Ziel-Allowlist ist das Prädikat `isWritable` in
[src/allowlist.ts](src/allowlist.ts), hart im Code:

- **vault:** Muster `^ROADMAP-[A-Z0-9-]{2,24}\.md$` unter `~/ceo/` + genau
  `brain/ROADMAP-ARCHIV.md`. Neue Roadmaps nur über `create_roadmap`.
- **Fronten:** einer Front genau ROADMAP.md und ARCHIV.md, über dieselben
  Section-Tools. **Jede ARCHIV.md trägt die Section `ARCHIV` als letzte H2** — der
  eine Schlüssel über alle Fronten (Bestand per Nachzug angehängt, nie
  überschrieben; `front_anlegen` legt sie so an). RAUM.md/LOCKS.md nur lesend.

Daneben die schmalen Sonderpfade (nicht `isWritable`):

- **`notiz`/`appendNotes`** — nur anhängen an `NOTES.md` (Wurzel), kein replace/delete, atomar.
- **`vorschlag`/`writeVorschlag`** — schreibt NUR `buero/<front>/RAUM.vorschlag.md`
  bzw. `LOCKS.vorschlag.md` (fester Suffix, `VORSCHLAG_SOURCES`), nie die Livedatei.
  Fingerprint-Lock gegen die `.vorschlag.md`; bei Abweichung nichts, Ist zurück.
- **`front_anlegen`/`createFront`** — `mkdir buero/<name>/` + vier Dateien mit
  O_EXCL: ROADMAP.md (`## JETZT`), ARCHIV.md (`## ARCHIV`), RAUM.vorschlag.md und
  LOCKS.vorschlag.md (Skelette). KEINE Live-RAUM/LOCKS. Bestehende Front nie umgebaut.
- **`material`/`writeMaterial`** — freie GROSSBUCHSTABEN-.md unter einer Front, anlegen
  oder überschreiben, kein Lock, keine Vorlage; kanonische Front-Dateien (`FRONT_CANON`)
  ausgenommen. Gibt alte/neue Grösse zurück, ein Schrumpfen steht im Antworttext.
- **`patch`** (Teil 8) — ersetzt GENAU EIN Vorkommen eines literalen Teilstrings; mit
  `section` in einer Section (`patchSection`), ohne in einer material-Datei
  (`patchMaterial`). 0 oder >1 → nichts, mit Zählung. Fingerprint zusätzlich.
- **`gitPushPending`** (Teil 11, lesend) — vergleicht `.git/refs/heads/main` mit
  `refs/remotes/origin/main` (loose+packed), rein aus Refs, **kein child_process/fetch**.
  Bewusste `.git`-Ausnahme: feste Pfade, nie aus Request, nur SHAs. Speist die Backup-Zeile.

**Section-Auflösung** ([src/sections.ts](src/sections.ts)): exakter H2-Treffer nach
Kanonisierung (NFC, LF, keine Trailing-Spaces). `replace` ersetzt ganz `core`, `patch`
genau ein Vorkommen im Roh-`core` (fp über kanonisiertem `core`). Überschrift/`head`/`tail`
bleiben, keine NEUE Section (v1).

**Absicherung** (`mutateEntry` / Sonderpfade): Realpath-Guard · Datei-Sperre gegen
lost update · temp+`rename` (atomar) · Dateimodus bleibt · 64 KiB/Block, 1 MiB/Datei ·
Byte-Delta ins stderr-Log.

---

## AUTH

Eigener Authorization Server, kein Upstream-IdP. **Consent per Passphrase**
(`/authorize`, Host der `client_id`-URL als Relying Party, SHA-256 +
`timingSafeEqual`, 8 Versuche / 15 min). **CIMD statt DCR** (nur wenn die
AS-Metadaten `client_id_metadata_document_supported: true` UND `"none"` melden).
**`VAULT_MCP_ALLOWED_CLIENT_HOSTS`** (Default `claude.ai`) pinnt das CIMD-Dokument
(nur https, kein Redirect, keine privaten Hosts). **Token:** JWT HS256 (`jose`),
Access 1 h (`aud` = Resource-URL, RFC 8707), Refresh 30 d mit Rotation, State im
Speicher. Nur ein Transport-401 mit `WWW-Authenticate: Bearer … scope="vault:read"`
löst den Connect-Flow aus.

---

## TECH-SPEC

Node ≥20.6, TypeScript (strict, `noUncheckedIndexedAccess`), ESM.
`@modelcontextprotocol/sdk` 1.30, Express 5, `jose` 6, `zod` 4.

| Datei | Rolle |
|---|---|
| [src/config.ts](src/config.ts), [src/projects.ts](src/projects.ts) | ENV bzw. `projects.json` validieren, Start abbrechen statt halb konfiguriert |
| [src/allowlist.ts](src/allowlist.ts) | Lese-Tabelle, Schreib-Prädikat, Front-Wege, Guards, atomarer Write — einziger Ort mit Pfaden |
| [src/sections.ts](src/sections.ts) | H2-Sections finden/anhängen/ersetzen + `canonical` — reine Textlogik |
| [src/tokens.ts](src/tokens.ts) | JWT ausstellen/prüfen, Refresh-Rotation |
| [src/oauth.ts](src/oauth.ts) | Metadaten, CIMD, Consent, `/token` |
| [src/mcp.ts](src/mcp.ts) | McpServer + zwölf Tools |
| [src/server.ts](src/server.ts) | HTTP-Wiring, 401-Gate, Origin-Check, Health |
| [src/stdio.ts](src/stdio.ts) | stdio-Einstieg, ohne config/OAuth |

fs-Zugriffe: lesend `readFile`/`realpath`/`stat`/`readdir` (plus die feste `.git`-Ref-
Ausnahme in `gitPushPending`); schreibend (`writeFile`/`rename`/`unlink`/`mkdir`)
`mutateEntry`, `createRoadmap`, `appendNotes`, `writeVorschlag`, `createFront`,
`writeMaterial`, `patchMaterial` — alle Realpfad-geprüft. Kein `child_process`, keine DB.

**launchd-Autocommit — Betriebsumgebung dieser Installation, NICHT im Repo.** Skript
(ausgerollt unter `~/.local/bin/`, die Quelle liegt nicht öffentlich und wird von Hand synchron
gehalten) und Plist gehen nicht ins öffentliche Repo (13.12.). Läuft täglich 13:00 und 23:00, verpasste Termine
holt launchd beim Aufwachen nach; committet Wurzel-`ROADMAP-*.md` (Regex), `brain/ROADMAP-ARCHIV.md`,
alle `.md` unter `buero/` plus gelöschte getrackte Dateien derselben Grenze, nie `git add -A`; pusht.
**Meldeweg:** scheitert der Push nach drei Versuchen endgültig, schreibt der Lauf genau einmal
`$HOME/Desktop/VAULT-PUSH-FEHLGESCHLAGEN.txt` (Zeit, Zahl ungepushter Commits, Abhilfe: von Hand
`git push origin main`, dann löschen); überschreibt, Meldefehler geschluckt, Exit 2 bleibt. Liegt
bewusst bis zum Löschen: ihr Dasein ist der Befund, sie trägt den letzten Fall, die Reihe das Log.

**Transport:** ein `buildMcpServer()`, zwei Einstiege — **stdio** als Desktop-Default
(lokaler Prozess, kein Tunnel/OAuth), **HTTP** als Rückweg (stateless, `Origin` fehlt
oder == `BASE_URL`, bindet `127.0.0.1`). **Nach jedem Build: Desktop-Neustart nötig**
(stdio lädt `dist/` neu) — Rebuild allein genügt nicht.

**Risikolage:** Was den Ausfall begrenzt: (1) die **Passphrase** (ohne sie kein Token). (2) **Git** —
alle Roadmaps + Front-MDs getrackt, über `git checkout` rücknehmbar; NOTES.md bewusst
ausgeschlossen. (3) **Die Form** — kein Löschen, keine neuen Sections, Vorschläge nie
auf der Livedatei: der Schaden eines Fehlgriffs ist ein überflüssiger Absatz oder eine
verwerfbare `.vorschlag.md`. Setup: `cp projects.example.json projects.json` (echte Zuordnung eintragen), `npm install && npm run build`; stdio über
`claude_desktop_config.json` (`mcpServers.ceo-vault` → `dist/stdio.js`), HTTP über `.env`.
