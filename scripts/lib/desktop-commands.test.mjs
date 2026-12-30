import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'espree';

// The desktop app's own declaration of what it provides: the handler list in main.rs, each handler's signature and
// the capability grants. The page's calls are read from the browser source by syntax, so a renamed command or
// argument fails here, not only inside the desktop app. Argument names are all that is compared: value types, the
// fields inside `report` or `query`, answers, channel messages and a null sent for a required argument go unchecked.
const MAIN_RS = readFileSync(resolve('src-tauri/src/main.rs'), 'utf8');
const SCRIPT_DIR = resolve('src/script');
const CAPABILITIES_DIR = resolve('src-tauri/capabilities');
// The modules whose commands sit in a file of their own; every other module path is its file.
const COMMAND_FILES = { github: 'github/commands.rs', usage: 'usage/commands.rs' };

// A command the shell registers on one platform only, with the one file that may call it.
const GATED = {
  title_bar_double_click: { os: 'macos', files: ['25-init.js'] },
  omarchy_theme_read: { os: 'linux', files: ['17a-header-popovers.js'] },
};

const enclosingFunction = scope => scope.findLast(node => node.type.includes('Function'));
const isFirstParameter = (fn, name) => fn.params[0]?.type === 'Identifier' && fn.params[0].name === name;

// A call whose command is not a literal: each is a parameter or loop variable that forwards a literal supplied by a
// call this check reads (reportLoadTiming, request and usageAskWhileBusy callers, and WINDOW_BAR_CONTROLS). Each entry
// names the one place its `source` text forwards, given the ancestors of the call, so the same name anywhere else is
// refused. An entry whose helper is handed arguments also names the second argument the bridge must receive, so a
// helper that drops them is refused.
const isSecondParameter = (argument, fn) => argument?.type === 'Identifier' && fn.params[1]?.name === argument.name;
const PASS_THROUGHS = [
  {
    file: '01-live-connect.js',
    source: 'command',
    hands: (argument, fn, text) => argument !== undefined && text(argument) === '{ report }',
    forwardsIn: scope => {
      const fn = enclosingFunction(scope);
      return fn.type === 'FunctionDeclaration' && fn.id.name === 'reportLoadTiming' && isFirstParameter(fn, 'command');
    },
  },
  {
    file: '01f-usage-view.js',
    source: 'cmd',
    hands: isSecondParameter,
    forwardsIn: scope => {
      const fn = enclosingFunction(scope);
      const holder = scope[scope.indexOf(fn) - 1];
      return fn.type === 'ArrowFunctionExpression' && holder.type === 'VariableDeclarator' && holder.id.name === 'request' && isFirstParameter(fn, 'cmd');
    },
  },
  {
    file: '01g-usage-results.js',
    source: 'cmd',
    hands: isSecondParameter,
    forwardsIn: scope => {
      const fn = enclosingFunction(scope);
      return fn.type === 'FunctionDeclaration' && fn.id.name === 'usageAskWhileBusy' && isFirstParameter(fn, 'cmd');
    },
  },
  {
    file: '25-init.js',
    source: 'control.command',
    forwardsIn: scope => {
      const fn = enclosingFunction(scope);
      const click = scope[scope.indexOf(fn) - 1];
      const loop = scope.find(node => node.type === 'ForOfStatement');
      return fn.type === 'ArrowFunctionExpression' && click.type === 'CallExpression' && click.callee.property?.name === 'addEventListener'
        && click.arguments[0].value === 'click' && click.arguments[1] === fn
        && loop !== undefined && scope.indexOf(loop) < scope.indexOf(fn) && loop.left.declarations[0].id.name === 'control' && loop.right.name === 'controls';
    },
  },
];

const HANDLER_MARKER = 'tauri::generate_handler![';
const PLUGIN_PREFIX = 'plugin:window|';

