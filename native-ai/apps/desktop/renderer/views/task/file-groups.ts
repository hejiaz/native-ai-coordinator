import type { DesktopAppState } from '../../controller.ts';
import { baseName, type StageEdge, type StageFile, type StageView } from './team-model.ts';

const FOLDER = 'folder:';

/** The task's own folder, relative to its workspace, as the task list reads it. */
export function taskFolder(state: Pick<DesktopAppState, 'bootstrap'>, taskId: string): string | undefined {
  return state.bootstrap?.tasks.find((task) => task.taskId === taskId)?.folder;
}

/**
 * The folder a file is shown under, or nothing when it shows by itself: a file in the workspace root, in the task's
 * folder or in one of the task folder's own folders (a step's output folder) shows by itself; anything deeper shows
 * under its folder at that level.
 */
function shownUnder(path: string, folder: string | undefined): string | undefined {
  const inTask = folder !== undefined && path.startsWith(`${folder}/`);
  const parts = (inTask ? path.slice(folder.length + 1) : path).split('/').filter(Boolean);
  const level = inTask ? 2 : 1;
  if (parts.length <= level) return undefined;
  return [...inTask ? [folder] : [], ...parts.slice(0, level)].join('/');
}

const READINESS_ORDER = ['writing', 'unavailable'];
/** The fewest files a folder holds before the page lists it as one entry: fewer read better by name. */
const GROUP_AT = 4;

/**
 * The files as the task page lists them: each by itself where `shownUnder` leaves it, the rest one entry per folder
 * of four or more with how many files it holds, in the order each first appears; a smaller folder shows its files. A folder
 * reads as being written while any of its files is, made by its one maker, at its latest file's time.
 */
export function groupFiles(files: readonly StageFile[], folder: string | undefined): StageFile[] {
  const under = new Map<string, StageFile[]>();
  for (const file of files) {
    const at = shownUnder(file.path, folder);
    if (at !== undefined) under.set(at, [...under.get(at) ?? [], file]);
  }
  const entries: StageFile[] = [];
  const placed = new Set<string>();
  for (const file of files) {
    const at = shownUnder(file.path, folder);
    const members = at === undefined ? [] : under.get(at)!;
    if (members.length < GROUP_AT) { entries.push(file); continue; }
    if (placed.has(at!)) continue;
    placed.add(at!);
    const makers = new Set(members.map(({ producer }) => producer));
    entries.push({
      artifactId: `${FOLDER}${at}`, name: `${baseName(at!)}/`, path: at!, count: members.length,
      userSupplied: members.every(({ userSupplied }) => userSupplied),
      readiness: READINESS_ORDER.find((word) => members.some(({ readiness }) => readiness === word)) ?? 'ready',
      producer: makers.size === 1 ? members[0]!.producer : null,
      at: members.map(({ at: time }) => time).filter((time) => time !== null).sort().at(-1) ?? null,
    });
  }
  return entries;
}

/**
 * The entry each file shows as: itself, or its folder's. A file `alone` names, such as a finished task's final file,
 * always shows as itself, and the rest group without it.
 */
export function entryOf(
  files: readonly StageFile[], folder: string | undefined, alone: ReadonlySet<string> = new Set(),
): Map<string, StageFile> {
  const entries = groupFiles(files.filter(({ artifactId }) => !alone.has(artifactId)), folder);
  const byPath = new Map([...entries, ...files.filter(({ artifactId }) => alone.has(artifactId))]
    .map((entry) => [entry.artifactId, entry]));
  return new Map(files.map((file) => {
    const at = shownUnder(file.path, folder);
    return [file.artifactId, byPath.get(file.artifactId) ?? byPath.get(`${FOLDER}${at}`)!];
  }));
}

/** The files a folder entry holds, by their path inside it: those shown under it, not every file below it. */
export function folderFiles(files: readonly StageFile[], path: string, folder: string | undefined): StageFile[] {
  return files.filter((file) => shownUnder(file.path, folder) === path)
    .map((file) => ({ ...file, name: file.path.slice(path.length + 1) }));
}

/**
 * The stage with its files grouped as the page lists them: one line per seat, folder and kind, a read line stale when
 * any file it stands for was read stale. The view the panels read keeps every file.
 */
export function groupStage(view: StageView, folder: string | undefined): StageView {
  const entries = entryOf(view.files, folder);
  const edges = new Map<string, StageEdge>();
  for (const edge of view.edges) {
    const file = entries.get(edge.file)?.artifactId ?? edge.file;
    const id = file === edge.file ? edge.id : `${edge.kind}:${edge.seat}:${file}`;
    const known = edges.get(id);
    edges.set(id, known ? { ...known, stale: known.stale || edge.stale } : { ...edge, id, file });
  }
  return { ...view, files: groupFiles(view.files, folder), edges: [...edges.values()] };
}

/** What a file entry opens: its own file, or its folder's list. */
export function entrySubject(entry: Pick<StageFile, 'artifactId' | 'path' | 'count'>):
  { kind: 'file'; artifactId?: string; folder?: string } {
  return entry.count === undefined ? { kind: 'file', artifactId: entry.artifactId }
    : { kind: 'file', folder: entry.path };
}
