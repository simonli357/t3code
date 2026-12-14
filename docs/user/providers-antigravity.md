# Antigravity

T3 Code runs Google's Antigravity CLI (`agy acp`) on your selected environment.
Each T3 Code Antigravity instance has its own sign-in, separate from the Antigravity
IDE or your own `agy` sign-in. Google controls which models and account access are
available.

## Set up Antigravity

On web or desktop, open **Settings > Providers**, choose the environment that runs
your project, and enable Antigravity. If that environment has the Antigravity CLI
1.5.1 or later on `PATH`, T3 Code uses it; otherwise install the runtime there.
Then choose **Sign in with Google**, open the link, and sign in. Google shows a code
on an Antigravity page: paste it into the field in T3 Code and choose **Continue**.
This works from any device. Wait for T3 Code to confirm account access and load
models before starting a thread. Provider setup is not available in the mobile app.

The code is a temporary sign-in credential. Paste it only into the setup field of
the client where you started sign-in. If the link expires, retry sign-in and use the
new link.

Installation continues if you leave settings or reconnect. Setup requires
permission to operate the environment; update an older server if it does not offer
Antigravity setup.

### Other sign-in methods

Choose **Sign-in method** in the Antigravity provider settings:

| Method                     | Credentials                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| Google account             | Personal Google sign-in in the browser                                                       |
| Gemini Enterprise          | Browser sign-in, GCP project, and GCP location                                               |
| Gemini API key             | API key; choose Connect without a browser                                                    |
| Agent Platform / Vertex AI | API key, or GCP project and location with Application Default Credentials on the environment |

The Antigravity API key field is stored in plain text in settings on the
environment. The agent uses the method and credentials selected for this instance;
ambient `GEMINI_API_KEY` and Google credential variables do not override them.
Changing the method stops the instance's sessions. Sign out before replacing an
account.

## Runtime installation

Managed installation downloads a pinned release of Google's CLI for macOS, Linux
x64 or ARM64, and Windows x64 or ARM64. Allow about 1 GB of free disk space.

### Use your own installation

[Install the Antigravity CLI][install] on the environment. With **Binary path**
blank, T3 Code uses the managed runtime if one is installed, and otherwise `agy`
on `PATH`. Set **Binary path** to use a specific executable. T3 Code needs version
1.5.1 or later and turns off the CLI's self-update for the processes it starts;
update your own installation with `agy update`.

## Models and threads

The model list comes from your Antigravity account, such as Gemini 4 Neon, Gemini 4
Carbon, the Orchestrators, and Claude models. Models with thinking levels show a
**Thinking** option in the model picker. A resumed thread keeps its selected model.
If access to that model ends, select another available model before continuing.
Threads started with Antigravity runtimes before the CLI cannot be resumed; start a
new thread.

Use Antigravity's native `/plan` command for planning. T3 Code's separate Plan mode
is unavailable. Tool approvals follow [Permission modes](./permission-modes.md); in
**Full access**, T3 Code approves the CLI's tool requests. Questions with fixed
choices still need one of the offered answers, even in **Full access**.

T3 Code keeps conversation history and file diffs, but Antigravity cannot rewind
its conversation. Reverting a thread or editing and resubmitting an earlier turn
is unavailable. Continue with a follow-up message or start a new thread.

### Skills and attachments

Put project skills in `.agents/skills`. T3 Code also reads `.gemini/skills` and the
legacy `.agent/skills` directory. Among these project locations, the first copy
wins in this order: `.gemini/skills`, `.agents/skills`, `.agent/skills`. See
[commands and skills](./composer.md#commands-and-skills) for invoking them.

Skills for every project go in `~/.gemini/config/skills` or
`~/.gemini/antigravity-cli/skills`. Antigravity does not read `~/.agents/skills`,
so a skill there only appears when the project itself is your home directory.

Antigravity accepts images, PDFs, text files, and supported audio formats directly.
Its limits are 1 MiB per text file, 10 MiB per image, 20 MiB per audio clip, and
50 MiB total native attachments per message. PDFs, text, and audio that exceed
their native limits or the remaining native budget are passed as file paths
for the agent to inspect with tools. ZIP archives and videos also use file paths.
These files do not count toward the native attachment budget or enable native video input.
Unsupported image formats are rejected. The native limits can be lower than
the general upload limit.

### Subagents

Antigravity groups subagent activity into batches. You cannot open or control
individual subagents, and an idle batch does not confirm that every child
succeeded. See [agent work](./thread-sidebar.md#inspect-agent-work) for where to
inspect activity.

## Accounts and removal

Add an Antigravity provider instance for each Google account in
**Settings > Providers** on web or desktop. Each has its own sign-in; downloaded
runtimes are shared on the environment.

| Action                    | Effect                                                            |
| ------------------------- | ----------------------------------------------------------------- |
| Disable                   | Stops the instance's sessions and keeps its Google sign-in.       |
| Sign out of Google        | Stops the instance's sessions and removes its saved Google login. |
| Remove downloaded runtime | Removes the shared installation and keeps Google credentials.     |

All three keep thread history and workspace files. Sending `/logout` by itself in
a thread signs out its instance, including stopping that instance's other sessions.
Sign out, then sign in again to replace an account.

Before removing a managed runtime, disable its instances and cancel any active
installation. Clear any explicit binary path pointing into that runtime. Removal
is refused while the runtime is in use.

## Check access and troubleshoot

A server restart keeps your Google sign-in. The provider shows the saved account
until a session, a refresh, or a sign-out reports something new. Sign-ins made with
runtimes before the CLI do not carry over: sign in again once.

To check access and reload models, use **Refresh provider status** in web or desktop
provider settings, or **Refresh models** in mobile thread settings. If asked to
sign in again, use setup on web or desktop.

If Google reports `SUBSCRIPTION_REQUIRED`, an account restriction, or a usage limit,
follow the provider's message and any retry time. See [Google's account plans][plans]
for eligibility.

[install]: https://antigravity.google/docs/install/
[plans]: https://antigravity.google/docs/plans
