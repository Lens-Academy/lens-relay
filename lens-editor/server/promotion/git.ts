import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  isPromotionPathExcluded,
  validatePromotionPaths,
  validatePromotableRepoPath,
} from './path-validation.ts';
import {
  PromotionError,
  type PromotionBranch,
  type PromotionChangesResponse,
  type PromotionConfig,
  type PromotionDiffResponse,
  type PromotionFileChange,
  type PromotionFileStatus,
  type PromotionPrRequest,
  type PromotionStatusResponse,
} from './types.ts';
import { buildPromotionCurriculumIndex, embeddedImagePaths, type PromotionTreeSnapshot } from './curriculum.ts';

const GIT_TIMEOUT_MS = 30_000;
const DEFAULT_FETCH_MIN_INTERVAL_MS = 30_000;
const GIT_KILL_AFTER_TIMEOUT_MS = 1_000;
const PROMOTION_REPO_OWNER_KEY = 'lens-editor.promotionRepoOwner';
const PRODUCTION_REMOTE = 'production';
const STAGING_REMOTE = 'staging';
const gitQueuesByRepoDir = new Map<string, Promise<void>>();

interface PromotionReadCache {
  heads: BranchHeads | null;
  lastFetchMs: number;
  /** Counts invalidations, so a fetch that started before one does not store what it read. */
  generation: number;
  changes: { heads: BranchHeads; files: PromotionFileChange[]; generatedAt: string } | null;
}

// Keyed by resolved repoDir, like gitQueuesByRepoDir: service instances
// sharing a checkout must also share the read cache, or one instance's
// fetch would move refs under another's stale cached heads.
const readCachesByRepoDir = new Map<string, PromotionReadCache>();

function getOrCreateReadCache(key: string): PromotionReadCache {
  let cache = readCachesByRepoDir.get(key);
  if (!cache) {
    cache = { heads: null, lastFetchMs: 0, changes: null, generation: 0 };
    readCachesByRepoDir.set(key, cache);
  }
  return cache;
}

interface BranchHeads {
  mainSha: string;
  stagingSha: string;
}

interface GitPromotionService {
  getChanges(): Promise<PromotionChangesResponse>;
  getStatus(path: string): Promise<PromotionStatusResponse>;
  getDiff(path: string): Promise<PromotionDiffResponse>;
  createPromotionBranch(
    request: Pick<PromotionPrRequest, 'paths'>,
  ): Promise<PromotionBranch>;
  /** Drop the cached branch heads, so the next read fetches production again. */
  forgetFetched(): void;
}

export async function spawnFile(command: string, args: string[], options: { cwd: string }): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await runCommand(command, args, options);
  return { stdout: stdout.toString('utf8'), stderr };
}

function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; input?: string },
): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'Never',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own session and process group, so a timeout kills git's helpers (remote-https, ssh) too.
      detached: process.platform !== 'win32',
    });

    const stdoutChunks: Buffer[] = [];
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | null = null;
    const timeoutError = () => new PromotionError(504, `Command timed out: ${command} ${args.join(' ')}`, 'git_timeout');

    function settle(error: Error | null, value?: { stdout: Buffer; stderr: string }): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      if (error) reject(error);
      else resolve(value!);
    }

    function killTree(signal: NodeJS.Signals): void {
      try {
        if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Already gone.
      }
    }

    // On timeout, settle only once the command has exited: callers hold the repo's
    // git lock until then, and a git still dying may hold index.lock.
    const timeout = setTimeout(() => {
      timedOut = true;
      if (child.exitCode !== null || child.signalCode !== null) {
        // Exited, but something that left the group still holds its output open.
        killTree('SIGKILL');
        settle(timeoutError());
        return;
      }
      killTree('SIGTERM');
      killTimer = setTimeout(() => {
        killTree('SIGKILL');
        // Last resort for a process SIGKILL cannot end at once (uninterruptible I/O).
        killTimer = setTimeout(() => settle(timeoutError()), gitKillAfterTimeoutMs());
      }, gitKillAfterTimeoutMs());
    }, gitTimeoutMs());

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.on('error', error => {
      settle(error);
    });
    child.on('exit', () => {
      if (!timedOut) return;
      // A helper that ignored SIGTERM must not outlive its parent.
      killTree('SIGKILL');
      settle(timeoutError());
    });
    child.on('close', code => {
      if (code !== 0) {
        settle(new PromotionError(500, stderr.trim() || `Command failed: ${command} ${args.join(' ')}`, 'git_failed'));
        return;
      }
      settle(null, { stdout: Buffer.concat(stdoutChunks), stderr });
    });

    // A command that exits early closes stdin; its exit status reports the failure.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

