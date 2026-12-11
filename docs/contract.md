# The contract this module implements

OmniPatrol is the bridge of Patrol Protocol `1`. The contract itself is not written here: it is the shared interface of
the `patrol` repository, and this module carries a synced copy.

| What                                                | Where in this repository                                                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Telemetry and memory contract, version `1`          | [`docs/tracepatrol-contract.md`](tracepatrol-contract.md) (the document) and `packages/testing/contract/` (the version and the fixtures) |
| Correlation names — instance, epoch, session, scope | [`docs/correlation.md`](correlation.md)                                                                                                  |
| Database convention and migration runner            | `contract/database/`                                                                                                                     |
| Module manifest                                     | `contract/module/`                                                                                                                       |
| Container runtime                                   | `contract/runtime/`                                                                                                                      |
| The API the shell consumes                          | [`docs/api.md`](api.md), served by `apps/api`                                                                                            |

The revision the copies come from is in `patrol.lock.json`. Change the source in the `patrol` repository and sync; a copy
here is never edited by hand.
