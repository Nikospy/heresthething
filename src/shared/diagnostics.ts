/**
 * Core local diagnostics (S-33): shared by `doctor` in the terminal and the "Copy diagnostics" button.
 *
 * Rules enforced by this module:
 * - no telemetry: pure text, no I/O and no network (guarded by `tests/host/doctor-guard.test.ts`),
 * - every row has a code, a sentence, and (when action is needed) a single action from `SYMPTOMS`,
 * - home path is shortened to `~`, tokens and control characters are stripped (`mask`),
 * - an exception in one check does not abort the rest of the report (`safely`).
 *
 * This module imports neither `node:*` nor `chrome` because it runs in both the host and the extension.
 */

export type Level = 'ok' | 'warn' | 'error' | 'info';
export type Lang = 'pl' | 'en';

export interface Row {
  level: Level;
  /** Symptom code, e.g. `plik_brak:mcp.mjs`. The part before `:` maps to an entry in `SYMPTOMS`. */
  code: string;
  text: string;
  action?: string;
}

export interface Section {
  title: string;
  rows: Row[];
}

export interface Mask {
  prefix: string;
  as: string;
}

interface Symptom {
  pl: string;
  en: string;
  actionPl?: string;
  actionEn?: string;
}

const RETRY_PL = 'Uruchom ponownie polecenie połączenia: {command}';
const RETRY_EN = 'Run the connect command again: {command}';
const AGENT_PL = 'Uruchom polecenie połączenia ponownie i zaznacz agenta: {command}';
const AGENT_EN = 'Run the connect command again and select the agent: {command}';

