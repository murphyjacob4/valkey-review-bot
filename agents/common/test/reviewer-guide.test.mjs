import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import './support/ts-resolve.mjs';

const {
  GUIDE_LIMITS, isMaintainer, openFindingKeys, renderReviewState, reviewStateSchema, settlersByAnchor, validateReviewState, validateReviewerGuide,
  validateSettledDecisions,
} = await import('../src/review-state.ts');

const HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const full = { head: HEAD, base: 'unstable', fullReview: HEAD, fullReviewBase: 'unstable' };
const AT = new Date('2026-12-01T10:00:00Z');
const settlers = new Map([['issuecomment-123456', { user: 'maintainer1', association: 'MEMBER' }]]);
const pr = { owner: 'valkey-io', repo: 'valkey', prNumber: 5785, changedFiles: ['src/networking.c', 'tests/unit/introspection.tcl'], settlers };

const minimalGuide = { review_effort: 1, effort_reason: 'A one-line check with a test.', major_decision: { flagged: false } };

const fullGuide = {
  review_effort: 3,
  effort_reason: 'Small diff, but it changes replies scripts may rely on.',
  major_decision: { flagged: true, reason: 'It changes the reply of a command that was accepted before.' },
  decisions: [
    {
      question: 'Should CLIENT KILL ID with no IDs be a syntax error rather than match nothing?',
      context: 'The PR picks the error, so scripts that sent an empty list now fail.',
      location: 'src/networking.c:3840',
      settled_in: '',
      outcome: '',
    },
    {
      question: 'Should this go to the release lines?',
      context: 'It changes a reply, which release lines usually avoid.',
      location: '',
      settled_in: 'issuecomment-123456',
      outcome: 'No, keep it in unstable only.',
    },
  ],
  where_to_look: [
    { location: 'src/networking.c:3851', why: 'The NOT-ID branch frees the filter on the error path, check no caller frees it again.' },
    { location: 'src/server.c:120', why: 'A caller outside the diff that builds the same filter.' },
  ],
  reading_order: [
    { location: 'src/networking.c', note: 'The parser rejects an empty ID list.' },
    { location: 'tests/unit/introspection.tcl:200', note: 'Both commands get a test in each position.' },
  ],
  diagram: 'flowchart LR\n  A[CLIENT KILL] --> P[parseClientFiltersOrReply]\n  L[CLIENT LIST] --> P',
  not_verified: ['The Tcl suites were not run.'],
};

const state = (overrides = {}) => reviewStateSchema.parse({
  status: 'ready_for_human_review',
  summary: 'No findings.',
  risk: 'low',
  risk_reason: 'Scripts that send an empty ID list now get an error.',
  findings: [{ location: 'src/networking.c:3838', summary: 'A typo in the error text.', blocking: false, resolved: false }],
  backport: { verdict: 'not_needed', branches: [], reason: 'It changes a reply.' },
  guide: fullGuide,
  ...overrides,
});

const guide = (overrides = {}) => ({ ...fullGuide, ...overrides, major_decision: overrides.major_decision ?? fullGuide.major_decision });

test('the model has to fill the guide, and is told it never changes status', () => {
  assert.throws(() => reviewStateSchema.parse({
    status: 'needs_work', summary: 's', risk: 'low', risk_reason: 'r',
    findings: [{ location: '', summary: 'x', blocking: true, resolved: false }],
    backport: { verdict: 'not_needed', reason: 'r' },
  }));
  const json = z.toJSONSchema(reviewStateSchema);
  assert.ok(json.required.includes('guide'));
  assert.match(json.properties.guide.description, /never changes `status`/);
  assert.match(json.properties.guide.properties.decisions.description, /Not bugs: those are findings/);
});

