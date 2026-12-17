import {
  AWAKE_DIRECTION_MAX,
  type AwakePower,
  type AwakeRule,
  type AwakeSay,
  USUAL_AWAKE_RULE,
} from "@shared/awake";
import type { DecisionAnswer, DecisionQuestion, DecisionState } from "@shared/decisions";
import type { ComputerChoiceModels } from "./computerChoice";
import { directionsThatFit } from "./computerChoice";

/**
 * The awake question (docs/decision-models.md, "The uses"; docs/helper.md,
 * "Staying awake while it works"): what the person's standing directions say
 * about keeping one computer awake while it runs their work, read with the
 * local time and its power source. The answer covers plugged in and on
 * battery at once, so a power change reads the kept answer again without
 * asking; a third signal says whether the answer depends on the time, and
 * only such an answer is asked again each local quarter hour. Usual, unsure,
 * a failure or an unknown option keeps the default (`USUAL_AWAKE_RULE`).
 */

export const AWAKE_QUESTION_VERSION = "aw1";

export type AwakeChoiceInput = {
  computer: { name: string; here: boolean };
  /** The power source it read when asked. */
  power: AwakePower;
  /** The local time and zone, as the first mate reads it (`formatServedLocalTime`). */
  localTime: string;
  /** Every current standing direction, each whole. */
  directions: readonly string[];
};

export type AwakeAnswer = {
  rule: AwakeRule;
  /** The answer depends on the time: ask again at the next local quarter hour while work runs. */
  timed: boolean;
  source?: string;
};

const UNSURE = "unsure";
const SAYS = { keep: "keep", sleep: "sleep", usual: "usual" } as const;
const CLOCK = { yes: "yes", no: "no" } as const;
const NO_DIRECTION = "none";

/** 0 is a, 25 is z, 26 is aa; letters only, as a chat model's one-word answer is parsed. */
function letters(n: number): string {
  return (n >= 26 ? letters(Math.floor(n / 26) - 1) : "") + String.fromCharCode(97 + (n % 26));
}

const directionId = (index: number) => `d${letters(index)}`;

// i18n-exempt: served only to the decision model, never shown to a person
const SETTING =
  "An app runs a person's AI work on their computers. While work runs on a computer, the app can keep that computer from going to sleep when it is idle; the display may still sleep, and closing a laptop's lid still sleeps it.";
// i18n-exempt: served only to the decision model, never shown to a person
const WHICH_COUNT =
  "Only directions about the computer sleeping, staying awake, its power or battery, or when it may be left running decide this. Directions about which computer runs which work, merging, models or anything else do not.";

function powerQuestion(name: string, power: AwakePower): DecisionQuestion {
  // i18n-exempt: served only to the decision model, never shown to a person
  const on = power === "plugged" ? "plugged in" : "on battery power";
  // i18n-exempt: served only to the decision model, never shown to a person
  return {
    type: "choice",
    version: AWAKE_QUESTION_VERSION,
    instructions: [
      SETTING,
      `Answer what the standing directions say about keeping ${name} awake while it runs work and is ${on}, at the time local_time gives.`,
      WHICH_COUNT,
      "A direction that names a time applies only at that time; read local_time to tell whether it applies now. The minute its time starts counts as inside it; the minute its time ends does not.",
    ].join("\n"),
    criteria: {
      [SAYS.keep]: `The directions say to keep ${name} awake while it works ${on} now.`,
      [SAYS.sleep]: `The directions say to let ${name} sleep as usual ${on} now, even while it works.`,
      [SAYS.usual]: `No direction says whether ${name} should stay awake ${on} now, so the app's default applies.`,
      [UNSURE]: "The facts given do not make the answer clear.",
    },
    abstain: UNSURE,
  };
}

