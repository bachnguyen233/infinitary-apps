# Standing directions read the risk radar

Outside request #422 asked for pull requests sorted into low and high stakes automatically, with the care level set from that sort, and for a merge that waits until each review comment is answered.
INF-11293's plan answered the problem underneath instead: the person's own standing direction names a risk radar reading and what such a change needs, and the crew and the app apply it.
The captain approved the plan with "Yes, both ways: a low reading may also drop Careful to Default", and added that a direction naming a reading should also decide whether a change merges without asking.

What changed for the first mate:

- The Rigor levels runbook's guide index line now names its moment as also "on a report naming a standing direction that reads the risk radar".
- The guide itself, read when that moment comes, says: on a builder's needs_firstmate report that such a direction matches its declared reading, `update_task` the rigor as the direction says with `direction` set to its id, then `spawn_crewmate` with `review_of` when care rose to Careful; lower care only under a direction in the captain's own words, never for a dimension not assessed, and never below a care the captain asked for on that task or another direction set; and ask the captain to switch Pull request comments on, saying it covers every project, when a direction needs every comment answered while that runbook is off.

What changed for a crewmate, outside the first mate's contract but on the same change:

- A new Rigor levels crew section, `radar.md`, served at every care, says how to read standing directions against the declared reading: a careful review below Careful means commit, no pull request, a needs_firstmate report naming the direction and the matching dimensions; a lower care is reported the same way, unless the captain asked for that task's care or another direction set it; a direction leaving the change to the person means `asks_first`; one making the merge wait for findings or comments means a merge card only once a review passed at the offered version and every comment is answered.
- The merge card's `risk` parameter adds one sentence pointing at that section.

The merge question the app asks at a merge offer now also reads the declared reading as a typed fact, `risk_radar`, each dimension listed under its declared level or "none declared"; beside it a new question asks which reading each direction's words name, and code compares that reading with the declared levels. Both are served to a decision model, not to the first mate.

Homes: the guide index line and the Rigor levels guide for the first mate; `radar.md` and the `risk` parameter for a crewmate.
The first mate's fixed context grows by about 9 tokens (the index line, characters / 4); the guide is read only when its moment comes.

Served sentences removed or altered, listed by hand: `node scripts/served-sentences.ts` reports no first mate change, and only added sentences for a crewmate.

1. guide index · care
   - Before: before you start, review or steer work by its rigor (Quick, Default or Careful), and on a Careful builder's or reviewer's report or handoff.
   - After: before you start, review or steer work by its rigor (Quick, Default or Careful), on a Careful builder's or reviewer's report or handoff, and on a report naming a standing direction that reads the risk radar.
   - Mark: kept, with "and on a report naming a standing direction that reads the risk radar" added, since the guide now holds what to do on such a report.