function handlerEntries() {
  const start = MAIN_RS.indexOf(HANDLER_MARKER);
  assert.notEqual(start, -1, `src-tauri/src/main.rs has no ${HANDLER_MARKER} block`);
  let depth = 1;
  let end = start + HANDLER_MARKER.length;
  while (depth > 0 && end < MAIN_RS.length) {
    if (MAIN_RS[end] === '[') depth += 1;
    else if (MAIN_RS[end] === ']') depth -= 1;
    end += 1;
  }
  assert.equal(depth, 0, `the ${HANDLER_MARKER} block in src-tauri/src/main.rs is never closed`);
  const entries = MAIN_RS.slice(start + HANDLER_MARKER.length, end - 1).split(',').map(text => text.trim()).filter(Boolean);
  assert.ok(entries.length > 0, `the ${HANDLER_MARKER} block in src-tauri/src/main.rs is empty`);
  return entries.map(text => {
    const match = /^(?:#\[cfg\(target_os = "(\w+)"\)\]\s*)?(\w+(?:::\w+)*)$/.exec(text);
    assert.ok(match, `src-tauri/src/main.rs: cannot read the handler entry "${text}"`);
    const path = match[2].split('::');
    return { name: path.pop(), module: path.join('/'), os: match[1] ?? null };
  });
}

// Splits a Rust parameter list at the commas outside every bracket.
function splitParameters(list) {
  const parameters = [''];
  let depth = 0;
  for (const character of list) {
    if ('<(['.includes(character)) depth += 1;
    else if ('>)]'.includes(character)) depth -= 1;
    if (character === ',' && depth === 0) parameters.push('');
    else parameters[parameters.length - 1] += character;
  }
  return parameters.map(text => text.trim()).filter(Boolean);
}

// The argument names one handler takes from the page, or null unless it has exactly one readable signature.
function handlerArguments({ name, module }) {
  const path = resolve('src-tauri/src', COMMAND_FILES[module] ?? `${module}.rs`);
  const signature = new RegExp(String.raw`^#\[tauri::command\]\r?\n(?:pub )?(?:async )?fn ${name}(?:<R: (?:tauri::)?Runtime>)?\(([^)]*)\)\s*(?:->|\{)`, 'gm');
  const found = existsSync(path) ? [...readFileSync(path, 'utf8').matchAll(signature)] : [];
  if (found.length !== 1) return null;
  const parameters = splitParameters(found[0][1]).map(text => /^(\w+)\s*:\s*([^]+)$/.exec(text));
  if (parameters.includes(null)) return null;
  // The desktop app supplies these itself.
  return parameters.filter(([, , type]) => !/^(?:tauri::)?(?:State|AppHandle|WebviewWindow)(?:<[^]*>)?$/.test(type))
    .map(([, parameter, type]) => ({
      name: parameter.replace(/_([a-z0-9])/g, (_, letter) => letter.toUpperCase()),
      optional: type.startsWith('Option<'),
    }));
}

const HANDLER_ARGUMENTS = new Map(handlerEntries().map(entry => [entry.name, handlerArguments(entry)]));

function grantedPermissions() {
  const granted = new Set();
  for (const file of readdirSync(CAPABILITIES_DIR).filter(name => name.endsWith('.json'))) {
    const capability = JSON.parse(readFileSync(resolve(CAPABILITIES_DIR, file), 'utf8'));
    for (const permission of capability.permissions) granted.add(typeof permission === 'string' ? permission : permission.identifier);
  }
  return granted;
}

function* childNodes(node) {
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child.type === 'string') yield child;
    }
  }
}

// Calls visit(node, ancestors) for every node, the nearest ancestor last.
function walk(node, ancestors, visit) {
  visit(node, ancestors);
  ancestors.push(node);
  for (const child of childNodes(node)) walk(child, ancestors, visit);
  ancestors.pop();
}

// The names in one object literal, or null for anything else in it.
function literalNames(node) {
  if (node?.type !== 'ObjectExpression') return null;
  const plain = node.properties.every(property => property.type === 'Property' && !property.computed && property.key.type === 'Identifier');
  return plain ? node.properties.map(property => property.key.name) : null;
}

// The argument names one call supplies, or null where this check cannot read them.
function suppliedNames(call) {
  const [, argument] = call.arguments;
  // reportLoadTiming's caller hands it the report itself, which it sends as `report`.
  if (call.callee.name === 'reportLoadTiming') return argument ? ['report'] : [];
  if (!argument) return [];
  return literalNames(argument);
}

