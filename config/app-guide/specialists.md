# Specialists

A specialist is a helper with its own instructions and limits: a code reviewer, a test writer, a planner. It runs in the background like any helper, but starts from instructions you wrote. A specialist can only use less than the chat it helps, never more.

## Where they live

Settings > Extensions > Specialists lists them in three groups:

- The current project: Markdown files in .jenny/agents in the project's folder.
- Personal: files in the agents folder of Jenny's data folder. They work in every project.
- Built-in: Explore (finds things), Plan (writes a plan without changing anything) and General (one self-contained task). They are part of Jenny; you can turn them off but not change them.

When two have the same name, both stay in the list and the row says which one is used. The order is built-in, project, personal.

## Reviewing one

A file somebody put in a project does nothing until you review it. Press Review: Jenny shows the instructions, what it may use, and which personal specialist it would replace. Approve this version covers exactly that text. If the file is edited later, by you in another program, by Git or by a model, it stops working until you review it again, and the review shows what changed. A specialist you write in Jenny's own editor is approved when you save it. Editing a file you have not reviewed yet does not approve it.

Turning a specialist off stops new helpers from using it, and a helper that is running as it can't use any more tools.

## Writing one

Press New specialist, or write a file such as .jenny/agents/reviewer.md: a few settings between two lines of three dashes, then the instructions. The settings are:

- id: the short name, lower-case letters, digits, - and _. Without it the file name is used.
- name and description: the description tells Jenny when to use it, and is required.
- tools and disallowedTools: which tools it may use. Without tools it gets what helpers normally get. The built-in ones can also use the web when the chat can and they only read; yours can when you name web_search or fetch_url. Naming data or MCP tools the chat has adds them. A built-in one that edits files in its own worktree can also run commands there; yours cannot. The browser, computer use, other helpers and app settings are never available to a helper.
- skills and mcpServers: which of the chat's skills and approved MCP servers it may use. Only tools an MCP server marks as read-only are given, and none to a helper that edits files.
- mode: read keeps it from ever editing files.
- model and effort: used when you or Jenny did not pick one. A model counts only when the chat's own cloud provider offers it; on a local engine the loaded model stays.
- maxTurns: a lower step limit, 1 to 200.
- memoryScope: project, user or local lets it keep its own notes (see below).

A setting Jenny does not know, or a value that is not allowed, makes the file unusable and the row says which one. A file may be 32 KB, a folder 64 files.

- context: fork makes it always start with a copy of the chat (see below).
- hooks: programs that run around its tool calls (see below).

## A copy of the chat

A helper normally starts with only its task. With context: fork it also gets the chat's messages up to that moment. Later messages are not shared.

## Its hooks

A specialist's hooks are programs on this PC. They run when its helper starts, when the helper's reply ends, and before or after its tool calls. A hook is written like a project hook (see project-hooks), for example in the header:

hooks:
  - { id: guard, event: pre_tool, command: [node, guard.js], files: [guard.js] }

List every script a hook uses under files. A specialist in a project keeps its scripts in the project's folder. A personal specialist keeps them beside its file, in the agents folder. The review shows each command and script, and approving covers those exact scripts. If a script changes, you review the specialist again. The programs run with your rights and no sandbox.

The project's own hooks still run too. With project hooks turned off, a specialist's hooks do not run.

## Using one

- In the composer type /helper- and pick one, then write the task: /helper-reviewer check the login change.
- In Runs > Helpers press New helper and choose it under Specialist.
- Ask Jenny. She sees the names and descriptions of your approved specialists and can pick one for a task.

The helper's page shows which specialist it runs as. A follow-up keeps the same one. If it is gone or no longer approved, you can start a new helper with the same task instead.

## Its notes

A specialist with memoryScope can save short notes for itself and gets them back the next time it runs. The notes of each specialist are kept apart: from Jenny's memories, from other specialists, and for project and local also from the same specialist in another project. local notes made by a model on your PC are not sent to a cloud model.

Settings > Memory > Specialist notes lists them. You can delete one or all. With Check specialist notes first (Settings > Extensions > Specialists) a new note waits there until you approve it. After you approve an edited version of a specialist, Jenny asks whether to keep the notes the old version made. Deleting a specialist deletes its notes, and puts its file in the recycle bin. Nothing is saved in lockdown.

## Importing from Claude Code

Import from Claude Code reads Markdown agent files you choose, or the ones directly inside a folder you choose. It changes nothing there and opens nothing else. The preview shows what is kept and what is left out: a model name, tools Jenny has no equal for, permission modes, hooks, and MCP servers written out in the file. The copies are saved unapproved, so review each one before it can run.
