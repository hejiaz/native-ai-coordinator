const SAFE_INHERITED_ENVIRONMENT_KEYS = [
  'APPDATA',
  'COMSPEC',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOCALAPPDATA',
  'LOGNAME',
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'USER',
  'WINDIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
] as const;

/** Build a child environment without forwarding ambient credentials or process-injection settings. */
export function minimalChildEnvironment(
  inherited: Readonly<Record<string, string | undefined>>,
  explicit: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of SAFE_INHERITED_ENVIRONMENT_KEYS) {
    const value = inherited[key];
    if (value !== undefined) result[key] = value;
  }
  for (const [key, value] of Object.entries(explicit)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value === undefined || value.includes('\0')) {
      throw new Error(`explicit child environment entry is invalid: ${key}`);
    }
    result[key] = value;
  }
  return result;
}

/** `value` as one shell word: unchanged when the shell would read it as it is, otherwise single-quoted. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}
