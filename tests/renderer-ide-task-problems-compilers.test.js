'use strict';

// new-test-file: a new surface (renderer-ide-task-problems-compilers.js) with its own fixture files.
/* Row 224 slice B4: compiler problem matchers (gcc/clang, MSVC cl and link, rustc/cargo human
 * format, CMake) composed into the Run view's line parser. Fixtures under
 * tests/fixtures/task-problems/ hold hand-written output in the compilers' own formats. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const taskProblems = require('../renderer/features/renderer-ide-task-problems');
const compilers = require('../renderer/features/renderer-ide-task-problems-compilers');

const POSIX = { rootPath: '/home/dev/proj' };
const WIN = { rootPath: 'C:/ws' };

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', 'task-problems', name), 'utf8').split('\n');
}

// [path, line, column, severity, source, code, message]
function rows(found) {
  return found.map((p) => [p.path, p.line, p.column, p.severity, p.source, p.code, p.message]);
}

test('gcc 13: errors, warnings and flags; notes attach to their own diagnostic, three at most', () => {
  const found = taskProblems.parseLines(fixture('gcc13-posix.txt'), POSIX);
  assert.deepEqual(rows(found), [
    ['include/util.h', 14, 5, 'warning', 'gcc', '-Wdeprecated-declarations', "'old_api' is deprecated: use new_api\nnote: declared here"],
    ['src/main.c', 9, 12, 'error', 'gcc', '',
      "'count' undeclared (first use in this function)\nnote: each undeclared identifier is reported only once for each function it appears in\nnote: second note\nnote: third note"],
    ['src/main.c', 12, 1, 'warning', 'gcc', '', 'old style diagnostic without a column\nnote: the old style warning keeps this note'],
    ['src/ok.c', 3, 3, 'error', 'gcc', '', 'first of two in a row'],
    ['src/ok.c', 4, 3, 'error', 'gcc', '', 'second of two in a row'],
    ['src/gen.c', 5, 9, 'error', 'gcc', '', 'gen.h: No such file or directory'],
    ['src/main.c', 15, 1, 'error', 'ld', '', "undefined reference to `helper'"],
  ]);
});

test('gcc: Windows paths in both separators resolve against the root; other drives and escapes do not', () => {
  const found = taskProblems.parseLines(fixture('gcc13-mingw.txt'), WIN);
  assert.deepEqual(rows(found), [
    ['src/win.c', 21, 7, 'warning', 'gcc', '-Wunused-variable', "unused variable 'tmp'"],
    ['src/win.c', 30, 3, 'error', 'gcc', '', "expected ';' before '}' token"],
  ]);
});

test('clang 17: fatal error, flags, a note under its error, and the "N errors generated" summary', () => {
  const found = taskProblems.parseLines(fixture('clang17-posix.txt'), POSIX);
  assert.deepEqual(rows(found), [
    ['src/app.cpp', 4, 10, 'error', 'gcc', '', "'missing.h' file not found"],
    ['src/util.cpp', 21, 9, 'warning', 'gcc', '-Wunused-variable', "unused variable 'tmp'"],
    ['src/util.cpp', 30, 5, 'error', 'gcc', '',
      "no matching function for call to 'f'\nnote: candidate function not viable: no known conversion from 'const char[2]' to 'int' for 1st argument"],
    ['src/util.cpp', 35, 12, 'warning', 'gcc', '-Wformat', "format specifies type 'int' but the argument has type 'long'"],
    ['include/macros.h', 8, 9, 'error', 'gcc', '', "expanded macro is wrong\nnote: expanded from macro 'WRAP'"],
  ]);
});

test('MSVC cl and link: codes, the optional column, the space before the colon; no-file lines give nothing', () => {
  const found = taskProblems.parseLines(fixture('msvc19-cl.txt'), WIN);
  assert.deepEqual(rows(found), [
    ['src/main.cpp', 12, 5, 'error', 'msvc', 'C2065', "'x': undeclared identifier"],
    ['src/main.cpp', 20, 1, 'warning', 'msvc', 'C4996', "'strcpy': This function or variable may be unsafe. Consider using strcpy_s instead."],
    ['src/util.cpp', 7, 1, 'error', 'msvc', 'C1083', "Cannot open include file: 'nope.h': No such file or directory"],
  ]);
});

test('MSVC under msbuild: the n> prefix and the trailing [project file] go; a bracket that is not a project stays', () => {
  const found = taskProblems.parseLines(fixture('msvc19-msbuild.txt'), WIN);
  assert.deepEqual(rows(found), [
    ['src/main.cpp', 12, 5, 'error', 'msvc', 'C2065', "'x': undeclared identifier"],
    ['src/main.cpp', 20, 1, 'warning', 'msvc', 'C4244', "'argument': conversion from 'double' to 'int', possible loss of data"],
    ['src/lib.cpp', 4, 1, 'error', 'msvc', 'C2143', 'syntax error'],
    ['src/keep.cpp', 9, 1, 'warning', 'msvc', 'C4101', "'i': unreferenced local variable [not a project]"],
    ['build/app.vcxproj', 120, 5, 'error', 'msvc', 'MSB3073', 'the command exited with code 1.'],
  ]);
});

test('MSVC: an absolute path with spaces resolves inside a root that has spaces', () => {
  const found = taskProblems.parseLines(fixture('msvc19-spaced-root.txt'), { rootPath: 'C:\\Users\\Jo Smith\\proj' });
  assert.deepEqual(rows(found).map((r) => r.slice(0, 3).concat(r[5])), [
    ['src/a.cpp', 3, 9, 'C2059'],
    ['src/b.cpp', 8, 1, 'C4189'],
  ]);
});

test('rustc human format: the problem lands on the arrow line with the header\'s severity, code and message', () => {
  const found = taskProblems.parseLines(fixture('rustc-human.txt'), POSIX);
  assert.deepEqual(rows(found), [
    ['src/main.rs', 4, 18, 'error', 'rustc', 'E0308', 'mismatched types'],
    ['crates/core/src/lib.rs', 10, 9, 'warning', 'rustc', '', 'unused variable: `y`'],
    ['src/lib.rs', 20, 5, 'error', 'rustc', 'E0382', 'borrow of moved value: `s`'],
  ]);
  const windows = taskProblems.parseLines(fixture('rustc-windows.txt'), WIN);
  assert.deepEqual(rows(windows), [
    ['src/main.rs', 7, 9, 'error', 'rustc', 'E0599', 'no method named `foo` found for struct `Bar` in the current scope'],
    ['src/fmt.rs', 1, 5, 'warning', 'rustc', '', 'unused import: `std::fmt`'],
  ]);
});

test('rustc: headers with no arrow give nothing, and an arrow more than three lines on is not theirs', () => {
  assert.deepEqual(taskProblems.parseLines([
    'error: could not compile `demo` (bin "demo") due to 1 previous error',
    'warning: `demo` (lib) generated 2 warnings',
    'error: aborting due to 1 previous error',
  ], POSIX), []);
  const near = taskProblems.parseLines(['error: near', 'filler', 'filler', ' --> src/a.rs:1:1'], POSIX);
  assert.deepEqual(rows(near).map((r) => r[0]), ['src/a.rs'], 'the arrow is the third line after its header');
  const far = taskProblems.parseLines(['error: far', 'filler', 'filler', 'filler', ' --> src/a.rs:1:1'], POSIX);
  assert.deepEqual(far, []);
  const twice = taskProblems.parseLines(['error: once', ' --> src/a.rs:1:1', ' --> src/b.rs:2:2'], POSIX);
  assert.equal(twice.length, 1, 'an arrow uses its header up');
});

test('CMake: the message is the first indented line under the header; no message or an outside file gives nothing', () => {
  const found = taskProblems.parseLines(fixture('cmake-3.txt'), POSIX);
  assert.deepEqual(rows(found), [
    ['CMakeLists.txt', 12, 1, 'error', 'cmake', '', 'add_subdirectory given source "missing" which is not an existing directory.'],
    ['cmake/Deps.cmake', 7, 1, 'warning', 'cmake', '', 'Optional dependency foo not found.'],
    ['CMakeLists.txt', 1, 1, 'warning', 'cmake', '', 'Compatibility with CMake < 3.5 will be removed from a future version of'],
    ['CMakeLists.txt', 40, 1, 'warning', 'cmake', '', 'Policy CMP0001 is not set.'],
  ]);
  const windows = taskProblems.parseLines(fixture('cmake-3.txt'), WIN);
  assert.ok(rows(windows).some((r) => r[0] === 'windows.cmake' && r[6] === 'absolute path in the root'), 'an absolute Windows path inside the root');
});

test('existing matchers keep their results on tsc, eslint, pytest, Python and node output', () => {
  assert.deepEqual(rows(taskProblems.parseLines(fixture('existing-matchers.txt'), POSIX)), [
    ['src/b.ts', 3, 9, 'error', 'tsc', 'TS2304', "Cannot find name 'foo'."],
    ['src/c.ts', 7, 1, 'warning', 'tsc', 'TS6133', "'x' is declared but never used."],
    ['src/app.js', 3, 10, 'error', 'eslint', 'no-unused-vars', "'unused' is defined but never used"],
    ['src/app.js', 12, 1, 'warning', 'eslint', 'no-console', 'Unexpected console statement'],
    ['tests/test_math.py', 8, 1, 'error', 'pytest', '', 'AssertionError: assert 2 == 3'],
    ['app/jobs.py', 7, 1, 'error', 'python', '', 'ValueError: bad input'],
    ['src/server.js', 42, 13, 'error', 'node', '', 'TypeError: boom'],
  ]);
  // The compiler fixtures leave no tsc/eslint/pytest/python/node problems behind either.
  const sources = new Set();
  for (const name of ['gcc13-posix.txt', 'clang17-posix.txt', 'rustc-human.txt', 'cmake-3.txt']) {
    for (const p of taskProblems.parseLines(fixture(name), POSIX)) sources.add(p.source);
  }
  assert.deepEqual([...sources].sort(), ['cmake', 'gcc', 'ld', 'rustc']);
});

test('state: reset() drops the held gcc diagnostic, rust header and CMake header; flush() releases the gcc one', () => {
  const make = () => compilers.createCompilerMatchers({
    resolve: (p, line, col) => ({ path: p, line, col }),
    problem: (link, severity, message, source, code) => ({ path: link.path, line: link.line, severity, message, source, code: code || '' }),
  });

  const gcc = make();
  assert.deepEqual(gcc.match('a.c:1:1: error: first'), null);
  gcc.reset();
  assert.equal(gcc.match('a.c:2:1: note: orphan after a reset'), null);
  assert.equal(gcc.flush(), null, 'nothing was carried over the reset');

  const held = make();
  held.match('a.c:1:1: error: first');
  held.match('a.c:1:1: note: kept');
  assert.deepEqual(held.flush().map((p) => p.message), ['first\nnote: kept']);
  assert.equal(held.flush(), null);

  const rust = make();
  rust.match('error[E0308]: mismatched');
  rust.reset();
  assert.equal(rust.match(' --> src/a.rs:1:1'), null, 'the arrow of a reset header is nobody\'s');

  const cmake = make();
  cmake.match('CMake Error at CMakeLists.txt:3 (project):');
  cmake.reset();
  assert.equal(cmake.match('  message after a reset'), null);

  const closed = make();
  closed.match('a.c:1:1: warning: w');
  const released = closed.match('b.c:2:2: error: next');
  assert.deepEqual(released.map((p) => p.message), ['w'], 'a new diagnostic releases the held one');
  assert.deepEqual(closed.match('plain line').map((p) => p.message), ['next']);
});

test('a line over 4096 characters is ignored; a long valid line under it still matches', () => {
  const pad = (n) => 'x'.repeat(n);
  assert.deepEqual(taskProblems.parseLines(['src/a.c:1:1: error: ' + pad(4200)], POSIX), []);
  const ok = 'src/a.c:1:1: error: ' + pad(3000);
  assert.equal(taskProblems.parseLines([ok], POSIX)[0].message.length, 2000, 'the message is clipped by problem()');
});

test('compiler matchers are linear: hostile 4000-character lines parse in under 50 ms per matcher', () => {
  const shapes = {
    gcc: [
      'a.c' + ':1'.repeat(1998),
      'a.c:' + '1'.repeat(3990),
      'a.c:1:1: error: ' + 'x'.repeat(3980),
      'src/a.c:1:1: warning: ' + ' ['.repeat(1980),
      'a: '.repeat(1300) + ':1: note: ',
      'src/a.c:1: undefined reference to ' + 'x'.repeat(3900),
      ' ' + 'a.c:1:1: note: '.repeat(260),
    ],
    msvc: [
      'a.cpp' + '(1,'.repeat(1300),
      '1>'.repeat(1990),
      'a.cpp(1) : error C1: ' + ' ['.repeat(1980),
      ' '.repeat(3990) + 'a.cpp(1): error C1: x',
      'a.cpp(' + '1'.repeat(3980) + ')',
      '(' + 'a.cpp('.repeat(650),
    ],
    rust: [
      ' --> ' + ':1'.repeat(1990),
      ' '.repeat(4000),
      'error[E1]: ' + 'x'.repeat(3980),
      ' --> ' + 'a'.repeat(3990),
      'error[' + 'E'.repeat(3980),
      ' --> a' + ':1'.repeat(1000) + ':',
    ],
    cmake: [
      'CMake Error at ' + ':1'.repeat(1990),
      'CMake Error at ' + 'a'.repeat(3980),
      'CMake Warning at x:1 (' + 'a'.repeat(3970),
      'CMake Error at x:1 ' + '('.repeat(1990),
      ' '.repeat(3990) + 'x',
    ],
  };
  for (const [name, list] of Object.entries(shapes)) {
    const lines = [];
    for (let i = 0; i < 60; i += 1) {
      lines.push(name === 'rust' ? 'error[E0308]: mismatched types' : name === 'cmake' ? 'CMake Error at CMakeLists.txt:1 (project):' : 'src/a.c:1:1: error: seed');
      lines.push(list[i % list.length].slice(0, 4000));
    }
    taskProblems.parseLines(lines, POSIX); // warm up the regex engine
    const started = process.hrtime.bigint();
    taskProblems.parseLines(lines, POSIX);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 50, `${name}: parsed in ${ms.toFixed(1)} ms`);
  }
});

test('output text becomes marker text only: markup in a message stays a plain string', () => {
  const [found] = taskProblems.parseLines(['src/a.c:1:1: error: <img src=x onerror=alert(1)>'], POSIX);
  assert.equal(found.message, '<img src=x onerror=alert(1)>');
});