export function createGitPromotionService(config: PromotionConfig): GitPromotionService {
  const fetchMinIntervalMs = config.fetchMinIntervalMs ?? DEFAULT_FETCH_MIN_INTERVAL_MS;
  const cacheKey = config.repoDir ? path.resolve(config.repoDir) : '<unconfigured-promotion-repo>';
  const cache = getOrCreateReadCache(cacheKey);

  async function withGitLock<T>(operation: () => Promise<T>): Promise<T> {
    return withRepoGitLock(config.repoDir, operation);
  }

  async function withRepoGitLock<T>(repoDir: string, operation: () => Promise<T>): Promise<T> {
    const key = repoDir ? path.resolve(repoDir) : '<unconfigured-promotion-repo>';
    const previous = gitQueuesByRepoDir.get(key) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const next = run.then(
      () => undefined,
      () => undefined,
    );
    gitQueuesByRepoDir.set(key, next);

    try {
      return await run;
    } finally {
      if (gitQueuesByRepoDir.get(key) === next) {
        gitQueuesByRepoDir.delete(key);
      }
    }
  }

  async function git(args: string[]): Promise<string> {
    const { stdout } = await spawnFile('git', args, { cwd: config.repoDir });
    return stdout.trimEnd();
  }

  async function readTreeSnapshot(ref: string): Promise<PromotionTreeSnapshot> {
    const rawPaths = await git(['ls-tree', '-r', '-z', '--name-only', ref]);
    const paths = new Set(splitNul(rawPaths));
    const markdownPaths = [...paths].filter(filePath => filePath.toLowerCase().endsWith('.md'));
    const markdown = await readBlobsBatch(ref, markdownPaths);
    return { paths, markdown };
  }

  async function readBlobsBatch(ref: string, filePaths: string[]): Promise<Map<string, string>> {
    if (filePaths.length === 0) return new Map();
    const { stdout: output } = await runCommand('git', ['cat-file', '--batch'], {
      cwd: config.repoDir,
      input: filePaths.map(filePath => `${ref}:${filePath}\n`).join(''),
    });
    const result = new Map<string, string>();
    let offset = 0;
    for (const filePath of filePaths) {
      const headerEnd = output.indexOf(0x0a, offset);
      if (headerEnd === -1) throw new PromotionError(500, 'Malformed git cat-file response', 'git_failed');
      const header = output.subarray(offset, headerEnd).toString('utf8');
      const sizeMatch = header.match(/\sblob\s(\d+)$/);
      if (!sizeMatch) throw new PromotionError(500, `Unable to read Git blob: ${filePath}`, 'git_failed');
      const size = Number.parseInt(sizeMatch[1], 10);
      const start = headerEnd + 1;
      const end = start + size;
      if (end > output.length) throw new PromotionError(500, 'Truncated git cat-file response', 'git_failed');
      result.set(filePath, output.subarray(start, end).toString('utf8'));
      offset = end + 1;
    }
    return result;
  }

  async function ensureRepo(): Promise<void> {
    if (!config.repoUrl || !config.repoDir) {
      throw new PromotionError(503, 'Promotion Git repository is not configured', 'promotion_not_configured');
    }

    const gitDir = path.join(config.repoDir, '.git');
    try {
      const stat = await fs.stat(gitDir);
      if (!stat.isDirectory()) {
        throw new PromotionError(500, 'Promotion repository is not a Git checkout', 'invalid_repo');
      }
      await verifyExistingCheckoutRemoteSafety();
      await verifyPromotionRepoOwner();
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      await fs.mkdir(path.dirname(config.repoDir), { recursive: true });
      await spawnFile('git', ['clone', '-o', PRODUCTION_REMOTE, config.productionRepoUrl, config.repoDir], {
        cwd: path.dirname(config.repoDir),
      });
      await markPromotionRepoOwner();
    }

    await ensureConfiguredRemote(PRODUCTION_REMOTE, config.productionRepoUrl);
    await ensureConfiguredRemote(STAGING_REMOTE, config.stagingRepoUrl);
    await git(['config', 'user.email', 'lens-editor-promotion@example.invalid']);
    await git(['config', 'user.name', 'Lens Editor Promotion']);
  }

  async function verifyExistingCheckoutRemoteSafety(): Promise<void> {
    try {
      const remoteUrl = await git(['config', '--get', `remote.${PRODUCTION_REMOTE}.url`]);
      if (remoteUrl !== config.productionRepoUrl) {
        throw new PromotionError(
          500,
          `Promotion repository ${PRODUCTION_REMOTE} remote does not match configured repository: ${remoteUrl}`,
          'invalid_repo_origin',
        );
      }
    } catch (error) {
      if (error instanceof PromotionError && error.code === 'invalid_repo_origin') throw error;
      await verifyLegacyOriginIfPresent(config.productionRepoUrl);
    }
  }

  async function ensureConfiguredRemote(name: string, url: string): Promise<void> {
    try {
      const remoteUrl = await git(['config', '--get', `remote.${name}.url`]);
      if (remoteUrl !== url) {
        throw new PromotionError(
          500,
          `Promotion repository ${name} remote does not match configured repository: ${remoteUrl}`,
          'invalid_repo_origin',
        );
      }
    } catch (error) {
      if (error instanceof PromotionError && error.code === 'invalid_repo_origin') throw error;
      if (name === PRODUCTION_REMOTE) {
        await verifyLegacyOriginIfPresent(url);
      }
      await git(['remote', 'add', name, url]);
    }
  }

  async function verifyLegacyOriginIfPresent(url: string): Promise<void> {
    try {
      const originUrl = await git(['config', '--get', 'remote.origin.url']);
      if (originUrl !== url) {
        throw new PromotionError(
          500,
          `Promotion repository origin does not match configured repository: ${originUrl}`,
          'invalid_repo_origin',
        );
      }
    } catch (error) {
      if (error instanceof PromotionError && error.code === 'invalid_repo_origin') throw error;
      // No origin remote is fine for checkouts cloned with the explicit production remote.
    }
  }

  async function markPromotionRepoOwner(): Promise<void> {
    await git(['config', PROMOTION_REPO_OWNER_KEY, 'true']);
  }

  async function verifyPromotionRepoOwner(): Promise<void> {
    try {
      const owner = await git(['config', '--get', PROMOTION_REPO_OWNER_KEY]);
      if (owner === 'true') return;
    } catch {
      // Fall through to a promotion-specific error so unsafe existing checkouts fail closed.
    }

    throw new PromotionError(
      500,
      'Promotion repository is not owned by the Lens Editor promotion service',
      'invalid_repo_owner',
    );
  }

  async function fetchBranches(): Promise<BranchHeads> {
    await git([
      'fetch',
      PRODUCTION_REMOTE,
      `+refs/heads/${config.mainBranch}:refs/remotes/${PRODUCTION_REMOTE}/${config.mainBranch}`,
      '--prune',
    ]);
    await git([
      'fetch',
      STAGING_REMOTE,
      `+refs/heads/${config.stagingBranch}:refs/remotes/${STAGING_REMOTE}/${config.stagingBranch}`,
      '--prune',
    ]);
    const mainSha = await git(['rev-parse', productionRef()]);
    const stagingSha = await git(['rev-parse', stagingRef()]);
    return { mainSha, stagingSha };
  }

  // Read endpoints are polled every 10s by every open editor tab
  // (EditorArea's PROMOTION_STATUS_REFRESH_MS). Uncached, each poll cost two
  // remote fetches plus one `git diff --numstat` per changed file, which
  // saturated prod's 2 vCPUs (2026-08-06). Throttle remote fetches and key
  // the changed-files list on the branch heads so the per-file diff fan-out
  // reruns only when a branch actually moves.
  async function fetchBranchesThrottled(): Promise<BranchHeads> {
    if (cache.heads && Date.now() - cache.lastFetchMs < fetchMinIntervalMs) {
      return cache.heads;
    }
    // forgetFetched runs outside the git lock, while a read may be part-way
    // through its fetch: that read's heads predate the merge, so it must not
    // store them as fresh.
    const generation = cache.generation;
    const heads = await fetchBranches();
    if (cache.generation === generation) {
      cache.heads = heads;
      cache.lastFetchMs = Date.now();
    }
    return heads;
  }

  async function getChangedFilesCached(
    heads: BranchHeads,
  ): Promise<{ files: PromotionFileChange[]; generatedAt: string }> {
    if (
      cache.changes &&
      cache.changes.heads.mainSha === heads.mainSha &&
      cache.changes.heads.stagingSha === heads.stagingSha
    ) {
      return { files: [...cache.changes.files], generatedAt: cache.changes.generatedAt };
    }
    const files = await getChangedFiles();
    cache.changes = { heads, files, generatedAt: new Date().toISOString() };
    console.log(
      `Promotion changed-files cache refreshed: ${files.length} file(s) for ${heads.mainSha.slice(0, 8)}..${heads.stagingSha.slice(0, 8)}`,
    );
    return { files: [...files], generatedAt: cache.changes.generatedAt };
  }

  function invalidatePromotionCache(): void {
    cache.heads = null;
    cache.changes = null;
    cache.lastFetchMs = 0;
    cache.generation += 1;
  }

  async function getChangedFiles(): Promise<PromotionFileChange[]> {
    const nameStatus = await git([
      'diff',
      '--name-status',
      '--find-renames',
      '-z',
      `${productionRef()}..${stagingRef()}`,
    ]);
    const changes = parseNameStatus(nameStatus);

    const promotableChanges = changes.filter(change => (
      !isPromotionPathExcluded(change.path) && !(change.oldPath && isPromotionPathExcluded(change.oldPath))
    ));

    // One whole-tree numstat, not one per file: staging can lead production
    // by thousands of files, and spawning a `git diff` for each at once
    // exceeded the git timeout on prod (504 on promotion, 2026-09-27).
    const stats = parseNumstat(await git([
      'diff',
      '--numstat',
      '--find-renames',
      '-z',
      `${productionRef()}..${stagingRef()}`,
    ]));

    return promotableChanges.map(change => ({
      ...change,
      ...(stats.get(numstatKey(change.oldPath, change.path)) ?? { additions: 0, deletions: 0, isBinary: false }),
    }));
  }

  async function listCurrentChangesNoRenames(): Promise<string[]> {
    const output = await git(['diff', '--cached', '--name-only', '--no-renames', '-z', productionRef()]);
    return splitNul(output);
  }

  async function getBlob(rev: string, filePath: string): Promise<{ oid: string; size: number } | null> {
    const output = await git(['ls-tree', '-z', '-l', rev, '--', literalPathspec(filePath)]);
    const entry = splitNul(output)[0];
    if (!entry) return null;

    const match = entry.match(/^\d+\s+blob\s+([0-9a-f]{40,64})\s+(\d+|-)\t/);
    if (!match || match[2] === '-') return null;
    return { oid: match[1], size: Number.parseInt(match[2], 10) };
  }

  async function getDiffForChange(pathValue: string, change: PromotionFileChange | null): Promise<string> {
    const pathspecs = change?.oldPath
      ? [literalPathspec(change.oldPath), literalPathspec(change.path)]
      : [literalPathspec(change?.path ?? pathValue)];
    return git([
      'diff',
      '--find-renames',
      `${productionRef()}..${stagingRef()}`,
      '--',
      ...pathspecs,
    ]);
  }

  function findChangeForPath(changes: PromotionFileChange[], filePath: string): PromotionFileChange | null {
    return changes.find(change => change.path === filePath || change.oldPath === filePath) ?? null;
  }

  function expandSelectedChanges(changes: PromotionFileChange[], selectedPaths: string[]): {
    selectedChanges: PromotionFileChange[];
    allowedPaths: Set<string>;
  } {
    const selected = new Map<string, PromotionFileChange>();
    const selectedPathSet = new Set(selectedPaths);

    for (const change of changes) {
      if (selectedPathSet.has(change.path) || (change.oldPath && selectedPathSet.has(change.oldPath))) {
        selected.set(`${change.oldPath ?? ''}\0${change.path}`, change);
      }
    }

    const allowedPaths = new Set<string>();
    for (const change of selected.values()) {
      allowedPaths.add(change.path);
      if (change.oldPath) allowedPaths.add(change.oldPath);
    }

    return { selectedChanges: [...selected.values()], allowedPaths };
  }

  /** `selectedPaths` plus the changed images their staging Markdown embeds
   *  (`![[attachments/x.png]]`): without them production validation reports
   *  image-not-found. */
  async function withEmbeddedImages(changes: PromotionFileChange[], selectedPaths: string[]): Promise<string[]> {
    const promotable = new Set(
      changes.filter(change => change.status !== 'deleted' && !isPromotionPathExcluded(change.path)).map(change => change.path),
    );
    const markdownPaths = selectedPaths.filter(filePath => filePath.toLowerCase().endsWith('.md') && promotable.has(filePath));
    const markdown = await readBlobsBatch(stagingRef(), markdownPaths);
    const paths = new Set(selectedPaths);
    for (const text of markdown.values()) {
      for (const image of embeddedImagePaths(text)) {
        if (promotable.has(image)) paths.add(image);
      }
    }
    return [...paths];
  }

  return {
    forgetFetched: invalidatePromotionCache,

    getChanges() {
      return withGitLock(async () => {
        await ensureRepo();
        const heads = await fetchBranchesThrottled();
        const { files, generatedAt } = await getChangedFilesCached(heads);
        const [stagingTree, productionTree] = await Promise.all([
          readTreeSnapshot(stagingRef()),
          readTreeSnapshot(productionRef()),
        ]);
        return {
          mainSha: heads.mainSha,
          generatedAt,
          files,
          curriculum: buildPromotionCurriculumIndex(stagingTree, productionTree, files),
        };
      });
    },

    getStatus(pathValue: string) {
      return withGitLock(async () => {
        const filePath = validatePromotableRepoPath(pathValue);
        await ensureRepo();
        const heads = await fetchBranchesThrottled();
        const { files: changes } = await getChangedFilesCached(heads);
        const change = findChangeForPath(changes, filePath);
        if (!change) {
          return {
            path: filePath,
            oldPath: null,
            status: 'identical',
            additions: 0,
            deletions: 0,
            isBinary: false,
            mainSha: heads.mainSha,
          };
        }
        return { ...change, mainSha: heads.mainSha };
      });
    },

    getDiff(pathValue: string) {
      return withGitLock(async () => {
        const filePath = validatePromotableRepoPath(pathValue);
        await ensureRepo();
        const heads = await fetchBranchesThrottled();
        const { files: changes } = await getChangedFilesCached(heads);
        const change = findChangeForPath(changes, filePath);
        const beforePath = change?.oldPath ?? filePath;
        const afterPath = change?.path ?? filePath;

        return {
          path: change?.path ?? filePath,
          mainSha: heads.mainSha,
          status: change?.status ?? 'identical',
          isBinary: change?.isBinary ?? false,
          beforeBlob: await getBlob(productionRef(), beforePath),
          afterBlob: await getBlob(stagingRef(), afterPath),
          diff: await getDiffForChange(filePath, change),
        };
      });
    },

    createPromotionBranch(request: Pick<PromotionPrRequest, 'paths'>) {
      return withGitLock(async () => {
        // Mutations always work from a fresh fetch; drop caches so reads
        // after the promotion also refetch.
        invalidatePromotionCache();
        await ensureRepo();
        const heads = await fetchBranches();
        const changes = await getChangedFiles();
        const requestedPaths = validateRequestedPathInputs(request.paths);
        if (changes.length === 0) {
          throw new PromotionError(409, 'Selected files do not differ from production', 'nothing_to_promote');
        }
        const selectedPaths = await withEmbeddedImages(changes, validatePromotionPaths(requestedPaths, changes));
        const { selectedChanges, allowedPaths } = expandSelectedChanges(changes, selectedPaths);
        const branch = createBranchName(config.branchPrefix);

        await git(['reset', '--hard']);
        await git(['clean', '-fd']);
        await git(['switch', '-C', branch, productionRef()]);
        await git(['reset', '--hard', productionRef()]);
        await git(['clean', '-fd']);

        for (const change of selectedChanges) {
          if (change.oldPath) {
            await git(['rm', '-f', '--ignore-unmatch', '--', literalPathspec(change.oldPath)]);
          }
          if (change.status === 'deleted') {
            await git(['rm', '-f', '--ignore-unmatch', '--', literalPathspec(change.path)]);
          } else {
            await git([
              'restore',
              '--source',
              stagingRef(),
              '--worktree',
              '--staged',
              '--',
              literalPathspec(change.path),
            ]);
          }
        }

        const changedPaths = await listCurrentChangesNoRenames();
        if (changedPaths.length === 0) {
          throw new PromotionError(409, 'Selected files do not differ from production', 'nothing_to_promote');
        }
        for (const changedPath of changedPaths) {
          if (!allowedPaths.has(changedPath)) {
            throw new PromotionError(500, `Promotion changed an unselected path: ${changedPath}`, 'unselected_path_changed');
          }
        }

        await git([
          'commit',
          '-m',
          'Promote selected course files',
          '-m',
          `Source staging commit: ${heads.stagingSha}`,
        ]);
        await git(['push', PRODUCTION_REMOTE, `refs/heads/${branch}:refs/heads/${branch}`]);

        return {
          branch,
          mainSha: heads.mainSha,
          sourceStagingSha: heads.stagingSha,
          headSha: await git(['rev-parse', 'HEAD']),
          paths: selectedPaths,
        };
      });
    },
  };

  function productionRef(): string {
    return `refs/remotes/${PRODUCTION_REMOTE}/${config.mainBranch}`;
  }

  function stagingRef(): string {
    return `refs/remotes/${STAGING_REMOTE}/${config.stagingBranch}`;
  }
}

