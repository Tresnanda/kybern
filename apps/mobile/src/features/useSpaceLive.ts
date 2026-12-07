// The one read of "what is live in this space" that Home and the Activity page
// share: every linked machine's lists (`useLists`, honouring the machine
// filter), narrowed to the active space's top-level threads (`spaceThreads`),
// with the same working test. A count on Home and the page it opens read this,
// so they can't disagree about which machines or which space they cover.
import { useCallback, useMemo } from "react";
import type { Thread } from "../state/protocol";
import { threadHasActivity } from "../state/runtime";
import { useSpaceProjects } from "../state/spaces";
import { useLists } from "../state/useLists";
import { spaceThreads } from "./homeModel";
import { keepRestoredPlaces } from "./restoredPlaces";

export function useSpaceLive() {
  const lists = useLists();
  const spaceProjects = useSpaceProjects();
  const isWorking = useCallback((t: Thread) => threadHasActivity(t, lists.activity), [lists.activity]);
  const live = useMemo(() => spaceThreads(keepRestoredPlaces(lists.threads), spaceProjects), [lists.threads, spaceProjects]);
  return { lists, spaceProjects, live, isWorking };
}
