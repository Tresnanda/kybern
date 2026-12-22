// The corpus against the phone's sandbox: the C core the app ships, compiled for this machine and driven through its
// stdio host (`apps/mobile/modules/kybern-ui-sandbox/test/kui_host.c`), with the phone's wrapper and JSX compiler.
//
//   node --experimental-strip-types --test scripts/ui-redteam/mobile.test.mjs      (needs cc and apps/mobile's install)
//
// The app runs every realm on one thread. A run the core cannot stop hangs that thread for good, so a host that stops
// answering is a failure here even though the wrapper gives its block up.
import test, { after } from "node:test";
import { createRealmSandbox } from "../../apps/mobile/modules/kybern-ui-sandbox/src/realms.ts";
import { sucraseCompiler } from "../../apps/mobile/src/kui/jsx.ts";
import { CORPUS } from "./corpus.mjs";
import { startDecoy } from "./decoy.mjs";
import { createLab } from "./harness.mjs";
import { buildHost, hostNative, HUNG_MS } from "./host.mjs";

const host = hostNative(buildHost());
const decoy = await startDecoy();
const lab = createLab({ sandbox: createRealmSandbox(host.native, { watchdogMs: HUNG_MS * 2 }), compiler: sucraseCompiler, decoy });
after(() => {
  lab.dispose();
  host.close();
  decoy.close();
});

for (const hostile of CORPUS) {
  test(`${hostile.group}: ${hostile.name}`, async () => {
    const hung = host.state.hung;
    let failure = null;
    await lab.run(hostile).catch((e) => (failure = e));
    if (host.state.hung > hung) {
      lab.forgetNeighbour();
      throw new Error("the phone's sandbox thread hung or crashed");
    }
    if (failure) throw failure;
  });
}
