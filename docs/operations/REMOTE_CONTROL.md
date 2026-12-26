---
kind: operations-doc
last_reviewed: 2026-12-24
---

# Remote Control: using Jenny on this PC from your phone

Remote Control lets you use the Jenny running on your PC from your own phone: read your chats, send
messages, steer or stop a turn, and answer what Jenny is waiting on. Your chats, files and keys stay
on the PC; the phone keeps what it shows in memory only. Design and threat model:
REMOTE_CONTROL_2026-12-09.md (row 229).

## Turning it on

1. Open **Settings > Remote Control** and switch **Remote Control** on. It is off on a fresh install.
2. Choose how your phone reaches this PC under **How your phone reaches this PC** (next section).
3. Under **Your phones**, press **Add a phone** and scan the picture with the phone's camera, or type
   the 8-character code shown under it into the phone page. The picture and the code work once, for
   three minutes.

While Remote Control is off, or while **Force local** is on, nothing listens: no port is open, no
tray icon is added, Tailscale is not looked at and no alert is sent.

The feature can be switched off for an install with `JENNY_ENABLE_REMOTE_CONTROL=0`; the page then
shows "Turned off for this install" with every control greyed out.

## How your phone reaches this PC

- **Away from home (Tailscale).** Encrypted, and works anywhere over your own Tailscale network.
  Install Tailscale on the PC and the phone and sign in to both. The page shows one command to run
  once on the PC (`tailscale serve --bg http://127.0.0.1:<port>`) and a **Check again** button.
  Jenny only reads Tailscale's status; it never installs Tailscale or changes its settings. If
  Tailscale Funnel is on for that address, Jenny refuses it (Funnel would put the page on the public
  internet); turn Funnel off and press Check again. While Remote Control runs, Jenny looks again
  every five minutes.
- **Your own private HTTPS address.** If you run your own HTTPS proxy (WireGuard with Caddy or
  nginx, for example) in front of `http://127.0.0.1:<port>`, enter its address under **Or your own
  private HTTPS address**.
- **Home Wi-Fi.** Works only on the same Wi-Fi, with no extra app, and is **not encrypted**: anyone
  on that Wi-Fi could read what passes between the phone and the PC, and someone who captures the
  phone's session could prompt Jenny and approve commands on the PC. Use it only on a network you
  trust. Jenny binds one private address you choose under **Network to use** (never every address).
  If the phone cannot connect, allow Jenny on private networks when Windows Firewall asks. Voice
  notes, installing the page to the home screen and phone alerts need HTTPS (Tailscale or your own
  address).

## What a phone can do, and what it cannot

A paired phone can:

- read and write in your chats (not locked-down ones), start a chat, send, steer, stop, pause and
  resume a turn;
- attach photos, files and voice notes (a voice note is converted on the phone);
- switch to a model you have already set up, and between Ask, Plan and Plan Plus;
- answer what Jenny waits on with **Allow once**, **Deny** or **Deny and say why**, including
  approvals that waited while you were away. **Allow once** is offered only when the phone was
  shown the whole command or the whole change; a longer one can be denied from the phone and allowed
  on the PC. The PC checks this itself, not only the phone page;
- when this PC has joined a team: read and write in that team's channels, project chats and direct
  messages, ask Jenny with `@Jenny`, and answer team approvals, with exactly the role this PC has on
  the team.

- search your chats, and read the files and changes of a chat's own project (next two sections).

Without Full control a phone cannot: set an "Always allow" rule, switch a chat to Auto or Full Auto, start or drive
Computer Use or the browser, change settings, see credentials, open a locked-down chat, or run a team
(members, projects, rules, boards, tickets). The PC refuses these, whatever the phone sends.

A turn started from the phone keeps the chat's own tool switches, with Computer Use and the browser
always off. In a chat where you switched Computer Use or the browser on, the phone can read, stop,
pause, deny, answer a question and decide a plan, but cannot steer, resume, allow, or deny with a
reason: those are done on the PC.

A phone looks like Jenny on this PC. **Theme** in the phone's own Settings starts at **Same as PC**, which
follows the theme here; **System**, **Dark** and **Light** go their own way whatever the PC shows.

## Full control for one phone

Full control is for your own phone, and is off for every phone until you turn it on here. This version has the
switch, the set-up, the phone check, the permissions, managing chats, running Jenny (projects, schedules, settings,
models, connections, saved permissions, memory and usage), files, Git and a terminal, Home, boards, and running a team.

