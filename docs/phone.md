# Threadgarden on the phone

The Android app shows the chats of all your machines, the main PC included:
read them, answer Claude, start new chats, and turn a machine on through its
plug. It tells you at once when a chat needs you or finishes, with the app
closed. It never runs Claude Code itself. Every chat runs on one of your
machines.

There's no cloud: the phone connects straight to each machine over your
network, or over a VPN you set up (Tailscale, below).

## Install

You need Android 8 or newer on a 64-bit ARM phone (almost every phone from the
last few years).

1. On the phone, open the
   [latest release](https://github.com/JiriPlasek/ThreadGarden/releases/latest)
   and tap `threadgarden-<version>.apk`.
2. Android asks to allow installs from the browser the first time
   (**Install unknown apps**). Allow it for that browser, then install.
3. Open Threadgarden. It asks to post notifications, then explains why it
   should run in the background and opens Android's battery dialog. Allow both:
   without them alerts come late, or not at all.

## Reaching home from outside: Tailscale

At home the phone reaches your machines on the home network. Away from home,
put the phone and the machines on one [Tailscale](https://tailscale.com)
network: install Tailscale on the phone and on each machine, and sign in to
the same account. Each device then has a `100.x.y.z` address that works from
anywhere.

Pair with either address of a machine, then add the other in Settings →
Machines, under **Also reachable at…** (the pairing stays). The phone tries the
addresses in order, so it works both at home and away.

## Pairing

**A machine running the headless service** (the Ubuntu PC of
[Remote machines](remote-machines.md), or a Windows worker): over SSH, run
`threadgarden pair` for a one-time code. On the phone: Settings → Machines →
**Add machine…**, then the machine's address and the code.

**The main PC** (the desktop app): it doesn't listen for other devices unless
you ask. On the PC, Settings → Machines → **Let my phone connect**. It shows
the addresses the phone can use (the Tailscale one among them, if the PC has
Tailscale), and **Show a pairing code**. Windows may ask to allow
Threadgarden through its firewall: allow it on private networks. Then on the
phone, **Add machine…** with one of those addresses and the code.

While it's on, the PC doesn't stop its service when idle. After a restart,
it's reachable once someone signs in to Windows. **Start at sign-in**, offered
next to the setting, starts Threadgarden with Windows. Turning the setting off
disconnects the phone at once; it stays paired, and connects again when the
setting is back on.

## Plug details and Turn on

A machine that's off can be turned on from the phone, through the same
Tasmota plug the desktop uses ([Power control](remote-machines.md#4-power-control)).
The phone keeps its own copy of the plug's details: in a machine's ⏻ menu,
**Plug details…**, then the bridge's or plug's address, the Zigbee plug's name
exactly as the bridge has it, and the plug's web password. The phone checks the
password and the name when you save, and never shows the password again.

- A machine without details says "Enter this machine's plug details to turn it
  on from here". This includes the main PC: give it its plug's details to turn
  it on from the phone.
- **Set up power control on the desktop first.** Turning on a machine that sits
  in standby (its plug on, drawing little) needs a short power cut. The phone
  does that only through the rule the desktop installs on the bridge, and only
  when that rule is for this exact plug. Without it the phone says so ("Set up
  power control on the desktop first"). A plug that's simply off is switched
  on either way.
- The phone never cuts a running machine's power. **Shut down now** and
  **Keep awake** are the machine's own, as on the desktop, and only for
  machines with power control (not the main PC).

## Coordinator chats and threads

Open **Settings → Machines**, choose the paired machine and open **Chats**.
On machines that support threads you can turn them on and set how many run
at once. They're off by default. Each thread works on its own Git branch
on the coordinator's machine.

When the coordinator proposes a plan, select the tasks, agents and effort levels, check
the permissions and start them, or send feedback to change the plan.
Permissions start at **Auto**, even if the coordinator uses **Bypass**.
You can answer on either device. The first accepted answer settles the plan
on both. The coordinator chat shows the agents and progress of its threads.
Tap a running thread there to open its conversation. The arrow beside **Threads**
collapses the grid and leaves the counts visible.

To let one live chat delegate on its own, choose **Chat state (…) → Allow
automatic threads…**. Choose effort per agent or leave it at the default.
You can also tell the coordinator “Use high effort for everyone.” A supported
effort it requests takes precedence over the default for that task.
New plans start with Auto permissions without a confirmation card.
**Turn off** restores approval for future plans.
The grant ends when the chat pauses or ends, or when Threads is disabled.

In Chats, tap the coordinator's title for the conversation or its arrow for
the full list of threads. Tap **Answer** to handle a request, **Review** to
inspect changes by file, or **Stop** to interrupt work or cancel a queued
task. A task stopped in the queue has no chat. Tap **Archive** to hide it or
**Archive unstarted** to hide several at once. **Archived before starting**
lets you restore an entry to the stopped list without starting it.
Back takes you from a thread or its review to the same group, then
to Chats. **Needs you**, **Running**, **Recent chats** and alerts open a
thread directly, so Back returns to Chats.

A thread can alert you when it needs you. Finishing a thread is quiet.
The phone silences alerts for the chat you're reading only while that chat
is on screen. Returning to the group lets its alerts through again.

## Staying connected

A permanent notification, **Connected to your machines**, keeps the
connections alive and says how many machines are reachable. It's what lets
alerts arrive with the app closed: `‹machine›: ‹chat› needs you` and
`‹machine›: ‹chat› finished`. Tapping one opens the chat.

- **Disconnect** (on the notification, or Settings → This phone) closes every
  connection and removes the notification: no alerts until you open the app,
  or tap **Connect**. After a reboot the phone reconnects only if it was
  connected before.
- **The battery exemption:** Settings → This phone says whether Android lets
  Threadgarden run in the background, with **Allow in the background** if not.
- **Phone makers' own settings** can still stop it. On OnePlus, Xiaomi, Samsung
  and similar phones, also open the app's settings (long-press the icon → App
  info → Battery) and allow background activity, or set it to Unrestricted.

**Data use.** In the background the phone asks each machine for the alerts
only: a few hundred bytes per alert, not the chats' streamed output. With the
app open, the screens get everything as they need it. A machine on a
Threadgarden version from before this still sends the background link every
chat's streamed output, around 180 MB in a busy hour: update it, or Disconnect
on mobile data when you don't need alerts.

## Dictate a message

Tap the microphone under the message box and speak; tap the square to stop. The
text goes into your draft, so you can read it over before you send it. **×**
throws the recording away. Recording stops by itself after two minutes.

- The first time, the app offers to download a speech model (57 MB, once), and
  Android asks to let Threadgarden use the microphone. If you refused, allow it
  in Android: App info → Permissions → Microphone.
- **It all runs on the phone.** The recording never leaves it, not even to your
  machines: they get only the text you send. After the download it needs no
  internet.
- The screen stays on while it records. Leaving the app ends the recording and
  throws it away. Once it says "Transcribing…" you can leave.
- **Settings → Voice** picks the language you speak. It's detected unless you
  choose; choosing it helps with short messages.

## Updates

When a new release is out, the app says "Threadgarden ‹version› is available"
when it starts. **Download** opens the APK in the browser; install it over the
old one. Your pairings stay. The app never downloads or installs anything by
itself.

## What the phone can do, and a lost phone

A paired phone has the same control as the desktop over each machine's chats:
read every chat, send messages, answer permission requests, start, stop and
move chats, and read and edit the files in a chat's folder (protocol 17). On a machine with power control it can also shut it down or keep
it awake, and with plug details it can turn it on.

In a chat, the files Claude suggests and the paths it writes open in the file
sheet when you tap them. **Add to chat** in a file's or diff's header puts the
selected lines (or the cursor's line) in your message. Saving a file formats
it first, as on the desktop.
Press and hold a file or folder in Files to rename it, delete it or make a new one next to it.

**Usage** in the menu, below Running, shows each account's plan usage (the
5-hour figure, red at the limit). Tap it for the details.

**Settings** is a list: General, Voice, Notifications, Appearance, Machines and
This phone. Tap one to open it. Back returns to the list, and from the list closes
Settings. One Save keeps the changes from every page.

On the **main PC** it can do what any paired device can: everything with its
chats, and also change Threadgarden's settings and **Stop all work**. It
can't turn Let my phone connect on or off, pair other devices, or read the
API key.

The phone keeps each machine's token and the plug passwords encrypted with a
key from Android's Keystore, behind the phone's lock. **If the phone is lost
or stolen,** remove it everywhere:

1. **Each headless machine:** over SSH, `threadgarden devices` lists the paired
   devices; `threadgarden revoke <id>` removes the phone. Its connections close
   at once.
2. **The main PC:** Settings → Machines → Let my phone connect → **Remove**
   next to the phone (or turn the setting off).
3. **The plugs:** change each plug's web password in its Tasmota page, and
   enter the new one where the plug is set up on the desktop and the new
   phone.

Then pair the new phone as above.
