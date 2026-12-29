# Remote Control

Remote Control lets you use your live desktop Jenny from your own paired phone or tablet. Your chats, files, models and credentials stay on your desktop computer; paired devices hold transcripts in memory only.

## Where it is and turning it on

Open Settings > Work > Remote Control and switch on Use Jenny from your phone. Remote Control is off by default on fresh installs and binds no network ports while off.

- Kill switch: starting Jenny with JENNY_ENABLE_REMOTE_CONTROL=0 turns Remote Control off completely for that launch.
- Force local: turning on Force local inference (Settings > Jenny > Models > Local use) pauses Remote Control at once, closing all listeners, streams and alerts until Force local is turned off again.

## How your phone reaches this PC

Remote Control supports three ways for your phone to connect, configured under How your phone reaches this PC:

- Away from home (Tailscale): works anywhere over your private Tailscale network using Tailscale Serve (encrypted). Jenny checks Tailscale status passively and never installs or changes Tailscale for you; run the shown tailscale serve command once on this PC. Tailscale Funnel (public internet exposure) is refused on purpose.
- Your own private HTTPS address: point your own private HTTPS reverse proxy at Jenny's loopback listener (127.0.0.1 on the configured port).
- Home Wi-Fi: binds one chosen private IPv4 network interface on your local network (never blind 0.0.0.0) on port 41720 (changeable under Advanced, range 1024 to 65535). Home Wi-Fi is unencrypted HTTP, so use it only on a network you trust; voice notes and phone push alerts require Tailscale or HTTPS.

## Pairing and managing phones

You can pair up to 5 devices.

1. Press Add a phone in Settings > Work > Remote Control.
2. Scan the QR code with your phone's camera, or open the shown address and type the 8-character pairing code.
3. Each pairing window works once and stays open for 3 minutes. The token and code are held in memory only and never stored.
4. Wrong guesses are limited to 5 failures from one client address (and 20 failures total closes the window).

Paired device sessions last up to 30 days and are stored only in the desktop's OS secure store. From Your phones you can rename a phone, add another connection address to an already paired phone, Remove one phone, or Remove all to sign every phone out immediately.

## What you can do on your phone

- Browse personal chats and projects (except lockdown chats), send messages, steer a reply while it streams, and stop, pause or resume turns.
- Upload bounded attachments: photos up to 12 MB, files up to 8 MB and voice notes up to 20 MB (up to 8 attachments per send; voice recording requires HTTPS/Tailscale).
- Mark up a photo before you send it: tap its small picture to crop it, cover private parts in solid black, or add arrows, boxes and words. Two fingers zoom.
- See your bookmarks: the ribbon beside Search lists them, and tapping one opens the chat at that message. Adding or removing a bookmark from a message's menu needs Full control. Bookmarks on Team messages stay on the PC.
- Switch configured models and safe run modes: Ask, Plan, and Plan Plus (shown as Propose on desktop). If a chat is already in Auto on desktop, a phone can still send in that chat, but cannot raise a chat into Auto. A new chat made from a phone starts in Ask when your desktop default is Auto.
- Answer live and parked one-off approvals (Allow once, Deny, Deny with guidance), ask_user questions and plan decisions, bound to the exact request digest.
- When Team is active on your desktop, read and take part in joined team conversations (channels, Project Chats, direct messages and one-off Team approvals, under the team host's roles, Second Eyes and protected paths).

## What a phone cannot do

Remote Control enforces a strict, fail-closed ceiling below desktop:

- Never creates Always allow or saved rules, never switches a chat to Auto or arms Full auto, and never approves a plan into Auto.
- Cannot approve desktop-only tools (computer, browser, settings_change, schedule_change, project_create, chat_configure, chat_organize, session_export, terminal_run, session_stop, session_message, app_view, run_view_restart); a phone may still deny them.
- Cannot edit Settings, view credentials, open OS dialogs, see lockdown chats, or administer a Team (invites, members, boards, rules, export or restore). Team device keys never leave desktop Jenny.

## Staying reachable and alerts

Under When you are away from this PC:

- Keep Jenny running when I close the window: hides Jenny to the system tray instead of exiting so your phone stays connected. Quitting from the tray icon stops Jenny cleanly.
- Alerts on your phone: opt-in (off by default) Web Push alerts over HTTPS/Tailscale when Jenny is waiting on you or finishes a reply. Alerts are metadata-only (no prompt, reply, diff or file path text), though delivery passes through your phone browser's push service. Blocked while Force local is on.
- Send alerts to your own service instead: optional metadata-only webhook URL (HTTPS, or HTTP only for a private network or Tailscale address) with an optional token stored only in the OS secure store.
