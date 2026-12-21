// OpenAI-style: a six-step setup guide with a checkbox per step.
export default `<script>
  const [done, setDone] = useState({})
  const toggle = (k) => (v) => setDone(d => ({ ...d, [k]: v }))
  const count = Object.values(done).filter(Boolean).length
</script>
<Progress value={count} max={6} label={\`\${count} of 6 done\`} />
<Steps>
  <Step title="Install the CLI">
    <Code lang="sh">brew install kybern</Code>
    <Checkbox label="Installed" checked={!!done.install} onChange={toggle("install")} />
  </Step>
  <Step title="Start the daemon">
    <Code lang="sh">kybernd --port 4199</Code>
    <Checkbox label="Running" checked={!!done.daemon} onChange={toggle("daemon")} />
  </Step>
  <Step title="Pair your phone">
    <Text>Open Settings → Devices and scan the code with the mobile app.</Text>
    <Checkbox label="Paired" checked={!!done.pair} onChange={toggle("pair")} />
  </Step>
  <Step title="Add a project">
    <Code lang="sh">kybern projects add ~/code/app</Code>
    <Checkbox label="Added" checked={!!done.project} onChange={toggle("project")} />
  </Step>
  <Step title="Sign in to an agent">
    <Text>Claude Code, Codex or OpenCode: any one is enough to start.</Text>
    <Checkbox label="Signed in" checked={!!done.agent} onChange={toggle("agent")} />
  </Step>
  <Step title="Start a thread">
    <Text>Ask for something small first, like <Kbd>explain the build</Kbd>.</Text>
    <Checkbox label="Started" checked={!!done.thread} onChange={toggle("thread")} />
  </Step>
</Steps>
`;
