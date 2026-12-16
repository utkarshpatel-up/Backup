# AV Backup

Desktop app (macOS + Windows) that turns camera originals on the ProRes and
H.265 SSDs into the house folder structure, names everything from the media
itself, and then proves the two drives match.

```
3017 Dt-16 Aug 2026/
  Adalaj Soneri … General Satsang E. Dt-16-Aug-26 Dur-54m1s/   ← only Dur- is generated
    Adalaj Soneri … - Program.mov                              ← name untouched
    Clips for Insert/
      Cam-01/  Cam A - Wide - Take 1.mov                       ← name untouched
      Cam-02/  …
      Cam-03/  …
    _manifest/   manifest 16-Aug-26 142633.json + .csv
```

## The naming rule

```
02 Coppell Shibir General Satsang E. Dt-06-Aug-26 Dur-1h41m Clips-02/
   Clips for Insert/
   Coppell Shibir General Satsang E. Dt-06-Aug-26 Dur-44m43s Clip-01.MOV
   Coppell Shibir General Satsang E. Dt-06-Aug-26 Dur-56m58s Clip-02.MOV
```

**Master clips are named after the folder they sit in.** The folder's leading
session number is dropped, its total `Dur-` is replaced by the clip's own, and a
`Clip-NN` says which one it is. Whatever the camera called the file
(`SHGINF_S001_S001_T004.MOV`) is discarded.

**The folder's `Dur-` is the total of its master clips**, and a `Clips-NN` token
records how many there are. With a single master there is no `Clips-` or `Clip-`
token and the clip's duration is, by definition, the folder's.

**Cam clips are never renamed.** Everything under `Clips for Insert` keeps the
name it arrived with — case, spaces, punctuation and extension. Only the two
things above are generated.

### How a duration is written

Every `Dur-` follows one rule: **hours + minutes at an hour or over, minutes +
seconds under**, seconds truncated rather than rounded.

| Length | Written |
|---|---|
| 44m 43s | `Dur-44m43s` |
| 54m 1.9s | `Dur-54m1s` |
| 1h 0m 42s | `Dur-1h0m` |
| 1h 41m 41s | `Dur-1h41m` |

A token already on a name is *replaced*, never appended to, so running the
ingest twice over the same folder is a no-op rather than
`… Dur-1h41m Dur-1h41m`.

### Where the folder name comes from

**The structure zip.** A zip holding the folder tree and no footage — the empty
`3017 Dt-16 Aug 2026/… Dt-16-Aug-26/Clips for Insert/Cam-01…03` skeleton. This is
the normal way a job starts. It supplies the session folder's name, the job
folder, and the cam layout; any `Dur-` placeholder it carries is replaced with
the real one. Its empty cam folders are recreated at the destination even when
no clip is assigned to them, because they are part of what the template defines.

The footage never comes from the zip — you point the app at the source drive and
pick it yourself, which is what the date suggestion below is for.

**A folder already on the drive.** If a source already contains the session
folder, the app finds it — by the "Clips for Insert" it holds, failing that a
`Dt-` token in its name — and completes that folder in place instead.

If neither applies, it offers to build a folder from a name you type. That is
the only path where typing is involved.

### What gets copied

**The Cameras page is the decision.** Check each clip to include it and assign a
camera number. Unchecked clips and clips on **Skip** are not copied. Nothing else — no hidden filter, no rule operating behind
the page. Everything loaded stays visible and one click from being included.

The shoot date only chooses each clip's **default**. The session folder states
its date (`Dt-20-Aug-26`), so clips carrying that timestamp arrive selected and
clips from other days arrive on Skip:

```
2026-08-20   8 clips   ★ session date     selected
2026-06-17  24 clips                      loaded, on Skip
```

Clicking a day selects that day and skips the rest; **Select all** takes
everything. A clip you add by hand is always selected, whatever date it carries
— drives frequently lose the original timestamps when footage is copied between
them, so a hand-picked file is trusted over its own metadata.

