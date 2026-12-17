# A computer stays awake while it works

A home may send a computer that runs work the order `inf:computer:awake` with the rule its own work follows: for plugged in and on battery, keep it awake, let it sleep, or the usual default, and the standing direction that decided (`src/shared/awake.ts`).
The computer answers with its power source and whether it can keep itself awake, and holds itself awake only while one of its turns or background runs continues and the rule allows.
A computer without this change never hears the order, keeps no hold, and its row shows no awake line.
A device in the home's list, and the home's own names (`inf:devices:own-name`), may carry `awake`, the one line its row in Settings -> Devices shows.
A view whose hello does not list this change is sent both without `awake`, since it reads them strictly.
