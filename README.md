# myls-dumper

Tampermonkey userscript for Brightspace/D2L sites that downloads every file in a course's Content tree into one zip, keeping the module folder structure. For personal archival of courses you're enrolled in.

## Usage

1. Install [Tampermonkey](https://www.tampermonkey.net/) and add `myls-dumper.user.js`.
2. Open a course's Content page (`/d2l/le/content/<orgId>/Home`).
3. Click **Dump Course Content** (bottom-right). **Stop** halts after the current file; **Save Log** exports the log.
4. You get `myls-dump-<timestamp>.zip` and `myls-dumper-log-<timestamp>.txt`.

Console: `dumpMyLS()`, `stopMyLSDump()`, `saveMyLSDumpLog()`.