As a backstop the engine warns if a plan's clips span more than one day.

### Importing camera cards

**Import camera cards** on the Cameras page finds mounted cards and pulls their
clips in one step. Canon XF cards mount as `CanonA_0006`, `CanonB_0021` and hold
their footage at `XFVC/REEL_<n>`; the trailing number differs per card and is not
matched on — the folder structure identifies the card. Matching is
case-insensitive and several reels on one card are all collected.

The **letter identifies the body**, so `CanonA` lands in Cam-01, `CanonB` in
Cam-02, `CanonC` in Cam-03 — already assigned, and still changeable per clip.

Other layouts can be added to `CARD_LAYOUTS` in `sources.py`: each is a volume
prefix plus the folder path inside it.

### Sources and destinations

Each source gets its own destination, chosen on the Sources step and defaulting
to the source drive itself. So the ProRes drive can write to one place and the
H.265 drive to another, or both can organise themselves in place. The app warns
if two sources would write into the same folder.

Footage is selected manually: **Add files…** (multi-select) and **Add a
folder…** are on both the Folder and Cameras steps, alongside a scan of the whole
drive. Picking a folder pulls in every video beneath it.

## Naming and copy controls

The sidebar always identifies **Formal backup** or **Informal backup**. Folder
and Cameras include filename previews, an optional shorter clip-name base, and
individual output filename edits. Keep the original extension. Character counts
turn red above 150; this is a warning threshold, not a filesystem limit. Windows
copies preflight the full destination path (including temporary names) against
260 characters and reject unsupported names before writing. Select a shorter
output root or shorten the names if needed.

**Verification** appears during setup and on the Copy preview. The app remembers
the last selection on this computer. The first backup uses Balanced.

| Mode | Checks on a new copy |
| --- | --- |
| Fast | File size |
| Balanced | Size plus checksums of 4 MiB each at the beginning, middle and end. Files up to 12 MiB are read in full. |
| Full | Size and full checksum of every copy. The source checksum is calculated in the copy stream. |

Fast can miss same-size corruption. Balanced can miss changes outside the samples.
Use Full when you need every byte checked. Same-volume relocations keep the original
file and check its size. When two fresh destinations are on different volumes the
engine can feed both from one read of the card and check both in parallel.

**Start copy** is in the bottom bar on Copy. **Next** and the Verify step become
available only after the current copy completes without failure or cancellation.

## Running it

For automatic macOS dependency installation, Finder launchers, and Apple Silicon
or Intel DMG builds, see [the macOS setup guide](MACOS.md).

```bash
npm install
npm start
```

Requires Python 3.9+ and ffmpeg on `PATH`. On macOS: `brew install ffmpeg`.
On Windows, install Python from python.org (the `py` launcher is supported) and
install an FFmpeg build, then add its `bin` folder to `PATH`. `python`, `py -3`,
and `python3` are all detected automatically.
If ffprobe lives somewhere unusual, the app has a **Locate ffprobe** button and
remembers the choice.

## The five steps

1. **Sources** — import the structure zip, then add the drives. Removable drives
   are listed automatically (never your system disk), or point at a folder. Press
   *Probe codecs* and it ffprobes the largest files on each drive and assigns
   ProRes / H.265 roles, showing its confidence and reasoning. Roles are always
   yours to override, and one source can be marked **Structure** to act as the
   template. Each footage source gets its own destination picker. Folders and
   `.zip` archives can be added too; a zip is extracted to a temp folder with
   its original timestamps restored, because the naming depends on them.
2. **Folder** — edit and preview the imported structure before copying: the job
   folder, session folder, camera-folder names, and camera-folder count. The
   generated `Dur-` remains visible in bold. Tick one master clip, or several if the session was
   recorded in more than one file; the names they will be given are shown. Every footage drive gets its own Scan / Add files /
   Add a folder controls, and files from the session date are suggested. Pick the
   master from any drive — the one it sits on becomes the drive you assign cams
   against. Only clips long enough to plausibly be the program recording are
   listed here, since a shoot's short camera clips would bury it; the full list
   is one click away. Then choose move vs copy.
