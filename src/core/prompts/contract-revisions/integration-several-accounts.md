# Integration several accounts

INF-14501's approved plan, part 1, lets every integration take several accounts, and the captain asked that a call never pick one of them by guessing.
What the first mate is told changes only while two connections reach one service, so with one connection of each service its context block and tool answers are as before.
The `integrations` context-block line then names each such connection's reference beside its name and account, and ends with one sentence: name the connection meant, say which account was used, and ask the captain before anything is sent or changed when their words leave the account open.
The `integrations` tool's list carries the same sentence as `several` on each such entry, and `use_integration` refuses a call naming the service's own name or old fixed id, listing each connection, its account and its reference.
The home of the rule is the host's answer (`src/core/integrations/accounts.ts`); no prompt or tool description gains a sentence, so the fixed context does not grow.