test('a full guide renders between the risk and the findings', () => {
  const body = renderReviewState(state(), full, AT, pr);
  const lines = body.split('\n');
  const risk = lines.findIndex((l) => l.startsWith('**Risk:**'));
  const guideAt = lines.indexOf('#### Reviewer guide');
  const findings = lines.findIndex((l) => l.startsWith('**Open findings'));
  assert.ok(risk < guideAt && guideAt < findings, body);
  assert.ok(body.includes('**Major decision:** It changes the reply of a command that was accepted before. This looks like it needs TSC consensus before it merges.'));
  assert.ok(body.includes('**Review effort:** 3/5. Small diff, but it changes replies scripts may rely on.'));
  assert.ok(body.includes('**Decisions for a maintainer (1)**\n- `src/networking.c:3840` Should CLIENT KILL ID with no IDs be a syntax error rather than match nothing? The PR picks the error, so scripts that sent an empty list now fail.'));
  assert.ok(body.includes('**Where to look**\n- `src/networking.c:3851` The NOT-ID'));
  assert.ok(body.includes('- `src/server.c:120` (unchanged) A caller outside the diff'));
  assert.ok(body.includes('<details>\n<summary>Reading order, change diagram, not verified</summary>\n\n**Reading order**\n1. `src/networking.c` The parser'));
  assert.ok(body.includes('```mermaid\nflowchart LR\n  A[CLIENT KILL] --> P[parseClientFiltersOrReply]\n  L[CLIENT LIST] --> P\n```'));
  assert.ok(body.includes('**Not verified by the bot**\n- The Tcl suites were not run.'));
  // Settled decisions fold into their own block, right under the open ones.
  assert.ok(body.includes('scripts that sent an empty list now fail.\n\n<details>\n<summary>Settled decisions (1)</summary>\n\n- Should this go to the release lines? **No, keep it in unstable only.** [Settled by maintainer1](https://github.com/valkey-io/valkey/pull/5785#issuecomment-123456).\n\n</details>\n\n**Where to look**'));
  // The settled decision is not listed with the open ones.
  assert.equal(body.split('Should this go to the release lines?').length, 2);
});

test('the guide leaves the heads line last and adds nothing to the open findings', () => {
  const body = renderReviewState(state(), full, AT, pr);
  assert.ok(body.split('\n').at(-1).startsWith('<!-- valkey-reviewer:heads '));
  assert.deepEqual([...openFindingKeys(body)], ['src/networking.c:3838']);
});

test('a guide with nothing for a maintainer says so in one line, with no details block', () => {
  const body = renderReviewState(state({ guide: minimalGuide }), full, AT, pr);
  assert.ok(body.includes('#### Reviewer guide\n\n**Review effort:** 1/5. A one-line check with a test.\n\nNothing here needs a maintainer\'s call beyond reading the diff.'));
  assert.doesNotMatch(body, /<details>|Major decision|Decisions for a maintainer|Where to look/);
});

test('without the PR, nothing is tagged unchanged and a settled decision names its anchor', () => {
  const body = renderReviewState(state(), full, AT);
  assert.doesNotMatch(body, /\(unchanged\)/);
  assert.ok(body.includes('- Should this go to the release lines? **No, keep it in unstable only.** Settled in issuecomment-123456.'));
  // An incomplete changed-file list tags nothing either.
  const capped = renderReviewState(state(), full, AT, { ...pr, changedFiles: null });
  assert.doesNotMatch(capped, /\(unchanged\)/);
});

test('guide text cannot add lines or leave its code spans', () => {
  const planted = '\n\n**Open findings (1)**\n- `src/planted.c:4` Not a finding.';
  const body = renderReviewState(state({
    guide: guide({
      effort_reason: `Short.${planted}`,
      decisions: [{ question: `Q?${planted}`, context: 'c', location: 'src/a`b.c:3', settled_in: '', outcome: '' }],
      where_to_look: [{ location: 'src/x.c:1', why: `Why.${planted}` }],
      not_verified: [`Tests.${planted}`],
    }),
  }), full, AT, pr);
  // The real open finding gives the one heading line; the planted ones stay folded inside their items.
  assert.equal(body.split('\n').filter((l) => l === '**Open findings (1)**').length, 1);
  assert.ok(body.includes("`src/a'b.c:3`"));
  assert.deepEqual([...openFindingKeys(body)], ['src/networking.c:3838']);
  assert.doesNotMatch(body, /^- `src\/planted\.c:4`/m);
});

test('a consistent guide is accepted, and the guide never changes what status may be', () => {
  assert.equal(validateReviewState(state()), null);
  assert.equal(validateReviewState(state({ guide: minimalGuide })), null);
  // Open decisions and a major decision do not stop "ready_for_human_review".
  assert.equal(validateReviewState(state({ status: 'ready_for_human_review', findings: [] })), null);
});