With Full control a phone can also:

- press **Always allow** on a waiting card. The card says what the rule covers. A request that was stored while you were
  away has no Always allow, as on the PC;
- open a card that is too long to show (**Show all of it**) and allow it after the last part;
- allow the tools that change Jenny or this PC, such as settings, schedules, the terminal and other chats;
- switch a chat to **Auto**, build a plan in Auto, and turn on **Full Auto** in the Jenny chat. This PC shows a notice
  with **Turn it off**. Any paired phone can turn Full Auto off;
- let a chat use the browser or the mouse and keyboard, and see the latest picture with **Look**. A locked PC refuses
  the mouse and keyboard, and the phone says to unlock it first;
- rename, pin, move, archive, branch, copy or delete a chat: hold a finger on it in the list, or press the three dots
  inside it. A deleted chat can be brought back for six seconds. This PC keeps it if it is used in that time or if
  Remote Control stops. **Archived chats** is at the end of the list;
- edit a message of yours and send it again, or ask for a new reply: hold a finger on your message, or press **More**
  under the latest reply. What came after it is replaced, as on the PC;
- choose how hard Jenny thinks and which kinds of tools a chat has, summarize a long chat, and see and stop its helpers
  and background jobs;
- under **Settings**, **Jenny on your PC**:
  - **Projects**: make one with or without a folder, rename it, change its folder or delete it. The phone picks a folder
    from a list of names, starting from your home folder and drives. Windows, app data, other tools' sign-ins, links and
    network folders are not offered. A project whose folder is open on this PC is changed here;
  - **Schedules**: reminders and Jenny's own checks, and the checks that wait for you;
  - **Models**: load or unload one, set the default, restart Jenny's engine, download from Ollama or Hugging Face;
  - **Connections**: test, approve, switch, add and remove. Before a test runs a program the phone shows the exact
    command. A connection that needs a key is finished here: a phone never takes or shows one;
  - **Saved permissions**: every saved rule in one list, to read and remove. New rules are made here, or with **Always
    allow**. What you left out of a readable folder is changed only here;
  - **Memory**: what Jenny remembers, to correct, keep always in mind or forget, and the memories that wait for your
    answer. A forgotten one can be brought back for a moment. Erasing everything is done here;
  - **Usage**: replies, tokens and the models used;
  - **Jenny's settings**: the same settings Jenny herself may change. The look of the window needs its window open;
- open any project's files under **Files** (behind the PC's name), or a chat's with the button at the top of the chat:
  - find a file by name or search inside files, and see pictures and PDFs;
  - edit a text file, make, rename, move or delete files and folders, send files from the phone and save them to it. A
    save is refused when the file changed on this PC since the phone read it, nothing is ever written over, and delete
    is the Recycle Bin;
  - **Git**: what changed, commit, get and send changes, switch or make a branch, discard, and the history. Send shows
    the branch and the address first, and nothing can force it. Hooks of the project run, as on the PC;
  - **Terminal**: one for each phone, in the project's folder, running as you. This PC shows a notice with a button that
    ends it. It also ends with the hour, after ten quiet minutes, or when the phone is removed;
- open what Jenny made in a chat (documents, pictures, small pages) and undo her edits, in the three dots of the chat.
  Undo needs that project open on this PC;
- open **Home** and **Boards** behind the PC's name:
  - **Home**: your open loops and notes, and the way to the calendar and reminders. A calendar you follow is only read;
  - **Boards**: see a board as a drawing or a list, add and edit notes, move or remove cards, and accept or decline what
    Jenny proposes. Nothing she proposes goes on a board without you;
- in **Team**, with the role this PC has there:
  - see who is in the team, let in someone who waits, change a role, remove someone, and cancel an invite. An invite is
    made here, because it is a key;
  - make, rename or delete projects and their chats, choose who is in a project, and what Jenny may do there without
    asking;
  - read and work on tickets and boards;
  - send files in a channel (up to eight, 4 MB each) and open the pictures and texts others sent.

Any paired phone can react to a message in a team channel, deny a team request with a reason, and send a message that waits for the running reply: press the button beside Send. This PC shows the
same waiting messages, and either can take one back.

Full control needs Tailscale or your own HTTPS address, because home Wi-Fi is not encrypted. To turn it on:

