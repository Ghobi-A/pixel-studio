# Pixel Studio on Windows

Open **Pixel Studio** from the desktop to check the worker heartbeat, the local MCP stdio connection, and generation queue counts. Use **Start worker**, **Stop worker**, or **Restart worker** to manage the background process. Stop and restart let the current job finish. Closing the panel leaves the background process running.

The existing Codex Desktop stdio configuration works with the launcher. On Windows, the stdio process starts the worker if it opens with queued or running jobs, or after a confirmed generation or export is queued. If Codex already has a Pixel Studio connection open when installing the launcher, reconnect it to load the change.

**Open web GUI** starts or reuses the built Next.js app on `127.0.0.1:3000` independently of the worker. Set `PIXEL_STUDIO_WEB_PORT` to use another local port. Run the usual Pixel Studio build if the production build is absent.

Check **Start worker when I sign in to Windows** to add the launcher to your own Startup folder. Clear the checkbox to remove it. The desktop shortcut and startup entry require no administrator permissions. To recreate the desktop shortcut, run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/Pixel-Studio.ps1 -Mode Install` from the Pixel Studio directory.

Worker and web logs are in the configured data directory under `windows-runtime`. The panel's MCP status checks whether the local stdio server starts and responds. Codex Desktop manages its own connection to that server.

## Regression check

Run `node scripts/windows-launcher.test.mjs` from the Pixel Studio installation. It uses an empty temporary catalog to exercise the stdio probe, concurrent worker starts, a direct duplicate worker, restart, graceful shutdown, and automatic start from MCP with a future-dated queue entry. No provider runs.
