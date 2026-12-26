const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeString,
  normalizeId,
  stripInlineMarkdownLabel,
} = require('../shared/string-utils');

test('normalizeString coerces null and undefined to empty string', () => {
  assert.equal(normalizeString(null), '');
  assert.equal(normalizeString(undefined), '');
  assert.equal(normalizeString(''), '');
});

test('normalizeString trims whitespace', () => {
  assert.equal(normalizeString('  hello  '), 'hello');
  assert.equal(normalizeString('\thello\n'), 'hello');
});

test('normalizeString treats falsy values as empty string', () => {
  assert.equal(normalizeString(0), '');
  assert.equal(normalizeString(false), '');
  assert.equal(normalizeString(42), '42');
  assert.equal(normalizeString('hello'), 'hello');
});

test('normalizeId behaves identically to normalizeString', () => {
  assert.equal(normalizeId(null), '');
  assert.equal(normalizeId('  abc-123  '), 'abc-123');
  assert.equal(normalizeId(0), '');
});

test('stripInlineMarkdownLabel unwraps paired emphasis, code, links and block markers', () => {
  assert.equal(stripInlineMarkdownLabel('**Testing local file URL access**'), 'Testing local file URL access');
  assert.equal(stripInlineMarkdownLabel('### **Checking config**'), 'Checking config');
  assert.equal(stripInlineMarkdownLabel('__Whole label__'), 'Whole label');
  assert.equal(stripInlineMarkdownLabel('reviewing `git status` output'), 'reviewing git status output');
  assert.equal(stripInlineMarkdownLabel('- Ship the **release** notes'), 'Ship the release notes');
  assert.equal(stripInlineMarkdownLabel('2. Follow up with [the vendor](https://x.test)'), 'Follow up with the vendor');
  assert.equal(stripInlineMarkdownLabel('> quoted title'), 'quoted title');
  assert.equal(stripInlineMarkdownLabel('collapse   runs\nof   whitespace'), 'collapse runs of whitespace');
});

test('stripInlineMarkdownLabel preserves identifiers and unpaired markers', () => {
  assert.equal(stripInlineMarkdownLabel('Checking __init__.py imports'), 'Checking __init__.py imports');
  assert.equal(stripInlineMarkdownLabel('inspect **kwargs handling'), 'inspect **kwargs handling');
  assert.equal(stripInlineMarkdownLabel('Verify snake_case and *partial'), 'Verify snake_case and *partial');
  assert.equal(stripInlineMarkdownLabel('rename my_var to your_var'), 'rename my_var to your_var');
  assert.equal(stripInlineMarkdownLabel('Fix _leading underscore ids'), 'Fix _leading underscore ids');
});

test('stripInlineMarkdownLabel coerces empty and non-string inputs', () => {
  assert.equal(stripInlineMarkdownLabel(''), '');
  assert.equal(stripInlineMarkdownLabel(null), '');
  assert.equal(stripInlineMarkdownLabel(undefined), '');
  assert.equal(stripInlineMarkdownLabel(0), '0');
});

test('stripInlineMarkdownLabel unwraps whole-label single emphasis and parenthesized links', () => {
  assert.equal(stripInlineMarkdownLabel('*Ship the release*'), 'Ship the release');
  assert.equal(stripInlineMarkdownLabel('_Ship the release_'), 'Ship the release');
  assert.equal(stripInlineMarkdownLabel('***Urgent***'), 'Urgent');
  assert.equal(
    stripInlineMarkdownLabel('[Array](https://en.wikipedia.org/wiki/Array_(data_structure))'),
    'Array'
  );
  // Interior single markers still survive — whole-label only.
  assert.equal(stripInlineMarkdownLabel('compare *args and **kwargs'), 'compare *args and **kwargs');
  assert.equal(stripInlineMarkdownLabel('Fix _leading underscore ids'), 'Fix _leading underscore ids');
});