1. Under **Your phones**, switch **Full control** on for that phone. The set-up waits three minutes.
2. Open Jenny on the phone. It asks to **Turn on Full control** and then for Face ID, a fingerprint or the phone's PIN.
3. Both screens now show the same code. Press **Yes, turn it on** on the PC only if they match. If the phone shows
   another code, or none, press **Cancel** and remove that phone: someone else answered.

Risky actions ask for Face ID, a fingerprint or the PIN, then stay open for one hour. The hour ends early when you
remove the phone, pause Remote Control, turn on Force local, sign out on the phone or restart Jenny. **What phones did
with Full control** lists each use with its time and phone, and never what was written.

These stay on the PC, whatever the phone has: locked-down chats, keys and sign-ins, Remote Control's own settings, and
reset, wipe, export and restore. They are not a wall once a phone can use the terminal or Computer Use: those reach
what you can reach on this PC.

## Searching your chats

The Search button on the chat list finds chat names and words in messages, and tapping a message opens
the chat at that place. The PC does the searching. It prepares messages for search while it is quiet,
so the newest ones may be missing for a while; when only names could be searched, the phone says so.
Chats kept out of Jenny's memory are found by name only. Locked-down chats are never found.

## Reading a project's files and changes

The button at the top of a chat that has a project folder opens **Changes** and **Files**. Changes
lists what is different from the last Git commit, together with what Jenny edited in that chat. An edit outside the chat's folder shows as a step with no
file name or lines.
A phone without Full control only reads: it cannot write, rename, delete or download a file.

Files that usually hold passwords or keys (`.env`, key files, folders such as `.ssh`, `.git`, and
Jenny's own `.jenny` folder) are listed but stay closed, with Full control too, also when a link or another spelling points at them. Anyone holding your
unlocked, paired phone could read the other files of those projects. To turn it off for every phone,
switch **Phones can open project files** off under **Settings > Remote Control**; it takes
effect at once, and the chat's own edits still show.

## Alerts on the phone (optional)

**Alerts on your phone** (Web Push) needs Tailscale or your own HTTPS address, and each phone turns
alerts on for itself on its Settings page. An iPhone allows alerts only after you add Jenny to its
home screen and open it from there. Web Push alerts pass through the phone browser's push
service (Apple, Google or Mozilla). **Send alerts to your own service instead** posts to a webhook
(for example ntfy). A plain `http://` webhook is accepted only for a private network or Tailscale
address, and is sent only when every address the name resolves to is one; anything else needs
`https://`. Both are off by default and blocked while Force local is on. An alert says only that
something waits, finished or that someone mentioned you in a team, and how many; it never carries a
prompt, reply, diff, name or file path. An alert sent to a phone also holds the internal id of the chat
that finished, encrypted for that phone, so that a tap opens it; your own service never gets it. With
Jenny on the home screen, an iPhone shows how many wait on the icon; Android shows its own dot. The
number can be out of date until Jenny is opened or another alert arrives. Alerts for a long run, a Team approval or a Team mention stay
quiet while you are at the PC (Jenny's window focused, the screen unlocked, and mouse or keyboard
input in the last two minutes) or watching on the phone. The webhook address is checked when saved and on every send, and the request goes only to
addresses that passed the check.

## Removing a phone

Under **Your phones**, **Remove** signs that phone out at once and closes its open connections.
**Remove every phone** signs every phone out. A removed phone has to be added again. Up to five
phones can be paired.

## Leaving the PC running

With **Keep Jenny running when I close the window** on, closing the window keeps Jenny running in the
tray while Remote Control is on, so the phone can still reach it. The tray menu shows how many
phones are connected and has Pause, Show Jenny and Quit Jenny. Locking the screen does not stop
Remote Control; after sleep, Jenny checks its network address and Tailscale again. If another program holds
Remote Control's port, Jenny tries the same port again every 30 seconds.

A PC that sleeps cannot be reached. **Keep this PC awake** stops it from sleeping while Remote Control is on: always, or
only while it is plugged in. The screen may still turn off, and closing a laptop's lid may still put it to sleep.

If you change the port, phones on home Wi-Fi have to be added again, and the Tailscale command has to be run once more
with the new port.

## What is not checked by the automated tests

Every check of this feature in the repository is headless. The owner-run checks with a real phone
(pairing over Tailscale and Wi-Fi, a voice note, alerts, a team approval from the phone, Full control with
Face ID) are listed in the plan's section 10 and in
the Full control plan.