// Every command one source file calls, every route to the bridge this check cannot read, and every call whose argument
// names differ from the handler's, by file and line.
function scanSource(file, source) {
  const called = [];
  const unreadable = [];
  const misnamed = [];
  let compared = 0;
  const program = parse(source, { ecmaVersion: 'latest', sourceType: 'script', loc: true, range: true });
  const text = node => source.slice(node.range[0], node.range[1]);
  const refuse = (node, why) => unreadable.push(`src/script/${file}:${node.loc.start.line}: ${why}`);
  // A window command has no handler. An unregistered command, or a handler with no readable signature, fails elsewhere.
  const compare = (command, call) => {
    const takes = HANDLER_ARGUMENTS.get(command);
    if (!takes) return;
    const given = suppliedNames(call);
    if (!given) {
      refuse(call, `the arguments of "${text(call)}" cannot be read`);
      return;
    }
    compared += 1;
    const wrong = [
      ...given.filter(name => !takes.some(taken => taken.name === name)).map(name => `is given ${name}, which it does not take`),
      ...takes.filter(taken => !taken.optional && !given.includes(taken.name)).map(taken => `is not given ${taken.name}`),
    ];
    if (wrong.length > 0) misnamed.push(`src/script/${file}:${call.loc.start.line}: ${command} ${wrong.join('; ')}`);
  };
  const readCommand = (call, scope) => {
    const [argument, handed] = call.arguments;
    if (argument?.type === 'Literal' && typeof argument.value === 'string') {
      called.push({ name: argument.value, file, line: call.loc.start.line });
      compare(argument.value, call);
    } else if (!argument || !(enclosingFunction(scope) && PASS_THROUGHS.some(pass => pass.file === file && pass.source === text(argument)
      && pass.forwardsIn(scope) && (!pass.hands || pass.hands(handed, enclosingFunction(scope), text))))) {
      refuse(call, `the command of "${text(call)}" is not a string literal or a listed pass-through`);
    }
  };
  walk(program, [], (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
      const { name } = node.callee;
      if (name === 'invoke' || name === 'reportLoadTiming' || (name === 'request' && file === '01f-usage-view.js')
        || (name === 'usageAskWhileBusy' && file === '01g-usage-results.js')) readCommand(node, ancestors);
    }
    if (node.type === 'VariableDeclarator' && file === '25-init.js' && node.id.name === 'WINDOW_BAR_CONTROLS') {
      for (const control of node.init.properties) {
        const command = control.value.properties.find(property => property.key.name === 'command');
        called.push({ name: command.value.value, file, line: command.loc.start.line });
      }
    }
    if (node.type !== 'Identifier' || node.name !== 'tauriInvoke') return;
    if (parent.type === 'FunctionDeclaration' && parent.id === node && file === '01-live-connect.js') return;
    if (parent.type !== 'CallExpression' || parent.callee !== node) {
      refuse(node, 'tauriInvoke is used in a form this check cannot read');
      return;
    }
    // The bridge is called, probed for presence, bound to `invoke`, or handed to liveFetchBoardShape.
    const use = ancestors.at(-2);
    if (use.type === 'CallExpression' && use.callee === parent) readCommand(use, ancestors);
    else if (use.type === 'UnaryExpression' && use.operator === '!') return;
    else if (use.type === 'VariableDeclarator' && use.init === parent && use.id.name === 'invoke') return;
    else if (use.type === 'CallExpression' && use.callee.name === 'liveFetchBoardShape' && use.arguments[0] === parent) return;
    else refuse(node, `the bridge is used in a form this check cannot read: "${text(use)}"`);
  });
  return { called, unreadable, misnamed, compared };
}

// The same for every file of the page's script.
function scanPage() {
  const scans = readdirSync(SCRIPT_DIR).filter(name => name.endsWith('.js'))
    .map(file => scanSource(file, readFileSync(resolve(SCRIPT_DIR, file), 'utf8')));
  const unsigned = [...HANDLER_ARGUMENTS].filter(([, takes]) => !takes)
    .map(([name]) => `${name}: src-tauri/src has no one readable signature for this handler`);
  return {
    called: scans.flatMap(scan => scan.called),
    unreadable: scans.flatMap(scan => scan.unreadable),
    misnamed: [...unsigned, ...scans.flatMap(scan => scan.misnamed)],
    compared: scans.reduce((total, scan) => total + scan.compared, 0),
  };
}

// One scan of the page serves every test below.
const PAGE = scanPage();

const describe = call => `${call.name} (src/script/${call.file}:${call.line})`;

test('main.rs registers a readable, non-empty list of desktop commands', () => {
  const entries = handlerEntries();
  assert.equal(new Set(entries.map(entry => entry.name)).size, entries.length, 'a command is registered twice');
});

test('every command the page calls is registered by the desktop app', () => {
  const registered = new Set(handlerEntries().map(entry => entry.name));
  const { called } = PAGE;
  assert.ok(called.length > 0, 'the scan found no command the page calls');
  const missing = called.filter(call => !call.name.startsWith(PLUGIN_PREFIX) && !registered.has(call.name));
  assert.deepEqual(missing.map(describe), [], 'the page calls commands main.rs does not register');
});

test('every route from the page to the desktop bridge is one this check can read', () => {
  assert.deepEqual(PAGE.unreadable, []);
});

