# Teams

A team is a small group of people, at most eight, who share projects, conversations with Jenny, a chat channel and files. One member's computer is the host: it stores everything the team shares and the others connect to it. Nothing is public, and there is no cloud service in between. This page explains how to host or join a team, what the roles allow, where people talk, how Jenny answers in a team, how files and approvals work, and who can read what.

## Where it is

The Team tab is in the top rail. With no team yet it offers "Host a team" and "Join a team". Once you are in a team it shows Channels, Projects, "Needs you", People, "Recent activity", Seats, "Team GPUs" and "Server and sharing". Settings also has a Team section, and the command palette has a Team group with "Search messages" and "New message".

## Hosting and joining

- To host: on the Team tab choose "Host a team", type a team name and press "Start the team". Your computer becomes the host. The team works while the host is running and reachable.
- To invite: the owner uses "Invite someone" and picks a role (Member or Read-only), which applies to both ways in.
  - "Someone on this network": "Show a code" on the PC that runs the team shows 15 digits and a small pattern. Read the digits to the person; the code works once, for ten minutes, and only on the same local network. "Cancel" ends it early. If a PC without the code tries to connect, the page says so and the code still works.
  - "Someone elsewhere": pick how long the invite lasts (1 hour, 1 day or 7 days; 1 day unless changed), then "Create invite". An invite works once. The code is shown once, so copy it then. "Show as picture" turns it into a picture to send like a photo; "Copy picture" and "Save picture" are under it.
- Firewall: until someone has connected from another PC, the host page shows "Firewall on this PC" with the one command that lets people in (PowerShell as administrator on Windows; a terminal on Linux). It names the team's own port and 41701, the pairing port, which it opens to the local network only. Jenny never runs it for you, and the rules stay after the team stops: delete them in the firewall when you no longer host a team.
- To join: choose "Join a team" and type the code someone read to you, paste an invite, or drop a picture of one ("Use a picture" picks a file). For a code, the line under the box shows the same pattern as the host's screen: if it differs, stop. Press Join. You are then waiting until the owner admits you: read them the key on your screen. The owner sees "Wants to join" with "Admit", "Decline" and "Later", and admits only if the key matches what they see.
- A member can use up to three devices. A team can have eight outstanding invites.
- "Restore a team from a file" on the same page brings back a team from an export.

## Roles

Team roles:

- Owner: the person who hosts. Only the owner creates invites, admits or declines people, changes roles and removes members.
- Member: can post, edit, react and pin in channels, create projects, and share a GPU.
- Read-only: can read channels and download project files. A read-only member cannot post, react, pin or share a GPU, and is a Reader in every project.

Each project has its own roles:

- Admin: manages the project's members, its "Always allowed" rules and its audit log.
- Writer: can start turns with Jenny, upload files and answer approvals.
- Reader: can read.

The owner is not automatically inside every project; the project page offers the owner a button to join it as an admin.

## Setting up a team project

A team project is not a personal project. A personal project is a Workspace folder on your own computer (see chats-and-projects). A team project lives on the team's host, has its own members, and holds a copy of the files you upload to it. Nothing in Settings > Projects and no Workspace folder is involved.

1. Create it: on the Team tab, under Projects, choose "New project", type a name and press "Create". You are its admin. Any Member or the Owner can do this; a Read-only member cannot.
2. Add people: open the project, switch its view from Home to Settings, and under Members use "Add someone", pick a role (Admin, Writer or Reader) and press "Add". Only people already in the team can be added.
3. Add files: on the project's Home, "Upload files" opens a menu. "Upload a folder" asks for a folder on your computer and copies it in as a new folder of the same name. "Import a folder" is for a whole existing project, such as a code repository: it first lists what will be copied, folder by folder, then copies the folder in as many uploads as it needs behind one progress line. "Upload a file" opens the project's Files, where the upload button (or dropping a file on the list) adds one file. "Download a copy" saves the project's files to a folder you pick.
4. Start working: "New Project Chat" on Home starts a conversation with Jenny that every member of the project can read.

