# When a delegated agent is finished

A thread that another thread started with `kybern_agent_delegate` has two states. Its thread status says whether a turn
runs. Its delegation status (`Thread.delegation.status`) says whether the work is done, and that is what its parent is
woken for. The code is `orchestrator/still_working.rs` in the daemon.

## The rule

A delegated agent is finished when its turn ended and nothing is left that will start it again. These will:

1. a message in its queue;
2. an agent it delegated work to itself, on any machine or in a sandbox, until that one's result reached it;
3. background work that its harness wakes it for, and 15 seconds after that work ended, in which the harness starts the
   agent again.

Until then the delegation is `running`, the parent hears nothing, and the result is the message of the last turn. The
agent tools list what it waits for (`waits_for`). A turn that failed or was interrupted ends the delegation at once,
except that an interrupted one with a message in its queue goes on with that.

## What never ends

- **A server.** A background command counts as one when, in two looks 30 seconds apart, every background command of the
  harness has a process below it that listens on a TCP port and uses at most a tenth of a processor. The daemon that runs
  the agent marks the task `left_running`, and nobody waits for it. A command that works beside a server (tests against a
  dev server) keeps both waited for: it ends, and wakes the agent. Windows can't tell; there the next rule applies.
- **Anything else** is waited for at most 30 minutes after the turn. Then the parent gets the result, with a line that
  names what still runs. If the agent goes on later after all, its delegation runs again and the parent gets that result
  too.

Work that is cut off (the harness exits, the box restarts) ends the delegation as `interrupted`.

## What the harnesses tell

- **Claude Code** reports background commands and monitors and starts the agent again when they end (`TurnResumed`). Its
  subagents and foreground commands already hold the turn open in the daemon.
- **Antigravity** on ACP: the driver holds the turn while commands run, and a later answer reopens it.
- **Codex** lists helpers and background terminals but never starts the agent for them. Its turn's end is the end; the
  result names what still runs and says that the agent isn't told when that ends.
- **Grok Build** starts its agent again when a background command or a subagent ends, so it is treated like Claude Code. A
  conversation that still runs on Cursor's SDK is not.
- **OpenCode, Pi, OMP and other ACP agents** don't say whether something will start the agent again. The
  turn's end is the end.
- Kybern's own delegated agents (2) and queued messages (1) work the same on every harness.

## Several answers

When a message was already waiting as the agent finished, the next turn starts at once. What the agent said before is a
result of its own, so it is kept (`meta` key `delegation_said:<thread>`, at most eight turns) and the parent gets it in
front of the last message, once, when the agent is finished. What an agent says while it waits for its background work or
its own agents is not kept. A report the parent has not read yet is joined with the next one of the same agent.

## Sandboxes and other machines

An agent in a sandbox is judged on the home machine, from the events its box sends, and also only when its work is saved
there. The box's daemon finds the servers. When its box is paused in the middle of a turn and doesn't come back, its parent is
told so, and gets the result after all when the turn goes on later. An agent on another machine is judged there; its parent's machine follows
`peer.delegation.get` and takes the first end it hears, so an agent that goes on after the 30 minutes reports only there.

## Waiting for the user

A plain question of an agent goes to its parent, which may answer it. Everything else only the user can answer: the agent
tools show it as `waits_on_user`, and a blocking wait ends early on it, once per request. For an agent on another machine
its machine says it (`DelegationInfo.waits_on_user`), and it counts for the parent's row there like a local one.