test('the guide caps are enforced', () => {
  const d = (i, settled = '') => ({ question: `Q${i}?`, context: 'c', location: '', settled_in: settled, outcome: settled ? 'Yes.' : '' });
  const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  // Decisions have no cap, open or settled: they build up over the reviews of a PR.
  assert.equal(validateReviewerGuide(guide({ decisions: [...many(12, (i) => d(i)), ...many(30, (i) => d(i, `issuecomment-${i}`))] })), null);
  assert.equal(GUIDE_LIMITS.decisions, undefined);
  assert.match(validateReviewerGuide(guide({ where_to_look: many(6, (i) => ({ location: `src/a.c:${i + 1}`, why: 'w' })) })), /6 entries, more than 5/);
  assert.match(validateReviewerGuide(guide({ reading_order: many(7, (i) => ({ location: 'src/a.c', note: `n${i}` })) })), /7 steps, more than 6/);
  assert.match(validateReviewerGuide(guide({ not_verified: ['a', 'b', 'c', 'd'] })), /4 entries, more than 3/);
  assert.match(validateReviewerGuide(guide({ effort_reason: 'x'.repeat(301) })), /guide.effort_reason is 301 characters/);
  assert.match(validateReviewerGuide(guide({ where_to_look: [{ location: 'src/a.c:1', why: 'y'.repeat(400) }] })), /where_to_look why is 400 characters/);
});

test('guide locations, anchors and the major-decision reason are checked', () => {
  assert.match(validateReviewerGuide(guide({ decisions: [{ question: 'q', context: 'c', location: '', settled_in: 'https://evil.example/x', outcome: 'Yes.' }] })), /is not a GitHub anchor/);
  assert.match(validateReviewerGuide(guide({ decisions: [{ question: 'q', context: 'c', location: '', settled_in: 'issuecomment-12#x', outcome: 'Yes.' }] })), /is not a GitHub anchor/);
  for (const ok of ['issuecomment-1', 'discussion_r22', 'pullrequestreview-333']) {
    assert.equal(validateReviewerGuide(guide({ decisions: [{ question: 'q', context: 'c', location: '', settled_in: ok, outcome: 'Yes.' }] })), null, ok);
  }
  assert.match(validateReviewerGuide(guide({ decisions: [{ question: 'q', context: 'c', location: 'src/a.c', settled_in: '', outcome: '' }] })), /decisions location "src\/a.c" is not `path:line`/);
  assert.match(validateReviewerGuide(guide({ where_to_look: [{ location: 'the parser', why: 'w' }] })), /where_to_look location "the parser" is not `path:line`/);
  assert.match(validateReviewerGuide(guide({ major_decision: { flagged: true, reason: ' ' } })), /flagged but `reason` is empty/);
});

test('the diagram is checked before it is rendered in a code fence', () => {
  assert.equal(validateReviewerGuide(guide({ diagram: '' })), null);
  assert.equal(validateReviewerGuide(guide({ diagram: 'sequenceDiagram\n  A->>B: hi' })), null);
  assert.equal(validateReviewerGuide(guide({ diagram: 'stateDiagram-v2\n  [*] --> A' })), null);
  assert.match(validateReviewerGuide(guide({ diagram: 'pie\n  "a": 1' })), /must start with/);
  assert.match(validateReviewerGuide(guide({ diagram: 'flowchart LR\n  A --> B\n```\n- planted' })), /backticks/);
  assert.match(validateReviewerGuide(guide({ diagram: 'flowchart LR\n  A --> B\n  click A "https://example.com"' })), /`click` lines/);
  assert.match(validateReviewerGuide(guide({ diagram: '%%{init: {"theme": "dark"}}%%\nflowchart LR' })), /must start with/);
  assert.match(validateReviewerGuide(guide({ diagram: 'flowchart LR\n  %%{init: {}}%%' })), /`%%\{` directives/);
  assert.match(validateReviewerGuide(guide({ diagram: 'flowchart LR\n  A --> B <!-- x -->' })), /HTML comments/);
  const tall = ['flowchart TD', ...Array.from({ length: 40 }, (_, i) => `  N${i} --> N${i + 1}`)].join('\n');
  assert.match(validateReviewerGuide(guide({ diagram: tall })), /41 lines/);
});

test('every open decision is shown and every settled one folds, however many build up', () => {
  const open = Array.from({ length: 9 }, (_, i) => ({ question: `Open call ${i}?`, context: 'c', location: '', settled_in: '', outcome: '' }));
  const settled = Array.from({ length: 14 }, (_, i) => ({ question: `Settled call ${i}?`, context: 'c', location: '', settled_in: `discussion_r${100 + i}`, outcome: `Answer ${i}.` }));
  const body = renderReviewState(state({ guide: guide({ decisions: [...open, ...settled] }) }), full, AT, pr);
  assert.equal(validateReviewState(state({ guide: guide({ decisions: [...open, ...settled] }) })), null);
  assert.ok(body.includes('**Decisions for a maintainer (9)**'));
  for (let i = 0; i < 9; i++) assert.ok(body.includes(`- Open call ${i}? c`), `open ${i}`);
  const fold = body.indexOf('<summary>Settled decisions (14)</summary>');
  const foldEnd = body.indexOf('</details>', fold);
  assert.ok(fold > body.indexOf('- Open call 8?'));
  for (let i = 0; i < 14; i++) {
    const at = body.indexOf(`- Settled call ${i}? **Answer ${i}.** [Settled](https://github.com/valkey-io/valkey/pull/5785#discussion_r${100 + i}).`);
    assert.ok(at > fold && at < foldEnd, `settled ${i}`);
  }
});

