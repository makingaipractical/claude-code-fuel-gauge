import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn, execFile, execFileSync } from 'child_process';
import { createHash } from 'crypto';

interface ContextStatus {
  cwd: string;
  project_dir: string;
  used_percentage: number;
  remaining_percentage: number;
  /** The reading is the last known one, not a current measurement — see the
   *  post-/compact case in the bridge. */
  context_unknown?: boolean;
  /** Claude Code reported a context window smaller than the tokens in it, or a
   *  percentage above 100. The number is shown as it came, uncoloured — see the
   *  bridge's plausibility check. */
  window_implausible?: boolean;
  /** Which check raised window_implausible: 'tokens', 'percent' or
   *  'exceeds_200k'. Absent in files from an older bridge or from the mod. */
  window_implausible_by?: string;
  total_input_tokens: number;
  total_output_tokens: number;
  context_window_size: number;
  model: string;
  session_id: string;
  timestamp: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  detected_ttl?: number;
  last_api_call_ts?: number;
  rate_limit_5h_pct?: number;
  rate_limit_5h_reset?: number;
  rate_limit_7d_pct?: number;
  rate_limit_7d_reset?: number;
  effort_level?: string;
  /** The window the session compacts against and the context's share of it,
   *  written by the mod (MC-9214). The bridge writes the share alone, Claude
   *  Code 2.1.336's own status-line figure, never the window (MC-9319). */
  compaction_window_size?: number;
  compaction_used_percentage?: number;
  /** 'mod' in a file the Brain Drain mod wrote; absent in the bridge's. */
  writer?: string;
  /** Where the session really compacts when CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
   *  moves it, and the context's share of that point (mod only, MC-9217). */
  compaction_threshold?: number;
  compaction_point?: number;
  compaction_point_used_percentage?: number;
  autocompact_pct_override?: number;
}

