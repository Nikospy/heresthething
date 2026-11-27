/**
 * Interactive dialogs that a prompt must NEVER be sent into.
 *
 * Why we inspect the screen directly: herdr 0.9.3 classifies several dialogs as
 * `done`/`idle` instead of `blocked`, so `agent_blocked` does not stop them.
 * Sending Enter into such a dialog would accept its default option.
 *
 * Each pattern comes from a recorded terminal capture in `tests/host/fixtures/screens/`.
 * Matching runs on whitespace-collapsed text because terminals wrap lines arbitrarily.
 */

export type DialogPattern = { name: string; pattern: RegExp; source: string };

export const DIALOGS: readonly DialogPattern[] = [
  {
    name: 'claude_plan_accept',
    pattern: /Would you like to proceed\?/,
    source: 'claude-plan-accept-auto.txt — Claude Code 2.1.295; herdr: done; Enter = "Yes, and use auto mode"',
  },
  {
    name: 'claude_exit_plan',
    pattern: /Exit plan mode\?/,
    source: 'claude-plan-accept.txt — Claude Code 2.1.295 with --disallowedTools Write; herdr: done',
  },
  {
    name: 'claude_trust_folder',
    pattern: /Quick safety check: Is this a project you created/,
    source: 'claude-trust-folder.txt — Claude Code 2.1.295; herdr: blocked',
  },
  {
    name: 'codex_trust_folder',
    pattern: /Trust this folder\? Codex/,
    source: 'codex-trust-folder.txt — Codex 0.162.0; herdr: idle',
  },
  {
    name: 'codex_rate_limit',
    pattern: /Approaching rate limits/,
    source: 'codex-weekly-limit.txt — Codex 0.162.0; herdr: done',
  },
];

/** Returns the matched dialog name or null. */
export function detectDialog(screen: string): string | null {
  const text = screen.replace(/\s+/g, ' ');
  return DIALOGS.find(d => d.pattern.test(text))?.name ?? null;
}

/**
 * Allowlist check: a denylist alone cannot catch dialogs we have not recorded yet.
 * Prompts are sent only when the bottom of the screen looks like a normal input
 * prompt for that agent (matching the `*-no-dialog*` and `*-working*` captures).
 * Everything else fails closed.
 */

/** Named sessions place their title inside the top border: `──── Title ─` (claude-titled-frame.txt). */
const CLAUDE_FRAME_LINE = /^─{20,}(?: .+ ─+)?\s*$/;

/**
 * Claude Code: normal input box is `❯ …` (starting at column 0) enclosed between
 * two `─` horizontal borders (the top one may carry a session title), and it is
 * the last such pair on screen. Dialogs either lack the bottom border or indent `❯`
 * (e.g. " ❯ 1. Yes").
 */
function isNormalClaudePrompt(lines: string[]): boolean {
  const borders = lines.flatMap((line, i) => (CLAUDE_FRAME_LINE.test(line) ? [i] : []));
  if (borders.length < 2) return false;
  const top = borders[borders.length - 2]!;
  const bottom = borders[borders.length - 1]!;
  // Below the bottom border only the status bar remains (git, mode, effort).
  return bottom - top >= 2 && bottom - top <= 12 && lines[top + 1]!.startsWith('❯') && lines.length - bottom <= 6;
}

/**
 * Codex: last `› …` line at column 0, not a numbered menu item, followed by a
 * shortcuts, model/path, or warnings footer. Narrow panes omit shortcuts.
 */
function isNormalCodexPrompt(lines: string[]): boolean {
  const index = lines.findLastIndex(line => /^\s*› /.test(line));
  if (index < 0 || !/^› /.test(lines[index]!) || /^› \d+[.)](?:\s|$)/.test(lines[index]!)) return false;
  return lines.slice(index + 1).some(line =>
    /← for agents|\? for shortcuts/.test(line) ||
    /^\s+GPT-[\w.-]+(?:\s+[\w-]+)*\s+·\s+~\//.test(line) ||
    /^\s+.*⚠\s+\d+\s+warnings\b/.test(line),
  );
}

export type ScreenAssessment = { ready: true } | { ready: false; reason: 'dialog_wykryty' | 'ekran_nierozpoznany' };

export function assessScreen(kind: string, screen: string): ScreenAssessment {
  if (detectDialog(screen) !== null) return { ready: false, reason: 'dialog_wykryty' };
  const lines = screen.replace(/\s+$/, '').split('\n');
  const normal = kind === 'claude' ? isNormalClaudePrompt(lines) : kind === 'codex' ? isNormalCodexPrompt(lines) : false;
  return normal ? { ready: true } : { ready: false, reason: 'ekran_nierozpoznany' };
}
