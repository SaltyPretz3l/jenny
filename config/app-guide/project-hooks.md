# Project hooks

A project hook is your own script that Jenny runs at a set moment: before a tool, after a tool, when a reply ends, or when a chat starts. Use one to stop or check a kind of command, run a formatter after an edit, or give a new chat a short note about the project. Hooks run on desktop Jenny only, never on a Team host.

## Set one up

1. Open **Settings > Permissions > Project hooks** and pick the project.
2. Press **Create a starter hook**. It writes `.jenny/hooks.json` in the project folder, with an example that asks you before any command containing `git push`. The example needs Python.
3. Edit the file, then press **Review**. You see the exact command and every file it lists.
4. Trust it. A new hook does nothing until you do.

The file is personal to this PC. Jenny keeps it out of Git, so it is not shared with others.

## The file

```json
{
  "version": 1,
  "hooks": [
    {
      "id": "format-python",
      "event": "post_tool",
      "matcher": "write_file|edit_file",
      "command": ["python", "-I", "tools/format_hook.py"],
      "files": ["tools/format_hook.py"],
      "timeout_seconds": 30
    }
  ]
}
```

- `id`: lowercase letters, digits, `-` and `_`.
- `event`: `pre_tool`, `post_tool`, `turn_end` or `session_start`.
- `matcher`: tool names for the two tool events, separated by `|`. `*` stands for any text. Leave it out to match every tool.
- `command`: the program and its arguments, as a list. It is not run through a shell. The program must be on PATH, a full path, or a file in `files`.
- `files`: every project file the hook uses. Trust covers these files too.
- `timeout_seconds`: 1 to 120. The default is 30.

For a Python hook, keep `-I` in the command. Without it Python also loads modules from the script's folder, or from the project folder with `-c`, and those files are not reviewed.

A project can have up to 16 hooks. All hooks for one event together get 120 seconds.

## What a hook reads and answers

Jenny sends one JSON object to the hook's standard input: `event`, `session_id`, `project_root`, `cwd`, `mode` and `helper`. Tool events add `tool_name` and `tool_input`; `post_tool` also adds `tool_result`, and `turn_end` adds `status`.

The hook answers with JSON on standard output and exit code 0:

- `pre_tool`: `{"decision": "deny", "reason": "..."}` refuses the call. `{"decision": "ask", "reason": "..."}` shows you a card first. No output, or `{"decision": "allow"}`, lets Jenny's normal checks decide.
- `post_tool` and `session_start`: `{"note": "..."}` gives Jenny a short note. No output is fine.
- `turn_end`: its answer is not used.

A hook can only make Jenny stricter. It can never allow something Jenny would refuse or ask about.

## Good to know

- **A hook that fails does not stop Jenny.** If it crashes, takes too long or gives a wrong answer, the call goes on and one line under the reply says which hook failed. Exit code 2 counts as a failure, not as a refusal.
- **A changed hook needs a new review.** If the hook or one of its files changes, it stops running. If it was a `pre_tool` hook, the calls it checks ask you first until you review it.
- **A card a hook asked for is always yours to answer.** Auto, Full auto and earlier "always allow" choices do not skip it.
- **Plan and read-only modes** do not run `post_tool` hooks, because a hook could change files.
- **With the command sandbox on**, `post_tool` and `turn_end` hooks do not run, because a formatter could load a file the sandboxed model just wrote. The other hooks still run on this PC.
- **Lockdown chats** and their helpers run no hooks. A call that a `pre_tool` hook would check asks you instead.
- **Helpers** are covered by your `pre_tool` and `post_tool` hooks. The two chat events do not run for them. A specialist can bring hooks of its own (see specialists).
- **Formatters:** if a hook changes a file Jenny just edited, Jenny reads the file again before editing it again. Undo still brings back the content from before Jenny's edit.
- **Hooks run with your own permissions** and are not sandboxed. Trust only what you have read.

## Turn hooks off

Turn off one hook, or remove it, in **Settings > Permissions > Project hooks**. To turn all hooks off, start Jenny with `JENNY_ENABLE_PROJECT_HOOKS=0`.