3. **Cameras** — every loaded clip with length, codec, resolution and
   last-modified time, and the cam it goes to. **Import camera cards** refreshes
   the list from the cards mounted right now, removing files from cards that were
   ejected, and pre-assigns the current clips by card. **Auto-suggest by camera**
   splits loose clips by resolution, frame rate and codec. The selected camera
   clips are copied to both destination drives automatically.
   *Auto-suggest* groups by resolution + fps + codec as a starting point.

4. **Copy** — the full plan is shown first: the folder rename, and every clip
   with the cam folder it lands in. Nothing is written until you press Start.
   Progress shows throughput and ETA and can be cancelled mid-file.
5. **Verify** — compares the session folders (and the SD card, if you add it).

### How the two destination drives stay aligned

You assign each camera-card clip once. The same selected source clip is copied to
both destination drives, while each drive uses its own selected master recording.
Files on Skip, whole-drive scan results, recycle-bin contents, and selected master
clips can never enter the camera-copy plan.

## Event schedule → Excel sheet

The **Event schedule → Excel sheet** card on the Sources page turns an event's
schedule into an Excel file of its own (`Event_Schedule_<dates>.xlsx`), laid out
exactly like the Raw Satsang Master (ID, folder/session numbers, date, activity,
place, topic, event type, language). Each schedule gets a new file; the master
itself is never opened or changed — it was only the reference for the format.

- **Any format, fully offline.** Pictures (JPG/PNG) and PDFs are read with
  Tesseract on this computer, English + Gujarati; no internet and no AI. The
  poster's ruled table is found in the pixels and each cell is read on its own,
  including faint borders. On supported bilingual posters the reader checks
  English dates and times separately from Gujarati titles and retries uncertain cells.
  Word, Excel and CSV schedules are read directly.
- **Review imported pictures.** Use the file selector beside **Show original**
  to compare each JPG or PNG with the editable schedule. Click the image to zoom.
  Previews stay in memory on this device. After restarting, use **What was read**
  for the extracted text. Check flagged dates, Gujarati spellings and venues.
- **Multiple posters.** Import different versions together to check for possible
  duplicate events or conflicting times. Warnings describe the original import.
  Both versions remain in the grid until you untick or edit the unwanted rows.
  Photos without their own schedule heading continue the previous poster.
- **House rules.** Each day takes the next folder number in its series (Formal
  and Informal are separate); Formal sessions are M/E (M1, M2 … when a half has
  several), Informal 1, 2, 3 by time; breaks are left out; a multi-day shibir
  with no times gets M and E each day. Schedule wording maps to the master's
  values (સોનેરી સત્સંગ → Soneri Satsang, "પ્રશ્ન - PMHT" → "with PMHT MHTs",
  ભાદરણ → Trimandir, Bhadran …). A second event type or language goes on its
  own row underneath, as in the master.
- **Compare pairs.** Load existing data in Report. Under Topic, the count shows how
  often the exact topic and complete event set occur together in HD and 4K
  recordings dated March 2013 onward. The year shows the latest use.
  Suggestions prefer 2017 onward, then matching context, recent years and
  frequency. “New to HD history” means no exact pair in that period.
  Older recordings remain searchable in Report. Choose a related pair to copy
  both fields into this session. Suggestions do not edit historical records.
  Corrections follow the same title and subtitle, including book numbers.
- **Nothing silent.** Every row is editable before saving; cells the rules could
  not be sure of are highlighted with the reason. Corrections are remembered and
  offered next time.
- **Durations from the drive.** *Fill durations from drive…* reads each filed
  session's total duration, clip count and camera count (folder number + M/E tag
  or session number).

Rules live in `renderer/schedule-logic.js`, OCR in `electron/schedule-ocr.js`,
and the drive scan and .xlsx writer in `python/vingest/master_sheet.py`.

## Design decisions worth knowing

