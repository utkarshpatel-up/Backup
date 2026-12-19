# Changelog

Each release's section is what the app shows under "What's new" when it offers that
update. Add a `## <version>` section here before pushing the version tag (see
[docs/RELEASING.md](docs/RELEASING.md)); the release build stops if it is missing.

## 2.2.3

- **Repair a schedule row without recopying.** Choose “Rename backed-up folder to this row” and select the existing session. AV Backup refreshes duration, clip count and camera count even when the name already matches. Backups started from a row also read the finished session directly. A warning appears if a clip duration is unavailable.
- **Add camera clips to one or both formal backups.** From Event schedule or Sources, Clips only looks for the matching copy on another drive. If you need to select a folder, pick the first session once. Review the paths and choose “Both drives” or “Only this one”. Informal backups still use one destination.

## 2.2.2

- **Mac backups to exFAT drives.** Fixed an error that could stop a master move or prevent a copied clip from reaching its final name.
- **Informal backups on Windows and Mac.** AV Backup now checks that the renamed session folder is the same folder before writing its manifest, even when the drive changes its folder ID.
- **Resume an unfinished backup.** If 2.2.1 reported a manifest failure after moving your clips, leave the folder in place and choose Review backup, then Resume backup. AV Backup checks the drive and file identities before reusing the moved clips.
- **Schedule review.** The original image stays hidden after you turn it off. Date edits and refreshes also preserve the selected image and zoom.
- **Copy engine.** Reopening a Mac window starts a fresh engine. Restart is blocked during active operations, and unexpected stops show more diagnostic information.

## 2.2.1

- **Review schedules alongside the original poster.** Zoom in, switch between images and check possible duplicates or conflicting details before saving.
- **Read English and Gujarati schedules offline.** Improved recognition of table rows, dates, times and Aptavani book numbers. Check highlighted entries against the original image.
- **Keep Event Type and Topic consistent.** Compare pairs from your loaded HD and 4K report history since March 2013. Suggestions prioritise recordings from 2017 onward. Select a pair to fill both fields without changing past records.
- **Keep corrections specific.** Similar titles with different subtitles or book numbers no longer share corrections automatically.

## 2.2.0

- **Choose a verification mode.** Balanced is the new default. It checks file size and samples the beginning, middle and end. Fast checks size only. Choose Full to verify every copied byte. The app remembers your choice. Same-drive moves are checked by size.
- **Copy to two drives in parallel.** Compatible destinations can share one read from the camera card.
- **Resume an interrupted backup.** Reconnect the original drives and cards, reopen AV Backup and review the saved plan. Interrupted files start over. Existing copies must match by content before they can be skipped.
- **Protect existing footage.** Conflicting files are preserved. Cancelled checks, missing drives, failed folder renames and manifest errors no longer report a successful backup.

## 2.1.5

- **Excel exports import into Frappe.** Save .xlsx (Event schedule) and Save as Excel (Report) now head the four backup columns with Frappe's own names: Vatsalya Bkp Device, Amba Video Bkp Device, HDD Bkp Device and Off-Site Bkp Device, so Frappe's Data Import matches them. The app itself still shows Vatsalya Backup, Amba Video Backup, HDD Backup and Disaster Recovery Backup, in the same order. Sheets saved by 2.1.3–2.1.4 under the old names still read back.

## 2.1.4

- **Informal: a second camera tidies the first.** When clips are added to a session whose clips were filed in the session folder itself (one camera), and the new ones go to a camera folder, the earlier clips now move into Cam-01, renamed Cam-01 … Clip-001 in recording order. Same drive, so nothing is copied; every move shows on the Copy page first. Works with Import camera card, Add files, Add a folder and Clips only.
- **Build plan and Import camera card are faster.** Each clip is read once while the app is open, instead of again on every plan and rebuild. A changed file is read again.
- **Session folder "Access is denied".** The rename now waits up to about 15 seconds for Explorer's thumbnails and the virus scan to let go. If the folder is still open, the copy's result names what has it open (e.g. VLC, Explorer windows) and offers **Rename now** and **Close application(s) & rename** — no need to copy again. Explorer windows move to the folder above; other programs are asked to close as their own close button would, so nothing is forced.

