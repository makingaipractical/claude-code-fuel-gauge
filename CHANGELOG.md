# Change Log

All notable changes to Brain Drain for Claude Code (called Claude Code Fuel Gauge up to v0.9.1).

## v0.11.3 — 2026-12-07

- Fixed: with both the status line bridge and the Brain Drain mod writing for a session, the status bar could show it in green, far from full, while Claude Code counted it close to compacting. On a 1M model, a session that Claude Code put at 81% of its compaction window could read 33%, in green. It happened when the mod reported a compaction window as large as the model's, or none, while Claude Code's own status-line percentage (2.1.336 and later) was clearly the larger figure: the status bar took the mod's figure. The status bar now leads with Claude Code's figure there, as it does without the mod. When the mod names no compaction window for a session, the status bar no longer puts the mod's figures in place of the bridge's.
- The README names the reading over 100% (the share of a compaction window the session is past, shown as it comes, in red), and says the usage limits appear for Pro, Max and Ultra subscribers, as Claude Code's status line documentation now does.
- The `fuel-gauge.systemOverhead` setting's text says when a value still takes effect: when Claude Code sends token counts without a percentage. It no longer says that the status line's percentage is reported only from Claude Code 2.1.336, and the README's v0.9.0 note points on to what Claude Code 2.1.336 changed.
- The tools that build and publish the extension are updated (@vscode/vsce 4.1.1, ovsx 1.4.0, @types/node 26.6.11). They run only when the package is made and published, so nothing in the installed extension changes with them.

## v0.11.2 — 2026-12-07

- Ready for Claude Code 2.1.336, where the status line's `used_percentage` counts against the auto-compact window instead of the model's full window. The bridge now works the context figure out itself from the tokens in the window (`total_input_tokens / context_window_size`), so `used_percentage` in its session files stays the share of the model's window on every Claude Code version. On 2.1.336 and later, Claude Code's own figure is written beside it as `compaction_used_percentage`. The check that flags an impossible reading now tests the full-window figure. On 2.1.336 the old bridge would have flagged a session whose share of the auto-compact window read over 100% as an impossible window when nothing was wrong. Before Claude Code 2.1.132, `total_input_tokens` counted the whole session, so for those versions the bridge passes Claude Code's figure through as before. If you already run Claude Code 2.1.336 or later without the mod, `used_percentage` in the session file goes back on upgrade to the share of the model's whole window it was before 2.1.336. The status bar goes on showing Claude Code's figure wherever that is clearly the larger of the two (see the entry on sessions without the mod, below).
- The hover names the window the context figure is a share of: `Context 19% of the model's 1M window`. Claude Code's `/context` and the Claude desktop app's Context panel measure the same tokens against a smaller compaction window, so they can show a larger share at the same moment (on 2 December 2026, `48% used, 191.3K / 400K` beside Brain Drain's 19%). This entry changes the hover's wording only; the next two say when the status bar's figure follows the smaller window.
- When the Brain Drain mod reports that a session compacts before the model's window is full, the gauge measures against the window it compacts against. On 2 December 2026 a Claude desktop app session on a 1M model compacted against a 400K window. The status bar shows the share of that window and turns yellow and red by it, so the colours now come before the compaction. The hover gives both figures: `Context 48% of its 400K compaction window · 19% of the model's 1M window`. When `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` brings the compaction forward, the hover names that point instead: `61% of the 490K where this session compacts`. Claude Code's status line does not report the compaction window. So for a session the bridge draws, Brain Drain takes the window from the mod's copy of the same session. Without the mod, see the next entry.
- Without the Brain Drain mod, the gauge follows the window a session compacts against too, from Claude Code 2.1.336. The bridge keeps the percentage Claude Code's status line reports beside its own full-window figure (first entry). When Claude Code's is clearly the larger (by a point and a half or more), the session compacts before the model's window is full, so the status bar shows that figure and turns yellow and red by it. On a 1M model that compacts at 400K, a session holding 325,000 tokens reads 81%, in red; by the full-window share alone it would read 33%, in green, until it compacted. The hover gives both figures, `Context 81% of its compaction window · 33% of the model's 1M window`, and names no size, because the status line does not report one. Where the two figures agree (auto-compact off, or a compaction window as large as the model's), the status bar shows the share of the model's window. Right after `/compact`, while the reading is paused, the bar keeps the figure it led with. With the mod, the window comes from the mod and the hover names its size.
- Show Diagnostics no longer contradicts itself after a mod session ends in the window. It used to say the mod had written a session file in the last 36 hours, one line below the line saying it had not. The status line row now goes by the mod's session files and the time the mod was last noted. It also explains the slot after a cancelled **Connect Status Line**, and after the mod first writes during the day that follows **Install the mod**. Where the mod does not run for a project, **Connect Status Line** connects the bridge.
- A session started with `BRAIN_DRAIN_TOKEN_LAUNCH=1` in its environment, the mark for a launch on a long-lived token, now names no account in its session file: `account_uuid` and `account_email` are `null` and `account_source` reads `token-launch`. Such a session does not use its configuration folder's sign-in, so that folder's account was the wrong one to name. A `claude` started from its terminal inherits the account variables but runs on the folder's sign-in, and the bridge cannot tell the two apart, so it no longer names the parent's account either. Before, the file could name an account the session was not using. The Brain Drain mod, which can see the token, still names the token session's account in its own file.