const BRIDGE_SCRIPT = `#!/bin/bash
# Brain Drain for Claude Code — Context Bridge
# Reads statusline JSON from stdin, writes to ~/.claude/fuel-gauge/{session_id}.json

BD_DIR="$HOME/.claude/fuel-gauge"
BD_LOG="$BD_DIR/bridge.log"
mkdir -p "$BD_DIR"

# One python3 start per update. It reads the payload straight from stdin, finds
# the session id itself and writes the session file atomically; a second start
# used to exist only to read session_id, and doubled the bridge's time (#4952).
# -I keeps the session's working folder off the import path: Claude Code runs
# this from the project folder, so a json.py there ran on every update (#4953).
# bridge.log also holds PermissionErrors raised while Python searched that path.
BD_DIR="$BD_DIR" BD_LOG="$BD_LOG" python3 -I -c "
import sys, json, time, os, calendar, datetime

def log(message):
    stamp = datetime.datetime.now().astimezone().isoformat(timespec='seconds')
    with open(os.environ['BD_LOG'], 'a') as f:
        print('[' + stamp + '] ' + message, file=f)

raw_payload = sys.stdin.read()

# The bridge prints nothing of its own to Claude Code's status line: the
# extension draws in VS Code and the Brain Drain mod draws in the terminal
# (MC-4957). A user who wants text there anyway puts an executable of their own
# at ~/.claude/fuel-gauge/status-line; whatever it prints becomes the status-line
# text. It lives outside this script, which the extension rewrites on every
# update, so it survives updates (MC-7719). It gets the same payload on stdin and
# the same environment, CLAUDE_CONFIG_DIR included, and runs after the session
# file is written. Any failure, a slow run (over 2 s) or a file anyone else could
# have written leaves the line empty, as without one.
def run_status_line_hook():
    import subprocess, stat
    hook = os.path.join(os.environ['BD_DIR'], 'status-line')
    try:
        st = os.stat(hook)
    except OSError:
        return
    try:
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid()
                or st.st_mode & 0o022 or not os.access(hook, os.X_OK)):
            log('status-line hook ignored: not an executable file of this user, or writable by others')
            return
        # Its own process group, so a slow hook is stopped with everything it
        # started, rather than leaving a child behind on every update.
        proc = subprocess.Popen([hook], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            out, _ = proc.communicate(raw_payload.encode('utf-8', 'replace'), timeout=2)
        except subprocess.TimeoutExpired:
            import signal
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            log('status-line hook took over 2 s and was stopped')
            return
        if proc.returncode == 0 and out:
            sys.stdout.write(out.decode('utf-8', 'replace').rstrip(chr(10)) + chr(10))
            sys.stdout.flush()
    except Exception as e:
        log('status-line hook failed: ' + type(e).__name__)

import atexit
atexit.register(run_status_line_hook)

data = json.loads(raw_payload)
session_id = data.get('session_id', '') if isinstance(data, dict) else ''
if not session_id:
    log('No session_id in input')
    sys.exit(0)
# The id becomes a file name, so it must be one: no path separators, no dot
# names (audit finding 17).
if (not isinstance(session_id, str) or os.path.basename(session_id) != session_id
        or session_id.startswith('.')):
    log('Unusable session_id in input; nothing written')
    sys.exit(0)
cw = data.get('context_window', {})
cu = cw.get('current_usage') or {}
window_raw = cw.get('context_window_size')
window_size = window_raw or 200000

# Read system overhead from config (written by VS Code extension). Only used on the
# fallback path below, when Claude Code sends no pre-computed percentage.
overhead = 0
config_path = os.path.join(os.path.expanduser('~'), '.claude', 'fuel-gauge', 'config.json')
try:
    with open(config_path) as f:
        cfg = json.load(f)
        overhead = cfg.get('systemOverhead', 0)
except Exception:
    pass
# A setting someone typed by hand can be anything at all. An explicit null used
# to reach the subtraction below and kill the bridge, so no session file was
# written and the gauge quietly stopped updating.
if isinstance(overhead, bool) or not isinstance(overhead, (int, float)):
    overhead = 0

# The tokens in the context are the fact; the percentage is worked out here.
# total_input_tokens is the tokens currently in the window (input, cache
# creation and cache reads of the newest response; current-context since
# Claude Code 2.1.132). used_percentage in this file is their share of the
# model's full window, context_window_size, as it always was.
# Up to Claude Code 2.1.335 the payload's used_percentage was that same share.
# From 2.1.336 it is the share of the auto-compact window, like /context
# (changelog 2.1.336; the statusline docs say to track the full window as
# total_input_tokens * 100 / context_window_size).
# On a 1M model compacting at 400K that reads about 2.5 times higher for the
# same tokens. So from 2.1.336 Claude Code's figure is written beside ours as
# compaction_used_percentage, the name the mod gives the same share, and the
# window it is a share of stays unnamed: the payload does not carry its size.
# With auto-compact off, Claude Code's figure is the full-window share again,
# so the two match and the compaction share says nothing new.
# The plausibility check below tests the full-window figure, because the
# compaction share passes 100 near compaction for a window that is fine
# (MC-9319). Without total_input_tokens, Claude Code's figure is passed
# through as before; with no figure at all, the fallback computes one.
inp = cu.get('input_tokens', 0) or 0
out = cu.get('output_tokens', 0) or 0
cache_create = cu.get('cache_creation_input_tokens', 0) or 0
cache_read = cu.get('cache_read_input_tokens', 0) or 0
# Claude Code's used_percentage counts input, cache creation and cache reads,
# never output (statusline docs); the fallback uses the same sum (#3070).
total_ctx = inp + cache_create + cache_read

def cc_version(v):
    # '2.1.336' -> (2, 1, 336); None when absent or unreadable.
    if not isinstance(v, str):
        return None
    try:
        return tuple(int(p) for p in v.strip().split('.')[:3])
    except ValueError:
        return None

cc_ver = cc_version(data.get('version'))
def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)
ctx_tokens = cw.get('total_input_tokens')
ctx_tokens = ctx_tokens if is_num(ctx_tokens) and ctx_tokens > 0 else 0
# Before 2.1.132 total_input_tokens counted the whole session, not the window.
tokens_are_context = cc_ver is None or cc_ver >= (2, 1, 132)
# From 2.1.336 the payload's figure is never the full-window share, so with no
# total_input_tokens the same sum from current_usage stands in before it.
if ctx_tokens == 0 and cc_ver is not None and cc_ver >= (2, 1, 336):
    ctx_tokens = total_ctx
compaction_used_pct = None

used_raw = cw.get('used_percentage')
if is_num(used_raw) and ctx_tokens > 0 and is_num(window_raw) and window_raw > 0 and tokens_are_context:
    used_pct = ctx_tokens * 100.0 / window_size
    remaining_pct = max(0.0, 100.0 - used_pct)
    check_pct = used_pct
    if cc_ver is not None and cc_ver >= (2, 1, 336):
        compaction_used_pct = float(used_raw)
elif is_num(used_raw):
    used_pct = float(used_raw)
    remaining_pct = max(0.0, 100.0 - used_pct)
    check_pct = used_pct
elif total_ctx > 0 and window_size > 0:
    # Fallback only. systemOverhead, if the user set one, is subtracted here.
    # Not clamped to 100: a figure above 100 is how the plausibility check
    # below (#3070) learns the window is wrong, and it is shown as computed.
    effective_window = max(1, window_size - overhead)
    used_pct = total_ctx * 100.0 / effective_window
    remaining_pct = max(0.0, 100.0 - used_pct)
    # The plausibility check tests this figure instead: the same tokens over
    # the window Claude Code reported, with no overhead taken off it.
    check_pct = total_ctx * 100.0 / window_size
else:
    used_pct = 0
    remaining_pct = 100
    check_pct = 0

# Use workspace.project_dir (stable launch dir) with cwd as fallback
ws = data.get('workspace', {})
project_dir = ws.get('project_dir', '') or data.get('cwd', '')

# Cache TTL detection — read previous file for prior state
bd_dir = os.environ.get('BD_DIR', '')
prev_total_in = 0
prev_detected_ttl = 0
prev_last_api_call_ts = 0
prev_used_pct = 0
prev_compaction_used_pct = None
prev_window_implausible = False
prev_window_implausible_by = None
prev_writer = None
prev_written_at = 0
prev_account = {}
if bd_dir and session_id:
    prev_file = os.path.join(bd_dir, session_id + '.json')
    try:
        with open(prev_file) as f:
            prev = json.load(f)
            prev_total_in = prev.get('total_input_tokens', 0) or 0
            prev_detected_ttl = prev.get('detected_ttl', 0) or 0
            prev_last_api_call_ts = prev.get('last_api_call_ts', 0) or 0
            prev_used_pct = prev.get('used_percentage', 0) or 0
            prev_compaction_used_pct = prev.get('compaction_used_percentage')
            prev_window_implausible = prev.get('window_implausible') is True
            prev_window_implausible_by = prev.get('window_implausible_by')
            prev_writer = prev.get('writer')
            prev_written_at = prev.get('timestamp', 0) or 0
            prev_account = {k: prev.get(k) for k in ('account_uuid', 'account_email', 'account_source')}
    except Exception:
        pass

# One writer per session (#4956; mod research, A6 item 2). The Brain Drain mod
# writes this same file when the status line is not ours; while it is still
# writing this session, two writers would race, so the bridge leaves it alone.
# Only while it is still writing (#4983): after Connect the mod moves to its own
# folder at its next turn end, and its last file here keeps the stamp. Yielding
# to that for good froze the session's gauge. So the bridge yields only to a mod
# write younger than MOD_YIELD_S. The figure is the longest the gauge can stay
# on the mod's last reading after the handover; it is two of the extension's
# default 15-second polls. During a turn the mod writes on every model request,
# which can be further apart than this (a long tool call); in such a gap the
# bridge writes too and the two readings alternate, as both did on 0.9.1, until
# the mod moves out.
MOD_YIELD_S = 30
if prev_writer == 'mod':
    try:
        mod_age = time.time() - float(prev_written_at)
    except Exception:
        mod_age = MOD_YIELD_S
    if 0 <= mod_age < MOD_YIELD_S:
        sys.exit(0)

# Account-level TTL persistence — a new session inherits the TTL the account
# last used, so its countdown is right before its own first cache write lands
account_ttl_file = os.path.join(bd_dir, 'account_ttl.json') if bd_dir else ''
account_ttl = 0
account_detected_at = 0
if account_ttl_file:
    try:
        with open(account_ttl_file) as f:
            stored = json.load(f)
            account_ttl = stored.get('detected_ttl', 0) or 0
            account_detected_at = stored.get('detected_at', 0) or 0
    except Exception:
        pass

# Cache TTL, read from the transcript instead of guessed.
# On every assistant turn Claude Code records which cache tier it asked the API
# for: message.usage.cache_creation holds two counters, one for the 5-minute
# tier and one for the 1-hour tier. Whichever is non-zero on the most recent
# cache write is the TTL in force — a fact, not an inference. This replaces the
# old rules that read the TTL out of the gap between two calls, which mistook an
# ordinary cache invalidation for an expiry and then put every window on a
# 5-minute countdown.
def row_time(row):
    # '2026-07-28T14:14:00.420Z' (always UTC) -> epoch seconds. Anything else,
    # including a row with no timestamp at all, reads as 0 = 'no idea when'.
    try:
        stamp = row.get('timestamp')
        d, sep, t = stamp.partition('T')
        y, mo, da = [int(x) for x in d.split('-')]
        h, mi, s = [int(x) for x in t[:8].split(':')]
        return calendar.timegm((y, mo, da, h, mi, s, 0, 0, 0))
    except Exception:
        return 0

def ttl_from_transcript(transcript_path):
    # Returns (ttl_seconds, when_that_row_was_written). 0, 0 means no answer.
    if not transcript_path:
        return 0, 0
    try:
        size = os.path.getsize(transcript_path)
    except Exception:
        return 0, 0
    # Only the end of the file is read: transcripts run to many megabytes and
    # the answer is always in the last few rows. The window widens twice, in
    # case a single long row (a large tool result) fills the first slice.
    # Known limit: one row bigger than 1 MB fills even the widest slice, and
    # then there is no answer to be had here. Widening past that would mean an
    # unbounded read on every status line update, so it stops and the caller's
    # fallback takes over.
    for window in (65536, 262144, 1048576):
        start = size - window
        if start < 0:
            start = 0
        try:
            with open(transcript_path, 'rb') as tf:
                tf.seek(start)
                chunk = tf.read()
        except Exception:
            return 0, 0
        lines = chunk.splitlines()
        if start > 0 and lines:
            # A seek into the middle of the file cuts the first row in half.
            lines = lines[1:]
        for line in reversed(lines):
            if b'ephemeral_' not in line:
                continue
            try:
                row = json.loads(line)
            except Exception:
                continue
            if not isinstance(row, dict):
                # Valid JSON, but not a row: an array, a string, a number.
                continue
            if row.get('isSidechain'):
                # A subagent's own cache, not this conversation's.
                continue
            msg = row.get('message')
            usage = msg.get('usage') if isinstance(msg, dict) else None
            tiers = usage.get('cache_creation') if isinstance(usage, dict) else None
            if not isinstance(tiers, dict):
                continue
            if (tiers.get('ephemeral_1h_input_tokens') or 0) > 0:
                return 3600, row_time(row)
            if (tiers.get('ephemeral_5m_input_tokens') or 0) > 0:
                return 300, row_time(row)
        if start == 0:
            break
    return 0, 0

now = time.time()
total_in_now = cw.get('total_input_tokens', 0) or 0
api_call_happened = total_in_now > prev_total_in
gap = (now - prev_last_api_call_ts) if prev_last_api_call_ts > 0 else 0

# Right after /compact, Claude Code hands the status line an empty context window
# — used_percentage 0, current_usage all zeros — and keeps doing so until the
# user's next turn (anthropics/claude-code#86785, confirmed by a maintainer).
# Reporting that as 0% paints a confident green empty tank at the one moment
# someone looks at the gauge to see whether the compact worked. The window is not
# empty: it holds the summary and CLAUDE.md, and we cannot see how much. So the
# last real number is held and flagged as stale, and the extension says so.
# A brand-new session is a different thing entirely: it has no previous number,
# so its first 0% is real and is left alone.
context_unknown = False
if (inp + out + cache_create + cache_read) == 0 and total_in_now == 0 and prev_used_pct > 0:
    used_pct = prev_used_pct
    remaining_pct = max(0.0, 100.0 - used_pct)
    context_unknown = True
    # The compaction share is held with it, so a gauge that led with 81% does
    # not fall back to the model's 33% while the reading is paused.
    if is_num(prev_compaction_used_pct):
        compaction_used_pct = float(prev_compaction_used_pct)

# Window-size plausibility (#3070). Claude Code sometimes reports a
# context_window_size smaller than the tokens already in the session
# (anthropics/claude-code#63447). From v0.9.0 to 0.11.1 used_percentage was
# passed straight through, so the gauge showed a confident 138% in red rather than
# admitting the window it was given makes no sense. Anthropic's own indicator
# clamps — Math.min(used/window*100, 100) in Claude Code 2.1.269 — which turns a
# broken reading into a plausible-looking full tank. We flag instead and never
# clamp: a confident wrong number is worse than a visibly unreliable one.
# window_implausible_by names the check that fired, so the hover names that
# contradiction rather than guessing it from a percentage we may have shifted.
window_implausible = False
window_implausible_by = None
if window_size > 0 and total_in_now > window_size:
    window_implausible = True
    window_implausible_by = 'tokens'
# check_pct, not used_pct: in the fallback used_pct has the deprecated
# systemOverhead taken off the window, so it can pass 100 while the window
# Claude Code reported is fine, and the hover would then call our own
# subtraction impossible. A held reading (context_unknown) has no fresh
# figures to test, so it keeps the verdict it was given when it was measured.
if context_unknown:
    window_implausible = prev_window_implausible
    window_implausible_by = prev_window_implausible_by if prev_window_implausible else None
elif check_pct > 100:
    window_implausible = True
    window_implausible_by = window_implausible_by or 'percent'
# Free cross-check the payload already carries. Valid only when the flag is
# actually present and true; when Claude Code omits it, it says nothing either
# way, and a window genuinely larger than 200k is normal (1M is GA).
exceeds_200k = data.get('exceeds_200k_tokens')
if exceeds_200k is None:
    exceeds_200k = cw.get('exceeds_200k_tokens')
if exceeds_200k is True and 0 < window_size <= 200000:
    window_implausible = True
    window_implausible_by = window_implausible_by or 'exceeds_200k'

# Nothing about reading someone else's file may stop the gauge. Whatever shape
# a future transcript takes, the worst it can do here is leave the TTL unknown,
# and everything below knows what to do with that.
try:
    transcript_ttl, transcript_time = ttl_from_transcript(data.get('transcript_path', ''))
except Exception:
    transcript_ttl, transcript_time = 0, 0

# Claude Code puts a prompt_cache object in this payload (ttl '5m' or '1h',
# expires_at in epoch seconds) once the session has made a request; documented
# from 2.1.251 (#4955). On this Mac's live session files of 18-20 October 2026
# its ttl matched the transcript's answer in all six, so it is the first
# fallback below, and it stays recorded beside that answer.
payload_cache_ttl = 0
payload_cache_expires_at = 0
pc = data.get('prompt_cache')
if isinstance(pc, dict):
    payload_cache_ttl = {'5m': 300, '1h': 3600}.get(pc.get('ttl'), 0)
    ea = pc.get('expires_at')
    if isinstance(ea, (int, float)) and not isinstance(ea, bool):
        payload_cache_expires_at = int(ea)

# The transcript is the answer whenever it has one. detection_time stays 0
# unless this update actually observed something, because only a real
# observation is allowed to speak for the whole account further down.
detection_time = 0
if transcript_ttl > 0:
    detected_ttl = transcript_ttl
    detection_time = transcript_time or now
elif payload_cache_ttl > 0:
    # No answer in the transcript, but Claude Code names the cache tier itself:
    # the tier its last cache write was billed at, or, for a session that has
    # only read cache so far, the tier it asked for. expires_at less the TTL is
    # when Claude Code last saw the cache alive (its last request, or a later
    # keep-warm touch), so it may speak for the account under the same
    # newer-wins rule below. Without expires_at, or with one that is not
    # epoch seconds, it is used for this session only: a time in the future
    # would win every later comparison and lock the account file.
    detected_ttl = payload_cache_ttl
    seen_at = payload_cache_expires_at - payload_cache_ttl
    if payload_cache_expires_at > payload_cache_ttl and seen_at <= now + 60:
        detection_time = seen_at
elif api_call_happened and gap > 310 and cache_read > 0:
    # No answer in the transcript — an old Claude Code that sends no
    # transcript_path, a file we cannot read, a row too big to scan past. Fall
    # back to the one thing token counts can prove: a cache that survived more
    # than five minutes cannot be on the five-minute tier. The opposite rule is
    # deliberately not here. A cache miss after a short gap usually means the
    # conversation changed, not that the cache expired, and reading it as an
    # expiry is the bug this release exists to fix.
    detected_ttl = 3600
    detection_time = now
elif prev_detected_ttl > 0:
    detected_ttl = prev_detected_ttl
else:
    detected_ttl = account_ttl

# When the last API call happened — the moment the countdown counts from.
if not cu:
    # /compact wiped current_usage: the context is new, so the cache clock
    # starts again. The TTL belongs to the account, not to the context, so it
    # is left alone.
    last_api_call_ts = 0
elif api_call_happened:
    last_api_call_ts = now
else:
    last_api_call_ts = prev_last_api_call_ts

# Persist account-wide, but only an observation that is newer than the one
# already stored. Without that test, opening a months-old session would let its
# last cache write speak for the account and put every new session on the wrong
# countdown — the same symptom this release fixes, through a different door.
# Written to a temp file first so two sessions updating at once cannot leave a
# half-written file behind.
if (account_ttl_file and detected_ttl > 0 and detection_time > 0
        and detected_ttl != account_ttl and detection_time >= account_detected_at):
    tmp_account = account_ttl_file + '.' + str(os.getpid()) + '.tmp'
    try:
        with open(tmp_account, 'w') as f:
            json.dump({'detected_ttl': detected_ttl, 'detected_at': detection_time}, f)
        os.replace(tmp_account, account_ttl_file)
    except Exception:
        try:
            os.unlink(tmp_account)
        except Exception:
            pass

# Rate limit pass-through (defensive — each window may be independently
# absent; -1 pct / 0 reset means 'not available', the extension hides it)
def rl_num(obj, key, absent):
    try:
        v = obj.get(key, absent) if isinstance(obj, dict) else absent
        return v if isinstance(v, (int, float)) else absent
    except Exception:
        return absent

rl = data.get('rate_limits')
rl_5h = rl.get('five_hour') if isinstance(rl, dict) else None
rl_7d = rl.get('seven_day') if isinstance(rl, dict) else None
rate_limit_5h_pct = rl_num(rl_5h, 'used_percentage', -1)
rate_limit_5h_reset = rl_num(rl_5h, 'resets_at', 0)
rate_limit_7d_pct = rl_num(rl_7d, 'used_percentage', -1)
rate_limit_7d_reset = rl_num(rl_7d, 'resets_at', 0)

# Reasoning effort level (statusline 'effort.level'; the whole 'effort'
# object is absent when the current model doesn't support the effort parameter)
effort_level = ''
try:
    eff = data.get('effort')
    if isinstance(eff, dict):
        effort_level = eff.get('level', '') or ''
except Exception:
    effort_level = ''

# The account the rate limits belong to (MC-8006), so no reader has to guess it
# from the weekly reset moment. The host's word first: the desktop app and SDK
# hosts set CLAUDE_CODE_ACCOUNT_UUID and CLAUDE_CODE_USER_EMAIL, which Claude
# Code only reads. Else the login record of the session's configuration folder
# (oauthAccount in .claude.json under CLAUDE_CONFIG_DIR, else the home folder):
# the account's identity, never the credential. All of it correct or none: a part
# the host leaves out is taken only from a record naming the same account. The
# first account read for a session stands while the record names it; once the
# record names another (a /login), which login the session spends is not known,
# so its file says 'changed' from then on, carried from one write to the next.
# The Brain Drain mod follows the same rule.
#
# A launcher that runs a session on a long-lived token and names its account in
# the host's variables can mark the launch (BRAIN_DRAIN_TOKEN_LAUNCH=1). That
# session does not spend its folder's sign-in, so the folder's record is not its
# account. Its host variables would be, but they pass on to every claude started
# from its shell, and that child runs on its folder's own sign-in: Claude Code
# keeps the token from the processes it starts (MC-9062). The bridge is one of
# those processes, so it cannot tell the token session from such a child. With
# the mark it names no account, source 'token-launch'. The mod, which can see
# the token, names the token session's account in its own file.
def account_word(v):
    return v.strip() if isinstance(v, str) and v.strip() else None

def account_in_record(record_path):
    try:
        with open(record_path) as f:
            rec = json.load(f)
    except Exception:
        return None
    acct = rec.get('oauthAccount') if isinstance(rec, dict) else None
    if not isinstance(acct, dict):
        return None
    uuid, email = account_word(acct.get('accountUuid')), account_word(acct.get('emailAddress'))
    return {'uuid': uuid, 'email': email} if (uuid or email) else None

def same_account(a, b):
    if not a or not b:
        return False
    if a.get('uuid') and b.get('uuid'):
        return a['uuid'] == b['uuid']
    return bool(a.get('email')) and bool(b.get('email')) and a['email'].lower() == b['email'].lower()

def session_account(prev_acct):
    if account_word(os.environ.get('BRAIN_DRAIN_TOKEN_LAUNCH')) == '1':
        return None, None, 'token-launch'
    env_uuid = account_word(os.environ.get('CLAUDE_CODE_ACCOUNT_UUID'))
    env_email = account_word(os.environ.get('CLAUDE_CODE_USER_EMAIL'))
    if env_uuid and env_email:
        return env_uuid, env_email, 'session'
    config_dir = account_word(os.environ.get('CLAUDE_CONFIG_DIR'))
    base = os.path.expanduser(config_dir) if config_dir else os.path.expanduser('~')
    rec = account_in_record(os.path.join(base, '.claude.json'))
    if env_uuid or env_email:
        if env_uuid:
            same = rec is not None and rec['uuid'] == env_uuid
        else:
            same = rec is not None and (rec['email'] or '').lower() == env_email.lower()
        return (env_uuid or (rec['uuid'] if same else None),
                env_email or (rec['email'] if same else None), 'session')
    if prev_acct.get('account_source') == 'changed':
        return None, None, 'changed'
    if prev_acct.get('account_source') == 'folder':
        first = {'uuid': account_word(prev_acct.get('account_uuid')),
                 'email': account_word(prev_acct.get('account_email'))}
        if first['uuid'] or first['email']:
            if rec and not same_account(first, rec):
                return None, None, 'changed'
            return first['uuid'], first['email'], 'folder'
    if rec:
        return rec['uuid'], rec['email'], 'folder'
    return None, None, None

try:
    account_uuid, account_email, account_source = session_account(prev_account)
except Exception:
    account_uuid, account_email, account_source = None, None, None

output = {
    'cwd': data.get('cwd', ''),
    'project_dir': project_dir,
    'used_percentage': used_pct,
    'remaining_percentage': remaining_pct,
    'context_unknown': context_unknown,
    'window_implausible': window_implausible,
    'window_implausible_by': window_implausible_by,
    'total_input_tokens': total_in_now,
    'total_output_tokens': cw.get('total_output_tokens', 0),
    'context_window_size': window_size,
    'model': data.get('model', {}).get('id', 'unknown') if isinstance(data.get('model'), dict) else data.get('model', 'unknown'),
    'session_id': data.get('session_id', ''),
    'timestamp': now,
    'cache_read_input_tokens': cache_read,
    'cache_creation_input_tokens': cache_create,
    'detected_ttl': detected_ttl,
    'last_api_call_ts': last_api_call_ts,
    'rate_limit_5h_pct': rate_limit_5h_pct,
    'rate_limit_5h_reset': rate_limit_5h_reset,
    'rate_limit_7d_pct': rate_limit_7d_pct,
    'rate_limit_7d_reset': rate_limit_7d_reset,
    'effort_level': effort_level,
    'payload_cache_ttl': payload_cache_ttl,
    'payload_cache_expires_at': payload_cache_expires_at,
    'account_uuid': account_uuid,
    'account_email': account_email,
    'account_source': account_source,
}
# Claude Code's own share of the auto-compact window, from 2.1.336 (see above).
if compaction_used_pct is not None:
    output['compaction_used_percentage'] = compaction_used_pct

# Written beside the target under a per-process name, then renamed into place:
# a reader never sees half a file, and two overlapping runs never share a temp.
session_path = os.path.join(bd_dir, session_id + '.json')
tmp_path = session_path + '.' + str(os.getpid()) + '.tmp'
try:
    with open(tmp_path, 'w') as f:
        f.write(json.dumps(output, indent=2) + chr(10))
    os.replace(tmp_path, session_path)
except Exception:
    try:
        os.unlink(tmp_path)
    except Exception:
        pass
    raise
" 2>>"$BD_LOG"
`;

let statusBarItem: vscode.StatusBarItem;
let cacheStatusBarItem: vscode.StatusBarItem;
let effortStatusBarItem: vscode.StatusBarItem;
let usageStatusBarItem: vscode.StatusBarItem;
let weeklyStatusBarItem: vscode.StatusBarItem;
let wrongFolderItem: vscode.StatusBarItem | undefined;
/** A `claude` this window's own terminal started outside the folders the window
 *  has open. Set by the shell-integration listener, cleared when that execution
 *  ends, the terminal closes, or the folder joins the workspace. */
let wrongFolderStart:
  | { dir: string; relation: FolderRelation; terminal: vscode.Terminal; execution: unknown }
  | undefined;
