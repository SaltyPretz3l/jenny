---
kind: operations-doc
last_reviewed: 2026-12-09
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

A phone can never: set an "Always allow" rule, switch a chat to Auto or Full Auto, start or drive
Computer Use or the browser, change settings, see credentials, open a locked-down chat, or run team
administration (invites, members, export, restore, rules, boards). The PC refuses these, whatever
the phone sends.

A turn started from the phone keeps the chat's own tool switches, with Computer Use and the browser
always off. In a chat where you switched Computer Use or the browser on, the phone can read, stop,
pause, deny, answer a question and decide a plan, but cannot steer, resume, allow, or deny with a
reason: those are done on the PC.

## Alerts on the phone (optional)

**Alerts on your phone** (Web Push) needs Tailscale or your own HTTPS address, and each phone turns
alerts on for itself on its Settings page. Web Push alerts pass through the phone browser's push
service (Apple, Google or Mozilla). **Send alerts to your own service instead** posts to a webhook
(for example ntfy). A plain `http://` webhook is accepted only for a private network or Tailscale
address, and is sent only when every address the name resolves to is one; anything else needs
`https://`. Both are off by default and blocked while Force local is on. An alert says only that
something waits, finished or that someone mentioned you in a team, and how many; it never carries a
prompt, reply, diff, name or file path. Alerts for a long run, a Team approval or a Team mention stay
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
Remote Control; after sleep, Jenny checks its network address and Tailscale again.

## What is not checked by the automated tests

Every check of this feature in the repository is headless. The owner-run checks with a real phone
(pairing over Tailscale and Wi-Fi, a voice note, alerts, a team approval from the phone) are listed
in the plan's section 10.
