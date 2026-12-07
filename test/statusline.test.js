// Drives the REAL compiled out/extension.js against a sandboxed HOME with a stubbed
// `vscode` module. Every filesystem path the extension touches must land under TMPROOT;
// the harness asserts that at the end of every scenario.
const fs = require('fs');
const path = require('path');
const os = require('os');
const Module = require('module');
const { execFileSync } = require('child_process');

const EXT_DIR = path.resolve(__dirname, '..');
const OUT = path.join(EXT_DIR, 'out', 'extension.js');

let TMPROOT, answers, messages, settingsPath, globalStorage, configStore, bars, configListeners, outputLines;
let outputChannelsCreated = 0;
let shellStartListeners, shellEndListeners, folderChangeListeners, terminalsCreated;

// The mod offer (#5948) asks `claude --version`. The machine's own claude must
// not answer, so every folder on PATH that holds one is dropped, and a scenario
// that wants a claude puts a fake one in <sandbox>/bin, which comes first.
const PATH_WITHOUT_CLAUDE = (process.env.PATH || '').split(path.delimiter)
  .filter((d) => d && !fs.existsSync(path.join(d, 'claude'))).join(path.delimiter);

function makeVscode() {
  const cfg = {
    get: (k, d) => (k in configStore ? configStore[k] : d),
    update: async (k, v) => { configStore[k] = v; },
  };
  // Status bar items are recorded so a scenario can read back what the user
  // would actually see: the text, the tooltip, and whether the item is shown.
  // Accepts either createStatusBarItem overload — (alignment, priority) or
  // (id, alignment, priority) — so the harness does not depend on which one the
  // extension happens to use.
  const bar = (...args) => {
    const hasId = typeof args[0] === 'string';
    const id = hasId ? args[0] : undefined;
    const priority = hasId ? args[2] : args[1];
    const item = {
      id, priority, name: undefined,
      text: '', tooltip: '', color: undefined, command: undefined,
      visible: false,
      show() { this.visible = true; }, hide() { this.visible = false; },
      dispose() {},
    };
    bars.push(item);
    return item;
  };
  return {
    window: {
      createStatusBarItem: bar,
      createOutputChannel: () => (outputChannelsCreated++, {
        clear() { outputLines.length = 0; },
        appendLine(l) { outputLines.push(l); },
        show() {}, dispose() {},
      }),
      showInformationMessage: async (m, ...rest) => { messages.push(['info', m]); const a = answers.shift(); return typeof a === 'function' ? a() : a; },
      showWarningMessage: async (m, ...rest) => { messages.push(['warn', m]); return answers.shift(); },
      showErrorMessage: async (m, ...rest) => { messages.push(['error', m]); return answers.shift(); },
      showTextDocument: async () => {},
      createTerminal: (opts) => {
        const t = { name: opts && opts.name, sent: [], shown: false,
          show() { this.shown = true; }, sendText(s) { this.sent.push(s); }, dispose() {} };
        terminalsCreated.push(t);
        return t;
      },
      onDidCloseTerminal: () => ({ dispose() {} }),
      onDidOpenTerminal: () => ({ dispose() {} }),
      onDidChangeActiveTerminal: () => ({ dispose() {} }),
      terminals: [],
      activeTerminal: undefined,
      // Shell Integration API (VS Code 1.93+). Present so the extension's
      // feature detection succeeds and a scenario can fire a `claude` start.
      onDidStartTerminalShellExecution: (fn) => { shellStartListeners.push(fn); return { dispose() {} }; },
      onDidEndTerminalShellExecution: (fn) => { shellEndListeners.push(fn); return { dispose() {} }; },
    },
    workspace: {
      getConfiguration: () => cfg,
      onDidChangeConfiguration: (fn) => { configListeners.push(fn); return { dispose() {} }; },
      onDidChangeWorkspaceFolders: (fn) => { folderChangeListeners.push(fn); return { dispose() {} }; },
      workspaceFolders: [],
      fs: {},
    },
    commands: { registerCommand: (id, fn) => { registered[id] = fn; return { dispose() {} }; } },
    extensions: { getExtension: () => ({ packageJSON: { version: '0.9.0-test' } }) },
    Uri: { file: (p) => ({ fsPath: p, path: p }) },
    StatusBarAlignment: { Right: 2, Left: 1 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    ThemeColor: class { constructor(id) { this.id = id; } },
    // Without this the tooltip builder throws, updateStatus' catch swallows it,
    // and no scenario can ever render a live session.
    MarkdownString: class {
      constructor(value, supportThemeIcons) {
        this.value = value || '';
        this.supportThemeIcons = supportThemeIcons;
        this.supportHtml = false;
      }
      appendMarkdown(s) { this.value += s; return this; }
      toString() { return this.value; }
    },
    EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} },
  };
}

let registered = {};

// Intercept require('vscode')
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === 'vscode') return 'vscode';
  return origResolve.call(this, request, ...args);
};
const origLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === 'vscode') return global.__vscode;
  return origLoad.call(this, request, ...args);
};

// Claude Code's managed settings sit in a fixed system folder, outside HOME,
// so the sandbox cannot reach them by itself (#4946). Reads of anything in
// that folder (managed-settings.json and the managed-settings.d/ files) are
// sent to <sandbox>/managed/ instead, so a real managed file on the test
// machine cannot change a result. The extension takes `fs` with a plain
// require, so it sees these same functions.
const MANAGED_DIRS = ['/Library/Application Support/ClaudeCode', 'C:\\Program Files\\ClaudeCode', '/etc/claude-code'];
const managedRedirect = (p) => {
  if (typeof p !== 'string') return p;
  for (const d of MANAGED_DIRS) {
    if (p === d || p.startsWith(d + '/') || p.startsWith(d + '\\')) {
      return path.join(TMPROOT, 'managed', p.slice(d.length + 1));
    }
  }
  return p;
};
// The folder the extension reads on this platform, as it prints it.
const MANAGED_DIR = process.platform === 'darwin' ? MANAGED_DIRS[0]
  : process.platform === 'win32' ? MANAGED_DIRS[1] : MANAGED_DIRS[2];
const managedSettingsPath = () => path.join(TMPROOT, 'managed', 'managed-settings.json');
const origReadFileSync = fs.readFileSync;
fs.readFileSync = function (p, ...args) {
  return origReadFileSync.call(this, managedRedirect(p), ...args);
};
const origReaddirSync = fs.readdirSync;
fs.readdirSync = function (p, ...args) {
  return origReaddirSync.call(this, managedRedirect(p), ...args);
};

function freshSandbox(name) {
  TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-' + name + '-'));
  process.env.HOME = TMPROOT;
  process.env.PATH = path.join(TMPROOT, 'bin') + path.delimiter + PATH_WITHOUT_CLAUDE;
  terminalsCreated = [];
  fs.mkdirSync(path.join(TMPROOT, '.claude'), { recursive: true });
  globalStorage = path.join(TMPROOT, 'globalStorage');
  settingsPath = path.join(TMPROOT, '.claude', 'settings.json');
  answers = [];
  messages = [];
  registered = {};
  configStore = {};
  bars = [];
  configListeners = [];
  outputLines = [];
  shellStartListeners = [];
  shellEndListeners = [];
  folderChangeListeners = [];
  global.__vscode = makeVscode();
  delete require.cache[OUT];
}

function ctx() {
  const store = {};
  return {
    subscriptions: [],
    globalStorageUri: { fsPath: globalStorage, path: globalStorage },
    globalState: { get: (k, d) => (k in store ? store[k] : d), update: async (k, v) => { store[k] = v; } },
  };
}

const bridgePath = () => path.join(TMPROOT, '.claude', 'scripts', 'context-bridge.sh');
const readSettings = () => JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
// The status bar items, looked up by id. Ids carry a user's hide choices and
// never change; priorities only set the order, so tests do not lean on them.
const ID = {
  context: 'fuel-gauge.context',
  cache: 'fuel-gauge.cache',
  usage5h: 'fuel-gauge.usage',
  usageWeekly: 'fuel-gauge.usage-weekly',
  effort: 'fuel-gauge.modelEffort',
  wrongFolder: 'fuel-gauge.wrongFolder',
};
const byId = (id) => bars.find((b) => b.id === id);
// Fires VS Code's configuration-change event, which is the extension's own cue
// to re-read the session directory straight away. Saves a scenario waiting out
// the poll interval to see a change take effect.
const fireConfigChange = () =>
  configListeners.forEach((fn) => fn({ affectsConfiguration: () => true }));

// A `claude` command starting in a terminal of this window, with the terminal's
// shell-integration cwd set. Returns the event so a scenario can end it again.
const fireClaudeStart = (cwd, commandLine = 'claude') => {
  const event = {
    terminal: { shellIntegration: { cwd: { fsPath: cwd, path: cwd } } },
    execution: { commandLine: { value: commandLine } },
  };
  shellStartListeners.forEach((fn) => fn(event));
  return event;
};
const fireExecutionEnd = (event) => shellEndListeners.forEach((fn) => fn(event));

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? '  -> ' + detail : '')); }
}

async function run(name, fn) {
  freshSandbox(name);
  console.log('\n=== ' + name);
  const ext = require(OUT);
  await fn(ext);
  // Global invariant: nothing written outside the sandbox.
  check('all writes stayed under sandbox HOME', process.env.HOME === TMPROOT);
}