let pollTimer: NodeJS.Timeout | undefined;
let countdownTimer: NodeJS.Timeout | undefined;
let cleanupTimer: NodeJS.Timeout | undefined;
let cachedData: ContextStatus | undefined;
// When the user last ran Restore (seconds since the epoch, 0 = never). A session
// file written before it came from our bridge, which no longer runs once Claude
// Code restarts, so it is history, not a reading: without this the readouts
// stayed lit for up to 36 hours after the modal promised they would go dark
// (#4952). A file written after it is current: a Claude Code not yet restarted,
// or the Brain Drain mod writing in our place.
let restoredAt = 0;
const RESTORED_AT_KEY = 'fuel-gauge.restoredAt';
let lastBeepedCycleKey: string | undefined;
const DEFAULT_TTL = 300;
const META_FILES = new Set(['config.json', 'account_ttl.json']);

// Reasoning-effort levels, ordinal: low → medium → high → xhigh → max.
// 'xhigh' also covers "ultracode" (Claude Code reports it as xhigh).
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

// Compact label shown in the status bar for each effort level.
const EFFORT_LABELS: Record<string, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'x-high',
  max: 'max',
};

// Effort colors — a warm Anthropic-leaning ramp (clay → rust), with a
// standout gold for 'max'. Hex is intentional (fixed brand hue, not a theme
// token); the whole model·effort item takes one of these.
const EFFORT_COLORS: Record<string, string> = {
  low: '#8A8A8A',    // neutral — lowest intensity
  medium: '#C2996B', // light clay
  high: '#CC785C',   // Anthropic clay
  xhigh: '#B85C38',  // deeper rust
  max: '#E3B341',    // gold — standout
};

// Model green used in the tooltip (bar item is single-color = effort color).
const MODEL_GREEN = '#6BA66A';

// Map a raw model id (e.g. 'claude-opus-4-8...') to a short family name.
function shortModelName(modelId: string | undefined): string {
  const m = (modelId ?? '').toLowerCase();
  if (m.includes('opus')) { return 'opus'; }
  if (m.includes('sonnet')) { return 'sonnet'; }
  if (m.includes('haiku')) { return 'haiku'; }
  if (m.includes('fable')) { return 'fable'; }
  return '';
}

/** The folders under ~/.claude the gauge reads, in order of precedence: the
 *  bridge's, then the mod's while the bridge holds the status line (#5396). */
const SESSION_FOLDERS = ['fuel-gauge', 'fuel-gauge-mod'];

function listSessionFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter(f => f.endsWith('.json') && !META_FILES.has(f));
}

/** The newest session file written in the last 36 hours (the same age
 *  cleanupStaleSessions keeps) that carries the mod's "writer":"mod" stamp,
 *  looked for in each of the given folders under ~/.claude. */
function newestModFile(folders: string[]): { folder: string; file: string; mtimeMs: number } | undefined {
  const cutoff = Date.now() - 36 * 60 * 60 * 1000;
  let newest: { folder: string; file: string; mtimeMs: number } | undefined;
  for (const folder of folders) {
    const dir = path.join(os.homedir(), '.claude', folder);
    try {
      for (const file of listSessionFiles(dir)) {
        try {
          const filePath = path.join(dir, file);
          const mtimeMs = fs.statSync(filePath).mtimeMs;
          if (mtimeMs < cutoff || (newest && mtimeMs <= newest.mtimeMs)) { continue; }
          const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          if (data && data.writer === 'mod') { newest = { folder, file, mtimeMs }; }
        } catch { /* a half-written or foreign file says nothing */ }
      }
    } catch { /* no directory yet */ }
  }
  return newest;
}

// Terminal Shell Integration tracking (VS Code 1.93+)
let trackedSessionId: string | undefined;
let trackedExecution: vscode.TerminalShellExecution | undefined;
let trackedTerminal: vscode.Terminal | undefined;
let claudeStartTime: number | undefined;
let lastTrackedTimestamp: number | undefined;

function isClaudeCommand(commandLine: string): boolean {
  const firstToken = commandLine.trim().split(/\s+/)[0];
  if (!firstToken) { return false; }
  const basename = path.basename(firstToken);
  return basename === 'claude';
}

// Drop the lock and rediscover, leaving the file alone. The session file
// belongs to the bridge; a read or parse error is not evidence the session
// ended, and a half-written file from a concurrent bridge run heals itself on
// the next status line update.
function releaseTracking() {
  trackedSessionId = undefined;
  trackedExecution = undefined;
  trackedTerminal = undefined;
  claudeStartTime = undefined;
  lastTrackedTimestamp = undefined;
}

// The session genuinely ended (terminal closed, execution finished). Delete the
// file too, so Tier 3 does not pick up stale data.
/** Sessions this window saw end, with the time they ended (epoch seconds).
 *  clearTracking deletes the bridge's file, but the mod's copy in
 *  fuel-gauge-mod/ is not ours to delete, so without this the gauge would go
 *  back to drawing the ended session from that copy. A write after the end
 *  (the same session resumed) shows again. */
const endedSessions = new Map<string, number>();
const ENDED_SESSIONS_KEY = 'fuel-gauge.endedSessions';
// Kept in global state so a reload of the window still knows; entries older
// than the 36 hours a mod copy is read for are dropped.
let endedSessionsStore: vscode.Memento | undefined;
const ENDED_KEEP_S = 36 * 60 * 60;

function loadEndedSessions(store: vscode.Memento) {
  endedSessionsStore = store;
  endedSessions.clear();
  mergeStoredEndedSessions();
}

/** Takes in what the store holds, keeping the newer moment per session. The
 *  store is shared by every VS Code window, and this window's map was loaded
 *  once at activation, so another window may have added sessions since (MC-7246). */
function mergeStoredEndedSessions() {
  const saved = endedSessionsStore?.get<Record<string, number>>(ENDED_SESSIONS_KEY, {}) || {};
  const cutoff = Date.now() / 1000 - ENDED_KEEP_S;
  for (const [id, at] of Object.entries(saved)) {
    const mine = endedSessions.get(id);
    if (typeof at === 'number' && at > cutoff && (mine === undefined || at > mine)) { endedSessions.set(id, at); }
  }
}

function markEnded(sessionId: string) {
  const now = Date.now() / 1000;
  // Merge before writing: writing this window's map alone would drop a session
  // another window marked ended since this one loaded (last writer wins).
  mergeStoredEndedSessions();
  endedSessions.set(sessionId, now);
  for (const [id, at] of endedSessions) {
    if (at < now - ENDED_KEEP_S) { endedSessions.delete(id); }
  }
  void endedSessionsStore?.update(ENDED_SESSIONS_KEY, Object.fromEntries(endedSessions));
}

function clearTracking() {
  if (trackedSessionId) {
    markEnded(trackedSessionId);
    // A mod file is the only sign the mod fed the gauge; keep the sighting
    // before it goes (MC-8383, review of 23 Nov).
    noteModFile(trackedSessionId, true);
    const filePath = path.join(os.homedir(), '.claude', 'fuel-gauge', `${trackedSessionId}.json`);
    try { fs.unlinkSync(filePath); } catch { /* already gone */ }
  }
  releaseTracking();
}

/** Every folder open in this window. Multi-root workspaces have more than one,
 *  and a session started in any of them is in the right place. */
function workspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

function isUnder(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

/** Where a directory sits relative to the folders open in this window.
 *  - `inside`   — it is a workspace folder, or a subfolder of one. A session
 *                 started in a subfolder is ordinary and must never warn.
 *  - `contains` — it is a parent of a workspace folder. Claude can reach the
 *                 workspace, but it is running over a wider tree than the
 *                 window shows, which is worth saying once.
 *  - `elsewhere`— unrelated to every open folder. This is the #3008 case: the
 *                 terminal kept the previous project's directory.
 */
type FolderRelation = 'inside' | 'contains' | 'elsewhere';

function classifyAgainstWorkspace(dir: string, folders: string[]): FolderRelation {
  if (folders.some((f) => isUnder(dir, f))) { return 'inside'; }
  if (folders.some((f) => isUnder(f, dir))) { return 'contains'; }
  return 'elsewhere';
}

function setupTerminalTracking(context: vscode.ExtensionContext) {
  // Feature-detect: Shell Integration API requires VS Code 1.93+
  if (!('onDidStartTerminalShellExecution' in vscode.window)) {
    return;
  }

  context.subscriptions.push(
    vscode.window.onDidStartTerminalShellExecution((event) => {
      const commandLine = event.execution.commandLine.value;
      if (!isClaudeCommand(commandLine)) { return; }

      // Read the folders now, not at activation: a multi-root workspace can
      // gain or lose a folder while the window is open.
      const folders = workspaceFolderPaths();
      // The execution's own cwd first: it is the directory the shell reported
      // for this command. VS Code 1.141 builds it as (cwd sent with the start)
      // ?? (terminal's last reported cwd), while shellIntegration.cwd is only
      // the latter, so it can be unset or a prompt behind at this moment.
      const terminalCwd = (event.execution.cwd ?? event.terminal.shellIntegration?.cwd)?.fsPath;

      if (folders.length > 0 && terminalCwd) {
        const relation = classifyAgainstWorkspace(terminalCwd, folders);
        if (relation !== 'inside') {
          // Claude is starting somewhere this window does not show. We do not
          // track it — its readings are not this window's — but silence is how
          // #3008 happened, so say it in the status bar instead of returning.
          wrongFolderStart = { dir: terminalCwd, relation, terminal: event.terminal, execution: event.execution };
          renderStatus();
          return;
        }
      }

      // A start in the right place clears any standing warning.
      wrongFolderStart = undefined;

      // Clean up previous tracking (handles missed onDidEnd events from /exit)
      clearTracking();

      claudeStartTime = Date.now();
      trackedTerminal = event.terminal;
      trackedExecution = event.execution;
      trackedSessionId = undefined; // Will be discovered on next poll
    })
  );

  context.subscriptions.push(
    vscode.window.onDidEndTerminalShellExecution((event) => {
      if (wrongFolderStart && event.execution === wrongFolderStart.execution) {
        wrongFolderStart = undefined;
        renderStatus();
      }
      if (trackedExecution && event.execution === trackedExecution) {
        clearTracking();
      }
    })
  );

  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((terminal) => {
      if (wrongFolderStart && terminal === wrongFolderStart.terminal) {
        wrongFolderStart = undefined;
        renderStatus();
      }
      if (trackedTerminal && terminal === trackedTerminal) {
        clearTracking();
      }
    })
  );

  // A folder added to a multi-root workspace can make a standing warning wrong.
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (wrongFolderStart &&
          classifyAgainstWorkspace(wrongFolderStart.dir, workspaceFolderPaths()) === 'inside') {
        wrongFolderStart = undefined;
      }
      renderStatus();
    })
  );
}

/** The warning only ever fires for a `claude` this window's own terminal
 *  started. Attribution matters more than it looks: session files carry no
 *  window identity, so a scan of ~/.claude/fuel-gauge alone would have every
 *  window without a session of its own warn about every other window's
 *  session. The terminal event is the only thing that ties a start to a window.
 *  Session files are then read for the detail — the session id, and whether the
 *  bridge has written anything for that folder yet. */
function findSessionForDir(dir: string): ContextStatus | undefined {
  const fuelGaugeDir = path.join(os.homedir(), '.claude', 'fuel-gauge');
  if (!fs.existsSync(fuelGaugeDir)) { return undefined; }
  let best: ContextStatus | undefined;
  for (const file of listSessionFiles(fuelGaugeDir)) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(fuelGaugeDir, file), 'utf-8')) as ContextStatus;
      const sessionDir = data.project_dir || data.cwd;
      if (!sessionDir || !isUnder(dir, sessionDir)) { continue; }
      if (!best || data.timestamp > best.timestamp) { best = data; }
    } catch { /* a half-written file heals on the next status line update */ }
  }
  return best;
}

function renderWrongFolder() {
  if (!wrongFolderItem) { return; }
  if (!wrongFolderStart) {
    wrongFolderItem.hide();
    return;
  }

  const { dir, relation } = wrongFolderStart;
  const folders = workspaceFolderPaths();
  const session = findSessionForDir(dir);

  const tip = new vscode.MarkdownString(undefined, true);
  tip.appendMarkdown(
    relation === 'contains'
      ? '**Claude is running over a wider tree than this window shows.**\n\n'
      : '**Claude is running in a folder this window does not have open.**\n\n'
  );
  tip.appendMarkdown(`Claude started in: \`${dir}\`\n\n`);
  tip.appendMarkdown(
    folders.length === 1
      ? `This window has open: \`${folders[0]}\`\n\n`
      : `This window has open:\n${folders.map((f) => `- \`${f}\``).join('\n')}\n\n`
  );
  if (session) {
    tip.appendMarkdown(`Session \`${session.session_id}\` is writing for that folder.\n\n`);
  } else {
    tip.appendMarkdown('No session file for that folder yet.\n\n');
  }
  tip.appendMarkdown(
    'Nothing has been changed for you. Quit that session and start Claude from the ' +
    'folder this window has open, or open the folder Claude is working in.'
  );

  wrongFolderItem.text = '$(warning) wrong folder';
  wrongFolderItem.color = COLOR_RED;
  wrongFolderItem.tooltip = tip;
  wrongFolderItem.show();
}

function writeBridgeConfig() {
  const fuelGaugeDir = path.join(os.homedir(), '.claude', 'fuel-gauge');
  const configPath = path.join(fuelGaugeDir, 'config.json');
  const config = vscode.workspace.getConfiguration('fuel-gauge');
  const systemOverhead = config.get<number>('systemOverhead', 0);

  try {
    fs.mkdirSync(fuelGaugeDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ systemOverhead }, null, 2) + '\n');
  } catch {
    // Config write is best-effort
  }
}