**Size differences between drives are not errors.** The whole point of the two
SSDs is that they hold different encodings. The comparison only treats a size
difference as a fault when *both sides are the same codec family*; across
families it is reported as expected. The same goes for the container: the two
drives often write `.mov` and `.mp4` for one shot, so the extension is left out
of the matching key and a difference is reported as information rather than a
missing file. What it does check strictly is duration, presence and folder tree.

**Resuming an interrupted backup.** Reconnect the same cards and drives at the
same paths. Select Resume backup or restart the app and choose Review backup.
The local recovery record contains the approved plan, file identities and session
selections. Nothing resumes without confirmation. Removing the record leaves media
in place. A changed file or destination can require rebuilding the plan.

Recovery works file by file. An interrupted file starts over. The engine checks
existing copies against their sources with full checksums before skipping them in
every mode. A conflicting destination is preserved. Review conflicts before retrying.
A failed rename or manifest keeps the job incomplete.

**The folder is renamed last, and only on success.** Renaming first would
invalidate the source paths of everything inside it; renaming after a failure
would stamp a finished-looking name on an incomplete folder. So the clips are
filed first, and the `Dur-` token goes on only once every file has landed and
verified. Cancel or fail partway and the folder keeps its original name, which
is also the signal to run it again.

**A cancelled copy leaves no half-file wearing a real name.** Files are written
to `.vingest-part` and published only after the selected checks pass.
A retry cleans up temporary files belonging to that interrupted job.

**An empty zip is not an empty import.** A structure template is nothing but
folders, and zip archives store folders in two different ways — some write a
directory entry per folder, others store only file paths and leave the folders
implied. Both are recognised, and folders are created before any file is
extracted, so a template made by either kind of tool imports correctly.

**Manifests are excluded from comparison.** Each session folder gets a
`_manifest/` JSON + CSV recording what was copied, with durations, codecs and
statuses. They differ per drive by design, so the comparison skips them.

## Packaging

PyInstaller does not cross-compile — build on each OS you ship for.

```bash
python3 -m pip install pyinstaller xxhash
python3 scripts/build_python.py                      # engine only
python3 scripts/build_python.py --with-ffmpeg /opt/homebrew/bin   # self-contained
npm run dist:mac      # macOS setup + tests + self-contained DMG; see MACOS.md
```

On Windows (PowerShell), the equivalent self-contained build is:

```powershell
py -3 -m pip install pyinstaller xxhash
npm install
npm run bundle:python -- --with-ffmpeg C:\ffmpeg\bin
npx electron-builder --win
```

The installer is written to `dist/`. Build the Windows installer on Windows:
PyInstaller cannot create a Windows engine executable from macOS or Linux.

Bundling ffmpeg makes the app work on a machine with nothing installed; check
that FFmpeg's LGPL/GPL terms suit how you distribute it. Without `--with-ffmpeg`
the target machine needs ffmpeg on `PATH`.

## Tests

```bash
python3 -m venv .venv && .venv/bin/pip install pytest xxhash
.venv/bin/python -m pytest tests/ -q
npm run test:renderer
npm run test:electron   # isolated real-Electron local-mode smoke; needs a desktop
tests/db/run.sh         # sync database rules, on a throwaway local PostgreSQL 16+
```

156 Python tests plus 19 renderer tests covering duration formatting,
the camera-selection safety boundary, the "filenames are never changed"
contract, session-folder detection, `Dur-` correction and idempotency, the
rename-only-on-success guarantee, structure-template import (both zip layouts,
plus path-escape refusal), per-source destinations, the same-day footage
suggestion and its two refusal cases, camera-card discovery, stale-card refresh,
master-clip naming and multi-clip totals, every `Dur-` token shape, exFAT
case-insensitive de-duplication,
legacy cross-drive pairing, `.mov`/`.mp4` tolerance, comparison severity rules, and the
cancel-leaves-no-partial-file guarantee. Tests needing real media are skipped
automatically when ffmpeg is absent.