## 2.1.3

- **Backup columns in the Event schedule and the Report:** Vatsalya Backup, Amba Video Backup, HDD Backup and Disaster Recovery Backup, typed in at archive time with the team's drive names. Each is editable, suggests the names already used (the app's own list), and has a filter. Both Save .xlsx and Save as Excel include them for upload to Frappe. A cell the schedule leaves empty is not a difference from Frappe; a different drive is.
  - **Team server:** copy the new `server/pb_hooks/avb_core.js` to the office PocketBase and restart it before anyone fills these in; until then a row with one filled in will not sync.
- **Pick a drive in one click:**
  - Informal **Output directory**: click the line (or Choose…) for the drives as chips, or Choose folder….
  - H264 MM Backup **Output folder**: Choose folder… (usually the server) or a drive's root.
  - Event schedule **Fill durations from drive…**: a drive chip reads that drive; anywhere else on the row chooses a folder.
  - Sources **Rename & fix clip counts** and **Compare a drive to the duration list**: click anywhere on the card to choose the drive or folder.
- **H264 MM Backup works the same from the Event schedule and from Sources.** From Sources it takes the name of the row whose backup is set up (with the same folder-number warning), else the imported structure; it never reuses last time's name, and it will not name the copy after an Informal session.
- **H264 MM Backup reads only the top folder of the SD card**, where the HyperDeck records. Other folders on a card are left out; if the top folder has no clips, it looks deeper and says so.

## 2.1.2

- **Sources: click a drive's row to add it.** Anywhere on a detected drive's row adds it as a source; click again to take it off. No need to aim for Use as source.
- **Sources: pick the output destination from chips.** Each source still writes to its own drive. Click its Output destination line (or Change…) to show every drive as a chip: a chip writes the job to that drive's root, Choose folder… to a folder on one. Reset goes back to its own drive.
- **No of cameras now counts cameras added later.** A camera added on the Cameras page after the first copy, or with Clips only from Sources on another day, now updates the schedule row's duration, clips and cameras from the drive.
- **Event schedule: the Cam folders column is gone.** No of cameras, the count on the drive after the backup, is the only camera column; hover its header for what it means. The Cam folders numbers at the top still set up a new backup's folders.
- **Rename backed-up folder to this row is safer.** A job folder or a whole drive is refused (choose the session folder inside it). Formal or Informal comes from the row, so a Formal session's insert clips always keep their card names, and an Informal row will not rename a folder laid out as Formal.
- **H264 MM Backup: open the folders to check.** After the copy, Open the H264 folder and the card shows the output folder in one window and the HyperDeck card in another, as after a Formal or Informal backup.

## 2.1.1

- **Help: the big picture** now starts with the Event schedule, which comes before every backup; the two drives can be SSDs or HDDs; and a new last step shows the archive: the ProRes drive's folders go to LTO tape, the H.265 drive's to an external HDD.
- **Help: Reading the names** is in three parts: what Formal and Informal share (the Raw Video ID, and the job folder: one per day, in two number series), then Formal, then Informal — with the Informal session folder, and clips in a Cam-NN folder or straight in the session folder.

## 2.1.0

- **New Help page** (? Help in the sidebar) for anyone new to the team's backup scheme, drawn rather than written out:
  - **The big picture:** what is recorded at an event (ProRes and H.265 recorders, the HyperDeck, cameras, audio and drone cards), what AV Backup does with it, and where it ends up: two identical SSDs, the H264 folder, the Report and Frappe.
  - **Formal or Informal**, side by side: what each is, its IDs, folder numbers and folder layout.
  - **Reading the names:** the Raw Video ID, job and session folders, masters, Informal clips and H264 files, each part coloured with what it means.
  - **Where the files go**, **How to…** (nine everyday jobs as step-by-step chains), and **Report colours**.
  - It opens even while a copy runs.
- **Topic, Place Detail and City boxes no longer hang.** Their lists held tens of thousands of values (every topic in the report), more than the built-in drop-down can handle: it was slow to open, hard to pick from, and could freeze until the app was restarted. They now show the 50 closest matches as you type, best first; ↑/↓ to move, Enter or a click to pick, Esc to close. The Report's filter and edit boxes work the same way.
- **Report: No of cameras is no longer compared.** Frappe's import has no No of cameras column yet, so an uploaded entry always reads back without it. A schedule row matching Frappe in everything else now shows white, as existing data, instead of purple, and Save as Excel leaves it out.

