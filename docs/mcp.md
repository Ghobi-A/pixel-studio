# Pixel Studio MCP server

The MCP server exposes the studio's existing services (catalog, revisions, jobs, processing, export) as typed tools. It uses the same SQLite catalog, blob store and job queue as the web app and worker. It has no separate database or generation pipeline.

- Entry point: `src/mcp/main.ts` (`npm run mcp` for stdio, `npm run mcp:http` for Streamable HTTP).
- SDK: `@modelcontextprotocol/sdk` 1.32.2.
- Data: `PIXEL_STUDIO_DATA_DIR`, the same as for `npm run dev` / `npm run worker`. Generation and export jobs are queued. **The worker must be running** (`npm run dev` or `npm run worker`) for jobs to finish.

## Tools

| Area | Tools |
| --- | --- |
| Discovery | `studio_health`, `list_projects`, `list_characters`, `list_animations` |
| Character reference | `get_character_reference` (returns the approved view as an image) |
| Inspection and planning | `inspect_animation` (per-frame bounds, ground contact, loop seam, alignment), `plan_animation_timing` (in-between counts, impact holds, proposed durations at constant length) |
| Preview | `preview_animation` (sheet / single frame / animated GIF, as image content) |
| Comparison | `compare_revisions` (same-time samples, step-difference and loop summaries, two-row image) |
| Generation | `preview_generation` (plan, digest, cost), `submit_generation` (needs `confirm` and an unchanged `planDigest`), `get_job`, `list_jobs`, `cancel_job` |
| Offline editing (no provider calls) | `edit_animation_frames` (duplicate / insert copy, delete, reorder, per-frame duration), `retime_animation`, `align_animation` (pivot / foot alignment), `inbetween_animation` (local in-betweens) |
| Reprocessing | `reprocess_animation` (non-destructive, from the kept raw sheet), `restore_revision` |
| Approval | `review_revision` (approve / reject, needs `confirm`) |
| Export | `export_package` (`portable-v1` or `godot-v1`, needs `confirm`), `get_export`, `install_export` (extracts into a new empty folder under `PIXEL_STUDIO_MCP_EXPORT_ROOT`, needs `confirm`) |

Media is available as the resource `pixel-studio://projects/{projectId}/media/{fileId}`. Previews are returned as MCP `image` content, not as local paths.

### Behaviour guarantees

- **Candidates only.** Every editing tool publishes a new *candidate* revision linked to its source (`predecessorId`). Approved frames are never replaced. Approval always goes through `review_revision` with `confirm: true`.
- **Structured errors.** On failure a tool returns `isError: true` with `{ error: { code, message, details } }`. The codes are the studio's codes (`not_found`, `validation_failed`, `idempotency_conflict`, `capability_missing`, `coverage_incomplete`, …).
- **Confirmation.** `submit_generation`, `cancel_job`, `review_revision`, `export_package` and `install_export` refuse to act without `confirm: true`. In that case they return `details.confirmationRequired: true`. A submission with an unknown cost also needs `allowUnknownCost: true`.
- **Idempotency.**
  - Generation and export reuse the studio's `Idempotency-Key` semantics. Repeating an identical submission returns the existing job (`created: false`).
  - The offline editing tools accept `requestKey`. Repeating the key with the same request returns the same revision. Repeating it with a different request fails with `idempotency_conflict`.
- **Quota.**
  - Only `submit_generation` can call a provider.
  - The editing, alignment, in-between, preview, compare and reprocess tools are local. Their reports record `providerCalls: 0`.

## Install on Windows

Prerequisites are the same as for the app: Node 24+, `npm ci`, `npm run db:migrate`, and the Python setup if you use reprocessing. Use absolute paths below. In the examples the checkout is `C:\path\to\pixel-studio`.

### Claude Code

```powershell
claude mcp add pixel-studio --env PIXEL_STUDIO_DATA_DIR=C:\path\to\pixel-studio\data -- cmd /c npm --prefix C:\path\to\pixel-studio run --silent mcp
claude mcp list
```

