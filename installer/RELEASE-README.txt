DIRTMAP LAUNCHER — GITHUB RELEASE

1. Extract DirtMap-Launcher-Bundle.zip to any folder.
2. Close Dirt Town.
3. Double-click Install.cmd.
4. Approve the Windows administrator prompt.
5. Start Dirt Town normally.

The installer:
- finds Dirt Town through your Steam libraries or asks for its folder;
- installs Dirt Town Mod Loader 4.1.9 beside dirttown.exe;
- installs Dirt Map into the game's mods folder;
- installs an uninstaller under DirtMapInstall;
- does not start the server or website by itself.

Starting Dirt Town launches the bridge. The bridge starts its hidden local host
and opens the Dirt Map page in your default browser.

The page stays on "Waiting for a Dirt Town map" while Dirt Town is on the title
screen. It switches to the live site while a map is running and returns to the
waiting screen after leaving the map.

When Dirt Town closes, the local host exits. The browser tab can then be closed.

The installer refuses to change files while Dirt Town is running.

UNINSTALL

Close Dirt Town, then run:

DirtMapInstall\Uninstall-DirtMap.ps1

The uninstaller removes the Dirt Map mod and restores the previous version.dll
if one existed before installation.

SOURCE AND SAFETY

This release does not use Steam Workshop.

The bundled Mod Loader is the official GitHub release v4.1.9 from
https://github.com/veilednet/dirttownmodloader, verified by SHA-256 while the
release is built. Its license is included beside this file.

The installer never edits dirttown.exe or data.pack.