## 2.0.10

- **Tick clips from the keyboard on the Cameras page.** ↑/↓ move a highlight through the clips shown, **Space** ticks or unticks the highlighted clip, and **Shift+↑/↓** ticks every clip you pass, for a run of clips in one go. Home/End jump to the first or last clip. After a click, the keys carry on from that clip. With a filter on, only the clips shown are stepped through.
- **Eject card with one shortcut: Ctrl+Alt+E** (Cmd+Alt+E on the Mac). It works from Explorer too, while AV Backup is open. Select the SD card in Explorer (This PC), or open it, and press the shortcut. Pressed in AV Backup itself, it ejects the camera cards of the backup on screen. A Windows notification says "Safe to remove M:" or why it could not. Also in the new **Drive** menu.
- **Ejecting is blocked only where it matters.** A drive the running job reads or writes is never ejected: a copy, the H264 MM Backup, Verify against the card. **Compare** reads only the folders it compares, so the camera card can be ejected while it runs. Windows' own drive is never ejected.
- If Ctrl+Alt+E is already taken by another program, the shortcut is Ctrl+Alt+J instead; the Drive menu shows which one.

## 2.0.8

- **Rename backed-up folder to this row: Informal clips are renamed too.** Every clip in every camera folder takes the row's name, as the backup names it: Cam-01 … Clip-001, numbered by date modified, and a session's only clip without a number. Clips that still had a camera's own name (C0007.MP4) are renamed as well, and the folder's Clips- count is corrected.
- **Formal: the Entry / Welcome / Exit masters are renamed too**, keeping their "Pujyashree's Entry" in place of the topic. Camera clips in Clips for Insert keep their card names, as before.
- **A session in the wrong job folder moves to the row's.** When its job folder holds other sessions, or the row's job folder is already on the drive, the session moves into the row's job folder (made when missing) instead of staying behind. The other sessions stay where they are, and a job folder left empty is removed. The move stays on the same drive, so nothing is copied. A job folder holding only this session is still simply renamed.

## 2.0.7

- **H264 MM Backup: ticked clips are numbered without gaps.** Untick a clip and the ones you keep are numbered Clip-01, 02, 03 … in card order. An unticked clip stays in the list as "not copied", so you can tick it again.
- **Event schedule: M before E on the same date.** When the schedule is sorted by date, a folder's sessions on one day always show in M, then E order (1, 2 … for Informal), however the rows were read or added.

## 2.0.6

- **H264 MM Backup: copy only the clips you tick.** Each clip in the list has a tick box, with a tick-all box on top. With nothing ticked, every clip is copied as before. Clips keep their numbers from the whole card.
- **H264 MM Backup shows the transfer speed** and the time left while copying.
- **Informal with one camera: clips go straight into the session folder.** When an Informal session has one camera folder at most, its clips are filed into the session folder (Root) instead of Cam-01, and no empty Cam-01 is left. Insert a second card or press Add Cam-02 to use camera folders again.
- **Rename a backed-up folder to an event schedule row.** Right-click a row and choose **Rename backed-up folder to this row…**, pick the session folder, and choose whether to rename its copy on the other drive too. You see every change before anything is renamed. The folder keeps its Dur- and Clips-, the masters named after it are renamed too, and the job folder is renamed only when this session is the only one in it. The row then takes its duration and clip count from the renamed folder.
- **Pujyashree's Entry / Welcome / Exit keep the event.** Ticking one of these now gives "Anand JJ Pujyashree's Entry E. …" instead of dropping the JJ (and GP, PP the same way).

## 2.0.5

- **Event schedule opens in date order.** Every time you open a schedule, the rows are sorted by date, oldest first (D ▲). Sorting by Y, M or D now uses the whole date, so the end of one month no longer comes after the start of the next. Click the D header to switch between oldest first, newest first and the schedule's own order.
- **Durations come from the ProRes / SSD drive.** When a backup finishes, the row's duration is read from the ProRes destination first, then from a drive named like SSD-01, SSD-09 or SSD 15, then from any other destination.
- **Adding camera clips uses the SSD drives first.** When you add camera clips to a session that is already backed up and it is on several drives, the SSD-named drives take the clips and give the row its duration, including the value shown before the copy finishes.

