A failed Secrets run carries why it failed, as a value of a closed list (docs/secrets.md, "Why a run failed").
`inf:work:secret-use`'s `ended` result may carry the new optional `failure` beside its exit code or signal, and the new result `{ notStarted }`, the system's code for a start it refused, so nothing ran.
A receipt the home answers there may carry the same `failure`, and a Secrets view's use and history item may carry it too.
A computer sends `failure` and `notStarted` only to a home that lists this change, and sends a refused start to an older home as `{ outcome: "failed" }`, as before.
The home sends `failure` only to a computer that lists this change, because an older side's strict schema refuses an unknown field.
A view without this change ignores the field and shows the use as before.
