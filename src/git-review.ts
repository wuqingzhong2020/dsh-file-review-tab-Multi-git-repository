/** Read-only Git review. Every repository is derived from the receiving session. */
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import type { ManagedWorkspace } from 'dsh-multi-git-repo-manager/types'
import type {
  GitReviewDiff,
  GitReviewFile,
  GitReviewFileRequest,
  GitReviewRepository,
  GitReviewRequest,
  GitReviewResult,
} from './git-review-types.ts'
import { inside, pathKey } from 'dsh-multi-git-repo-manager/workspace'
import { resolveTargetPaths } from 'dsh-multi-git-repo-manager'
import { REVIEW_SCOPES, usesWorkingTree } from './review-scopes.ts'
import {
  GIT_DIFF_FLAGS,
  MAX_GIT_REVIEW_BYTES,
  resolveDefaultBranchRequest,
  resolveGitComparison,
  runReviewGit,
} from './git-review-command.ts'
import {
  applyGitNumstat,
  parseGitCommits,
  parseGitNames,
  parseGitTextDiffs,
} from './git-review-parser.ts'

// Keep the existing public parser import available to callers and tests.
export { parseGitNames } from './git-review-parser.ts'

const MAX_FILES = 1000
const REPOSITORY_BATCH_SIZE = 4
type AdmitGitPaths = (paths: string[]) => Promise<string[]>

function gitPathAdmission(workspace: ManagedWorkspace, cwd: string, root: string): AdmitGitPaths {
  return async paths => {
    const owners = await resolveTargetPaths(workspace, cwd, paths.map(path => resolve(root, path)))
    return paths.filter((_, index) => {
      const owner = owners[index]
      return owner?.state === 'managed' && owner.target?.kind === 'git' && pathKey(owner.target.path) === pathKey(root)
    })
  }
}

async function resolveApprovedRepositories(
  workspace: ManagedWorkspace,
  repository?: string,
): Promise<GitReviewRepository[]> {
  const candidates = workspace.targets.filter(target => target.state === 'ready' && target.capabilities.git
    && (!repository || pathKey(target.path) === pathKey(repository)))
  const repositories: GitReviewRepository[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    try {
      const root = await realpath(
        (await runReviewGit(candidate.path, ['rev-parse', '--show-toplevel'])).trim(),
      )
      // Configured roots must be real repository roots; don't silently select a parent.
      if (pathKey(root) !== pathKey(candidate.path)) continue
      if (seen.has(pathKey(root))) continue
      seen.add(pathKey(root))
      repositories.push({
        name: candidate.name || basename(root),
        path: root,
        branch: '',
        branches: [],
        commits: [],
      })
    } catch {
      // A plain directory or an unavailable Git root has no Git review.
    }
  }
  return repositories
}

function resolveRepositoryFile(root: string, path: string): string {
  if (!path || path.includes('\0') || isAbsolute(path) || !inside(root, resolve(root, path))) {
    throw new Error('Invalid repository file path')
  }
  return resolve(root, path)
}

async function readUntrackedFile(
  root: string,
  path: string,
): Promise<{ text: string; binary: boolean }> {
  const candidate = resolveRepositoryFile(root, path)
  const stat = await lstat(candidate)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_GIT_REVIEW_BYTES) {
    return { text: '', binary: true }
  }
  if (!inside(root, await realpath(candidate))) {
    throw new Error('File resolves outside the repository')
  }
  const bytes = await readFile(candidate)
  const text = bytes.toString('utf8')
  return bytes.includes(0) || !Buffer.from(text).equals(bytes)
    ? { text: '', binary: true }
    : { text, binary: false }
}

function textLineCount(text: string): number {
  let count = text === '' || text.endsWith('\n') ? 0 : 1
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++
  return count
}

