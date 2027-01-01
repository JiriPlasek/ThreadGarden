<p align="center">
  <img src="docs/images/logo.png" alt="" width="80">
</p>

<h1 align="center">Threadgarden</h1>

<p align="center">One window for all your <a href="https://code.claude.com/docs">Claude Code</a> and <a href="https://github.com/openai/codex">Codex</a> chats.</p>

<p align="center"><a href="https://threadgarden.jiriplasek.dev">Website and downloads</a></p>

If you work with coding agents all day, you know the mess: a dozen terminals, each with an agent in it, and no idea which one finished, which one is stuck on a permission prompt, and which one you forgot about on Tuesday.

Threadgarden puts them in one place. Every chat you've ever had is there, sorted by project. New ones run in tabs. When an agent needs you, the app tells you. Close the window and the agents keep working. And if you have a second computer gathering dust, it can run them there instead.

It drives the `claude` and `codex` you already have installed, with your own login, so there's no extra account and nothing new to pay for. It isn't affiliated with Anthropic or OpenAI. It's still young, so expect a rough edge here and there.

<p align="center">
  <img src="docs/images/main-window.png" alt="The Threadgarden window: the places column on the left, a list of chats grouped by time, an open chat that ran a command after asking permission, and the bottom bar with this PC's RAM, CPU and disk on the left, the plan limits and Stop all work on the right." width="900">
</p>

The screenshots here come from a test build with made-up data, so the chat text is nonsense on purpose.

## What you get

### You always know where things stand

- **Every chat, in one list.** By project, searchable, and filed as Active, On hold or Archived. Chats you started in a terminal show up too.
- **Needs you and Running.** Two lists across all projects, plus a tray badge and a notification, so a waiting permission prompt doesn't sit there for an hour.
- **A bottom bar you arrange.** The RAM, CPU and disk of every machine, your limits, running processes. Right-click it to add today's spend, when a limit runs out, the Git branch and more, and drag anything to either side.
- **Usage at a glance.** A meter per account shows your 5-hour and weekly limits. Hit a limit and the chat can carry on by itself once it resets, or you can write a message and choose **Send when the limit resets**.
- **Analytics.** Tokens, a rough cost, your busiest projects and hours, Claude next to Codex, and the chats that burned suspiciously much.

<p align="center">
  <img src="docs/images/needs-you.png" alt="Needs you lists the one chat waiting for an answer; the open chat shows a permission request to run ls -la, with Allow, Always allow and Deny." width="800">
</p>

### A chat is a place to work, not just to talk

