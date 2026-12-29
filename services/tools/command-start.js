'use strict';

// Row 252: what an "Ask before" or "Never allow" command rule from Settings covers: the command and
// anything typed after it, in every part of a joined command (owner pick D2 A, 2026-12-23). The other
// direction from command-prefix.js: that file decides what may run without a card, so doubt matches
// nothing; here doubt is `unclear`, and the caller asks first. Case never matters, for the same reason.
// So the command named anywhere among a part's words is doubt too: many programs (`if exist x`, `find
// -exec`, `sudo`) run the words after them, and no list of those is complete.
// A quoted word or a setting's value that holds a command line of its own (`trap 'rm x' EXIT`,
// `GIT_SSH_COMMAND='rm x' git fetch`) is doubt as well. A script file that runs the command itself is not
// covered, and Settings says so; Python or JavaScript the model wrote asks when it starts programs.
//
// Mirrors sidecar/ai/tools/command_start.py exactly; both are driven by
// tests/fixtures/command-start-cases.json.

const MAX_RULE_CHARS = 1024;
const MAX_COMMAND_CHARS = 32_768;
// More than anyone reads in one card: such a line asks.
const MAX_PARTS = 256;
const MAX_WORDS = 2048;
// The tools that run a command line the model wrote, and the scripts of one that are command lines.
const COMMAND_TOOLS = Object.freeze(new Set(['run_command', 'monitor', 'terminal_run', 'run_temp_script', 'python_execute']));
const OTHER_SCRIPT_LANGUAGES = new Set(['python', 'javascript']);
// The usual ways such code starts a program. Code that hides one is not found: these rules are not a sandbox.
const STARTS_PROGRAMS_RE = /\b(?:subprocess|popen\w*|pty|ctypes|child_process|execa|startfile|posix_spawnp?|__import__|importlib)\b|\bos\s*\.\s*(?:system|exec|spawn)|\bfrom\s+os\s+import\b(?!\s+(?:path|environ|getcwd|listdir|walk)\s*$)|\bgetattr\s*\(\s*os\b|\bcreate_subprocess_|\b(?:pexpect|wexpect|plumbum|win32api|win32process|ShellExecute\w*|WScript)\b|(?:^|[;:])[^\S\r\n]*(?:import\s+(?:[\w.]+(?:\s+as\s+\w+)?\s*,\s*)*|from\s+)(?:git|sh|invoke|fabric)\b|\b(?:Deno|Bun)\s*\.\s*(?:Command|run|spawn|\$)|['"](?:simple-git|shelljs|zx|cross-spawn|node-pty)['"]/imu;
// Python and JavaScript do not agree on which line ends `^` stands after, and Python reads `\u017f` in a name as `s`
// (JB-576): both runtimes look at the same plain form.
const plainCode = (code) => code.normalize('NFKC').replace(/\r\n?|[\u2028\u2029]/gu, '\n').replace(/[\u1680\ufeff]/gu, ' ');
// Python reads on after a backslash at a line's end, but not in a comment, so both forms count (JB-613).
// Every rule asks about the same call, so the last answer is kept.
let lastCode = { code: null, starts: false };
const startsPrograms = (code) => {
  if (lastCode.code !== code) {
    const plain = plainCode(code);
    const starts = STARTS_PROGRAMS_RE.test(plain)
      || (plain.includes('\\\n') && STARTS_PROGRAMS_RE.test(plain.replace(/\\\n/gu, ' ')));
    lastCode = { code, starts };
  }
  return lastCode.starts;
};
// A rule of Jenny's own, never one the user typed: a share of another PC named anywhere, as where a redirect or an
// archive goes (`> \\host\share\x`, JB-666). In code each backslash may be written twice. Not `https://host/x`. The shell
// may fill in the host (`\\%H%\s`), and `file://host/share` names one too (JB-692).
const TO_A_SHARE = '\\\\';
const SHARE_RE = /(?:(?<![\w.:/\\])[/\\]{2,4}|(?<=[\w-]{2}:)\\{2,4}|(?<=\b[Ff][Ii][Ll][Ee]:)\/{2}(?:\/{2,3})?(?!localhost\/))(?:\?[/\\]+UNC|(?:[\w.$@-]|%\w{1,80}%|!\w{1,80}!|\$env:|\$\{[^\s{}]{1,80}\}|\$\([^\s()]{1,80}\))+)[/\\]+[\w$%!]/u;
// Another rule of Jenny's own: a build tool's publishing task, wherever it stands among the others (`gradle build
// :lib:publish`, `mvn install deploy`, JB-694). Publishing to this PC's own Maven folder sends nothing.
const A_BUILD_THAT_PUBLISHES = '\\publish';
const PUBLISHES_RE = /(?<![\w-])(?:gradlew?|mvn[wd]?|sbt)(?:\.(?:bat|cmd|exe))?["']?\s[^&|;\n]{0,400}?(?<![\w./\\=-])(?:[\w-]{0,60}:){0,8}(?:publish(?!\w{0,80}ToMavenLocal\b)\w*|uploadArchives|deploy|jib)(?![\w./\\-])/i;
// What a commit is to be called runs nothing, unless the shell fills something in.
const COMMITS_RE = /\bgit\b[^&|;\n"']{0,200}?\bcommit\b/;
const MESSAGE_RE = /(\s-[a-z]{0,8}m|\s--message)(?:=|\s{0,9})(?:"[^"$`]*"|'[^']*')/g;
const OWN_RULES = new Map([[TO_A_SHARE, SHARE_RE], [A_BUILD_THAT_PUBLISHES, PUBLISHES_RE]]);
const PART_ENDS = new Set(['&', '|', ';', '\n', '\r', '(', ')', '{', '}']);
// cmd.exe also splits at a vertical tab and a form feed, PowerShell at every Unicode space.
const BLANK = '[ \\t\\v\\f\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const BLANK_RE = new RegExp(BLANK, 'u');
const COMPUTED_CALL_RE = new RegExp(`&${BLANK}*\\(`, 'uy');
// PowerShell takes a typographic dash for a hyphen, in a command's name too.
const DASHES_RE = /[\u2013-\u2015]/gu;
// Something the shell fills in, so the word cannot be read: a variable, a wildcard, an escape, a redirect.
// PowerShell also reads curly quotes as quotes.
const OPAQUE_RE = /[$%^`*?[\]<>!\u2018-\u201e]/u;
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const POWERSHELL_VARIABLE_RE = /^\$[A-Za-z_][A-Za-z0-9_:]*$/u;
const EXECUTABLE_SUFFIX_RE = /\.(?:exe|cmd|bat|com|ps1)$/u;
const KEYWORDS = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time']);
// They run the rest of the line, or their input, as another command.
const LAUNCHERS = new Set(['.', 'builtin', 'busybox', 'call', 'chroot', 'command', 'conhost', 'doas', 'env', 'eval', 'exec', 'flock', 'forfiles', 'icm',
  'iex', 'invoke-expression', 'invoke-command', 'ionice', 'mshta', 'nice', 'nohup', 'parallel', 'pcalua', 'psexec', 'runas', 'rundll32', 'saps', 'schtasks', 'script',
  'setsid', 'source', 'ssh', 'start', 'start-job', 'start-process', 'stdbuf', 'su', 'sudo', 'systemd-run', 'taskset', 'timeout', 'trap', 'watch', 'wmic', 'wsl', 'xargs']);
// They give a program another name, which a later command may use.
const NAMERS = new Set(['alias', 'doskey', 'new-alias', 'nal', 'sal', 'set-alias']);
// Given its code on the command line, as `python -c "..."` is.
const CODE_RUNNER_RE = /^(?:python|pythonw|py|node|nodejs|deno|bun)[\d.]*$/u;
const OTHER_CODE_RUNNERS = new Set(['perl', 'php', 'ruby']);
// The option of a shell whose next word is a command line, where the shell is not the program itself.
const RUNS_TEXT_RE = /^(?:[-+][a-z]*c|-co[a-z]*|-e[a-z]*|\/[ck].*)$/u;
// Their value is a message: `git commit -m "fix; then push"`.
const MESSAGE_OPTION_RE = /^(?:-[a-z]*m|--(?:message|body|title|notes|subject|description))$/iu;
const SHELLS = new Set(['bash', 'cmd', 'csh', 'dash', 'fish', 'ksh', 'powershell', 'pwsh', 'sh', 'tcsh', 'zsh']);
// Between the words of a command line inside one word, and what may stand around each.
const INNER_SPLIT_RE = new RegExp(`(?:${BLANK}|[&|;\\n\\r(){}])+`, 'u');
const INNER_EDGE_RE = /^[!@"']+|(?<!["'])["']+$/gu;

// How far a `{` is followed to its `}`; a longer one is not read.
const MAX_BRACE_CHARS = 256;

// Bash writes `git {push,origin}` out as `git push origin` before it runs anything. The index of the `}` that ends such
// a list; -1 where the brace is only a brace, null when it goes on too long to tell.
function braceListEnd(text, start) {
  let depth = 0;
  let quote = '';
  let list = false;
  for (let index = start; index < text.length; index += 1) {
    if (index - start > MAX_BRACE_CHARS) return null;
    const character = text[index];
    if (quote) {
      if (character === quote) quote = '';
    } else if (character === '"' || character === '\'') quote = character;
    else if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (!depth) return list ? index : -1;
    } else if (PART_ENDS.has(character) || BLANK_RE.test(character)) return -1;
    else list ||= character === ',' || (character === '.' && text[index + 1] === '.');
  }
  return -1;
}

// Parts of a command line, each a list of { text, opaque } words; null when it cannot be split safely.
// `lines`: a script file, where cmd.exe ends a quote at the end of its line.
function splitCommand(command, lines = false) {
  // A stream joined to another (`2>&1`) is not a second command.
  const text = command.replace(/[0-9]?>&[0-9]/gu, ' ').replace(DASHES_RE, '-');
  const parts = [];
  let words = [];
  let word = null;
  let quote = '';
  let listEnd = -1;
  let loose = lines; // after a comment or here-document mark, a quote may be plain text
  const endWord = () => { if (word) words.push(word); word = null; };
  const endPart = () => { endWord(); if (words.length) parts.push(words); words = []; };
  const add = (character, opaque) => {
    word ||= { text: '', opaque: false };
    word.text += character;
    word.opaque ||= opaque;
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    const next = text[index + 1] || '';
    if (quote) {
      if (character === quote) { quote = ''; continue; }
      if (quote === '"') {
        // Runs another command inside the quotes, or a quote that some shells end here and some do not.
        if (character === '`' || (character === '$' && next === '(') || (character === '\\' && next === '"')
          || (loose && (character === '\n' || character === '\r'))) return null;
        add(character, character === '$' || character === '%');
      } else {
        // cmd.exe does not know single quotes: there, this would end the part, or begin or end a quote, which
        // moves every later one (JB-474).
        if (PART_ENDS.has(character) || character === '"') return null;
        add(character, character === '%');
      }
    } else if ((character === '\\' || character === '^') && /["'\r\n]/u.test(next)) {
      return null; // an escaped quote, or a command that goes on in the next line
    } else if (!word && character === '@' && (next === '"' || next === '\'')) {
      return null; // a PowerShell here-string
    } else if (character === '"' || character === '\'') {
      quote = character;
      word ||= { text: '', opaque: false };
    } else if (character === '`' || (character === '$' && next === '(') || ((character === '<' || character === '>') && next === '(')) {
      return null;
    } else if (index <= listEnd) {
      add(character, true);
    } else if (character === '{' && (listEnd = braceListEnd(text, index)) !== -1) {
      if (listEnd === null) return null;
      add(character, true);
    } else if (PART_ENDS.has(character)) {
      endPart();
      COMPUTED_CALL_RE.lastIndex = index;
      // PowerShell runs what `& (...)` works out to, whatever its pieces spell.
      if (character === '&' && text[index - 1] !== '&' && COMPUTED_CALL_RE.test(text)) parts.push([{ text: '&(', opaque: true }]);
    } else if (BLANK_RE.test(character)) {
      endWord();
    } else {
      loose ||= (character === '#' && !word) || (character === '<' && next === '<');
      add(character, OPAQUE_RE.test(character));
    }
  }
  if (quote) return null;
  endPart();
  return parts;
}

// The words from the program on: assignments and shell keywords before it are skipped.
function fromProgram(words) {
  let start = 0;
  while (start < words.length) {
    const { text } = words[start];
    if (KEYWORDS.has(text.toLowerCase()) || ASSIGNMENT_RE.test(text)) start += 1;
    else if (/^\$[A-Za-z_][A-Za-z0-9_:]*=/u.test(text)) start += 1;
    else if (POWERSHELL_VARIABLE_RE.test(text) && words[start + 1]?.text === '=') start += 2;
    else break;
  }
  return words.slice(start);
}

// A program may be written with its folder; in a POSIX shell a backslash is dropped instead. cmd.exe
// takes a leading `@`, and an option right after a command of its own (`del/q`). The last name is both at
// once, `/bin/r\m` (JB-427). Keep the first one first.
function programNames(text) {
  const lower = text.toLowerCase().replace(/^@+/u, '');
  const plain = lower.replaceAll('\\', '');
  const names = [lower.split(/[\\/]/u).pop(), plain, lower.split(/[/,;=]/u)[0], plain.split('/').pop()];
  return names.map((name) => name.replace(EXECUTABLE_SUFFIX_RE, ''));
}

// cmd.exe ends a word at these as well, so in `if exist x,git push` a program starts inside one.
const lastPiece = (text) => (/[,;=]/u.test(text) ? programNames(text.split(/[,;=]/u).pop())[0] : '');

// The start of a command line written inside one word, as its words and the names of its program.
function innerLine(text) {
  const words = text.split(INNER_SPLIT_RE).map((word) => word.replace(INNER_EDGE_RE, '')).filter(Boolean);
  return { names: programNames(words[0] || ''), words: words.map((word) => word.toLowerCase().replaceAll('\\', '')) };
}

// What follows the first `=` of a word: a variable's or an option's value.
const valueOf = (text) => (text.includes('=') ? text.slice(text.indexOf('=') + 1) : '');

const VALUE_ENDS_RE = /[&|;\n\r(){}]+/u;

// The command lines the words of a part may hold: each part of a value and of a quoted word. A message is read from its
// start only.
function innerLines(allWords) {
  return allWords.flatMap(({ text }, at) => {
    const message = at > 0 && MESSAGE_OPTION_RE.test(allWords[at - 1].text);
    const quoted = !INNER_SPLIT_RE.test(text) ? [] : message ? [text] : text.split(VALUE_ENDS_RE);
    return [...valueOf(text).split(VALUE_ENDS_RE), ...quoted].filter((line) => line.trim()).map(innerLine);
  });
}

// Code on the command line that starts a program, or in a language whose code is not looked into.
function runsCode(words) {
  const given = (names) => names.some((name) => CODE_RUNNER_RE.test(name)) && words.some((word) => word.several && startsPrograms(word.plain));
  return words.some(({ names }) => given(names) || (names.some((name) => OTHER_CODE_RUNNERS.has(name)) && words.some((word) => word.several)));
}

// What is written of a word before the shell fills something in.
const leadOf = (text) => text.slice(0, text.search(/[$%^`*?[\]<>!{&\u2018-\u201e]/u)).toLowerCase().replaceAll('\\', '');

// The options typed straight after the program (`rd/s`), as words of their own.
function gluedOptions(text) {
  const at = text.indexOf('/');
  return at > 0 && !/[\\:]/u.test(text) ? [{ plain: text.slice(at).toLowerCase(), first: '/', opaque: false, value: [] }] : [];
}

// The words of a part from the program on, each with the names it has as a program.
function readPart(allWords) {
  const words = fromProgram(allWords).map(({ text, opaque }) => ({
    opaque, lead: opaque ? leadOf(text) : '', first: text[0] || '', plain: text.toLowerCase().replaceAll('\\', ''), names: programNames(text),
    tail: lastPiece(text), glued: gluedOptions(text), several: INNER_SPLIT_RE.test(text), value: innerLine(valueOf(text)).words,
  }));
  return { words, inner: innerLines(allWords), code: runsCode(words) };
}

const isOption = (word) => word.first === '-' || word.first === '/' || word.first === '+';

const isShell = (names) => names.some((name) => SHELLS.has(name));

// A shell given an option, or text in place of a script file's name, runs that text.
function givenText(word) {
  return Boolean(word) && (word.opaque || word.several || isOption(word));
}

// The same for a shell named further along, where the word is more often a folder or a search (`go test ./cmd -v`).
function givenTextLater(words, at) {
  const next = words[at + 1];
  if (!next) return false;
  if (!isOption(next)) return next.several || /[$%]/u.test(next.plain);
  for (let index = at + 1; index < words.length && isOption(words[index]); index += 1) {
    if (RUNS_TEXT_RE.test(words[index].plain)) return true;
  }
  return false;
}

// Whether a word the shell fills in may turn out to be `wanted`: what is written of it must fit. `40%` in a message and
// `--format=%h` cannot be `--force`; `$X`, `pu*` and `-r$X` may be.
function mayBe({ opaque, lead }, wanted) {
  return opaque && (wanted.startsWith(lead) || (/^(?:-[a-z0-9]*|\/[a-z])$/u.test(lead) && lead[0] === wanted[0] && !wanted.startsWith('--')));
}

// Whether `words` hold one word of the rule, wherever and however it is written: `-fr` and `--recursive --force` for
// `-rf`, `/q/s` for `/s`.
function holds(words, wanted) {
  if (words.some((word) => mayBe(word, wanted) || word.plain === wanted || word.value.includes(wanted))) return true;
  if (/^\/[a-z]$/u.test(wanted)) return words.some(({ plain, first }) => first === '/' && plain.split('/').includes(wanted[1]));
  if (!/^--?[^-]/u.test(wanted)) return false;
  const options = words.filter(({ first }) => first === '-').map(({ plain }) => plain);
  // An option may be cut short (`--forc`, `-Rec`) or carry its value.
  if (options.some((option) => option.startsWith(`${wanted}=`) || (wanted.length > 3 && /^--?[^-]/u.test(option) && wanted.startsWith(option)))) return true;
  return !wanted.startsWith('--') && [...wanted.slice(1)].every((letter) => options.some((option) => (option.startsWith('--') ? option[2] === letter : option.includes(letter))));
}

// The words after the one at `at` against the rule's words after its program.
function restMatches(words, at, rest) {
  let index = 0;
  while (index < rest.length && at + index + 1 < words.length && !words[at + index + 1].opaque
    && words[at + index + 1].plain === rest[index]) index += 1;
  if (index === rest.length) return 'match';
  const left = [...words[at].glued, ...words.slice(at + index + 1)];
  if (!left.length) return 'no';
  if (mayBe(left[0], rest[index])) return 'unclear';
  // `git -C folder push`: an option before the rest of the rule may hide it, and an option of the rule may stand anywhere.
  return (isOption(left[0]) || isOption({ first: rest[index][0] })) && rest.slice(index).every((wanted) => holds(left, wanted)) ? 'unclear' : 'no';
}

// A command line inside a word: a shell given text, or the rule's own command.
function innerNames({ names, words }, program, rest) {
  if (isShell(names) && /^[-/+<]/u.test(words[1] || '')) return true;
  return names.includes(program) && restMatches(words.map((plain) => ({ plain, first: plain[0] || '', opaque: false, value: [], glued: [] })), 0, rest) !== 'no';
}

// `git config alias.p push` and `Set-Alias g git`: a later command would run the program under another name. Reading an
// alias, or one for another git command, is not that.
function renames(words, program, rest) {
  const names = (word, name) => word.names.includes(name) || word.tail === name;
  if (words[0].names.some((name) => NAMERS.has(name))) return words.some((word) => names(word, program));
  const alias = words.findIndex(({ plain }) => plain.startsWith('alias.'));
  if (alias < 0 || !words.some((word) => word.names.includes('git')) || !words.some(({ plain }) => plain === 'config')) return false;
  const given = words.slice(alias + 1);
  return given.some((word) => word.opaque || word.first === '!'
    || (program === 'git' && (!rest.length || word.plain.split(INNER_SPLIT_RE).some((part) => rest.includes(part)))));
}

function partMatches({ words, inner, code }, [program, ...rest]) {
  const held = code || inner.some((line) => innerNames(line, program, rest)) ? 'unclear' : 'no';
  if (!words.length) return held;
  if (words[0].opaque) return 'unclear';
  const { names } = words[0];
  if (names.includes(program)) {
    const answer = restMatches(words, 0, rest);
    if (answer !== 'no') return answer;
  }
  if (words.some((word, at) => at > 0 && !word.opaque && (word.names.includes(program) || word.tail === program) && restMatches(words, at, rest) !== 'no')) return 'unclear';
  if (names.some((name) => LAUNCHERS.has(name)) || renames(words, program, rest)) return 'unclear';
  // A shell given a script file runs a script; with nothing it runs what it reads. Anywhere, as `find -exec sh -c` does.
  if (isShell(names) && words.length === 1) return 'unclear';
  return words.some((word, at) => !word.opaque && isShell(word.names) && (at ? givenTextLater(words, at) : givenText(words[1]))) ? 'unclear' : held;
}

/**
 * The stored form of a typed rule: its words in lower case, one space apart.
 * @returns {{state: 'ok', start: string} | {state: 'empty'|'joined'|'unreadable'|'too_long'}}
 */
function normalizeCommandStart(typed) {
  const text = typeof typed === 'string' ? typed.trim() : '';
  if (!text) return { state: 'empty' };
  if (text.length > MAX_RULE_CHARS) return { state: 'too_long' };
  const parts = splitCommand(text);
  if (parts && parts.length > 1) return { state: 'joined' };
  const words = parts?.[0];
  if (!words || words.some((word) => word.opaque || !word.text || /[\s"'\p{Cc}]/u.test(word.text)) || fromProgram(words).length !== words.length) {
    return { state: 'unreadable' };
  }
  const start = [programNames(words[0].text)[0], ...words.slice(1).map((word) => word.text.toLowerCase())].join(' ');
  return start.trim() === start && start ? { state: 'ok', start } : { state: 'unreadable' };
}

function isCanonicalCommandStart(value) {
  const normalized = normalizeCommandStart(value);
  return normalized.state === 'ok' && normalized.start === value;
}

// Every rule of a project asks about the same command, so the last one read is kept.
let lastRead = { key: '', parts: null };

// The parts of a command as `partMatches` takes them; null when it cannot be read.
function readCommand(command, lines) {
  const key = `${lines ? 1 : 0}${command}`;
  if (lastRead.key !== key) {
    const parts = splitCommand(command, lines);
    const small = parts && parts.length <= MAX_PARTS && parts.reduce((sum, words) => sum + words.length, 0) <= MAX_WORDS;
    lastRead = { key, parts: small ? parts.map(readPart) : null };
  }
  return lastRead.parts;
}

/** @returns {'match'|'unclear'|'no'} */
function matchCommandStart(command, start, { lines = false } = {}) {
  if (typeof command !== 'string' || !command.trim()) return 'no';
  if (OWN_RULES.has(start)) return OWN_RULES.get(start).test(COMMITS_RE.test(command) ? command.replace(MESSAGE_RE, '$1 ') : command) ? 'match' : 'no';
  // A rule that cannot be read is a restriction whose reach is unknown.
  if (command.length > MAX_COMMAND_CHARS || !isCanonicalCommandStart(start)) return 'unclear';
  const parts = readCommand(command, lines);
  if (!parts) return 'unclear';
  const ruleWords = start.split(' ').map((word, at) => (at ? word.replaceAll('\\', '') : word));
  let answer = 'no';
  for (const words of parts) {
    const part = partMatches(words, ruleWords);
    if (part === 'match') return 'match';
    if (part === 'unclear') answer = 'unclear';
  }
  return answer;
}

/** What a rule says about one call of a command tool. */
function matchCommandCall(toolName, args, start) {
  const code = toolName === 'python_execute' ? args.code
    : toolName === 'run_temp_script' && OTHER_SCRIPT_LANGUAGES.has(args.language) ? args.script : null;
  if (code !== null && start === TO_A_SHARE) return matchCommandStart(code, start);
  if (code !== null) return typeof code === 'string' && startsPrograms(code) ? 'unclear' : 'no';
  return toolName === 'run_temp_script' ? matchCommandStart(args.script, start, { lines: true }) : matchCommandStart(args.command, start);
}

module.exports = { A_BUILD_THAT_PUBLISHES, COMMAND_TOOLS, TO_A_SHARE, isCanonicalCommandStart, matchCommandCall, matchCommandStart, normalizeCommandStart };