## v0.11.1 — 2026-11-23

- Once Brain Drain has seen the mod feeding the gauge in place of the status line, it no longer takes Claude Code's status line on its own when no session file of the mod's is left. Before, a VS Code start with no recent mod file connected an empty slot to the bridge, or asked to replace your own status line. Brain Drain deletes a session's file when the session ends, so this could happen minutes after a mod session, not only after a weekend away. Brain Drain now notes the mod whenever it shows one of its sessions, and just before it deletes the file of a session that ended. After **Not now** on the replace question, the message now names only **Connect Status Line** to change your mind. Show Diagnostics says why the slot is left alone and when the mod was last noted; **Connect Status Line** connects the bridge if you removed the mod.

## v0.11.0 — 2026-11-22

- Before Brain Drain takes Claude Code's status line, it now offers once to install the Brain Drain mod instead, which feeds the gauge and leaves your status line alone. Asked only where Claude Code 2.1.327 or newer answers `claude --version` (the version the mod 0.4.0 was tested with), and never when the mod already writes or when you run Connect Status Line. **Install the mod** opens a terminal named Brain Drain that runs the two `claude plugin` commands where you can see them, and Brain Drain writes nothing to `~/.claude/settings.json` for a day (Claude Code's plugin commands record the mod there themselves); if the mod has not written by then, Brain Drain asks for the status line as before. **Use the status line** is the old path and is not asked again. Closing the message asks again next time. Not offered on Windows.
- Each session file the bridge writes names the account its 5-hour and weekly figures belong to: `account_uuid`, `account_email` and `account_source`. They come from the variables a host such as the Claude desktop app hands the session (`session`), else from the account named in the configuration folder's `.claude.json` (`folder`; its identity only, never the login). They are `null` when the account is not certain, and after a `/login` to another account on the same folder `account_source` reads `changed` for the rest of that session. Anything that reads several sessions' files no longer has to guess whose figures they are. The Brain Drain mod writes the same fields.

## v0.10.2 — 2026-11-12

- The cache countdown keeps a colour of its own. It used to take the context gauge's colour while time was comfortable, so a cache with 57 minutes left turned yellow as soon as the context passed your warning threshold. It is now green until its own steps: for the one-hour cache yellow from 25 minutes left and red from 5; for the five-minute cache yellow under a minute and red under 15 seconds, as before. `expired` stays red. `fuel-gauge.cacheWarningSeconds` still sets only the beep.
- With several VS Code windows open, a Claude Code session one window saw end is no longer forgotten when another window records an end of its own. Up to now the later window's list replaced the shared one, and the ended session's leftover mod copy could show the gauge again for up to 36 hours.
- You can put your own text in Claude Code's status line while the bridge holds it. Make an executable file at `~/.claude/fuel-gauge/status-line`: the bridge runs it on each update, after writing the session file, with the same JSON on stdin, and shows what it prints. It survives extension updates, which rewrite the bridge itself. It is skipped if it is not yours, if others can write to it, if it fails, or if it takes over 2 seconds. Without it the bridge prints nothing, as before.
- A reading over an hour old now says in its hover when it was last updated, and that a session in the chat panel of Anthropic's Claude Code extension writes nothing the gauge reads. Up to now the gauge only went grey, and nothing said why it could differ from the panel.

## v0.10.1 — 2026-11-03

- When Claude Code sends a weekly limit but no 5-hour one, the 5-hour item now reads `5h –` instead of disappearing, and its hover says your plan reports no 5-hour limit right now. Up to now a missing figure looked like a broken gauge. With neither figure (API-key sessions, or before the first response) both items stay hidden, and `fuel-gauge.showUsage: false` still hides them.

## v0.10.0 — 2026-11-02

