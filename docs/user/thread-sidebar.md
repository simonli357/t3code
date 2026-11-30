# Working with threads

Use a new thread for a separate task. Choose **New worktree** when its code changes
need a separate branch and working directory.

## Start a thread

On web and desktop, a new thread keeps the current project and carries your model
and mode selections, unless the destination project has its own model default.
Its branch and workspace mode come from your configured defaults. To continue in
an existing worktree, use **New thread in this worktree** from the branch toolbar.

When you change a new thread's project, T3 Code stays in the current environment
if that project exists there. Otherwise it selects an environment that has it.

### Start without a project

A thread does not need a project. To start one without a project, click **or
start without a project** under a new thread's heading, pick **No project** from
the project menu in that heading or from **New thread in...** in the command
palette, or press `mod+alt+n`. On mobile, pick **No project** from the project
list. To move a draft into a project, pick the project in the heading.

Each thread without a project works in its own folder under `~/.t3/scratch` (the
`scratch` folder of your T3 data directory), named after its date, the first words
of its first message, and a short id, like
`2026-09-25-convert-these-pngs-to-webp-a1b2c3d4`. Deleting a thread keeps its
folder, so the files the agent wrote stay until you delete them. Branch, worktree, and diff controls stay hidden because
these folders are not Git repositories. This is unavailable when the data
directory itself sits inside a Git checkout.

### Start in the background

In a desktop browser or the desktop app, press `Cmd+Enter` on macOS or `Ctrl+Enter`
on Windows and Linux to start a new thread and immediately open another draft. The
next draft keeps the workspace mode and base branch you selected. With **New
worktree**, each background submission creates its own worktree.

To send the same prompt to several models on web or desktop, **Shift-click** models
in a new thread's model picker to add or remove them. A regular click returns to a
single model. Choose a base branch and send. Each selection starts a separate thread
and worktree while you stay in the new thread composer. This requires a Git project.

## Fork a conversation

On web and desktop, open a thread's menu and choose **Fork conversation**.
For Codex and Claude, this creates and opens a separate conversation named
**(fork)** with the history through the latest completed turn. Wait for a running
turn to finish first. The fork keeps the original account, model, and permission
mode; future messages in either conversation do not change the other.

Both conversations use the same working folder and files. A conversation fork
does not create a Git branch or worktree. Earlier tool activity cards and
checkpoint diffs stay in the original thread; the agent retains its native
conversation context. Delete the fork from its menu when you no longer need it.

## Manage forked workers

In this custom build, an agent running in T3 can create and manage workers through
T3's worker tools. Ask it to follow your project's worker skill and specify the
account and model. The skill selects the prepared base and reasoning settings.
Each worker inherits its base conversation and reports to the agent that created it.

The master can read new output and send corrections to the same worker. Follow-ups
queue while the worker is busy. Each accepted assignment starts a communication
window, with a full window when queued work starts. During it, only an explicit
report that the entire assignment is done can reach the master. Questions and
blockers, including requests for user action, are refused without being queued.
Runtime notices wait and are discarded if they are no longer relevant. Original
errors and approval requests remain visible in the worker's conversation.

Set the communication window under **Worker automation** in **Settings → General** on web/desktop, or
**Settings → Server controls → Agent behavior** on mobile. The window is in minutes
(default **15**; **0** disables). The worker's execution computer
controls it. Changes recalculate existing windows immediately without a restart
or reload. All-computer scope edits the selected connected computers. The master
can always inspect the worker and send new instructions, which restart the window.
Ownership, queued assignments, read positions, and the window anchor survive a
server restart. A completed turn alone does not mean the assignment is done:
workers also end turns while they wait. When a turn ends without a report and nothing
is queued or running for the worker, T3 reminds it once per assignment to report. If
a later turn also ends without one and no background work is known, the master is
told once, with the start of the worker's last message.

The same settings include an advisory active-agent cap (default **6** per computer).
Computer recommendations prefer hosts below their cap; the cap never prevents a start.
Automatic account switching is on by default for managed workers: after a provider usage
limit, T3 chooses another account with quota headroom, preferring the same provider family,
and retries the failed prompt once. A cross-family switch carries conversation context
through a handoff. Masters do not switch automatically. Turn the setting off on the
worker's execution computer to retain manual account selection.

Ask the master to pause worker reports or cancel a queued assignment when needed.
Use the worker thread's **Stop** control to stop running work. Earlier standalone
forks are not automatically assigned to a master. Automatic reports require the
master to run inside T3.