Your own folder is only read, never changed. After an import, Home shows "Linked to" with that folder and two buttons. A comparison card checks the folder against the team, showing "Matches the team" or counts of files changed here, on the team, or on both sides (with "Download a copy" when both sides changed). "Update from my folder" previews, then sends what changed on your computer since: new files are added, and files only you changed are replaced (the old version is kept in Changes). A file that changed on the team, or on both sides, is left alone and counted; a file you deleted stays on the team. Nothing ever flows back into your folder. "Unlink" forgets the folder on this computer and changes no file. A plain "Upload a folder" is not linked.

## Where people talk

- #team: the team channel. Everyone on the team can read it, and members can post. Jenny answers there only when someone asks her (see Jenny in channels).
- Direct messages: "New message" starts one with up to seven other people. Only the participants see it, but the team's host can read direct messages, and the app says so. Jenny does not read or answer direct messages.
- Project conversations: "New conversation" on a project's page. This is where Jenny answers. Every member of the project can read a project conversation and writers can take part in it.

A message can be up to 16,000 characters with up to 8 attachments of 4 MB each. A channel keeps at most 50,000 messages or 365 days. When the team's chat storage is full the oldest messages are removed, direct messages included.

## Jenny in a team

Jenny answers in project conversations, and in a channel when a member asks her (next section). She runs on a local model on a GPU that a member shares; the team uses no cloud model and holds no API keys. If nobody is sharing a GPU, the conversation says that Jenny cannot answer there yet.

In a team conversation Jenny can:

- Talk with everyone in the conversation and ask structured questions.
- Read, list and search the project's team files, and write or edit them after an approval, when the project has files and the host can give her confined access to them.
- Propose changes to a project board. A member with write access accepts a proposal before anything changes.
- Answer questions about Jenny from this guide.

By default, Jenny cannot run commands or use a terminal on a team, and she can never run Python, browse the web, or use plugins or MCP servers there. Local offline Git and optional confined Docker command execution can be enabled per project by the host owner and a project admin (see the team-collaboration page). She cannot see direct messages or other conversations, and she reads a channel only when someone asks her there. Mentions in a project conversation are not sent to Jenny. For ordinary host commands or local tools, use a chat in your own Jenny on your own computer.

A failed turn is not run again by itself; send the message again.

## Jenny in channels and the daily summary

In #team, a custom channel, a project's channel or one of its channels, a member who can write there can ask Jenny. Type @Jenny in a message, or press "Ask Jenny" (Ctrl+Enter does the same). She reads that message and up to 10 before it, answers in a thread under it, and says what she read and whose PC ran it. Everyone who can read the channel sees her reply. She never reads a channel on her own, and she is not available in direct messages. "Catch me up" writes a recap for you alone.

The message box has two controls for Jenny, and they belong to the channel, not to you:

- The model button shows which model answers in this channel. Pick another and everyone who asks Jenny there gets it; a quiet line in the channel says who changed it. "Team default" follows the host's choice in Settings, Team. If the model you picked is not loaded on any connected PC, Jenny says so and does not swap it for another.
- "Tools" shows what Jenny can do in this channel. In a project's channel she can read and search that project's files, and you can switch that off for the channel. She never writes files or runs commands in a channel. Elsewhere she only uses her guide.