## 2.0.4

- **See what the Excel file had for a purple row.** In the report, a purple "Schedule · replaces existing" row now has a ▸ in front of its Raw Video ID. Click it to show the entry from the existing data (Excel) underneath, with the cells that differ highlighted.
- **Keep one of the two.** Right-click a purple row, or the Excel entry under it:
  - **Keep the Excel entry** asks first and lists every change, then changes the event schedule row to match. The row turns white on every computer and **Save as Excel** leaves it out.
  - **Keep the event schedule entry** leaves it purple, ready to upload to Frappe.
  - When the dates differ, Keep the Excel entry is greyed out: change the date on the event schedule row yourself, since it can renumber the schedule.
- **New schedules start after every folder already used.** The first Formal and Informal folder numbers of a newly read schedule now come after every folder the team's schedules use, including sessions added later with **Add unplanned session**, and after the report's own folders. Pressing **Save .xlsx** is no longer needed to keep them right.
- **Right-click on the event schedule explains itself.** While a backup is set up but not finished, the schedule is locked; right-clicking a row now says so and how to put that backup aside, instead of doing nothing. Right-clicking a row that isn't ticked says to tick it first.

## 2.0.3

- **Report: schedule rows already in Frappe show as normal.** After uploading the event schedule to Frappe and reading the downloaded report back in, a session that is exactly the same in both now shows in normal white text instead of purple "Schedule · replaces existing". **Save as Excel** leaves it out, so it is not uploaded twice. If anything differs, the schedule's version is still shown in purple. The **Source** filter still finds these rows under **In both**.

## 2.0.2

- **Starting a backup from the event schedule after Only camera clips.** After an **Only camera clips** job, starting the next backup of the same type (Formal or Informal) from the event schedule kept the old clips-only job, so **Next** on the Sources page stayed greyed out. Each backup started from the schedule now begins fresh.
- **Only camera clips keeps the session's date and your camera choices.** The Cameras page now uses the date in the chosen session folder's name from the moment it opens, so clips from another day are flagged correctly. Going on to the Folder step no longer picks a master or clears the cameras you had assigned.

## 2.0.1

- **H264 MM Backup.** A new backup for the HyperDeck Studio Mini's H.264 recording of a Formal master, for the multimedia team. Open it from the new card under **Only camera clips** on the Formal Sources page, or right-click a Formal row on the Event schedule. Each file is named exactly like the H.265/ProRes masters with the folder number in front, for example `3058 Adalaj Soneri Satsang E. Dt-17-Oct-26 Dur-44m43s Clip-01.mp4`, and only the files are copied, flat into one folder on the server, an HDD or an SSD. Clips are numbered from the HyperDeck Studio Mini SD card itself, so a card that split the recording differently is still numbered correctly. Every file is checked after copying, and nothing is ever overwritten. This copy is never counted in a session's duration or in the report, so it cannot be saved inside a job folder.
- **Right-click menu on the event schedule.** **Clips only** and **H264 MM Backup** are on a row's right-click menu (or the keyboard's Menu key) instead of buttons, so the schedule shows more columns. A row whose backup started and did not finish has an orange dot on its Start backup button.

## 2.0.0