- The status bar takes the look of the Brain Drain mod: `🧠 34%` `◷ 59:59` `5h 12% ↻22:40` `wk 25%` `opus·x-high`. The context gauge opens with 🧠 instead of the Claude and dashboard icons, and the cache countdown with ◷. The 5-hour and weekly limits are now always in the bar, each as its own item with its own colour: none below 70% used, yellow from 70%, red from 90%. The 5-hour item shows its reset time while it lies ahead. They replace the numberless alert dot. If you had hidden the alert dot, the 5-hour limit stays hidden: it takes over the dot's entry in the status bar's right-click menu. The weekly limit is a new entry there and shows until you hide it. `fuel-gauge.showUsage: false` still hides both.
- With the Brain Drain mod installed, the gauge also reads the mod's copy of a session. While the bridge is your status line the mod writes its copy to `~/.claude/fuel-gauge-mod/`, a folder the gauge used to ignore. It now draws the mod's copy for a session the bridge wrote no file for; where both wrote, the bridge's file still counts.
- In a multi-root workspace, a session started in any of its folders now shows the gauge. Up to now only the first folder counted.
- Show Diagnostics has a new line, "Brain Drain mod". It names the newest session file the mod wrote in the last 36 hours and its age, or says there is none.
- Show Diagnostics now says what the mod means for the status line: that Brain Drain left it alone and Connect Status Line takes it, or, when the bridge holds it and the mod is writing, that Restore Previous Status Line gives your own back.
- Show Diagnostics now reads managed settings on Linux and WSL (`/etc/claude-code/`), and on every platform reads the `.json` files in `managed-settings.d/`. A policy file there that switches hooks off is now named.
- A bridge you edited by hand is no longer replaced without a copy when `context-bridge.sh.fuel-gauge.orig` is already there. The first copy stays as it is, and a later, different edit is copied to `context-bridge.sh.fuel-gauge.orig.latest`, which holds the most recent one.
- The package is smaller: it leaves out a screenshot the README does not show.
- When the session transcript gives no cache lifetime, the bridge now takes it from the status line's own `prompt_cache` field before falling back on older guesses. The transcript still decides when both are there.

## v0.9.3 — 2026-10-15

- The gauge no longer freezes on its last reading when Brain Drain cannot read its session folder. It used to hide for a second and then draw the old number again, so a gauge that had stopped updating looked healthy.
- When Claude Code sends no percentage of its own, the fallback no longer counts output tokens. It now adds up input, cache creation and cache reads, as Claude Code's own figure does, so it no longer marks a reading unreliable when the input fits in the window. The hover on an unreliable reading names the check that actually fired.
- After **Restore Previous Status Line**, the readouts go dark as the dialog says they will, instead of showing the bridge's last reading for up to 36 hours. A reading written after the restore still shows.
- **Show Diagnostics** names `disableAllHooks` or `allowManagedHooksOnly` when either is set, and the settings file that sets it. Either one turns a custom status line off. It reads the managed settings file on macOS and Windows only, and not a `managed-settings.d/` folder beside it; policies set by device management or by a server are not files. So a clean line here does not rule a policy out.
- When the gauge is hidden because the folder's own `.claude/settings.json` or `.claude/settings.local.json` sets a status line, **Show Diagnostics** says so on its no-session line and names the file. Claude Code runs a project's status line instead of the one in `~/.claude`. Brain Drain still writes nothing to project settings.
- When VS Code's environment sets `CLAUDE_CONFIG_DIR`, **Show Diagnostics** names it and says whether that folder's `settings.json` runs Brain Drain's bridge. Claude Code sessions that use another config folder never run the status line wired in `~/.claude/settings.json`.
- **Show Diagnostics** reuses one entry in the Output panel instead of adding a new one each time it runs.
- Upgrading no longer copies Brain Drain's own previous bridge aside as `context-bridge.sh.fuel-gauge.orig`. A bridge you edited by hand is still copied there before it is replaced, unless an earlier copy is already there. Bridges installed before this version carry no mark of being ours, so on a machine with no copy yet, this upgrade makes one a last time.
- The bridge starts Python once per update instead of twice, and refuses a session id that is not a plain file name.
- With the Brain Drain mod: the bridge leaves alone a session file the mod wrote in the last 30 seconds, and takes it back once the mod has moved out after **Connect Status Line**, so that session's gauge keeps updating. The extension also does not ask for Claude Code's status line while the mod has written a session file in the last 36 hours. **Connect Status Line** still takes it when you ask.
- Documentation: the README says who Brain Drain is for and how the project is maintained, and the review request has a line of its own, linking both registries. A pull request template for contributors. SUPPORT.md and the bug template now name the command as it appears in the Command Palette, **Brain Drain: Show Diagnostics**.

## v0.9.2 — 2026-10-11

