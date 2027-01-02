// What Settings' search finds besides its pages: one line per setting, by the title its page shows. Picking one opens the page
// there and lights the row (`anchor.ts`). `searchIndex.test.ts` keeps the titles equal to the pages'.
import type { Tab } from './SettingsScreen.tsx'

export interface SettingEntry { tab: Tab; title: string; /** What else people call it. */ words?: string }

export const SETTINGS_INDEX: readonly SettingEntry[] = [
  { tab: 'general', title: 'Default agent', words: 'harness provider claude codex' },
  { tab: 'general', title: 'Default permissions', words: 'access approval full supervised plan' },
  { tab: 'general', title: 'Use a worktree for new threads', words: 'branch folder' },
  { tab: 'general', title: 'Generate thread titles', words: 'names' },
  { tab: 'general', title: 'Move inactive threads to Done', words: 'older archive' },
  { tab: 'general', title: 'Remove worktrees of archived threads', words: 'cleanup branch disk' },
  { tab: 'general', title: 'Ask before closing while threads work', words: 'quit close confirm' },
  { tab: 'general', title: 'Notifications', words: 'alerts banner sound' },
  { tab: 'general', title: 'Open files in', words: 'editor vs code zed' },
  { tab: 'appearance', title: 'Window', words: 'translucent glass solid blur opacity' },
  { tab: 'appearance', title: 'Interface size', words: 'zoom text bigger scale' },
  { tab: 'appearance', title: 'Show threads in one list', words: 'sidebar flat group projects' },
  { tab: 'agents', title: 'Add an agent', words: 'install harness acp registry gemini goose' },
  { tab: 'agents', title: 'Agent updates', words: 'version upgrade automatic' },
  { tab: 'agents', title: 'Compact idle threads', words: 'compaction context cache' },
  { tab: 'agents', title: 'Let agents go on without your answer', words: 'questions deadline time limit' },
  { tab: 'delegation', title: 'Active agents per thread', words: 'limit parallel subagents' },
  { tab: 'delegation', title: 'Active agents per Coordinator', words: 'limit parallel' },
  { tab: 'delegation', title: 'Before starting work', words: 'coordinator autonomy plan ask' },
  { tab: 'delegation', title: 'Agents work in', words: 'coordinator worktree checkout' },
  { tab: 'delegation', title: 'Push and open pull requests without asking', words: 'coordinator git pr' },
  { tab: 'delegation', title: 'Models for each kind of work', words: 'coordinator research implementation review design' },
  { tab: 'delegation', title: 'Delegation depth', words: 'nested subagents' },
  { tab: 'delegation', title: 'Refresh Coordinator context at', words: 'tokens handoff rotation' },
  { tab: 'integrations', title: 'Your servers', words: 'mcp add connect' },
  { tab: 'integrations', title: 'MCP gateway', words: 'servers' },
  { tab: 'projects', title: 'Stop what finished threads left running', words: 'dev server port process' },
  { tab: 'projects', title: 'Clean build output when archiving', words: 'target node_modules disk space' },
  { tab: 'projects', title: 'Worktrees', words: 'disk space clean' },
  { tab: 'computer', title: 'Let agents use phones', words: 'iphone simulator android emulator' },
  { tab: 'computer', title: 'App notes' },
  { tab: 'machines', title: 'Kybern Connect', words: 'phone add iphone ipad android qr github sign in out account delete anywhere remote devices turn off' },
  { tab: 'machines', title: 'Require approval for new devices', words: 'allow code connect security' },
  { tab: 'machines', title: 'Phones and tablets', words: 'pair iphone ipad android qr' },
  { tab: 'machines', title: 'Let your machines find each other', words: 'network tailscale' },
  { tab: 'machines', title: 'Keep this machine reachable when Kybern is closed', words: 'background login start' },
  { tab: 'machines', title: 'Share clipboard automatically', words: 'copy paste' },
  { tab: 'machines', title: 'Keep all machines on the same version', words: 'update' },
  { tab: 'machines', title: 'Check the network', words: 'doctor tailscale problem' },
  { tab: 'storage', title: 'Stop idle agents after', words: 'memory ram' },
  { tab: 'storage', title: 'Save power on battery', words: 'energy laptop' },
  { tab: 'storage', title: 'Most idle agents kept ready', words: 'memory ram warm' },
  { tab: 'storage', title: 'Close idle terminals after', words: 'shell memory' },
  { tab: 'storage', title: 'Stop Kybern’s background service after', words: 'daemon exit' },
  { tab: 'storage', title: 'Reclaim space', words: 'disk database compact vacuum size' },
  { tab: 'about', title: 'Update track', words: 'dev stable beta release' },
  { tab: 'about', title: 'Data folder', words: 'path location' },
  { tab: 'about', title: 'Terminal command', words: 'cli path install shell' },
]

/** 0 doesn't match; higher fits better: the title starts with it, a word of the title does, it is in the title, only its other names have it. */
export function settingScore(entry: SettingEntry, query: string): number {
  const text = query.trim().toLowerCase()
  if (text.length < 2) return 0
  const title = entry.title.toLowerCase()
  if (title.startsWith(text)) return 4
  if (` ${title}`.includes(` ${text}`)) return 3
  if (title.includes(text)) return 2
  const all = `${title} ${entry.words ?? ''}`.split(/\s+/)
  return text.split(/\s+/).every((part) => all.some((word) => word.startsWith(part))) ? 1 : 0
}

/** The settings that match, in the order of their pages, and the one Enter opens. */
export function findSettings(query: string): { found: SettingEntry[]; best: SettingEntry | null } {
  const scored = SETTINGS_INDEX.map((entry) => ({ entry, score: settingScore(entry, query) })).filter((item) => item.score > 0)
  const best = scored.reduce<(typeof scored)[number] | null>((top, item) => (!top || item.score > top.score ? item : top), null)
  return { found: scored.map((item) => item.entry), best: best?.entry ?? null }
}
