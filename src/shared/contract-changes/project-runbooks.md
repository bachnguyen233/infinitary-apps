Adds runbooks from a repository's own `.infinitary/runbooks/` folder (`docs/project-files.md`, "Runbooks").
A runbook in Settings' list gains the optional field `project`: the project it serves, the repository and commit it comes from, and a change waiting for Apply; such a row carries no `source`, so an older view lists it with your runbooks and its switch puts up the same add card.
Adds the request `inf:settings:runbooks:apply`, which applies a project runbook's waiting change at the commit shown; an older view never sends it.
A served runbook in a placed session's spec may have the source `project`, whose id joins its folder's name and its repository's id with `@`.
A home sends that source only to a computer that lists this change, and sends no turn of a session that serves one to a computer without it: the task waits, open, for that computer's update and carries on once it lists this change.