test('a pass-through name is accepted only in the function that forwards it', () => {
  const forwarded = 'async function reportLoadTiming(command, report) { const invoke = tauriInvoke(); await invoke(command, { report }); }';
  assert.deepEqual(scanSource('01-live-connect.js', forwarded).unreadable, []);
  // The forwarded name must be the first parameter, the argument the bridge receives as the command; a later one is refused.
  const reordered = 'async function reportLoadTiming(report, command) { const invoke = tauriInvoke(); await invoke(command, { report }); }';
  const misplaced = scanSource('01-live-connect.js', reordered).unreadable;
  assert.equal(misplaced.length, 1);
  assert.match(misplaced[0], /is not a string literal or a listed pass-through/);
  // An unsupported desktop call a variable named command would hide: the literal never reaches the checks above.
  const hidden = "function liveFetchBoardShape() { const invoke = tauriInvoke(); const command = 'jira_board_configs'; return invoke(command, {}); }";
  const { called, unreadable } = scanSource('01-live-connect.js', hidden);
  assert.deepEqual(called, []);
  assert.equal(unreadable.length, 1);
  assert.match(unreadable[0], /is not a string literal or a listed pass-through/);
});

test('a platform-gated command is registered only for its platform and called only from its own file', () => {
  const gated = handlerEntries().filter(entry => entry.os).map(entry => `${entry.name}:${entry.os}`).sort();
  assert.deepEqual(gated, Object.entries(GATED).map(([name, { os }]) => `${name}:${os}`).sort());
  const strays = PAGE.called.filter(call => GATED[call.name] && !GATED[call.name].files.includes(call.file));
  assert.deepEqual(strays.map(describe), [], 'a gated command is called from a file that does not guard it by platform');
});

test('every window command the page calls is granted to the main window', () => {
  const granted = grantedPermissions();
  const windowCalls = PAGE.called.filter(call => call.name.startsWith(PLUGIN_PREFIX));
  assert.ok(windowCalls.length > 0, 'the scan found no window command');
  const ungranted = windowCalls.filter(call => !granted.has(`core:window:allow-${call.name.slice(PLUGIN_PREFIX.length).replaceAll('_', '-')}`));
  assert.deepEqual(ungranted.map(describe), [], 'src-tauri/capabilities grants no permission for these window commands');
});

// Argument names are the desktop command's Rust parameters in camelCase, as Tauri takes them from the page.
test('every command the page calls is given the argument names the desktop app takes', () => {
  assert.ok(PAGE.compared > 0, 'the scan compared no argument names');
  assert.deepEqual(PAGE.misnamed, []);
});

test('a wrong or missing argument name is reported by command and name', () => {
  const scan = call => scanSource('01-live-connect.js', `${call};`);
  const reported = [
    ["invoke('jira_boards', { site, projectKey })", /jira_boards/, /\bprojectKey\b/],
    ["invoke('jira_board_config', { site, boardId })", /jira_board_config/, /\bproject\b/],
    // The channel the page supplies is an argument like any other.
    ["invoke('jira_disconnect')", /jira_disconnect/, /\bonStatus\b/],
  ];
  for (const [call, command, name] of reported) {
    const { compared, misnamed } = scan(call);
    assert.equal(compared, 1, `${call}: its argument names were not compared`);
    assert.equal(misnamed.length, 1, call);
    assert.match(misnamed[0], command);
    assert.match(misnamed[0], name);
  }
  // An optional parameter may be left out, and the app handle is the desktop app's own to supply.
  for (const call of ["invoke('jira_boards', { site })", "invoke('usage_summary', { open, query, revision })"]) {
    const { compared, misnamed } = scan(call);
    assert.equal(compared, 1, `${call}: its argument names were not compared`);
    assert.deepEqual(misnamed, [], call);
  }
});

test('a pass-through that drops its arguments is refused', () => {
  const planted = [
    ['01g-usage-results.js', 'async function usageAskWhileBusy(cmd, args) { return tauriInvoke()(cmd, {}); }'],
    ['01-live-connect.js', 'async function reportLoadTiming(command, report) { const invoke = tauriInvoke(); await invoke(command, {}); }'],
    ['01f-usage-view.js', 'const request = async (cmd, args) => tauriInvoke()(cmd, {});'],
  ];
  for (const [file, source] of planted) {
    assert.equal(scanSource(file, source).unreadable.length, 1, `${file}: ${source}`);
  }
});

test('arguments this check cannot read are refused', () => {
  assert.equal(scanSource('01-live-connect.js', "invoke('jira_boards', { ...args });").unreadable.length, 1);
  // A variable can be shadowed or changed before the call, so only an object literal is read.
  const shadowed = "async function f() { const args = { onStatus }; { const args = {}; await invoke('jira_session_retry', args); } }";
  assert.equal(scanSource('01-live-connect.js', shadowed).unreadable.length, 1);
});