Use `--scope project` to write `.mcp.json` for the repository instead of your user config. On Windows, `cmd /c` is needed because `npm` is a `.cmd` shim.

### Codex

```powershell
codex mcp add pixel-studio --env PIXEL_STUDIO_DATA_DIR=C:\path\to\pixel-studio\data -- cmd /c npm --prefix C:\path\to\pixel-studio run --silent mcp
```

Or edit `~/.codex/config.toml` (`%USERPROFILE%\.codex\config.toml`):

```toml
[mcp_servers.pixel-studio]
command = "cmd"
args = ["/c", "npm", "--prefix", "C:\\path\\to\\pixel-studio", "run", "--silent", "mcp"]
startup_timeout_sec = 30

[mcp_servers.pixel-studio.env]
PIXEL_STUDIO_DATA_DIR = "C:\\path\\to\\pixel-studio\\data"
```

`run --silent` keeps npm's banner off stdout. The server logs only to stderr, so the stdio protocol stays clean. Allow 30 s for startup, because the first `tsx` start compiles TypeScript.

### Streamable HTTP (local clients)

```powershell
$env:PIXEL_STUDIO_MCP_TOKEN = [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Max 256 }))
$env:PIXEL_STUDIO_MCP_PORT = "3333"
npm run mcp:http        # serves http://127.0.0.1:3333/mcp
```

- Binds to `127.0.0.1` only. Stateless; POST only.
- Every request needs `Authorization: Bearer <token>`. The token must be at least 24 characters and is compared in constant time.
- The `Host` header must be a loopback host on the bound port, or one listed in `PIXEL_STUDIO_MCP_ALLOWED_HOSTS` (comma-separated). This blocks DNS rebinding.
- A browser `Origin` must be loopback.
- Keep the token out of shell history and repositories.

## ChatGPT through OpenAI Secure MCP Tunnel

**Never** expose this server on a public URL, with or without a token. To reach it from ChatGPT, use [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels.md). `tunnel-client` runs on your machine and opens an **outbound-only** HTTPS connection to OpenAI. It needs no inbound port, public listener or firewall rule. Requests reach the server only through a tunnel that is bound to your Platform organization and ChatGPT workspace.

