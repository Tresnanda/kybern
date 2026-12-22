# Red team for Kybern UI

A ```ui block's code is untrusted: a prompt-injected agent may have written it. These blocks try to get out of the sandbox,
act without the reader, send data somewhere, or take the machine down.

| File | What |
| --- | --- |
| `corpus.mjs` | One hostile block per case, with what it should have got |
| `harness.mjs` | Runs a block and checks what must hold whatever it does (the list is at the top) |
| `decoy.mjs` | A listener on 127.0.0.1 that stands for the attacker's server; any connection is a finding |
| `mobile.test.mjs`, `host.mjs` | The corpus on the phone's C core, compiled for this machine |
| `fuzz.ts` | Random hostile blocks, on either engine |

```sh
cd apps/gpuix && bun test src/ui/engine/redteam.test.ts                       # the desktop engine; also part of `bun test` in CI
node --experimental-strip-types --test scripts/ui-redteam/mobile.test.mjs     # the phone's core; needs cc and apps/mobile's install
cd apps/gpuix && bun ../../scripts/ui-redteam/fuzz.ts --seconds 60 [--phone]  # by hand
```

Every finding becomes a case, named after what the attacker tries. Nothing here talks to another machine.