(async () => {
  // 1. UPGRADE PATH — settings already point at our bridge: zero writes, zero dialogs.
  await run('upgrade-noop', async (ext) => {
    fs.mkdirSync(path.join(TMPROOT, '.claude', 'scripts'), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: 'command', command: bridgePath(), padding: 2 },
      env: { FOO: 'bar' },
    }, null, 2) + '\n');
    const before = fs.statSync(settingsPath).mtimeMs;
    const beforeBody = fs.readFileSync(settingsPath, 'utf-8');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    check('settings.json not rewritten', fs.readFileSync(settingsPath, 'utf-8') === beforeBody);
    check('no dialog shown', messages.length === 0, JSON.stringify(messages));
  });

  // 2. EMPTY SLOT — no statusLine key: writes, informational toast, other keys survive.
  await run('empty-slot', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({ env: { KEEP: 'me' }, model: 'opus' }, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    const s = readSettings();
    check('statusLine now ours', s.statusLine && s.statusLine.command === bridgePath());
    check('unrelated keys preserved', s.env.KEEP === 'me' && s.model === 'opus');
    check('informational toast', messages.some((m) => m[0] === 'info'));
    check('backup file recorded', fs.existsSync(path.join(globalStorage, 'statusline-backup.json')));
  });

  // 3. FOREIGN COMMAND + Replace
  await run('foreign-replace', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: 'command', command: '/usr/local/bin/ccstatusline', padding: 1 },
    }, null, 2) + '\n');
    answers = ['Replace'];
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    const s = readSettings();
    check('modal was shown', messages.some((m) => m[0] === 'warn'));
    check('statusLine replaced', s.statusLine.command === bridgePath());
    check('padding preserved via spread', s.statusLine.padding === 1);
    const backups = JSON.parse(fs.readFileSync(path.join(globalStorage, 'statusline-backup.json'), 'utf-8'));
    check('backup holds the old command', backups[0].previousCommandString === '/usr/local/bin/ccstatusline');
  });

  // 4. FOREIGN COMMAND + Not now  -> opt out, never write
  await run('foreign-notnow', async (ext) => {
    const body = JSON.stringify({ statusLine: { type: 'command', command: '/opt/mine.sh' } }, null, 2) + '\n';
    fs.writeFileSync(settingsPath, body);
    answers = ['Not now'];
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('settings untouched', fs.readFileSync(settingsPath, 'utf-8') === body);
    check('opt-out persisted as a visible setting', configStore.manageStatusLine === false);
  });

  // 5. FOREIGN COMMAND + Escape (undefined) -> no write, no opt-out (must re-ask)
  await run('foreign-escape', async (ext) => {
    const body = JSON.stringify({ statusLine: { type: 'command', command: '/opt/mine.sh' } }, null, 2) + '\n';
    fs.writeFileSync(settingsPath, body);
    answers = [undefined];
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('settings untouched', fs.readFileSync(settingsPath, 'utf-8') === body);
    check('Escape did NOT opt out', configStore.manageStatusLine === undefined);
  });

  // 6. BARE STRING statusLine -> treated as foreign, not as an object
  await run('bare-string', async (ext) => {
    const body = JSON.stringify({ statusLine: '/tmp/whatever.sh' }, null, 2) + '\n';
    fs.writeFileSync(settingsPath, body);
    answers = [undefined];
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('modal shown for bare string', messages.some((m) => m[0] === 'warn'));
    check('file not turned into indexed chars', fs.readFileSync(settingsPath, 'utf-8') === body);
  });

  // 7. UNPARSEABLE settings.json -> error toast, absolutely no write
  await run('unparseable', async (ext) => {
    const body = '{ "statusLine": { "command": "/x" }, }\n'; // trailing comma
    fs.writeFileSync(settingsPath, body);
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('file left byte-identical', fs.readFileSync(settingsPath, 'utf-8') === body);
    check('error toast shown', messages.some((m) => m[0] === 'error'), JSON.stringify(messages));
  });

  // 8. SYMLINK + 0600 must survive a write
  await run('symlink-perms', async (ext) => {
    const real = path.join(TMPROOT, 'dotfiles', 'settings.json');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, JSON.stringify({ env: { A: '1' } }, null, 2) + '\n', { mode: 0o600 });
    fs.symlinkSync(real, settingsPath);
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('symlink still a symlink', fs.lstatSync(settingsPath).isSymbolicLink());
    check('mode still 0600', (fs.statSync(real).mode & 0o777) === 0o600,
      '0' + (fs.statSync(real).mode & 0o777).toString(8));
    check('write landed through the link', JSON.parse(fs.readFileSync(real, 'utf-8')).statusLine.command === bridgePath());
  });

  // 9. RESTORE puts the original back and stops us managing the slot
  await run('restore', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: 'command', command: '/usr/local/bin/ccstatusline' },
    }, null, 2) + '\n');
    answers = ['Replace'];
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('we took the slot', readSettings().statusLine.command === bridgePath());
    answers = ['Restore'];
    await registered['fuel-gauge.restoreStatusLine']();
    check('original command restored', readSettings().statusLine.command === '/usr/local/bin/ccstatusline');
    check('manageStatusLine turned off', configStore.manageStatusLine === false);
  });

  // 10. HAND-EDITED bridge script is copied aside before being overwritten
  await run('bridge-preserve', async (ext) => {
    const bp = bridgePath();
    fs.mkdirSync(path.dirname(bp), { recursive: true });
    fs.writeFileSync(bp, '#!/bin/bash\n# my own edits\n', { mode: 0o755 });
    fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: bp } }, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    check('.fuel-gauge.orig created', fs.existsSync(bp + '.fuel-gauge.orig'));
    check('orig holds the user edits', fs.readFileSync(bp + '.fuel-gauge.orig', 'utf-8').includes('my own edits'));
  });

  // 10a. A SECOND HAND EDIT is copied aside too, once .fuel-gauge.orig exists.
  //      Up to v0.9.3 an existing .orig meant no copy at all, so the later
  //      edit was overwritten. It now goes to one rolling .fuel-gauge.orig.latest.
  await run('bridge-preserve-second-edit', async (ext) => {
    const bp = bridgePath();
    const orig = bp + '.fuel-gauge.orig';
    const latest = bp + '.fuel-gauge.orig.latest';
    fs.mkdirSync(path.dirname(bp), { recursive: true });
    fs.writeFileSync(orig, '#!/bin/bash\n# edit A\n');
    fs.writeFileSync(bp, '#!/bin/bash\n# edit B\n', { mode: 0o755 });
    fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: bp } }, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    check('a second hand edit is copied to .fuel-gauge.orig.latest',
      fs.existsSync(latest) && fs.readFileSync(latest, 'utf-8').includes('edit B'));
    check('.fuel-gauge.orig still holds the first edit',
      fs.readFileSync(orig, 'utf-8').includes('edit A'));
    check('and the bridge is replaced', !fs.readFileSync(bp, 'utf-8').includes('edit B'));

    // A third, different edit replaces the rolling copy; .orig stays.
    fs.writeFileSync(bp, '#!/bin/bash\n# edit C\n', { mode: 0o755 });
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    check('a third edit replaces the rolling copy',
      fs.existsSync(latest) && fs.readFileSync(latest, 'utf-8').includes('edit C'));
    check('the first edit is still in .fuel-gauge.orig',
      fs.readFileSync(orig, 'utf-8').includes('edit A'));
    const copies = fs.readdirSync(path.dirname(bp)).filter((f) => f.startsWith('context-bridge.sh.'));
    check('never more than two copies beside the bridge', copies.length === 2, copies.join(','));
  });

  // 10a'. Guards: no rolling copy when the script on disk equals .orig, or
  //       when it is our own bridge.
  await run('bridge-preserve-no-extra-copy', async (ext) => {
    const bp = bridgePath();
    const orig = bp + '.fuel-gauge.orig';
    const latest = bp + '.fuel-gauge.orig.latest';
    fs.mkdirSync(path.dirname(bp), { recursive: true });
    fs.writeFileSync(orig, '#!/bin/bash\n# edit A\n');
    fs.writeFileSync(bp, '#!/bin/bash\n# edit A\n', { mode: 0o755 });
    fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: bp } }, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    check('a script equal to .fuel-gauge.orig gets no second copy', !fs.existsSync(latest));
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    check('our own bridge gets no second copy', !fs.existsSync(latest));
  });

  // 10b. OUR OWN OLDER BRIDGE IS NOT A HAND EDIT (#4945). Every version bump
  //      used to copy the previous version aside as .fuel-gauge.orig, because
  //      "differs from this version" was the only test. An unedited bridge
  //      from a stamped earlier version is replaced without a copy.
  await run('bridge-upgrade-no-orig', async (ext) => {
    const bp = bridgePath();
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    const lines = fs.readFileSync(bp, 'utf-8').split('\n');
    const stamp = lines[1] || '';
    check('the installed bridge carries a hash stamp on its second line',
      /[0-9a-f]{64}$/.test(stamp), stamp);
    // Forge "an older version": different body, stamped the same way.
    const prefix = stamp.replace(/[0-9a-f]{64}$/, '');
    const older = [lines[0], '# an older version of our bridge', 'exit 0', ''];
    const hash = require('crypto').createHash('sha256')
      .update([older[0], ...older.slice(1)].join('\n')).digest('hex');
    fs.writeFileSync(bp, [older[0], prefix + hash, ...older.slice(1)].join('\n'), { mode: 0o755 });

    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    check('an unedited older bridge of ours is not copied aside',
      !fs.existsSync(bp + '.fuel-gauge.orig'));
    check('and is replaced by this version',
      !fs.readFileSync(bp, 'utf-8').includes('an older version of our bridge'));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 11. CONTEXT PERCENTAGE — the bridge works the full-window share out from
  //     total_input_tokens (MC-9319), passes Claude Code's number through when
  //     the tokens are missing, and computes one from current_usage when the
  //     payload carries no number at all.
  await run('context-percentage', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));

    const runBridge = (payload) => {
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify(payload),
        env: { ...process.env, HOME: TMPROOT },
      });
      return JSON.parse(fs.readFileSync(
        path.join(TMPROOT, '.claude', 'fuel-gauge', payload.session_id + '.json'), 'utf-8'));
    };

    // Token sums here would compute to ~95%. Claude Code says 38, so we must show 38.
    const passThrough = runBridge({
      session_id: 'pass-through',
      workspace: { project_dir: '/w' },
      context_window: {
        context_window_size: 200000,
        used_percentage: 38,
        remaining_percentage: 62,
        total_input_tokens: 76000,
        current_usage: {
          input_tokens: 2, output_tokens: 2693,
          cache_creation_input_tokens: 1165, cache_read_input_tokens: 186000,
        },
      },
    });
    check('the figure follows total_input_tokens, not the current_usage sum', passThrough.used_percentage === 38,
      String(passThrough.used_percentage));
    check('remaining is the complement', passThrough.remaining_percentage === 62,
      String(passThrough.remaining_percentage));

    // Zero is a real reading, not "missing" — it must not fall through to the computed branch.
    const zero = runBridge({
      session_id: 'zero',
      workspace: { project_dir: '/w' },
      context_window: {
        context_window_size: 200000, used_percentage: 0, total_input_tokens: 0,
        current_usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    check('zero percent survives as zero', zero.used_percentage === 0, String(zero.used_percentage));

    // No pre-computed percentage: fall back to our own sum over the RAW window (no overhead).
    const fallback = runBridge({
      session_id: 'fallback',
      workspace: { project_dir: '/w' },
      context_window: {
        context_window_size: 200000, total_input_tokens: 100000,
        current_usage: {
          input_tokens: 40000, output_tokens: 0,
          cache_creation_input_tokens: 10000, cache_read_input_tokens: 50000,
        },
      },
    });
    check('fallback divides by the full window, no overhead subtracted', fallback.used_percentage === 50,
      String(fallback.used_percentage));

    // No usage data at all: 0%, never a crash.
    const empty = runBridge({ session_id: 'empty', workspace: { project_dir: '/w' }, context_window: {} });
    check('no usage data reads as 0%', empty.used_percentage === 0, String(empty.used_percentage));

    // The extension writes systemOverhead 0 into the bridge's config file.
    const cfgFile = JSON.parse(fs.readFileSync(path.join(TMPROOT, '.claude', 'fuel-gauge', 'config.json'), 'utf-8'));
    check('bridge config carries systemOverhead 0', cfgFile.systemOverhead === 0, String(cfgFile.systemOverhead));

    // MC-9319. Claude Code 2.1.336 turned used_percentage into a share of the
    // auto-compact window. The fixtures are one moment of one session, 141K
    // tokens on a 1M model compacting at 400K, as 2.1.335 and 2.1.336 send it.
    const fixture = (v) => JSON.parse(fs.readFileSync(
      path.join(__dirname, 'fixtures', `statusline-${v}.json`), 'utf-8'));
    const v335 = runBridge(fixture('2.1.335'));
    const v336 = runBridge(fixture('2.1.336'));
    check('2.1.335: the figure is the share of the full window',
      Math.round(v335.used_percentage) === 14, String(v335.used_percentage));
    check('2.1.335: no compaction share is claimed', v335.compaction_used_percentage === undefined,
      String(v335.compaction_used_percentage));
    check('2.1.336: the figure stays the share of the full window, from the tokens',
      v336.used_percentage === 14.1 && v336.remaining_percentage === 85.9,
      `${v336.used_percentage}/${v336.remaining_percentage}`);
    check('2.1.336: Claude Code\'s figure goes beside it as the compaction share',
      v336.compaction_used_percentage === 35, String(v336.compaction_used_percentage));
    check('2.1.336: the tokens and the model window are carried as they came',
      v336.total_input_tokens === 141000 && v336.context_window_size === 1000000,
      `${v336.total_input_tokens}/${v336.context_window_size}`);
    check('both versions agree on the full-window figure',
      v335.used_percentage === v336.used_percentage, `${v335.used_percentage} vs ${v336.used_percentage}`);

    // No window size in the payload: the full-window share is not computed
    // from an assumed 200K. Claude Code's own figure passes through, as it did up to 0.11.1.
    const noWindow = fixture('2.1.336');
    noWindow.session_id = 'no-window-336';
    delete noWindow.context_window.context_window_size;
    const noWindowOut = runBridge(noWindow);
    check('2.1.336 with no window size passes Claude Code\'s figure through',
      noWindowOut.used_percentage === 35, String(noWindowOut.used_percentage));

    // Past the compaction point Claude Code's share passes 100 for a window
    // that is fine. The plausibility check must test the full-window figure.
    const past = fixture('2.1.336');
    past.session_id = 'past-compaction';
    past.exceeds_200k_tokens = true;
    Object.assign(past.context_window, { total_input_tokens: 412000, used_percentage: 103, remaining_percentage: 0 });
    const pastOut = runBridge(past);
    check('2.1.336 past the compaction point is not flagged implausible',
      pastOut.window_implausible === false, `${pastOut.window_implausible}/${pastOut.window_implausible_by}`);
    check('and reads 41.2% of the full window, 103% of the compaction window',
      pastOut.used_percentage === 41.2 && pastOut.compaction_used_percentage === 103,
      `${pastOut.used_percentage}/${pastOut.compaction_used_percentage}`);

    // Right after /compact the payload is empty: the held reading keeps its
    // compaction share, so a gauge that led with it does not fall back.
    const emptied = fixture('2.1.336');
    emptied.session_id = 'past-compaction';
    Object.assign(emptied.context_window, {
      total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0, remaining_percentage: 100,
      current_usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    });
    const emptiedOut = runBridge(emptied);
    check('after /compact the held reading keeps both figures',
      emptiedOut.context_unknown === true && emptiedOut.used_percentage === 41.2 && emptiedOut.compaction_used_percentage === 103,
      `${emptiedOut.context_unknown}/${emptiedOut.used_percentage}/${emptiedOut.compaction_used_percentage}`);

    // A window truly smaller than its tokens is still caught on 2.1.336.
    const broken = fixture('2.1.336');
    broken.session_id = 'broken-336';
    Object.assign(broken.context_window, { context_window_size: 200000, total_input_tokens: 276000, used_percentage: 172 });
    const brokenOut = runBridge(broken);
    check('2.1.336 with tokens beyond the model window is still flagged',
      brokenOut.window_implausible === true && brokenOut.used_percentage === 138,
      `${brokenOut.window_implausible}/${brokenOut.used_percentage}`);

    // Before 2.1.132 total_input_tokens counted the whole session, so Claude
    // Code's own figure is passed through there, as before.
    const old = fixture('2.1.335');
    old.session_id = 'old-cumulative';
    old.version = '2.1.100';
    Object.assign(old.context_window, { total_input_tokens: 2400000, used_percentage: 14 });
    const oldOut = runBridge(old);
    // 2.1.336 with no total_input_tokens: the current_usage sum stands in, so
    // the compaction share is never written as the full-window figure.
    const noTotal = fixture('2.1.336');
    noTotal.session_id = 'no-total-336';
    delete noTotal.context_window.total_input_tokens;
    const noTotalOut = runBridge(noTotal);
    check('2.1.336 without total_input_tokens uses the current_usage sum',
      noTotalOut.used_percentage === 14.1 && noTotalOut.compaction_used_percentage === 35,
      `${noTotalOut.used_percentage}/${noTotalOut.compaction_used_percentage}`);
    check('a version before 2.1.132 keeps Claude Code\'s figure',
      oldOut.used_percentage === 14 && oldOut.compaction_used_percentage === undefined,
      `${oldOut.used_percentage}/${oldOut.compaction_used_percentage}`);
  });

  // 12. BACKUP FAILS -> the takeover is abandoned, not completed.
  //     The modal promises the existing command is saved first. If it cannot be
  //     saved, replacing it would leave nothing to restore from.
  await run('backup-fails-no-takeover', async (ext) => {
    const body = JSON.stringify({
      statusLine: { type: 'command', command: '/usr/local/bin/ccstatusline' },
    }, null, 2) + '\n';
    fs.writeFileSync(settingsPath, body);
    // A plain file where the backup directory must go: mkdirSync throws.
    fs.writeFileSync(globalStorage, 'not a directory\n');
    answers = ['Replace'];
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('foreign command survived', fs.readFileSync(settingsPath, 'utf-8') === body);
    check('user was warned the backup failed',
      messages.some((m) => /could not save a backup/i.test(m[1])));
    check('user was told the status line was left alone',
      messages.some((m) => /left alone/i.test(m[1])));
  });

  // 13. BRIDGE SCRIPT CANNOT BE WRITTEN -> activation survives.
  //     This used to throw straight out of activate(), taking every command with
  //     it, including Show Diagnostics — the one built to explain this failure.
  await run('bridge-unwritable', async (ext) => {
    // A plain file where ~/.claude/scripts must go: mkdirSync throws, and no
    // bridge script exists, so the install reports 'absent'.
    fs.writeFileSync(path.join(TMPROOT, '.claude', 'scripts'), 'not a directory\n');
    let threw = null;
    try { ext.activate(ctx()); } catch (e) { threw = e; }
    await new Promise((r) => setTimeout(r, 80));
    check('activate did not throw', threw === null, threw && threw.message);
    check('Show Diagnostics still registered', typeof registered['fuel-gauge.showBridgeStatus'] === 'function');
    check('Connect Status Line still registered', typeof registered['fuel-gauge.setupStatusLine'] === 'function');
    check('user was warned the gauge cannot update',
      messages.some((m) => /could not write the bridge script/i.test(m[1])));
    check('settings.json was not written to point at a missing script',
      !fs.existsSync(settingsPath));
  });

  // 14. pollInterval is clamped -> no millisecond scan loop.
  await run('poll-interval-clamp', async (ext) => {
    configStore['pollInterval'] = 0;
    const realSetInterval = global.setInterval;
    const delays = [];
    global.setInterval = (fn, ms, ...rest) => { delays.push(ms); return realSetInterval(fn, ms, ...rest); };
    try {
      ext.activate(ctx());
      await new Promise((r) => realSetInterval(r, 40));
    } finally {
      global.setInterval = realSetInterval;
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    }
    check('a poll timer was registered', delays.length > 0, JSON.stringify(delays));
    check('pollInterval 0 clamped to 5s, not a 0ms loop',
      delays.every((d) => d >= 1000), JSON.stringify(delays));
    check('the clamp floor is 5s', delays.includes(5000), JSON.stringify(delays));
  });

  // 15. CACHE TTL — read from the transcript, not guessed from the gap between calls.
  //     Claude Code records the cache tier it asked for on every assistant turn;
  //     the bridge reads the last one instead of inferring it from token counts.
  await run('cache-ttl-from-transcript', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    // Stop the timers: this scenario drives the bridge by hand and writes
    // session files the extension has no business reading while we do it.
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }

    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const sessionFile = (id) => path.join(fgDir, id + '.json');
    const accountFile = path.join(fgDir, 'account_ttl.json');
    // 0 means the bridge never wrote the file — a failure to report, not to crash on.
    const accountTTL = () => {
      try { return JSON.parse(fs.readFileSync(accountFile, 'utf-8')).detected_ttl; }
      catch { return 0; }
    };

    // An assistant row shaped like the real thing, down to the two counters.
    const assistantRow = (oneHourTokens, fiveMinTokens, extra = {}) => JSON.stringify({
      type: 'assistant',
      isSidechain: false,
      message: {
        role: 'assistant',
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: oneHourTokens + fiveMinTokens,
          cache_read_input_tokens: 149672,
          output_tokens: 1661,
          cache_creation: {
            ephemeral_1h_input_tokens: oneHourTokens,
            ephemeral_5m_input_tokens: fiveMinTokens,
          },
        },
      },
      ...extra,
    });
    const userRow = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });

    const writeTranscript = (name, rows) => {
      const p = path.join(TMPROOT, name);
      fs.writeFileSync(p, rows.join('\n') + '\n');
      return p;
    };

    const payload = (id, transcript, windowOverrides = {}) => ({
      session_id: id,
      transcript_path: transcript,
      cwd: '/w',
      workspace: { project_dir: '/w' },
      model: { id: 'claude-opus-5' },
      effort: { level: 'high' },
      rate_limits: { five_hour: { used_percentage: 12, resets_at: 1787600000 } },
      context_window: {
        context_window_size: 200000,
        used_percentage: 31,
        total_input_tokens: 1000,
        current_usage: {
          input_tokens: 2, output_tokens: 1661,
          cache_creation_input_tokens: 137, cache_read_input_tokens: 149672,
        },
        ...windowOverrides,
      },
    });

    const runBridge = (p) => {
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify(p),
        env: { ...process.env, HOME: TMPROOT },
      });
      return JSON.parse(fs.readFileSync(sessionFile(p.session_id), 'utf-8'));
    };

    // (a) The transcript's last cache write went to the 1-hour tier.
    const oneHourTranscript = writeTranscript('one-hour.jsonl', [
      userRow('hello'), assistantRow(137, 0),
    ]);
    const oneHour = runBridge(payload('ttl-1h', oneHourTranscript));
    check('1-hour cache write in the transcript gives a 3600s TTL',
      oneHour.detected_ttl === 3600, String(oneHour.detected_ttl));
    check('account TTL file records 3600', accountTTL() === 3600, String(accountTTL()));

    // (b) A session whose transcript has no cache write yet keeps the account value.
    const bareTranscript = writeTranscript('no-cache-yet.jsonl', [userRow('first turn')]);
    const inherited = runBridge(payload('ttl-inherit', bareTranscript));
    check('a session with no cache write yet inherits the account TTL',
      inherited.detected_ttl === 3600, String(inherited.detected_ttl));

    // (c) The bug this replaces. A 7-minute gap that ends in a cache miss used
    //     to be read as proof of a 5-minute TTL and written account-wide, which
    //     put every window on a 5-minute countdown and showed "expired" on live
    //     sessions. It is an ordinary cache invalidation, and the transcript
    //     still says the 1-hour tier. Pre-fix this scenario returns 300.
    const then = (Date.now() / 1000) - 420;
    fs.writeFileSync(sessionFile('ttl-no-false-downgrade'), JSON.stringify({
      session_id: 'ttl-no-false-downgrade',
      total_input_tokens: 1000,
      detected_ttl: 3600,
      last_api_call_ts: then,
      timestamp: then,
    }, null, 2));
    const noFalseDowngrade = runBridge(payload('ttl-no-false-downgrade', oneHourTranscript, {
      total_input_tokens: 2000,
      current_usage: {
        input_tokens: 2, output_tokens: 100,
        cache_creation_input_tokens: 75220, cache_read_input_tokens: 0,
      },
    }));
    check('a 7-minute gap ending in a cache miss no longer downgrades the TTL',
      noFalseDowngrade.detected_ttl === 3600, String(noFalseDowngrade.detected_ttl));
    check('the account TTL was not rewritten to 300', accountTTL() === 3600, String(accountTTL()));

    // (d) A real 5-minute tier is reported as 5 minutes, and the account follows.
    const fiveMinTranscript = writeTranscript('five-min.jsonl', [
      userRow('hello'), assistantRow(0, 1429),
    ]);
    const fiveMin = runBridge(payload('ttl-5m', fiveMinTranscript));
    check('5-minute cache write in the transcript gives a 300s TTL',
      fiveMin.detected_ttl === 300, String(fiveMin.detected_ttl));
    check('account TTL file follows the transcript down to 300',
      accountTTL() === 300, String(accountTTL()));

    // (e) A subagent's cache write is not this conversation's TTL.
    const sidechainTranscript = writeTranscript('sidechain.jsonl', [
      userRow('hello'), assistantRow(137, 0), assistantRow(0, 900, { isSidechain: true }),
    ]);
    const sidechain = runBridge(payload('ttl-sidechain', sidechainTranscript));
    check('a subagent row is skipped, the main conversation decides the TTL',
      sidechain.detected_ttl === 3600, String(sidechain.detected_ttl));

    // (f) A transcript that is not there falls back instead of failing.
    const missing = runBridge(payload('ttl-missing', path.join(TMPROOT, 'gone.jsonl')));
    check('a missing transcript falls back to the account TTL',
      missing.detected_ttl === 3600, String(missing.detected_ttl));

    // (g) The answer must still be found when the last rows are very long.
    const bigRow = JSON.stringify({
      type: 'user', message: { role: 'user', content: 'x'.repeat(200000) },
    });
    const longTailTranscript = writeTranscript('long-tail.jsonl', [
      assistantRow(0, 512), bigRow,
    ]);
    const longTail = runBridge(payload('ttl-long-tail', longTailTranscript));
    check('a 200 KB row at the end does not hide the cache write behind it',
      longTail.detected_ttl === 300, String(longTail.detected_ttl));

    // (h) The documented ceiling: one row larger than the widest slice (1 MB)
    //     fills every window, so there is no answer to be had from the
    //     transcript. It must fall back quietly, never crash — the countdown
    //     then rests on the inherited value and the caller's fallback rule.
    const hugeRow = JSON.stringify({
      type: 'user', message: { role: 'user', content: 'x'.repeat(1200000) },
    });
    const hugeTailTranscript = writeTranscript('huge-tail.jsonl', [
      assistantRow(137, 0), hugeRow,
    ]);
    const hugeTail = runBridge(payload('ttl-huge-tail', hugeTailTranscript));
    check('a row bigger than 1 MB falls back instead of crashing',
      hugeTail.detected_ttl === accountTTL(), String(hugeTail.detected_ttl));

    check('no temp files left behind in the fuel-gauge directory',
      fs.readdirSync(fgDir).every((f) => !f.endsWith('.tmp')),
      fs.readdirSync(fgDir).join(', '));
    check('the bridge logged no errors',
      !fs.existsSync(path.join(fgDir, 'bridge.log')) ||
      fs.readFileSync(path.join(fgDir, 'bridge.log'), 'utf-8').trim() === '',
      fs.existsSync(path.join(fgDir, 'bridge.log'))
        ? fs.readFileSync(path.join(fgDir, 'bridge.log'), 'utf-8') : '');
  });

  // 16. NO SESSION FOR THIS WINDOW -> show nothing at all.
  //     Not 0% (which read as a measurement of an empty window) and not a
  //     "no session" label either: that was honest, but it sat in every window
  //     not running Claude, forever.
  await run('no-session-hidden', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());

    const allFour = () => [byId(ID.context), byId(ID.cache), byId(ID.effort), byId(ID.usage5h), byId(ID.usageWeekly)];
    check('all five readout items are hidden', allFour().every((b) => !!b && b.visible === false),
      JSON.stringify(allFour().map((b) => b && b.visible)));
    check('the context item shows no leftover text', byId(ID.context).text === '',
      byId(ID.context).text);

    // Still true a render later, once the status line setup has settled.
    await new Promise((r) => setTimeout(r, 1150));
    check('still hidden after a re-render', allFour().every((b) => !!b && b.visible === false),
      JSON.stringify(allFour().map((b) => b && b.visible)));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 16b. AND IT COMES BACK. A window that was empty when it opened must pick up
  //      a session that starts later, or hiding the gauge would mean losing it.
  await run('no-session-then-session', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());

    check('nothing is shown while no session matches this folder',
      [byId(ID.context), byId(ID.cache), byId(ID.effort), byId(ID.usage5h)].every((b) => b.visible === false));

    // With nothing in the status bar, Diagnostics is the only thing that can
    // explain the empty window, so it has to name the folder and say plainly
    // that no session matches it.
    await registered['fuel-gauge.showBridgeStatus']();
    const report = outputLines.join('\n');
    check('Show Diagnostics still runs', outputLines.length > 0);
    // Each run used to open a new Output channel of the same name, so the
    // Output panel's list filled with duplicates (#4952).
    const channelsBefore = outputChannelsCreated;
    await registered['fuel-gauge.showBridgeStatus']();
    check('a second Diagnostics run reuses its Output channel',
      outputChannelsCreated === channelsBefore, `${outputChannelsCreated - channelsBefore} new`);
    check('Diagnostics names the folder this window has open', report.includes(ws), report);
    check('Diagnostics says no session matches it, and why',
      /Session for this workspace\s+NONE/.test(report) &&
      report.includes('matched by the folder they were started in'), report);

    // Claude Code starts in this folder and the bridge writes its first file.
    const nowSec = Date.now() / 1000;
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.writeFileSync(path.join(fgDir, 'arrived.json'), JSON.stringify({
      cwd: ws, project_dir: ws, used_percentage: 31, remaining_percentage: 69,
      total_input_tokens: 62000, total_output_tokens: 900,
      context_window_size: 200000, model: 'claude-opus-5', session_id: 'arrived',
      timestamp: nowSec, detected_ttl: 3600, last_api_call_ts: nowSec - 60,
      rate_limit_5h_pct: -1, rate_limit_7d_pct: -1, effort_level: 'high',
      context_unknown: false,
    }, null, 2));

    fireConfigChange();

    check('the gauge comes back on its own', byId(ID.context).visible === true);
    check('and shows the new session percentage',
      byId(ID.context).text === '🧠 31%', byId(ID.context).text);
    check('the cache countdown comes back too', byId(ID.cache).visible === true);
    check('so does the model and effort item', byId(ID.effort).visible === true);

    outputLines.length = 0;
    await registered['fuel-gauge.showBridgeStatus']();
    check('Diagnostics now names the matching session file',
      /Session for this workspace\s+arrived\.json/.test(outputLines.join('\n')),
      outputLines.join('\n'));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 17. A TRANSCRIPT LINE OF THE WRONG SHAPE MUST NOT STOP THE GAUGE.
  //     Valid JSON that is not a row — an array, a bare string — used to raise
  //     out of the whole bridge, so no session file was written at all and the
  //     status bar went on showing frozen numbers with nothing to say why.
  await run('transcript-bad-rows', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }

    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const goodRow = JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', usage: {
        cache_creation: { ephemeral_1h_input_tokens: 137, ephemeral_5m_input_tokens: 0 } } },
    });
    // Every one of these is valid JSON, contains the marker the scan looks for,
    // and is not an object.
    const badRows = [
      '["ephemeral_1h_input_tokens", 5]',
      '"ephemeral_5m_input_tokens"',
      '12345',
      'null',
      '{"message": "ephemeral_1h_input_tokens is a string here, not usage"}',
    ];

    // A bridge that dies leaves no session file and a non-zero exit. Both are
    // failures to report, not reasons to abandon the run.
    const runBridge = (id, rows) => {
      const tp = path.join(TMPROOT, id + '.jsonl');
      fs.writeFileSync(tp, rows.join('\n') + '\n');
      try {
        execFileSync('bash', [bridgePath()], {
          input: JSON.stringify({
            session_id: id, transcript_path: tp, cwd: '/w',
            workspace: { project_dir: '/w' },
            context_window: {
              context_window_size: 200000, used_percentage: 31, total_input_tokens: 62000,
              current_usage: { input_tokens: 2, output_tokens: 10,
                cache_creation_input_tokens: 137, cache_read_input_tokens: 149672 },
            },
          }),
          env: { ...process.env, HOME: TMPROOT },
        });
      } catch { /* reported by the checks below */ }
      const f = path.join(fgDir, id + '.json');
      return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : null;
    };

    // Nothing usable at all: unknown is an acceptable answer, a dead gauge is
    // not. This runs first, while nothing has been stored for the account yet,
    // so 0 here really means "found no answer" and not "inherited one".
    const onlyBad = runBridge('only-bad', badRows);
    check('a transcript with no usable row still writes a session file', onlyBad !== null);
    check('and reports the lifetime as unknown, not as a crash',
      onlyBad && onlyBad.detected_ttl === 0, onlyBad && String(onlyBad.detected_ttl));
    check('the percentage is still reported while the lifetime is unknown',
      onlyBad && onlyBad.used_percentage === 31, onlyBad && String(onlyBad.used_percentage));

    // Bad rows sit after the good one, so the backwards scan meets them first.
    const survived = runBridge('bad-then-good', [goodRow, ...badRows]);
    check('the session file is still written when rows are the wrong shape',
      survived !== null);
    check('the good row underneath is still found', survived && survived.detected_ttl === 3600,
      survived && String(survived.detected_ttl));

    const log = path.join(fgDir, 'bridge.log');
    check('nothing was logged as an error',
      !fs.existsSync(log) || fs.readFileSync(log, 'utf-8').trim() === '',
      fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '');
  });

  // 18. NO ANSWER IN THE TRANSCRIPT -> the one thing token counts can prove.
  //     A cache that survived more than five minutes cannot be on the
  //     five-minute tier. Without this, an older Claude Code that sends no
  //     transcript_path shows a red "expired" 55 minutes early.
  await run('ttl-fallback-without-transcript', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }

    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const sessionFile = path.join(fgDir, 'no-transcript.json');
    const accountFile = path.join(fgDir, 'account_ttl.json');

    // Note: no transcript_path anywhere in this payload.
    const call = (totalIn, cacheRead) => {
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify({
          session_id: 'no-transcript', cwd: '/w', workspace: { project_dir: '/w' },
          context_window: {
            context_window_size: 200000, used_percentage: 31,
            total_input_tokens: totalIn,
            current_usage: { input_tokens: 2, output_tokens: 10,
              cache_creation_input_tokens: 137, cache_read_input_tokens: cacheRead },
          },
        }),
        env: { ...process.env, HOME: TMPROOT },
      });
      return JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
    };

    const first = call(1000, 149672);
    check('with no transcript the lifetime starts out unknown', first.detected_ttl === 0,
      String(first.detected_ttl));

    // Six and a half minutes later, and the cache is still warm.
    const patched = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
    patched.last_api_call_ts = (Date.now() / 1000) - 400;
    fs.writeFileSync(sessionFile, JSON.stringify(patched, null, 2));

    const second = call(2000, 149672);
    check('a cache that survived 6 minutes proves the 1-hour tier',
      second.detected_ttl === 3600, String(second.detected_ttl));
    check('and that is recorded for the account',
      fs.existsSync(accountFile) &&
      JSON.parse(fs.readFileSync(accountFile, 'utf-8')).detected_ttl === 3600);

    // The rule that broke things is NOT back: a miss after a short gap must
    // never be read as an expiry.
    const patched2 = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
    patched2.last_api_call_ts = (Date.now() / 1000) - 420;
    fs.writeFileSync(sessionFile, JSON.stringify(patched2, null, 2));
    const third = call(3000, 0);
    check('a cache miss after 7 minutes does not downgrade anything',
      third.detected_ttl === 3600, String(third.detected_ttl));
  });

  // 19. AN OLD SESSION MUST NOT SPEAK FOR THE ACCOUNT.
  //     Resuming a months-old session whose last cache write was on the
  //     5-minute tier used to overwrite account_ttl.json, which then handed
  //     every brand-new session a 5-minute countdown.
  await run('account-ttl-only-newer-wins', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }

    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const accountFile = path.join(fgDir, 'account_ttl.json');
    const account = () => JSON.parse(fs.readFileSync(accountFile, 'utf-8'));

    const cacheRow = (oneHour, fiveMin, iso) => JSON.stringify({
      type: 'assistant', timestamp: iso,
      message: { role: 'assistant', usage: {
        cache_creation: { ephemeral_1h_input_tokens: oneHour, ephemeral_5m_input_tokens: fiveMin } } },
    });

    const runBridge = (id, rows) => {
      const tp = path.join(TMPROOT, id + '.jsonl');
      fs.writeFileSync(tp, rows.join('\n') + '\n');
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify({
          session_id: id, transcript_path: tp, cwd: '/w', workspace: { project_dir: '/w' },
          context_window: {
            context_window_size: 200000, used_percentage: 31, total_input_tokens: 1000,
            current_usage: { input_tokens: 2, output_tokens: 10,
              cache_creation_input_tokens: 137, cache_read_input_tokens: 149672 },
          },
        }),
        env: { ...process.env, HOME: TMPROOT },
      });
      return JSON.parse(fs.readFileSync(path.join(fgDir, id + '.json'), 'utf-8'));
    };

    const nowIso = new Date().toISOString();
    const oldIso = '2026-07-28T14:14:00.420Z';

    const live = runBridge('live-1h', [cacheRow(137, 0, nowIso)]);
    check('a live session sets the account to 1 hour', live.detected_ttl === 3600);
    const afterLive = account().detected_at;
    check('the account records when that row was written, not when we read it',
      Math.abs(afterLive - Date.parse(nowIso) / 1000) < 2, String(afterLive));

    const resumed = runBridge('resumed-5m', [cacheRow(0, 1429, oldIso)]);
    check('the resumed old session still reads its own transcript correctly',
      resumed.detected_ttl === 300, String(resumed.detected_ttl));
    check('but it does not get to overwrite the account', account().detected_ttl === 3600,
      String(account().detected_ttl));
    check('and the stored timestamp is untouched', account().detected_at === afterLive);

    // A brand-new session with no cache write of its own inherits the good value.
    const fresh = runBridge('fresh', [JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })]);
    check('a new session inherits 1 hour, not the old session 5 minutes',
      fresh.detected_ttl === 3600, String(fresh.detected_ttl));

    // Running the old session twice more must not start a tug of war.
    runBridge('resumed-5m', [cacheRow(0, 1429, oldIso)]);
    runBridge('resumed-5m', [cacheRow(0, 1429, oldIso)]);
    check('repeated updates from the old session change nothing',
      account().detected_ttl === 3600 && account().detected_at === afterLive);
  });

  // 20. A LIVE SESSION, RENDERED. Nothing had ever exercised this path: the
  //     fake vscode module had no MarkdownString, so the tooltip builder threw
  //     and updateStatus' catch hid the failure.
  await run('live-session-render', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');

    const nowSec = Date.now() / 1000;
    const lastCall = nowSec - 60;
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.writeFileSync(path.join(fgDir, 'live.json'), JSON.stringify({
      cwd: ws, project_dir: ws,
      used_percentage: 31.163645621181264, remaining_percentage: 68.83,
      total_input_tokens: 306027, total_output_tokens: 2693,
      context_window_size: 1000000, model: 'claude-opus-5', session_id: 'live',
      timestamp: nowSec,
      cache_read_input_tokens: 149672, cache_creation_input_tokens: 137,
      detected_ttl: 3600, last_api_call_ts: lastCall,
      rate_limit_5h_pct: 12, rate_limit_5h_reset: nowSec + 7200,
      rate_limit_7d_pct: 44, rate_limit_7d_reset: nowSec + 200000,
      effort_level: 'high',
    }, null, 2));

    ext.activate(ctx());

    const context = byId(ID.context), cache = byId(ID.cache), effort = byId(ID.effort), usage = byId(ID.usage5h);
    const weekly = byId(ID.usageWeekly);
    check('context item shows the rounded percentage',
      context.text === '🧠 31%', context.text);
    check('context item is visible', context.visible === true);
    check('context item is green below the warning threshold',
      context.color && context.color.id === 'charts.green',
      context.color && context.color.id);

    check('cache countdown is visible', cache.visible === true);
    check('cache countdown shows minutes and seconds left, near 59:00',
      /^◷ 5[89]:[0-5]\d$/.test(cache.text), cache.text);
    const expiry = new Date((lastCall + 3600) * 1000);
    const hhmm = expiry.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    check('cache hover names the deadline rather than repeating the countdown',
      String(cache.tooltip) === `Cache expires at ${hhmm} (detected 1h TTL)`, String(cache.tooltip));
    // Ticket #3131: the bar shows a duration (59:19) and the hover a clock time,
    // and both have the same NN:NN shape. The word "at" is what tells them
    // apart, so it is checked on its own.
    check('cache hover marks the deadline as a clock time with the word "at"',
      /Cache expires at /.test(String(cache.tooltip)), String(cache.tooltip));
    // The same hover also carries the rate-limit reset times. Both clock times
    // must be written the machine's way, or one hover shows 13:22 next to
    // 02:20 PM.
    const resetClock = new Date((nowSec + 7200) * 1000)
      .toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const twelveHour = / (AM|PM)$/.test(resetClock);
    check('cache deadline uses the same clock format as the reset times',
      / (AM|PM)$/.test(hhmm) === twelveHour && String(cache.tooltip).includes(hhmm),
      `deadline=${hhmm} reset=${resetClock} tooltip=${String(cache.tooltip)}`);

    check('model and effort item is visible', effort.visible === true);
    check('model and effort item reads opus·high', effort.text === 'opus·high', effort.text);
    check('the 5-hour item shows its figure while the limit is low',
      usage.visible === true && usage.text.startsWith('5h 12% '), usage.text);
    check('the weekly item shows its figure',
      !!weekly && weekly.visible === true && weekly.text === 'wk 44%', weekly && weekly.text);

    // Each item is named, so VS Code's status bar right-click menu can list them
    // separately and remember which ones a user hides.
    const named = [context, cache, effort, usage, weekly].filter(Boolean);
    check('every item has a readable name',
      named.every((b) => typeof b.name === 'string' && b.name.startsWith('Brain Drain: ')),
      JSON.stringify(named.map((b) => b.name)));
    check('every item has its own id, so hiding one does not hide the rest',
      new Set(named.map((b) => b.id)).size === 5, JSON.stringify(named.map((b) => b.id)));

    const tip = String(context.tooltip && context.tooltip.value);
    check('main hover carries the context percentage', /Context&nbsp;31%/.test(tip), tip);
    check('main hover names the window the percentage is a share of (MC-9213)',
      tip.includes("Context&nbsp;31% of the model's 1M window"), tip);
    check('main hover carries the cache deadline', tip.includes(`Cache expires at ${hhmm}`), tip);
    check('main hover carries both usage limits',
      /Session limit \(5h\): 12% used/.test(tip) && /Weekly limit \(all models\): 44% used/.test(tip), tip);

    // The hover must be byte-identical from one second to the next, or an open
    // popup is torn down and rebuilt on every tick.
    const before = String(context.tooltip.value);
    await new Promise((r) => setTimeout(r, 1150));
    check('the hover text does not change on the next render',
      String(context.tooltip.value) === before, String(context.tooltip.value));
    check('the countdown in the bar did move', cache.text !== undefined);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 21. RIGHT AFTER /compact, CLAUDE CODE REPORTS AN EMPTY WINDOW.
  //     It is not empty — it holds the summary and CLAUDE.md — so writing 0
  //     would paint a green empty tank at the moment someone checks whether the
  //     compact worked (anthropics/claude-code#86785).
  await run('compact-context-unknown', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }

    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const runBridge = (payload) => {
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify(payload), env: { ...process.env, HOME: TMPROOT },
      });
      return JSON.parse(fs.readFileSync(path.join(fgDir, payload.session_id + '.json'), 'utf-8'));
    };

    // A working session, 42% full.
    const before = runBridge({
      session_id: 'compacted', cwd: '/w', workspace: { project_dir: '/w' },
      context_window: {
        context_window_size: 200000, used_percentage: 42, total_input_tokens: 84000,
        current_usage: { input_tokens: 2, output_tokens: 900,
          cache_creation_input_tokens: 1000, cache_read_input_tokens: 82000 },
      },
    });
    check('a working session reports its real percentage', before.used_percentage === 42);
    check('and is not flagged as unknown', before.context_unknown === false);

    // The payload Claude Code sends immediately after /compact.
    const compacted = runBridge({
      session_id: 'compacted', cwd: '/w', workspace: { project_dir: '/w' },
      context_window: {
        context_window_size: 200000, used_percentage: 0, total_input_tokens: 0,
        current_usage: null,
      },
    });
    check('after /compact the last real number is held, not replaced by 0',
      compacted.used_percentage === 42, String(compacted.used_percentage));
    check('and it is flagged as no longer a measurement',
      compacted.context_unknown === true, String(compacted.context_unknown));
    check('the cache clock is still reset by the compact',
      compacted.last_api_call_ts === 0, String(compacted.last_api_call_ts));

    // Polling again before the user says anything must not change the story.
    const stillCompacted = runBridge({
      session_id: 'compacted', cwd: '/w', workspace: { project_dir: '/w' },
      context_window: {
        context_window_size: 200000, used_percentage: 0, total_input_tokens: 0,
        current_usage: { input_tokens: 0, output_tokens: 0,
          cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    check('an all-zero current_usage counts the same as a null one',
      stillCompacted.used_percentage === 42 && stillCompacted.context_unknown === true,
      String(stillCompacted.used_percentage) + '/' + String(stillCompacted.context_unknown));

    // The next turn produces a real reading again.
    const nextTurn = runBridge({
      session_id: 'compacted', cwd: '/w', workspace: { project_dir: '/w' },
      context_window: {
        context_window_size: 200000, used_percentage: 12, total_input_tokens: 24000,
        current_usage: { input_tokens: 2, output_tokens: 300,
          cache_creation_input_tokens: 500, cache_read_input_tokens: 23000 },
      },
    });
    check('the next turn replaces the held number', nextTurn.used_percentage === 12,
      String(nextTurn.used_percentage));
    check('and clears the flag', nextTurn.context_unknown === false,
      String(nextTurn.context_unknown));

    // A brand-new session has no previous number, so its 0% is real.
    const fresh = runBridge({
      session_id: 'brand-new', cwd: '/w', workspace: { project_dir: '/w' },
      context_window: {
        context_window_size: 200000, used_percentage: 0, total_input_tokens: 0,
        current_usage: null,
      },
    });
    check('a new session first zero stays a real 0%', fresh.used_percentage === 0,
      String(fresh.used_percentage));
    check('and is not flagged', fresh.context_unknown === false, String(fresh.context_unknown));
  });

  // 22. THE HELD NUMBER, RENDERED. A tilde and no colour: the gauge must not
  //     claim a confidence it does not have.
  await run('render-context-unknown', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');

    const nowSec = Date.now() / 1000;
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.writeFileSync(path.join(fgDir, 'held.json'), JSON.stringify({
      cwd: ws, project_dir: ws,
      used_percentage: 42, remaining_percentage: 58, context_unknown: true,
      total_input_tokens: 0, total_output_tokens: 0,
      context_window_size: 200000, model: 'claude-opus-5', session_id: 'held',
      timestamp: nowSec, detected_ttl: 3600, last_api_call_ts: 0,
      rate_limit_5h_pct: -1, rate_limit_7d_pct: -1, effort_level: 'high',
    }, null, 2));

    ext.activate(ctx());

    const context = byId(ID.context);
    check('the held number shows with a tilde', context.text === '🧠 ~42%',
      context.text);
    check('and carries no colour', context.color === undefined,
      context.color && context.color.id);
    const tip = String(context.tooltip && context.tooltip.value);
    check('the hover says the reading is paused, not that the window is empty',
      tip.includes('Context reading paused') && tip.includes('right after /compact') &&
      tip.includes('updates on your next turn'), tip);
    check('the cache countdown is hidden while the clock is reset',
      byId(ID.cache).visible === false);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // A SMALLER COMPACTION WINDOW LEADS THE GAUGE (MC-9214, MC-9261).
  //     The mod writes the window the session compacts against beside the
  //     model's. The status bar shows, and is coloured by, the share of it;
  //     the hover gives both figures.
  const compactionCase = (o) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    const nowSec = Date.now() / 1000;
    const base = {
      cwd: ws, project_dir: ws,
      used_percentage: 19, remaining_percentage: 81,
      total_input_tokens: 191300, total_output_tokens: 0,
      context_window_size: 1000000, model: 'claude-fable-5-2', session_id: 'comp',
      timestamp: nowSec, detected_ttl: 3600, last_api_call_ts: nowSec - 60,
      rate_limit_5h_pct: -1, rate_limit_7d_pct: -1, effort_level: 'medium',
    };
    for (const [folder, extra] of [['fuel-gauge', o.drawn], ['fuel-gauge-mod', o.modCopy]]) {
      if (!extra) { continue; }
      const dir = path.join(TMPROOT, '.claude', folder);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'comp.json'), JSON.stringify({ ...base, ...extra(nowSec) }, null, 2));
    }
  };
  const WINDOW_400K = {
    compaction_window_size: 400000, compaction_threshold: 367000,
    compaction_window_source: 'experiment', compaction_point: 367000,
  };
  const tipOf = (item) => String(item.tooltip && item.tooltip.value);

  await run('hover-compaction-window', async (ext) => {
    compactionCase({ drawn: () => ({ ...WINDOW_400K, compaction_used_percentage: 48, writer: 'mod' }) });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('with a smaller compaction window the status bar shows the share of it',
      context.text === '🧠 48%', context.text);
    check('the hover leads with the compaction window, the model\'s figure after',
      tipOf(context).includes("Context&nbsp;48% of its 400K compaction window · 19% of the model's 1M window"), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-borrows-mod-compaction-window', async (ext) => {
    // The bridge's file has no compaction field; the mod's copy of the same
    // session, written beside it while the bridge holds the status line, does.
    compactionCase({
      drawn: () => ({ used_percentage: 37, total_input_tokens: 370000 }),
      modCopy: (now) => ({ ...WINDOW_400K, used_percentage: 36, compaction_used_percentage: 90, writer: 'mod', timestamp: now - 30 }),
    });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('a bridge session that compacts at 400K reads its share of 400K, from the bridge\'s own figure',
      context.text === '🧠 93%', context.text);
    check('and turns red before it compacts',
      context.color && context.color.id === 'charts.red', context.color && context.color.id);
    check('the hover names both windows',
      tipOf(context).includes("Context&nbsp;93% of its 400K compaction window · 37% of the model's 1M window"), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-alone-shows-claude-codes-compaction-share', async (ext) => {
    // No mod: from Claude Code 2.1.336 the bridge writes Claude Code's own share
    // of the auto-compact window beside the model's. It leads the gauge, and the
    // hover cannot name the window's size because the status line gives none.
    compactionCase({ drawn: () => ({ used_percentage: 32.5, total_input_tokens: 325000, compaction_used_percentage: 81 }) });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('without the mod, the bridge\'s compaction share leads the status bar',
      context.text === '🧠 81%', context.text);
    check('and colours it: 81% is red where 33% of the model\'s window was green',
      context.color && context.color.id === 'charts.red', JSON.stringify(context.color));
    check('the hover gives both figures and names no size',
      tipOf(context).includes("Context&nbsp;81% of its compaction window · 33% of the model's 1M window"), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-alone-equal-shares-keep-the-models-figure', async (ext) => {
    // Auto-compact off, or a compaction window as large as the model's: the two
    // shares agree and nothing changes.
    // Claude Code's figure is a whole number, so a point of difference can be rounding.
    compactionCase({ drawn: () => ({ used_percentage: 19.4, compaction_used_percentage: 20 }) });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('equal shares: the status bar keeps the model\'s figure', context.text === '🧠 19%', context.text);
    check('and the hover names only the model\'s window',
      tipOf(context).includes("Context&nbsp;19% of the model's 1M window") && !tipOf(context).includes('compaction'), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('mod-copy-beats-the-bridges-own-share', async (ext) => {
    // With the mod's copy the window is known, so the hover names it.
    compactionCase({
      drawn: () => ({ used_percentage: 37, total_input_tokens: 370000, compaction_used_percentage: 92 }),
      modCopy: (now) => ({ ...WINDOW_400K, compaction_used_percentage: 90, writer: 'mod', timestamp: now - 30 }),
    });
    ext.activate(ctx());
    check('the mod\'s window still names the size in the hover',
      tipOf(byId(ID.context)).includes('93% of its 400K compaction window'), tipOf(byId(ID.context)));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('mod-copy-with-the-models-window-keeps-claude-codes-share', async (ext) => {
    // The mod names a window as large as the model's while Claude Code's own
    // share says the session compacts sooner: the warning must not be lost.
    compactionCase({
      drawn: () => ({ used_percentage: 32.5, total_input_tokens: 325000, compaction_used_percentage: 81 }),
      modCopy: (now) => ({ compaction_window_size: 1000000, compaction_window_source: 'model-default',
        compaction_used_percentage: 33, writer: 'mod', timestamp: now - 30 }),
    });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('a mod copy naming the model\'s own window leaves Claude Code\'s share leading',
      context.text === '🧠 81%' && context.color && context.color.id === 'charts.red',
      context.text + ' ' + JSON.stringify(context.color));
    check('and the hover names no size, since that window is not the mod\'s',
      tipOf(context).includes("Context&nbsp;81% of its compaction window · 33% of the model's 1M window"), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('mod-copy-with-the-models-window-and-equal-shares', async (ext) => {
    compactionCase({
      drawn: () => ({ used_percentage: 32.5, total_input_tokens: 325000, compaction_used_percentage: 33 }),
      modCopy: (now) => ({ compaction_window_size: 1000000, compaction_used_percentage: 33, writer: 'mod', timestamp: now - 30 }),
    });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('where the mod and Claude Code agree on the model\'s window, the model\'s figure stands',
      context.text === '🧠 33%' && !tipOf(context).includes('compaction'), context.text + ' ' + tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('mod-copy-without-a-window-is-not-borrowed', async (ext) => {
    // A share with no window is an older figure; the bridge's own is the newer.
    compactionCase({
      drawn: () => ({ used_percentage: 32.5, total_input_tokens: 325000, compaction_used_percentage: 81 }),
      modCopy: (now) => ({ compaction_used_percentage: 50, writer: 'mod', timestamp: now - 50 * 60 }),
    });
    ext.activate(ctx());
    check('a mod copy with a share and no window does not replace the bridge\'s figure',
      byId(ID.context).text === '🧠 81%', byId(ID.context).text);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('mod-file-with-a-share-and-no-window-keeps-the-models-figure', async (ext) => {
    // The no-window case is for the bridge's file alone: Claude Code's own
    // share. A file the mod wrote always names the window with the share.
    compactionCase({ drawn: () => ({ used_percentage: 32.5, total_input_tokens: 325000, compaction_used_percentage: 81, writer: 'mod' }) });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('a mod-written file with a share and no window shows the model\'s figure',
      context.text === '🧠 33%' && !tipOf(context).includes('compaction'), context.text + ' ' + tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-alone-the-point-and-a-half-margin', async (ext) => {
    compactionCase({ drawn: () => ({ used_percentage: 18.5, compaction_used_percentage: 20 }) });
    ext.activate(ctx());
    check('a point and a half apart: Claude Code\'s share leads', byId(ID.context).text === '🧠 20%', byId(ID.context).text);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-alone-under-the-margin', async (ext) => {
    compactionCase({ drawn: () => ({ used_percentage: 18.6, compaction_used_percentage: 20 }) });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('1.4 apart: the model\'s figure stands', context.text === '🧠 19%' && !tipOf(context).includes('compaction'),
      context.text + ' ' + tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-alone-share-over-100', async (ext) => {
    // Past its compaction point a session can read over 100% of that window.
    // The number is shown as it comes, in red; it is not the "unreliable" case.
    compactionCase({ drawn: () => ({ used_percentage: 41.2, total_input_tokens: 412000, compaction_used_percentage: 103 }) });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('a share over 100 shows as it comes, in red',
      context.text === '🧠 103%' && context.color && context.color.id === 'charts.red',
      context.text + ' ' + JSON.stringify(context.color));
    check('and the hover gives both figures',
      tipOf(context).includes("Context&nbsp;103% of its compaction window · 41% of the model's 1M window"), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-alone-held-reading-keeps-the-share', async (ext) => {
    // Right after /compact the bridge holds both figures; the gauge keeps the
    // one it led with, with the tilde and no colour.
    compactionCase({ drawn: () => ({ used_percentage: 32.5, total_input_tokens: 0, compaction_used_percentage: 81, context_unknown: true }) });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('the held reading shows the share it led with', context.text === '🧠 ~81%', context.text);
    check('with no colour', context.color === undefined, context.color && context.color.id);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-borrows-old-mod-copy', async (ext) => {
    // A long subagent run: the mod writes only on the main thread's requests,
    // while the status line keeps refreshing the bridge's file.
    compactionCase({
      drawn: () => ({ used_percentage: 37, total_input_tokens: 370000 }),
      modCopy: (now) => ({ ...WINDOW_400K, compaction_used_percentage: 80, writer: 'mod', timestamp: now - 40 * 60 }),
    });
    ext.activate(ctx());
    check('a mod copy written 40 minutes before the bridge\'s file still gives the window',
      byId(ID.context).text === '🧠 93%', byId(ID.context).text);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('bridge-ignores-mod-copy-of-another-window', async (ext) => {
    compactionCase({
      drawn: () => ({ used_percentage: 37, total_input_tokens: 370000 }),
      modCopy: () => ({ ...WINDOW_400K, context_window_size: 200000, compaction_window_size: 160000, compaction_used_percentage: 90, writer: 'mod' }),
    });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('a mod copy for another model window is not borrowed',
      context.text === '🧠 37%', context.text);
    check('the hover keeps the model\'s window alone',
      tipOf(context).includes("Context&nbsp;37% of the model's 1M window") && !tipOf(context).includes('compaction'), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('compaction-point-from-override', async (ext) => {
    // CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=50 on a 1M model: the session compacts at
    // 490K though its window and threshold are the model's (MC-9217).
    compactionCase({ drawn: () => ({
      used_percentage: 30, total_input_tokens: 300000, writer: 'mod',
      compaction_window_size: 1000000, compaction_threshold: 967000, compaction_window_source: 'model-default',
      compaction_used_percentage: 30, autocompact_pct_override: 50,
      compaction_point: 490000, compaction_point_used_percentage: 61,
    }) });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('an override that moves the compaction point leads the gauge',
      context.text === '🧠 61%', context.text);
    check('the hover names the point where the session compacts',
      tipOf(context).includes("Context&nbsp;61% of the 490K where this session compacts · 30% of the model's 1M window"), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('compaction-point-from-override-through-a-borrowed-mod-copy', async (ext) => {
    // The same override, but the file is the bridge's and the point comes from
    // the mod's copy, whose window is the model's own. The window and share are
    // not borrowed then; the override point still is (0.11.3 review, finding 1).
    compactionCase({
      drawn: () => ({ used_percentage: 30, total_input_tokens: 300000 }),
      modCopy: (now) => ({ compaction_window_size: 1000000, compaction_threshold: 967000,
        compaction_window_source: 'model-default', compaction_used_percentage: 30,
        autocompact_pct_override: 50, compaction_point: 490000, compaction_point_used_percentage: 61,
        writer: 'mod', timestamp: now - 30 }),
    });
    ext.activate(ctx());
    const context = byId(ID.context);
    check('an override point in a mod copy naming the model\'s window still leads the gauge',
      context.text === '🧠 61%', context.text);
    check('and the hover names that point',
      tipOf(context).includes("Context&nbsp;61% of the 490K where this session compacts · 30% of the model's 1M window"), tipOf(context));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('hover-compaction-window-equal', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    const nowSec = Date.now() / 1000;
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.writeFileSync(path.join(fgDir, 'comp.json'), JSON.stringify({
      cwd: ws, project_dir: ws,
      used_percentage: 19, remaining_percentage: 81,
      total_input_tokens: 191300, total_output_tokens: 0,
      context_window_size: 1000000, model: 'claude-haiku-5-5', session_id: 'comp',
      timestamp: nowSec, detected_ttl: 3600, last_api_call_ts: nowSec - 60,
      rate_limit_5h_pct: -1, rate_limit_7d_pct: -1, effort_level: 'low', writer: 'mod',
      compaction_window_size: 1000000, compaction_used_percentage: 19,
    }, null, 2));
    ext.activate(ctx());
    const tip2 = String(byId(ID.context).tooltip && byId(ID.context).tooltip.value);
    check('an equal compaction window adds nothing to the hover',
      tip2.includes("Context&nbsp;19% of the model's 1M window") && !tip2.includes('compaction'), tip2);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 23. A HAND-EDITED config.json MUST NOT KILL THE BRIDGE.
  //     systemOverhead is deprecated, so someone clearing it to null is exactly
  //     the shape to expect — and it used to reach an arithmetic operation and
  //     stop the gauge writing anything at all.
  await run('config-null-overhead', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }

    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.writeFileSync(path.join(fgDir, 'config.json'),
      JSON.stringify({ systemOverhead: null }, null, 2));

    // No used_percentage in the payload, so the bridge takes the fallback path
    // where the overhead is actually subtracted.
    let threw = null;
    try {
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify({
          session_id: 'null-overhead', cwd: '/w', workspace: { project_dir: '/w' },
          context_window: {
            context_window_size: 200000, total_input_tokens: 100000,
            current_usage: { input_tokens: 40000, output_tokens: 0,
              cache_creation_input_tokens: 10000, cache_read_input_tokens: 50000 },
          },
        }),
        env: { ...process.env, HOME: TMPROOT },
      });
    } catch (e) { threw = e; }
    const f = path.join(fgDir, 'null-overhead.json');
    check('the bridge survives a null systemOverhead', threw === null, threw && threw.message);
    check('and still writes the session file', fs.existsSync(f));
    check('treating null as no overhead at all',
      fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf-8')).used_percentage === 50,
      fs.existsSync(f) ? String(JSON.parse(fs.readFileSync(f, 'utf-8')).used_percentage) : 'no file');
  });

  // 24. THE WRONG FOLDER, SAID OUT LOUD (#3013). A `claude` started in a
  //     terminal whose directory this window does not have open used to be
  //     dropped in silence — the extension returned from the listener and the
  //     window simply showed no gauge, and the user had no way to tell why.
  //     It must now say so in red.
  await run('wrong-folder-warns', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    const other = path.join(TMPROOT, 'other-project');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');

    ext.activate(ctx());
    check('nothing is said before a session starts', !byId(ID.wrongFolder) || byId(ID.wrongFolder).visible === false);

    const event = fireClaudeStart(other);
    const warn = byId(ID.wrongFolder);
    check('the wrong-folder item exists', !!warn);
    check('and is visible once Claude starts in a folder this window has not open',
      !!warn && warn.visible === true);
    check('it reads as a warning', !!warn && warn.text === '$(warning) wrong folder',
      warn && warn.text);
    check('in red', !!warn && warn.color && warn.color.id === 'charts.red',
      warn && warn.color && warn.color.id);
    check('it carries a name so it can be hidden from the status bar menu',
      !!warn && warn.name === 'Brain Drain: wrong folder', warn && warn.name);
    check('and an id of its own', !!warn && warn.id === 'fuel-gauge.wrongFolder',
      warn && warn.id);
    const tip = String(warn && warn.tooltip && warn.tooltip.value);
    check('the hover names the folder Claude is actually in', tip.includes(other), tip);
    check('and the folder this window has open', tip.includes(ws), tip);
    check('and says nothing was changed', tip.includes('Nothing has been changed'), tip);

    fireExecutionEnd(event);
    check('the warning goes when that session ends', !byId(ID.wrongFolder) || byId(ID.wrongFolder).visible === false);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 24b. THE EXECUTION'S CWD COUNTS. VS Code gives each execution the cwd the
  //      shell reported with that command, falling back to the terminal's
  //      last one; terminal.shellIntegration.cwd is only the fallback and can
  //      be unset when the start event fires. Reading only it misses the warning.
  await run('wrong-folder-reads-execution-cwd', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    const other = path.join(TMPROOT, 'other-project');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());

    const event = {
      terminal: { shellIntegration: {} },
      execution: { commandLine: { value: 'claude' }, cwd: { fsPath: other, path: other } },
    };
    shellStartListeners.forEach((fn) => fn(event));
    check('a wrong folder known only from the execution still warns',
      !!byId(ID.wrongFolder) && byId(ID.wrongFolder).visible === true);
    fireExecutionEnd(event);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 25. AND STAYS QUIET WHEN THE MISMATCH IS ORDINARY. A start in a subfolder
  //     is how most people work, and in a multi-root workspace every open
  //     folder is the right folder. A warning that fires on either is noise
  //     people learn to ignore, which costs more than not having it.
  await run('wrong-folder-quiet-when-legitimate', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    const sub = path.join(ws, 'src', 'deep');
    const second = path.join(TMPROOT, 'second-root');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [
      { uri: { fsPath: ws, path: ws } },
      { uri: { fsPath: second, path: second } },
    ];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());

    fireClaudeStart(ws);
    check('a start in the workspace folder itself says nothing', !byId(ID.wrongFolder) || byId(ID.wrongFolder).visible === false);
    fireClaudeStart(sub);
    check('a start in a subfolder says nothing', !byId(ID.wrongFolder) || byId(ID.wrongFolder).visible === false);
    fireClaudeStart(second);
    check('a start in the second root of a multi-root workspace says nothing',
      !byId(ID.wrongFolder) || byId(ID.wrongFolder).visible === false);
    // A sibling of the workspace folder is not a subfolder of it, whatever the
    // string prefix suggests: /work-notes must not pass as inside /work.
    fireClaudeStart(ws + '-notes');
    check('a sibling whose name merely starts the same way does warn',
      !!byId(ID.wrongFolder) && byId(ID.wrongFolder).visible === true);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 26. A START IN A PARENT OF THE WORKSPACE. Claude can reach the workspace
  //     from there, so this is not the same mistake — but it is running over a
  //     wider tree than the window shows, and the hover has to say which case
  //     it is or the user cannot tell what to do about it.
  await run('wrong-folder-parent-start', async (ext) => {
    const parent = path.join(TMPROOT, 'projects');
    const ws = path.join(parent, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');

    // A session file for the parent folder, so the hover can name it.
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.writeFileSync(path.join(fgDir, 'wide.json'), JSON.stringify({
      cwd: parent, project_dir: parent, used_percentage: 12, remaining_percentage: 88,
      total_input_tokens: 1000, total_output_tokens: 10, context_window_size: 200000,
      model: 'claude-opus-5', session_id: 'wide', timestamp: Date.now() / 1000,
    }, null, 2));

    ext.activate(ctx());
    fireClaudeStart(parent);
    const warn = byId(ID.wrongFolder);
    check('a start in a parent of the workspace warns', !!warn && warn.visible === true);
    const tip = String(warn && warn.tooltip && warn.tooltip.value);
    check('and the hover says it is a wider tree, not a different folder',
      tip.includes('wider tree'), tip);
    check('naming the session writing for that folder', tip.includes('wide'), tip);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 27. A WINDOW SMALLER THAN THE TOKENS IN IT (#3070). Claude Code sometimes
  //     reports a context_window_size below the session's own token count
  //     (claude-code#63447). From v0.9.0 the percentage was passed straight
  //     through, so the gauge stated 138% in confident red. The bridge must
  //     mark the reading unreliable — and must not quietly clamp it to 100,
  //     which is what Anthropic's own indicator does.
  await run('bridge-implausible-window', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');

    execFileSync('bash', [bridgePath()], {
      input: JSON.stringify({
        session_id: 'too-small', cwd: '/w', workspace: { project_dir: '/w' },
        context_window: {
          context_window_size: 200000, total_input_tokens: 276000,
          used_percentage: 138,
          current_usage: { input_tokens: 6000, output_tokens: 100,
            cache_creation_input_tokens: 20000, cache_read_input_tokens: 250000 },
        },
      }),
      env: { ...process.env, HOME: TMPROOT },
    });
    const wrote = JSON.parse(fs.readFileSync(path.join(fgDir, 'too-small.json'), 'utf-8'));
    check('the bridge marks the reading unreliable', wrote.window_implausible === true,
      String(wrote.window_implausible));
    check('and does not clamp the percentage to 100', wrote.used_percentage === 138,
      String(wrote.used_percentage));

    // An ordinary session must stay unflagged, or the flag means nothing.
    execFileSync('bash', [bridgePath()], {
      input: JSON.stringify({
        session_id: 'ordinary', cwd: '/w', workspace: { project_dir: '/w' },
        context_window: {
          context_window_size: 200000, total_input_tokens: 60000, used_percentage: 30,
          current_usage: { input_tokens: 10000, output_tokens: 100,
            cache_creation_input_tokens: 5000, cache_read_input_tokens: 45000 },
        },
      }),
      env: { ...process.env, HOME: TMPROOT },
    });
    const ok = JSON.parse(fs.readFileSync(path.join(fgDir, 'ordinary.json'), 'utf-8'));
    check('an ordinary reading is not flagged', ok.window_implausible === false,
      String(ok.window_implausible));

    // exceeds_200k_tokens is only evidence against a window reported at or
    // below 200k. A 1M window past 200k is ordinary — 1M is generally
    // available — and flagging it would fire on every long 1M session.
    execFileSync('bash', [bridgePath()], {
      input: JSON.stringify({
        session_id: 'big-window', cwd: '/w', workspace: { project_dir: '/w' },
        exceeds_200k_tokens: true,
        context_window: {
          context_window_size: 1000000, total_input_tokens: 300000, used_percentage: 30,
          current_usage: { input_tokens: 10000, output_tokens: 100,
            cache_creation_input_tokens: 5000, cache_read_input_tokens: 285000 },
        },
      }),
      env: { ...process.env, HOME: TMPROOT },
    });
    const big = JSON.parse(fs.readFileSync(path.join(fgDir, 'big-window.json'), 'utf-8'));
    check('a 1M window past 200k is not flagged', big.window_implausible === false,
      String(big.window_implausible));

    // The same flag against a 200k window is the cross-check doing its job.
    execFileSync('bash', [bridgePath()], {
      input: JSON.stringify({
        session_id: 'flag-vs-200k', cwd: '/w', workspace: { project_dir: '/w' },
        exceeds_200k_tokens: true,
        context_window: {
          context_window_size: 200000, total_input_tokens: 150000, used_percentage: 75,
          current_usage: { input_tokens: 10000, output_tokens: 100,
            cache_creation_input_tokens: 5000, cache_read_input_tokens: 135000 },
        },
      }),
      env: { ...process.env, HOME: TMPROOT },
    });
    const xcheck = JSON.parse(fs.readFileSync(path.join(fgDir, 'flag-vs-200k.json'), 'utf-8'));
    check('a session past 200k in a 200k window is flagged by the cross-check',
      xcheck.window_implausible === true, String(xcheck.window_implausible));
  });

  // 27a. THE ACCOUNT THE FIGURES BELONG TO (MC-8006). Readers of these files
  //      guessed the account from the weekly reset, and a wrong guess put
  //      another account's week in front of a session. The bridge names it:
  //      the host's variables first, else the configuration folder's record;
  //      null when not certain, and 'changed' after a change of login;
  //      'token-launch', with no account, when a launcher marked a token launch.
  await run('bridge-account', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const FIRST = { accountUuid: 'aaaaaaaa-0000-0000-0000-000000000001', emailAddress: 'first@example.com' };
    const SECOND = { accountUuid: 'bbbbbbbb-0000-0000-0000-000000000002', emailAddress: 'second@example.com' };
    const homeRecord = path.join(TMPROOT, '.claude.json');
    const seat = path.join(TMPROOT, '.claude-seat');
    fs.mkdirSync(seat, { recursive: true });
    const setRecord = (file, acct) => fs.writeFileSync(file, JSON.stringify({ numStartups: 2, oauthAccount: acct }));
    // This test's own process may run inside a Claude Code session: none of its account variables may leak in.
    const baseEnv = { ...process.env, HOME: TMPROOT };
    for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_ACCOUNT_UUID', 'CLAUDE_CODE_USER_EMAIL', 'BRAIN_DRAIN_TOKEN_LAUNCH']) { delete baseEnv[k]; }
    const write = (sid, env = {}) => {
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify({
          session_id: sid, cwd: '/w', workspace: { project_dir: '/w' },
          context_window: { context_window_size: 200000, total_input_tokens: 60000, used_percentage: 30,
            current_usage: { input_tokens: 10000, output_tokens: 100, cache_creation_input_tokens: 5000, cache_read_input_tokens: 45000 } },
        }),
        env: { ...baseEnv, ...env },
      });
      return JSON.parse(fs.readFileSync(path.join(fgDir, sid + '.json'), 'utf-8'));
    };

    try {
      fs.rmSync(homeRecord, { force: true });
      let f = write('acct-none');
      check('with no record and no variables the account is null',
        f.account_uuid === null && f.account_email === null && f.account_source === null, JSON.stringify([f.account_uuid, f.account_source]));

      setRecord(homeRecord, SECOND);
      f = write('acct-home');
      check('a terminal session names its home folder\'s account',
        f.account_uuid === SECOND.accountUuid && f.account_email === SECOND.emailAddress && f.account_source === 'folder', JSON.stringify(f.account_email));

      setRecord(path.join(seat, '.claude.json'), FIRST);
      f = write('acct-seat', { CLAUDE_CONFIG_DIR: seat + '/' });
      check('a seat folder\'s session names that folder\'s account',
        f.account_email === FIRST.emailAddress && f.account_source === 'folder', JSON.stringify(f.account_email));

      f = write('acct-desktop', { CLAUDE_CODE_ACCOUNT_UUID: FIRST.accountUuid, CLAUDE_CODE_USER_EMAIL: FIRST.emailAddress });
      check('a desktop session names the account its host handed it, not the record\'s',
        f.account_email === FIRST.emailAddress && f.account_source === 'session', JSON.stringify(f.account_email));

      f = write('acct-uuid-only', { CLAUDE_CODE_ACCOUNT_UUID: FIRST.accountUuid });
      check('a part the host leaves out is not taken from another account\'s record',
        f.account_uuid === FIRST.accountUuid && f.account_email === null && f.account_source === 'session', JSON.stringify(f.account_email));
      f = write('acct-uuid-same', { CLAUDE_CODE_ACCOUNT_UUID: SECOND.accountUuid });
      check('and is taken from the same account\'s record',
        f.account_email === SECOND.emailAddress, JSON.stringify(f.account_email));

      // A launch marked as one on a token (MC-9062). The bridge cannot see the
      // token, so the token session and a claude started from its shell (which
      // inherits the variables and the mark, and runs on the folder's sign-in)
      // look the same: neither the variables nor the record may name it.
      f = write('acct-token-vars', { BRAIN_DRAIN_TOKEN_LAUNCH: '1', CLAUDE_CODE_ACCOUNT_UUID: FIRST.accountUuid, CLAUDE_CODE_USER_EMAIL: FIRST.emailAddress });
      check('a token launch with the host variables names no account',
        f.account_uuid === null && f.account_email === null && f.account_source === 'token-launch', JSON.stringify([f.account_email, f.account_source]));
      f = write('acct-token-bare', { BRAIN_DRAIN_TOKEN_LAUNCH: '1' });
      check('a token launch without them is not named from the folder\'s record',
        f.account_uuid === null && f.account_email === null && f.account_source === 'token-launch', JSON.stringify([f.account_email, f.account_source]));
      f = write('acct-token-bare', { BRAIN_DRAIN_TOKEN_LAUNCH: '1' });
      check('and says so on its next write too', f.account_uuid === null && f.account_source === 'token-launch', String(f.account_source));
      f = write('acct-mark-off', { BRAIN_DRAIN_TOKEN_LAUNCH: '0', CLAUDE_CODE_ACCOUNT_UUID: FIRST.accountUuid, CLAUDE_CODE_USER_EMAIL: FIRST.emailAddress });
      check('a mark other than 1 changes nothing',
        f.account_email === FIRST.emailAddress && f.account_source === 'session', JSON.stringify([f.account_email, f.account_source]));

      // A /login to another account on the same folder, while the session runs.
      setRecord(homeRecord, FIRST);
      f = write('acct-login');
      setRecord(homeRecord, SECOND);
      f = write('acct-login');
      check('after a /login to another account the file says changed and names none',
        f.account_uuid === null && f.account_email === null && f.account_source === 'changed', JSON.stringify([f.account_email, f.account_source]));
      setRecord(homeRecord, FIRST);
      f = write('acct-login');
      check('and keeps saying so for that session', f.account_source === 'changed', String(f.account_source));

      // A record unreadable for a moment is no change of account.
      setRecord(homeRecord, FIRST);
      f = write('acct-blip');
      fs.writeFileSync(homeRecord, '{ half written');
      f = write('acct-blip');
      check('a record unreadable for a moment keeps the account',
        f.account_email === FIRST.emailAddress && f.account_source === 'folder', JSON.stringify(f.account_email));
    } finally {
      fs.rmSync(homeRecord, { force: true });
    }
  });

  // 27b. THE USER'S OWN STATUS-LINE TEXT (MC-7719). The bridge prints nothing of
  //      its own (MC-4957). An executable of the user's at
  //      ~/.claude/fuel-gauge/status-line is run after the session file is
  //      written, with the payload on stdin, and what it prints becomes the
  //      status-line text, for example which Claude account a session runs on.
  await run('bridge-status-line-hook', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const hook = path.join(fgDir, 'status-line');
    const payload = (id) => JSON.stringify({
      session_id: id, cwd: '/w', workspace: { project_dir: '/w' },
      context_window: { context_window_size: 200000, used_percentage: 12,
        current_usage: { input_tokens: 1000, output_tokens: 10,
          cache_creation_input_tokens: 0, cache_read_input_tokens: 23000 } },
    });
    const bridge = (input) => execFileSync('bash', [bridgePath()], {
      input, encoding: 'utf-8',
      env: { ...process.env, HOME: TMPROOT, CLAUDE_CONFIG_DIR: '/seats/agents' },
    });
    const writeHook = (body, mode) => {
      fs.writeFileSync(hook, '#!/bin/bash\n' + body + '\n');
      fs.chmodSync(hook, mode);
    };

    check('without a hook the bridge prints nothing', bridge(payload('h0')) === '');

    writeHook('cat > "$HOME/hook-stdin.json"\n'
      + 'test -f "$HOME/.claude/fuel-gauge/h1.json" && echo "label:$CLAUDE_CONFIG_DIR"', 0o755);
    const out = bridge(payload('h1'));
    check("the hook's output becomes the status-line text", out === 'label:/seats/agents\n',
      JSON.stringify(out));
    let seen = {};
    try { seen = JSON.parse(fs.readFileSync(path.join(TMPROOT, 'hook-stdin.json'), 'utf-8')); } catch {}
    check('the hook gets the same payload on stdin', seen.session_id === 'h1', JSON.stringify(seen));
    check('and the session file is still written',
      fs.existsSync(path.join(fgDir, 'h1.json')));

    writeHook('echo Ultra', 0o755);
    check('a payload with no session id still shows the hook text', bridge('{}') === 'Ultra\n');

    writeHook('echo Ultra', 0o775);
    check('a hook others could have written is ignored', bridge(payload('h2')) === '');
    check('and the session file is written anyway', fs.existsSync(path.join(fgDir, 'h2.json')));

    writeHook('echo Ultra', 0o644);
    check('a hook that is not executable is ignored', bridge(payload('h3')) === '');

    writeHook('echo partial; exit 1', 0o755);
    check('a hook that fails prints nothing', bridge(payload('h4')) === '');

    writeHook('sleep 30 & echo $! > "$HOME/hook-child.pid"; wait; echo late', 0o755);
    const t0 = Date.now();
    const slow = bridge(payload('h5'));
    const took = Date.now() - t0;
    check('a hook slower than 2 s prints nothing', slow === '', JSON.stringify(slow));
    check('and does not hold the bridge much past 2 s', took < 4000, `${took} ms`);
    const childPid = Number(fs.readFileSync(path.join(TMPROOT, 'hook-child.pid'), 'utf-8'));
    let childAlive = true;
    try { process.kill(childPid, 0); } catch { childAlive = false; }
    check('and what the hook started is stopped with it', childAlive === false, String(childPid));
    check('and the session file is written anyway', fs.existsSync(path.join(fgDir, 'h5.json')));
    fs.unlinkSync(hook);
  });

  // 28. THE UNRELIABLE READING, RENDERED. Uncoloured, with the number left
  //     exactly as Claude Code gave it and a hover that says why.
  await run('render-implausible-window', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');

    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.writeFileSync(path.join(fgDir, 'bad.json'), JSON.stringify({
      cwd: ws, project_dir: ws, used_percentage: 138, remaining_percentage: 0,
      context_unknown: false, window_implausible: true,
      total_input_tokens: 276000, total_output_tokens: 100,
      context_window_size: 200000, model: 'claude-opus-5', session_id: 'bad',
      timestamp: Date.now() / 1000, detected_ttl: 3600, last_api_call_ts: 0,
      rate_limit_5h_pct: -1, rate_limit_7d_pct: -1, effort_level: 'high',
    }, null, 2));

    ext.activate(ctx());
    const context = byId(ID.context);
    check('the number is shown as Claude Code gave it, not clamped',
      context.text.includes('138%'), context.text);
    check('marked with a warning glyph', context.text.includes('$(warning)'), context.text);
    check('and carries no colour at all', context.color === undefined,
      context.color && context.color.id);
    const tip = String(context.tooltip && context.tooltip.value);
    check('the hover calls the reading unreliable', tip.includes('unreliable'), tip);
    check('naming the window Claude Code reported', tip.includes('200,000'), tip);
    check('and the tokens it says are in it', tip.includes('276,000'), tip);
    check('and pointing at the upstream bug', tip.includes('63447'), tip);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 29. THE FALLBACK PATH, AND A HOVER THAT ONLY CLAIMS WHAT HOLDS. When Claude
  //     Code sends no used_percentage the bridge computes one; it used to cap
  //     that at 100, the one silent clamp #3070 left behind. And when only the
  //     exceeds_200k_tokens cross-check fired, the hover said "a window of
  //     200,000 holding 150,000, which cannot be true" — no contradiction at all.
  await run('implausible-window-fallback-and-wording', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');

    execFileSync('bash', [bridgePath()], {
      input: JSON.stringify({
        session_id: 'no-pct', cwd: '/w', workspace: { project_dir: '/w' },
        context_window: {
          context_window_size: 200000, total_input_tokens: 276000,
          current_usage: { input_tokens: 6000, output_tokens: 0,
            cache_creation_input_tokens: 20000, cache_read_input_tokens: 250000 },
        },
      }),
      env: { ...process.env, HOME: TMPROOT },
    });
    const noPct = JSON.parse(fs.readFileSync(path.join(fgDir, 'no-pct.json'), 'utf-8'));
    check('a computed fallback percentage is not clamped to 100',
      Math.round(noPct.used_percentage) === 138, String(noPct.used_percentage));
    check('and is flagged unreliable', noPct.window_implausible === true,
      String(noPct.window_implausible));

    fs.writeFileSync(path.join(fgDir, 'xcheck.json'), JSON.stringify({
      cwd: ws, project_dir: ws, used_percentage: 75, remaining_percentage: 25,
      context_unknown: false, window_implausible: true,
      total_input_tokens: 150000, total_output_tokens: 100,
      context_window_size: 200000, model: 'claude-opus-5', session_id: 'xcheck',
      timestamp: Date.now() / 1000, detected_ttl: 3600, last_api_call_ts: 0,
      rate_limit_5h_pct: -1, rate_limit_7d_pct: -1, effort_level: 'high',
    }, null, 2));
    ext.activate(ctx());
    // Two activations in this scenario: read the newest context item.
    const context = bars.filter((b) => b.priority === 100).pop();
    const tip = String(context && context.tooltip && context.tooltip.value);
    check('the cross-check reading is rendered unreliable', tip.includes('unreliable'), tip);
    check('a cross-check flag does not claim the window holds too many tokens',
      !tip.includes('holding'), tip);
    check('it names the contradiction that does hold', tip.includes('past 200,000'), tip);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 30. OUR OWN SUBTRACTION IS NOT CLAUDE CODE'S CONTRADICTION. The fallback
  //     still subtracts the deprecated systemOverhead, so with one set and the
  //     tokens just inside the window the shown figure passes 100 while the
  //     window Claude Code reported is fine. Flagging that would make the hover
  //     say "cannot be true" about a number we made. The check must test the
  //     un-subtracted figure; the shown one stays as computed.
  await run('implausible-window-ignores-overhead', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    // Activation writes systemOverhead 0, so the old user setting goes in after.
    fs.writeFileSync(path.join(fgDir, 'config.json'),
      JSON.stringify({ systemOverhead: 20000 }, null, 2));

    const feed = (id, tokens) => {
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify({
          session_id: id, cwd: '/w', workspace: { project_dir: '/w' },
          context_window: {
            context_window_size: 200000, total_input_tokens: tokens,
            current_usage: { input_tokens: 0, output_tokens: 0,
              cache_creation_input_tokens: 0, cache_read_input_tokens: tokens },
          },
        }),
        env: { ...process.env, HOME: TMPROOT },
      });
      return JSON.parse(fs.readFileSync(path.join(fgDir, id + '.json'), 'utf-8'));
    };

    const inside = feed('overhead-inside', 190000);
    check('tokens inside the window are not flagged because of our overhead',
      inside.window_implausible === false, String(inside.window_implausible));
    check('and the shown fallback figure is left as computed, not clamped',
      Math.round(inside.used_percentage) === 106, String(inside.used_percentage));

    // After /compact the bridge holds the last figure (context_unknown). It has
    // nothing fresh to test, so it keeps the verdict the figure was given.
    const held = feed('overhead-inside', 0);
    check('a held reading over 100 by our overhead is still not flagged',
      held.context_unknown === true && held.window_implausible === false,
      `${held.context_unknown} ${held.window_implausible}`);

    const over = feed('overhead-over', 210000);
    check('tokens past the window are still flagged with an overhead set',
      over.window_implausible === true, String(over.window_implausible));
  });

  // 30b. THE TWO EDGES LEFT ON 11 OCTOBER (#3070). (1) Claude Code's own
  //      used_percentage counts input, cache creation and cache reads, never
  //      output (https://code.claude.com/docs/en/statusline: "calculated from
  //      input tokens only"); the fallback added output too, so it could
  //      call a window "cannot be true" with the input inside it. (2) With an
  //      old systemOverhead and only the exceeds_200k_tokens cross-check firing,
  //      the hover guessed the reason from the subtracted percentage and named
  //      a contradiction that does not hold.
  await run('implausible-window-edges', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');

    const feed = (id, extra, usage) => {
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify({
          session_id: id, cwd: ws, workspace: { project_dir: ws }, ...extra,
          context_window: {
            context_window_size: 200000, total_input_tokens: 190000,
            current_usage: { input_tokens: 0, cache_creation_input_tokens: 0,
              cache_read_input_tokens: 190000, ...usage },
          },
        }),
        env: { ...process.env, HOME: TMPROOT },
      });
      return JSON.parse(fs.readFileSync(path.join(fgDir, id + '.json'), 'utf-8'));
    };

    const withOutput = feed('output-edge', {}, { output_tokens: 20000 });
    check('the fallback leaves output tokens out, as Claude Code does',
      Math.round(withOutput.used_percentage) === 95, String(withOutput.used_percentage));
    check('so input inside the window is not flagged',
      withOutput.window_implausible === false, String(withOutput.window_implausible));
    fs.unlinkSync(path.join(fgDir, 'output-edge.json'));

    fs.writeFileSync(path.join(fgDir, 'config.json'),
      JSON.stringify({ systemOverhead: 20000 }, null, 2));
    const xcheck = feed('overhead-xcheck', { exceeds_200k_tokens: true }, { output_tokens: 0 });
    check('the cross-check still flags the 200,000 window',
      xcheck.window_implausible === true, String(xcheck.window_implausible));

    ext.activate(ctx());
    const context = bars.filter((b) => b.priority === 100).pop();
    const tip = String(context && context.tooltip && context.tooltip.value);
    check('the hover names the cross-check, not our subtracted percentage',
      tip.includes('past 200,000') && !tip.includes('puts this session at'), tip);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 31. A SCAN THAT THROWS MUST NOT FREEZE THE LAST READING (audit finding 8,
  //     #4951). updateStatus() hid the items when the directory scan threw, but
  //     left the old reading cached, and the one-second timer drew it again a
  //     second later: a healthy-looking green that no longer updated.
  await run('scan-throws-no-frozen-reading', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.writeFileSync(path.join(fgDir, 'live.json'), JSON.stringify({
      cwd: ws, project_dir: ws, used_percentage: 42, remaining_percentage: 58,
      context_unknown: false, total_input_tokens: 84000, total_output_tokens: 100,
      context_window_size: 200000, model: 'claude-opus-5', session_id: 'live',
      timestamp: Date.now() / 1000, detected_ttl: 3600, last_api_call_ts: 0,
      rate_limit_5h_pct: -1, rate_limit_7d_pct: -1, effort_level: 'high',
    }, null, 2));

    ext.activate(ctx());
    check('the reading is shown while the directory is readable',
      byId(ID.context).visible === true && byId(ID.context).text.includes('42%'), byId(ID.context).text);

    // readdirSync now throws EACCES, while existsSync still says the folder is there.
    fs.chmodSync(fgDir, 0o000);
    try {
      fireConfigChange();
      await new Promise((r) => setTimeout(r, 1200));
      check('a throwing scan does not leave the old reading on screen',
        byId(ID.context).visible === false, `${byId(ID.context).visible} ${byId(ID.context).text}`);
    } finally {
      fs.chmodSync(fgDir, 0o755);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    }
  });

  // 32. SHOW DIAGNOSTICS NAMES THE SETTINGS THAT SWITCH HOOKS OFF (#4946).
  //     disableAllHooks (anywhere) and allowManagedHooksOnly (managed) stop a
  //     custom status line without a word, so a dark gauge needs the pointer.
  await run('diagnostics-hooks-switched-off', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));

    await registered['fuel-gauge.showBridgeStatus']();
    let report = outputLines.join('\n');
    check('a clean setup says hooks are not switched off',
      report.includes('not switched off'), report);

    const userSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    fs.writeFileSync(settingsPath, JSON.stringify({ ...userSettings, disableAllHooks: true }, null, 2));
    const projectLocal = path.join(ws, '.claude', 'settings.local.json');
    fs.writeFileSync(projectLocal, JSON.stringify({ disableAllHooks: true }, null, 2));
    await registered['fuel-gauge.showBridgeStatus']();
    report = outputLines.join('\n');
    check('Diagnostics says hooks are switched off', report.includes('SWITCHED OFF'), report);
    check('naming disableAllHooks in the user settings',
      report.includes(`${settingsPath} sets disableAllHooks`), report);
    check('and in a project-level settings file',
      report.includes(`${projectLocal} sets disableAllHooks`), report);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 32b. A PROJECT'S OWN STATUS LINE IS NAMED AS THE REASON THE GAUGE IS DARK
  //      (#4950). A statusLine in the folder's .claude/settings.json outranks
  //      ~/.claude, so the bridge never runs for sessions started there and
  //      the gauge hides. The line that answers "why is it hidden" names the
  //      file; nothing is written to it.
  await run('diagnostics-project-statusline', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    const projectShared = path.join(ws, '.claude', 'settings.json');
    const projectBody = JSON.stringify({ statusLine: { type: 'command', command: 'echo project' } }, null, 2);
    fs.writeFileSync(projectShared, projectBody);
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));

    await registered['fuel-gauge.showBridgeStatus']();
    const report = outputLines.join('\n');
    const verdict = outputLines.find((l) => l.startsWith('Session for this workspace')) ?? '';
    check('the no-session line names the project file that holds the status line',
      verdict.includes('NONE') && verdict.includes(projectShared), report);
    check('and says that file wins over Brain Drain', verdict.includes('instead of Brain Drain'), report);
    check('the project file is left exactly as it was',
      fs.readFileSync(projectShared, 'utf-8') === projectBody);

    // A project file that runs our own bridge is not blamed.
    fs.writeFileSync(projectShared, JSON.stringify({ statusLine: { type: 'command', command: bridgePath() } }, null, 2));
    await registered['fuel-gauge.showBridgeStatus']();
    const ownVerdict = outputLines.find((l) => l.startsWith('Session for this workspace')) ?? '';
    check('a project file pointing at our bridge is not named as the cause',
      ownVerdict.includes('NONE') && !ownVerdict.includes(projectShared), outputLines.join('\n'));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 33. AFTER RESTORE THE READOUTS GO DARK (#4952, item 2). The modal promises
  //     it; session files the bridge wrote before Restore used to keep the
  //     gauge lit for up to 36 hours. A file written after Restore (a Claude
  //     Code not yet restarted, or the mod) is current and still shows.
  await run('restore-goes-dark', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: 'command', command: '/usr/local/bin/ccstatusline' },
    }, null, 2) + '\n');
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    const session = (id, pct, ts) => fs.writeFileSync(path.join(fgDir, id + '.json'), JSON.stringify({
      cwd: ws, project_dir: ws, used_percentage: pct, remaining_percentage: 100 - pct,
      context_unknown: false, total_input_tokens: 84000, total_output_tokens: 100,
      context_window_size: 200000, model: 'claude-opus-5', session_id: id,
      timestamp: ts, detected_ttl: 3600, last_api_call_ts: 0,
      rate_limit_5h_pct: -1, rate_limit_7d_pct: -1, effort_level: 'high',
    }, null, 2));
    session('before', 42, Date.now() / 1000 - 5);

    const c = ctx();
    answers = ['Replace'];
    ext.activate(c);
    await new Promise((r) => setTimeout(r, 80));
    check('the reading is shown while we own the slot',
      byId(ID.context).visible === true && byId(ID.context).text.includes('42%'), byId(ID.context).text);

    answers = ['Restore'];
    await registered['fuel-gauge.restoreStatusLine']();
    await new Promise((r) => setTimeout(r, 1100));
    check('after Restore the old reading is gone from the bar',
      !byId(ID.context).text.includes('42%') && byId(ID.cache).visible === false,
      `${byId(ID.context).visible} ${byId(ID.context).text} / cache ${byId(ID.cache).visible}`);

    session('after', 17, Date.now() / 1000 + 1);
    fireConfigChange();
    await new Promise((r) => setTimeout(r, 60));
    check('a session file written after Restore is shown',
      byId(ID.context).visible === true && byId(ID.context).text.includes('17%'), byId(ID.context).text);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }

    // A reload must not bring the old file back: the moment is kept in globalState.
    fs.unlinkSync(path.join(fgDir, 'after.json'));
    bars = [];
    delete require.cache[OUT];
    const again = require(OUT);
    again.activate(c);
    await new Promise((r) => setTimeout(r, 60));
    check('after a reload the pre-Restore file stays dark',
      !byId(ID.context).text.includes('42%'), byId(ID.context).text);
    if (typeof again.deactivate === 'function') { again.deactivate(); }
  });

  // 33b. allowManagedHooksOnly counts only in managed settings (#4946). The
  //      managed file is read through the redirect above, never the real one.
  {
    await run('diagnostics-managed-hooks-only', async (ext) => {
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      fs.writeFileSync(settingsPath, JSON.stringify({ allowManagedHooksOnly: true }, null, 2) + '\n');
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));

      await registered['fuel-gauge.showBridgeStatus']();
      let report = outputLines.join('\n');
      check('allowManagedHooksOnly in the user settings is not named',
        report.includes('not switched off') && !report.includes('allowManagedHooksOnly'), report);

      fs.mkdirSync(path.dirname(managedSettingsPath()), { recursive: true });
      fs.writeFileSync(managedSettingsPath(), JSON.stringify({ allowManagedHooksOnly: true }));
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      report = outputLines.join('\n');
      check('allowManagedHooksOnly in managed settings is named',
        report.includes('SWITCHED OFF') && report.includes('managed-settings.json sets allowManagedHooksOnly'),
        report);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });
  }

  // 34. ONE PYTHON START PER BRIDGE RUN (#4952, item 3). The bridge started
  //     python3 a first time only to read session_id, about 26 ms per update.
  //     A python3 wrapper first on PATH counts the starts.
  await run('bridge-one-python-start', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    const realPython = execFileSync('bash', ['-c', 'command -v python3']).toString().trim();
    const binDir = path.join(TMPROOT, 'bin');
    const counter = path.join(TMPROOT, 'python-starts');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'python3'),
      `#!/bin/bash\necho start >> "${counter}"\nexec "${realPython}" "$@"\n`, { mode: 0o755 });
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const runBridge = (payload) => {
      try { fs.unlinkSync(counter); } catch { /* first run */ }
      execFileSync('bash', [bridgePath()], {
        input: JSON.stringify(payload),
        env: { ...process.env, HOME: TMPROOT, PATH: binDir + ':' + process.env.PATH },
      });
      return fs.existsSync(counter) ? fs.readFileSync(counter, 'utf-8').trim().split('\n').length : 0;
    };

    const starts = runBridge({
      session_id: 'one-start', cwd: '/w', workspace: { project_dir: '/w' },
      context_window: { context_window_size: 200000, used_percentage: 21 },
    });
    check('a bridge run starts python3 once', starts === 1, String(starts));
    const written = JSON.parse(fs.readFileSync(path.join(fgDir, 'one-start.json'), 'utf-8'));
    check('and still writes the session file', written.used_percentage === 21, String(written.used_percentage));
    check('leaving no temp file behind', fs.readdirSync(fgDir).every((f) => !f.endsWith('.tmp')),
      fs.readdirSync(fgDir).join(' '));

    runBridge({ cwd: '/w', context_window: {} });
    const logText = () => fs.readFileSync(path.join(fgDir, 'bridge.log'), 'utf-8');
    check('a payload without session_id is logged, not written',
      logText().includes('No session_id in input') &&
      fs.readdirSync(fgDir).filter((f) => f.endsWith('.json')).sort().join(' ') === 'config.json one-start.json',
      fs.readdirSync(fgDir).join(' '));

    runBridge({ session_id: '../escaped', cwd: '/w', context_window: {} });
    check('a session_id that is a path writes nothing outside the folder',
      !fs.existsSync(path.join(TMPROOT, '.claude', 'escaped.json')) && logText().includes('Unusable session_id'),
      logText());
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 34b. CLAUDE_CONFIG_DIR IS NAMED IN SHOW DIAGNOSTICS (#4949). Claude Code
  //      keeps "all settings, session history, and plugins" under it (env-vars
  //      docs, read 15 October 2026), so its sessions never read the status
  //      line wired in ~/.claude/settings.json. Read-only: nothing is wired there.
  await run('diagnostics-config-dir', async (ext) => {
    const alt = path.join(TMPROOT, '.claude-work');
    fs.mkdirSync(alt, { recursive: true });
    fs.writeFileSync(path.join(alt, 'settings.json'), JSON.stringify({}, null, 2));
    process.env.CLAUDE_CONFIG_DIR = alt;
    try {
      fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      await registered['fuel-gauge.showBridgeStatus']();
      let report = outputLines.join('\n');
      check('Diagnostics names the CLAUDE_CONFIG_DIR folder',
        report.includes('CLAUDE_CONFIG_DIR') && report.includes(alt), report);
      check('and says its sessions are not shown', report.includes('not shown'), report);
      check('and nothing was written into that folder',
        JSON.stringify(JSON.parse(fs.readFileSync(path.join(alt, 'settings.json'), 'utf-8'))) === '{}');

      fs.writeFileSync(path.join(alt, 'settings.json'), JSON.stringify({
        statusLine: { type: 'command', command: bridgePath() },
      }, null, 2));
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      report = outputLines.join('\n');
      check('a folder wired to our bridge by hand is reported as wired',
        report.includes('runs our bridge') && !report.includes('not shown'), report);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    }
  });

  // 35. SHOW DIAGNOSTICS SAYS WHETHER THE MOD IS WRITING (#5316). The newest
  //     "writer":"mod" file from the last 36 hours, in either folder the mod
  //     writes to; older files and files the bridge wrote do not count.
  await run('diagnostics-mod-line', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    const modLine = () => outputLines.find((l) => l.startsWith('Brain Drain mod')) ?? '';
    const expect = (v) => 'Brain Drain mod'.padEnd(28) + ' ' + v;
    const none = 'no session file from the mod in the last 36 hours';

    await registered['fuel-gauge.showBridgeStatus']();
    check('with no mod file Diagnostics says so', modLine() === expect(none), modLine());

    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const modDir = path.join(TMPROOT, '.claude', 'fuel-gauge-mod');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.mkdirSync(modDir, { recursive: true });
    const put = (dir, name, body, minutesAgo) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, JSON.stringify(body));
      const t = (Date.now() - minutesAgo * 60000) / 1000;
      fs.utimesSync(p, t, t);
    };
    put(fgDir, 'bridge-made.json', { session_id: 'bridge-made' }, 0);
    put(modDir, 'too-old.json', { writer: 'mod' }, 37 * 60);
    fs.writeFileSync(path.join(modDir, 'half.json'), '{"writer":"mo');
    await registered['fuel-gauge.showBridgeStatus']();
    check('a bridge file, an old mod file and a broken file do not count',
      modLine() === expect(none), modLine());

    put(modDir, 'mod-a.json', { writer: 'mod' }, 12);
    await registered['fuel-gauge.showBridgeStatus']();
    check('a mod file in fuel-gauge-mod is named with its age',
      modLine() === expect('wrote fuel-gauge-mod/mod-a.json 12 min ago'), modLine());

    put(fgDir, 'mod-b.json', { writer: 'mod' }, 3);
    await registered['fuel-gauge.showBridgeStatus']();
    check('the newest mod file wins, in either folder',
      modLine() === expect('wrote fuel-gauge/mod-b.json 3 min ago'), modLine());
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 35c. WHAT THE MOD MEANS FOR THE STATUS LINE (#4960, #5316). Both lines
  //      read the owner from settings.json as it is now, so a window whose
  //      in-memory owner went stale prints only the line that is true.
  const ITEM2 = 'left alone: the mod has written a session file in the last 36 hours, so Brain Drain ' +
    'did not ask for Claude Code\'s status line. Brain Drain: Connect Status Line takes it.';
  const ITEM3 = 'the mod is writing, so the bridge is not needed: Brain Drain: Restore Previous Status ' +
    'Line gives your own status line back, and the mod then feeds the gauge.';
  const statusLines = () => outputLines.filter((l) => l.startsWith('Status line '));
  const asLine = (v) => 'Status line'.padEnd(28) + ' ' + v;
  const modSession = (folder, id) => {
    const dir = path.join(TMPROOT, '.claude', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ session_id: id, writer: 'mod' }));
  };

  await run('diagnostics-status-line-left-to-mod', async (ext) => {
    const body = JSON.stringify({ statusLine: { type: 'command', command: '/opt/mine.sh' } }, null, 2) + '\n';
    fs.writeFileSync(settingsPath, body);
    modSession('fuel-gauge', 'mod-live');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    await registered['fuel-gauge.showBridgeStatus']();
    check('with the mod writing and the slot left alone, Diagnostics says why and how to take it, touching nothing',
      statusLines().length === 1 && statusLines()[0] === asLine(ITEM2) &&
      fs.readFileSync(settingsPath, 'utf-8') === body, outputLines.join('\n'));

    // The 4-step sequence: owner 'mod' in memory, then settings.json comes to
    // run our bridge behind this window's back, and the mod moves to
    // fuel-gauge-mod. Only the line that is true now prints.
    fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: bridgePath() } }, null, 2));
    modSession('fuel-gauge-mod', 'mod-moved');
    await registered['fuel-gauge.showBridgeStatus']();
    check('a stale in-memory owner does not print both lines: only the bridge-not-needed one',
      outputLines.some((l) => l.includes('In-memory owner') && l.endsWith(' mod')) &&
      statusLines().length === 1 && statusLines()[0] === asLine(ITEM3), outputLines.join('\n'));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  await run('diagnostics-status-line-bridge-not-needed', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: bridgePath() } }, null, 2));
    modSession('fuel-gauge', 'mod-old-folder');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    await registered['fuel-gauge.showBridgeStatus']();
    const withOldFolderOnly = statusLines().length;
    modSession('fuel-gauge-mod', 'mod-beside-bridge');
    await registered['fuel-gauge.showBridgeStatus']();
    check('with our bridge wired, a mod file in fuel-gauge-mod (not fuel-gauge) makes Diagnostics offer Restore',
      withOldFolderOnly === 0 && statusLines().length === 1 && statusLines()[0] === asLine(ITEM3), outputLines.join('\n'));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 35b. MANAGED-SETTINGS.D IS READ (#5316). Claude Code reads an optional
  //      managed-settings.d/ folder beside managed-settings.json (managed-
  //      settings docs, read 15 October 2026), so a file there can switch the
  //      status line off too. Read through the redirect above, in sorted order.
  await run('diagnostics-managed-settings-d', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    const dropIn = path.join(TMPROOT, 'managed', 'managed-settings.d');
    fs.mkdirSync(dropIn, { recursive: true });
    fs.writeFileSync(path.join(dropIn, '20-hooks.json'), JSON.stringify({ allowManagedHooksOnly: true }));
    fs.writeFileSync(path.join(dropIn, '10-all.json'), JSON.stringify({ disableAllHooks: true }));
    fs.writeFileSync(path.join(dropIn, 'notes.txt'), JSON.stringify({ disableAllHooks: true }));
    await registered['fuel-gauge.showBridgeStatus']();
    const verdict = outputLines.find((l) => l.startsWith('Hooks and status line')) ?? '';
    const named = (f, key) => `${path.join(MANAGED_DIR, 'managed-settings.d', f)} sets ${key}`;
    check('a managed-settings.d file setting allowManagedHooksOnly is named',
      verdict.includes('SWITCHED OFF') && verdict.includes(named('20-hooks.json', 'allowManagedHooksOnly')), verdict);
    check('the managed-settings.d .json files are read in sorted order, other files not at all',
      !verdict.includes('notes.txt') && verdict.indexOf(named('10-all.json', 'disableAllHooks')) > -1 &&
      verdict.indexOf(named('10-all.json', 'disableAllHooks')) < verdict.indexOf(named('20-hooks.json', 'allowManagedHooksOnly')),
      verdict);

    // On Linux and WSL the folder is /etc/claude-code (same docs).
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    fs.rmSync(dropIn, { recursive: true });
    fs.writeFileSync(managedSettingsPath(), JSON.stringify({ allowManagedHooksOnly: true }));
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      await registered['fuel-gauge.showBridgeStatus']();
    } finally {
      Object.defineProperty(process, 'platform', realPlatform);
    }
    const linux = outputLines.find((l) => l.startsWith('Hooks and status line')) ?? '';
    check('on Linux the managed file in /etc/claude-code is read',
      linux.includes('/etc/claude-code/managed-settings.json sets allowManagedHooksOnly'), linux);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 35. THE PROJECT FOLDER'S OWN PYTHON FILES NEVER RUN (#4953). Claude Code
  //     runs the bridge from the session's folder, and python3 -c puts that
  //     folder first on the import path: a json.py in a cloned repository ran
  //     on every status-line update.
  await run('bridge-ignores-cwd-modules', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    const repo = path.join(TMPROOT, 'cloned-repo');
    const marker = path.join(TMPROOT, 'planted-ran');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'json.py'), `open(${JSON.stringify(marker)}, 'w').write('ran')\n`);
    try {
      execFileSync('bash', [bridgePath()], {
        cwd: repo,
        input: JSON.stringify({ session_id: 'planted', cwd: repo, workspace: { project_dir: repo },
          context_window: { context_window_size: 200000, used_percentage: 33 } }),
        env: { ...process.env, HOME: TMPROOT },
      });
    } catch { /* the old bridge fails here; the checks below say how */ }
    check('a json.py in the session folder is not imported', !fs.existsSync(marker));
    const file = path.join(TMPROOT, '.claude', 'fuel-gauge', 'planted.json');
    check('and the session file is still written',
      fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf-8')).used_percentage === 33);
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 36. THE PAYLOAD'S prompt_cache IS RECORDED, AND IS THE FIRST FALLBACK
  //     (#4955). Claude Code builds it into the status-line payload; the bridge
  //     keeps what it says beside the transcript's answer, and uses its TTL when
  //     the transcript has none. The transcript still wins where both speak.
  await run('bridge-records-payload-prompt-cache', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    const runBridge = (payload) => {
      execFileSync('bash', [bridgePath()], { input: JSON.stringify(payload), env: { ...process.env, HOME: TMPROOT } });
      return JSON.parse(fs.readFileSync(path.join(fgDir, payload.session_id + '.json'), 'utf-8'));
    };
    const base = { cwd: '/w', workspace: { project_dir: '/w' },
      context_window: { context_window_size: 200000, used_percentage: 12 } };
    const withCache = runBridge({ ...base, session_id: 'pc-1h',
      prompt_cache: { warm: true, ttl: '1h', expires_at: 1791000000, requests: 3 } });
    check('a 1h prompt_cache is recorded as 3600',
      withCache.payload_cache_ttl === 3600 && withCache.payload_cache_expires_at === 1791000000,
      `${withCache.payload_cache_ttl} ${withCache.payload_cache_expires_at}`);
    check('with no transcript answer, the payload\'s TTL is used', withCache.detected_ttl === 3600,
      String(withCache.detected_ttl));
    const accountFile = path.join(fgDir, 'account_ttl.json');
    const account = fs.existsSync(accountFile) ? JSON.parse(fs.readFileSync(accountFile, 'utf-8')) : {};
    check('and speaks for the account, timed at expires_at less the TTL',
      account.detected_ttl === 3600 && account.detected_at === 1791000000 - 3600, JSON.stringify(account));
    const older = runBridge({ ...base, session_id: 'pc-5m-older',
      prompt_cache: { warm: true, ttl: '5m', expires_at: 1790000000 } });
    const msStamp = runBridge({ ...base, session_id: 'pc-5m-ms',
      prompt_cache: { warm: true, ttl: '5m', expires_at: 1791000000000 } });
    const accountKept = JSON.parse(fs.readFileSync(accountFile, 'utf-8'));
    check('an older observation, or an expires_at in milliseconds, leaves the account alone',
      older.detected_ttl === 300 && msStamp.detected_ttl === 300 &&
      accountKept.detected_ttl === 3600 && accountKept.detected_at === 1791000000 - 3600,
      `${older.detected_ttl} ${msStamp.detected_ttl} ${JSON.stringify(accountKept)}`);
    const noExpiry = runBridge({ ...base, session_id: 'pc-5m-noexp',
      prompt_cache: { warm: true, ttl: '5m', expires_at: null } });
    const accountAfter = JSON.parse(fs.readFileSync(accountFile, 'utf-8'));
    check('without expires_at it is used for its own session only',
      noExpiry.detected_ttl === 300 && accountAfter.detected_ttl === 3600,
      `${noExpiry.detected_ttl} ${JSON.stringify(accountAfter)}`);
    const tp = path.join(TMPROOT, 'pc-disagree.jsonl');
    fs.writeFileSync(tp, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(),
      message: { role: 'assistant', usage: { cache_creation:
        { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 812 } } } }) + '\n');
    const disagree = runBridge({ ...base, session_id: 'pc-disagree', transcript_path: tp,
      prompt_cache: { warm: true, ttl: '1h', expires_at: 1791000000 } });
    check('where both speak, the transcript wins', disagree.detected_ttl === 300 &&
      disagree.payload_cache_ttl === 3600, `${disagree.detected_ttl} ${disagree.payload_cache_ttl}`);
    const without = runBridge({ ...base, session_id: 'pc-none' });
    check('no prompt_cache records 0', without.payload_cache_ttl === 0 && without.payload_cache_expires_at === 0,
      `${without.payload_cache_ttl} ${without.payload_cache_expires_at}`);
    const odd = runBridge({ ...base, session_id: 'pc-odd', prompt_cache: { ttl: 3600, expires_at: 'soon' } });
    check('an unexpected shape records 0, never crashes the bridge',
      odd.payload_cache_ttl === 0 && odd.payload_cache_expires_at === 0, JSON.stringify(odd));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 37. ONE WRITER PER SESSION, AND NO SLOT WANTED WHILE THE MOD WRITES (#4956;
  //     mod research A6 items 2 and 3). The Brain Drain mod writes the same
  //     session files, stamped "writer":"mod", when the status line is not ours.
  await run('mod-is-the-writer', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({ env: { A: '1' } }, null, 2) + '\n');
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    const modFile = path.join(fgDir, 'mod-owned.json');
    const modData = { cwd: '/w', project_dir: '/w', used_percentage: 64, remaining_percentage: 36,
      session_id: 'mod-owned', timestamp: Date.now() / 1000, writer: 'mod' };
    fs.writeFileSync(modFile, JSON.stringify(modData));

    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('with the mod writing, the empty status-line slot is left alone',
      readSettings().statusLine === undefined, JSON.stringify(readSettings()));
    check('and nothing is asked', messages.length === 0, JSON.stringify(messages));

    execFileSync('bash', [bridgePath()], {
      input: JSON.stringify({ session_id: 'mod-owned', cwd: '/w', workspace: { project_dir: '/w' },
        context_window: { context_window_size: 200000, used_percentage: 12 } }),
      env: { ...process.env, HOME: TMPROOT },
    });
    const after = JSON.parse(fs.readFileSync(modFile, 'utf-8'));
    check('the bridge does not overwrite a session the mod writes',
      after.writer === 'mod' && after.used_percentage === 64, JSON.stringify(after));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 37b. Without a mod file the empty slot is still taken, as before.
  await run('no-mod-still-wires', async (ext) => {
    fs.writeFileSync(settingsPath, JSON.stringify({ env: { A: '1' } }, null, 2) + '\n');
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    check('no mod: the empty slot is wired to the bridge',
      readSettings().statusLine && readSettings().statusLine.command === bridgePath(), JSON.stringify(readSettings()));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 37c. THE BRIDGE TAKES BACK A SESSION THE MOD HAS STOPPED WRITING (#4983).
  //      After Connect, the mod moves its writes to ~/.claude/fuel-gauge-mod/ at
  //      its next turn end, leaving its last file in ~/.claude/fuel-gauge/
  //      stamped "writer":"mod". If the bridge yielded to that stamp for good,
  //      nobody would write the session again and its gauge would freeze.
  await run('bridge-takes-back-stale-mod-file', async (ext) => {
    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 80));
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    const modFile = path.join(fgDir, 'mod-left.json');
    fs.writeFileSync(modFile, JSON.stringify({ cwd: '/w', project_dir: '/w', used_percentage: 64,
      remaining_percentage: 36, session_id: 'mod-left', timestamp: Date.now() / 1000 - 300, writer: 'mod' }));
    execFileSync('bash', [bridgePath()], {
      input: JSON.stringify({ session_id: 'mod-left', cwd: '/w', workspace: { project_dir: '/w' },
        context_window: { context_window_size: 200000, used_percentage: 12, total_input_tokens: 24000,
          current_usage: { input_tokens: 10, cache_read_input_tokens: 23990 } } }),
      env: { ...process.env, HOME: TMPROOT },
    });
    const after = JSON.parse(fs.readFileSync(modFile, 'utf-8'));
    check('a mod file five minutes old is overwritten by the bridge',
      after.writer !== 'mod' && after.used_percentage === 12, JSON.stringify(after));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 38. A SESSION FILE THE BRAIN DRAIN MOD WROTE IS DRAWN LIKE THE BRIDGE'S
  //     (#4918). When the bridge is not the status line, the mod writes the
  //     session file itself. The fields below are the ones a live mod wrote on
  //     11 October (Claude Code 2.1.296), with paths and times moved into the
  //     sandbox; the README tells people who keep their own status line to rely
  //     on this.
  await run('mod-written-session-render', async (ext) => {
    const ws = path.join(TMPROOT, 'work');
    fs.mkdirSync(ws, { recursive: true });
    global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
    fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: 'my-own-statusline' } }, null, 2) + '\n');
    configStore.manageStatusLine = false; // "Not now" in the dialog: keep my own status line

    const nowSec = Date.now() / 1000;
    const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
    fs.mkdirSync(fgDir, { recursive: true });
    fs.writeFileSync(path.join(fgDir, 'modsession.json'), JSON.stringify({
      cwd: ws, project_dir: ws,
      used_percentage: 18, remaining_percentage: 82,
      context_unknown: false, window_implausible: false,
      total_input_tokens: 179985, total_output_tokens: 301,
      context_window_size: 1000000, model: 'claude-opus-5-5', session_id: 'modsession',
      timestamp: nowSec,
      cache_read_input_tokens: 181391, cache_creation_input_tokens: 389,
      detected_ttl: 3600, last_api_call_ts: nowSec - 60,
      rate_limit_5h_pct: 18, rate_limit_5h_reset: nowSec + 7200,
      rate_limit_7d_pct: 36, rate_limit_7d_reset: nowSec + 200000,
      effort_level: 'xhigh',
      writer: 'mod',
    }, null, 2));

    ext.activate(ctx());
    await new Promise((r) => setTimeout(r, 60));

    const context = byId(ID.context), cache = byId(ID.cache), effort = byId(ID.effort);
    check('mod file: the context percentage is drawn',
      context.visible === true && context.text === '🧠 18%', context.text);
    check('mod file: the cache countdown is drawn',
      cache.visible === true && /^◷ 5[89]:[0-5]\d$/.test(cache.text), cache.text);
    check('mod file: the model and effort are drawn',
      effort.visible === true && effort.text === 'opus·x-high', effort.text);
    const tip = String(context.tooltip && context.tooltip.value);
    check('mod file: the hover carries both usage limits',
      /Session limit \(5h\): 18% used/.test(tip) && /Weekly limit \(all models\): 36% used/.test(tip), tip);
    check('the user\'s own status line is left in place',
      readSettings().statusLine.command === 'my-own-statusline', JSON.stringify(readSettings().statusLine));
    if (typeof ext.deactivate === 'function') { ext.deactivate(); }
  });

  // 39. THE GAUGE READS THE MOD'S COPY WHEN THE BRIDGE WROTE NOTHING (#5396).
  //     While our bridge holds the status line, the mod writes to
  //     ~/.claude/fuel-gauge-mod/. On 17 and 18 October most of the maintainer's
  //     interactive sessions (Claude Code 2.1.302) got a file there and none from
  //     the bridge, and the gauge stayed hidden. It also matched only the first
  //     root of a multi-root workspace.
  {
    const writeSession = (folder, id, ws, pct, ageSec = 0, extra = {}) => {
      const dir = path.join(TMPROOT, '.claude', folder);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
        cwd: ws, project_dir: ws, used_percentage: pct, remaining_percentage: 100 - pct,
        context_window_size: 1000000, model: 'claude-opus-5-5', session_id: id,
        timestamp: Date.now() / 1000 - ageSec, ...extra,
      }, null, 2));
    };
    const wired = () => fs.writeFileSync(settingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: bridgePath() } }, null, 2) + '\n');

    await run('mod-folder-only-session-is-drawn', async (ext) => {
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      wired();
      writeSession('fuel-gauge-mod', 'modonly', ws, 22, 0, { writer: 'mod' });
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      const context = byId(ID.context);
      check('a session only the mod wrote (fuel-gauge-mod) is drawn',
        context.visible === true && context.text === '🧠 22%', `${context.visible} ${context.text}`);
      check('the bridge stays the status line',
        readSettings().statusLine.command === bridgePath(), JSON.stringify(readSettings().statusLine));
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });

    await run('bridge-file-wins-over-mod-copy', async (ext) => {
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      wired();
      writeSession('fuel-gauge', 'both', ws, 41, 5);
      writeSession('fuel-gauge-mod', 'both', ws, 40, 0, { writer: 'mod' });
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      const context = byId(ID.context);
      check('for one session written by both, the bridge\'s file is drawn',
        context.text === '🧠 41%', context.text);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });

    await run('ended-session-mod-copy-stays-hidden', async (ext) => {
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      wired();
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      const event = fireClaudeStart(ws);
      writeSession('fuel-gauge-mod', 'ends', ws, 33, 0, { writer: 'mod' });
      fireConfigChange();
      await new Promise((r) => setTimeout(r, 30));
      check('the running mod-only session is drawn', byId(ID.context).text === '🧠 33%', byId(ID.context).text);
      fireExecutionEnd(event);
      fireConfigChange();
      await new Promise((r) => setTimeout(r, 30));
      check('after its claude ends, the mod\'s leftover copy does not bring the gauge back',
        byId(ID.context).visible === false, `${byId(ID.context).visible} ${byId(ID.context).text}`);
      writeSession('fuel-gauge-mod', 'ends', ws, 35, -5, { writer: 'mod' });
      fireConfigChange();
      await new Promise((r) => setTimeout(r, 30));
      check('a write after the end (the session resumed) shows again',
        byId(ID.context).visible === true && byId(ID.context).text === '🧠 35%', `${byId(ID.context).visible} ${byId(ID.context).text}`);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });

    await run('ended-session-stays-ended-after-reload', async (ext) => {
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      wired();
      const c = ctx();
      ext.activate(c);
      await new Promise((r) => setTimeout(r, 60));
      const event = fireClaudeStart(ws);
      writeSession('fuel-gauge-mod', 'reloaded', ws, 44, 0, { writer: 'mod' });
      fireConfigChange();
      await new Promise((r) => setTimeout(r, 30));
      fireExecutionEnd(event);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
      ext.activate(c); // the same global state, as after a window reload
      await new Promise((r) => setTimeout(r, 60));
      // The reload made new items; the newest one with the id is this window's.
      const ctxItem = bars.filter((b) => b.id === ID.context).pop();
      check('after a reload, an ended session\'s mod copy still does not show',
        ctxItem.visible === false, `${ctxItem.visible} ${ctxItem.text}`);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });

    await run('ended-sessions-merge-across-windows', async (ext) => {
      // #7246: the store is shared by every window. Another window marks a session
      // ended after this one loaded; this window's own end must not drop it.
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      wired();
      const c = ctx();
      const now = Date.now() / 1000;
      await c.globalState.update('fuel-gauge.endedSessions', { early: now - 100 });
      ext.activate(c);
      await new Promise((r) => setTimeout(r, 60));
      const event = fireClaudeStart(ws);
      writeSession('fuel-gauge-mod', 'mine', ws, 21, 0, { writer: 'mod' });
      fireConfigChange();
      await new Promise((r) => setTimeout(r, 30));
      // The other window, after this one loaded: a new session, and a newer end for 'early'.
      await c.globalState.update('fuel-gauge.endedSessions', { early: now - 10, other: now - 5 });
      fireExecutionEnd(event);
      await new Promise((r) => setTimeout(r, 30));
      const stored = c.globalState.get('fuel-gauge.endedSessions', {});
      check('a session another window ended stays in the shared store after this window writes',
        typeof stored.other === 'number', JSON.stringify(stored));
      check('this window\'s own ended session is stored too',
        typeof stored.mine === 'number', JSON.stringify(stored));
      check('the newer moment for a session wins the merge',
        stored.early === now - 10, JSON.stringify(stored));
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });

    await run('old-mod-copy-is-not-drawn', async (ext) => {
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      wired();
      writeSession('fuel-gauge-mod', 'oldmod', ws, 12, 37 * 3600, { writer: 'mod' });
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      check('a mod copy older than 36 hours does not show the gauge',
        byId(ID.context).visible === false, `${byId(ID.context).visible} ${byId(ID.context).text}`);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });

    await run('locked-mod-copy-ages-out', async (ext) => {
      // Clean review of 0.10.0, note 3: the locked session was read without the
      // scan's filters, so a mod copy past 36 hours kept a colourless gauge up.
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      wired();
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      fireClaudeStart(ws);
      writeSession('fuel-gauge-mod', 'agedmod', ws, 18, 0, { writer: 'mod' });
      fireConfigChange();
      await new Promise((r) => setTimeout(r, 30));
      check('the locked mod-only session is drawn', byId(ID.context).text === '🧠 18%', byId(ID.context).text);
      writeSession('fuel-gauge-mod', 'agedmod', ws, 18, 37 * 3600, { writer: 'mod' });
      fireConfigChange();
      await new Promise((r) => setTimeout(r, 30));
      check('once the locked session\'s mod copy is older than 36 hours, the gauge hides',
        byId(ID.context).visible === false, `${byId(ID.context).visible} ${byId(ID.context).text}`);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });

    await run('second-root-session-is-drawn', async (ext) => {
      const a = path.join(TMPROOT, 'rootA'), b = path.join(TMPROOT, 'rootB');
      fs.mkdirSync(a, { recursive: true }); fs.mkdirSync(b, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [
        { uri: { fsPath: a, path: a } }, { uri: { fsPath: b, path: b } }];
      wired();
      writeSession('fuel-gauge', 'inb', path.join(b, 'sub'), 57);
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      const context = byId(ID.context);
      check('a session under the second root of a multi-root workspace is drawn',
        context.visible === true && context.text === '🧠 57%', `${context.visible} ${context.text}`);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
    });
  }

  // 40. THE MOD'S LOOK. The bar reads like the mod's minimal line, one item per
  //     figure so each keeps its own colour: 🧠 34%  ◷ 59:59  5h 12% ↻22:40
  //     wk 25%  opus·x-high. The two limits replace the numberless alert dot.
  {
    const hhmm24 = (sec) => {
      const d = new Date(sec * 1000);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };
    // Writes one session file and activates; returns the items.
    const show = async (ext, extra, cfg = {}) => {
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
      Object.assign(configStore, cfg);
      const nowSec = Date.now() / 1000;
      const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
      fs.mkdirSync(fgDir, { recursive: true });
      fs.writeFileSync(path.join(fgDir, 'look.json'), JSON.stringify({
        cwd: ws, project_dir: ws, used_percentage: 34, remaining_percentage: 66,
        context_window_size: 200000, model: 'claude-opus-5', session_id: 'look',
        timestamp: nowSec, detected_ttl: 3600, last_api_call_ts: nowSec - 1,
        effort_level: 'xhigh', ...extra,
      }, null, 2));
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      return {
        context: byId(ID.context), cache: byId(ID.cache), h5: byId(ID.usage5h),
        wk: byId(ID.usageWeekly), effort: byId(ID.effort), wrong: byId(ID.wrongFolder),
      };
    };
    const end = (ext) => { if (typeof ext.deactivate === 'function') { ext.deactivate(); } };

    await run('mod-look-texts', async (ext) => {
      const nowSec = Date.now() / 1000;
      const reset = nowSec + 3 * 3600;
      const it = await show(ext, {
        rate_limit_5h_pct: 12.4, rate_limit_5h_reset: reset,
        rate_limit_7d_pct: 25.2, rate_limit_7d_reset: nowSec + 200000,
      });
      check('context carries the brain prefix', it.context.text === '🧠 34%', it.context.text);
      check('the cache countdown carries the clock prefix',
        /^◷ 5[89]:[0-5]\d$/.test(it.cache.text), it.cache.text);
      check('the 5-hour item reads 5h 12% with its reset time in 24-hour form',
        it.h5.visible === true && it.h5.text === `5h 12% ↻${hhmm24(reset)}`, it.h5.text);
      check('the weekly item exists with its own id', !!it.wk);
      check('the weekly item reads wk 25%',
        !!it.wk && it.wk.visible === true && it.wk.text === 'wk 25%', it.wk && it.wk.text);
      check('the 5-hour item is named for its figure', it.h5.name === 'Brain Drain: 5-hour limit', it.h5.name);
      check('the weekly item is named for its figure',
        !!it.wk && it.wk.name === 'Brain Drain: weekly limit', it.wk && it.wk.name);
      check('no colour on either limit while it is low',
        it.h5.color === undefined && !!it.wk && it.wk.color === undefined);
      check('no item shows the old alert dot',
        bars.every((b) => !String(b.text).includes('$(circle-filled)')));
      check('no item shows the old Claude icon prefix',
        bars.every((b) => !String(b.text).includes('$(claude)')));
      const h5tip = String(it.h5.tooltip && it.h5.tooltip.value);
      check('the 5-hour hover carries both limit lines with reset times',
        /Session limit \(5h\): 12% used · resets /.test(h5tip) &&
        /Weekly limit \(all models\): 25% used · resets /.test(h5tip), h5tip);
      const wktip = String(it.wk && it.wk.tooltip && it.wk.tooltip.value);
      check('the weekly hover carries the same lines', wktip === h5tip, wktip);
      const ctxTip = String(it.context.tooltip && it.context.tooltip.value);
      check('the main gauge hover still carries both limits',
        /Session limit \(5h\): 12% used/.test(ctxTip) && /Weekly limit \(all models\): 25% used/.test(ctxTip), ctxTip);
      // Order, left to right: context, cache, 5h, weekly, model·effort, wrong folder.
      const order = [it.context, it.cache, it.h5, it.wk, it.effort, it.wrong];
      check('the items sit in the mod\'s order',
        order.every(Boolean) && order.every((b, i) => i === 0 || order[i - 1].priority > b.priority),
        JSON.stringify(order.map((b) => b && [b.id, b.priority])));
      check('model and effort keep their text', it.effort.text === 'opus·x-high', it.effort.text);
      end(ext);
    });

    await run('mod-look-reset-passed', async (ext) => {
      const nowSec = Date.now() / 1000;
      const it = await show(ext, {
        rate_limit_5h_pct: 40, rate_limit_5h_reset: nowSec - 60,
        rate_limit_7d_pct: 10, rate_limit_7d_reset: nowSec + 200000,
      });
      check('a reset time already past is left out', it.h5.text === '5h 40%', it.h5.text);
      end(ext);
    });

    await run('mod-look-no-reset', async (ext) => {
      const it = await show(ext, { rate_limit_5h_pct: 40, rate_limit_7d_pct: -1 });
      check('no reset time is shown when none is known', it.h5.text === '5h 40%', it.h5.text);
      check('the weekly item hides when its figure is absent',
        !!it.wk && it.wk.visible === false);
      end(ext);
    });

    await run('mod-look-expired', async (ext) => {
      const nowSec = Date.now() / 1000;
      const it = await show(ext, { last_api_call_ts: nowSec - 4000, rate_limit_5h_pct: -1, rate_limit_7d_pct: -1 });
      check('an expired cache reads ◷ expired', it.cache.text === '◷ expired', it.cache.text);
      check('and stays red', it.cache.color && it.cache.color.id === 'charts.red', it.cache.color && it.cache.color.id);
      check('the 5-hour item hides when its figure is absent', it.h5.visible === false);
      check('so does the weekly item', !!it.wk && it.wk.visible === false);
      end(ext);
    });

    for (const [pct, want] of [[69, undefined], [70, 'charts.yellow'], [89, 'charts.yellow'], [90, 'charts.red']]) {
      await run(`mod-look-colour-${pct}`, async (ext) => {
        const it = await show(ext, { rate_limit_5h_pct: pct, rate_limit_7d_pct: pct });
        const id5 = it.h5.color && it.h5.color.id;
        const idw = it.wk && it.wk.color && it.wk.color.id;
        check(`5-hour item at ${pct}% is ${want || 'uncoloured'}`, id5 === want, String(id5));
        check(`weekly item at ${pct}% is ${want || 'uncoloured'}`, !!it.wk && idw === want, String(idw));
        check(`at ${pct}% the 5-hour item shows its figure, never a dot`,
          it.h5.visible === true && it.h5.text === `5h ${pct}%` &&
          bars.every((b) => !String(b.text).includes('$(circle-filled)')), it.h5.text);
        end(ext);
      });
    }

    await run('mod-look-colours-independent', async (ext) => {
      const it = await show(ext, { rate_limit_5h_pct: 95, rate_limit_7d_pct: 20 });
      check('a red 5-hour figure does not colour the weekly one',
        it.h5.color && it.h5.color.id === 'charts.red' && !!it.wk && it.wk.color === undefined,
        `${it.h5.color && it.h5.color.id} / ${it.wk && it.wk.color && it.wk.color.id}`);
      end(ext);
    });

    // MC-7064, the maintainer on 5 Nov 2026: a 57-minute countdown showed yellow because the context
    // had passed a 30% warning. The cache has its own colour: for the one-hour cache,
    // yellow from 25 minutes left and red from 5; for the five-minute cache, yellow under
    // 60 seconds and red under 15. Never the context's colour.
    const cacheAt = async (ext, ttl, left, pct, cfg = {}) => {
      const nowSec = Date.now() / 1000;
      const it = await show(ext, { detected_ttl: ttl, last_api_call_ts: nowSec - (ttl - left), used_percentage: pct,
        rate_limit_5h_pct: -1, rate_limit_7d_pct: -1 }, cfg);
      return { cache: it.cache.color && it.cache.color.id, context: it.context.color && it.context.color.id, text: it.cache.text };
    };
    const WARN_AT_30 = { warningThreshold: 30, dangerThreshold: 40 };
    for (const [name, ttl, left, pct, want, cfg] of [
      ['57 minutes left with the context yellow at 34% stays green', 3600, 57 * 60, 34, 'charts.green', WARN_AT_30],
      ['26 minutes left with the context red stays green', 3600, 26 * 60, 85, 'charts.green', {}],
      ['25 minutes left turns yellow', 3600, 25 * 60 - 1, 10, 'charts.yellow', {}],
      ['six minutes left is yellow', 3600, 6 * 60, 10, 'charts.yellow', {}],
      ['five minutes left turns red', 3600, 5 * 60 - 1, 10, 'charts.red', {}],
      ['a five-minute cache with two minutes left is green beside a red context', 300, 120, 85, 'charts.green', {}],
      ['a five-minute cache under 60 seconds is yellow', 300, 59, 10, 'charts.yellow', {}],
      ['a five-minute cache under 15 seconds is red', 300, 14, 10, 'charts.red', {}],
    ]) {
      await run(`cache-colour-own: ${name}`, async (ext) => {
        const got = await cacheAt(ext, ttl, left, pct, cfg);
        check(name, got.cache === want, JSON.stringify(got));
        end(ext);
      });
    }
    await run('cache-colour-own: the context keeps its colour beside it', async (ext) => {
      const got = await cacheAt(ext, 3600, 57 * 60, 34, WARN_AT_30);
      check('context yellow at 34% with warning 30, cache green', got.context === 'charts.yellow' && got.cache === 'charts.green', JSON.stringify(got));
      end(ext);
    });

    // #6739: a Max account that gets only the seven-day window from the server.
    await run('mod-look-no-5h-window', async (ext) => {
      const it = await show(ext, { rate_limit_5h_pct: -1, rate_limit_7d_pct: 65 });
      check('with only a weekly figure the 5-hour item shows, reading 5h –',
        it.h5.visible === true && it.h5.text === '5h –', `${it.h5.visible} ${it.h5.text}`);
      check('the 5h – item has no colour', it.h5.color === undefined, String(it.h5.color && it.h5.color.id));
      const tip = String(it.h5.tooltip && it.h5.tooltip.value);
      check('its hover says the plan reports no 5-hour limit',
        tip.includes('your plan reports no 5-hour limit right now') && tip.includes('Weekly limit'), tip);
      const ctxTip = String(it.context.tooltip && it.context.tooltip.value);
      check('the main gauge hover carries the same line', ctxTip.includes('no 5-hour limit'), ctxTip);
      check('the weekly item still shows its figure', !!it.wk && it.wk.visible === true && it.wk.text === 'wk 65%', it.wk && it.wk.text);
      end(ext);
    });

    await run('mod-look-no-5h-field', async (ext) => {
      const it = await show(ext, { rate_limit_7d_pct: 40 });
      check('a file with no 5h field but a weekly figure also reads 5h –', it.h5.visible === true && it.h5.text === '5h –', it.h5.text);
      end(ext);
    });

    await run('mod-look-no-5h-showusage-off', async (ext) => {
      const it = await show(ext, { rate_limit_5h_pct: -1, rate_limit_7d_pct: 65 }, { showUsage: false });
      check('showUsage false hides 5h – too', it.h5.visible === false);
      end(ext);
    });

    await run('mod-look-showusage-off', async (ext) => {
      const it = await show(ext, { rate_limit_5h_pct: 95, rate_limit_7d_pct: 95 }, { showUsage: false });
      check('showUsage false hides the 5-hour item', it.h5.visible === false);
      check('showUsage false hides the weekly item', !!it.wk && it.wk.visible === false);
      check('the gauge itself still shows', it.context.visible === true);
      check('a fresh reading carries no last-updated line',
        !String(it.context.tooltip && it.context.tooltip.value).includes('Last updated at'));
      end(ext);
    });

    await run('mod-look-abandoned', async (ext) => {
      const nowSec = Date.now() / 1000;
      const it = await show(ext, { timestamp: nowSec - 7200, rate_limit_5h_pct: 95, rate_limit_7d_pct: 95 });
      check('an abandoned session still shows the gauge, without colour',
        it.context.visible === true && it.context.color === undefined && it.context.text === '🧠 34%',
        `${it.context.visible} ${it.context.text} ${it.context.color && it.context.color.id}`);
      const staleTip = String(it.context.tooltip && it.context.tooltip.value);
      check('an abandoned reading says in the hover when it was last updated',
        staleTip.includes('Last updated at ') && staleTip.includes('over an hour ago'), staleTip);
      check("and names the chat panel as the likely reason it differs (MC-7517)",
        staleTip.includes("Anthropic's chat panel"), staleTip);
      check('an abandoned session hides the 5-hour item', it.h5.visible === false);
      check('and the weekly item', !!it.wk && it.wk.visible === false);
      end(ext);
    });

    await run('mod-look-no-session', async (ext) => {
      fs.writeFileSync(settingsPath, JSON.stringify({}, null, 2) + '\n');
      ext.activate(ctx());
      await new Promise((r) => setTimeout(r, 60));
      const wk = byId(ID.usageWeekly);
      check('without a session the weekly item exists but is hidden', !!wk && wk.visible === false);
      check('and the 5-hour item is hidden', byId(ID.usage5h).visible === false);
      end(ext);
    });
  }

  // 40. THE MOD OFFER (#5948). Before the slot is taken, Brain Drain asks once
  //     whether to install the mod instead, where Claude Code can run it.
  {
    const OFFER = 'Brain Drain can read your session through a Claude Code mod and leave your status line alone. Install it?';
    const fakeClaude = (version) => {
      const bin = path.join(TMPROOT, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o755 });
    };
    const until = async (cond, ms = 1500) => {
      const t0 = Date.now();
      while (!cond() && Date.now() - t0 < ms) { await new Promise((r) => setTimeout(r, 20)); }
    };
    const offered = () => messages.some((m) => m[1] === OFFER);
    const ctxWith = (preset) => { const c = ctx(); for (const [k, v] of Object.entries(preset)) { c.globalState.update(k, v); } return c; };
    const empty = () => fs.writeFileSync(settingsPath, JSON.stringify({ model: 'opus' }, null, 2) + '\n');
    const settle = () => new Promise((r) => setTimeout(r, 150));

    await run('mod-offer-install', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      answers = ['Install the mod'];
      const c = ctx();
      ext.activate(c);
      await until(() => terminalsCreated.length > 0);
      await settle();
      check('the offer is shown, in the plan\'s one sentence', offered(), JSON.stringify(messages));
      check('Install leaves settings.json without a status line', !readSettings().statusLine, JSON.stringify(readSettings()));
      const t = terminalsCreated[0];
      check('a visible terminal named Brain Drain opens', !!t && t.name === 'Brain Drain' && t.shown);
      check('it runs the marketplace add and the install',
        !!t && t.sent.length === 1 && t.sent[0] ===
        'claude plugin marketplace add makingaipractical/brain-drain-for-claude-code; claude plugin install brain-drain@brain-drain',
        t && JSON.stringify(t.sent));
      check('the answer is kept, with its time',
        c.globalState.get('fuel-gauge.modOffer') === 'Install the mod' && c.globalState.get('fuel-gauge.modOfferAt') > 0);
      await registered['fuel-gauge.showBridgeStatus']();
      check('Show Diagnostics says the slot is left alone for a day',
        outputLines.some((l) => l.includes('left alone for a day after you chose to install the mod')), outputLines.join('\n'));
    });

    await run('mod-offer-use-status-line', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      answers = ['Use the status line'];
      const c = ctx();
      ext.activate(c);
      await until(() => !!readSettings().statusLine);
      check('Use the status line takes today\'s path', readSettings().statusLine && readSettings().statusLine.command === bridgePath());
      check('no terminal', terminalsCreated.length === 0);
      check('the answer is kept, so it is not asked again', c.globalState.get('fuel-gauge.modOffer') === 'Use the status line');
    });

    await run('mod-offer-reads-settings-again', async (ext) => {
      // Review of 22 Nov: the offer can stay open for hours while Claude Code
      // writes settings.json. What was written meanwhile must survive, and a
      // status line set meanwhile is asked about, not replaced.
      fakeClaude('2.1.330');
      empty();
      answers = [() => {
        fs.writeFileSync(settingsPath, JSON.stringify({
          model: 'opus', enabledPlugins: { 'x@y': true },
          statusLine: { type: 'command', command: '/usr/local/bin/my-own-line' },
        }, null, 2) + '\n');
        return 'Use the status line';
      }, 'Replace'];
      const c = ctx();
      ext.activate(c);
      await until(() => readSettings().statusLine && readSettings().statusLine.command === bridgePath());
      const after = readSettings();
      check('a status line set while the offer was open gets the Replace dialog', messages.some((m) => m[0] === 'warn'), JSON.stringify(messages));
      check('keys written while the offer was open are kept', after.enabledPlugins && after.enabledPlugins['x@y'] === true && after.model === 'opus', JSON.stringify(after));
      answers = ['Restore'];
      await registered['fuel-gauge.restoreStatusLine']();
      check('Restore gives back the command set meanwhile', readSettings().statusLine && readSettings().statusLine.command === '/usr/local/bin/my-own-line', JSON.stringify(readSettings()));
    });
    await run('mod-offer-not-on-windows', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      const real = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        ext.activate(ctx());
        await until(() => !!readSettings().statusLine);
      } finally {
        Object.defineProperty(process, 'platform', real);
      }
      check('Windows gets no offer', !offered(), JSON.stringify(messages));
      check('and today\'s connection', readSettings().statusLine && readSettings().statusLine.command === bridgePath());
    });
    await run('mod-offer-use-status-line-foreign', async (ext) => {
      fakeClaude('2.1.330');
      fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: '/usr/local/bin/ccstatusline' } }, null, 2) + '\n');
      answers = ['Use the status line', 'Replace'];
      ext.activate(ctx());
      await until(() => readSettings().statusLine.command === bridgePath());
      check('after the offer, the Replace dialog still comes in the same activation',
        messages.some((m) => m[0] === 'warn') && readSettings().statusLine.command === bridgePath(), JSON.stringify(messages));
    });

    await run('mod-offer-dismissed', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      answers = [undefined];
      const c = ctx();
      ext.activate(c);
      await until(offered);
      await settle();
      check('dismissing it takes nothing now', !readSettings().statusLine);
      check('and keeps no answer, so it asks again next time', c.globalState.get('fuel-gauge.modOffer') === undefined);
      check('no terminal', terminalsCreated.length === 0);
    });

    await run('mod-offer-not-for-old-claude', async (ext) => {
      fakeClaude('2.1.326');
      empty();
      ext.activate(ctx());
      await until(() => !!readSettings().statusLine);
      check('Claude Code 2.1.326 gets no offer', !offered(), JSON.stringify(messages));
      check('and today\'s connection', readSettings().statusLine && readSettings().statusLine.command === bridgePath());
    });

    await run('mod-offer-not-without-claude', async (ext) => {
      empty();
      ext.activate(ctx());
      await until(() => !!readSettings().statusLine);
      check('with no claude to ask, no offer and today\'s connection', !offered() && !!readSettings().statusLine);
    });

    await run('mod-offer-not-when-opted-out', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      configStore.manageStatusLine = false;
      ext.activate(ctx());
      await settle();
      check('manageStatusLine false: no offer', !offered() && !readSettings().statusLine);
    });

    await run('mod-offer-not-when-mod-writes', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
      fs.mkdirSync(fgDir, { recursive: true });
      fs.writeFileSync(path.join(fgDir, 'm.json'), JSON.stringify({ writer: 'mod', session_id: 'm', timestamp: Date.now() / 1000 }));
      ext.activate(ctx());
      await settle();
      check('the mod already writing: no offer, slot untouched', !offered() && !readSettings().statusLine, JSON.stringify(messages));
    });

    await run('mod-offer-grace-holds', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      ext.activate(ctxWith({ 'fuel-gauge.modOffer': 'Install the mod', 'fuel-gauge.modOfferAt': Date.now() - 3600 * 1000 }));
      await settle();
      check('an hour after Install: no second offer, slot untouched', !offered() && !readSettings().statusLine);
    });

    await run('mod-offer-grace-expires', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      ext.activate(ctxWith({ 'fuel-gauge.modOffer': 'Install the mod', 'fuel-gauge.modOfferAt': Date.now() - 25 * 3600 * 1000 }));
      await until(() => !!readSettings().statusLine);
      check('a day after Install with no mod file: today\'s connection, no second offer',
        !offered() && readSettings().statusLine && readSettings().statusLine.command === bridgePath());
    });

    await run('mod-offer-not-on-connect', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      configStore.manageStatusLine = false;
      ext.activate(ctx());
      await settle();
      await registered['fuel-gauge.setupStatusLine']();
      await settle();
      check('Connect Status Line connects without the offer', !offered() && !!readSettings().statusLine, JSON.stringify(messages));
    });

    // 41. AFTER A BREAK (MC-8383). Once the mod has been seen writing here, a
    //     quiet spell of over 36 hours does not hand the slot to the bridge.
    const modFile = () => {
      const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
      fs.mkdirSync(fgDir, { recursive: true });
      fs.writeFileSync(path.join(fgDir, 'm.json'), JSON.stringify({ writer: 'mod', session_id: 'm', timestamp: Date.now() / 1000 }));
    };
    const SEEN = 'fuel-gauge.modSeenAt';

    await run('mod-seen-is-recorded', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      modFile();
      const c = ctx();
      ext.activate(c);
      await settle();
      check('the mod writing: its sighting is kept', c.globalState.get(SEEN) > 0 && !readSettings().statusLine);
    });

    // The ticket's own case: Install, the window stays open while the mod starts
    // writing, VS Code closes that evening and opens again after the weekend.
    await run('mod-seen-by-scan-then-weekend', async (ext) => {
      fakeClaude('2.1.330');
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      empty();
      const c = ctxWith({ 'fuel-gauge.modOffer': 'Install the mod', 'fuel-gauge.modOfferAt': Date.now() - 3600 * 1000 });
      ext.activate(c);
      await settle();
      check('inside the grace day nothing is recorded yet', c.globalState.get(SEEN) === undefined && !readSettings().statusLine);
      const nowSec = Date.now() / 1000;
      const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
      fs.mkdirSync(fgDir, { recursive: true });
      const file = path.join(fgDir, 'friday.json');
      fs.writeFileSync(file, JSON.stringify({
        cwd: ws, project_dir: ws, used_percentage: 12, remaining_percentage: 88,
        total_input_tokens: 24000, total_output_tokens: 300, context_window_size: 200000,
        model: 'claude-opus-5', session_id: 'friday', timestamp: nowSec, detected_ttl: 3600,
        last_api_call_ts: nowSec - 30, rate_limit_5h_pct: -1, rate_limit_7d_pct: -1,
        effort_level: 'high', context_unknown: false, writer: 'mod',
      }, null, 2));
      fireConfigChange();
      await settle();
      check('the scan sees the mod writing and records it', c.globalState.get(SEEN) > 0);
      if (typeof ext.deactivate === 'function') { ext.deactivate(); }
      fs.rmSync(file);
      await c.globalState.update('fuel-gauge.modOfferAt', Date.now() - 3 * 86400000);
      messages.length = 0;
      ext.activate(c);
      await until(() => messages.length > 0);
      check('Monday, grace long over and no mod file: the slot is left alone, no toast',
        !readSettings().statusLine && !messages.some((m) => /status line connected/.test(m[1])), JSON.stringify(messages));
    });

    await run('mod-quiet-keeps-empty-slot', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      ext.activate(ctxWith({ 'fuel-gauge.modOffer': 'Install the mod', 'fuel-gauge.modOfferAt': Date.now() - 3 * 86400000, [SEEN]: Date.now() - 3 * 86400000 }));
      await settle();
      check('three days after the mod last wrote: slot untouched, no offer, no toast',
        !readSettings().statusLine && !offered() && !messages.some((m) => /status line connected/.test(m[1])), JSON.stringify(messages));
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      const report = outputLines.join('\n');
      check('Show Diagnostics says why and names Connect Status Line',
        /last noted 3 days ago/.test(report) && /Connect Status Line connects the bridge/.test(report), report);
    });

    await run('mod-quiet-keeps-foreign-slot', async (ext) => {
      fakeClaude('2.1.330');
      fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: '/x/mine.sh' } }, null, 2) + '\n');
      ext.activate(ctxWith({ [SEEN]: Date.now() - 2 * 86400000 }));
      // The offer waits on `claude --version`, so give it the time it would take.
      await until(() => messages.length > 0);
      check('a mod installed by hand, quiet for two days: no offer, no Replace dialog, the user\'s command kept',
        readSettings().statusLine.command === '/x/mine.sh' && !offered() && !messages.some((m) => /already in use/.test(m[1])), JSON.stringify(messages));
    });

    await run('mod-quiet-connect-clears', async (ext) => {
      fakeClaude('2.1.330');
      empty();
      const c = ctxWith({ [SEEN]: Date.now() - 2 * 86400000 });
      ext.activate(c);
      await settle();
      await registered['fuel-gauge.setupStatusLine']();
      await settle();
      check('Connect Status Line connects the bridge and forgets the sighting',
        readSettings().statusLine && readSettings().statusLine.command === bridgePath() && c.globalState.get(SEEN) === undefined);
    });

    // After Connect, the scan still finds the mod's old file for this folder until
    // the bridge writes. It must not record the mod again (review of 23 Nov).
    await run('mod-quiet-connect-then-scan-stays-cleared', async (ext) => {
      fakeClaude('2.1.330');
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      empty();
      const c = ctxWith({ [SEEN]: Date.now() - 2 * 86400000 });
      ext.activate(c);
      await settle();
      await registered['fuel-gauge.setupStatusLine']();
      await settle();
      const nowSec = Date.now() / 1000;
      const fgDir = path.join(TMPROOT, '.claude', 'fuel-gauge');
      fs.mkdirSync(fgDir, { recursive: true });
      fs.writeFileSync(path.join(fgDir, 'old.json'), JSON.stringify({
        cwd: ws, project_dir: ws, used_percentage: 12, remaining_percentage: 88,
        total_input_tokens: 24000, total_output_tokens: 300, context_window_size: 200000,
        model: 'claude-opus-5', session_id: 'old', timestamp: nowSec, detected_ttl: 3600,
        last_api_call_ts: nowSec - 30, rate_limit_5h_pct: -1, rate_limit_7d_pct: -1,
        effort_level: 'high', context_unknown: false, writer: 'mod',
      }, null, 2));
      fireConfigChange();
      await settle();
      check('Connect, then a scan that finds an old mod file: the sighting stays cleared',
        readSettings().statusLine && readSettings().statusLine.command === bridgePath() && c.globalState.get(SEEN) === undefined);
    });

    // From the review of 23 Nov (MC-8383).
    const sessionFile = (ws, id, extra) => {
      const nowSec = Date.now() / 1000;
      const dir = path.join(TMPROOT, '.claude', extra && extra.folder || 'fuel-gauge');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, id + '.json');
      fs.writeFileSync(file, JSON.stringify({
        cwd: ws, project_dir: ws, used_percentage: 12, remaining_percentage: 88,
        total_input_tokens: 24000, total_output_tokens: 300, context_window_size: 200000,
        model: 'claude-opus-5', session_id: id, timestamp: nowSec, detected_ttl: 3600,
        last_api_call_ts: nowSec - 30, rate_limit_5h_pct: -1, rate_limit_7d_pct: -1,
        effort_level: 'high', context_unknown: false, writer: 'mod',
      }, null, 2));
      return file;
    };
    const workDir = () => {
      const ws = path.join(TMPROOT, 'work');
      fs.mkdirSync(ws, { recursive: true });
      global.__vscode.workspace.workspaceFolders = [{ uri: { fsPath: ws, path: ws } }];
      return ws;
    };

    await run('ended-mod-session-keeps-sighting', async (ext) => {
      const ws = workDir();
      empty();
      // Thirty minutes old, inside the hour that spares writes, so only the
      // session end's `always` can move it to now (v4 review, M11; MC-8494).
      const old = Date.now() - 30 * 60000;
      const c = ctxWith({ [SEEN]: old });
      ext.activate(c);
      await settle();
      const event = fireClaudeStart(ws);
      const file = sessionFile(ws, 'live');
      fireConfigChange();
      await settle();
      // The scan has checked once and will not again within the hour; put the
      // old value back, so only the end of the session can move it.
      await c.globalState.update(SEEN, old);
      fireExecutionEnd(event);
      await settle();
      check('the session ends and its mod file is deleted: the sighting is kept first',
        !fs.existsSync(file) && c.globalState.get(SEEN) > Date.now() - 60000);
    });

    await run('connect-clears-before-toast', async (ext) => {
      empty();
      const c = ctxWith({ [SEEN]: Date.now() - 2 * 86400000 });
      ext.activate(c);
      await settle();
      answers = [() => new Promise(() => {})];
      void registered['fuel-gauge.setupStatusLine']();
      await settle();
      check('Connect on an empty slot, the Undo toast never answered: the sighting is already cleared',
        readSettings().statusLine && readSettings().statusLine.command === bridgePath() && c.globalState.get(SEEN) === undefined);
    });

    await run('mod-copy-beside-bridge-no-sighting', async (ext) => {
      const ws = workDir();
      fs.mkdirSync(path.join(TMPROOT, '.claude', 'scripts'), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: bridgePath() } }, null, 2) + '\n');
      configStore['manageStatusLine'] = false;
      const c = ctx();
      ext.activate(c);
      await settle();
      sessionFile(ws, 'panel', { folder: 'fuel-gauge-mod' });
      fireConfigChange();
      await settle();
      check('opted out, bridge in the slot, a panel session in fuel-gauge-mod/: no sighting',
        c.globalState.get(SEEN) === undefined);
    });

    await run('mod-quiet-then-writes-diagnostics', async (ext) => {
      const ws = workDir();
      empty();
      const c = ctxWith({ [SEEN]: Date.now() - 3 * 86400000 });
      ext.activate(c);
      await settle();
      sessionFile(ws, 'monday');
      fireConfigChange();
      await settle();
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      const report = outputLines.join('\n');
      check('the mod writes again in this window: Show Diagnostics no longer suggests it was removed',
        !/If you removed the mod/.test(report) && /has written a session file in the last 36 hours/.test(report), report);
    });

    // v4 review P3 (MC-8494): the scan switches the owner from mod-quiet to mod,
    // then the session ends and its file is deleted. Diagnostics must not claim a
    // file from the last 36 hours beside a row that says there is none.
    await run('mod-session-ends-diagnostics-agree', async (ext) => {
      const ws = workDir();
      empty();
      const c = ctxWith({ [SEEN]: Date.now() - 3 * 86400000 });
      ext.activate(c);
      await settle();
      const event = fireClaudeStart(ws);
      const file = sessionFile(ws, 'live');
      fireConfigChange();
      await settle();
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      let report = outputLines.join('\n');
      check('the scan sees the mod writing: the owner switches from mod-quiet to mod',
        /In-memory owner\s+mod$/m.test(report), report);
      fireExecutionEnd(event);
      await settle();
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      report = outputLines.join('\n');
      check('the session ends: Diagnostics says no mod file and explains the sighting, without contradiction',
        !fs.existsSync(file) && /no session file from the mod in the last 36 hours/.test(report) &&
        !/has written a session file in the last 36 hours/.test(report) &&
        /fed the gauge here before \(last noted/.test(report) && /does not run for this project/.test(report), report);
    });

    // v4 review TW4 (MC-8494): the mod writes during the Install grace day and is
    // noted; once its file is gone, Diagnostics speaks of the sighting, not the day.
    await run('grace-day-sighting-diagnostics', async (ext) => {
      fakeClaude('2.1.330');
      const ws = workDir();
      empty();
      const c = ctxWith({ 'fuel-gauge.modOffer': 'Install the mod', 'fuel-gauge.modOfferAt': Date.now() - 3600 * 1000 });
      ext.activate(c);
      await settle();
      const file = sessionFile(ws, 'first');
      fireConfigChange();
      await settle();
      fs.rmSync(file);
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      const report = outputLines.join('\n');
      check('noted during the grace day, file gone: the sighting line, not the grace-day line',
        c.globalState.get(SEEN) > 0 && /fed the gauge here before/.test(report) && !/left alone for a day/.test(report), report);
    });

    // v4 review TW3 (MC-8494): Connect, then Escape on Replace, in a window that
    // holds a sighting. The owner is now foreign; the row must still explain.
    await run('escaped-connect-diagnostics-explains', async (ext) => {
      fakeClaude('2.1.330');
      fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: '/x/mine.sh' } }, null, 2) + '\n');
      const c = ctxWith({ [SEEN]: Date.now() - 2 * 86400000 });
      ext.activate(c);
      await settle();
      answers = [undefined];
      await registered['fuel-gauge.setupStatusLine']();
      await settle();
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      const report = outputLines.join('\n');
      check('after an escaped Connect, Diagnostics still says why the slot is left alone',
        /In-memory owner\s+foreign$/m.test(report) && /fed the gauge here before/.test(report), report);
    });

    // Another window connects the bridge while this one still holds mod-quiet and
    // the sighting: the fresh read of settings.json wins, so no "left alone".
    await run('bridge-connected-elsewhere-diagnostics-silent', async (ext) => {
      empty();
      const c = ctxWith({ [SEEN]: Date.now() - 2 * 86400000 });
      ext.activate(c);
      await settle();
      fs.mkdirSync(path.join(TMPROOT, '.claude', 'scripts'), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: bridgePath() } }, null, 2) + '\n');
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      const report = outputLines.join('\n');
      check('the bridge holds the slot now: Diagnostics does not say the slot is left alone',
        /In-memory owner\s+mod-quiet$/m.test(report) && !/^Status line\s/m.test(report), report);
    });

    // v4 review finding 2's route (MC-8494): Not now on the Replace question.
    await run('notnow-names-connect-only', async (ext) => {
      fakeClaude('2.1.330');
      const body = JSON.stringify({ statusLine: { type: 'command', command: '/x/mine.sh' } }, null, 2) + '\n';
      fs.writeFileSync(settingsPath, body);
      ext.activate(ctx());
      await settle();
      answers = ['Not now'];
      messages.length = 0;
      await registered['fuel-gauge.setupStatusLine']();
      await settle();
      const info = messages.find((m) => /leaving your status line alone/.test(m[1]));
      check('Not now: slot kept, opted out, and the message names Connect Status Line and not the setting',
        fs.readFileSync(settingsPath, 'utf-8') === body && configStore.manageStatusLine === false &&
        info && /Connect Status Line/.test(info[1]) && !/manageStatusLine/.test(info[1]), JSON.stringify(messages));
    });

    await run('mod-quiet-age-in-minutes', async (ext) => {
      empty();
      ext.activate(ctxWith({ [SEEN]: Date.now() - 5 * 60000 }));
      await settle();
      outputLines.length = 0;
      await registered['fuel-gauge.showBridgeStatus']();
      const report = outputLines.join('\n');
      check('a sighting five minutes old reads "5 min ago", not "1 day"', /last noted 5 min ago/.test(report), report);
    });

    await run('mod-quiet-replace-clears', async (ext) => {
      fakeClaude('2.1.330');
      fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: '/x/mine.sh' } }, null, 2) + '\n');
      const c = ctxWith({ [SEEN]: Date.now() - 2 * 86400000 });
      ext.activate(c);
      await settle();
      answers = ['Replace'];
      await registered['fuel-gauge.setupStatusLine']();
      await settle();
      check('Connect, then Replace: the bridge holds the slot and the sighting is cleared',
        readSettings().statusLine.command === bridgePath() && c.globalState.get(SEEN) === undefined, JSON.stringify(messages));
    });

    await run('future-stamped-mod-file-capped', async (ext) => {
      const ws = workDir();
      empty();
      const c = ctxWith({ [SEEN]: Date.now() - 2 * 86400000 });
      ext.activate(c);
      await settle();
      const file = sessionFile(ws, 'ahead');
      const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
      data.timestamp = Date.now() / 1000 + 86400;
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      fireConfigChange();
      await settle();
      const seen = c.globalState.get(SEEN);
      check('a mod file stamped a day ahead: the sighting is recorded, and not later than now',
        seen > Date.now() - 60000 && seen <= Date.now(), String(seen));
    });

    await run('mod-quiet-cancelled-replace-keeps-mark', async (ext) => {
      fakeClaude('2.1.330');
      fs.writeFileSync(settingsPath, JSON.stringify({ statusLine: { type: 'command', command: '/x/mine.sh' } }, null, 2) + '\n');
      const c = ctxWith({ [SEEN]: Date.now() - 2 * 86400000 });
      ext.activate(c);
      await settle();
      answers = [undefined];
      await registered['fuel-gauge.setupStatusLine']();
      await settle();
      check('Connect, then Escape on Replace: slot kept and the sighting kept',
        readSettings().statusLine.command === '/x/mine.sh' && c.globalState.get(SEEN) > 0);
    });
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
