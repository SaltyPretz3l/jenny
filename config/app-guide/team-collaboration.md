# Team collaboration

This page covers how members work together inside a team project: multiplayer Project Chats, side-threads, sub-channels, the shared Project Brief and Decisions, tickets, review policies (Second Eyes, protected paths, Deny with guidance, asking a teammate and parked approvals), safe file revert, and optional confined command execution. For hosting, joining, roles, channels, daily summarys, GPUs, file uploads and export, see team.

## Multiplayer Project Chats

A Project Chat is a shared task room where teammates talk to each other and call Jenny in when needed.

- Talking to teammates vs. asking Jenny: plain Enter sends a human-to-human message in the Project Chat without starting a Jenny turn. To invoke Jenny, type @Jenny in your message or press Ask Jenny (Ctrl+Enter). Read-only readers can read the chat but cannot invoke Jenny.
- Next up queue: while Jenny is replying or waiting for a shared GPU, additional prompts wait in a shared Next up queue of up to 8 prompts per conversation. Authors can edit, reorder or remove their own queued prompts.
- Side-threads: any message in a Project Chat can hold an off-context side-thread (up to 500 threads per conversation and 200 replies per thread). Jenny never reads side-threads, so teammates can discuss edits, trade-offs or review notes without adding clutter to Jenny's prompt.
- Statuses, pinning and Catch me up: writers can mark a Project Chat Active, Needs review or Resolved and pin key conversations. Catch me up asks a shared GPU to write a private recap visible only to the member who asked.

## Mark up a picture, and bookmarks

- A picture waiting in a message box has a pencil that opens Mark up, to crop it or cover private parts; it was already uploaded to the host when you attached it, so cover it before attaching if the host must not hold the original.
- Bookmark in a message's menu keeps it in your own Bookmarks list in the Chats panel; the list stays on your PC.

## Project sub-channels

Each team project has its own channel and can hold up to 16 project-scoped sub-channels that inherit the project's membership. A thread in a project channel can be promoted into a new Project Chat seeded with an excerpt of that thread.

## Project Brief and Decisions

Every team project has a shared brain stored on the host and governed by project membership:

- Project Brief: an editable summary of the project (up to 12,000 characters) shown on project Home and sent as project context when Jenny answers in the project.
- Project Decisions: up to 30 curated decisions (each with a title, body and optional link to its source message or thread). Writers can add, update and archive decisions; project admins can delete or restore archived decisions.

## Tickets

A project's Tickets page (Home, Tickets, Settings at the top of the project) is the list of what needs doing. Every member of the project can see it, and the host can read it.

- A ticket has a number that never changes, a title, a description, a state (To do, Doing, In review, Done, Won't do), who has it, one label, a due date and comments. Show them as a list or as a board, and drag a card to move it.
- Who may do what: writers make and change tickets; readers can follow and, unless they are read-only in the team, comment. Project admins delete a ticket, and can bring it back for 7 days.
- Make a ticket from a message: right-click it, or use its menu, and choose "Make a ticket...". The ticket links back to the message only when everyone in the project can read that conversation, so never from a direct conversation.
- My tickets, under Overview, lists what you have in every project and what you follow that has news.
- Work on this starts a Project Chat about the ticket. Jenny has read the ticket there, and the ticket shows the chats and the files they changed under Work so far.
- Jenny never changes a ticket. She may suggest moving one, or draft new ones under her reply; a member who can write in the project accepts or refuses. In a project's own channels @Jenny reads the open tickets only when your message is about tickets, and the line under her reply says so.

## Review policies and approvals

The project's Settings is one page of short lines in five parts: What Jenny knows, What Jenny may do, Running commands, People and This project. Each line says how it is set now; "Change" opens it in place. Project admins set there how Jenny's changes are reviewed:

- Second Eyes: when Second Eyes is on, the member who prompted Jenny cannot approve Jenny's own writes (edit_file, write_file) or commands (run_command); a different writer on the project must allow them. Always allowed rules are paused while Second Eyes is on. If the project currently has only one writer, self-approval stays blocked until another writer joins or an admin changes the review mode.
- Protected paths: project admins can mark up to 32 protected paths per project. Writes touching a protected path always require a person's approval and can never be answered by Always allowed rules.
- Deny with guidance: when denying a waiting tool call, a reviewer can add up to 800 characters of guidance explaining what Jenny should do instead. Jenny sees the guidance attributed with the reviewer's name.
- Ask a teammate: on a waiting approval card, you can tag a specific project writer to review it, with an optional note of up to 200 characters.
- Parked approvals: unanswered team approvals release the shared GPU lease and wait durably across host restarts for up to 7 days (configurable between 10 minutes and 7 days). Before applying an allowed edit, the host checks that the file has not changed while waiting; if the file changed, the edit is refused so nothing is overwritten. If an approval is answered while no GPU is online, it waits until a GPU returns and can be resumed.

## Changes and safe revert

Before Jenny or an upload overwrites a project file, the host saves a pre-edit snapshot (bounded to 512 MiB per project). The project's Changes tab lists recent file changes with who made them and lets writers safely revert a file to its earlier snapshot.

## Optional confined commands and local Git

By default, a team host offers file tools only (plus offline in-process local Git inside the project when initialized, with no subprocesses, remotes or host credentials).

If the team owner turns on the offline Docker command worker on the host and a project admin opts a project into Isolated copy or Synced mode:

- Jenny gains foreground run_command inside the offline container (network=none, up to 120 seconds, 256 KiB output). Every command requires an explicit one-off human approval, is never covered by Always allowed rules, and honors Second Eyes and protected paths.
- Members gain the Project Runner panel to run commands and saved test presets inside the same offline worker (strictly Isolated copy while Second Eyes is enabled). Synced write-back filters protected and sensitive paths and saves pre-edit restore snapshots; commands never fall back to the host.
