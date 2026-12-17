# A GitHub write that asks goes on the app's approval card

INF-8232's plan, part 3, which the captain approved with "as today, writes on your project or through your github.com sign-in" for which words may pass a write: one check decides what a yes covers, so a crewmate's `github_write` that the app keeps outside its own project asks on the same approval card, under the same yeses, as the integrations call's write.

What a crewmate is now told:

- `github_write`'s description: a write outside the task's project asks the captain on the app's approval card with the crewmate's reason, under the same yeses as an integration's write; the crewmate gives `reason`, emits no card of its own and hears the answer once. A yes named in `allowance` still sends it once with no card. A write an answer says was kept with an ask id (a release file, a validation effect, or a home that keeps today's ask) still waits on a `request_write` card action.
- Two new `github_write` parameters: `reason`, required for a write that asks, and `standing`, words for a project direction the approval card offers to keep with Yes, and make it standing, offered only when the task record, the rule's notes or the Already allowed list show the captain approved the same kind of write before, as for a standing card.
- `allowance`: a yes the action gate kept lets only its own call run and passes no write.
- The card contract's `request_write` names the id a `github_write` answer said it kept.
- The Already allowed block's closing line: a yes the action gate kept lets only its own call run, once.
- The integrations line: a write where a project lives that the app holds joins the same card under the same yeses, worded without the tool's name so a crewmate that runs commands reads it too.
- A task yes lasts for the task and any task that takes over its work (a takeover or a retry), so the write-answered wake, the asked-ahead wake and the ask-ahead help say so in place of "until this task closes".

Each rule's one home: the `github_write` description and its parameters, the card contract's actions, the Already allowed block, and the integrations line.

Served sentences removed or altered (`node scripts/served-sentences.ts`), each marked:

1. emit_card `actions` and `infinitary-card-axi emit --actions`: "or kind request_write with ask naming the id github_write returned" - kept: "or kind request_write with ask naming the id a github_write answer said it kept" says the same for every write that is still kept.
2. `github_write` and `infinitary-forge-axi write`: "Other writes (another project, account, organization, or a task without a project API) are kept with an ask id." - moved, and its rule changed on purpose: "Other writes (another project, account, organization, or a task without a project API) ask the captain on the app's approval card with your reason, under the same yeses as an integration's write: give reason, emit no card of your own, and hear the answer once." and "A write the answer says was kept with an ask id waits on an emit_card action with {kind: request_write, ask}, beside Not now."
3. `github_write` and `infinitary-forge-axi write`: "Explain why on an emit_card action with {kind: request_write, ask}, beside Not now; the captain's click, or a yes named in allowance where that parameter allows it, sends it once, then you hear the answer." - moved: "A yes named in allowance where that parameter allows it sends it once with no card." and the two sentences quoted in 2.