/** Without HEAD, the combined view treats each remaining disk file as added. */
async function includeUnbornWorkingTreeChanges(
  root: string,
  files: GitReviewFile[],
  admit: AdmitGitPaths,
): Promise<void> {
  const names = await runReviewGit(root, ['diff', ...GIT_DIFF_FLAGS, '--name-status', '-z', '--'])
  const unstaged = parseGitNames(names, root)
  const staged = new Set(files.map(file => file.path))
  for (const file of unstaged) {
    if (!staged.has(file.path)) files.push(file)
  }
  const approved = new Set(await admit(files.map(file => file.path)))
  for (let index = files.length - 1; index >= 0; index--) {
    const file = files[index]!
    if (!approved.has(file.path)) { files.splice(index, 1); continue }
    try {
      // A staged addition may have disappeared from disk before the first commit.
      await lstat(resolveRepositoryFile(root, file.path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      files.splice(index, 1)
      continue
    }
    file.untracked = true
    file.status = 'A'
  }
}

async function appendUntrackedFiles(root: string, files: GitReviewFile[], admit: AdmitGitPaths): Promise<void> {
  const names = (await runReviewGit(root, ['ls-files', '--others', '--exclude-standard', '-z']))
    .split('\0')
    .filter(Boolean)
  // Git reports an embedded repository as a directory, not a changed file.
  const paths = await admit(names.filter(path => !path.endsWith('/')))
  if (paths.length + files.length > MAX_FILES) {
    throw new Error(`Review exceeds ${MAX_FILES} files; select a smaller scope`)
  }
  const seen = new Set(files.map(file => file.path))
  for (const path of paths) {
    if (seen.has(path)) continue
    seen.add(path)
    files.push({
      repository: root,
      path,
      status: '?',
      added: 0,
      removed: 0,
      binary: false,
      untracked: true,
    })
  }
}

function comparisonPaths(file: GitReviewFile): string[] {
  return file.oldPath ? [file.oldPath, file.path] : [file.path]
}

async function listChangedFiles(
  root: string,
  request: GitReviewRequest,
  admit: AdmitGitPaths,
  detailPath?: string,
): Promise<{ files: GitReviewFile[]; comparison: string; args: string[] }> {
  request = await resolveDefaultBranchRequest(root, request)
  const comparison = await resolveGitComparison(root, request)
  const names = await runReviewGit(root, [
    'diff',
    ...GIT_DIFF_FLAGS,
    ...comparison.args,
    '--name-status',
    '-z',
    '--',
  ])
  const parsed = parseGitNames(names, root)
  const approved = new Set(await admit(parsed.flatMap(file => [file.path, ...(file.oldPath ? [file.oldPath] : [])])))
  const files = parsed.filter(file => approved.has(file.path) && (!file.oldPath || approved.has(file.oldPath)))
  // An unborn HEAD requires index + worktree changes to obtain the combined view.
  if (request.mode === 'uncommitted' && comparison.args.includes('--cached')) {
    await includeUnbornWorkingTreeChanges(root, files, admit)
  }
  if (usesWorkingTree(request.mode)) {
    await appendUntrackedFiles(root, files, admit)
  }
  if (files.length > MAX_FILES)
    throw new Error(`Review exceeds ${MAX_FILES} files; select a smaller scope`)
  // Always validate the full comparison, including both sides of renames and the
  // file budget. A lazy detail request only needs the selected file's contents.
  const selected = detailPath === undefined ? files : files.filter(file => file.path === detailPath)
  const tracked = selected.filter(file => !file.untracked)
  if (tracked.length) {
    const numstat = await runReviewGit(root, [
      '--literal-pathspecs', 'diff', ...GIT_DIFF_FLAGS, ...comparison.args, '--numstat', '-z', '--',
      ...(detailPath === undefined ? [] : comparisonPaths(tracked[0]!)),
    ])
    applyGitNumstat(numstat, tracked)
  }
  if (detailPath === undefined) {
    for (const file of selected) {
      if (!file.untracked) continue
      const content = await readUntrackedFile(root, file.path)
      file.added = textLineCount(content.text)
      file.binary = content.binary
    }
  }
  return { files: selected, comparison: comparison.comparison, args: comparison.args }
}

async function loadRepositoryMetadata(
  repository: GitReviewRepository,
  request: GitReviewRequest,
): Promise<void> {
  repository.branch = (
    await runReviewGit(repository.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(
      () => 'HEAD',
    )
  ).trim()
  if (REVIEW_SCOPES[request.mode].reference !== 'none') {
    repository.branches = (
      await runReviewGit(repository.path, [
        'for-each-ref',
        '--format=%(refname:short)',
        'refs/heads',
        'refs/remotes',
      ])
    )
      .split('\n')
      .filter(value => value && !value.endsWith('/HEAD'))
    const log = await runReviewGit(repository.path, [
      'log',
      '-50',
      '--format=%H%x00%s%x00%cs%x00',
    ]).catch(() => '')
    repository.commits.push(...parseGitCommits(log))
  }
}

export async function gitReview(
  workspace: ManagedWorkspace,
  cwd: string,
  request: GitReviewRequest,
): Promise<GitReviewResult> {
  const repositories = await resolveApprovedRepositories(workspace, request.repository)
  if (
    request.repository &&
    !repositories.some(repo => pathKey(repo.path) === pathKey(request.repository!))
  ) {
    throw new Error('Repository is outside this session')
  }
  const result: GitReviewResult = {
    repositories,
    files: [],
    warnings: [...workspace.warnings],
    comparisons: [],
  }
  // Bound concurrency to four repositories to keep large projects responsive.
  for (let start = 0; start < repositories.length; start += REPOSITORY_BATCH_SIZE) {
    await Promise.all(
      repositories.slice(start, start + REPOSITORY_BATCH_SIZE).map(async repo => {
        if (request.repository && pathKey(repo.path) !== pathKey(request.repository)) return
        try {
          await loadRepositoryMetadata(repo, request)
          const changes = await listChangedFiles(repo.path, request, gitPathAdmission(workspace, cwd, repo.path))
          result.files.push(...changes.files)
          result.comparisons.push(`${repo.name}: ${changes.comparison}`)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          result.warnings.push(`${repo.name}: ${message}`)
        }
      }),
    )
  }
  result.files.sort(
    (a, b) => a.repository.localeCompare(b.repository) || a.path.localeCompare(b.path),
  )
  const owners = await resolveTargetPaths(workspace, cwd, result.files.map(file => resolve(file.repository, file.path)))
  result.files = result.files.filter((file, index) => owners[index]?.state === 'managed' && owners[index]?.target?.kind === 'git' && pathKey(owners[index]!.target!.path) === pathKey(file.repository))
  return result
}

export async function gitReviewDiff(
  workspace: ManagedWorkspace,
  cwd: string,
  request: GitReviewFileRequest,
): Promise<GitReviewDiff> {
  const repo = (await resolveApprovedRepositories(workspace, request.repository)).find(
    repo => pathKey(repo.path) === pathKey(request.repository),
  )
  if (!repo) throw new Error('Repository is outside this session')
  const filename = resolveRepositoryFile(repo.path, request.path)
  const [owner] = await resolveTargetPaths(workspace, cwd, [filename])
  if (owner?.state !== 'managed' || owner.target?.kind !== 'git' || pathKey(owner.target.path) !== pathKey(repo.path)) throw new Error('File belongs to another target or an unmanaged boundary')
  const changes = await listChangedFiles(repo.path, request, gitPathAdmission(workspace, cwd, repo.path), request.path)
  const file = changes.files[0]
  if (!file) throw new Error('This file changed; refresh the review')
  const content = file.untracked ? await readUntrackedFile(repo.path, file.path) : undefined
  if (file.binary || content?.binary) {
    return { diffs: [], binary: true, note: 'Binary, symbolic link, or file exceeds 2 MiB' }
  }
  if (content) {
    return {
      diffs: [{ path: filename, oldText: null, newText: content.text, oldStart: 1, newStart: 1 }],
      binary: false,
      note: '',
    }
  }
  // Keep the actual comparison's full context. The client displays three lines
  // initially and reveals twenty at a time without reading a different version.
  const patch = await runReviewGit(repo.path, [
    '--literal-pathspecs', 'diff',
    ...GIT_DIFF_FLAGS,
    ...changes.args,
    '--unified=2147483647',
    '--',
    ...comparisonPaths(file),
  ])
  const diffs = parseGitTextDiffs(patch, filename)
  return {
    diffs,
    binary: !diffs.length && /^(?:Binary files .* differ|GIT binary patch)$/m.test(patch),
    note: diffs.length ? '' : 'Rename or file mode change; no text difference',
  }
}