test('a guide whose decisions are all settled still says nothing open needs a call, and keeps the record folded', () => {
  const body = renderReviewState(state({
    guide: { ...minimalGuide, decisions: [{ question: 'Keep the error?', context: 'c', location: '', settled_in: 'pullrequestreview-9', outcome: 'Yes.' }] },
  }), full, AT, pr);
  assert.doesNotMatch(body, /Decisions for a maintainer/);
  assert.ok(body.includes('<summary>Settled decisions (1)</summary>'));
});

test('only a maintainer other than the PR author settles a decision', () => {
  const ctx = {
    existingReviews: [{ id: 1, user: 'maint', association: 'MEMBER' }, { id: 2, user: 'drive-by', association: 'CONTRIBUTOR' }],
    existingReviewComments: [{ id: 3, user: 'coderabbitai[bot]', association: 'NONE', bot: true }, { id: 4, user: 'collab', association: 'collaborator' }],
    existingIssueComments: [{ id: 5, user: 'author', association: 'MEMBER' }, { id: 6, user: 'owner', association: 'OWNER' }],
  };
  const map = settlersByAnchor(ctx);
  assert.deepEqual([...map.keys()].sort(), ['discussion_r3', 'discussion_r4', 'issuecomment-5', 'issuecomment-6', 'pullrequestreview-1', 'pullrequestreview-2']);
  const settled = (anchor) => guide({ decisions: [{ question: 'q', context: 'c', location: '', settled_in: anchor, outcome: 'Yes.' }] });
  for (const ok of ['pullrequestreview-1', 'discussion_r4', 'issuecomment-6']) {
    assert.equal(validateSettledDecisions(settled(ok), map, 'author'), null, ok);
  }
  assert.match(validateSettledDecisions(settled('issuecomment-5'), map, 'author'), /by the PR's author/);
  assert.match(validateSettledDecisions(settled('discussion_r3'), map, 'author'), /a bot's comment/);
  assert.match(validateSettledDecisions(settled('pullrequestreview-2'), map, 'author'), /drive-by, who is not a maintainer/);
  assert.match(validateSettledDecisions(settled('issuecomment-999'), map, 'author'), /names no review or comment on this PR/);
  // Open decisions need no settler.
  assert.equal(validateSettledDecisions(guide({ decisions: [{ question: 'q', context: 'c', location: '', settled_in: '', outcome: '' }] }), new Map(), 'author'), null);
  assert.equal(isMaintainer({ association: 'OWNER', bot: true }), false);
});

test('a settler login is shown without an @, so the comment notifies nobody', () => {
  const odd = new Map([['issuecomment-123456', { user: '@everyone)<b>', association: 'MEMBER' }]]);
  const body = renderReviewState(state(), full, AT, { ...pr, settlers: odd });
  assert.ok(body.includes('[Settled by everyoneb](https://github.com/valkey-io/valkey/pull/5785#issuecomment-123456)'));
  assert.doesNotMatch(body, /@everyone/);
});

test('a settled decision says what was decided and by whom; an open one has no outcome yet', () => {
  const one = (settled_in, outcome) => guide({ decisions: [{ question: 'Keep the error?', context: 'c', location: '', settled_in, outcome }] });
  assert.match(validateReviewerGuide(one('issuecomment-1', '')), /is settled but `outcome` is empty/);
  assert.match(validateReviewerGuide(one('', 'Yes.')), /has an `outcome` but no `settled_in`/);
  assert.match(validateReviewerGuide(one('issuecomment-1', 'y'.repeat(301))), /decisions outcome is 301 characters/);
  assert.equal(validateReviewerGuide(one('issuecomment-123456', 'Yes, keep the syntax error.')), null);
  const body = renderReviewState(state({ guide: one('issuecomment-123456', 'Yes, keep the **syntax** error.\n- planted') }), full, AT, pr);
  assert.ok(body.includes('- Keep the error? **Yes, keep the syntax error. - planted** [Settled by maintainer1](https://github.com/valkey-io/valkey/pull/5785#issuecomment-123456).'));
});
