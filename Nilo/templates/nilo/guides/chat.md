# Guide: talking to Nilo from your phone

The owner writes to Nilo from a chat and an agent (Claude or Codex) works on their project, with their account. Nilo is
one program per computer: a single chat serves all the projects on that computer.
Everything happens on their computer: Nilo goes out to fetch the messages and opens no port to the outside.

## Setting it up

1. `nilo chat:connect`, in a terminal, shows the available channels and guides step by step; `nilo setup` and
   `nilo update` also offer it, once per computer. It ends with a single-use code that expires in 10 minutes: whoever
   sends it over that channel is the owner, and nobody else. If the channel gives a link, the terminal also shows it as
   a QR code, to open it with the phone camera. The same is done without a terminal in "Settings" of `nilo view`, with
   the browser they authorized; it is also disconnected there.
2. `nilo chat:project --allow`, in the folder of each project they want to reach from the chat. None is reachable until
   they open it; `nilo chat:project --deny` closes it. `nilo chat:project --allow --all` shows those on that computer,
   lets them drop the ones they do not want and opens the rest at once; those installed afterwards do not open on their
   own.
3. `nilo chat:status` says whether Nilo is listening, since when, when each channel last answered and what to do if not.

An agent cannot connect, disconnect or open projects: that belongs to the owner.

## What can be done from the chat

| Command | What it does |
|---|---|
| (a message) | The agent works on it. If it is already busy, Claude reads it when it finishes the step it is on; Codex, when it finishes. |
| `/new` or `/nueva`, `/new PROJECT` | Starts another conversation. |
| `/project` or `/proyecto` | Changes project. |
| `/account` or `/cuenta` | Changes account. If it cannot continue the conversation, it opens another. |
| `/continue` or `/seguir` | Shows the latest terminal sessions, with the last thing each said, and continues here the one they choose. If its terminal may still be open, it offers a copy (on Claude). Here it only reaches its project. |
| `/terminal` | How to continue this conversation on the computer: `nilo chat:open`, in a terminal, shows the project's ones and opens the chosen one, with its account and everything said. While it is open there, the chat waits. Its permissions are those of a new session, not the chat's. |
| `/stop` or `/parar` | Stops what it is doing. What they wrote in the meantime is kept and read with their next message. |
| `/status` or `/estado` | Who is working, what waits for the owner and what comes next. Spends no quota. |

- On Linux the agent works sandboxed in the project folder, and `git push`, `git fetch`, `git pull` and `gh` show the
  owner the exact command and wait for their "yes". Where the sandbox does not start, it only consults and says so.
