import { z } from 'zod';
import type { Octokit } from '@octokit/rest';
import type { PrContext } from './workspace.js';

/**
 * Sticky review-state comment: one bot-owned top-level comment per PR,
 * rewritten by every review run (post_review and skip_review alike), so
 * the PR always shows the reviewer's current verdict instead of a trail
 * of per-run summaries. The next run finds it again by STATE_MARKER and
 * hands its body back to the agent so open findings carry over.
 *
 * The agent fills a fixed schema and the runtime renders it, which keeps
 * the comment's shape identical across runs and models.
 */

export const STATE_MARKER = '<!-- valkey-reviewer:state -->';

/**
 * `text` with every STATE_MARKER removed, for model-written text the app
 * posts as a comment, so that comment cannot pass for the state comment.
 * Repeats until none is left: removing one copy can join the text around
 * it into a new one.
 */
export function stripStateMarker(text: string): string {
  let out = text;
  while (out.includes(STATE_MARKER)) out = out.replaceAll(STATE_MARKER, '');
  return out;
}

/**
 * Caps on the reviewer guide's pointers. The guide points a maintainer at
 * what needs a person; past these it turns back into a list nobody reads.
 * Decisions have no cap: each one is a call a maintainer still owes, they
 * build up over the reviews of a PR, and settled ones fold away.
 */
export const GUIDE_LIMITS = {
  whereToLook: 5,
  readingOrder: 6,
  notVerified: 3,
  itemChars: 300,
  diagramLines: 40,
  diagramChars: 3000,
} as const;

/**
 * Where a settled decision was settled: the fragment GitHub gives a PR
 * comment, inline comment or review. The runtime builds the link from it,
 * so the model cannot point the comment at another page.
 */
const SETTLED_IN = /^(issuecomment-|discussion_r|pullrequestreview-)\d+$/;

/**
 * author_association values that count as a maintainer, the same set whose
 * comments teach the curator (webhook/src/feedback.ts).
 */
export const MAINTAINER_ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** True for a review or comment a maintainer wrote, not a bot. */
export function isMaintainer(e: { readonly association?: string; readonly bot?: boolean }): boolean {
  return !e.bot && MAINTAINER_ASSOCIATIONS.has((e.association ?? '').toUpperCase());
}

/** Who wrote the review or comment a GitHub anchor names, as the run loaded it. */
export interface Settler {
  readonly user: string;
  readonly association?: string;
  readonly bot?: boolean;
}

/**
 * Every review, inline comment and PR comment the run loaded, by the
 * anchor a settled decision names it with.
 */
export function settlersByAnchor(ctx: Pick<PrContext, 'existingReviews' | 'existingReviewComments' | 'existingIssueComments'>): Map<string, Settler> {
  const m = new Map<string, Settler>();
  for (const r of ctx.existingReviews) m.set(`pullrequestreview-${r.id}`, r);
  for (const c of ctx.existingReviewComments) m.set(`discussion_r${c.id}`, c);
  for (const c of ctx.existingIssueComments) m.set(`issuecomment-${c.id}`, c);
  return m;
}

/** Diagram types the guide accepts: GitHub renders these, and they read as a change map. */
const DIAGRAM_START = /^(flowchart|graph|sequenceDiagram|stateDiagram(-v2)?|classDiagram)\b/;

