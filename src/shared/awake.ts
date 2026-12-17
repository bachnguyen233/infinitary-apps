import { z } from "zod";

/**
 * Staying awake while work runs (docs/helper.md, "Staying awake while it
 * works"): while a crewmate's turn or background run continues on a computer,
 * Infinitary keeps that computer from idle sleep when its rule allows. The
 * display may still sleep, and a closed lid still sleeps the computer. The
 * hold asks to stop idle sleep alone; that page names the Linux desktops
 * that then refuse the person's own Suspend too.
 *
 * The rule says, for each power source, whether to keep the computer awake.
 * `usual` is the default the person chose with the plan (keep it awake while
 * plugged in, let it sleep on battery); `keep` and `sleep` come from a
 * standing direction the awake question read (`awakeChoice.ts`).
 */
export const AWAKE_SAYS = ["keep", "sleep", "usual"] as const;
export const awakeSaySchema = z.enum(AWAKE_SAYS);
export type AwakeSay = z.infer<typeof awakeSaySchema>;

export const awakePowerSchema = z.enum(["plugged", "battery"]);
/** Where the computer's power comes from now; a computer with no battery is plugged in. */
export type AwakePower = z.infer<typeof awakePowerSchema>;

/** The longest piece of a direction a rule carries to name it on a row. */
export const AWAKE_DIRECTION_MAX = 500;

export const awakeRuleSchema = z.strictObject({
  plugged: awakeSaySchema,
  battery: awakeSaySchema,
  /** The standing direction that decided, whole or cut to its first words. */
  direction: z.string().min(1).max(AWAKE_DIRECTION_MAX).optional(),
});
export type AwakeRule = z.infer<typeof awakeRuleSchema>;

/** No direction says anything: the plan's default applies to both power sources. */
export const USUAL_AWAKE_RULE: AwakeRule = { plugged: "usual", battery: "usual" };

/** Whether the rule keeps the computer awake on this power source. */
export function awakeKeeps(rule: AwakeRule, power: AwakePower): boolean {
  const say = rule[power];
  return say === "keep" || (say === "usual" && power === "plugged");
}

/**
 * The one line a computer's row in Settings -> Devices shows: whether it
 * stays awake while it works now, on the power it last read, and the
 * direction that decided when one did. `can` is false where this computer
 * offers Infinitary no way to keep it awake (a Linux computer where no
 * desktop and no systemd-inhibit takes the hold).
 */
export const awakeLineSchema = z.strictObject({
  keeps: z.boolean(),
  power: awakePowerSchema,
  can: z.boolean(),
  direction: z.string().min(1).max(AWAKE_DIRECTION_MAX).optional(),
});
export type AwakeLine = z.infer<typeof awakeLineSchema>;

/** The row's line for a rule on a computer reading `power`; a direction is named only where it decided this power source. */
export function awakeLineOf(rule: AwakeRule, power: AwakePower, can: boolean): AwakeLine {
  return {
    keeps: awakeKeeps(rule, power),
    power,
    can,
    ...(rule.direction && rule[power] !== "usual" ? { direction: rule.direction } : {}),
  };
}

/** What a computer that runs work says back to the awake order: its power now, and whether it can hold. */
export const awakeReadingSchema = z.strictObject({
  power: awakePowerSchema,
  can: z.boolean(),
});
export type AwakeReading = z.infer<typeof awakeReadingSchema>;

/**
 * The home tells a computer that runs work the rule its own work follows
 * (`computer-awake.md`); the answer is that computer's power and whether it
 * can hold. A computer that never heard one follows `USUAL_AWAKE_RULE`.
 */
export const AWAKE_ORDER = "inf:computer:awake";

export const awakeOrders = {
  [AWAKE_ORDER]: {
    effect: "change",
    request: z.tuple([awakeRuleSchema]),
    response: awakeReadingSchema,
  },
} as const;
