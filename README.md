<p align="center">
  <img src="docs/images/logo.png" alt="" width="80">
</p>

<h1 align="center">Threadgarden</h1>

<p align="center">A desktop app for your <a href="https://code.claude.com/docs">Claude Code</a> chats.</p>

See every Claude Code conversation you've had, run new ones in tabs, and know when an agent is waiting on you. Close the window and your agents keep going. It can also run them on another PC.

It uses your own `claude` install and login, through the official Agent SDK. Not affiliated with Anthropic. Still early, so expect rough edges.

<p align="center">
  <img src="docs/images/main-window.png" alt="The Threadgarden window: the places column on the left, a list of chats grouped by time, and an open chat that ran a command after asking permission." width="900">
</p>

<details>
<summary><b>More screenshots</b> (made-up data; the chat text is nonsense on purpose)</summary>

<img src="docs/images/needs-you.png" alt="Needs you lists the one chat waiting for an answer; the open chat shows a permission request to run ls -la, with Allow, Always allow and Deny." width="700">

<img src="docs/images/move-chat.png" alt="The Move this chat dialog: the machine Ubuntu chosen, a folder there, and three passed checks: the chat isn't busy, the project is clean, Ubuntu is on." width="420">

<img src="docs/images/settings-machines.png" alt="Settings, Machines: a paired machine that is On, showing its Threadgarden version, that a newer one is available, its address with Also reachable at… for more, and an Update button." width="700">

<img src="docs/images/usage.png" alt="The Usage dialog: 5-hour and weekly limits as bars, listed separately for each machine's Claude account." width="360">

</details>

## Features

