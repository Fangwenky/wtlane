export const WTLANE_DIRECTIVE_FILE_ENV_KEY = "WTLANE_DIRECTIVE_FILE" as const;

/**
 * Checks whether a string contains any C0 (`0x00-0x1f`), DEL (`0x7f`), or
 * C1 (`0x80-0x9f`) control character.
 */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * Strips all 7-bit & 8-bit ANSI/VT escape sequences (CSI, OSC, DCS/SOS/PM/APC,
 * nF, and 2-byte ESC) plus all C0/DEL/C1 control characters (`0x00-0x1f`,
 * `0x7f-0x9f`) so untrusted metadata (GitHub PR titles, branch names, hosts,
 * error targets) can never inject terminal control sequences (e.g. OSC 52).
 */
export function sanitizeTerminalText(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const code = input.charCodeAt(i);

    // 7-bit ESC sequences
    if (code === 0x1b) {
      const next = input.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI: ESC [ ... final byte 0x40..0x7e
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) {
            break;
          }
        }
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ] ... terminated by BEL (0x07), ST (ESC \), or C1 ST (0x9c)
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && input.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // DCS / SOS / PM / APC: ESC P/X/^/_ ... terminated by ST (ESC \) or C1 ST (0x9c)
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          if (c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && input.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next >= 0x20 && next <= 0x2f) {
        // nF sequence: ESC <intermediate 0x20..0x2f>+ <final 0x30..0x7e>
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          i += 1;
          if (c >= 0x30 && c <= 0x7e) {
            break;
          }
        }
        continue;
      }
      if (next >= 0x30 && next <= 0x7e) {
        // 2-byte ESC sequence
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // 8-bit C1 CSI (0x9b)
    if (code === 0x9b) {
      i += 1;
      while (i < input.length) {
        const c = input.charCodeAt(i);
        i += 1;
        if (c >= 0x40 && c <= 0x7e) {
          break;
        }
      }
      continue;
    }

    // 8-bit C1 OSC (0x9d)
    if (code === 0x9d) {
      i += 1;
      while (i < input.length) {
        const c = input.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && input.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    // 8-bit C1 DCS / SOS / PM / APC (0x90, 0x98, 0x9e, 0x9f)
    if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      i += 1;
      while (i < input.length) {
        const c = input.charCodeAt(i);
        if (c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && input.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      i += 1;
      continue;
    }

    out += input[i] ?? "";
    i += 1;
  }
  return out;
}

/**
 * Returns a shallow copy of `env` with `WTLANE_DIRECTIVE_FILE` stripped so
 * spawned child processes can never write back to the parent shell's cd file.
 */
export function stripDirectiveEnv<T extends NodeJS.ProcessEnv | Record<string, string>>(env: T): T {
  if (!(WTLANE_DIRECTIVE_FILE_ENV_KEY in env)) {
    return { ...env };
  }
  const copy = { ...env };
  delete copy[WTLANE_DIRECTIVE_FILE_ENV_KEY];
  return copy;
}
