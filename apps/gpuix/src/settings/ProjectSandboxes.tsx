// Settings → Projects, this project's sandboxes: whether its agents may start them, which env files they get, and whether they
// get the GitHub login. Only there once a sandbox service is connected.
import { useEffect, useState } from 'react'
import { SANDBOX_AGENTS_PERMISSIONS } from '../../../../packages/kybern-client/src/sandboxAgents.ts'
import type { SandboxAgentsPermission, SandboxGithub } from '../../../../packages/kybern-client/src/types.ts'
import { Switch } from '../kit/Switch.tsx'
import { EnvFileList } from '../provision/parts.tsx'
import { toastProblem } from '../problems/toast.ts'
import { GITHUB_NOTE, githubTitle } from '../sandboxes/Setup.tsx'
import { useSandboxes, useSandboxesOn } from '../sandboxes/store.ts'
import { machineOfProjectId, requireProjectClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section, Select } from './controls.tsx'
import { useResource } from './resource.ts'

/** Keyed by project. */
export function ProjectSandboxes({ projectId }: { projectId: string }) {
  const t = useTheme()
  const on = useSandboxesOn()
  const service = useSandboxes((s) => s.services.find((item) => item.connected)?.id)
  // These are the same on every machine; one that has the project knows them.
  const machine = machineOfProjectId(projectId)
  const info = useResource('sandboxes.project.get', { project_id: projectId, service: service ?? '' }, on && !!service, machine)
  const login = useResource('sandbox.github.get', { project_id: projectId }, on && !!service, machine)
  const [permission, setPermission] = useState<SandboxAgentsPermission | null>(null)
  const [github, setGithub] = useState<SandboxGithub | null>(null)
  const [envFiles, setEnvFiles] = useState<string[] | null>(null)
  // The answer a permission or env files card gave meanwhile is in the next read.
  useEffect(() => { if (info.data) setPermission(info.data.agents ?? null) }, [info.data])
  useEffect(() => { if (info.data) setEnvFiles(info.data.env_files_decided ? info.data.env_files.filter((file) => file.allowed).map((file) => file.path) : null) }, [info.data])
  useEffect(() => { if (login.data) setGithub(login.data) }, [login.data])
  if (!on || !service || !permission) return null

  const allow = (agents: SandboxAgentsPermission) => {
    const before = permission
    setPermission(agents)
    void requireProjectClient(projectId).call('sandboxes.project.update', { project_id: projectId, service, agents })
      .then((next) => setPermission(next.agents ?? agents), (error) => { setPermission(before); toastProblem(error, { action: 'change what agents may do in this project' }) })
  }
  // Unticking every file means none is copied; the next sandbox doesn't ask again.
  const copy = (files: string[]) => {
    const before = envFiles
    setEnvFiles(files)
    void requireProjectClient(projectId).call('sandboxes.project.update', { project_id: projectId, service, env_files: files })
      .then(() => {}, (error) => { setEnvFiles(before); toastProblem(error, { action: 'change which env files are copied' }) })
  }
  const share = (enabled: boolean) => {
    const before = github!
    // The same as every other project: it follows the switch for all of them again.
    const everywhere = before.setting ?? !!before.source
    setGithub({ ...before, enabled, project_setting: enabled === everywhere ? undefined : enabled })
    void requireProjectClient(projectId).call('sandbox.github.set', { project_id: projectId, ...(enabled === everywhere ? {} : { enabled }) })
      .then(setGithub, (error) => { setGithub(before); toastProblem(error, { action: 'change GitHub access' }) })
  }
  // Nothing to choose for a project that isn't on GitHub, or without a login.
  const title = github ? githubTitle(github) : ''
  return <Section title="Sandboxes">
    <Row key="agents" testId="project-sandbox-agents" title="Agents may start sandboxes">
      <Select compact label="Agents may start sandboxes" testId="project-sandbox-agents-select" value={permission} onChange={(value) => allow(value as SandboxAgentsPermission)} options={SANDBOX_AGENTS_PERMISSIONS} />
    </Row>
    {!!info.data?.env_files.length && envFiles && <div key="env" testId="project-sandbox-env" style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: 18, paddingRight: 18, paddingTop: 16, paddingBottom: 16 }}>
      <Label color={t.text} size={14} lineHeight={21} weight={500}>Env files copied</Label>
      <EnvFileList testId="project-sandbox-env-files" plan={info.data} selected={envFiles} onChange={copy} disabled={false} hint={null} />
    </div>}
    {github?.source && github.host && <Row key="github" testId="project-sandbox-github" title={title} description={GITHUB_NOTE}>
      <Switch testId="project-sandbox-github-switch" aria-label={title} checked={github.project_setting ?? github.setting ?? true} onCheckedChange={share} />
    </Row>}
  </Section>
}