function parseNameStatus(output: string): PromotionFileChange[] {
  const tokens = splitNul(output);
  const changes: PromotionFileChange[] = [];

  for (let index = 0; index < tokens.length; ) {
    const statusToken = tokens[index++];
    const statusCode = statusToken[0];

    if (statusCode === 'R') {
      const oldPath = tokens[index++];
      const newPath = tokens[index++];
      changes.push({
        path: newPath,
        oldPath,
        status: 'renamed',
        additions: 0,
        deletions: 0,
        isBinary: false,
      });
      continue;
    }

    const filePath = tokens[index++];
    changes.push({
      path: filePath,
      oldPath: null,
      status: mapStatus(statusCode),
      additions: 0,
      deletions: 0,
      isBinary: false,
    });
  }

  return changes;
}

interface ChangeStats {
  additions: number;
  deletions: number;
  isBinary: boolean;
}

// `git diff --numstat -z` emits `added\tdeleted\tpath\0`, or for renames
// `added\tdeleted\t\0oldPath\0newPath\0`; binary files report `-` counts.
function parseNumstat(output: string): Map<string, ChangeStats> {
  const tokens = output ? output.split('\0') : [];
  const stats = new Map<string, ChangeStats>();

  for (let index = 0; index < tokens.length; ) {
    const line = tokens[index++];
    if (line === '') continue;
    const [rawAdditions, rawDeletions, inlinePath] = splitNumstatLine(line);
    const isRename = inlinePath === '';
    const oldPath = isRename ? tokens[index++] : null;
    const filePath = isRename ? tokens[index++] : inlinePath;
    const isBinary = rawAdditions === '-' || rawDeletions === '-';
    stats.set(numstatKey(oldPath, filePath), {
      additions: isBinary ? 0 : Number.parseInt(rawAdditions, 10),
      deletions: isBinary ? 0 : Number.parseInt(rawDeletions, 10),
      isBinary,
    });
  }

  return stats;
}