export function awakeQuestions(input: AwakeChoiceInput): Record<string, DecisionQuestion> {
  const { name } = input.computer;
  const { kept } = directionsThatFit(input.directions);
  return {
    plugged: powerQuestion(name, "plugged"),
    battery: powerQuestion(name, "battery"),
    // i18n-exempt: served only to the decision model, never shown to a person
    clock: {
      type: "choice",
      version: AWAKE_QUESTION_VERSION,
      instructions: [
        SETTING,
        `Answer whether what the standing directions say about keeping ${name} awake changes with the time of day or the day of the week.`,
        WHICH_COUNT,
      ].join("\n"),
      criteria: {
        [CLOCK.yes]: "A direction about it names hours, a time of day or days of the week.",
        [CLOCK.no]: "No direction about it depends on the time, or none says anything about it.",
        [UNSURE]: "The facts given do not make the answer clear.",
      },
      abstain: UNSURE,
    },
    // i18n-exempt: served only to the decision model, never shown to a person
    which: {
      type: "choice",
      version: AWAKE_QUESTION_VERSION,
      instructions: [
        SETTING,
        `Name the standing direction that decides whether ${name} stays awake while it works now, by its id in standing_directions.`,
        WHICH_COUNT,
      ].join("\n"),
      criteria: {
        ...Object.fromEntries(
          kept.map((_, index) => [
            directionId(index),
            `The direction marked ${directionId(index)} decides it.`,
          ]),
        ),
        [NO_DIRECTION]: `No direction says whether ${name} should stay awake while it works.`,
        [UNSURE]: "The facts given do not make the answer clear.",
      },
      abstain: UNSURE,
    },
  };
}

export function awakeState(input: AwakeChoiceInput): DecisionState {
  const { kept, leftOut } = directionsThatFit(input.directions);
  // i18n-exempt: served only to the decision model, never shown to a person
  return {
    facts: {
      computer: `${input.computer.name} (${input.computer.here ? "this computer, the one Infinitary's window runs on" : "another computer of the person's"})`,
      power_now: input.power === "plugged" ? "plugged in" : "on battery power",
      local_time: input.localTime,
      standing_directions: kept.length
        ? kept.map((text, index) => `${directionId(index)}: ${text}`).join("\n")
        : "None.",
      ...(leftOut ? { directions_left_out: leftOut } : {}),
    },
  };
}

function said(answer: DecisionAnswer | undefined): string | undefined {
  return answer?.outcome === "answered" ? answer.value : undefined;
}

function sayOf(answer: DecisionAnswer | undefined): AwakeSay {
  const value = said(answer);
  return value === SAYS.keep || value === SAYS.sleep ? value : "usual";
}

/** The rule the answers name; anything but keep or sleep is the default for that power source. */
export function readAwakeAnswer(
  input: AwakeChoiceInput,
  answers: Record<string, DecisionAnswer | undefined>,
): AwakeAnswer {
  const plugged = sayOf(answers.plugged);
  const battery = sayOf(answers.battery);
  const source = Object.values(answers).find((answer) => answer?.source)?.source;
  // A direction whose hours have not come yet says nothing now and still
  // depends on the time, so an answer is asked again each quarter hour unless
  // the model said plainly that the time does not matter; that way a
  // direction with hours is neither missed when they start nor followed past them.
  const timed = said(answers.clock) !== CLOCK.no;
  if (plugged === "usual" && battery === "usual")
    return { rule: USUAL_AWAKE_RULE, timed, ...(source ? { source } : {}) };
  const { kept } = directionsThatFit(input.directions);
  const which = said(answers.which);
  const at = kept.findIndex((_, index) => directionId(index) === which);
  const text = at >= 0 ? kept[at]?.trim() : undefined;
  const direction =
    text && text.length > AWAKE_DIRECTION_MAX ? `${text.slice(0, AWAKE_DIRECTION_MAX - 1)}…` : text;
  return {
    rule: { plugged, battery, ...(direction ? { direction } : {}) },
    timed,
    ...(source ? { source } : {}),
  };
}

/**
 * Asks once. With no direction at all there is nothing to read, and with
 * the use off the person chose the default: neither asks. The service bounds
 * the call and never throws, so a failure is the default.
 */
export async function askAwake(
  models: Pick<ComputerChoiceModels, "decide" | "allowsUse">,
  input: AwakeChoiceInput,
  signal: AbortSignal,
): Promise<AwakeAnswer> {
  if (input.directions.length === 0 || !models.allowsUse("awake"))
    return { rule: USUAL_AWAKE_RULE, timed: false };
  const answers = await models.decide(
    // One call, as the computer question's signals passed its gate together.
    { purpose: "awake", use: "awake", together: true },
    awakeState(input),
    awakeQuestions(input),
    signal,
  );
  return readAwakeAnswer(input, answers);
}