A daily summary is one message that Jenny posts in a channel on a schedule, so nobody has to ask. The team's owner sets it up in #team or a custom channel, and a project admin in a project's channel: open "Channel options" and choose "Daily summary". One sentence at the top says what will happen. Four lines under it change that: when (weekdays or every day, by the host PC's clock), what it reads, who writes it and the model. Press "Turn it on" to start it; after that the buttons are "Save changes", "Turn off" and "Post one now". A project can be ticked in #team's summary only when everyone who reads #team is in that project; otherwise it is greyed and says how many people are missing.

The summary appears as a message from Jenny, with a quiet line under it naming what she read, the model and whose PC wrote it. If nothing changed, the channel says "Nothing new" and posts no summary. If no PC could write it at that time, that day's is skipped and the channel says so, with "Post one now" for whoever may set it up; nothing is retried by itself. If you pick one PC to write it, you can also let another PC that is doing nothing step in when that one is off or busy. If the member who set it up leaves the team or loses the right, it pauses until someone turns it on again. A summary never sends a notification beyond the channel's own unread mark.

The host and the PC that writes a summary can read what goes into it, and each change and each run is in the audit log.

## Sharing a GPU

A member or the owner can share their PC's GPU with the team from "This PC's GPU" on the Team tab ("Shared with the team" or "Not shared"); "Team GPUs" lists what is shared. A sharing PC keeps one outgoing connection to the host and runs whole turns on its own local model. It keeps no history.

The host and the member whose PC answers can both read the conversation a turn carries. The app says this in each project conversation.

A member's own Jenny can also use the team as an engine for their private chats. The host does not store those prompts or replies; it records only who, when and how much.

Members can send a model file to each other through the host. It passes through the host's computer, which could read it on the way and keeps none of it.

## Project files

A project admin or writer adds files with "Upload files" on the project's Home tab, or in a Project Chat's Files tab. The copies live on the host and belong to the team. Limits on the Standard setting: 2 GB and 10,000 files per project, 8 GB across all projects, 64 MB per file and 512 MB per upload. The team's owner can switch "Project storage" to Large in Settings > Team (50,000 files and 16 GB per project, 64 GB across all projects); it takes effect when the server restarts and needs that much free disk. "Upload a folder" takes at most 2,000 files in one upload; "Import a folder" splits a larger folder into uploads by itself.

The import window lists each folder at the top of yours with its files and size, all ticked. Untick what you do not want to share; the button says how much will be copied. An unticked folder is also left out of every later "Update from my folder". What your project ignores is left out for you: a Git repository is imported as Git sees it (tracked and untracked files, not ignored ones), less node_modules, .venv, venv, __pycache__, dist, build, target, .next and .cache; a folder that is not a repository leaves those out by name. "Show them" lists what is left out and has a tick to copy those too. Private files such as .git and .env are never copied.

Folders and files named .git, .github, .vscode, .env and .jenny are left out of an upload, and the page says which were left out. A project admin can turn on "Carry .github" and "Carry .vscode" under Files in the project's Settings; from then on those two travel with uploads, imports and downloads of that project, and Jenny can read them. .git, .env and .jenny are never carried, so a team project carries no Git history. Picking one of those folders itself is refused. Links inside a folder are skipped.

On a host that cannot yet give Jenny confined access to files, the project page says so and Jenny gets no file tools there.

## Approvals and "Always allowed"

When Jenny wants to write or edit a file, the conversation shows an approval card. Any member with write access on the project who is viewing the conversation can answer it. The first valid answer wins, and both the person who asked Jenny and the person who approved are recorded in the project's audit log.

The card has one "Allow" button with a small arrow beside it. A project admin can open the arrow and choose "Always allow edits in this project", which saves a rule for that tool in the project, for everyone's turns. Other writers see "Allow once and ask an admin for always" there, which asks an admin. Rules are listed on the project's "Always allowed" page, where an admin can add, allow, decline or remove them. A project can have 32 rules. Rules cover writing and editing files only, never folders that start with a dot, and never a plan or read-only turn. When there is any doubt, a person is asked. For Second Eyes, protected paths, Deny with guidance, asking a teammate to review, parked approvals, multiplayer Project Chats, Brief and Decisions, sub-channels and safe revert, see team-collaboration.

## Boards in a team project

A team project's boards are shared with the project's members and kept on the host, with a history of changes. The host can read them. Jenny only proposes changes; a member with write access accepts them, and both names are recorded.

## Who can read what

- #team: every member, and the host.
- A project's conversations, files and boards: that project's members, and the host.
- A direct message: its participants, and the host.
- A turn Jenny answers: also the member whose PC ran the model.
- Your private chats in your own Jenny are not on the team server at all.

The host is a person's computer, and that person can read what is stored on it. A team is for people who trust each other; it does not separate members from each other beyond the roles above.

## Export, restore and delete

In Settings, Team, the owner can "Export this team": one file, encrypted with a password the owner chooses, holding the team's key and its stored data. Keep the password; without it the file cannot be restored. "Delete team and files" asks for the team's name and removes the team for good; nothing goes to a trash, so export first. A deleted project, by contrast, stays in a trash for 7 days.

Anyone can save messages with "Export messages", "Export this conversation" or "Export every conversation".

## Without a team

Jenny is personal by default and behaves the same when you are in no team.
