# The board is the bridge's own; the GitHub Project mirrors it

Status: accepted (2026-11-28)

A card is a row of the bridge's database, with its own key (`P-<n>`), title, body and column. The outside is three
ports: issues (where work is asked for), code (where it is delivered) and an optional mirror of the board. A GitHub
Project, when configured, shows each card's column and takes a move made there as a request. It is not the source of
truth, and removing an item cancels nothing.

Considered: two board implementations chosen by configuration (the Project would still rule when on), and a separate
board service (a second process to keep in step before there is a screen for it).

Cards without an issue, and code outside GitHub, are left for later: both would change the CLI, comments, pull requests
and who is allowed to ask. The key and the three ports are what they would need.
