/** Phones and the choice of a sandbox's system are drawn on made-up data only until they exist: the fixture
 *  (`remote.fixture.tsx`) sets this, the app never does. A sandbox's desktop is real (`desktops.ts`), and made up under the flag. */
export const REMOTE_SCREENS = process.env.KYBERN_REMOTE_SCREENS === 'fixture'