test('isPrimarySession and isPrimarySessionId match only the primary role', () => {
  const { isPrimarySession, isPrimarySessionId } = require('../shared/string-utils');
  assert.equal(isPrimarySession({ id: 'a', session_role: 'primary' }), true);
  assert.equal(isPrimarySession({ id: 'a', session_role: 'worker' }), false);
  assert.equal(isPrimarySession(null), false);
  assert.equal(isPrimarySession('primary'), false);
  const sessions = [null, { id: 'a' }, { id: 'b', session_role: 'primary' }];
  assert.equal(isPrimarySessionId(sessions, 'b'), true);
  assert.equal(isPrimarySessionId(sessions, 'a'), false);
  assert.equal(isPrimarySessionId(sessions, ''), false);
  assert.equal(isPrimarySessionId(null, 'b'), false);
});

test('digest quiet hours normalize to "HH:MM" on the half hour, else the default (row 86)', () => {
  const { normalizeDigestQuietStart, normalizeDigestQuietEnd, DIGEST_QUIET_DEFAULTS } = require('../shared/string-utils');
  assert.deepEqual({ ...DIGEST_QUIET_DEFAULTS }, { digestQuietStart: '22:00', digestQuietEnd: '07:00' });
  for (const value of ['00:00', '00:30', '07:00', '12:30', '23:30']) {
    assert.equal(normalizeDigestQuietStart(value), value);
    assert.equal(normalizeDigestQuietEnd(value), value);
  }
  for (const value of ['24:00', '23:45', '7:00', '07:15', ' 07:00', '07:00 ', '0700', '', null, undefined, 700, {}, ['07:00']]) {
    assert.equal(normalizeDigestQuietStart(value), '22:00', String(value));
    assert.equal(normalizeDigestQuietEnd(value), '07:00', String(value));
  }
});

test('deriveSessionTitleFromMessage strips leading @Jenny mentions before greeting removal (C2)', () => {
  const { deriveSessionTitleFromMessage } = require('../shared/string-utils');
  assert.equal(
    deriveSessionTitleFromMessage('@Jenny Hi jenny, could you help me set this project up?'),
    'could you help me set this project up?'
  );
  assert.equal(deriveSessionTitleFromMessage('<@jenny>: fix the build'), 'fix the build');
  assert.equal(deriveSessionTitleFromMessage('@Jenny'), '@Jenny');
  assert.equal(deriveSessionTitleFromMessage('@Jennyfer said hi'), '@Jennyfer said hi');
  assert.equal(deriveSessionTitleFromMessage('Ask @Jenny to review the diff'), 'Ask @Jenny to review the diff');
});

test('clearHtml empties an element and tolerates a missing one', () => {
  const { clearHtml } = require('../shared/string-utils');
  let cleared = 0;
  clearHtml({ replaceChildren() { cleared += 1; } });
  assert.equal(cleared, 1);
  const legacy = { textContent: 'x' };
  clearHtml(legacy);
  assert.equal(legacy.textContent, '');
  assert.doesNotThrow(() => clearHtml(null));
});

test('setStaticHtml writes a string and refuses anything else', () => {
  const { setStaticHtml } = require('../shared/string-utils');
  const element = { innerHTML: '' };
  setStaticHtml(element, '<p>Fixed</p>');
  assert.equal(element.innerHTML, '<p>Fixed</p>');
  assert.throws(() => setStaticHtml(element, { toString: () => '<img>' }), TypeError);
});

test('setSanitizedHtml writes the purifier output and fails closed without one', () => {
  const { setSanitizedHtml } = require('../shared/string-utils');
  const seen = [];
  const purifier = {
    sanitize(source, config) {
      seen.push(config);
      return source.replace(/<script>.*<\/script>/, '');
    },
  };
  const element = { innerHTML: '', textContent: '' };
  setSanitizedHtml(element, '<b>ok</b><script>x</script>', { purifier, config: { ALLOWED_TAGS: ['b'] } });
  assert.equal(element.innerHTML, '<b>ok</b>');
  assert.deepEqual(seen[0].ALLOWED_TAGS, ['b']);
  assert.equal(seen[0].RETURN_DOM, false);

  const bare = { innerHTML: '', textContent: '' };
  const savedPurify = globalThis.DOMPurify;
  delete globalThis.DOMPurify;
  try {
    setSanitizedHtml(bare, '<img src=x onerror=alert(1)>');
  } finally {
    if (savedPurify !== undefined) globalThis.DOMPurify = savedPurify;
  }
  assert.equal(bare.innerHTML, '');
  assert.equal(bare.textContent, '<img src=x onerror=alert(1)>');
});