function splitNumstatLine(line: string): [string, string, string] {
  const firstTab = line.indexOf('\t');
  const secondTab = line.indexOf('\t', firstTab + 1);
  return [line.slice(0, firstTab), line.slice(firstTab + 1, secondTab), line.slice(secondTab + 1)];
}

function numstatKey(oldPath: string | null, filePath: string): string {
  return `${oldPath ?? ''}\0${filePath}`;
}

function mapStatus(statusCode: string): PromotionFileStatus {
  if (statusCode === 'A') return 'added';
  if (statusCode === 'D') return 'deleted';
  return 'modified';
}

function splitNul(output: string): string[] {
  if (!output) return [];
  return output.split('\0').filter(token => token !== '');
}

function literalPathspec(filePath: string): string {
  return `:(literal)${filePath}`;
}

function gitTimeoutMs(): number {
  return readPositiveInteger(process.env.PROMOTION_GIT_TIMEOUT_MS, GIT_TIMEOUT_MS);
}

function gitKillAfterTimeoutMs(): number {
  return readPositiveInteger(process.env.PROMOTION_GIT_KILL_AFTER_MS, GIT_KILL_AFTER_TIMEOUT_MS);
}

function readPositiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function validateRequestedPathInputs(paths: unknown): string[] {
  const syntheticChangedFiles: PromotionFileChange[] = Array.isArray(paths)
    ? paths
        .filter((pathValue): pathValue is string => typeof pathValue === 'string')
        .map(pathValue => ({
          path: validatePromotableRepoPath(pathValue),
          oldPath: null,
          status: 'modified',
          additions: 0,
          deletions: 0,
          isBinary: false,
        }))
    : [];

  return validatePromotionPaths(paths, syntheticChangedFiles);
}

function createBranchName(prefix: string): string {
  const safePrefix = prefix.replace(/\/+$/, '');
  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const suffix = crypto.randomBytes(4).toString('hex');
  return `${safePrefix}/${timestamp}-${suffix}`;
}
