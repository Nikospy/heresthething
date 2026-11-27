import type { ErrorCode } from '../shared/protocol';

/**
 * The only error type the host intentionally returns to the extension.
 * Any other thrown exception is turned into `wewnetrzny` by the dispatcher
 * so stack traces and internal Node paths never leak.
 */
export class HostError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    /** Only for `projekt_nie_toplevel`: repository root to suggest to the user. */
    readonly root?: string,
  ) {
    super(message);
    this.name = 'HostError';
  }
}

/**
 * Maps filesystem errors onto contract error codes in one place
 * so raw codes like `ENAMETOOLONG` never reach the extension.
 */
export function fromSystemError(e: unknown, context: string): HostError {
  if (e instanceof HostError) return e;
  const code = (e as NodeJS.ErrnoException | null)?.code;
  switch (code) {
    case 'ELOOP':
    case 'ENOTDIR':
      return new HostError('sciezka_symlink', `${context}: path component is not a regular directory`);
    case 'ENAMETOOLONG':
      return new HostError('za_duzy', `${context}: path too long`);
    case 'ENOSPC':
    case 'EDQUOT':
      return new HostError('wewnetrzny', `${context}: no space left on device`);
    case 'EACCES':
    case 'EPERM':
      return new HostError('wewnetrzny', `${context}: permission denied`);
    default:
      return new HostError('wewnetrzny', `${context}: ${code ?? 'unknown error'}`);
  }
}
