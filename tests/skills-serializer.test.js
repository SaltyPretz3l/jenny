'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFrontmatter, splitFrontmatter } = require('../services/skills/skills-frontmatter');
const {
  MAX_SKILL_METADATA_BYTES,
  serializeSkillMarkdown,
  slugifySkillCommand,
  validateSkillDraft,
} = require('../services/skills/skills-serializer');

test('slugifySkillCommand normalizes spaces, punctuation, and leading digits', () => {
  assert.equal(slugifySkillCommand('CSS Narrow-Width Gate Check!'), 'css-narrow-width-gate-check');
  assert.equal(slugifySkillCommand('240px_sidebar_fix'), 'skill-240px-sidebar-fix');
  assert.equal(slugifySkillCommand('   '), '');
  assert.ok(slugifySkillCommand('a'.repeat(50)).length <= 32);
});

test('serializeSkillMarkdown writes autoIndex: false by default and round-trips YAML special chars', () => {
  const md = serializeSkillMarkdown({
    name: 'Check: "narrow" #layout',
    command: 'narrow-check',
    description: 'Verify: quotes "here", backslash \\, and #hash',
    autoIndex: false,
    allowedTools: ['read_file', 'run_command', 'bad tool name!'],
    instructions: '## Steps\n1. Inspect layout.\n2. Run tests.',
  });
  assert.match(md, /autoIndex: false/);
  assert.doesNotMatch(md, /always:\s*true/);
  const { frontmatter, body } = splitFrontmatter(md);
  const meta = parseFrontmatter(frontmatter);
  assert.equal(meta.name, 'Check: "narrow" #layout');
  assert.equal(meta.command, 'narrow-check');
  assert.equal(meta.description, 'Verify: quotes "here", backslash \\, and #hash');
  assert.equal(meta.autoIndex, false);
  assert.deepEqual(meta.allowedTools, ['read_file', 'run_command']);
  assert.match(body, /## Steps/);

  // Digit-leading scalars (numbers/dates) must be double-quoted and C0 chars stripped for PyYAML parity.
  const numericMd = serializeSkillMarkdown({
    name: '2026-12-27\u0007',
    command: 'date-check',
    description: '123.45',
    instructions: 'Step\u0000 1',
  });
  assert.match(numericMd, /name: "2026-12-27"/);
  assert.match(numericMd, /description: "123\.45"/);
  assert.equal(numericMd.includes('\u0000'), false);
  assert.equal(numericMd.includes('\u0007'), false);
});

test('validateSkillDraft blocks reserved commands, collisions, bad regex, and > 15 KiB bodies', () => {
  const reserved = validateSkillDraft({
    name: 'Save Skill',
    command: 'save-skill',
    instructions: 'Step 1',
  });
  assert.equal(reserved.ok, false);
  assert.match(reserved.errors.command, /built-in/i);

  const collision = validateSkillDraft(
    { name: 'My Review', command: 'review', instructions: 'Step 1' },
    { existingEntries: [{ id: 'bundled/review', scope: 'bundled', name: 'Review', command: 'review' }] },
  );
  assert.equal(collision.ok, false);
  assert.match(collision.errors.command, /already used by the bundled skill/i);

  // Editing the same skill id does not collide with itself.
  const selfEdit = validateSkillDraft(
    { name: 'My Skill', command: 'my-skill', instructions: 'Step 1' },
    {
      existingEntries: [{ id: 'user/my-skill', scope: 'user', name: 'My Skill', command: 'my-skill' }],
      editingId: 'user/my-skill',
    },
  );
  assert.equal(selfEdit.ok, true);

  const badCmd = validateSkillDraft({
    name: 'Bad',
    command: 'has_underscore',
    instructions: 'Step 1',
  });
  assert.equal(badCmd.ok, false);
  assert.ok(badCmd.errors.command);

  const huge = validateSkillDraft({
    name: 'Huge',
    command: 'huge-skill',
    instructions: 'x'.repeat(MAX_SKILL_METADATA_BYTES + 100),
  });
  assert.equal(huge.ok, false);
  assert.match(huge.errors.instructions, /15\.0 KB/);
});