export const reviewerGuideSchema = z.object({
  review_effort: z.number().int().min(1).max(5).describe('How long a maintainer needs to review this PR well, from 1 to 5. 1: under 10 minutes (a one-line fix, a test, docs). 2: under 30 minutes. 3: about an hour. 4: a few hours. 5: more than one sitting, or it needs an expert in the area.'),
  effort_reason: z.string().min(1).describe('One short sentence: what drives the effort, e.g. "Small diff, but it changes the replica handshake."'),
  major_decision: z.object({
    flagged: z.boolean().describe('true when the PR looks like a Technical Major Decision under the project\'s governance, as the prompt defines it.'),
    reason: z.string().default('').describe('One short sentence on which criterion it meets. Empty when not flagged.'),
  }).describe('Whether the PR needs consensus from the project\'s technical steering committee before it merges. It does not change `status`.'),
  decisions: z.array(z.object({
    question: z.string().min(1).describe('The call a maintainer has to make, as one question, e.g. "Should an empty ID list be a syntax error rather than an empty match?"'),
    context: z.string().min(1).describe('One short sentence: what each answer means, or what the PR picked and what it costs.'),
    location: z.string().describe('`path:line` where the choice shows in the code, or "" for a PR-wide choice.'),
    settled_in: z.string().default('').describe('Empty while the decision is open. Once a maintainer other than the PR author settles it in a review or comment on this PR, the GitHub anchor of that review or comment: `issuecomment-<id>`, `discussion_r<id>` or `pullrequestreview-<id>`, with the id the PR overview lists.'),
    outcome: z.string().default('').describe('Empty while the decision is open. Once settled, what the maintainer decided, in one short sentence that starts with the answer, e.g. "Yes, keep the syntax error." or "No, keep it in unstable only." Their answer as they gave it, not yours.'),
  })).default([]).describe(`Choices the PR makes that a maintainer, not a reviewer, should own: user-visible behavior, defaults, compatibility, a new config or reply shape, scope. Not bugs: those are findings. Not your preferred alternative: that is \`direction\`. Most important open decision first. Carry over every decision from the previous state, add any new one this review finds, and fill \`settled_in\` once one is settled. Settled decisions stay in the list.`),
  where_to_look: z.array(z.object({
    location: z.string().min(1).describe('`path:line` of the code to read. It may be outside the diff, such as a caller the change affects.'),
    why: z.string().min(1).describe('One short sentence: what a maintainer should check there that you could not settle.'),
  })).default([]).describe(`Up to ${GUIDE_LIMITS.whereToLook} places that most need a person's judgement, most important first. Not a restatement of the findings.`),
  reading_order: z.array(z.object({
    location: z.string().min(1).describe('`path` or `path:line` to read at this step.'),
    note: z.string().min(1).describe('One short sentence: what this step of the change does.'),
  })).default([]).describe(`A short path through the diff, at most ${GUIDE_LIMITS.readingOrder} steps, for a PR whose files do not read well in GitHub's order. Empty for a small PR.`),
  diagram: z.string().default('').describe(`Optional Mermaid source (\`flowchart\`, \`graph\`, \`sequenceDiagram\`, \`stateDiagram\` or \`classDiagram\`) showing how the changed pieces connect, at most ${GUIDE_LIMITS.diagramLines} lines, without backticks or \`click\` lines. Only when it explains something the text cannot. Empty otherwise.`),
  not_verified: z.array(z.string().min(1)).default([]).describe(`Up to ${GUIDE_LIMITS.notVerified} things this review could not check that matter for this PR, e.g. "The Tcl cluster tests were not run." One short sentence each.`),
}).describe('What a maintainer needs to review this PR: the decisions that are theirs to make and where to spend their attention. It never changes `status`.');

export type ReviewerGuide = z.infer<typeof reviewerGuideSchema>;

export const reviewStateSchema = z.object({
  status: z.enum(['needs_work', 'ready_for_human_review']).describe(
    '"ready_for_human_review" only when you would approve this PR as it stands: no open blocking finding and no open direction concern. Otherwise "needs_work", which needs an open blocking finding or a `direction`: open minor findings alone are "ready_for_human_review".',
  ),
  summary: z.string().min(1).describe('One or two short, plain sentences on where the PR stands now. If you dropped an earlier finding as wrong, say why here.'),
  risk: z.enum(['low', 'medium', 'high']).describe('Risk of merging the PR as it stands at this head.'),
  risk_reason: z.string().min(1).describe('One short sentence: what breaks, and for whom, if this change is wrong.'),
  findings: z.array(z.object({
    location: z.string().describe('`path:line`, the line its inline comment was posted at (the last line of a multi-line comment), or "" for a PR-wide finding.'),
    summary: z.string().min(1).describe('The finding in one short sentence.'),
    blocking: z.boolean().describe('true if this must be fixed before merge.'),
    resolved: z.boolean().describe('true only if the finding is fixed at the current head, checked there. A finding shown to be wrong is not resolved: drop it from the list.'),
  })).default([]).describe('Every finding from this run plus every finding from the previous state comment, each marked open or resolved. Drop an earlier finding only if it is shown to be wrong: leave it out rather than mark it resolved, and give the reason in the top-level `summary`.'),
  backport: z.object({
    verdict: z.enum(['needed', 'not_needed', 'unclear']),
    branches: z.array(z.string()).default([]).describe('Release branches that need the backport, named as in the PR overview\'s release-line list, e.g. ["8.1", "9.0"]. Empty unless verdict is "needed".'),
    reason: z.string().min(1).describe('One short sentence, e.g. which commit introduced the bug and which release lines carry it.'),
  }),
  direction: z.string().default('').describe('A different approach for the whole PR, only if you checked it against the code and it is clearly better than what the PR does. Empty otherwise.'),
  guide: reviewerGuideSchema,
});

