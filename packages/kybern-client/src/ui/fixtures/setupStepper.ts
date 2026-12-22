// OpenAI-style: a six-step setup guide. Steps shows how far along the reader is; nothing else needs to.
export default `<Steps>
  <Step title="Install the CLI">
    <Code lang="sh">brew install kybern</Code>
  </Step>
  <Step title="Start the daemon">
    <Text>It keeps running in the background and serves this computer on port 4199.</Text>
    <Code lang="sh">kybernd --port 4199</Code>
  </Step>
  <Step title="Pair your phone">
    <Text>Open Settings → Devices and scan the code with the mobile app.</Text>
  </Step>
  <Step title="Add a project">
    <Code lang="sh">kybern projects add ~/code/app</Code>
  </Step>
  <Step title="Sign in to an agent">
    <Text>Claude Code, Codex or OpenCode: any one is enough to start.</Text>
  </Step>
  <Step title="Start a thread">
    <Text>Ask for something small first, like “explain the build”.</Text>
    <Button variant="primary" onClick={() => kybern.reply("Setup is done. Explain the build.", { label: "Explain the build" })}>Ask now</Button>
  </Step>
</Steps>
`;