export function activate(context: vscode.ExtensionContext) {
  restoredAt = context.globalState.get<number>(RESTORED_AT_KEY, 0) || 0;
  loadEndedSessions(context.globalState);
  modSeenStore = context.globalState;
  const bridge = installBridgeScript();
  if (bridge === 'absent') {
    void vscode.window.showWarningMessage(
      'Brain Drain: could not write the bridge script to ~/.claude/scripts, so the gauge cannot update. ' +
      'Run "Brain Drain: Show Diagnostics" for details.'
    );
  } else if (bridge === 'stale') {
    void vscode.window.showWarningMessage(
      'Brain Drain: could not update the bridge script in ~/.claude/scripts. An older copy is still ' +
      'in place, so the gauge keeps working. Run "Brain Drain: Show Diagnostics" for details.'
    );
  }
  // Never awaited: a modal must not block activation. Skipped when there is no
  // bridge script at all — pointing settings.json at a file that does not exist
  // is worse than leaving the user's status line alone.
  if (bridge !== 'absent') {
    void ensureStatusLineWired(context);
  }
  writeBridgeConfig();
  cleanupStaleSessions();
  cleanupTimer = setInterval(cleanupStaleSessions, 60 * 60 * 1000); // Hourly
  setupTerminalTracking(context);

  // Each item gets its own id and a readable name. VS Code lists status bar
  // items by name in the bar's right-click menu and remembers what a user hides
  // there, so naming them is what lets someone keep, say, the context gauge and
  // hide the cache countdown — without us inventing a setting for it. Items
  // created without an id all share the extension's id and cannot be told apart.
  statusBarItem = vscode.window.createStatusBarItem(
    'fuel-gauge.context',
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.name = 'Brain Drain: context';
  statusBarItem.tooltip = 'Brain Drain for Claude Code';
  context.subscriptions.push(statusBarItem);

  cacheStatusBarItem = vscode.window.createStatusBarItem(
    'fuel-gauge.cache',
    vscode.StatusBarAlignment.Right,
    99
  );
  cacheStatusBarItem.name = 'Brain Drain: cache countdown';
  context.subscriptions.push(cacheStatusBarItem);

  // The 5-hour item keeps the id the old usage alert dot had, so anyone who
  // hid the dot keeps usage out of the bar. The weekly figure is new and gets
  // an id of its own. Priorities only set the order (higher sits further left),
  // so they may be renumbered; ids must not change.
  usageStatusBarItem = vscode.window.createStatusBarItem(
    'fuel-gauge.usage',
    vscode.StatusBarAlignment.Right,
    98
  );
  usageStatusBarItem.name = 'Brain Drain: 5-hour limit';
  context.subscriptions.push(usageStatusBarItem);

  weeklyStatusBarItem = vscode.window.createStatusBarItem(
    'fuel-gauge.usage-weekly',
    vscode.StatusBarAlignment.Right,
    97
  );
  weeklyStatusBarItem.name = 'Brain Drain: weekly limit';
  context.subscriptions.push(weeklyStatusBarItem);

  effortStatusBarItem = vscode.window.createStatusBarItem(
    'fuel-gauge.modelEffort',
    vscode.StatusBarAlignment.Right,
    96
  );
  effortStatusBarItem.name = 'Brain Drain: model and effort';
  context.subscriptions.push(effortStatusBarItem);

  wrongFolderItem = vscode.window.createStatusBarItem(
    'fuel-gauge.wrongFolder',
    vscode.StatusBarAlignment.Right,
    95
  );
  wrongFolderItem.name = 'Brain Drain: wrong folder';
  context.subscriptions.push(wrongFolderItem);

  startPolling();
  startCountdown();

  context.subscriptions.push(
    vscode.commands.registerCommand('fuel-gauge.setupStatusLine', () =>
      ensureStatusLineWired(context, true)
    ),
    vscode.commands.registerCommand('fuel-gauge.restoreStatusLine', () =>
      restoreStatusLine(context)
    ),
    vscode.commands.registerCommand('fuel-gauge.showBridgeStatus', () => showBridgeStatus())
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('fuel-gauge')) {
        writeBridgeConfig();
        startPolling();
      }
    })
  );
}

// 'mod': the Brain Drain mod is writing the session files, so the extension
// has no need of the status-line slot and does not ask for it (#4956).
// 'mod-installing': the user chose Install on the mod offer and the grace day
// has not run out, so the slot is left alone while the mod gets going.
// 'mod-quiet': the mod has fed the gauge here before, but no session file of its is
// left (a weekend away, or a session that ended). The slot stays the mod's: Brain Drain never connects it on
// its own again, and Show Diagnostics names Connect Status Line (MC-8383).
type StatusLineOwner = 'ours' | 'foreign' | 'optout' | 'mod' | 'mod-installing' | 'mod-quiet' | 'unknown';

interface StatusLineBackup {
  capturedAt: string;
  capturedByVersion: string;
  previousStatusLine: unknown;
  previousCommandString: string | null;
}

let statusLineOwner: StatusLineOwner = 'unknown';
let foreignCommand: string | null = null;

function claudePaths() {
  const claudeDir = path.join(os.homedir(), '.claude');
  const scriptsDir = path.join(claudeDir, 'scripts');
  return {
    claudeDir,
    scriptsDir,
    bridgePath: path.join(scriptsDir, 'context-bridge.sh'),
    settingsPath: path.join(claudeDir, 'settings.json'),
  };
}

// Step 1: the bridge script itself is ours and is rewritten every activation.
// A hand-edited script is copied aside once so the user's edits are never lost.
//
// Every write here is guarded. This is the first thing activate() does, so an
// unwritable ~/.claude/scripts used to throw straight out of activation and
// take the whole extension with it — including Show Diagnostics, the one
// command built to explain that exact failure.
//
//   'installed' — the current script is on disk
//   'stale'     — the rewrite failed but an older script is still there, so
//                 the gauge keeps working
//   'absent'    — no bridge script at all; nothing will update
type BridgeInstall = 'installed' | 'stale' | 'absent';

// The bridge is written with a stamp on its second line: a hash of every
// other line. A file whose stamp still matches its content is an unedited
// bridge of ours, whatever version wrote it, so an upgrade replaces it without
// copying it aside (#4945). Bridges written before the stamp existed carry none and are
// copied once more on the first upgrade; nothing can tell them from an edit.
const BRIDGE_STAMP = '# Written by Brain Drain for Claude Code; edits are kept aside on update. sha256 ';
const bridgeHash = (lines: string[]) => createHash('sha256').update(lines.join('\n')).digest('hex');
function stampBridge(script: string): string {
  const lines = script.split('\n');
  return [lines[0], BRIDGE_STAMP + bridgeHash(lines), ...lines.slice(1)].join('\n');
}
function isUneditedOwnBridge(text: string): boolean {
  const lines = text.split('\n');
  const stamp = lines[1] ?? '';
  if (!stamp.startsWith(BRIDGE_STAMP)) { return false; }
  return stamp.slice(BRIDGE_STAMP.length) === bridgeHash([lines[0], ...lines.slice(2)]);
}
const STAMPED_BRIDGE = stampBridge(BRIDGE_SCRIPT);

function installBridgeScript(): BridgeInstall {
  const { scriptsDir, bridgePath } = claudePaths();

  try {
    fs.mkdirSync(scriptsDir, { recursive: true });
  } catch {
    return fs.existsSync(bridgePath) ? 'stale' : 'absent';
  }

  try {
    if (fs.existsSync(bridgePath)) {
      const onDisk = fs.readFileSync(bridgePath, 'utf-8');
      const origPath = bridgePath + '.fuel-gauge.orig';
      // The first hand edit goes to .orig and stays there. A later, different
      // edit goes to one rolling second copy, so it is never overwritten
      // without a copy and the copies stop at two files.
      const latestPath = bridgePath + '.fuel-gauge.orig.latest';
      const sameAs = (p: string) => {
        try { return fs.readFileSync(p, 'utf-8') === onDisk; } catch { return false; }
      };
      if (onDisk !== STAMPED_BRIDGE && !isUneditedOwnBridge(onDisk)) {
        if (!fs.existsSync(origPath)) {
          fs.copyFileSync(bridgePath, origPath);
        } else if (!sameAs(origPath) && !sameAs(latestPath)) {
          fs.copyFileSync(bridgePath, latestPath);
        }
      }
    }
  } catch {
    // Preserving a hand-edited script is best-effort; never block the install.
  }

  try {
    fs.writeFileSync(bridgePath, STAMPED_BRIDGE, { mode: 0o755 });
    return 'installed';
  } catch {
    return fs.existsSync(bridgePath) ? 'stale' : 'absent';
  }
}

// Step 2: never fall through to a write when settings.json cannot be parsed.
type SettingsRead =
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: string }
  | { kind: 'ok'; settings: Record<string, unknown> };

function readSettings(): SettingsRead {
  const { settingsPath } = claudePaths();
  if (!fs.existsSync(settingsPath)) {
    return { kind: 'missing' };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'unreadable', error: 'settings.json is not a JSON object' };
    }
    return { kind: 'ok', settings: parsed as Record<string, unknown> };
  } catch (err) {
    return { kind: 'unreadable', error: err instanceof Error ? err.message : String(err) };
  }
}