- **Proper rendering.** Code, diffs, todos and subagents look like what they are, and you answer permission prompts right in the chat. Switch between the Chat, Turns and Timeline views of the same conversation.
- **Tasks** (Ctrl+Shift+T). The agent's to-do list in a side panel: Claude Code's tasks (with what each waits on) or Codex's plan, ticked off as the work goes. Where Claude Code's to-do tools are off, the panel offers to turn them on for the chats Threadgarden starts.
- **Files.** Browse the chat's project, open files in tabs beside the chat, make small edits, and see what the agent changed as diffs. A file that changes on disk while you look at it reloads, and your unsaved edits are never overwritten.
- **Git** (Ctrl+Shift+G). Stage files or single hunks, commit, fetch, pull and push, switch branches, stash, and read the history as a graph. It never force-pushes. With the GitHub CLI signed in, it also lists the repo's open pull requests with their checks.
- **Processes** (Ctrl+Shift+J). The project's scripts from `package.json`, a Makefile and friends, plus commands you save yourself, each running in its own terminal tab. Turn on **Agent requests** and the agent may ask to start, stop or restart one and read its recent output. You approve every request.
- **`!` commands.** Start a message with `!` to run a shell command in the chat's folder, in a live terminal block (passwords and `[Y/n]` work). Claude sees the output with your next message.
- **Split the window.** Drag a tab to an edge to show up to four chats at once, or a chat beside its files. Ctrl+\ splits, Ctrl+1–4 jumps between groups.
- **Editor comforts.** VS Code's keys, Ctrl+P to open a file by name, go to definition (F12, exact for TypeScript and JavaScript), git blame (Alt+B), and format on save with the project's own Prettier, Biome, dprint, Ruff, Black, rustfmt or gofmt.
- **The agent can point at things.** Claude suggests a file as a card you click (nothing opens by itself), the paths it writes are links, and Alt+K sends the lines you selected to the chat. It can also schedule itself a follow-up, like "check the build in 20 minutes".
- **MCP servers.** See a chat's servers, approve a project's `.mcp.json`, sign in, reconnect, and add or remove servers, from the chat's menu or `/mcp`.
- **Dictation.** Click the microphone and talk. See [Dictate a message](#dictate-a-message).

<p align="center">
  <img src="docs/images/git-diff.png" alt="A chat with its Git panel open on the right, and the change the chat made to greet.ts shown as a diff in a tab beside the chat." width="800">
</p>

### Claude and Codex, side by side

- **Pick the agent per chat.** New chat offers Claude or Codex, with the model, effort and permission mode it starts with. Codex needs the Codex CLI installed and signed in (`codex login`, or `/login` in a Codex chat). **Start without a message** opens the chat right away, so you can write the first message there.
- **Switch mid-conversation.** One button hands a chat from Claude to Codex or back, and the new agent gets caught up on what the other one did.
- **Split a job into threads (experimental).** In Settings → Agents, turn on **Threads** for this PC, or open **Chats** on a paired machine. In a Git repository with a commit, ask Claude or Codex for a thread plan. Try “Use high effort for everyone.” You can change the agent and effort for each task before starting. Each thread uses its own chat, usage, Git worktree and branch.
- **Follow the work.** The coordinator shows each agent and its progress. Use the arrow beside **Threads** to collapse the grid and keep the live totals. On desktop, each sidebar thread shows its own running agents and processes. Select a thread to open it beside the coordinator’s file tabs, or choose **Timeline** in the coordinator to compare turns across threads.
- **Bring the work together.** Each thread is asked to commit on its own branch and leave it local. Its report goes to the coordinator with the branch name and changes. Reviewing a thread does not merge it. To combine the work, ask the coordinator to review the branches, merge the changes you want into its current branch and run the tests.
- **Manage threads.** Open **Threads** to answer questions, stop work or review changes. You and the coordinator can archive finished threads, including old queue entries stopped before they started. Use **Archive unstarted** for several at once. Restore them under **Archived before starting**. Older Codex chats keep their original tools, so start a new one for the latest controls.
- **Let a coordinator delegate on its own.** In a running chat, choose **Chat state (…) → Allow automatic threads…** to let that agent start threads without showing you each plan. Set effort defaults for Claude and Codex. The coordinator can request a different supported level to follow your instructions. Automatic threads use Auto permissions. Select **Turn off** in the header to ask again on future plans. Permission also ends when the chat pauses or ends, or when you disable Threads.
- **Let them work as a team (experimental).** Turn on **Claude and Codex together** in Settings → Agents, then start a **Claude + Codex** chat. They can both answer, answer only when you `@mention` them, follow a lead, or split a job between them. Give them a shared `/goal` and they take turns until both agree it's done. You can stop either one, or both.

<p align="center">
  <img src="docs/images/team-chat.png" alt="A team chat: one message answered first by Claude and then by Codex, with the team bar above the message box." width="800">
</p>

### Your other computers, and your phone

- **Remote machines.** Run chats on another computer from the same window. Start a project there, clone a repo, or move a chat over with its whole conversation. You see how loaded each machine is, now and over the last 24 hours, and update it from Settings.
- **Power.** Turn a remote machine on and off through a Tasmota smart plug.
- **Machines that are off.** You can still read their recent chats from a local copy. A reply waits, and goes out once the machine is on.
- **Android app.** Every machine's chats on your phone, an alert the moment one needs you, and Turn on through the plug. See [Threadgarden on the phone](docs/phone.md). There's no iPhone app.

<p align="center">
  <img src="docs/images/machines.png" alt="The Machines window: This PC and a paired machine in a list with their RAM and CPU. Beside it, the paired machine's RAM and CPU over the last 24 hours as two graphs, with a peak of 98% RAM and a gap where the machine was off." width="800">
</p>

<details>
<summary><b>More screenshots</b></summary>

<img src="docs/images/settings-machines.png" alt="Settings, Machines: This PC and a paired machine, each with RAM, CPU and disk meters. The paired machine is On, a newer Threadgarden version is available for it, and there is an Update button." width="700">

<img src="docs/images/move-chat.png" alt="The Move this chat dialog: the machine Ubuntu chosen, a folder there, and three passed checks: the chat isn't busy, the project is clean, Ubuntu is on." width="420">

<img src="docs/images/usage.png" alt="The Usage dialog: 5-hour and weekly limits as bars, listed separately for each machine's account." width="360">

<img src="docs/images/new-chat-team.png" alt="The New chat dialog with Claude + Codex chosen: the team mode, who starts, a model, effort and permission mode for each agent, and the team settings." width="460">

<img src="docs/images/analytics.png" alt="Analytics: totals for the last 30 days, the current plan limits of Claude and Codex with a forecast, and the start of the activity chart." width="800">

</details>

### And the small things

A quick switcher (Ctrl+K), a list of every shortcut (Ctrl+/), messages you can queue while the agent is still working, suggested replies, automatic chat names, tab colours, a [ChatGPT tab](#the-chatgpt-tab), and themes: light, dark or System, an accent colour, and 21 named looks, from Dracula, Nord and Solarized Light to our own Synthwave, Retro Terminal and Sakura.

## Install

Download the [latest release](https://github.com/JiriPlasek/ThreadGarden/releases/latest) for your system:

| System                      | File                                                |
| --------------------------- | --------------------------------------------------- |
| Windows (x64)               | `-setup.exe` or `.msi`                              |
| macOS (Apple silicon)       | `.dmg`                                              |
| Linux (x64)                 | `.AppImage`, `.deb` or `.rpm` (needs WebKitGTK 4.1) |
| Android (arm64, Android 8+) | `.apk`, see [the phone guide](docs/phone.md)        |

You need [Claude Code](https://code.claude.com/docs) installed and signed in, or an Anthropic API key set in Settings → Agents. Codex is optional: install its CLI and sign in if you want Codex chats.

The builds aren't code-signed yet, so Windows SmartScreen and macOS Gatekeeper will warn you the first time. After that the app updates itself, and those updates are signed. `.deb` and `.rpm` installs get a link to the new version instead.

To build it yourself, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Dictate a message

Click the microphone beside **Attach images**, allow microphone access if asked, and speak. Click **Stop dictation** to put the text into your draft, or press **Esc** to throw it away. Recording stops by itself after two minutes. Read the text over before you send it.

The first time, Threadgarden asks to download a 57 MB speech model, once. Transcription runs on the computer or phone you speak to. Audio stays on that device. It works for chats on remote machines too, and [on the phone](docs/phone.md#dictate-a-message).

**Settings → Voice** picks the microphone and the language you speak. Both are detected unless you choose; choosing the language helps with short messages. **Test microphone** shows the level live, so you can see that it hears you.

To use your own [whisper.cpp](https://github.com/ggml-org/whisper.cpp) build or model on a computer, set `THREADGARDEN_WHISPER_CLI` or `THREADGARDEN_WHISPER_MODEL`.

### Yap mode

For a longer recording, choose **Yap mode** (the waveform beside the microphone) in **New chat** or an existing chat. Keep the app visible and speak for up to 90 minutes. The transcript appears in sections. **Stop only** lets you review it locally. Hiding the app or pressing **Esc** while recording also stops without formatting.

Use **Minimize Yap mode** to browse the garden or work in another chat while you record. The bar shows the recording time, machine and original folder. Select the bar to return, or choose **Stop** on the bar to review the transcript locally. Minimizing turns off automatic sending.

Choose a formatting model and **Stop and make notes** to organize what you said. Yap shows the progress of local transcription before the model starts writing. Choose **Prompt** to turn the same recording into a request. Each formatting pass sends the full transcript to the selected model through the chat’s machine and uses your account’s normal allowance. It has no chat history or tools.

Notes open as a formatted Markdown preview. Switch between **Edit Markdown** and **Preview**, then copy the text, insert it into the original draft or choose **Save .md** to create a timestamped file in the recording folder. Nothing is written to that folder until you choose to save.

For a paired machine, open its chat or select it in **New chat**. The laptop or phone you speak into handles the microphone and transcription. The paired machine must be online and running a version with Yap mode to format the transcript, save the Markdown file in its folder or send the prompt. It needs no microphone or Whisper installation. Check the machine and folder at the top of Yap before you save.

Prompts wait for review unless you check **Send without review** while recording. That option needs an empty draft in an available solo chat. For **New project** and **Clone**, insert the prompt into the draft and confirm the project settings there. Sending uses the chat’s own model and permissions. **Close** keeps completed text in this window’s session for the same chat or new-chat folder. **Discard**, inserting or sending clears the saved copy.

## The ChatGPT tab

**ChatGPT** in the left column opens chatgpt.com inside Threadgarden, for the times you want a second opinion without leaving the app. You sign in there with your own ChatGPT account, so your usual plan, chats and limits apply. Threadgarden makes no API calls for it.

On Windows and macOS the site sits in the tab. On Linux it opens in a window of its own. It's separate from your coding chats: no project access, and nothing syncs to your other machines or the phone.

If you used the earlier version of this tab, which took an OpenAI API key, your old conversations are still on your computer, read-only, under **Local history**. You can remove the saved key there.

## Connect an Ubuntu machine

The other PC needs Ubuntu 22.04 or newer on x64, on your home network. Replace the `<placeholders>`. The [full guide](docs/remote-machines.md) has explanations and troubleshooting, plus [power control](docs/remote-machines.md#4-power-control) and reaching it from outside home with a VPN.

**1. SSH.** At the Ubuntu PC:

```sh
sudo apt update && sudo apt install -y openssh-server curl
sudo systemctl enable --now ssh
hostname -I
```

From your own computer, connect with `ssh <user>@<address>`. Everything below runs in that session.

**2. Stay reachable.** Reserve the PC's address in your router. Skip the two `nmcli` lines on a cable or on Ubuntu Server, and the `ufw` line unless `sudo ufw status` says active.

```sh
nmcli -f NAME,TYPE connection show
sudo nmcli connection modify "<wifi-name>" connection.permissions "" connection.autoconnect yes
sudo nmcli connection modify "<wifi-name>" 802-11-wireless-security.psk-flags 0 802-11-wireless-security.psk "<wifi-password>"
history -c
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
sudo ufw allow 47380/tcp
```

**3. Claude Code.** It prints a sign-in link: open it on your own computer and paste the code back.

```sh
curl -fsSL https://claude.ai/install.sh | bash
source ~/.profile
claude
```

**4. git and GitHub**, needed for Clone and for creating repos. Choose "Login with a web browser".

```sh
sudo apt install -y git gh
git config --global user.name "<your name>"
git config --global user.email "<you@example.com>"
gh auth login --insecure-storage
gh auth setup-git
```

**5. Threadgarden.** Run this as your own user, not with sudo. The installer asks for your password to let the service start at boot and power the machine off.

```sh
rm -rf ~/threadgarden-download && mkdir ~/threadgarden-download && cd ~/threadgarden-download
base=https://github.com/JiriPlasek/ThreadGarden/releases/latest/download
curl -fLO "$base/threadgarden-headless-linux-x64.tar.gz"
curl -fLO "$base/threadgarden-headless-linux-x64.tar.gz.sha256"
sha256sum -c threadgarden-headless-linux-x64.tar.gz.sha256
tar -xzf threadgarden-headless-linux-x64.tar.gz
cd threadgarden-headless-*/
./install.sh
threadgarden status
```

**6. Pair.** Run `threadgarden pair` for a one-time code. Then in Threadgarden, go to Settings → Machines → **Add machine…** and enter the PC's address and the code. To start, click **New chat** and choose the machine.

**Updating:** from 0.8.0 on, use **Update to ‹version›** in Settings → Machines. It rolls back by itself if the new version doesn't start. Older machines repeat step 5.

**Or a Windows PC (through WSL).** On Windows 11 22H2 or newer, signed in as the Windows user who'll own the worker, open PowerShell with **Run as administrator**. The script sets up WSL, a `threadgarden` distro, networking and a start-at-boot task; the check must print `True`.

```powershell
mkdir ~\threadgarden-setup -Force | Out-Null; cd ~\threadgarden-setup
$base = 'https://github.com/JiriPlasek/ThreadGarden/releases/latest/download'
curl.exe -fL -O "$base/threadgarden-setup-worker.ps1" -O "$base/threadgarden-setup-worker.ps1.sha256"
(Get-FileHash .\threadgarden-setup-worker.ps1).Hash -eq (Get-Content .\threadgarden-setup-worker.ps1.sha256).Split(' ')[0]
Unblock-File .\threadgarden-setup-worker.ps1
powershell -ExecutionPolicy Bypass -File .\threadgarden-setup-worker.ps1
```

Then open the distro with `wsl -d threadgarden`, run `cd ~`, and do steps 3 to 6 above inside it. The [guide](docs/remote-machines.md#a-windows-pc-as-the-worker-wsl) explains what the script changes, power control and removal.

## Connect a native Windows machine

To use a PC's existing Windows repos, tools, Claude Code login and history, install the [native Windows worker](docs/windows-machines.md). Download and verify the `threadgarden-headless-windows-x64.zip` release, extract it and run its `install.ps1` as your normal Windows user. Then open a new terminal and run `threadgarden pair`; add the address and code in Settings → Machines.

It starts by itself when you sign in to Windows and runs in the background while you stay signed in, without WSL or a system account. Stop it with `threadgarden stop`, start it with `threadgarden start`. This option has no power control or idle shutdown.

| Windows worker | Environment and history                                      | Startup                           | Power control                     |
| -------------- | ------------------------------------------------------------ | --------------------------------- | --------------------------------- |
| Native         | Your existing Windows account, tools and Claude history      | When you sign in                  | None                              |
| WSL            | The dedicated Linux distro's tools, login and Claude history | At boot, including before sign-in | Optional; shuts down the whole PC |

Installing native leaves an existing WSL installation in place. They have separate data and pairings, and both default to port 47380, so stop the WSL worker before switching to native. The [switching guide](docs/windows-machines.md#if-you-already-have-a-wsl-worker) explains how to keep the distro and its history.

## Your data

Threadgarden never writes to `~/.claude`. The only things there are Claude Code's own transcripts of your chats. A chat moved to another machine is kept in Threadgarden's data on that machine.

Its own data, including the text of your chats, lives in `%APPDATA%\threadgarden`, `~/Library/Application Support/threadgarden` or `~/.local/share/threadgarden`. Delete the folder to start fresh. API keys and pairing tokens go to your OS keychain.

There's no Threadgarden server and no telemetry. The app connects to localhost, your paired machines, GitHub (for updates), your power switch if you use one, and Hugging Face once, for the speech model, if you turn on dictation. `claude` and `codex` talk to Anthropic and OpenAI as usual, and the ChatGPT tab loads chatgpt.com.

## Login and terms

There's no Threadgarden account. It uses whatever Claude Code and Codex use, with one exception: the desktop ignores an `ANTHROPIC_API_KEY` left in your environment, so chats don't quietly bill the API. Set a key in Settings → Agents if you want one.

`/login` in a chat runs the agent's own sign-in on that chat's machine, the same as running `claude` or `codex login` in a terminal there. Threadgarden never sees or stores the login.

Anthropic's Agent SDK docs say third-party products shouldn't offer claude.ai login unless approved, and point to API keys instead. Whether your setup is fine is between you and Anthropic's terms, so give them a read (this isn't legal advice). For a build that offers no Claude sign-in at all, build with `THREADGARDEN_API_KEY_ONLY=1`. More in [docs/architecture.md](docs/architecture.md#authentication).

## Known limitations

- There's no free-standing terminal: only `!` commands and the Processes tabs.
- Terminal-only commands like `/config` don't work.
- Chats running in another terminal are shown, not driven.
- Clicking a notification brings the window forward, but doesn't open the chat.
- A moved chat isn't listed by `claude --resume` on its new machine, and can't be forked yet.
- Codex chats have no `!` commands and can't be moved to another machine. Neither can a chat shared by Claude and Codex.
- A team run doesn't survive a restart of the Threadgarden service.
- A machine that's off shows only the last few messages of each chat, and the phone keeps no copy at all.
- macOS and Linux pass CI but haven't seen much real use.

## License

Not yet chosen: all rights reserved until a license is added.

The named themes after editor schemes adapt the colour palettes of GitHub Primer, Atom One Dark, Dracula, Nord, Tokyo Night, Catppuccin, Gruvbox and Solarized, all under the MIT license. Their notices are in [themes.css](apps/desktop/src/routes/themes.css).

The file icons are a subset of [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) 5.41.0 by Material Extensions, under the MIT license. Its notice is in [apps/desktop/static/file-icons/LICENSE](apps/desktop/static/file-icons/LICENSE).