- Renamed from Claude Code Fuel Gauge to **Brain Drain for Claude Code**. Only the name you read changes: the extension id stays `makingaipractical.claude-code-fuel-gauge`, so this arrives as an ordinary update. Your `fuel-gauge.*` settings, the status bar items you have hidden, and the bridge's `~/.claude/fuel-gauge/` folder all carry over untouched. Commands now appear in the Command Palette as **Brain Drain: Show Diagnostics**, **Brain Drain: Connect Status Line** and **Brain Drain: Restore Previous Status Line**.
- When Claude Code reports a context window smaller than the tokens already in the session, the percentage is shown uncoloured with a warning glyph and a hover saying the window it reported cannot be true ([claude-code#63447](https://github.com/anthropics/claude-code/issues/63447)). The number is left exactly as Claude Code gave it: Anthropic's own indicator clamps an impossible reading to 100%, Brain Drain flags it, because a confident wrong number is worse than a visibly unreliable one.
- A fifth status bar item says **wrong folder**, in red, when Claude is started from a terminal in this window in a folder the window does not have open. A start in a subfolder, or in any root of a multi-root workspace, is ordinary and says nothing. Nothing is changed for you: the item reads and warns.
- Security: the status line bridge now starts Python with `-I`. Claude Code runs the bridge from your project folder, and Python looked there first for the modules it imports, so a file named `json.py` in a project you opened (a cloned repository, say) ran on every status line update. With `-I`, Python ignores that folder.
- The extension manifest now declares its licence, MIT, matching the LICENSE file in the repository.
- Development tools updated: `@vscode/vsce` 3.9.2 → 4.0.0 and `@types/node` 20 → 26. These are build-time only; the extension still has no runtime dependencies.

## v0.9.1 — 2026-08-31

- The cache countdown now reads your plan's cache lifetime (5 minutes or 1 hour) from Claude Code's own session record instead of inferring it from token behaviour. The reading is exact and corrects itself on the next update; `fuel-gauge.cacheTTL` still overrides it. This ends the false `expired` some sessions saw.
- After `/compact`, the gauge holds its last reading as `~42%`, uncoloured, instead of showing a green 0% while Claude Code has no number yet ([claude-code#86785](https://github.com/anthropics/claude-code/issues/86785)).
- Each of the four status bar items can be hidden on its own from the status bar's right-click menu, and VS Code remembers the choice.
- The cache hover names the clock time the cache expires ("expires at 01:22 PM") instead of a second countdown that read like it disagreed with the bar.
- The gauge hides itself in windows with no matching Claude Code session, instead of showing 0%. **Show Diagnostics** names the folder the window has open and the sessions Fuel Gauge can see.

## v0.9.0 — 2026-08-31

- The context percentage is now exactly the one Claude Code reports — the same number `/context` gives you. Earlier versions applied a correction that read a few points too high, so the percentage drops a little on upgrade; nothing about your session changed. `fuel-gauge.systemOverhead` is deprecated and safe to delete; it applies only if Claude Code sends no percentage of its own.
- Fuel Gauge now asks before taking Claude Code's status line slot, saves the previous command, and adds **Restore Previous Status Line**, **Show Diagnostics** and the `fuel-gauge.manageStatusLine` setting. It no longer rewrites a `settings.json` it cannot parse, preserves other keys in the `statusLine` object, and copies a hand-edited bridge script aside before replacing it.

## v0.8.1 — 2026-08-19

Documentation only. Restores the Marketplace badges at the top of this page: shields.io retired its Visual Studio Marketplace badge service in April 2026, so they had been rendering as "retired". No code changes from v0.8.0.

## v0.8.0 — 2026-07-10

Two new readouts. A **model·effort indicator** (`opus·x-high`, colored by effort, gold at `max`) so you always know which brain each session is running — and can dial effort down when it's overkill. And a **usage meter**: your session (5-hour) and weekly limits in the hover tooltip with reset times, plus an alert dot that lights up in the bar (yellow ≥70%, red ≥90%) when you're running hot. Both ride the same local statusline feed — no network calls. `fuel-gauge.effortStyle` and `fuel-gauge.showUsage` control them.

## v0.6.3 — 2026-05-18

Persists the detected cache TTL to `~/.claude/fuel-gauge/account_ttl.json` so new sessions inherit the 1h (or 5m) value without re-detecting each time.

## v0.6.2 — 2026-05-18

Optional audio warning: when the cache countdown drops below `fuel-gauge.cacheWarningSeconds` (default off), Fuel Gauge plays 3 short beeps. macOS only. Fires once per cache cycle, not on every tick.

## v0.6.1 — 2026-05-18

Adds a prompt-cache countdown in a second status bar item. Shows time until cache expiry in `M:SS`, color-coded for urgency (yellow under 60s, red under 15s). Auto-detects 5-minute vs 1-hour TTL from observed cache behavior; the `fuel-gauge.cacheTTL` setting overrides detection.

## v0.5.0 — 2026-04-14

Renamed from BrainDrain CC to Claude Code Fuel Gauge. New dashboard gauge icon, new screenshots, improved Marketplace discoverability.

Previously released as BrainDrain CC (v0.1.0–v0.4.4).
