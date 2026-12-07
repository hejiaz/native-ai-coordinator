import { homedir } from 'node:os';

/**
 * The folders a failure names, never shows: a path in one becomes its name and "/…", the folder itself its name. The
 * data folder is in the home folder unless moved, so it is matched first.
 */
export interface PrivateRoots {
  /** The user's home folder, named "[home]". */
  home: string;
  /** Electron's data folder for the app, named "[user-data]". */
  userData: string;
}

/** This process's home folder, as the operating system reports it, and the app's data folder `userData`. */
export function privateRoots(userData: string): PrivateRoots {
  return { home: homedir(), userData };
}

/**
 * A URL and an absolute path run to the first space past their last slash. A folder's name may hold spaces, quotes and
 * colons (a mounted drive's "Work Drive", "John's Passport", a timestamped backup folder); a file's name ends at a
 * quote or a colon, so a line and column after it stay. A URL's scheme is the whole run of the characters a scheme may
 * hold, so no run is read again from each of them. An absolute path starts where no letter, digit, '.', '_' or '-'
 * comes right before its slash, "~" or drive letter, so a slash inside a word starts none: the product's own
 * slash-joined ids (`openai/chat/gpt-6/high`) and paths relative to a workspace stay readable. A slash starts a path
 * with at most one more after it, so no run of slashes is read again from each of them. A word after a space in a
 * folder's name never ends in a URL's scheme, so a path in a known folder, read before URLs are hidden, ends where any
 * other path does.
 */
const NAME = /(?:[^\s\\/]+(?:[^\S\r\n]+(?![^\s\\/]*[A-Za-z\d+.-]:\/\/)[^\s\\/]+)*[\\/]+)/u.source;
/** A URL's names hold spaces as a folder's do, but no quote or colon, so a URL never runs into the next one. */
const URL_NAME = /(?:[^\s"'`:\\/]+(?:[^\S\r\n]+[^\s"'`:\\/]+)*[\\/]+)/u.source;
const FILE_NAME = /[^\s"'`:\\/]*/u.source;
const URL_START = /(?<![a-z\d+.-])([a-z\d+.-]+):\/\/[\\/]*(?:[^\s"'`\\/]+[\\/]+)?/u.source;
const PATH_START = /(?<![\p{L}\p{N}._\]-])(?:[A-Za-z]:[\\/]+|~[\p{L}\p{N}._-]*\/[\\/]*|\/\/?)/u.source;
const URL_TEXT = new RegExp(`${URL_START}${URL_NAME}*[^\\s"'\`]*`, 'giu');
/**
 * Quoted, a path ends at a closing quote that the end, a space or punctuation follows, so a quote in a name does not;
 * it never runs into the next quoted path, so no line is read again from each.
 */
const QUOTED_PATH = new RegExp(
  `(["'\`])${PATH_START}(?:(?!["'\`]${PATH_START})[^\\r\\n])*?\\1(?=$|[\\s.,:;!?)\\]}>"'\`])`, 'gmu');
const ABSOLUTE_PATH = new RegExp(`${PATH_START}${NAME}+${FILE_NAME}`, 'gu');
/**
 * Any slash-joined run. It is taken out as a path only from a word that holds a quote, a colon or a masked path once
 * its closing punctuation and one pair of quotes around it are set aside, where it is the rest of a path whose name
 * ended early; never from a clean word such as an id, quoted or not.
 */
const SLASH_RUN = /(?:[A-Za-z]:[\\/]|\/)(?:[^\s"'`:]+[\\/])+[^\s"'`:]+/gu;
/** A masked path's name ends a word with its close, as "[private path]" holds a space. */
const MASKED = /(?:path|url|\[home|\[user-data)\]/u;
const LEFT_OVER = new RegExp(`["'\`:]|${MASKED.source}`, 'u');
/** In a word a path was masked in, what is glued to it is that path's rest, one name of it included. */
const REST = /[\\/](?!…)[^\s"'`:\\/]+/gu;

function leftOver(word: string): boolean {
  const bare = word.replace(/[.,;:!?)\]}>]+$/u, '').replace(/^(["'`])(.*)\1$/su, '$2');
  return LEFT_OVER.test(bare);
}

/**
 * The message of `error`, or `error` itself as text, with private paths and secrets taken out: what a failure may say
 * once it leaves the process that raised it, to a renderer, a phone, a dialog or the diagnostics log. A path in a
 * known folder is taken out whole, spaces included: to its closing quote when quoted, else as an absolute path's names
 * run. A URL is taken out as "[private url]", a file URL and an absolute path as "[private path]", and a secret's value
 * as "[REDACTED]".
 */
export function redactedMessage(error: unknown, roots: PrivateRoots): string {
  const message = error instanceof Error ? error.message : String(error);
  return withoutKnownFolders(message, roots)
    .replace(URL_TEXT, (_url, scheme: string) => scheme.toLowerCase() === 'file' ? '[private path]' : '[private url]')
    .replace(QUOTED_PATH, (_path, quote: string) => `${quote}[private path]${quote}`)
    .replace(ABSOLUTE_PATH, '[private path]')
    .replace(/\S+/gu, (word) => !leftOver(word) ? word
      : MASKED.test(word) ? word.replace(SLASH_RUN, '[private path]').replace(REST, '[private path]')
        : word.replace(SLASH_RUN, '[private path]'))
    .replace(/\b(token|secret|password|credential|cookie)\s*[:=]\s*[^\s,;]+/giu, '$1=[REDACTED]');
}

function withoutKnownFolders(message: string, roots: PrivateRoots): string {
  const folders: Array<[string, string]> = [[roots.userData, '[user-data]'], [roots.home, '[home]']];
  return folders
    .map(([path, name]): [string, string] => [path.replace(/[\\/]+$/u, ''), name])
    // A filesystem root would take every path for one in it.
    .filter(([path]) => !/^(?:[A-Za-z]:)?$/u.test(path))
    .sort(([left], [right]) => right.length - left.length)
    .reduce((text, [path, name]) => {
      const folder = `(?:file://)?${path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`;
      const named = (rest: string | undefined) => rest ? `${name}/…` : name;
      // Quoted, the path ends at a closing quote that the end, a space or punctuation follows, so an apostrophe in a
      // name does not end it, and never runs into the next quoted path in the folder, so no line is read again from
      // each; else its folders' names run on as an absolute path's do and its last name ends at a space or quote, and
      // the folder alone where a name could not go on, so a sibling folder whose name begins with this one's is not
      // taken for it.
      const quoted = new RegExp(`(["'\`])${folder}([\\\\/](?:(?!["'\`]${folder})[^\\r\\n])*?)?\\1` +
        `(?=$|[\\s.,:;!?)\\]}>"'\`])`, 'gu');
      const bare = new RegExp(
        `(?<![\\w.~%/\\\\-])${folder}(?:([\\\\/](?:${NAME})*[^\\s"'\`]*)|(?=$|[^\\w.~%-]|\\.(?:\\s|$)))`, 'gu');
      return text
        .replace(quoted, (_match, quote: string, rest?: string) => `${quote}${named(rest)}${quote}`)
        .replace(bare, (_match, rest?: string) => named(rest));
    }, message);
}
