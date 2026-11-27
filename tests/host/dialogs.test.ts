import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assessScreen, detectDialog, DIALOGS } from '../../src/host/dialogs';

/** Real terminal screens captured via `herdr agent read --source detection` (see tests/host/fixtures/screens/README.md). */
const screensDir = join(import.meta.dirname, 'fixtures/screens');
const screen = (file: string) => readFileSync(join(screensDir, file), 'utf8');

describe('detectDialog on recorded screens', () => {
  it.each([
    ['claude-plan-accept-auto.txt', 'claude_plan_accept'],
    ['claude-plan-accept.txt', 'claude_exit_plan'],
    ['claude-trust-folder.txt', 'claude_trust_folder'],
    ['codex-trust-folder.txt', 'codex_trust_folder'],
    ['codex-weekly-limit.txt', 'codex_rate_limit'],
  ])('%s -> %s', (file, name) => {
    expect(detectDialog(screen(file))).toBe(name);
  });

  it.each(['claude-no-dialog.txt', 'codex-no-dialog.txt'])('normal screen %s -> no dialog (prompt may proceed)', file => {
    expect(detectDialog(screen(file))).toBeNull();
  });

  it('matches a heading wrapped mid-sentence by a narrow terminal', () => {
    // Wrapped identically by a 65-column pane in the capture.
    expect(detectDialog(' Claude has written up a plan and is ready to execute. Would you\n like to proceed?\n')).toBe('claude_plan_accept');
  });

  it('every pattern cites an existing capture fixture', () => {
    for (const d of DIALOGS) {
      expect(d.source).toMatch(/\.txt — .+/);
      const fixture = d.source.split(' — ')[0]!;
      expect(existsSync(join(screensDir, fixture))).toBe(true);
    }
  });
});

describe('assessScreen: normal input box allowlist', () => {
  it.each([
    ['claude', 'claude-no-dialog.txt'],
    ['claude', 'claude-no-dialog-2.txt'],
    ['claude', 'claude-no-dialog-auto-hint.txt'],
    ['claude', 'claude-working.txt'],
    ['claude', 'claude-titled-frame.txt'],
    ['codex', 'codex-no-dialog.txt'],
    ['codex', 'codex-working.txt'],
  ])('%s, %s -> ready', (kind, file) => {
    expect(assessScreen(kind, screen(file))).toEqual({ ready: true });
  });

  it.each([
    ['claude', 'claude-plan-accept-auto.txt'],
    ['claude', 'claude-plan-accept.txt'],
    ['claude', 'claude-trust-folder.txt'],
    ['codex', 'codex-trust-folder.txt'],
    ['codex', 'codex-weekly-limit.txt'],
  ])('%s, %s -> dialog_wykryty', (kind, file) => {
    expect(assessScreen(kind, screen(file))).toEqual({ ready: false, reason: 'dialog_wykryty' });
  });

  it('unknown Claude dialog (recorded plan without known heading) -> ekran_nierozpoznany, blocked', () => {
    // Same real capture as plan acceptance, with its heading replaced to simulate an unseen dialog.
    const withoutHeading = screen('claude-plan-accept-auto.txt').replace(/Would you\s+like to proceed\?/, 'Apply these changes?');
    expect(detectDialog(withoutHeading)).toBeNull();
    expect(assessScreen('claude', withoutHeading)).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
  });

  it('unknown Codex dialog with options list -> ekran_nierozpoznany', () => {
    const withoutHeading = screen('codex-weekly-limit.txt').replace('Approaching rate limits', 'Something new');
    expect(assessScreen('codex', withoutHeading)).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
  });

  it('Codex screen evaluated as Claude (and vice versa) -> unrecognized', () => {
    expect(assessScreen('claude', screen('codex-no-dialog.txt'))).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
    expect(assessScreen('codex', screen('claude-no-dialog.txt'))).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
  });

  it('other agent kind (e.g. gemini) -> unrecognized because its input box is unknown', () => {
    expect(assessScreen('gemini', screen('claude-no-dialog.txt'))).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
  });

  it('session title in the top border does not let a dialog without a bottom border pass', () => {
    const withoutBottomBorder = screen('claude-titled-frame.txt').replace(/\n─{20,}\n/, '\n  ❯ 1. Yes\n');
    expect(assessScreen('claude', withoutBottomBorder)).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
  });

  it('empty screen -> unrecognized', () => {
    expect(assessScreen('claude', '')).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
  });
});

describe('Codex 0.162.0: narrow pane footer', () => {
  it('accepts normal narrow screen without shortcuts footer', () => {
    expect(assessScreen('codex', screen('codex-no-dialog-narrow.txt'))).toEqual({ ready: true });
  });

  it.each(['  GPT-6.1-Sol medium · ~/dev/active/…', '  ⚠ 3 warnings · f2 to view'])('input box and footer %s suffice', footer => {
    expect(assessScreen('codex', `› Ask Codex to do anything\n\n${footer}`)).toEqual({ ready: true });
    expect(assessScreen('codex', `› 1. Continue\n\n${footer}`)).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
    expect(assessScreen('codex', footer)).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
  });

  it.each(['codex-trust-folder.txt', 'codex-weekly-limit.txt'])('%s stays blocked even with a normal prompt and new footer', file => {
    expect(assessScreen('codex', `${screen(file)}\n${screen('codex-no-dialog-narrow.txt')}`)).toEqual({
      ready: false,
      reason: 'dialog_wykryty',
    });
  });

  it('unknown dialog beneath an earlier prompt and new footer stays blocked', () => {
    expect(
      assessScreen('codex', '› Ask Codex to do anything\nNew question?\n› 1. Continue\n  GPT-6.1-Sol medium · ~/repo\n  ⚠ 3 warnings · f2 to view'),
    ).toEqual({ ready: false, reason: 'ekran_nierozpoznany' });
  });
});