export type ReviewState = z.infer<typeof reviewStateSchema>;

/**
 * The pull request a state is written for, as the renderer needs it: the
 * repository and number to build settled-decision links, and the changed
 * files to tag a where-to-look location outside the diff. `changedFiles`
 * is null when the list is not complete (GitHub caps it), and nothing is
 * tagged then.
 */
export interface PrRef {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly changedFiles: readonly string[] | null;
  /** Who wrote each review and comment, by anchor, to name who settled a decision. */
  readonly settlers?: ReadonlyMap<string, Settler>;
}

/**
 * Returns an error message when a settled decision does not name a review
 * or comment by a maintainer other than the PR's author, else null. Only a
 * human reviewer settles a decision: the author answering their own
 * question, a bot, or the reviewer's own reasoning does not.
 */
export function validateSettledDecisions(guide: ReviewerGuide, settlers: ReadonlyMap<string, Settler>, prAuthor: string): string | null {
  for (const d of guide.decisions) {
    const anchor = d.settled_in.trim();
    if (!anchor || !SETTLED_IN.test(anchor)) continue;
    const who = settlers.get(anchor);
    const reopen = 'Leave `settled_in` empty to keep the decision open until a maintainer settles it.';
    if (!who) return `guide.decisions settled_in "${anchor}" names no review or comment on this PR that the overview lists. ${reopen}`;
    if (who.bot) return `guide.decisions settled_in "${anchor}" is a bot's comment, and only a maintainer settles a decision. ${reopen}`;
    if (who.user === prAuthor) return `guide.decisions settled_in "${anchor}" is by the PR's author, and only a maintainer other than the author settles a decision. ${reopen}`;
    if (!isMaintainer(who)) return `guide.decisions settled_in "${anchor}" is by ${who.user}, who is not a maintainer of this repository. ${reopen}`;
  }
  return null;
}

