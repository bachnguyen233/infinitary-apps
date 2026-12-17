import { AWAKE_ORDER, type AwakeLine, awakeOrders } from "@shared/awake";
import { FIRSTMATE_SESSION_ID } from "@shared/observe";
import { COMPUTER_AWAKE } from "../connection/cardCompatibility";
import { listsChange } from "../connection/contractChanges";
import type { HostCapabilities } from "../host";
import { formatServedLocalTime } from "../prompts/timeZone";

import { AwakeChoices, followWorkingComputers } from "./awakeChoices";
import type { ComputerChoiceModels } from "./computerChoice";
import { AwakeHold } from "./stayAwake";
import type { WorkDevices } from "./workDevices";

/**
 * Staying awake on the home (docs/helper.md, "Staying awake while it
 * works"): this computer's own hold and every computer's awake question,
 * following where crewmates' turns and background runs go on. `line` is each
 * row's line in Settings -> Devices, null for this computer; `stop` lets this
 * computer's hold go at quit.
 */
export function startHomeAwake(options: {
  host: Pick<HostCapabilities, "awake">;
  tasks: {
    workingDevices(): (string | null)[];
    onChange(listener: () => void): () => void;
  };
  /** The background commands this computer's job runner holds, by owner (`JobManager`). */
  jobs: { runningByOwner(): ReadonlyMap<string, number> };
  /** Background work a crewmate's client or another computer counts (`CrewFacts.clientWorkDevices`). */
  crew: { clientWorkDevices(): (string | null)[] };
  models: Pick<ComputerChoiceModels, "decide" | "allowsUse">;
  directions: { every(): string[] };
  work: Pick<WorkDevices, "ask" | "inReach" | "version">;
  nameOf: (computerId: string | null) => string;
  /** A row's line changed: Settings -> Devices reads the list again. */
  changed: () => void;
}): {
  line: (computerId: string | null) => AwakeLine | undefined;
  /** Background work started or ended, which no task write tells. */
  backgroundMoved: () => void;
  stop: () => void;
} {
  const here = options.host.awake ? new AwakeHold(options.host.awake, options.changed) : undefined;
  const choices = new AwakeChoices({
    models: options.models,
    directions: () => options.directions.every(),
    ...(here ? { here } : {}),
    nameOf: options.nameOf,
    tell: async (computerId, rule) => {
      const { work } = options;
      if (
        !work.inReach(computerId) ||
        !listsChange(work.version(computerId)?.changes, COMPUTER_AWAKE)
      )
        return undefined;
      return awakeOrders[AWAKE_ORDER].response.parse(
        await work.ask(computerId, AWAKE_ORDER, [rule]),
      );
    },
    now: Date.now,
    localTime: (at) => formatServedLocalTime(at),
    later: (ms, run) => {
      const timer = setTimeout(run, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    changed: options.changed,
    log: (line) => console.warn(`[awake] ${line}`),
  });
  const following = followWorkingComputers(
    {
      devices: () => {
        const crewJobs = [...options.jobs.runningByOwner().keys()].some(
          (owner) => owner !== FIRSTMATE_SESSION_ID,
        );
        return [
          ...options.tasks.workingDevices(),
          ...options.crew.clientWorkDevices(),
          ...(crewJobs ? [null] : []),
        ];
      },
      onChange: (listener) => options.tasks.onChange(listener),
    },
    (computerId, working) => choices.setWorking(computerId, working),
  );
  return {
    line: (computerId) => choices.line(computerId),
    backgroundMoved: following.read,
    stop: () => {
      following.stop();
      choices.dispose();
    },
  };
}
