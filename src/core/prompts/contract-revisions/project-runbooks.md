# Runbooks from a project's own folder

A repository's `.infinitary/runbooks/` folder now brings runbooks for the project it is in (docs/runbooks.md, "From a project").
Each one arrives off, and serves only once the captain's Add it on the host's add card copies the version it showed.

What changed for the first mate:

- The runbook guide index lists each such runbook that is on and has a first-mate guide after every other line, naming its project: `- release@<repository id> (Release): for project Harbour; <when>`. One that replaces a built-in adds `, in place of <built-in id> there`, since it replaces that built-in for its own project's tasks only, so a read of the built-in's id still answers the built-in.
- `firstmate.guide` and `runbooks.crew` take such a runbook's id, which is its folder's name and its repository's id joined by `@`; their `runbook` and `name` arguments take up to 160 characters, up from 80, to hold it.
- `app_state`'s runbook list carries each one with a `project` field: its project, repository, commit, whether its add card is up, and a change waiting for Apply, by its files' names and never their text. `app_change runbook` turning one on for the first time puts up its add card and leaves it off; the feed line comes only with the captain's Add it.
- The `project-files-faulty` wake names a faulty runbook folder as `the runbook "<folder>" is held back`.

Homes: the guide index line in `Runbooks.firstmate`, the two arguments' schemas in `appReads.ts`, the runbook list's view, and the wake's words in `faultWords.ts`, each the one home of what it states.
The fixed context does not grow: the index line exists only while such a runbook is on.

No served sentence is removed or altered.