/** Returns an error message when the guide breaks its caps or formats, else null. */
export function validateReviewerGuide(guide: ReviewerGuide): string | null {
  const L = GUIDE_LIMITS;
  for (const d of guide.decisions) {
    if (d.settled_in.trim() && !d.outcome.trim()) {
      return `guide.decisions "${oneLine(d.question).slice(0, 80)}" is settled but \`outcome\` is empty. Say what the maintainer decided, starting with the answer.`;
    }
    if (!d.settled_in.trim() && d.outcome.trim()) {
      return `guide.decisions "${oneLine(d.question).slice(0, 80)}" has an \`outcome\` but no \`settled_in\`. An open decision has no outcome yet: leave \`outcome\` empty, or set \`settled_in\` to the maintainer's review or comment that decided it.`;
    }
  }
  for (const d of guide.decisions.filter((x) => x.settled_in.trim())) {
    if (!SETTLED_IN.test(d.settled_in.trim())) {
      return `guide.decisions settled_in "${oneLine(d.settled_in).slice(0, 80)}" is not a GitHub anchor. Use \`issuecomment-<id>\`, \`discussion_r<id>\` or \`pullrequestreview-<id>\` with an id from the PR overview, or leave it empty while the decision is open.`;
    }
  }
  for (const d of guide.decisions) {
    if (d.location.trim() && locationKey(d.location) === null) {
      return `guide.decisions location "${oneLine(d.location).slice(0, 80)}" is not \`path:line\`. Use \`path:line\` or "" for a PR-wide decision.`;
    }
  }
  if (guide.where_to_look.length > L.whereToLook) {
    return `guide.where_to_look has ${guide.where_to_look.length} entries, more than ${L.whereToLook}. Keep the most important.`;
  }
  for (const w of guide.where_to_look) {
    if (locationKey(w.location) === null) {
      return `guide.where_to_look location "${oneLine(w.location).slice(0, 80)}" is not \`path:line\`.`;
    }
  }
  if (guide.reading_order.length > L.readingOrder) {
    return `guide.reading_order has ${guide.reading_order.length} steps, more than ${L.readingOrder}. Merge steps or leave it empty.`;
  }
  if (guide.not_verified.length > L.notVerified) {
    return `guide.not_verified has ${guide.not_verified.length} entries, more than ${L.notVerified}. Keep the ones that matter most for this PR.`;
  }
  if (guide.major_decision.flagged && !guide.major_decision.reason.trim()) {
    return 'guide.major_decision is flagged but `reason` is empty. Say which criterion the PR meets.';
  }
  const items: Array<[string, string]> = [
    ['guide.effort_reason', guide.effort_reason],
    ['guide.major_decision.reason', guide.major_decision.reason],
    ...guide.decisions.flatMap((d): Array<[string, string]> => [['guide.decisions question', d.question], ['guide.decisions context', d.context], ['guide.decisions outcome', d.outcome]]),
    ...guide.where_to_look.map((w): [string, string] => ['guide.where_to_look why', w.why]),
    ...guide.reading_order.map((r): [string, string] => ['guide.reading_order note', r.note]),
    ...guide.not_verified.map((n): [string, string] => ['guide.not_verified entry', n]),
  ];
  for (const [what, text] of items) {
    if (text.length > L.itemChars) {
      return `${what} is ${text.length} characters, more than ${L.itemChars}. Say it in one short sentence.`;
    }
  }
  return validateDiagram(guide.diagram);
}

function validateDiagram(diagram: string): string | null {
  const src = diagram.trim();
  if (!src) return null;
  const L = GUIDE_LIMITS;
  const lines = src.split(/\r?\n/);
  if (lines.length > L.diagramLines || src.length > L.diagramChars) {
    return `guide.diagram is ${lines.length} lines and ${src.length} characters, more than ${L.diagramLines} lines or ${L.diagramChars} characters. Draw only the changed pieces, or leave it empty.`;
  }
  if (!DIAGRAM_START.test(lines[0]!.trim())) {
    return 'guide.diagram must start with `flowchart`, `graph`, `sequenceDiagram`, `stateDiagram` or `classDiagram`.';
  }
  // A backtick could end the code fence the diagram is rendered in, and a
  // click line or an init directive makes the diagram act on the page.
  if (src.includes('`')) return 'guide.diagram may not contain backticks.';
  if (lines.some((l) => /^\s*click\b/i.test(l) || l.includes('%%{'))) {
    return 'guide.diagram may not contain `click` lines or `%%{` directives.';
  }
  if (src.includes('<!--') || src.includes(STATE_MARKER)) return 'guide.diagram may not contain HTML comments.';
  return null;
}

/**
 * Returns an error message when the state contradicts itself, else null.
 * `releaseBranches` are the maintained release lines the workspace found;
 * when known, a "needed" backport may only name those.
 */