- **Team server.** No new server files in this version, but the team server needs the files from 1.10.0 or later, or entries with Remarks are refused.
- **Schedules with dark cells are read.** A schedule whose dates or title sit on a dark (navy or maroon) background, such as the JJ 119 Anand PDF, came out empty. It is now read in full, from the PDF or from a picture saved from it.
- **Several files as one schedule.** Choose or drop several pictures and PDFs at once; they are read together into one schedule.
- **Event in Informal folder names.** A backup started from the event schedule now names an Informal session folder with its event, for example `Adalaj Diwali Pujyashree's Informal Satsang with Sankul Dt-09-Nov-26`.
- **Shorter names for three events.** Gurupurnima, Janma Jayanti and Pranpratishtha are written GP, JJ and PP in folder and clip names. The report and the sheet keep the full words.
- **No empty Cam-01 folders.** A backup started from the event schedule makes a camera folder only when that camera's clips are copied, for Formal and Informal.
- **Removing the structure stops a schedule backup in Formal too**, as it already did in Informal.
- **Filter and sort the event schedule.** Every column has a filter box under its header, and clicking a header sorts by it (again to reverse, a third time for the schedule's own order). Only what is shown changes.
- **Ctrl+D, as in Excel.** In the event schedule and the report, Ctrl+D (Cmd+D on a Mac) fills a cell from the cell above.
- **Schedule titles.** Give a schedule your own title, at the top of the open schedule or in Past schedules. It is shared with the team; leave it empty to use the file name.
- **Copy a report entry to the event schedule** with the ⧉ button by its Raw Video ID. The date, folder number, duration and number of clips are not copied; set the date on the new row.
- **Suggestions when correcting the report.** The edit box offers the values already in the report, as the event schedule does.
- **Faster typing with a team account.** After each entry is saved, only the changed rows are redrawn instead of the whole page, so the event schedule and the report no longer freeze for a moment after every entry.
- **Remarks on re-import.** Importing the report file to the team again fills in empty fields, such as Remarks, on entries the team already has. Values that are already filled in, and corrected (orange) cells, are kept, and no conflicts are made.
- **Camera cards open sorted by Type** (by Kind on a Mac) when you open them after a copy.
- **Slim scrollbars** that follow the light or dark theme.

## 1.10.1

- **Update the team server first.** Copy the new `server/pb_hooks` files to the PocketBase server and restart it before anyone uses this version. With the old server files, corrected (orange) report cells stay on the computer that made them and never reach the others.
- **History for each entry.** On the Report page, click the Raw Video ID of a blue (event schedule), purple or orange (corrected) row to see every change made to that entry, who made it, and when. The History card on the Account page is gone.
- **Corrected rows stand out.** A row with corrected cells now shows its Raw Video ID in orange too.
- **Mark as uploaded.** After you upload the orange rows to Frappe, press Mark as uploaded on the Report page. The orange is removed on every computer and the corrected values stay; Save as Excel no longer includes those rows.
- **Failed uploads are shown.** The Report page now says when changes could not be uploaded, so other computers do not have them.
- **Refused changes are sent again by themselves.** A change the old server refused is sent again on each sync until the updated server accepts it. You no longer need to retry it on the Account page.

## 1.10.0

- **Update the team server first.** Copy the new `server/pb_hooks` files to the PocketBase server and restart it (see docs/POCKETBASE_SETUP.md) before anyone uses this version. Until then, saving a Remarks note or a corrected report cell is refused by the old server.
- **Signed-in name in the top bar.** After you sign in, the Account button shows your name. Open it for Dashboard or Log Out. If the maintainer did not set a display name for you, the name you gave when creating the account is used.
- **Frappe Report button** on the Report page opens the Frappe site.
- **Recent e-mails when signing in.** The e-mail box offers the last 10 e-mails used on this computer. Passwords are never saved.
- **Remarks column.** The event schedule and the report now have a Remarks column. It is read from imported Excel files, saved to the team, and included when you export the report.
- **History.** The Account page lists what each team member changed: who changed which value from what to what, and which entries were imported.
- **Correct imported report entries.** Double-click a cell of the existing data to change it. Corrected cells turn orange and sync to every computer; type the original text back to remove the orange. "Save as Excel" on the Report page saves every orange (corrected), purple (replaces an existing entry) and blue (from a schedule) row, ready to upload to Frappe.

## 1.9.1

- **Team server status in the sidebar.** A new box above the engine status shows whether this computer is on the team's ZeroTier network and whether the PocketBase server is running, with a button to the Account page. The "Set Cloudflare DNS & restart" button is gone; it is no longer needed.
- **Sort the event schedule by Raw number.** Choose Ascending or Descending; changing a row's Raw (folder) number moves it into place straight away.
- **Missing cameras are caught before copying.** The Cameras page lists each camera the structure expects as received or missing. If one is missing, Start copy asks you to confirm before going ahead with a partial session.
- **A copy that will not fit is stopped before it starts.** The Copy step names the drive and how many GB are short. When a drive would be left nearly full, you get a warning.
- **Conflicts are easier to read.** Each sync conflict is shown as a small table: the current value, the incoming one and your draft, with the differences highlighted.
- **Sign-in remembers your e-mail.** The password is never saved. Use "Forget e-mail" to clear it.
- 1.9.0 was not released; this version contains everything listed above.

## 1.9.0

- **Team server status in the sidebar.** A new box above the engine status shows whether this computer is on the team's ZeroTier network and whether the PocketBase server is running, with a button to the Account page. The "Set Cloudflare DNS & restart" button is gone; it is no longer needed.
- **Sort the event schedule by Raw number.** Choose Ascending or Descending; changing a row's Raw (folder) number moves it into place straight away.
- **Missing cameras are caught before copying.** The Cameras page lists each camera the structure expects as received or missing. If one is missing, Start copy asks you to confirm before going ahead with a partial session.
- **A copy that will not fit is stopped before it starts.** The Copy step names the drive and how many GB are short. When a drive would be left nearly full, you get a warning.
- **Conflicts are easier to read.** Each sync conflict is shown as a small table: the current value, the incoming one and your draft, with the differences highlighted.
- **Sign-in remembers your e-mail.** The password is never saved. Use "Forget e-mail" to clear it.

## 1.8.0

- **The team server is now a PocketBase server on an office computer, reached over ZeroTier.**
  Account mode no longer uses Neon, so it no longer depends on the network's DNS or on
  reaching the internet. Each computer joins the team's ZeroTier network, then in
  **Account → Advanced settings** enters the one **Server address** (for example
  `http://10.147.20.5:8090`) and signs in. Your schedules and report records are not
  lost: local files are untouched, and anything unsent stays encrypted on this computer.
- **After updating, account mode is off until you enter the new server address**, and you
  sign in again with an account on the new server (the maintainer adds it).
- A failed connection now names the reason, for example `(EHOSTUNREACH)`, so it is clear
  whether ZeroTier or the server is the problem.

## 1.7.4

- **Sign-in and sync work when the network's DNS is down.** If the computer's DNS server
  times out, AV Backup now looks the server up through Cloudflare instead, so Account
  sign-in and sync keep working without changing the computer's DNS settings or breaking
  names on the local network.

## 1.7.3

- **Redesigned Account, sign-in and create-account pages.** They now fit narrow and wide
  windows alike.
- **Typing and focus are kept** when the app refreshes in the background, so a form you
  are filling in is no longer interrupted.
- **Reports and schedules render faster** when the lists are large.
- **Cloudflare DNS setup for Windows and macOS.** The app can set the computer's DNS to
  Cloudflare. It asks for administrator permission and restarts only AV Backup, not the
  computer.

## 1.7.2

- **Sign in and Create account are separate.** The Account page shows one form at a
  time, and hides them once you are signed in.
- **Account errors name the reason** in more cases, including when the Mac's Keychain
  refuses access.

## 1.7.1

- **Exported Excel files import into Frappe.** A schedule or report export with a
  continuation row (an extra event type or language) was refused by Frappe's Data
  Import ("Row has less values than columns"). Exports now open the same way as the
  official Raw Satsang Master.

## 1.7.0

- **Updates from inside the app.** The sidebar says when a new version is out, shows
  what changed, and installs it. On Windows it downloads only what changed and installs
  on restart. On a Mac it downloads the installer and opens it; drag AV Backup into
  Applications to finish. This version is the last one you install by hand.
- **Team account (optional).** Sign in under Account to share event schedules and report
  records with the team, through Neon. Local files keep working without it.
- **Import an existing data report into the team.** On the Report page, **Import file
  to team…** asks for the Excel file, previews it and uploads it; large sheets (17,000
  rows and more) upload in the background. The Account page shows how many changes are
  left to send.
- **Sync no longer stops after a quiet spell.** The team server pauses when idle; the
  app now waits for it to start and carries on, instead of asking you to sign in again.
- **Account messages say what went wrong**, such as "The team server could not be
  reached", instead of one general message.
- **Event schedule:** several events per row, and session numbers follow added sessions.
- **Report:** export.
- The Frappe connection is gone: no database key is kept on this computer.