## Architecture

Electron shell → `electron/python-bridge.js` → Python engine over JSON-lines
stdio. The renderer is sandboxed: `contextIsolation` on, no Node integration,
and a narrow preload API. All media work (ffprobe, copying, hashing, comparing)
happens in Python; long jobs run on worker threads so Cancel is always
responsive.

| Module | Role |
|---|---|
| `python/vingest/structure.py` | Finding the session folder a source already carries |
| `python/vingest/naming.py` | Token construction, parsing, sanitising |
| `python/vingest/probe.py` | ffprobe wrapper, codec-family classification, role assignment |
| `python/vingest/sources.py` | Volume detection (mac/Win/Linux), zip handling, eject |
| `python/vingest/ingest.py` | Safe selection checks, plan building, copy execution |
| `python/vingest/integrity.py` | Streaming copies, verification and exclusive file placement |
| `python/vingest/recovery.py` | Recovery records and restart checks |
| `python/vingest/compare.py` | Snapshots, fast comparison, checksum verification |
| `python/vingest/hashing.py` | xxhash with a stdlib blake2b fallback |
| `python/vingest/report.py` | Session manifests |
| `python/vingest/master_sheet.py` | Schedule tables, drive scan and the event's .xlsx |
| `python/vingest/server.py` | JSON-lines RPC loop |

## Updates

From 1.7.0 the app checks GitHub Releases at start-up and offers new versions in the
sidebar, with the version's notes from [CHANGELOG.md](CHANGELOG.md). To publish one, see
[docs/RELEASING.md](docs/RELEASING.md).

## Team account usage

Join the team's ZeroTier network, then open **Account**, enable team mode, enter the team
server's ZeroTier address (for example `http://10.147.20.5:8090`; see
[docs/POCKETBASE_SETUP.md](docs/POCKETBASE_SETUP.md)), save, and sign in. New people choose
**Create account**; it has no access until the maintainer adds it. Never put the
PocketBase superuser password in the app. Local
schedules are not imported automatically. **Preview local import…** shows the schedules,
rows, report records and duplicate warnings before confirmation; the original local
files stay unchanged. A remembered local XLSX report source is parsed as part of this
explicit import. Use **Sync now** to retry a connection and review pending/held entries.

All operators can edit all team schedules and add/remove rows. Conflicts show alternatives;
choose one, then edit the schedule normally. Whole-schedule deletion/restoration requires
an admin who is online.

A prepared backup pauses schedule editing and account/server changes. Finish it, or use
**Account → Put aside prepared backup** when it is idle. Failed/cancelled copies remain
prepared for retry. Completion is saved against the revision used for preparation, so a
remote edit or deletion becomes a conflict. Closing the app saves locally first and does
not wait for an upload.

Sign out before changing servers or turning team mode off. Unsent account drafts stay
encrypted and are isolated from the next person; local files reappear only when local
mode is explicitly restored. Offline account access uses the encrypted cache:
**revocation cannot be discovered until the server is reached**. Once discovered, access
locks and unsent drafts are held. Machine paths and preferences stay local.

## Known limits

- Team sync is opt-in through **Account**; local files remain the default. It runs on a
  PocketBase server on an office computer, reached over ZeroTier: see
  [setup](docs/POCKETBASE_SETUP.md), the [protocol](server/SYNC_CONTRACT.md) and
  [client status/testing](docs/SYNC_CLIENT_STATUS.md). A real PocketBase install, Windows
  and a second physical device remain unverified.
  Deleted schedules are listed only on devices that previously saw them; fresh-device
  deleted-history listing is not available.
- Cam assignment is manual by design, with auto-suggest as a hint only.
- Checksum verification between the ProRes and H.265 drives is meaningless
  (different encodings); use it to verify a copy against its own source.
- Zip sources extract to a temp folder, so a large zip needs the free space.
- One structure template applies to the whole job; per-drive templates are not
  supported (and have never been needed, since both drives hold the same shoot).
