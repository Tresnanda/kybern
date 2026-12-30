// What a sandbox answers about a thread's own work, for `sandboxes.fixture.tsx`: its files, changes, keys and videos.
const problem = (data: Record<string, unknown>) => Object.assign(new Error('fixture'), { rpc: { code: -32010, message: 'fixture', data: { problem: data } } })
const TREE: Record<string, [string, 'dir' | 'file'][]> = {
  '': [['docs', 'dir'], ['src', 'dir'], ['.env.example', 'file'], ['package.json', 'file'], ['README.md', 'file']],
  src: [['checkout.ts', 'file'], ['totals.ts', 'file']],
  docs: [['billing.md', 'file']],
}
const CHANGED = [['src/checkout.ts', 41, 12], ['src/totals.ts', 18, 7], ['src/totals.test.ts', 63, 0]] as const

export const workHandlers = (p: Record<string, any>): Record<string, () => unknown> => ({
  'files.list': () => ({ entries: (TREE[p.path ?? ''] ?? []).map(([name, kind]) => ({ name, kind, path: p.path ? `${p.path}/${name}` : name })) }),
  'git.status': () => ({ is_git: true, branch: `kybern/${p.thread_id}`, dirty_files: 3, ahead: 1, behind: 0, remote_url: 'https://github.com/acme/acme-web.git' }),
  'threads.diff': () => ({ from: 'a1', to: 'b2', files: CHANGED.map(([path, additions, deletions]) => ({ path, status: deletions ? 'modified' : 'added', additions, deletions, binary: false })) }),
  'secrets.target': () => ({ file: p.file ?? '.env.local', replaces: false, ignored: true, tracked: false, exists: true }),
  'secrets.store': () => ({ env_key: p.env_key, file: p.file, gitignore_updated: false }),
  'threads.videos.get': () => { throw problem({ kind: 'offline', subject: 'sandbox_asleep', title: 'The sandbox is asleep', hint: 'It wakes with your next message.' }) },
  'integrations.list': () => ({ warnings: [], items: [{ id: 'linear', name: 'Linear', kind: 'connector', description: 'Issues and projects', scope: 'user', installed: true, enabled: true, status: 'Needs sign-in', actions: [], connect_url: null, can_login: true }] }),
})
