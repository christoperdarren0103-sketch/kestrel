import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMANDS,
  commandLabel,
  findCommand,
  filterCommands,
  parseCommandLine,
} from '../src/commands.js';

test('command registry contains the documented commands with unique names and aliases', () => {
  const expected = [
    'help', 'clear', 'compact', 'model', 'provider', 'config', 'permissions',
    'plan', 'undo', 'init', 'sessions', 'resume', 'export', 'status', 'quit',
  ];
  assert.deepEqual(COMMANDS.map((c) => c.name), expected);
  const seen = new Set();
  for (const cmd of COMMANDS) {
    assert.equal(typeof cmd.description, 'string');
    assert.ok(cmd.description.length > 0);
    assert.ok(Array.isArray(cmd.aliases));
    assert.equal(typeof cmd.args, 'string');
    for (const name of [cmd.name, ...cmd.aliases]) {
      assert.ok(!seen.has(name), `duplicate command name/alias: ${name}`);
      seen.add(name);
    }
  }
  assert.deepEqual(findCommand('help').aliases, ['h']);
  assert.deepEqual(findCommand('permissions').aliases, ['perms']);
  assert.deepEqual(findCommand('quit').aliases, ['exit', 'q']);
});

test('commandLabel renders the name with optional arguments', () => {
  assert.equal(commandLabel(findCommand('help')), '/help');
  assert.equal(commandLabel(findCommand('compact')), '/compact [focus]');
  assert.equal(commandLabel(findCommand('config')), '/config [set <key> <value>]');
});

test('findCommand resolves canonical names and aliases case-insensitively', () => {
  assert.equal(findCommand('help').name, 'help');
  assert.equal(findCommand('/help').name, 'help');
  assert.equal(findCommand('  /HELP  ').name, 'help');
  assert.equal(findCommand('h').name, 'help');
  assert.equal(findCommand('perms').name, 'permissions');
  assert.equal(findCommand('exit').name, 'quit');
  assert.equal(findCommand('Q').name, 'quit');
  assert.equal(findCommand(''), null);
  assert.equal(findCommand('/'), null);
  assert.equal(findCommand('nope'), null);
  assert.equal(findCommand(null), null);
  assert.equal(findCommand(undefined), null);
});

test('filterCommands ranks exact, prefix, alias, substring, and description matches', () => {
  // Empty query returns a fresh copy of every command in registry order.
  const all = filterCommands('');
  assert.deepEqual(all.map((c) => c.name), COMMANDS.map((c) => c.name));
  assert.notEqual(all, COMMANDS);
  assert.deepEqual(filterCommands('   ').map((c) => c.name), COMMANDS.map((c) => c.name));

  assert.deepEqual(filterCommands('mode').map((c) => c.name), ['model', 'plan', 'status']);
  assert.deepEqual(filterCommands('q').map((c) => c.name), ['quit']);

  // Prefix matches are ranked first; non-prefix matches fill the rest.
  const plan = filterCommands('p');
  assert.deepEqual(plan.slice(0, 3).map((c) => c.name), ['plan', 'provider', 'permissions']);
  assert.ok(plan.some((c) => c.name === 'export')); // substring on name
  assert.ok(plan.some((c) => c.name === 'help')); // description match
  assert.ok(!plan.some((c) => c.name === 'model'));
  // Shorter prefix matches rank first (config before compact).
  const c = filterCommands('co').map((x) => x.name);
  assert.deepEqual(c.slice(0, 2), ['config', 'compact']);
  assert.ok(c.includes('help'));

  // Alias exact beats name substring? "help" only matches by name anyway.
  assert.equal(filterCommands('h')[0].name, 'help');
  // Alias prefix "ex" finds quit via alias "exit".
  assert.ok(filterCommands('ex').some((x) => x.name === 'quit'));
  // Description matches ("summarize" appears only in compact's description).
  assert.deepEqual(filterCommands('summarize').map((x) => x.name), ['compact']);
  // Unknown query yields an empty list.
  assert.deepEqual(filterCommands('zzzzz'), []);
});

test('filterCommands accepts a custom command list', () => {
  const custom = [
    { name: 'beta', aliases: [], args: '', description: 'second' },
    { name: 'alpha', aliases: ['a'], args: '', description: 'first' },
    { name: 'alpine', aliases: [], args: '', description: 'third' },
  ];
  assert.deepEqual(filterCommands('al', custom).map((c) => c.name), ['alpha', 'alpine']);
  assert.deepEqual(filterCommands('a', custom).map((c) => c.name), ['alpha', 'alpine', 'beta']);
  assert.deepEqual(filterCommands('second', custom).map((c) => c.name), ['beta']);
});

test('parseCommandLine splits known commands from their arguments', () => {
  const parsed = parseCommandLine('/compact focus on the parser work');
  assert.equal(parsed.command.name, 'compact');
  assert.equal(parsed.args, 'focus on the parser work');
  assert.equal(parsed.raw, '/compact focus on the parser work');

  assert.equal(parseCommandLine('/help').args, '');
  assert.equal(parseCommandLine('/help').command.name, 'help');
  assert.equal(parseCommandLine('  /h   ').command.name, 'help');
  assert.equal(parseCommandLine('/PERMS allow read_file').command.name, 'permissions');
  assert.equal(parseCommandLine('/PERMS allow read_file').args, 'allow read_file');
  assert.equal(parseCommandLine('/config set model gpt-5').args, 'set model gpt-5');
  assert.equal(parseCommandLine('/undo --force').args, '--force');
  assert.equal(parseCommandLine('/export   path with spaces.md  ').args, 'path with spaces.md');
  assert.equal(parseCommandLine('/q now please').command.name, 'quit');
  assert.equal(parseCommandLine('/q now please').args, 'now please');

  assert.equal(parseCommandLine('hello'), null);
  assert.equal(parseCommandLine('/unknown arg'), null);
  assert.equal(parseCommandLine('/'), null);
  assert.equal(parseCommandLine(''), null);
  assert.equal(parseCommandLine(null), null);
  assert.equal(parseCommandLine(undefined), null);
});