- **History:** every chat, by project, searchable; file them as Active, On hold or Archived. Chats started in a terminal show up too.
- **Live chats in tabs:** code, diffs, todos and subagents rendered properly; permission prompts answered in the chat.
- **[ChatGPT on desktop](#chatgpt-on-desktop)** for standalone conversations and generating images with your own OpenAI API key.
- **Needs you and Running** across all projects, with a tray badge and notifications.
- **MCP servers:** see a chat's servers (project, user and claude.ai), approve a project's `.mcp.json` server, sign in, reconnect and turn them off, and add and remove servers (through Claude Code's own CLI, for just you or for everyone on the project), from the chat's menu or `/mcp`.
- **`!` commands:** start a message with `!` to run a shell command on the chat's machine, in the chat's folder, in a live terminal block in the chat (passwords and `[Y/n]` work, **Stop** ends it). Claude sees the output with your next message, as with the CLI's own `!`.
- **Sign in to Claude:** sign a chat's machine in with `/login` (or the button under a turn whose sign-in expired), and out with `/logout`; switching account is both. Open the link anywhere (the phone too) and paste back the code claude.ai shows.
- **Activity panel:** see and stop subagents and background processes.
- Turn on **Agent requests** in **Processes** to let Claude and Codex ask to start, stop or restart a command in this folder and read recent output. You approve each action and each log excerpt. Older Codex chats may need a new thread.
- **Files in a chat:** browse the chat's project, open files in tabs next to the chat, make small edits, and see what the chat changed as diffs (edited by it, or changed since it started). A file Claude changes while you look at it reloads, and your unsaved edits are never overwritten.
- **GitHub pull requests** in the Git panel (Ctrl+Shift+G). Expand **Pull requests** to see open PRs, checks and review status. The current branch and PRs linked in the chat come first. **Ask for review** adds an editable prompt to your draft. Open the PR, its checks or its files on GitHub, or start a new PR there after pushing. Install GitHub CLI and run `gh auth login` on the chat’s machine. The repository needs a github.com `origin` or a single GitHub remote.
- **Editor groups:** drag a tab to a side to show up to 4 chats at once, or a chat next to its files, in rows and columns with dividers you drag. Inside a chat, Ctrl+\ splits and Ctrl+1–4 goes to a group.
- **Format on save** with the project's own Prettier, Biome, dprint, Ruff, Black, rustfmt or gofmt, then ESLint's fixes. Shift+Alt+F formats without saving; Settings turns it off.
- **Claude points at files:** it suggests a file as a card you click (nothing opens by itself), the paths it writes are links, and Alt+K sends the lines you selected to the chat.
- **Editor comforts:** VS Code's keys (Ctrl+/ comments, Alt+↑/↓ moves a line, Ctrl+D adds the next match…), Ctrl+P opens a file by name, file icons, and a side panel you can widen.
- **Go to definition:** F12 or Ctrl+click, exact for TypeScript and JavaScript with the project's own TypeScript, found by search for other languages. Alt+← goes back.
- **Usage meter** per Claude account, and "send when the limit resets".
- **Remote machines:** run chats on another computer from the same window. Start a project, clone a repo, or move a chat there with its whole conversation, and update it from Settings.
- **Power:** turn a remote machine on and off through a Tasmota smart plug.
- **Away machines:** read an off machine's chats from a local copy; a reply waits and goes out once it's on.
- **Android app:** every machine's chats on the phone, with an alert as soon as a chat needs you, and Turn on through the plug. See [Threadgarden on the phone](docs/phone.md).
- **Analytics** combines online machines or focuses on a machine and project. Compare Claude and Codex, check plan limits and projected time remaining, and open chats with unusually high estimated costs or repeated tool calls.
- A quick switcher (Ctrl+K), keyboard shortcuts (Ctrl+/ lists them) and themes: light, dark or System, an accent colour, and 21 named looks, from Dracula, Nord and Solarized Light to our own Synthwave, Retro Terminal and Sakura, with matching code colours (Settings → Appearance).

## Install

Get the [latest release](https://github.com/JiriPlasek/ThreadGarden/releases/latest): `-setup.exe` or `.msi` on Windows, `.dmg` on macOS (Apple silicon), `.AppImage`, `.deb` or `.rpm` on Linux (needs WebKitGTK 4.1).

You need Claude Code installed and signed in, or an Anthropic API key set in Settings. The builds aren't code-signed yet, so SmartScreen and Gatekeeper will warn the first time. After that the app updates itself, with signed updates; `.deb` and `.rpm` installs get a link to the new version instead.

To build it yourself, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Dictate a message on desktop

Click the microphone beside **Attach images**, allow microphone access if prompted, and speak. Click **Stop dictation** to insert the transcript into your draft. Recording stops automatically after two minutes. Press **Esc** to discard dictation. Review the text before sending.

The first time, Threadgarden asks to download a 57 MB speech model, once. After that everything runs on this computer; recordings never leave it.

**Settings → Voice** picks the microphone (the system default unless you choose one) and the language you speak (detected unless you choose one; choosing it helps short messages). **Test microphone** shows the chosen microphone's level live, so you can see that it hears you.

To use your own whisper.cpp build or model, set `THREADGARDEN_WHISPER_CLI` / `THREADGARDEN_WHISPER_MODEL`.

Threadgarden pipes the recording directly to local Whisper. The resulting text follows the same draft-saving and sending rules as typed text.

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

| Windows worker | Environment and history | Startup | Power control |
| --- | --- | --- | --- |
| Native | Your existing Windows account, tools and Claude history | When you sign in | None |
| WSL | The dedicated Linux distro's tools, login and Claude history | At boot, including before sign-in | Optional; shuts down the whole PC |

Installing native leaves an existing WSL installation in place. They have separate data and pairings, and both default to port 47380, so stop the WSL worker before switching to native. The [switching guide](docs/windows-machines.md#if-you-already-have-a-wsl-worker) explains how to keep the distro and its history.

## Your data

Threadgarden never writes to `~/.claude`; the only things there are Claude Code's own transcripts of your chats. A chat moved to another machine is kept in Threadgarden's data on that machine.

Its data, including the text of your chats, lives in `%APPDATA%\threadgarden`, `~/Library/Application Support/threadgarden` or `~/.local/share/threadgarden`. Delete the folder to start fresh. API keys and pairing tokens go to your OS keychain.

The app connects to localhost, your paired machines, GitHub and your power switch where configured. `claude` talks to Anthropic as usual. The optional ChatGPT tab sends messages and image context to OpenAI.

## ChatGPT on desktop

Open **ChatGPT** in the left column and save an [OpenAI API key](https://platform.openai.com/api-keys). [API usage is billed separately from ChatGPT subscriptions](https://help.openai.com/en/articles/9039756-managing-billing-for-chatgpt-and-the-api-platform). The key button lets you replace or remove the key from the OS credential store.

- Type a message to chat. Turn on **Create image** to generate a PNG. Keep image mode on for follow-up edits, or turn it off to return to text. **Save PNG** writes a copy to a location you choose.
- Select an earlier conversation from the menu at the top, start a new one with the pencil, or delete the current one with the trash button. This history lives in the desktop webview’s IndexedDB, separate from the service data folder and ChatGPT on the web. Removing the key leaves that history intact.
- Only this conversation’s text and most recent generated image go to the [OpenAI Responses API](https://developers.openai.com/api/docs/guides/tools-image-generation), with `store: false`. There’s no project access, agent switching, team mode or sync to paired devices. Stopping a request may still incur API charges.

## Login and terms

There's no Threadgarden account; it uses whatever Claude Code uses, except that the desktop ignores an `ANTHROPIC_API_KEY` left in your environment (set a key in Settings instead), so chats don't quietly bill the API. `/login` in a chat runs Claude Code's own sign-in on that chat's machine, the same as running `claude` in a terminal there; Threadgarden never sees or stores the login. Anthropic's Agent SDK docs say third-party products shouldn't offer claude.ai login unless approved, and point to API keys instead. Whether your setup is fine is between you and Anthropic's terms, so give them a read (this isn't legal advice). For an API-key-only build, which offers no Claude sign-in, set `THREADGARDEN_API_KEY_ONLY=1`. More in [docs/architecture.md](docs/architecture.md#authentication).

## Known limitations

- Tabs only: no split view or embedded terminal.
- Terminal-only commands like `/config` don't work.
- Chats running in another terminal are shown, not driven.
- After Claude Code compacts a chat, history starts at the compaction.
- Clicking a notification brings the window forward, but doesn't open the chat.
- A moved chat isn't listed by `claude --resume` on its new machine, and can't be forked yet.
- A machine that's off shows only the last few messages of each chat.
- macOS and Linux pass CI but haven't seen much real use.
- The phone app receives every chat's output in the background, about 180 MB in a busy hour: mind mobile data. It keeps no copy of a machine that's off.

## License

Not yet chosen: all rights reserved until a license is added.

The named themes after editor schemes adapt the colour palettes of GitHub Primer, Atom One Dark, Dracula, Nord, Tokyo Night, Catppuccin, Gruvbox and Solarized, all under the MIT license. Their notices are in [themes.css](apps/desktop/src/routes/themes.css).

The file icons are a subset of [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) 5.41.0 by Material Extensions, under the MIT license. Its notice is in [apps/desktop/static/file-icons/LICENSE](apps/desktop/static/file-icons/LICENSE).