A report or a message from another session shows who sent it, the time (Toronto),
and the sender's own one or two sentences. A blocked report is labeled with who must
act, and a worker's permission or input request shows what it asks. Choose **Show
details** to read everything the agent received, including identifiers and
instructions; older reports and messages show the same way.

A master's workers sit under it in the sidebar, collapsed by default. Select the
**workers** row under a master to open or close its group; T3 remembers your
choice for each master and never opens a group because workers arrived or changed
status. The row shows how many workers need attention, are running, or are offline
or unknown, so a closed group still tells you when something needs you. A worker you
settle moves to the Settled shelf like any other settled thread and stops counting
toward its master's workers; resuming it returns it to the group. Settling a master
settles its workers too, including those on linked computers; a worker with a running
turn keeps working, and settling the master again once it finishes settles it. A master with no
active workers shows no workers row. The conversation you have open always stays
visible, and search lists matching workers on their own, each naming its master and
computer.

## Pin and reorder threads

Pin a thread from its menu to keep it above your active work.

On web and desktop, unpinning, settling, snoozing, and archiving a thread each show
a notification with **Undo** for five seconds. Undo restores the thread's previous
state, including its pinned position, and reopens an archived thread you were
viewing. `mod+z` triggers the most recent Undo when no text field is focused; see
[Keybindings](./keybindings.md#commands-with-special-behavior).

On web and desktop, you can also drag files from your computer onto any thread row:
the thread opens and the files are attached in its composer, ready for
your next message. The same per-message file limits apply as when attaching
files directly; see [Attach files](./composer.md#attach-files).

On web and desktop, pinning or unpinning a thread keeps the sidebar at your current
scroll position instead of following the thread to its new place in the list.

Pinning does not prevent automatic settlement. Settling a thread removes its pin.

On web and desktop, drag a thread between sections to change its state. Drag a thread up into
the pinned section to pin it at the spot you drop it; drag a pinned thread down into the active
list to unpin it. Dragging a thread onto the **Settled** header settles it, and dragging a settled
thread into the active list un-settles it. A snoozed thread can be dragged out of the snoozed
shelf, which wakes it, but threads cannot be dragged into the shelf because snoozing needs a wake
time. Dragging a pinned thread out of the pinned section does not ask for unpin confirmation.
Pinned and active boundary labels appear only while dragging, without moving the rows. The
other rows slide aside to show where the thread will land. When you cross into another section,
the dragged thread shows the action the drop performs, with its icon: **Pin**, **Unpin**,
**Settle**, **Un-settle**, or **Wake**. Its status and hover actions hide during the drag. A pinned
thread keeps its pin only while it stays in the pinned section; once it leaves, the badge takes
over. Reordering within the same section shows no badge. When there are no pins, drag to the top
edge to pin a thread. Section labels stay readable for the whole drag, and the section the
thread is over takes the accent color. Section labels also
identify empty sections and a collapsed settled shelf.

Drag within the pinned or active section to change its order. Other rows slide aside to show the
spot where the thread will land. Drops into either section keep the position you choose. On
mobile, open a thread's menu and choose **Arrange threads**. Drag a handle within or between
**Pinned** and **Active** to reorder, pin, or unpin. Drop onto the **Settled** divider to
settle a thread. The dragged card shows the action before you release it. Expand **Snoozed**
or **Settled** to drag a parked thread back into either live section. Each drop saves; **Done** returns to the thread list.
**Move up** and **Move down** are also available in the thread menu. The server
saves the order, so it survives a refresh and appears on your other connected devices.

On web and desktop, the list also animates section changes made with thread actions such as
**Pin**, **Settle**, and **Snooze**. These transitions respect your system's reduced-motion
preference. While dragging, rows follow the insertion gap without replaying a second transition
after the drop.

New threads appear above the active threads you have arranged. Settling clears a thread's active
position, so using **Un-settle** returns it to the top. Pinning and snoozing preserve its active
position until you move it again. Thread activity does not change the order. The settled shelf
continues to use settlement time.

If dragging is unavailable for one environment, update the T3 Code server running in that
environment. Pinned and active reordering require server support. Threads from older servers keep
their default order until the server is updated.

### Fold working threads (beta)

On web and desktop, turn on **Settings → General → Working section (beta)** to move threads that
are working or monitoring into a collapsed **Working** section at the bottom of the sidebar. A
thread returns to the top of the active list when it finishes, fails, or needs an approval or
answer. Pinned threads stay in the pinned section.

While this is on, the active list is ordered by when each thread last came back to you, so you
cannot drag to reorder it. Your saved order returns when you turn it off.

## Settle finished work

Choose **Settle thread** from its menu to move finished work out of the active list
without deleting the conversation. **Un-settle thread** restores it to active work
and prevents automatic settlement until new activity resumes the usual rules.
Manually settling an idle thread dismisses unanswered async questions without
sending an answer or restarting the agent. Settling also closes the thread's
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open.

By default, environments settle inactive threads after three days and settle
threads whose pull request merged. A closed pull request can also settle an idle
thread. Work in progress, pending questions or approvals, and live background work
prevent automatic settlement. An open pull request does not prevent inactivity
settlement, but an old closed or merged pull request does not settle work you
resumed after it closed.

To keep one thread out of the settled shelf no matter how long it sits idle, open its menu,
choose **Auto-settle behavior**, and pick **Disabled**. The current option is checked. Pick
**Enabled** to return to the usual rules. Manual settle, snooze, and archive still work while it
is disabled.

Change these rules in **Settings → General** on web and desktop, or **Settings → Thread behavior** on mobile.
They continue to run when your apps are closed. On web and desktop, choose an environment at the
top to change only its rules, or **All environments** to update connected environments together.
Mixed values show where the selected environments disagree. Mobile applies these
rules to connected environments that support shared settings. Offline environments
and older servers keep their previous values. Changing a rule does not reopen
already settled threads.

### Purge old settled threads

Settled threads keep their full history and agent transcripts on disk. To free that space, run
`t3 threads purge-settled --days 30` on the machine that runs the environment while it is running. It
lists the threads settled for more than 30 days that it would remove, with their Claude and Codex
session transcripts, and the threads it keeps with the reason, such as a worker that is still
active or a pinned thread. Add `--yes` to remove them for good. Agents can run the same purge with
the `t3_purge_settled_threads` tool, which also only reports unless told otherwise.

A purge cannot be undone. Worktrees stay on disk, and the database file keeps its size: the freed
space is reused for new work.

## Link a pull request

The server finds the PR for each unsettled thread's saved branch, even when your
apps are closed. Settled threads keep their saved links. Update the server if
automatic branch links do not appear.

On web and desktop, right-click a pull request link in a thread and choose
**Link to thread** to select a different PR. Use **Unlink from thread** on the
same link to return to the branch PR, if one exists.
The linked pull request participates in automatic settlement.

## Find and reference work

On web and desktop, open the command palette with `Cmd/Ctrl+K` to search threads
across connected environments. Message search starts after two characters and
includes your messages and final agent responses.

Use **Settings → Keybindings** to find or customize shortcuts for searching files
and copying a thread reference. A copied reference uses the thread's pull request
link when available, otherwise its thread ID. See [keybindings](./keybindings.md)
for custom configuration.

## Inspect agent work

On web and desktop, use **Agents** to follow work delegated to subagents.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

## Snooze until later

Choose **Snooze → Custom…** from a thread's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. On web and desktop, you can also snooze
several selected threads together. Choose **Wake thread** to bring a thread back early.

## Reuse a Base session

Set its initialization prompt in **Settings → Projects → Base session prompt**.
The default is “Understand project”. Saving changes the next initialization or
refresh; it does not send a message to existing Base sessions.

Open a session's role label, then choose **Use as Base** in Session organization.
Base sessions keep their Master or Worker relationships and appear under **Base
sessions**, collapsed until you expand it. Settled bases follow your normal
Settled rule. **Remove Base designation** makes the session ordinary again.

Sending a task to a Base opens an independent fork with its conversation,
provider account, model and permission settings. The original stays unchanged.
Native forks currently support Codex and Claude; other providers report that
forking is unsupported. A failed or unconfirmed submission keeps your draft;
retry the same message to check the same fork. **Check previous task** in Session
organization also checks the saved request, including its original attachments.
If delivery succeeds but opening the session fails, retry opens the confirmed
session without sending again. The same recovery applies to creating or initializing a Base.
After checking that fork, **Discard saved requests** allows a new task or initialization request.

In Session organization, edit and save the project's base initialization prompt.
The default is **Understand project**. Saving or resetting it sends nothing.
Use **Initialize / refresh Base** to intentionally send the saved prompt to the
Base itself, or **Create and initialize new Base** to start one with the current
session's provider settings. Wait for initialization to finish before sending
a task. Configured workflow bases are offered for explicit adoption; opening one
and choosing **Use as Base** preserves its existing conversation.