export function validateReviewState(state: ReviewState, releaseBranches?: readonly string[] | null): string | null {
  const openBlocking = state.findings.filter((f) => f.blocking && !f.resolved);
  if (state.status === 'ready_for_human_review') {
    if (openBlocking.length > 0) {
      return `status is "ready_for_human_review" but ${openBlocking.length} blocking finding(s) are still open. Mark them resolved only if fixed at this head; otherwise set status to "needs_work".`;
    }
    if (state.direction.trim()) {
      return 'status is "ready_for_human_review" but `direction` proposes a different approach. Either set status to "needs_work" or clear `direction`.';
    }
  } else if (openBlocking.length === 0 && !state.direction.trim()) {
    return 'status is "needs_work" but no blocking finding is open and `direction` is empty. Set status to "ready_for_human_review", or list the blocking finding that is still open.';
  }
  const bp = state.backport;
  if (bp.verdict === 'needed') {
    if (bp.branches.length === 0) {
      return 'backport verdict is "needed" but `backport.branches` is empty. List the release branches that need it, or use "unclear".';
    }
    if (releaseBranches) {
      const known = new Set(releaseBranches);
      const unknown = bp.branches.filter((b) => !known.has(b));
      if (unknown.length > 0) {
        const allowed = releaseBranches.length > 0
          ? `the maintained release lines: ${releaseBranches.join(', ')}`
          : 'a maintained release line, and none was found. Use "not_needed" or "unclear" and explain in `reason`';
        return `backport.branches has ${unknown.map((b) => `"${b}"`).join(', ')}, but each entry must be one of ${allowed}.`;
      }
    }
  }
  return validateReviewerGuide(state.guide);
}

const RISK_LABEL: Record<ReviewState['risk'], string> = { low: 'Low', medium: 'Medium', high: 'High' };

