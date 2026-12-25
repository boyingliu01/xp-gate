/**
 * @test REQ-DSH-016 packaged CLI prompt-data path resolves via tracked DSH plugin skills
 * @intent The npm package's generated skills tree is gitignored; its prompt loader must
 *         still find a shipped copy in the packaged plugins/dsh/skills tree.
 * @covers AC-DSH-016-03
 */
const fs = require('node:fs');
const path = require('node:path');

const PACKAGED_PROMPTS = path.resolve(
  __dirname,
  '..',
  '..',
  'src',
  'npm-package',
  'plugins',
  'dsh',
  'skills',
  'delphi-review',
  'references',
  'prompts.json',
);

describe('packaged CLI prompt data', () => {
  it('ships a tracked prompts.json under the packaged DSH plugin skill copy', () => {
    expect(fs.existsSync(PACKAGED_PROMPTS)).toBe(true);
    const data = JSON.parse(fs.readFileSync(PACKAGED_PROMPTS, 'utf8'));
    expect(data.modes['code-walkthrough']).toContain('代码的正确性');
    expect(data.roles.security).toContain('威胁建模');
  });
});