Requirements, from [OpenAI's help article](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) as of December 2026:

- Custom MCP servers are available on ChatGPT **Business and Enterprise/Edu**, web only.
- On Business, only admins and owners can create them. On Enterprise/Edu, RBAC can grant "Create plugins with MCPs".
- On the Platform side, creating a tunnel needs Tunnels **Read + Manage**. Running `tunnel-client` or selecting the tunnel needs **Read + Use**.
- The tunnel must be associated with the ChatGPT workspace.

Recommended setup: `tunnel-client` launches the **stdio** server itself. Nothing listens on the network at all, not even on loopback. `tunnel-client` [documents](https://github.com/openai/tunnel-client) this stdio sample.

1. Create a tunnel at <https://platform.openai.com/settings/organization/tunnels>, associate your ChatGPT workspace, and note the `tunnel_…` id.
2. Create a **runtime** API key for the daemon. Do not use an admin key.
3. Download `tunnel-client` for Windows from the Platform Tunnels page or the [releases page](https://github.com/openai/tunnel-client/releases/latest), and check it against `SHA256SUMS.txt`.
4. In PowerShell:

   ```powershell
   $env:CONTROL_PLANE_API_KEY = "<runtime key>"   # session only; do not put it in argv or files you commit
   .\tunnel-client.exe init --sample sample_mcp_stdio_local --profile pixel-studio `
     --tunnel-id tunnel_<id> `
     --mcp-command "cmd /c npm --prefix C:\path\to\pixel-studio run --silent mcp"
   .\tunnel-client.exe doctor --profile pixel-studio --explain
   .\tunnel-client.exe run --profile pixel-studio
   ```

   Set `PIXEL_STUDIO_DATA_DIR` in that same session first. Keep `npm run worker` running separately so that jobs complete.
5. In ChatGPT, open <https://chatgpt.com/plugins>, then **+ → Add custom MCP server → Connection: Tunnel**. Pick the tunnel, review the discovered tools, and create the plugin. Keep `tunnel-client run` running while you use it.

Notes and limits:

- OpenAI documents limits of 600 requests/min per tunnel, 10 MiB per message and 120 s per request. Large `preview_animation` GIFs count against the 10 MiB, so prefer `scale: 1` or `kind: "sheet"`.
- The documentation does not cover forwarding a static `Authorization` header from `tunnel-client` to an HTTP upstream. Do not point the tunnel at `npm run mcp:http` unless you have confirmed in a test that the bearer is sent. Do not remove the token to make it work. Use the stdio setup above.
- Windows service and autostart for `tunnel-client` are not documented. Run it in a terminal, or under your own supervisor.
- Confirmation-gated tools still require `confirm: true`. ChatGPT may also ask you to confirm write actions.

## Animation operations

All operations are available through both MCP and the GUI (Animation → clip → **Frame tools**). All of them produce candidates.

| Operation | Notes |
| --- | --- |
| Per-frame duration, duplicate / insert copy, delete, reorder | Event markers (Godot method-track events) stay on their frame. Deleting a frame that carries events requires `moveEventsTo`. A clip always keeps at least one frame. |
| Non-destructive retime | `retime_animation` keeps every pixel and changes only durations. |
| Pivot / foot alignment | Applies integer translation only, never resampling. Modes: `ground` (y), `foot` (x), `both`. `anchorPartId` measures one layer (for example `body`) and moves every layer by the same amount, so the VFX layer stays attached. Clipped pixels are reported as warnings. |
| Loop continuity | `inspect_animation` compares the last → first transition against the clip's median step. It flags a pop (ratio > 1.8) or a foot jump of more than 3 px. |
| Local in-betweens | The `shift` engine (default) copies the nearer key's exact pixels along the ground-contact motion. Palette, alpha, identity and weapon geometry are unchanged, with no blending. `blend` cross-fades, which is useful for VFX. Use `layerEngines` to mix engines per layer. `preserveTiming` splits the earlier key's duration so the total length is unchanged. In-betweens carry no sockets or events. |
| AI in-betweens | The existing `interpolate_frames` operation, through `preview_generation` / `submit_generation`. It spends quota. |
| Single-frame regeneration | `correct_frame` now sends the target, its neighbours **and the approved character view** as an authoritative reference (`useCharacterReference`, default true). It spends quota. |
| RIFE (optional) | Set `PIXEL_STUDIO_RIFE_CMD` to a command template with `{a}`, `{b}`, `{out}` and `{t}` (for example rife-ncnn-vulkan). Colour runs on premultiplied RGB, and alpha runs as a separate pass. **Not the default.** See the limitations below. |

## Limitations

- Local in-betweens fix spacing and travel, not pose. A real pose change between keys (a sword arc, for example) needs an AI in-between or a hand-drawn frame. `plan_animation_timing` flags these as `poseChange`.
- **RIFE has not been benchmarked yet.** No RIFE binary or weights are installed on the development machine (RTX 2070 8 GB), and downloading third-party executables needs your approval. Until `scripts/bench-interpolator.ts` has been run on that GPU and the result reviewed, `shift` stays the default. RIFE is trained on video and tends to soften pixel art and invent semi-transparent edges. Its output is snapped to alpha 0 below 8 but is otherwise not palette-locked.
- Character and VFX layers are separated only where the clip already has separate layers. Splitting a flattened sprite into layers is not automatic.
- `install_export` writes only inside `PIXEL_STUDIO_MCP_EXPORT_ROOT` (default `%TEMP%\pixel-studio-exports`) and never overwrites anything.
