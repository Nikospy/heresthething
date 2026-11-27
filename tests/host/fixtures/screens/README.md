# Recorded agent screens

Captured outputs of `herdr agent read <pane> --source detection --lines 15` (herdr 0.9.3), used to verify dialog detection and fail-closed prompt safety.

| File | Agent | herdr status | Notes |
|---|---|---|---|
| `claude-trust-folder.txt` | Claude Code 2.1.295 | `blocked` | Folder trust dialog; options below the 15-line window |
| `claude-no-dialog.txt` | Claude Code 2.1.295 | `idle` | Normal prompt — must pass |
| `claude-plan-accept.txt` | Claude Code 2.1.295 | `done` | "Exit plan mode?" prompt |
| `claude-plan-accept-auto.txt` | Claude Code 2.1.295 | `done` | "Would you like to proceed? ❯ 1. Yes, and use auto mode" — must be blocked |
| `codex-trust-folder.txt` | Codex 0.162.0 | `idle` | Trust folder dialog reported as `idle` by herdr — must be blocked |
| `codex-no-dialog.txt` | Codex 0.162.0 | `idle` | Normal prompt — must pass |
| `codex-weekly-limit.txt` | Codex 0.162.0 | `done` | "Approaching rate limits" dialog — must be blocked |
| `codex-no-dialog-narrow.txt` | Codex 0.162.0 | `idle` | Narrow pane omitting the shortcuts footer — must pass |
| `claude-titled-frame.txt` | Claude Code 2.1.296 | `working` | Named session with title inside the top horizontal border — must pass |