/** Folds text onto one line, so it cannot start a heading or list item. */
function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function findingLine(f: ReviewState['findings'][number]): string {
  // A location names a PR file, which the author chose. Without newlines
  // or backticks it stays inside its code span, here and when the comment
  // is shown to the next run.
  const location = oneLine(f.location).replace(/`/g, "'");
  const where = location ? `\`${location}\` ` : '';
  const minor = f.blocking ? '' : '(minor) ';
  return `- ${minor}${where}${oneLine(f.summary)}`;
}

/**
 * A finding location as a `path:line` key, or null when it names no
 * single line. It is folded and its backticks replaced as the comment
 * shows it, so a location read back from a state comment gives the same
 * key.
 */
export function locationKey(location: string): string | null {
  const m = /^(.+):(\d+)$/.exec(oneLine(location).replace(/`/g, "'"));
  return m ? `${m[1]}:${Number(m[2])}` : null;
}

/**
 * Keys of the open findings a state comment records. The heads line
 * lists them. A comment from before that list existed is read from its
 * open findings: one per line, the location in the code span that starts
 * the line. Model text can pass for such a line there (a PR-wide
 * finding's summary that starts with a code span, or a summary that
 * holds the heading), which the heads line rules out.
 */
export function openFindingKeys(body: string): Set<string> {
  const recorded = headsJson(body)?.open_locations;
  if (Array.isArray(recorded) && recorded.every((k) => typeof k === 'string')) {
    return new Set(recorded.map((k: string) => locationKey(k)).filter((k): k is string => k !== null));
  }
  const keys = new Set<string>();
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\*\*Open findings \(\d+\)\*\*$/.test(l));
  if (start === -1) return keys;
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('- ')) break;
    const m = /^- (?:\(minor\) )?`([^`]*)` /.exec(line);
    const key = m ? locationKey(m[1]!) : null;
    if (key) keys.add(key);
  }
  return keys;
}

/**
 * What a state comment was written for. `head` is the PR head the run
 * saw and `base` the branch it reviewed against. `fullReview` is the
 * latest head a full review covered and `fullReviewBase` the base that
 * review was against. A partial run, a focused @mention or thread-reply
 * run or a review the model call limit stopped, carries both over.
 * `fullReview` is null when no full review has run, and a 10-hex prefix
 * when it was carried over from a comment written before this line
 * existed; such a comment did not record the base, so `fullReviewBase`
 * is then null.
 */
export interface ReviewHeads {
  readonly head: string;
  readonly base: string;
  readonly fullReview: string | null;
  readonly fullReviewBase: string | null;
}

/** The last full review an earlier state comment records. `base` is null when that comment did not record it. */
export interface FullReview {
  readonly head: string;
  readonly base: string | null;
}

const HEADS_PREFIX = '<!-- valkey-reviewer:heads ';
const HEADS_SUFFIX = ' -->';

/** True when the last full review covered `heads.head` against `heads.base`. */
export function fullyReviewed(heads: ReviewHeads): boolean {
  return heads.fullReview !== null && heads.head.startsWith(heads.fullReview)
    && (heads.fullReviewBase === null || heads.fullReviewBase === heads.base);
}

/**
 * The comment's last line: `heads`, and the `path:line` keys of the open
 * findings that name a line, as JSON inside an HTML comment, which
 * GitHub does not show. Only the runtime writes it, after all model
 * text, so a reader that takes only the last line cannot be handed a
 * line the model wrote. `<` and `>` are escaped, so no value can end the
 * HTML comment early.
 */
function headsLine(heads: ReviewHeads, state: ReviewState): string {
  const open = state.findings.filter((f) => !f.resolved).map((f) => locationKey(f.location)).filter((k) => k !== null);
  const json = JSON.stringify({
    head: heads.head,
    base: heads.base,
    full_review: heads.fullReview,
    full_review_base: heads.fullReviewBase,
    open_locations: [...new Set(open)],
  }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `${HEADS_PREFIX}${json}${HEADS_SUFFIX}`;
}

function lastLine(body: string): string {
  return body.trimEnd().split(/\r?\n/).pop() ?? '';
}

/** The JSON object a state comment's heads line holds, or null when that line is missing or malformed. */
function headsJson(body: string): Record<string, unknown> | null {
  const line = lastLine(body);
  if (!line.startsWith(HEADS_PREFIX) || !line.endsWith(HEADS_SUFFIX)) return null;
  try {
    const value: unknown = JSON.parse(line.slice(HEADS_PREFIX.length, -HEADS_SUFFIX.length));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The heads a state comment's last line records, or null when that line is missing or malformed. */
export function parseReviewHeads(body: string): ReviewHeads | null {
  const v = headsJson(body);
  if (!v) return null;
  if (typeof v.head !== 'string' || !/^[0-9a-f]{40}$/.test(v.head) || typeof v.base !== 'string') return null;
  const full = v.full_review;
  if (full !== null && (typeof full !== 'string' || !/^[0-9a-f]{10,40}$/.test(full))) return null;
  const fullBase = v.full_review_base;
  if (fullBase !== null && typeof fullBase !== 'string') return null;
  return { head: v.head, base: v.base, fullReview: full, fullReviewBase: fullBase };
}

/**
 * The latest full review, from the state comment an earlier run wrote. A
 * comment from before the heads line ends with the footer instead. It
 * does not say which runs were full reviews, so its stamp is taken as
 * one.
 */
export function previousFullReview(body: string): FullReview | null {
  const heads = parseReviewHeads(body);
  if (heads) return heads.fullReview === null ? null : { head: heads.fullReview, base: heads.fullReviewBase };
  const legacy = /^<sub>Updated for ([0-9a-f]{10}) at /.exec(lastLine(body));
  return legacy ? { head: legacy[1]!, base: null } : null;
}

/** `body` without its heads line, for showing a state comment to the model. */
export function stripHeadsLine(body: string): string {
  const lines = body.trimEnd().split(/\r?\n/);
  if (lines.at(-1)?.startsWith(HEADS_PREFIX)) lines.pop();
  return lines.join('\n');
}

/** The footer's note on a state that no full review covers, or "". */
function coverageNote(heads: ReviewHeads): string {
  if (fullyReviewed(heads)) return '';
  if (heads.fullReview === null) return ' after a partial review; no full review has run yet';
  // A branch name may hold a backtick; it would end the code span.
  const against = heads.fullReviewBase !== null && heads.fullReviewBase !== heads.base
    ? ` against \`${oneLine(heads.fullReviewBase).replace(/`/g, "'")}\``
    : '';
  return ` after a partial review; the last full review was at ${heads.fullReview.slice(0, 10)}${against}`;
}

/** A model-written location inside a code span: folded, with backticks swapped so it cannot end the span. */
function codeLocation(location: string): string {
  return oneLine(location).replace(/`/g, "'");
}

/** " (unchanged)" when `location` names a file the PR does not change, as far as the complete file list shows. */
function unchangedTag(location: string, pr: PrRef | null): string {
  if (!pr?.changedFiles) return '';
  const path = codeLocation(location).replace(/:\d+$/, '');
  return pr.changedFiles.includes(path) ? '' : ' (unchanged)';
}

function settledLink(anchor: string, pr: PrRef | null): string {
  const a = anchor.trim();
  // The login without "@", so the comment does not notify anyone.
  const user = pr?.settlers?.get(a)?.user.replace(/[^A-Za-z0-9-]/g, '');
  const by = user ? ` by ${user}` : '';
  return pr ? `[Settled${by}](https://github.com/${pr.owner}/${pr.repo}/pull/${pr.prNumber}#${a})` : `Settled in ${a}`;
}

/**
 * The reviewer guide: what a maintainer needs to review the PR. Every open
 * decision and the places to look are shown. Settled decisions fold into
 * their own details block under the open ones, and the rest into another,
 * so the comment stays short however long the PR runs.
 */
function renderReviewerGuide(guide: ReviewerGuide, pr: PrRef | null): string[] {
  const lines: string[] = ['#### Reviewer guide', ''];
  const open = guide.decisions.filter((d) => !d.settled_in.trim());
  const settled = guide.decisions.filter((d) => d.settled_in.trim());

  if (guide.major_decision.flagged) {
    lines.push(`**Major decision:** ${oneLine(guide.major_decision.reason)} This looks like it needs TSC consensus before it merges.`, '');
  }
  lines.push(`**Review effort:** ${guide.review_effort}/5. ${oneLine(guide.effort_reason)}`, '');

  if (open.length > 0) {
    lines.push(`**Decisions for a maintainer (${open.length})**`);
    for (const d of open) {
      const where = d.location.trim() ? `\`${codeLocation(d.location)}\` ` : '';
      lines.push(`- ${where}${oneLine(d.question)} ${oneLine(d.context)}`);
    }
    lines.push('');
  }
  if (settled.length > 0) {
    lines.push('<details>', `<summary>Settled decisions (${settled.length})</summary>`, '');
    for (const d of settled) lines.push(`- ${oneLine(d.question)} **${oneLine(d.outcome).replace(/\*/g, '')}** ${settledLink(d.settled_in, pr)}.`);
    lines.push('', '</details>', '');
  }
  if (guide.where_to_look.length > 0) {
    lines.push('**Where to look**');
    for (const w of guide.where_to_look) {
      lines.push(`- \`${codeLocation(w.location)}\`${unchangedTag(w.location, pr)} ${oneLine(w.why)}`);
    }
    lines.push('');
  }
  if (open.length === 0 && guide.where_to_look.length === 0 && !guide.major_decision.flagged) {
    lines.push('Nothing here needs a maintainer\'s call beyond reading the diff.', '');
  }

  const more: string[] = [];
  const parts: string[] = [];
  if (guide.reading_order.length > 0) {
    parts.push('reading order');
    more.push('**Reading order**');
    guide.reading_order.forEach((r, i) => more.push(`${i + 1}. \`${codeLocation(r.location)}\` ${oneLine(r.note)}`));
    more.push('');
  }
  const diagram = guide.diagram.trim();
  if (diagram) {
    parts.push('change diagram');
    more.push('**Change diagram**', '', '```mermaid', ...diagram.split(/\r?\n/).map((l) => l.trimEnd()), '```', '');
  }
  if (guide.not_verified.length > 0) {
    parts.push('not verified');
    more.push('**Not verified by the bot**');
    for (const n of guide.not_verified) more.push(`- ${oneLine(n)}`);
    more.push('');
  }
  if (more.length > 0) {
    const label = parts.join(', ');
    lines.push('<details>', `<summary>${label[0]!.toUpperCase()}${label.slice(1)}</summary>`, '', ...more, '</details>', '');
  }
  return lines;
}

export function renderReviewState(state: ReviewState, heads: ReviewHeads, now: Date = new Date(), pr: PrRef | null = null): string {
  const open = state.findings.filter((f) => !f.resolved);
  const resolved = state.findings.filter((f) => f.resolved);
  const lines: string[] = [STATE_MARKER, '### Review state', ''];

  lines.push(state.status === 'ready_for_human_review'
    ? '**Ready for human review.**'
    : '**Not ready for human review yet.**');
  lines.push(state.summary.trim(), '');

  lines.push(`**Risk:** ${RISK_LABEL[state.risk]}. ${state.risk_reason.trim()}`, '');

  lines.push(...renderReviewerGuide(state.guide, pr));

  if (open.length > 0) {
    lines.push(`**Open findings (${open.length})**`);
    for (const f of open) lines.push(findingLine(f));
  } else {
    lines.push('**Open findings:** none.');
  }
  lines.push('');
  if (resolved.length > 0) {
    lines.push(`**Resolved (${resolved.length})**`);
    for (const f of resolved) lines.push(findingLine(f));
    lines.push('');
  }

  const bp = state.backport;
  const bpHead = bp.verdict === 'needed'
    ? `Needed${bp.branches.length > 0 ? ` for ${bp.branches.join(', ')}` : ''}.`
    : bp.verdict === 'not_needed' ? 'Not needed.' : 'Unclear.';
  lines.push(`**Backport:** ${bpHead} ${bp.reason.trim()}`, '');

  if (state.direction.trim()) {
    lines.push('**Direction**', state.direction.trim(), '');
  }

  const stamp = now.toISOString().slice(0, 16).replace('T', ' ');
  const headSha = heads.head;
  lines.push(`<sub>Updated for ${headSha.slice(0, 10)} at ${stamp} UTC${coverageNote(heads)}. The bot rewrites this comment on every review.</sub>`);
  lines.push(headsLine(heads, state));
  return lines.join('\n');
}

/**
 * Creates the state comment on first use and edits it afterwards. One
 * writer per run, shared by post_review and skip_review, so a retried
 * terminal call edits the comment it just created instead of adding a
 * second one.
 */
export interface StateCommentWriter {
  /** `userId` is the comment's author, this App's bot account, when GitHub returned it. */
  write(body: string): Promise<{ id: number; url: string; userId: number | null }>;
}

interface RequestErrorFields {
  readonly status?: unknown;
  readonly message?: unknown;
  readonly response?: { readonly headers?: Readonly<Record<string, unknown>> };
}

/**
 * 404: the comment was deleted. 403: the app may no longer edit it. Both
 * mean "start a new one", except that GitHub also answers 403 to rate
 * limiting, which a new comment would not fix.
 */
function isGone(err: unknown): boolean {
  const e = (err ?? {}) as RequestErrorFields;
  if (e.status === 404) return true;
  if (e.status !== 403) return false;
  const headers = e.response?.headers ?? {};
  const rateLimited = headers['retry-after'] !== undefined
    || headers['x-ratelimit-remaining'] === '0'
    || (typeof e.message === 'string' && /rate limit/i.test(e.message));
  return !rateLimited;
}

export function createStateCommentWriter(octokit: Octokit, ctx: PrContext): StateCommentWriter {
  let commentId = ctx.previousState?.id ?? null;
  return {
    async write(body: string) {
      if (commentId !== null) {
        try {
          const { data } = await octokit.issues.updateComment({
            owner: ctx.owner, repo: ctx.repo, comment_id: commentId, body,
          });
          return { id: data.id, url: data.html_url, userId: data.user?.id ?? null };
        } catch (err) {
          if (!isGone(err)) throw err;
          console.warn(`[review-state] state comment ${commentId} cannot be edited (status ${(err as { status: number }).status}); creating a new one`);
        }
      }
      const { data } = await octokit.issues.createComment({
        owner: ctx.owner, repo: ctx.repo, issue_number: ctx.prNumber, body,
      });
      commentId = data.id;
      return { id: data.id, url: data.html_url, userId: data.user?.id ?? null };
    },
  };
}