/** Single source of sentences and actions. The same code produces the same wording in the terminal and extension. */
export const SYMPTOMS: Record<string, Symptom> = {
  // --- shared ---
  kontrola_nieudana: {
    pl: 'Ta kontrola nie udała się.',
    en: 'This check failed.',
    actionPl: 'Dołącz ten raport do zgłoszenia.',
    actionEn: 'Attach this report to your bug report.',
  },
  // --- terminal: system and tools ---
  system: { pl: 'System', en: 'System' },
  node: { pl: 'Node (to polecenie)', en: 'Node (this command)' },
  node_wybrany: { pl: 'Node używany przez połączenie', en: 'Node used by the connection' },
  node_brak: {
    pl: 'Nie znaleziono Node w wersji 22 albo nowszej.',
    en: 'Node 22 or newer was not found.',
    actionPl: 'Zainstaluj Node.js 22 lub nowszy z nodejs.org i powtórz polecenie połączenia.',
    actionEn: 'Install Node.js 22 or newer from nodejs.org and run the connect command again.',
  },
  node_wersjonowany: {
    pl: 'Node na PATH leży w katalogu z numerem wersji (nvm, fnm). Po zmianie wersji może zniknąć.',
    en: 'Node on PATH lives in a version-numbered folder (nvm, fnm). It can vanish after a version change.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  xcode: { pl: 'Narzędzia wiersza poleceń Apple', en: 'Apple command line tools' },
  xcode_brak: {
    pl: 'Brak narzędzi wiersza poleceń Apple.',
    en: 'Apple command line tools are missing.',
    actionPl: 'Zainstaluj je poleceniem: xcode-select --install',
    actionEn: 'Install them with: xcode-select --install',
  },
  // --- terminal: local program ---
  nie_polaczono: {
    pl: 'Połączenie nie jest skonfigurowane. Czat działa bez niego.',
    en: 'The connection is not set up. Chat works without it.',
  },
  katalog: { pl: 'Katalog programu lokalnego', en: 'Local program folder' },
  plik_brak: { pl: 'Brakuje pliku programu.', en: 'A program file is missing.', actionPl: RETRY_PL, actionEn: RETRY_EN },
  config_zly: { pl: 'Plik ustawień jest uszkodzony.', en: 'The settings file is damaged.', actionPl: RETRY_PL, actionEn: RETRY_EN },
  config_prawa: {
    pl: 'Plik ustawień ma za szerokie prawa dostępu (wymagane 0600).',
    en: 'The settings file permissions are too wide (0600 required).',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  binarka_brak: {
    pl: 'Program zapisany w ustawieniach nie istnieje albo nie da się go uruchomić.',
    en: 'A program recorded in the settings does not exist or cannot run.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  dziennik_zly: {
    pl: 'Dziennik instalacji jest uszkodzony.',
    en: 'The install journal is damaged.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  dziennik_czesciowy: {
    pl: 'Poprzedni zapis nie został dokończony.',
    en: 'The previous install did not finish.',
    actionPl: 'Uruchom ponownie polecenie połączenia albo cofnij zapis: {command} undo',
    actionEn: 'Run the connect command again or revert it: {command} undo',
  },
  id_rozne: {
    pl: 'Dziennik i ustawienia wskazują różne wtyczki.',
    en: 'The journal and the settings point to different extensions.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  mapowania: { pl: 'Zapamiętane projekty', en: 'Remembered projects' },
  log_bledy: { pl: 'Błędy w dzienniku programu', en: 'Errors in the program log' },
  log_uszkodzony: { pl: 'Uszkodzone linie w dzienniku programu', en: 'Damaged lines in the program log' },
  host_ping_ok: { pl: 'Program lokalny odpowiada przy ubogim PATH, jak z Docka.', en: 'The local program answers with a minimal PATH, as when started from the Dock.' },
  host_ping_blad: {
    pl: 'Program lokalny nie odpowiedział poprawnie przy ubogim PATH.',
    en: 'The local program did not answer correctly with a minimal PATH.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  // --- terminal: browsers, agents, legacy traces ---
  przegladarka: { pl: 'Przeglądarka', en: 'Browser' },
  manifest_origin_inny: {
    pl: 'Połączenie jest z innej instalacji wtyczki.',
    en: 'The connection belongs to a different extension install.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  manifest_sciezka_inna: {
    pl: 'Plik opisu połączenia wskazuje inny program niż ta instalacja.',
    en: 'The connection description points to a different program than this install.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  manifest_zly: { pl: 'Plik opisu połączenia jest nieczytelny.', en: 'The connection description is unreadable.', actionPl: RETRY_PL, actionEn: RETRY_EN },
  manifest_brak: {
    pl: 'Ta przeglądarka nie ma pliku opisu połączenia.',
    en: 'This browser has no connection description file.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  wtyczki_brak_w_profilu: {
    pl: 'W tej przeglądarce nie widać wtyczki. Może jest w innej.',
    en: 'The extension is not visible in this browser. It may be in another one.',
    actionPl: 'Uruchom polecenie połączenia ponownie i zaznacz przeglądarkę, w której jest wtyczka: {command}',
    actionEn: 'Run the connect command again and select the browser that has the extension: {command}',
  },
  przegladarka_zarzadzana: {
    pl: 'Przeglądarką zarządza organizacja.',
    en: 'The browser is managed by an organization.',
    actionPl: 'Czat działa. Połączenie z agentem może wymagać zgody administratora.',
    actionEn: 'Chat works. Connecting an agent may need an administrator’s approval.',
  },
  agent_brak: { pl: 'Nie znaleziono agenta na PATH.', en: 'The agent was not found on PATH.' },
  agent_wpis_ok: { pl: 'Agent zna wpis herestt.', en: 'The agent knows the herestt entry.' },
  agent_wpis_inna_sciezka: {
    pl: 'Wpis herestt u agenta wskazuje inną instalację.',
    en: 'The agent’s herestt entry points to a different install.',
    actionPl: AGENT_PL,
    actionEn: AGENT_EN,
  },
  agent_bez_wpisu: {
    pl: 'Agent nie ma wpisu herestt.',
    en: 'The agent has no herestt entry.',
    actionPl: AGENT_PL,
    actionEn: AGENT_EN,
  },
  agent_nowa_sesja: {
    pl: 'Działająca sesja agenta nie widzi nowego narzędzia. Uruchom agenta od nowa.',
    en: 'A running agent session does not see the new tool. Restart the agent.',
  },
  stare_slady: {
    pl: 'Zostały ślady starej nazwy tryb-uwag.',
    en: 'Traces of the old tryb-uwag name remain.',
    actionPl: 'Uruchom polecenie połączenia: zdejmie je. {command}',
    actionEn: 'Run the connect command: it removes them. {command}',
  },
  // --- extension ---
  wtyczka_wersja: { pl: 'Wersja wtyczki', en: 'Extension version' },
  wtyczka_id: { pl: 'Identyfikator wtyczki', en: 'Extension ID' },
  wtyczka_zakres: { pl: 'Zakres protokołu wtyczki', en: 'Extension protocol range' },
  komputer_system: { pl: 'System', en: 'System' },
  komputer_przegladarka: { pl: 'Przeglądarka', en: 'Browser' },
  komputer_jezyk: { pl: 'Język', en: 'Language' },
  polaczenie_ok: { pl: 'Program lokalny odpowiada.', en: 'The local program answers.' },
  kompilacja_inna: {
    pl: 'Program lokalny pochodzi z innej kompilacji niż wtyczka. To tylko informacja.',
    en: 'The local program comes from a different build than the extension. Information only.',
  },
  brak_hosta: {
    pl: 'Połączenie nie jest skonfigurowane. Czat działa bez niego.',
    en: 'The connection is not set up. Chat works without it.',
  },
  host_zabroniony: {
    pl: 'Przeglądarka nie pozwala tej wtyczce uruchomić programu lokalnego.',
    en: 'The browser does not allow this extension to start the local program.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  host_padl: {
    pl: 'Program lokalny nie wystartował albo przestał odpowiadać.',
    en: 'The local program did not start or stopped answering.',
    actionPl: 'Uruchom polecenie połączenia ponownie. Jeśli to nie pomoże, sprawdź komputer: {command} doctor',
    actionEn: 'Run the connect command again. If that does not help, check the computer: {command} doctor',
  },
  wersja_nieobslugiwana: {
    pl: 'Wtyczka i program lokalny nie mają wspólnej wersji protokołu.',
    en: 'The extension and the local program share no protocol version.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  odpowiedz_niepoprawna: {
    pl: 'Program lokalny odpowiedział w nieznanym kształcie.',
    en: 'The local program answered in an unknown shape.',
    actionPl: RETRY_PL,
    actionEn: RETRY_EN,
  },
  polaczenie_blad: {
    pl: 'Połączenie z programem lokalnym nie działa.',
    en: 'The connection to the local program does not work.',
    actionPl: 'Uruchom polecenie połączenia ponownie. Jeśli to nie pomoże, sprawdź komputer: {command} doctor',
    actionEn: 'Run the connect command again. If that does not help, check the computer: {command} doctor',
  },
};

const VALUE_LIMIT = 300;
/** Upper bound on regex input so masking cost does not depend on external output size. */
const INPUT_LIMIT = 5000;
const REDACTED = '[redacted]';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Shortens prefixes (home, profile) and strips secret-like patterns and control characters.
 * Always returns a single line of at most 300 characters and never throws.
 */
export function mask(input: unknown, masks: readonly Mask[] = []): string {
  let text = typeof input === 'string' ? input : (() => { try { return String(input); } catch { return ''; } })();
  text = text.slice(0, INPUT_LIMIT);
  const sorted = [...masks].filter(m => m.prefix.length > 1).sort((a, b) => b.prefix.length - a.prefix.length);
  for (const { prefix, as } of sorted) {
    const trimmed = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    text = text.replace(new RegExp(`${escapeRegExp(trimmed)}(?![A-Za-z0-9._-])`, 'g'), as);
  }
  text = text
    .replace(/\b(?:sk|pk|ghp|gho|ghs|ghu|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{8,}/g, REDACTED)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED)
    .replace(/\bBearer\s+\S+/gi, `Bearer ${REDACTED}`)
    .replace(
      /\b(token|key|secret|password|passwd|authorization|api[_-]?key|klucz|has[łl]o)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
      `$1$2${REDACTED}`,
    )
    .replace(/[A-Za-z0-9_-]{40,}/g, REDACTED)
    .replace(/[\r\n\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return text.length > VALUE_LIMIT ? `${text.slice(0, VALUE_LIMIT - 1)}…` : text;
}

export interface RowOptions {
  /** Detail appended in parentheses to the sentence, e.g. a filename or count. Always computed by us, never raw external text. */
  detail?: string;
  /** Versioned connect command, e.g. `npx heresthething@0.2.0`. Replaces `{command}` in the action. */
  command?: string;
}

/** Builds a row from the dictionary. An unknown code is a programmer bug, not bad data. */
export function row(level: Level, code: string, lang: Lang, options: RowOptions = {}): Row {
  const base = code.split(':')[0] ?? code;
  const symptom = SYMPTOMS[base];
  if (symptom === undefined) throw new Error(`diagnostics: unknown code ${code}`);
  const sentence = lang === 'pl' ? symptom.pl : symptom.en;
  const actionTemplate = lang === 'pl' ? symptom.actionPl : symptom.actionEn;
  const command = options.command ?? 'npx heresthething';
  const result: Row = {
    level,
    code,
    text: options.detail === undefined || options.detail === '' ? sentence : `${sentence} (${options.detail})`,
  };
  if (actionTemplate !== undefined && (level === 'error' || level === 'warn')) {
    result.action = actionTemplate.replace('{command}', command);
  }
  return result;
}

const LEVELS: readonly Level[] = ['ok', 'warn', 'error', 'info'];

function isValidRow(r: unknown): r is Row {
  if (typeof r !== 'object' || r === null) return false;
  const obj = r as Record<string, unknown>;
  return (
    typeof obj.level === 'string' &&
    LEVELS.includes(obj.level as Level) &&
    typeof obj.code === 'string' &&
    typeof obj.text === 'string' &&
    (obj.action === undefined || typeof obj.action === 'string')
  );
}

/**
 * Runs a single check: an exception, `undefined`, or an invalid shape turns into one `error` row
 * with code `kontrola_nieudana`, allowing the rest of the report to continue.
 */
export function safely(name: string, fn: () => Row | Row[] | undefined, lang: Lang): Row[] {
  try {
    const result = fn();
    const list = Array.isArray(result) ? result : result === undefined ? [] : [result];
    if (!list.every(isValidRow)) throw new Error('invalid check result shape');
    return list;
  } catch {
    return [row('error', `kontrola_nieudana:${name}`, lang)];
  }
}

export function hasError(sections: readonly Section[]): boolean {
  return sections.some(s => s.rows.some(r => r.level === 'error'));
}

/** First action from an `error` row, or if none, from a `warn` row. */
export function firstAction(sections: readonly Section[]): string | undefined {
  for (const level of ['error', 'warn'] as const) {
    for (const s of sections) {
      for (const r of s.rows) if (r.level === level && r.action !== undefined) return r.action;
    }
  }
  return undefined;
}

const LABELS: Record<Lang, Record<Level, string>> = {
  pl: { ok: '[ok]', warn: '[uwaga]', error: '[błąd]', info: '[info]' },
  en: { ok: '[ok]', warn: '[warn]', error: '[error]', info: '[info]' },
};
const LABEL_WIDTH = 8;

/** Renders the text report. Every text field passes through `mask`, without exception. */
export function render(header: readonly string[], sections: readonly Section[], lang: Lang, masks: readonly Mask[] = []): string {
  const m = (t: unknown): string => mask(t, masks);
  const lines: string[] = header.map(m);
  const actionLabel = lang === 'pl' ? 'Działanie:' : 'Action:';
  for (const section of sections) {
    lines.push('', `== ${m(section.title)} ==`);
    for (const r of section.rows) {
      lines.push(`${LABELS[lang][r.level].padEnd(LABEL_WIDTH)}${m(r.code)}: ${m(r.text)}`);
      if (r.action !== undefined) lines.push(`${' '.repeat(LABEL_WIDTH)}${actionLabel} ${m(r.action)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
