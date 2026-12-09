# Profile move tool (row 216, step 1.5)

`move-jenny-storage.ps1` moves Jenny's profile (default `%APPDATA%\jenny`) to another drive (default
`G:\Jenny\profile`), verifies the copy, rewrites the saved absolute paths with `remap-config.js`, and leaves
a tombstone (`profile-moved.json`) at the old location. Plan (archived): `docs/archive/STORAGE_OFF_SYSTEM_DRIVE_2026-12-06.md`.

It never deletes the original: the old profile is renamed to `<Source>.pre-move-<yyyyMMdd>` and stays until
you remove it. It stops no process: it lists what is running and refuses.

## Run it

Windows PowerShell 5.1, from a process started outside the Claude desktop app package (the preflight refuses
inside it), with Jenny, the dev launcher, Strata and the engines closed.

```powershell
# Dry run: preflight, inventory, would-be config changes, the plan. Changes nothing in the profile.
powershell.exe -NoProfile -File scripts\dev\storage-move\move-jenny-storage.ps1

# The move. Ends with the line VERIFICATION PASSED and exit code 0.
powershell.exe -NoProfile -File scripts\dev\storage-move\move-jenny-storage.ps1 -Execute
```

Parameters: `-Source`, `-Destination`, `-LogDir` (default `%TEMP%\jenny-storage-move`), `-MinFreeGB` (200), `-Execute`,
`-NoUserVariable` (rehearsals only: skips the `JENNY_PROFILE_DIR` user variable). The log, the robocopy log and
`manifest-<stamp>.txt` land in `-LogDir`. A dry run writes only there (plus a short-lived probe file in `%APPDATA%`).

`remap-config.js` can be run alone: `node scripts\dev\storage-move\remap-config.js --old <dir> --new <dir>
--profile <dir> [--dry-run]`. It writes `<file>.pre-move.bak` beside each file it changes.

## Roll back

- Failure in steps 2 to 6: the tool renames the source back by itself; the destination copy is left for inspection.
- Failure in step 7 or 8, or a later change of mind (Jenny closed):

```powershell
[Environment]::SetEnvironmentVariable('JENNY_PROFILE_DIR', $null, 'User')
Remove-Item -LiteralPath "$env:APPDATA\jenny\profile-moved.json"
Remove-Item -LiteralPath "$env:APPDATA\jenny"          # the folder now holds only the tombstone
Rename-Item -LiteralPath "$env:APPDATA\jenny.pre-move-<yyyyMMdd>" -NewName jenny
```

The copy on the destination stays until you decide what to do with it.
