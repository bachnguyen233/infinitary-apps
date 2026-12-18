import type { LoadSnapshot } from "@shared/load";
import { crewCeilingBytes, startCrewGroups } from "../crewGroups";
import { hostPlatform } from "../platform";
import { CrewMemory } from "./crewMemory";
import { startWindowsCrew } from "./windowsCrew";

/**
 * Starts the crew's memory ceiling and its watch for one computer's line: on
 * Linux the person's systemd groups (./crewMemory.ts), on Windows one crew
 * job (./windowsCrew.ts). A launch whose resources are stand-ins (a journey)
 * touches neither: its programs start as part 1 alone starts them.
 */
export function startCrewWatch(options: {
  isolated?: boolean;
  /** Where Windows' crew job saves its task jobs for the next run (./windowsCrew.ts). */
  crewFile: string;
}): {
  crew: () => LoadSnapshot["crew"];
  ceiling: () => number | undefined;
} {
  const none = { crew: () => undefined, ceiling: () => undefined };
  if (options.isolated) return none;
  if (hostPlatform() === "win32") return startWindowsCrew(options.crewFile) ?? none;
  void startCrewGroups();
  const watch = new CrewMemory();
  watch.start();
  return { crew: () => watch.reading(), ceiling: crewCeilingBytes };
}