// Step 3: four cases, not two. Anything that is not a well-formed object with a
// string command counts as foreign — a bare string, an array, a nested object.
function classifyStatusLine(
  settings: Record<string, unknown>,
  bridgePath: string
): { owner: 'ours' | 'empty' | 'foreign'; command: string | null } {
  const raw = settings.statusLine;

  if (raw === undefined || raw === null) {
    return { owner: 'empty', command: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { owner: 'foreign', command: typeof raw === 'string' ? raw : JSON.stringify(raw) };
  }

  const command = (raw as Record<string, unknown>).command;
  if (command === undefined || command === null) {
    return { owner: 'empty', command: null };
  }
  if (typeof command !== 'string') {
    return { owner: 'foreign', command: JSON.stringify(command) };
  }
  if (command === bridgePath) {
    return { owner: 'ours', command };
  }
  return { owner: 'foreign', command };
}

function extensionVersion(): string {
  return vscode.extensions.getExtension('MakingAIpractical.claude-code-fuel-gauge')
    ?.packageJSON?.version ?? 'unknown';
}

// Step 6: the backup lives in globalStorageUri, which no version of Brain Drain prunes.
function backupPath(context: vscode.ExtensionContext): string {
  return path.join(context.globalStorageUri.fsPath, 'statusline-backup.json');
}

function readBackups(context: vscode.ExtensionContext): StatusLineBackup[] {
  try {
    const raw = fs.readFileSync(backupPath(context), 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Append rather than "first capture wins", so Restore never hands back a value
// that predates a change the user made deliberately.
// Returns false when nothing was saved. The caller that is about to replace
// somebody else's command must honour that: the modal promises the existing
// command is kept, and a takeover with no restorable copy breaks the promise.
function recordBackup(context: vscode.ExtensionContext, previous: unknown, command: string | null): boolean {
  try {
    fs.mkdirSync(context.globalStorageUri.fsPath, { recursive: true });
    const entries = readBackups(context);
    const newest = entries[entries.length - 1];
    if (newest && newest.previousCommandString === command) {
      return true; // Unchanged since the last capture.
    }
    entries.push({
      capturedAt: new Date().toISOString(),
      capturedByVersion: extensionVersion(),
      previousStatusLine: previous ?? null,
      previousCommandString: command,
    });
    fs.writeFileSync(backupPath(context), JSON.stringify(entries, null, 2) + '\n');
    return true;
  } catch {
    // Never silent, and never ignored by a caller about to overwrite something.
    void vscode.window.showWarningMessage(
      'Brain Drain: could not save a backup of your existing status line.'
    );
    return false;
  }
}

// Step 7: in-place write, object spread. Temp-plus-rename was rejected: it severs
// symlinked dotfiles and widens 0600 to 0644.
// Returns false rather than throwing: both callers sit inside a void'd async,
// where an exception is swallowed and the user is told nothing at all.
function writeStatusLine(settings: Record<string, unknown>, bridgePath: string): boolean {
  const { settingsPath } = claudePaths();
  const existing =
    settings.statusLine && typeof settings.statusLine === 'object' && !Array.isArray(settings.statusLine)
      ? (settings.statusLine as Record<string, unknown>)
      : {};
  settings.statusLine = { ...existing, type: 'command', command: bridgePath };
  try {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
    return true;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(
      `Brain Drain: could not write ~/.claude/settings.json (${reason}). Your status line was not changed.`
    );
    return false;
  }
}

// Step 8: activate() runs per window. One dialog, not four.
const MODAL_LOCK_MS = 60 * 1000;

function claimModalLock(context: vscode.ExtensionContext): boolean {
  const key = 'fuel-gauge.statusLineModalLock';
  const last = context.globalState.get<number>(key, 0);
  const now = Date.now();
  if (now - last < MODAL_LOCK_MS) {
    return false;
  }
  void context.globalState.update(key, now);
  return true;
}

// The one-click mod offer (MC-5948, agreed 25 Oct
// 2026). Before Brain Drain takes Claude Code's status line it asks once
// whether to install the Brain Drain mod instead, which feeds the gauge without
// the slot. Asked only where the mod was tested (Claude Code 2.1.327 or newer, read
// from `claude --version`); never when the user ran Connect, or when the mod
// already writes. Install opens a visible terminal with the two plugin
// commands, then leaves settings.json alone for a day: if the mod has not
// written by then, the next activation takes today's path. "Use the status
// line" is today's path and is never asked again. Dismissing it asks again at
// the next activation and takes nothing now.
const MOD_OFFER_KEY = 'fuel-gauge.modOffer';
const MOD_OFFER_AT_KEY = 'fuel-gauge.modOfferAt';
// When the mod was last seen writing the session files here (ms). Set whenever
// it is; cleared by Connect Status Line, the user's word that the bridge is wanted.
const MOD_SEEN_KEY = 'fuel-gauge.modSeenAt';
const MOD_GRACE_MS = 24 * 60 * 60 * 1000;
const MOD_MIN_CLAUDE: readonly number[] = [2, 1, 327];
const MOD_MARKETPLACE = 'makingaipractical/brain-drain-for-claude-code';
const MOD_PLUGIN = 'brain-drain@brain-drain';
const MOD_OFFER_TEXT =
  'Brain Drain can read your session through a Claude Code mod and leave your status line alone. Install it?';
const MOD_INSTALL = 'Install the mod';
const MOD_USE_STATUS_LINE = 'Use the status line';

/** `claude --version` as [major, minor, patch] and the claude that answered, or undefined when none answers within 3 s. */
function readClaudeVersion(): Promise<{ version: number[]; bin: string } | undefined> {
  const home = os.homedir();
  const candidates = ['claude', path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude')];
  const tryOne = (i: number): Promise<{ version: number[]; bin: string } | undefined> => {
    if (i >= candidates.length) { return Promise.resolve(undefined); }
    return new Promise((resolve) => {
      execFile(candidates[i], ['--version'], { timeout: 3000 }, (err, stdout) => {
        const m = err ? null : /(\d+)\.(\d+)\.(\d+)/.exec(String(stdout));
        if (m) { resolve({ version: [Number(m[1]), Number(m[2]), Number(m[3])], bin: candidates[i] }); }
        else { resolve(tryOne(i + 1)); }
      });
    });
  };
  return tryOne(0);
}

/** A word for a POSIX shell: kept bare when it holds only safe characters, else single-quoted. */
function shellWord(w: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

function versionAtLeast(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    const a = v[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) { return a > b; }
  }
  return true;
}

/** 'proceed': take today's path. 'proceed-locked': the same, and this window
 *  already holds the dialog lock. 'leave': touch nothing this activation. */
async function offerMod(context: vscode.ExtensionContext): Promise<'proceed' | 'proceed-locked' | 'leave'> {
  const answer = context.globalState.get<string>(MOD_OFFER_KEY);
  if (answer === MOD_USE_STATUS_LINE) { return 'proceed'; }
  if (answer === MOD_INSTALL) {
    const at = context.globalState.get<number>(MOD_OFFER_AT_KEY, 0) || 0;
    return Date.now() - at < MOD_GRACE_MS ? 'leave' : 'proceed';
  }
  // Windows: the install line is written for a POSIX shell, and Windows
  // PowerShell 5.1 rejects it, so the offer is not made there (review of 22 Nov).
  if (process.platform === 'win32') { return 'proceed'; }
  const found = await readClaudeVersion();
  if (!found || !versionAtLeast(found.version, MOD_MIN_CLAUDE)) { return 'proceed'; }
  if (!claimModalLock(context)) { return 'leave'; } // another window is asking

  const choice = await vscode.window.showInformationMessage(MOD_OFFER_TEXT, MOD_INSTALL, MOD_USE_STATUS_LINE);
  if (choice === undefined) { return 'leave'; }
  await context.globalState.update(MOD_OFFER_KEY, choice);
  if (choice === MOD_USE_STATUS_LINE) { return 'proceed-locked'; }

  await context.globalState.update(MOD_OFFER_AT_KEY, Date.now());
  const terminal = vscode.window.createTerminal({ name: 'Brain Drain' });
  terminal.show();
  // The claude that answered the version check, so a fallback install folder
  // works too; `;` so the install still runs when the marketplace is already added.
  const bin = shellWord(found.bin);
  terminal.sendText(`${bin} plugin marketplace add ${MOD_MARKETPLACE}; ${bin} plugin install ${MOD_PLUGIN}`);
  void vscode.window.showInformationMessage(
    'Brain Drain: installing the mod in the Brain Drain terminal. Start a new Claude Code session ' +
    'when it has finished, and the gauge reads it from there. Brain Drain leaves your status line alone.'
  );
  return 'leave';
}

// Steps 3-5: the only function permitted to write ~/.claude/settings.json.
async function ensureStatusLineWired(context: vscode.ExtensionContext, force = false) {
  const { bridgePath, settingsPath } = claudePaths();
  const config = vscode.workspace.getConfiguration('fuel-gauge');

  if (!force && config.get<boolean>('manageStatusLine', true) === false) {
    statusLineOwner = 'optout';
    return;
  }

  const read = readSettings();

  if (read.kind === 'unreadable') {
    statusLineOwner = 'unknown';
    const open = 'Open settings.json';
    const choice = await vscode.window.showErrorMessage(
      `Brain Drain: could not read ~/.claude/settings.json (${read.error}). Nothing was changed.`,
      open
    );
    if (choice === open) {
      void vscode.window.showTextDocument(vscode.Uri.file(settingsPath));
    }
    return;
  }

  let settings = read.kind === 'ok' ? read.settings : {};
  let state = classifyStatusLine(settings, bridgePath);

  if (state.owner === 'ours') {
    statusLineOwner = 'ours';
    foreignCommand = null;
    return; // The path every existing install takes. No write, no dialog.
  }

  // The mod already feeds the gauge, so taking the user's status line would buy
  // nothing (mod research, A6 item 3). Connect still works when asked for.
  if (force) {
    // Connect Status Line: the mark is cleared below once the bridge is
    // written, not here, so a cancelled Replace keeps it.
  } else {
    const writing = newestModFile(['fuel-gauge']);
    if (writing) {
      await recordModSighting(writing.mtimeMs, true);
      statusLineOwner = 'mod';
      foreignCommand = state.command ?? null;
      return;
    }
    if (context.globalState.get<number>(MOD_SEEN_KEY)) {
      // The mod fed the gauge here before and no session file of its is left.
      // Taking the slot now would go against the offer's own words ("leave your
      // status line alone"), so it stays the mod's (MC-8383).
      statusLineOwner = 'mod-quiet';
      foreignCommand = state.command ?? null;
      return;
    }
  }

  let lockHeld = false;
  if (!force) {
    const offer = await offerMod(context);
    if (offer === 'leave') {
      const answer = context.globalState.get<string>(MOD_OFFER_KEY);
      statusLineOwner = answer === MOD_INSTALL ? 'mod-installing' : 'unknown';
      foreignCommand = state.command ?? null;
      return;
    }
    lockHeld = offer === 'proceed-locked';
    // The offer can stay open for hours, and Claude Code writes settings.json
    // meanwhile. Read it again, so the write below starts from what is there now
    // and a status line set meanwhile is asked about, not replaced (review of 22 Nov).
    const again = readSettings();
    if (again.kind === 'unreadable') {
      statusLineOwner = 'unknown';
      return;
    }
    settings = again.kind === 'ok' ? again.settings : {};
    state = classifyStatusLine(settings, bridgePath);
    if (state.owner === 'ours') {
      statusLineOwner = 'ours';
      foreignCommand = null;
      return;
    }
  }

  if (state.owner === 'empty') {
    // An empty slot holds nothing that can be lost, so a failed backup does not
    // stop the connection here — it only costs the Undo, which needs a saved
    // entry to put the slot back the way it was.
    const backedUp = recordBackup(context, settings.statusLine, null);
    if (!writeStatusLine(settings, bridgePath)) {
      return;
    }
    statusLineOwner = 'ours';
    // The bridge holds the slot now, so the mod no longer does. Cleared before
    // the toast, which can stay unanswered for the rest of the session.
    await forgetModSighting(context);
    if (!backedUp) {
      void vscode.window.showInformationMessage(
        'Brain Drain: status line connected. Restart Claude Code to see context usage.'
      );
      return;
    }
    const undo = 'Undo';
    const choice = await vscode.window.showInformationMessage(
      'Brain Drain: status line connected. Restart Claude Code to see context usage.',
      undo
    );
    if (choice === undo) {
      await restoreStatusLine(context, true);
    }
    return;
  }

  // Foreign command.
  statusLineOwner = 'foreign';
  foreignCommand = state.command;

  if (!force && !lockHeld && !claimModalLock(context)) {
    return; // Another window is already asking.
  }

  const replace = 'Replace';
  const notNow = 'Not now';
  const choice = await vscode.window.showWarningMessage(
    'Brain Drain needs Claude Code’s status line slot, which is already in use.',
    {
      modal: true,
      detail:
        `Your current status line command is:\n\n  ${state.command}\n\n` +
        'Brain Drain would replace it in ~/.claude/settings.json. Your command will be ' +
        'saved first, and "Brain Drain: Restore Previous Status Line" puts it back at any time.\n\n' +
        'Claude Code allows only one status line command, so the two cannot run at once.',
    },
    replace,
    notNow
  );

  // Step 5: Escape returns undefined and must mean "ask again next activation".
  if (choice === undefined) {
    return;
  }

  if (choice === notNow) {
    await config.update('manageStatusLine', false, vscode.ConfigurationTarget.Global);
    statusLineOwner = 'optout';
    void vscode.window.showInformationMessage(
      'Brain Drain: leaving your status line alone. Run "Brain Drain: Connect Status Line" ' +
      'if you change your mind.'
    );
    return;
  }

  // Step 4: re-read and re-check before writing. Closes the read-modify-write window.
  const recheck = readSettings();
  if (recheck.kind !== 'ok' && recheck.kind !== 'missing') {
    void vscode.window.showErrorMessage(
      'Brain Drain: ~/.claude/settings.json changed and can no longer be read. Nothing was changed.'
    );
    return;
  }
  const fresh = recheck.kind === 'ok' ? recheck.settings : {};
  const freshState = classifyStatusLine(fresh, bridgePath);
  if (freshState.command !== state.command) {
    void vscode.window.showWarningMessage(
      'Brain Drain: your status line changed while the dialog was open, so nothing was changed. ' +
      'Run "Brain Drain: Connect Status Line" to try again.'
    );
    return;
  }

  // The modal told the user their command would be saved first. If it was not,
  // we do not take the slot — a takeover with nothing to restore from is
  // exactly the damage this whole flow exists to prevent.
  if (!recordBackup(context, fresh.statusLine, state.command)) {
    void vscode.window.showWarningMessage(
      'Brain Drain: your status line was left alone, because the backup could not be saved.'
    );
    return;
  }
  if (!writeStatusLine(fresh, bridgePath)) {
    return;
  }
  statusLineOwner = 'ours';
  foreignCommand = null;
  await forgetModSighting(context);
  void vscode.window.showInformationMessage(
    'Brain Drain: status line connected. Restart Claude Code to see context usage.'
  );
}

async function restoreStatusLine(context: vscode.ExtensionContext, silent = false) {
  const { bridgePath, settingsPath } = claudePaths();
  const entries = readBackups(context);
  const backup = entries[entries.length - 1];

  if (!backup) {
    void vscode.window.showInformationMessage(
      'Brain Drain: no saved status line to restore. Nothing was changed.'
    );
    return;
  }

  const read = readSettings();
  if (read.kind === 'unreadable') {
    void vscode.window.showErrorMessage(
      `Brain Drain: could not read ~/.claude/settings.json (${read.error}). Nothing was changed.`
    );
    return;
  }
  const settings = read.kind === 'ok' ? read.settings : {};
  const current = classifyStatusLine(settings, bridgePath);

  if (!silent) {
    const restore = 'Restore';
    const choice = await vscode.window.showWarningMessage(
      'Restore your previous Claude Code status line?',
      {
        modal: true,
        detail:
          `This will set:\n\n  ${backup.previousCommandString ?? '(no status line)'}\n\n` +
          `replacing:\n\n  ${current.command ?? '(no status line)'}\n\n` +
          'Brain Drain will stop managing the status line and its readouts will go dark.',
      },
      restore
    );
    if (choice !== restore) {
      return;
    }
  }

  if (backup.previousStatusLine === null || backup.previousStatusLine === undefined) {
    delete settings.statusLine;
  } else {
    settings.statusLine = backup.previousStatusLine;
  }

  try {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Brain Drain: could not write ~/.claude/settings.json (${err instanceof Error ? err.message : String(err)}).`
    );
    return;
  }

  await vscode.workspace
    .getConfiguration('fuel-gauge')
    .update('manageStatusLine', false, vscode.ConfigurationTarget.Global);
  statusLineOwner = 'optout';
  foreignCommand = backup.previousCommandString;
  restoredAt = Date.now() / 1000;
  await context.globalState.update(RESTORED_AT_KEY, restoredAt);
  releaseTracking();
  updateStatus();

  void vscode.window.showInformationMessage(
    'Brain Drain: previous status line restored. Restart Claude Code to apply.'
  );
}

// Step 9: read-only diagnostics, so "my gauge is dark" becomes a paste.
// One channel for the life of the extension: creating one per run left a
// duplicate entry in the Output panel's list each time (#4952).
let diagnosticsChannel: vscode.OutputChannel | undefined;
function showBridgeStatus() {
  const { bridgePath, settingsPath, claudeDir } = claudePaths();
  diagnosticsChannel ??= vscode.window.createOutputChannel('Brain Drain for Claude Code');
  const out = diagnosticsChannel;
  const lines: string[] = [];
  const add = (k: string, v: string) => lines.push(`${k.padEnd(28)} ${v}`);

  add('Extension version', extensionVersion());

  try {
    const st = fs.statSync(bridgePath);
    add('Bridge script', `present, modified ${st.mtime.toISOString()}`);
    add('Bridge matches this version', fs.readFileSync(bridgePath, 'utf-8') === STAMPED_BRIDGE ? 'yes' : 'NO');
  } catch {
    add('Bridge script', 'MISSING');
  }

  const read = readSettings();
  if (read.kind === 'unreadable') {
    add('~/.claude/settings.json', `UNREADABLE — ${read.error}`);
  } else if (read.kind === 'missing') {
    add('~/.claude/settings.json', 'does not exist');
  } else {
    const state = classifyStatusLine(read.settings, bridgePath);
    add('~/.claude/settings.json', 'parsed OK');
    add('statusLine.command', state.command ?? '(none)');
    add('Owned by Brain Drain', state.owner === 'ours' ? 'yes' : 'no');
  }

  // CLAUDE_CONFIG_DIR moves "all settings, session history, and plugins" off
  // ~/.claude (Claude Code's env-vars docs, read 15 October 2026), so sessions
  // started with it never run the status line wired above (#4949). VS Code
  // sees the variable only when a shell that set it launched VS Code, so its
  // absence here says nothing about an alias such as `claude-work`. Read-only.
  const configDirEnv = process.env.CLAUDE_CONFIG_DIR;
  if (configDirEnv && path.resolve(configDirEnv) !== path.resolve(claudeDir)) {
    let verdict = 'no readable settings.json there, so its sessions are not shown';
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(configDirEnv, 'settings.json'), 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        verdict = classifyStatusLine(parsed, bridgePath).owner === 'ours'
          ? 'its settings.json runs our bridge'
          : 'its settings.json does not run our bridge, so its sessions are not shown';
      }
    } catch {
      // Missing or unparseable: the verdict above stands.
    }
    add('CLAUDE_CONFIG_DIR', `${configDirEnv} — ${verdict}`);
  } else {
    add('CLAUDE_CONFIG_DIR', 'not set where VS Code was started');
  }

  add('manageStatusLine setting', String(
    vscode.workspace.getConfiguration('fuel-gauge').get<boolean>('manageStatusLine', true)
  ));
  add('In-memory owner', statusLineOwner);

  // Whether the Brain Drain mod is writing, in either folder it uses: it writes
  // to fuel-gauge-mod/ while the status line runs our bridge, to fuel-gauge/
  // otherwise. Read-only.
  const modFile = newestModFile(['fuel-gauge', 'fuel-gauge-mod']);
  add('Brain Drain mod', modFile
    ? `wrote ${modFile.folder}/${modFile.file} ${Math.round((Date.now() - modFile.mtimeMs) / 60000)} min ago`
    : 'no session file from the mod in the last 36 hours');

  // What that means for the status line (#4960, #5316). Every line takes the
  // slot's owner from the fresh read of settings.json above, and whether the
  // mod is writing from the file check and the stored sighting, never from the
  // in-memory owner alone: that is set at activation and by Connect and
  // Restore, and goes stale when a session ends and its file is deleted, or
  // when settings.json changes underneath this window (MC-8494).
  const freshOwner = read.kind === 'ok' ? classifyStatusLine(read.settings, bridgePath).owner : undefined;
  const modHolds = statusLineOwner === 'mod' || statusLineOwner === 'mod-quiet' || statusLineOwner === 'mod-installing';
  const seen = modSeenStore?.get<number>(MOD_SEEN_KEY, 0) || 0;
  if (freshOwner === 'ours' && newestModFile(['fuel-gauge-mod'])) {
    add('Status line', 'the mod is writing, so the bridge is not needed: Brain Drain: Restore Previous ' +
      'Status Line gives your own status line back, and the mod then feeds the gauge.');
  } else if (freshOwner === 'ours') {
    // The bridge holds the slot: nothing to explain.
  } else if (modHolds && newestModFile(['fuel-gauge'])) {
    add('Status line', 'left alone: the mod has written a session file in the last 36 hours, so Brain ' +
      'Drain did not ask for Claude Code\'s status line. Brain Drain: Connect Status Line takes it.');
  } else if (seen && (modHolds || statusLineOwner === 'foreign')) {
    add('Status line', `left alone: the mod fed the gauge here before (last noted ${ago(seen)}), ` +
      'so Brain Drain does not take Claude Code\'s status line on its own. If you removed the mod, ' +
      'or it does not run for this project, Brain Drain: Connect Status Line connects the bridge instead.');
  } else if (statusLineOwner === 'mod-installing') {
    add('Status line', 'left alone for a day after you chose to install the mod; if the mod has not ' +
      'written a session file by then, Brain Drain asks for the status line again. Brain Drain: ' +
      'Connect Status Line takes it now.');
  }

  // Two settings switch a custom status line off without a word (#4946; the
  // statusline docs' troubleshooting section, 31 August):
  // allowManagedHooksOnly in managed settings, and disableAllHooks anywhere.
  // Read from the files we can see; MDM profiles and server-managed policy
  // are not files here, so a clean result is not proof.
  const hookBlockers: string[] = [];
  const noteHookBlockers = (p: string, parsed: Record<string, unknown>, managed: boolean) => {
    if (parsed.disableAllHooks === true) {
      hookBlockers.push(`${p} sets disableAllHooks`);
    }
    if (managed && parsed.allowManagedHooksOnly === true) {
      hookBlockers.push(`${p} sets allowManagedHooksOnly`);
    }
  };
  if (read.kind === 'ok') {
    noteHookBlockers(settingsPath, read.settings, false);
  }
  // Claude Code reads managed-settings.json and an optional managed-settings.d/
  // folder in this system directory: /Library/Application Support/ClaudeCode/
  // on macOS, /etc/claude-code/ on Linux and WSL, C:\Program Files\ClaudeCode\
  // on Windows (managed-settings docs, read 15 October 2026). The .d files are
  // read in sorted order.
  const managedDir = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode'
    : process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode'
      : '/etc/claude-code';
  const managedFiles = [path.join(managedDir, 'managed-settings.json')];
  try {
    const dropIn = path.join(managedDir, 'managed-settings.d');
    for (const f of fs.readdirSync(dropIn).filter((f) => f.endsWith('.json')).sort()) {
      managedFiles.push(path.join(dropIn, f));
    }
  } catch {
    // No managed-settings.d folder is the normal case.
  }
  for (const p of managedFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (parsed && typeof parsed === 'object') { noteHookBlockers(p, parsed, true); }
    } catch {
      // No managed settings file is the normal case.
    }
  }

  // A project-level statusLine outranks ~/.claude and would silently win
  // (settings docs: "A key set at a higher level overrides the same key set
  // lower down"; both project files sit above the user file). Kept for the
  // no-session line below, which is where someone looking for a dark gauge
  // reads. Reported only; nothing writes to these files (#4950).
  const projectStatusLines: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    for (const name of ['settings.json', 'settings.local.json']) {
      const p = path.join(folder.uri.fsPath, '.claude', name);
      try {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (parsed && typeof parsed === 'object' && 'statusLine' in parsed) {
          add('OVERRIDES US', `${p} also sets statusLine`);
          // A project that points at our own bridge is not why the gauge is dark.
          if (classifyStatusLine(parsed, bridgePath).owner === 'foreign') { projectStatusLines.push(p); }
        }
        if (parsed && typeof parsed === 'object') { noteHookBlockers(p, parsed, false); }
      } catch {
        // Absent or unparseable project settings are not our problem to report.
      }
    }
  }
  add('Hooks and status line', hookBlockers.length === 0
    ? 'not switched off in any settings file we can read'
    : `SWITCHED OFF — ${hookBlockers.join('; ')}. Claude Code then runs no custom status line, ours included`);

  try {
    const dir = path.join(claudeDir, 'fuel-gauge');
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json') && !META_FILES.has(f))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    if (files.length) {
      const ageMin = Math.round((Date.now() - files[0].m) / 60000);
      add('Newest session file', `${files[0].f} (${ageMin} min old)`);
    } else {
      add('Newest session file', 'none — no session has written yet');
    }
    add('Session files', String(files.length));
  } catch {
    add('Session directory', 'MISSING');
  }
  // With the status bar items hidden when nothing matches, this is the only
  // place that answers "why is my gauge not there?".
  const roots = workspaceFolderPaths();
  if (roots.length === 0) {
    add('This workspace', 'no folder is open, so no session can be matched to it');
  } else {
    add('This workspace', roots.join(', '));
    // The same choice the gauge makes: the newest matching session, the
    // bridge's file before the mod's copy of the same session.
    let matched: string | undefined;
    let newest: { data: ContextStatus; folder: string } | undefined;
    for (const c of readSessionCandidatesWithFolder()) {
      if (matchesWorkspace(c.data, roots) && (!newest || c.data.timestamp > newest.data.timestamp)) { newest = c; }
    }
    if (newest) {
      matched = newest.folder === SESSION_FOLDERS[0]
        ? `${newest.data.session_id}.json`
        : `${newest.folder}/${newest.data.session_id}.json — written by the mod; the status line did not run for this session, so the bridge has no file for it`;
    }
    add('Session for this workspace', matched ?? (projectStatusLines.length > 0
      ? `NONE — the gauge is hidden in this window. ${projectStatusLines.join(' and ')} ` +
        'sets a status line of its own, and Claude Code runs that one instead of Brain Drain\'s ' +
        'for sessions started in this folder. Remove statusLine from that file to bring the ' +
        'gauge back; Brain Drain does not change project settings.'
      : 'NONE — the gauge is hidden in this window. ' +
        'Claude Code sessions are matched by the folder they were started in, so a session ' +
        'started in a different folder will not appear here.'));
  }

  try {
    execFileSync('python3', ['--version'], { stdio: 'pipe' });
    add('python3', 'found');
  } catch {
    add('python3', 'NOT FOUND — the bridge cannot parse payloads without it');
  }

  out.clear();
  out.appendLine('Brain Drain for Claude Code — diagnostics');
  out.appendLine('');
  lines.forEach((l) => out.appendLine(l));
  out.show();
}

function cleanupStaleSessions() {
  const fuelGaugeDir = path.join(os.homedir(), '.claude', 'fuel-gauge');
  if (!fs.existsSync(fuelGaugeDir)) {
    return;
  }

  const maxAgeMs = 36 * 60 * 60 * 1000;
  const cutoff = Date.now() - maxAgeMs;

  const files = listSessionFiles(fuelGaugeDir);
  for (const file of files) {
    try {
      const filePath = path.join(fuelGaugeDir, file);
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < cutoff) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // Skip files that can't be read or deleted
    }
  }

  // Bridge temp files are named <session>.json.<pid>.tmp and renamed into place
  // immediately. Anything still here an hour later is from a run that died
  // mid-write, and nothing will ever collect it otherwise.
  try {
    const tmpCutoff = Date.now() - (60 * 60 * 1000);
    for (const file of fs.readdirSync(fuelGaugeDir)) {
      if (!file.endsWith('.tmp')) { continue; }
      const tmpPath = path.join(fuelGaugeDir, file);
      try {
        if (fs.statSync(tmpPath).mtimeMs < tmpCutoff) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Skip
      }
    }
  } catch {
    // Directory listing is best-effort
  }

  // Trim bridge log to last 50 lines
  const logPath = path.join(fuelGaugeDir, 'bridge.log');
  try {
    if (fs.existsSync(logPath)) {
      const lines = fs.readFileSync(logPath, 'utf-8').split('\n');
      if (lines.length > 50) {
        fs.writeFileSync(logPath, lines.slice(-50).join('\n'));
      }
    }
  } catch {
    // Log trimming is best-effort
  }
}

function startPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
  }

  const config = vscode.workspace.getConfiguration('fuel-gauge');
  // Clamped: an unclamped 0, a negative, or a non-number turned this into a
  // full directory scan every millisecond — the one setting a user can get
  // wrong and burn a core with.
  const configured = config.get<number>('pollInterval', 15);
  const intervalSeconds = Number.isFinite(configured)
    ? Math.min(Math.max(configured as number, 5), 3600)
    : 15;

  updateStatus();
  pollTimer = setInterval(updateStatus, intervalSeconds * 1000);
}

/** True when the session was started in one of this window's folders or below
 *  one. Every root of a multi-root workspace counts: up to 0.10.0 only the first
 *  was matched, so a session in a second root kept the gauge hidden while the
 *  wrong-folder check called it the right place (#5396). */
function matchesWorkspace(data: ContextStatus, roots: string[]): boolean {
  // Prefer project_dir (stable launch directory) over cwd (can change mid-session)
  const dir = data.project_dir || data.cwd;
  if (typeof dir !== 'string') { return false; }
  return roots.some((root) => dir === root || dir.startsWith(root + '/'));
}

/** Reads one session's file: the bridge's in ~/.claude/fuel-gauge/ first, else
 *  the mod's in ~/.claude/fuel-gauge-mod/. Throws when neither is readable. */
function readSessionFile(sessionId: string): ContextStatus {
  let firstError: unknown;
  for (const folder of SESSION_FOLDERS) {
    let data: ContextStatus;
    try {
      const raw = fs.readFileSync(path.join(os.homedir(), '.claude', folder, `${sessionId}.json`), 'utf-8');
      data = JSON.parse(raw) as ContextStatus;
    } catch (err) {
      if (firstError === undefined) { firstError = err; }
      // Only a missing file sends the read on to the mod's copy. A bridge file
      // caught half-written is the bridge's, and the next poll reads it.
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') { break; }
      continue;
    }
    // The locked session obeys the same filters as the scan: an old mod copy
    // must not keep a gauge up that 0.9.3 would have released and hidden.
    if (!mayDraw(sessionId, data, folder)) { throw new Error(`${folder}/${sessionId}.json is not drawn`); }
    return data;
  }
  throw firstError;
}

/** False for a file the gauge must not draw: one written no later than its
 *  session's end, or a mod copy older than 36 hours (nothing prunes
 *  fuel-gauge-mod/; the bridge's own files are cleaned up at that age by
 *  cleanupStaleSessions). */
function mayDraw(sessionId: string, data: ContextStatus, folder: string): boolean {
  if (!data || typeof data !== 'object') { return false; }
  const endedAt = endedSessions.get(sessionId);
  if (endedAt !== undefined && !(data.timestamp > endedAt)) { return false; }
  return folder === SESSION_FOLDERS[0] || data.timestamp > Date.now() / 1000 - 36 * 60 * 60;
}

/** Every session file the gauge may draw, one per session. The bridge's file
 *  comes first: whoever holds the status line writes, and while that is our
 *  bridge the mod writes its copy to fuel-gauge-mod/ instead (#4956). The mod's
 *  copy is drawn only for a session the bridge has no file for, one the status
 *  line does not run for while the mod's hooks do (Anthropic's chat panel runs
 *  no status line, #4987). A bridge file missing after its session ended is no
 *  sign of that: clearTracking deletes it (#5396). */
function readSessionCandidates(): ContextStatus[] {
  return readSessionCandidatesWithFolder().map((c) => c.data);
}

/** readSessionCandidates, with the folder each file came from, less the files
 *  mayDraw refuses. */
function readSessionCandidatesWithFolder(): { data: ContextStatus; folder: string }[] {
  const seen = new Set<string>();
  const out: { data: ContextStatus; folder: string }[] = [];
  for (const folder of SESSION_FOLDERS) {
    const dir = path.join(os.homedir(), '.claude', folder);
    let files: string[];
    try { files = listSessionFiles(dir); } catch { continue; } // no directory yet
    for (const file of files) {
      const id = file.slice(0, -'.json'.length);
      if (seen.has(id)) { continue; }
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')) as ContextStatus;
        if (!data || typeof data !== 'object') { continue; }
        seen.add(id);
        if (mayDraw(id, data, folder)) { out.push({ data, folder }); }
      } catch {
        // Half-written: it heals on the next write. The other folder's copy of
        // the same session may still be read below.
      }
    }
  }
  return out;
}

function findMatchingSession(): ContextStatus | undefined {
  const roots = workspaceFolderPaths();
  if (roots.length === 0) {
    return undefined;
  }

  // Tier 1: Locked onto a specific session — read directly, no scanning
  if (trackedSessionId) {
    try {
      const data = readSessionFile(trackedSessionId);

      // If the file hasn't updated since last poll, check whether /clear
      // (or similar) created a new session for this workspace
      if (lastTrackedTimestamp !== undefined && data.timestamp === lastTrackedTimestamp) {
        const hasNewer = readSessionCandidates().some((other) =>
          other.session_id !== trackedSessionId &&
          matchesWorkspace(other, roots) &&
          other.timestamp > data.timestamp);
        if (hasNewer) {
          // Release session lock but keep claudeStartTime (terminal still alive)
          trackedSessionId = undefined;
          lastTrackedTimestamp = undefined;
          // Fall through to Tier 2/3 for rediscovery
        } else {
          return data;
        }
      } else {
        lastTrackedTimestamp = data.timestamp;
        return data;
      }
    } catch {
      // Unreadable or half-written — drop the lock and rediscover via Tier 3,
      // but never delete: the file is the bridge's, not ours.
      releaseTracking();
    }
  }

  const candidates = readSessionCandidates();

  // Tier 2: Claude started, waiting to discover session file
  if (claudeStartTime) {
    const startTimeSec = (claudeStartTime / 1000) - 30; // 30s grace for clock skew
    let newestMatch: ContextStatus | undefined;

    for (const data of candidates) {
      if (matchesWorkspace(data, roots) && data.timestamp >= startTimeSec) {
        if (!newestMatch || data.timestamp > newestMatch.timestamp) {
          newestMatch = data;
        }
      }
    }

    if (newestMatch) {
      trackedSessionId = newestMatch.session_id;
      lastTrackedTimestamp = newestMatch.timestamp;
      return newestMatch;
    }

    // Not found yet — keep waiting (return nothing rather than wrong session)
    return undefined;
  }

  // Tier 3: Fallback — scan all, match workspace, pick newest
  let bestMatch: ContextStatus | undefined;
  for (const data of candidates) {
    if (matchesWorkspace(data, roots)) {
      if (!bestMatch || data.timestamp > bestMatch.timestamp) {
        bestMatch = data;
      }
    }
  }

  return bestMatch;
}

/** Keeps the mod's sighting (MOD_SEEN_KEY) from the regular scan too, not only
 *  at activation: a mod that starts writing after this window opened would
 *  otherwise go unrecorded, and the next start after a long break would take
 *  the slot (MC-8383). The scan checks at most once an hour. */
let modSeenStore: vscode.Memento | undefined;
let lastModCheckMs = 0;
function noteModSighting(found: unknown) {
  if (!modSeenStore || !found) { return; }
  const f = found as { writer?: unknown; session_id?: unknown };
  if (f.writer !== 'mod' || typeof f.session_id !== 'string') { return; }
  if (Date.now() - lastModCheckMs < 60 * 60 * 1000) { return; }
  lastModCheckMs = Date.now();
  noteModFile(f.session_id, false);
}

/** Records a sighting when ~/.claude/fuel-gauge/<session>.json was written by
 *  the mod and settings.json, read now, shows the slot is not the bridge's. The
 *  mod writes that folder only then; a copy in fuel-gauge-mod/, or one left over
 *  from before Connect, says nothing about who holds the slot. The fresh read
 *  stands in for the in-memory owner, which another window can make stale. */
function noteModFile(sessionId: string, always: boolean) {
  if (!modSeenStore) { return; }
  let data: { writer?: unknown; timestamp?: unknown };
  try {
    data = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'fuel-gauge', `${sessionId}.json`), 'utf-8'));
  } catch { return; }
  if (!data || data.writer !== 'mod' || typeof data.timestamp !== 'number') { return; }
  const read = readSettings();
  if (read.kind === 'unreadable') { return; }
  const owner = classifyStatusLine(read.kind === 'ok' ? read.settings : {}, claudePaths().bridgePath).owner;
  if (owner === 'ours') { return; }
  void recordModSighting(data.timestamp * 1000, always);
  if (statusLineOwner === 'mod-quiet') { statusLineOwner = 'mod'; }
}

/** Stores when the mod last wrote (ms, the file's own time). Unless `always`,
 *  only when that is an hour or more past the stored time, to spare writes. */
async function recordModSighting(atMs: number, always: boolean) {
  if (!modSeenStore) { return; }
  atMs = Math.min(atMs, Date.now()); // a file stamped in the future
  const last = modSeenStore.get<number>(MOD_SEEN_KEY, 0) || 0;
  if (atMs <= last || (!always && atMs - last < 60 * 60 * 1000)) { return; }
  await modSeenStore.update(MOD_SEEN_KEY, atMs);
}

/** The bridge holds the slot now, so the mod no longer does. */
async function forgetModSighting(context: vscode.ExtensionContext) {
  await context.globalState.update(MOD_SEEN_KEY, undefined);
}

/** "5 min ago", "3 hours ago", "2 days ago". */
function ago(ms: number): string {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (min < 60) { return `${min} min ago`; }
  const hours = Math.round(min / 60);
  if (hours < 24) { return `${hours} hour${hours === 1 ? '' : 's'} ago`; }
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function updateStatus() {
  try {
    const found = findMatchingSession();
    noteModSighting(found);
    cachedData = found && found.timestamp <= restoredAt ? undefined : withModCompaction(found);
    renderStatus();
  } catch {
    // Drop the old reading too: the one-second timer redraws whatever is
    // cached, so keeping it would bring back a frozen, healthy-looking
    // number a second after the scan failed (#4951).
    cachedData = undefined;
    statusBarItem.hide();
    cacheStatusBarItem.hide();
    usageStatusBarItem.hide();
    weeklyStatusBarItem.hide();
  }
}

function startCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
  }
  countdownTimer = setInterval(renderStatus, 1000);
}

function resolveTTL(detectedTtl: number): { ttl: number; source: 'configured' | 'detected' | 'default' } {
  const config = vscode.workspace.getConfiguration('fuel-gauge');
  const override = config.get<number | null>('cacheTTL', null);
  if (override !== null && override !== undefined && override > 0) {
    return { ttl: override, source: 'configured' };
  }
  if (detectedTtl > 0) {
    return { ttl: detectedTtl, source: 'detected' };
  }
  return { ttl: DEFAULT_TTL, source: 'default' };
}

// The cache countdown's colour steps (0 green, 1 yellow, 2 red), the
// maintainer's rule of 5 November 2026 (MC-7064). A cache that lives longer than five minutes
// (the one-hour cache): yellow from 25 minutes left, red from 5. A five-minute
// cache keeps the old steps, yellow under 60 seconds and red under 15, since
// his minutes would make it red from its first second. Never the context's
// colour. `cacheWarningSeconds` is the beep and plays no part here.
const CACHE_LONG_YELLOW_S = 25 * 60;
const CACHE_LONG_RED_S = 5 * 60;
const CACHE_SHORT_YELLOW_S = 60;
const CACHE_SHORT_RED_S = 15;

function cacheSeverity(remaining: number, ttl: number): number {
  if (ttl > 300) {
    if (remaining <= CACHE_LONG_RED_S) { return 2; }
    if (remaining <= CACHE_LONG_YELLOW_S) { return 1; }
    return 0;
  }
  if (remaining < CACHE_SHORT_RED_S) { return 2; }
  if (remaining < CACHE_SHORT_YELLOW_S) { return 1; }
  return 0;
}

function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  const ss = s % 60;
  return `${m}:${ss.toString().padStart(2, '0')}`;
}

function describeTTLSource(ttl: number, source: 'configured' | 'detected' | 'default'): string {
  if (source === 'configured') {
    if (ttl === 300) { return 'configured 5m'; }
    if (ttl === 3600) { return 'configured 1h'; }
    const m = Math.round(ttl / 60);
    return `configured ${m}m`;
  }
  if (source === 'detected') {
    return ttl === 3600 ? 'detected 1h TTL' : `detected ${Math.round(ttl / 60)}m TTL`;
  }
  return '5m default';
}

function maybePlayCacheWarningBeep(data: ContextStatus, remaining: number) {
  if (process.platform !== 'darwin') { return; }
  const config = vscode.workspace.getConfiguration('fuel-gauge');
  const threshold = config.get<number | null>('cacheWarningSeconds', null);
  if (threshold === null || threshold === undefined || threshold <= 0) { return; }
  if (remaining <= 0 || remaining > threshold) { return; }

  const cycleKey = `${data.session_id}:${data.last_api_call_ts}`;
  if (lastBeepedCycleKey === cycleKey) { return; }
  lastBeepedCycleKey = cycleKey;

  for (let i = 0; i < 3; i++) {
    setTimeout(() => {
      try {
        spawn('afplay', ['/System/Library/Sounds/Tink.aiff'], {
          detached: true,
          stdio: 'ignore',
        }).unref();
      } catch {
        // afplay missing or blocked — silently ignore
      }
    }, i * 300);
  }
}

// Severity → ThemeColor (0 green, 1 yellow, 2 red).
// Reused instances, not fresh ones: VS Code compares status bar colors by
// reference, so a new ThemeColor on every render forced a needless re-apply
// once a second on three items.
const COLOR_RED = new vscode.ThemeColor('charts.red');
const COLOR_YELLOW = new vscode.ThemeColor('charts.yellow');
const COLOR_GREEN = new vscode.ThemeColor('charts.green');

// The glyphs that open the context, cache and reset-time readouts, as the mod
// draws them in the terminal. Kept here so that swapping one for a codicon
// (no newer than VS Code 1.93, the engine floor) is a one-line change.
const CONTEXT_GLYPH = '🧠';
const CACHE_GLYPH = '◷';
const RESET_GLYPH = '↻';

// The bridge raises window_implausible on any of three checks (#3070). The
// hover must name the contradiction that actually holds: "a window of 200,000
// holding 150,000" is no contradiction at all, and saying "cannot be true"
// beside it would make the warning itself the unreliable reading. Derived here
// from the stored figures, so the session file needs no extra field.
function implausibleReason(data: ContextStatus): string {
  const win = data.context_window_size ?? 0;
  const tokens = data.total_input_tokens ?? 0;
  // The bridge says which check fired. Guessing from used_percentage is wrong
  // when an old systemOverhead raised it and only the cross-check held.
  const by = data.window_implausible_by;
  if (by === 'exceeds_200k') {
    return `Claude Code says this session is past 200,000 tokens but reports a context ` +
      `window of ${win.toLocaleString()}, which cannot both be true`;
  }
  if (by !== 'percent' && win > 0 && tokens > win) {
    return `Claude Code reports a context window of ${win.toLocaleString()} tokens ` +
      `holding ${tokens.toLocaleString()}, which cannot be true`;
  }
  if (by === 'percent' || (data.used_percentage ?? 0) > 100) {
    return `The reading puts this session at ${Math.round(data.used_percentage)}% of a ` +
      `${win.toLocaleString()}-token window, which cannot be true`;
  }
  // Only the exceeds_200k_tokens cross-check is left: Claude Code says the
  // session is past 200,000 tokens yet reports a window no larger than that.
  return `Claude Code says this session is past 200,000 tokens but reports a context ` +
    `window of ${win.toLocaleString()}, which cannot both be true`;
}

function severityColor(sev: number): vscode.ThemeColor {
  if (sev >= 2) { return COLOR_RED; }
  if (sev >= 1) { return COLOR_YELLOW; }
  return COLOR_GREEN;
}

// Wall-clock time, for hover text that must stay byte-identical between
// one-second renders. It uses the machine's own clock format, the same call the
// rate-limit reset times use, so that one hover never mixes a 12-hour time with
// a 24-hour one. On a 12-hour machine that difference is what made the cache
// deadline unreadable: the bar showed 59:19 and the hover showed 13:22, and the
// two looked like disagreeing countdowns instead of a countdown and a clock.
/** The compaction fields a session file may carry, written by the mod (the bridge
 *  writes compaction_used_percentage alone: a share with no window size). */
const COMPACTION_FIELDS = [
  'compaction_window_size', 'compaction_used_percentage', 'compaction_threshold',
  'compaction_point', 'compaction_point_used_percentage', 'autocompact_pct_override',
] as const;

/** The bridge's file with the compaction window of the mod's copy of the same
 *  session (MC-9261). The status line carries no compaction field, so a session
 *  drawn from the bridge's file would compact at about 37% of a 1M model's
 *  window, still green, when Claude Code gives it a 400K window. While the
 *  bridge holds the status line the mod writes that session to
 *  ~/.claude/fuel-gauge-mod/, with the window it compacts against. The window
 *  belongs to the session, so the copy is not held to a time: the mod writes
 *  only on the main thread's requests, and a long subagent run would otherwise
 *  turn the gauge back to the model's scale mid-session. A copy for another
 *  model window (a /model switch the mod has not seen yet) is not used, nor
 *  one that names no window. The shares are worked out again from the bridge's
 *  own figure, which is the newer. Anything missing or unreadable leaves the
 *  file as it was. */
function withModCompaction(data: ContextStatus | undefined): ContextStatus | undefined {
  if (!data || data.writer === 'mod' || data.compaction_window_size !== undefined) { return data; }
  const sid = data.session_id;
  if (typeof sid !== 'string' || !sid || path.basename(sid) !== sid || sid.startsWith('.')) { return data; }
  let mod: Partial<ContextStatus>;
  try {
    mod = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'fuel-gauge-mod', `${sid}.json`), 'utf-8'));
  } catch {
    return data;
  }
  if (!mod || typeof mod !== 'object' || mod.writer !== 'mod' || mod.session_id !== sid) { return data; }
  if (mod.context_window_size !== data.context_window_size) { return data; }
  // The copy counts only with a window to measure against: a share alone would
  // be an older figure put in place of the bridge's newer one.
  const modWindow = mod.compaction_window_size;
  if (typeof modWindow !== 'number' || !Number.isFinite(modWindow) || modWindow <= 0) { return data; }
  // A window as large as the model's names nothing smaller. Claude Code's own
  // share (2.1.336 and later) then stays as the bridge wrote it, with no size,
  // so it can still lead where Claude Code counts against a smaller window than
  // the mod reports. The point CLAUDE_AUTOCOMPACT_PCT_OVERRIDE sets is taken
  // either way.
  const smaller = modWindow < data.context_window_size;
  const out: ContextStatus = { ...data };
  for (const k of COMPACTION_FIELDS) {
    if (!smaller && (k === 'compaction_window_size' || k === 'compaction_used_percentage')) { continue; }
    const v = mod[k];
    if (typeof v === 'number' && Number.isFinite(v)) { (out as unknown as Record<string, number>)[k] = v; }
  }
  const tokens = (data.used_percentage / 100) * data.context_window_size;
  if (typeof out.compaction_window_size === 'number' && out.compaction_window_size > 0) {
    out.compaction_used_percentage = Math.round((tokens / out.compaction_window_size) * 100);
  }
  if (typeof out.compaction_point === 'number' && out.compaction_point > 0) {
    out.compaction_point_used_percentage = Math.round((tokens / out.compaction_point) * 100);
  }
  return out;
}

/** What the context is measured against, as the mod's band measures it
 *  (the mod's core.measuredAgainst): the point where the session really compacts
 *  when CLAUDE_AUTOCOMPACT_PCT_OVERRIDE brings it below the usual threshold,
 *  else a compaction window smaller than the model's. Undefined: the model's. */
function compactionMeasure(data: ContextStatus): { pct: number; size?: number; point: boolean } | undefined {
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const win = data.context_window_size ?? 0;
  const { compaction_point: p, compaction_point_used_percentage: pp, compaction_threshold: t,
    compaction_window_size: cw, compaction_used_percentage: cp } = data;
  if (num(data.autocompact_pct_override) && num(p) && num(pp) && p > 0 && num(t) && p < t) {
    return { pct: pp, size: p, point: true };
  }
  if (num(cw) && num(cp) && cw > 0 && win > 0 && cw < win) {
    return { pct: cp, size: cw, point: false };
  }
  // No mod: the bridge's file carries Claude Code's own share of the auto-compact
  // window (2.1.336 and later) and no size, because the status line names none.
  // When that share is clearly the larger, the session compacts before the
  // model's window is full, so it leads here too, its window unnamed. With
  // auto-compact off, or a window as large as the model's, the two figures agree
  // and the model's stands. A point and a half apart: Claude Code's figure is a
  // whole number, so less than that can be its rounding alone.
  if (data.writer !== 'mod' && !num(cw) && num(cp) && cp - data.used_percentage >= 1.5) {
    return { pct: cp, point: false };
  }
  return undefined;
}

// ' of the model's 1M window': what the context figure is a share of (MC-9213).
// Claude Code's /context and the Claude desktop app's Context panel measure the
// same tokens against a smaller compaction window (48% of 400K beside our 19%
// of 1M on 2 Dec 2026), so a bare percentage reads as a fault.
// When the session compacts sooner (MC-9214, MC-9261), the status bar shows the
// share of where it compacts and the hover leads with it, the model's figure
// after: '48% of its 400K compaction window · 19% of the model's 1M window'.
function contextFigureText(data: ContextStatus, measure: ReturnType<typeof compactionMeasure>): string {
  const win = data.context_window_size ?? 0;
  const modelPct = Math.round(data.used_percentage);
  const ofModel = win > 0 ? ` of the model's ${formatTokenCount(win)} window` : '';
  if (!measure) { return `${modelPct}%${ofModel}`; }
  const size = measure.size === undefined ? '' : `${formatTokenCount(measure.size)} `;
  const of = measure.point
    ? `of the ${size}where this session compacts`
    : `of its ${size}compaction window`;
  return `${Math.round(measure.pct)}% ${of} · ${modelPct}%${ofModel}`;
}

function formatTokenCount(n: number): string {
  if (n >= 1e6) { return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`; }
  if (n >= 1000) { return `${Math.round(n / 1000)}K`; }
  return String(n);
}

function formatClockTime(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Title-case a hyphenated label: 'x-high' → 'X-High', 'opus' → 'Opus'.
function titleCase(s: string): string {
  return s
    .split('-')
    .map(p => (p ? p.charAt(0).toUpperCase() + p.slice(1) : p))
    .join('-');
}

// Renders the combined model·effort item, colored by effort level. Returns the
// display fragments so the caller can fold them into the shared tooltip.
// Hidden when disabled ('off'), no session, or neither model nor effort known.
function renderModelEffort(
  data: ContextStatus | undefined
): { modelCap: string; effortCap: string; effortLevel: string } {
  const config = vscode.workspace.getConfiguration('fuel-gauge');
  const style = config.get<string>('effortStyle', 'text');

  const model = shortModelName(data?.model);
  const level = data?.effort_level ?? '';
  const hasEffort = EFFORT_ORDER.indexOf(level) >= 0;
  const effortLabel = hasEffort ? EFFORT_LABELS[level] : '';

  const modelCap = model ? titleCase(model) : '';
  const effortCap = effortLabel ? titleCase(effortLabel) : '';

  if (style === 'off' || !data || (!model && !effortLabel)) {
    effortStatusBarItem.hide();
    return { modelCap, effortCap, effortLevel: level };
  }

  // Single-color item: model+effort share the effort color (or neutral when
  // only the model is known). The green-model / colored-effort split lives in
  // the tooltip, which is the only surface that supports two colors + stacking.
  let text: string;
  if (model && effortLabel) {
    text = `${model}·${effortLabel}`;
  } else {
    text = model || effortLabel;
  }

  effortStatusBarItem.text = text;
  effortStatusBarItem.color = hasEffort ? EFFORT_COLORS[level] : undefined;
  effortStatusBarItem.show();
  return { modelCap, effortCap, effortLevel: level };
}

// Builds the shared hover tooltip: model over effort (stacked + color-coded),
// then the context / cache stats. This is where the two-line, two-color layout
// the status bar itself can't do actually lives.
function buildTooltip(
  modelCap: string,
  effortCap: string,
  effortLevel: string,
  statsLine: string,
  usageFragment: string = ''
): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.supportHtml = true;

  const lines: string[] = [];
  if (modelCap) {
    lines.push(`<span style="color:${MODEL_GREEN};"><b>${modelCap}</b></span>`);
  }
  if (effortCap) {
    const c = EFFORT_COLORS[effortLevel] ?? '#8A8A8A';
    lines.push(`<span style="color:${c};"><b>${effortCap}</b></span>`);
  }
  lines.push(statsLine);
  if (usageFragment) {
    lines.push(usageFragment);
  }
  md.appendMarkdown(lines.join('<br>'));
  return md;
}

// Usage-limit color thresholds (percent used). Fixed on purpose — the context
// thresholds don't transfer (60% context is late in a session; 60% weekly on a
// Wednesday is normal pacing).
const USAGE_WARN_PCT = 70;
const USAGE_DANGER_PCT = 90;

function usageSeverity(pct: number): number {
  if (pct >= USAGE_DANGER_PCT) { return 2; }
  if (pct >= USAGE_WARN_PCT) { return 1; }
  return 0;
}

// ' · resets 23:10' for the 5h window; weekday + date added for the weekly one.
function formatResetSuffix(epochSeconds: number | undefined, weekly: boolean): string {
  if (!epochSeconds || epochSeconds <= 0) { return ''; }
  const d = new Date(epochSeconds * 1000);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (!weekly) { return ` · resets ${time}`; }
  const day = d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  return ` · resets ${day}, ${time}`;
}

// Local wall-clock time in 24-hour form, `22:40`, for the reset time in the
// bar. It matches the mod's clock() on purpose. The hovers keep the machine's
// own clock format (formatResetSuffix, formatClockTime).
function clock24(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// A limit figure carries no colour while it is low, then yellow from 70% and
// red from 90%. The shared ThemeColor instances keep the reference stable.
function usageColor(pct: number): vscode.ThemeColor | undefined {
  const sev = usageSeverity(pct);
  return sev === 0 ? undefined : severityColor(sev);
}

// Session (5-hour) and weekly usage limits (statusline rate_limits
// pass-through), drawn as two items the way the mod draws them:
// `5h 12% ↻22:40` and `wk 25%`. Two items, not one, because a status bar item
// has one colour and each figure is coloured by its own threshold. The reset
// time shows only while it lies ahead. Both items carry the same hover with
// both lines and their reset times; the fragment is also returned for the
// main gauge's hover. Both hide when neither figure is present (API-key plans;
// before the session's first response), when showUsage is off, with no
// session, or on a stale file. A weekly figure without a 5-hour one means the
// server sent only the seven-day window (some Max accounts, 2 Nov 2026,
// #6739): the 5h item then reads `5h –` and its hover says so, because a
// hidden item read as broken. Absent data is never drawn as 0%.
const NO_5H_TEXT = '5h –';
const NO_5H_LINE = 'Session limit (5h): your plan reports no 5-hour limit right now.';

function renderUsage(data: ContextStatus | undefined, fileAbandoned: boolean): string {
  const config = vscode.workspace.getConfiguration('fuel-gauge');
  const show = config.get<boolean>('showUsage', true);

  const pct5h = data?.rate_limit_5h_pct ?? -1;
  const pct7d = data?.rate_limit_7d_pct ?? -1;

  if (!show || !data || fileAbandoned || (pct5h < 0 && pct7d < 0)) {
    usageStatusBarItem.hide();
    weeklyStatusBarItem.hide();
    return '';
  }

  const tipLines: string[] = [];
  if (pct5h >= 0) {
    tipLines.push(`Session limit (5h): ${Math.round(pct5h)}% used${formatResetSuffix(data.rate_limit_5h_reset, false)}`);
  } else {
    tipLines.push(NO_5H_LINE);
  }
  if (pct7d >= 0) {
    tipLines.push(`Weekly limit (all models): ${Math.round(pct7d)}% used${formatResetSuffix(data.rate_limit_7d_reset, true)}`);
  }
  const tipFragment = tipLines.join('<br>');

  const md = new vscode.MarkdownString(undefined, true);
  md.supportHtml = true;
  md.appendMarkdown(tipFragment);

  if (pct5h >= 0) {
    const reset = data.rate_limit_5h_reset ?? 0;
    const ahead = reset > Date.now() / 1000;
    usageStatusBarItem.text = `5h ${Math.round(pct5h)}%${ahead ? ` ${RESET_GLYPH}${clock24(reset)}` : ''}`;
    usageStatusBarItem.color = usageColor(pct5h);
    usageStatusBarItem.tooltip = md;
    usageStatusBarItem.show();
  } else {
    // Only reached with a weekly figure present (both absent returned above).
    usageStatusBarItem.text = NO_5H_TEXT;
    usageStatusBarItem.color = undefined;
    usageStatusBarItem.tooltip = md;
    usageStatusBarItem.show();
  }

  if (pct7d >= 0) {
    weeklyStatusBarItem.text = `wk ${Math.round(pct7d)}%`;
    weeklyStatusBarItem.color = usageColor(pct7d);
    weeklyStatusBarItem.tooltip = md;
    weeklyStatusBarItem.show();
  } else {
    weeklyStatusBarItem.hide();
  }

  return tipFragment;
}

function renderStatus() {
  const data = cachedData;
  // Independent of every other item: the warning is about where Claude was
  // started, not about the reading, so it stands whether or not this window has
  // a session of its own.
  renderWrongFolder();
  const { modelCap, effortCap, effortLevel } = renderModelEffort(data);

  // Ultimate file-age safety floor: if the bridge file hasn't updated in over
  // an hour the session is genuinely abandoned — strip color below, and hide
  // the limit items (stale limit numbers mislead).
  const fileAbandoned = data
    ? ((Date.now() / 1000) - data.timestamp) > 3600
    : false;
  // renderUsage draws the two limit items and returns the hover fragment that
  // the main gauge's tooltip also carries.
  const usageTip = renderUsage(data, fileAbandoned);

  if (!data) {
    if (statusLineOwner === 'foreign' || statusLineOwner === 'optout') {
      statusBarItem.text = `${CONTEXT_GLYPH} $(warning)`;
      statusBarItem.color = undefined;
      statusBarItem.tooltip =
        statusLineOwner === 'optout'
          ? 'Brain Drain is not connected — you chose to keep your own status line. Click to connect.'
          : `Brain Drain is not connected — Claude Code's status line is used by:\n  ${foreignCommand ?? 'another command'}\nClick to connect.`;
      statusBarItem.command = 'fuel-gauge.setupStatusLine';
      statusBarItem.show();
      cacheStatusBarItem.hide();
      return;
    }
    // Nothing is running for this folder, so there is nothing to report and the
    // gauge gets out of the way. It used to say "0%", which read as a real
    // measurement of an empty context window; a "no session" label was honest
    // but sat in every window that is not running Claude, forever. The gauge
    // comes back on its own as soon as a session writes for this folder.
    // Why a window shows nothing is a question for Brain Drain: Show
    // Diagnostics, which names the folder and says whether a session matches it.
    statusBarItem.hide();
    cacheStatusBarItem.hide();
    effortStatusBarItem.hide();
    usageStatusBarItem.hide();
    weeklyStatusBarItem.hide();
    return;
  }

  // The click target is only ever set on the not-connected path above; clear it
  // on every other path or the assignment sticks.
  statusBarItem.command = undefined;

  // A session that compacts sooner than the model's window is measured, and
  // coloured, against where it compacts (MC-9261). Not while the reading is
  // implausible: that warning is about the model's figure as Claude Code gave it.
  const measure = data.window_implausible === true ? undefined : compactionMeasure(data);
  const pct = Math.round(measure ? measure.pct : data.used_percentage);
  const config = vscode.workspace.getConfiguration('fuel-gauge');
  const warningThreshold = config.get<number>('warningThreshold', 60);
  const dangerThreshold = config.get<number>('dangerThreshold', 80);

  // Context severity (0 green, 1 yellow, 2 red).
  let contextSeverity = 0;
  if (pct >= dangerThreshold) {
    contextSeverity = 2;
  } else if (pct >= warningThreshold) {
    contextSeverity = 1;
  }
  // Right after /compact the number is the last one we had, not a measurement.
  // It shows with a tilde and no colour, because colouring it would state a
  // confidence we do not have.
  const contextUnknown = data.context_unknown === true;
  // Claude Code reported a window smaller than the tokens in it (#3070). The
  // number is left exactly as it came — clamping it to 100 would hand back a
  // confident full tank — but it loses its colour and the hover says why.
  const windowImplausible = data.window_implausible === true;
  const contextColor = (fileAbandoned || contextUnknown || windowImplausible)
    ? undefined
    : severityColor(contextSeverity);
  // A reading over an hour old loses its colour, and the hover says why
  // (MC-7517). Its likeliest cause: the user is in Anthropic's chat panel, which
  // runs no status line, so without the mod the gauge still shows the folder's
  // last terminal session while the panel shows its own. The mod writes a panel
  // session's file from its 0.4.0 (MC-6762). A clock time, not an age, keeps
  // the hover the same from tick to tick.
  const staleLine = fileAbandoned
    ? `<br>Last updated at ${formatClockTime(data.timestamp)}, over an hour ago. ` +
      "If you are working in Anthropic's chat panel, this reading is from an older session: " +
      'a panel session reaches Brain Drain only through the Brain Drain mod (0.4.0 or later).'
    : '';
  const contextLine = contextUnknown
    ? 'Context reading paused: Claude Code reports an empty window right after /compact. ' +
      'The number updates on your next turn.'
    : windowImplausible
      ? `Context&nbsp;${pct}% — unreliable. ${implausibleReason(data)} ` +
        '([claude-code#63447](https://github.com/anthropics/claude-code/issues/63447)). ' +
        'The percentage is shown uncorrected.'
      : `Context&nbsp;${contextFigureText(data, measure)}`;

  // Main item: context percentage only. The cache countdown is a separate item
  // (below) so it can carry its own urgency color independent of context.
  statusBarItem.text = contextUnknown
    ? `${CONTEXT_GLYPH} ~${pct}%`
    : windowImplausible
      ? `${CONTEXT_GLYPH} ${pct}% $(warning)`
      : `${CONTEXT_GLYPH} ${pct}%`;
  statusBarItem.color = contextColor;

  // Cache state — only meaningful if bridge has populated last_api_call_ts.
  const lastApiCallTs = data.last_api_call_ts ?? 0;
  const detectedTtl = data.detected_ttl ?? 0;
  const hasCacheInfo = lastApiCallTs > 0;

  if (!hasCacheInfo) {
    cacheStatusBarItem.hide();
    statusBarItem.tooltip = buildTooltip(
      modelCap, effortCap, effortLevel, `${contextLine}${staleLine}`, usageTip
    );
    statusBarItem.show();
    return;
  }

  const { ttl, source } = resolveTTL(detectedTtl);
  const remaining = ttl - ((Date.now() / 1000) - lastApiCallTs);
  const ttlLabel = describeTTLSource(ttl, source);

  maybePlayCacheWarningBeep(data, remaining);

  // The cache's colour is its own, never the context's (MC-7064): a 57-minute
  // cache once showed yellow because the context had reached a user's 30%
  // warning. See cacheSeverity for the steps.
  let cacheText: string;
  let cacheColor: vscode.ThemeColor | undefined;
  let cacheTooltipFragment: string;

  if (remaining <= 0) {
    cacheText = `${CACHE_GLYPH} expired`;
    cacheColor = COLOR_RED;
    cacheTooltipFragment = `Cache: expired (${ttlLabel})`;
  } else {
    cacheText = `${CACHE_GLYPH} ${formatCountdown(remaining)}`;
    cacheColor = severityColor(cacheSeverity(remaining, ttl));
    // The hover names the deadline instead of repeating the countdown that is
    // already ticking in the bar beside it. That keeps the tooltip string
    // identical from tick to tick, and VS Code compares tooltips by content —
    // so an open hover is left alone instead of being torn down every second.
    // Changing an item's text never touches the hover, so the bar keeps
    // counting down as before.
    // "at" marks the number as a clock time. Without it the reader sees two
    // numbers of the same shape — 59:19 in the bar, 13:22 in the hover — and
    // reads the second one as a second countdown that disagrees with the first
    // (ticket #3131).
    cacheTooltipFragment = `Cache expires at ${formatClockTime(lastApiCallTs + ttl)} (${ttlLabel})`;
  }

  // Rate-limit warning when overage downgrade is imminent.
  const rl = data.rate_limit_5h_pct ?? -1;
  const rateLimitWarning = rl >= 95
    ? ` · 5h limit ${Math.round(rl)}% — TTL may downgrade`
    : '';

  cacheStatusBarItem.text = cacheText;
  cacheStatusBarItem.color = fileAbandoned ? undefined : cacheColor;
  cacheStatusBarItem.tooltip = `${cacheTooltipFragment}${rateLimitWarning}`;
  cacheStatusBarItem.show();

  // Main gauge tooltip keeps the full stacked layout: model / effort / context
  // / cache / usage.
  statusBarItem.tooltip = buildTooltip(
    modelCap,
    effortCap,
    effortLevel,
    `${contextLine}<br>${cacheTooltipFragment}${rateLimitWarning}${staleLine}`,
    usageTip
  );
  statusBarItem.show();
}

export function deactivate() {
  if (pollTimer) {
    clearInterval(pollTimer);
  }
  if (countdownTimer) {
    clearInterval(countdownTimer);
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
  }
  clearTracking();
  wrongFolderStart = undefined;
  wrongFolderItem = undefined;
  diagnosticsChannel?.dispose();
  diagnosticsChannel = undefined;
}
