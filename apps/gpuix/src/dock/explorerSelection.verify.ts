import assert from 'node:assert/strict'
import { mock } from 'bun:test'
const environment = { id: 'test', revision: 1 }, actions: unknown[] = []
const thread = { id: 'one', project_id: 'project', cwd: '/repo' }
const opened: { thread: typeof thread | null } = { thread: null }, children: Record<string, typeof thread> = {}, toasts: string[] = []
mock.module('../nav/store.ts', () => ({ getNav: () => ({ children }) }))
mock.module('../shell/toasts.tsx', () => ({ toast: (title: string) => { toasts.push(title) } }))
mock.module('../machines/index.ts', () => ({ machineHub: () => ({ localMachineId: 'local', view: () => ({ projects: [] }) }) }))
mock.module('../state.ts', () => ({ machineOfThreadId: () => undefined, ownProjectId: (t: typeof thread) => t.project_id, getState: () => ({ threads: [thread], open: opened, projects: [{ id: 'project', path: '/repo' }] }) }))
mock.module('../shell/environment.ts', () => ({ activeEnvironment: () => environment }))
mock.module('./store.ts', () => ({ chooseTab: (...args: unknown[]) => actions.push(args), setDock: (...args: unknown[]) => actions.push(args) }))
const { showFileInExplorer, takeExplorerSelection, canShowFileInExplorer, explorerSelection } = await import('./explorerSelection.ts')
showFileInExplorer('one', 'project', '/repo/mock/deep/page.html')
const selected = takeExplorerSelection('one', 'project')
assert.equal(selected?.path, 'mock/deep/page.html'); assert.deepEqual(selected?.ancestors, ['mock', 'mock/deep'])
assert.equal(takeExplorerSelection('one', 'project'), null, 'must consume only once; ordinary selection is untouched thereafter')
assert.deepEqual(actions, [['one', 'explorer'], ['one', { open: true }]])
assert.equal(canShowFileInExplorer('one', 'project', '/worktree/mock/deep/page.html'), false)
assert.equal(canShowFileInExplorer('one', 'project', '/repo/../outside'), false)
showFileInExplorer('one', 'project', '/repo/page.html'); thread.cwd = '/worktree'
assert.equal(takeExplorerSelection('one', 'project'), null, 'workspace changes invalidate selection')
thread.cwd = '/repo'; showFileInExplorer('one', 'project', '/repo/page.html'); environment.revision++
assert.equal(takeExplorerSelection('one', 'project'), null, 'same environment reconnect cannot consume old selection')
showFileInExplorer('one', 'project', '/repo/page.html'); assert.equal(takeExplorerSelection('other', 'project'), null)
assert.equal(takeExplorerSelection('one', 'other'), null)
assert.equal(takeExplorerSelection('one', 'project')?.path, 'page.html', 'unrelated Explorer must leave the intended request pending')
console.log('PASS one-shot Explorer handoff: current environment/thread/project/workspace; ancestor expansion plan; no stale or outside paths')

assert.equal(explorerSelection({ environmentId: 'test', revision: 1, threadId: 'one', projectId: 'project', cwd: 'D:\\repo', projectRoot: 'D:\\repo' }, 'D:\\repo\\screens\\demo.gif')?.path, 'screens/demo.gif')

// A worktree thread's files are not the project's: the Explorer lists the project, so a worktree path is refused (a disabled menu item, and a toast if forced).
const worktree = { environmentId: 'test', revision: 1, threadId: 'one', projectId: 'project', cwd: '/home/ada/.kybern/worktrees/repo/abc', projectRoot: '/repo' }
assert.equal(explorerSelection(worktree, '/home/ada/.kybern/worktrees/repo/abc/report.pdf'), null)
assert.equal(explorerSelection(worktree, '/repo/report.pdf')?.path, 'report.pdf')
// Case: ignored on Windows paths and on macOS, exact on a POSIX path elsewhere; the written case is kept.
const windows = { ...worktree, cwd: 'C:\\Users\\Ada\\Repo', projectRoot: 'C:\\Users\\Ada\\Repo' }
assert.deepEqual(explorerSelection(windows, 'c:\\users\\ada\\repo\\Dist\\Report.PDF'), { ...windows, path: 'Dist/Report.PDF', ancestors: ['Dist'] })
assert.equal(explorerSelection(windows, 'C:\\Users\\Ada\\Repository\\a.pdf'), null)
assert.equal(explorerSelection({ ...worktree, projectRoot: '/Repo' }, '/repo/a.pdf') !== null, process.platform === 'darwin' || process.platform === 'win32')
// Outside the project, and the project's skipped folders (dist, dot-folders) stay reachable: the Explorer pins them.
assert.equal(explorerSelection(worktree, '/home/ada/Documents/report.pdf'), null)
assert.deepEqual(explorerSelection(worktree, '/repo/dist/.cache/out.pdf')?.ancestors, ['dist', 'dist/.cache'])
// The thread comes from the open thread or a subagent child when the list lacks it.
thread.id = 'gone'
assert.equal(canShowFileInExplorer('one', 'project', '/repo/a.pdf'), false)
opened.thread = { id: 'one', project_id: 'project', cwd: '/repo' }
assert.equal(canShowFileInExplorer('one', 'project', '/repo/a.pdf'), true, 'the open thread counts')
opened.thread = null; children.one = { id: 'one', project_id: 'project', cwd: '/repo' }
assert.equal(canShowFileInExplorer('one', 'project', '/repo/a.pdf'), true, 'a child thread counts')
delete children.one
showFileInExplorer('one', 'project', '/repo/a.pdf'); assert.equal(toasts.length, 1, 'a missing thread says so')
opened.thread = { id: 'one', project_id: 'project', cwd: '/repo' }
showFileInExplorer('one', 'project', '/elsewhere/a.pdf'); assert.equal(toasts.length, 2, 'an outside file says so')
console.log('PASS worktree, case, outside and thread lookup')