- With its own Docker (`nilo docker:on`, guide `docker`), the agent builds and tests in it without asking permission.
- What the rest of the computer needs (restarting a service, everyone's Docker) is requested with `ejecutar 'COMMAND'`:
  the owner reads the command and the project files it names and, if they allow it, Nilo runs it on their computer with
  all their permissions and shows the result to both. If a file changes afterwards, it does not run. What those files
  call in turn is not shown. The keys in the project's `.env` files are masked from the output; one from elsewhere
  could be seen. No `sudo`.
- A project not yet on GitHub is created from the chat: the agent asks for it with `gh repo create`, and the permission
  shows the account, the name and whether it is private, which it will be if not stated. Pushing it is allowed
  separately.
- `nilo deploy` deploys what was approved from the chat: the owner sees which version goes out, what changed since the
  last one and the commands that deploy it, and with their "yes" exactly that one goes out, from a copy. What is not
  saved in git does not go out. A deployment already started is not cut off. See `nilo guide deploy`.
- What they read is what runs, word for word. A command that cannot be shown to them in full (with something that
  looks like a key, characters that cannot be seen or a very long gap) is rejected without asking them, with what needs
  to change.
- Project files with keys (`.env`, `*.key`…) are masked from the agent and from what it runs in the sandbox; templates
  (`.env.example`) are not. If some tests do not start without them, the owner allows it, in that project's folder,
  with `nilo chat:project --secrets`. A key saved in git, under another name or in its history, is not masked. Where
  there is no sandbox, only the rule of not reading them remains.
- A permission is answered with its button or, if the channel has none, with the number it carries (`yes 12`).
  Answering an old one never allows a new one.
- What they wrote more than an hour ago with the computer off is not run without asking them.
- **On Windows** the agent works inside WSL, with that same sandbox. It needs WSL 2 and, inside the default
  distribution, `git`, Node.js 20.19, `bubblewrap` and the CLI (`claude` or `codex`) signed in: the Windows one does not
  work there, though the accounts connected to Nilo do. Whatever is missing is said when they write to it. A
  conversation that started consulting stays that way: with `/new` it starts inside. The `ejecutar`, `gh` and
  `nilo deploy` commands also run in WSL, and what is already installed in the project (`node_modules`) may be from
  Windows and not work there.
- **On Mac** it only consults: that sandbox could not be tested.
- A forwarded message is another person's text: the agent receives it marked as information, not as a command.

## When Nilo writes first

- **A Human-Gate question** arrives with its options, the recommended one and what it holds back. It is answered with
  its button or its number; `other 11: …` sends your own answer. The first answer counts, whether given in the terminal
  or in the chat.
- Answering it continues the conversation that opened it or, if it was not one of that chat, the project's unattended
  list. If nothing continues, Nilo says so.
- **What finishes:** an unattended session, the terminal session they left working and the agents whose work nobody
  picked up. **The accounts** that run out of quota or get signed out.
- It does not notify about what happens while they are with it in the terminal: having written there less than
  `presence_minutes` ago (10 by default, `nilo agents:autonomy`) counts as being there.
- `nilo chat:notify --only questions` chooses (`questions`, `endings`, `accounts`; `--all`, `--off`). With `--brief` the
  notice does not show the content, in case someone sees the lock screen: it says there is a question and they open it.

## Telegram

- It connects with a new bot, created in @BotFather. Each computer needs its own: Telegram delivers each message to a
  single program. If the bot already notifies another, Nilo rejects it without touching it.
- Each conversation goes in its own chat topic; a message outside a topic opens a new one. Nilo enables the bot's topics
  on connecting; if it cannot, there is one active conversation and `/new`.
- Messages go through Telegram's servers, without end-to-end encryption. With the computer off, Telegram keeps them 24
  hours.
- Images up to 20 MB. Voice notes and videos are not read.

## Nextcloud

- Nilo joins Talk as one more user, created for it: with the owner's there would be nobody to write to it. It never asks
  for their password; Nextcloud creates one just for Nilo, and `nilo chat:disconnect` revokes it. Only with `https` and
  a valid certificate.
- They write to it in the direct conversation with that user. Each conversation goes in its own thread; with a Talk
  older than threads there is one active conversation and `/new`.
- Talk has no buttons: a permission is answered by reacting to its message with 👍 or 👎, or by writing `yes 12` or
  `no 12`.
- While listening, it occupies one server process: on a very small Nextcloud it can be noticeable.
- Talk does not say whether a message is forwarded: the agent receives it as written by the owner.
- Images up to 20 MB. Voice notes and other files are not read.

## Own page (`webchat`)

- A chat page served by Nilo and opened in the phone's browser: it depends on no other app. It is only for those who
  already know how to put a secure entry in front of their computer; if they have none, Telegram or Nextcloud. It is not
  offered on install.
- Nilo listens on `http://127.0.0.1:4790`, or the next free port, which it says on connecting; it cannot be reached from
  outside. The owner puts in front something that checks who enters (a Cloudflare tunnel with Access, Tailscale) and
  gives its `https` address. Never suggest they open that port to the internet.
- Even so, each browser is authorized with the code from the terminal and remembered for 180 days. Typing
  `nilo chat:connect webchat` again authorizes another or removes one; "Sign out of this browser", on the page, removes
  their own.
- Each conversation goes in its own, with buttons, images up to 10 MB and live progress. Notices are only seen with the
  page open. What is said stays on that computer, and `nilo chat:disconnect webchat` deletes it from there.

## WhatsApp, in testing

- It appears in no list: it connects with `nilo chat:connect whatsapp`. It has only been tested with a fake server, built
  from Meta's documentation; the live check with a real number is still missing. Do not offer it: if they ask for it,
  tell them this first.
- It requires a Meta business account, a number just for Nilo and an `https` address of the owner's that reaches
  `http://127.0.0.1:4791/whatsapp`, because Meta notifies instead of waiting to be asked. Nilo only handles notices
  signed with its application's secret.
- Meta allows writing for 24 hours from the owner's last message; after that, what is pending waits until they speak,
  and `nilo chat:status` says so. There are no threads: one active conversation and `/new`. Images up to 5 MB.
- Meta's terms restrict general-purpose AI assistants, and Meta decides: it can cut it off.

## If they lose the phone

`nilo chat:disconnect`, on the computer: Nilo stops obeying that chat at once, even without a network, and revokes its
access if the channel allows it (a Telegram bot's key is revoked in @BotFather, with `/revoke`). Then sign out the
phone's session from the chat app's settings.

## Adding a channel

A channel is a file, `src/chat/channel-NAME.mjs`, and its line in `CHANNELS` (`src/chat/channels.mjs`, which explains
each field). Nothing else is touched: connecting, help, tab completion, status and the contract test come from what it
declares. Who is in charge, the commands, permissions, message splitting, retries and secret removal are already done.

```js
export const example = Object.freeze({
  id: "example",
  name: "Example",
  intro: ["Create a key in Example's settings."],
  fields: [{ key: "token", label: "Key", secret: true, problem: (value) => (/^\w{20,}$/.test(value) ? null : "a piece is missing") }],
  capabilities: { inbound: "poll", threads: false, buttons: 0, edit: false, reactions: false, images: false, max_text: 4000, every_ms: 1000, window_hours: null },
  check: async ({ data }) => ({ identity: (await call(data, "me")).name }),
  receive: async ({ data, cursor, signal }) => {
    const { messages, last } = await call(data, "messages", { after: cursor, wait: 25 }, signal);
    return { cursor: last, events: messages.map((message) => ({ key: message.id, at: message.date, chat: message.room, direct: message.members === 2,
      sender: { id: message.from.id, name: message.from.name }, text: message.text, foreign: Boolean(message.forwarded) })) };
  },
  send: async ({ data, to, text }) => ({ id: (await call(data, "send", { room: to.chat, text })).id }),
  revoke: async ({ data }) => { await call(data, "revoke"); },
});
```

- `receive` waits until there is something and respects `signal`. The cursor is saved after handling what was received.
- The `sender` id is the one the server gives that account, never its name. `direct` is false if someone else reads
  there.
- An error carries `retryAfterMs` if the server asks to wait, `permanent` if repeating it is useless and `gone` if the
  thread no longer exists. It never carries the key, nor the address if the key is in it.
- What the channel cannot do is not imitated: declare it `false` and the common layer makes up for it.
- A channel that receives requests, instead of asking, declares `inbound: "push"` and, in place of `receive`, `door`:
  what to do with each of those arriving at `127.0.0.1:data.port`. It checks whose it is and calls `arrive(events)`; if
  it fails, it does not count it as received. The owner sets the outside address, and `needs` says so before connecting.
- The test is one more line in `test/chat-channels.test.mjs`, with a fake server that imitates its API.
