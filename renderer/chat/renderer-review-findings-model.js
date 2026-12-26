/* renderer/chat/renderer-review-findings-model.js
 * What a code-review finding is, without its markup: parses the `report_findings` output (v1 and v2), names
 * severities and areas, orders an open finding's facts, and writes the Fix message. The card and its actions
 * are renderer-review-findings.js.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererReviewFindingsModel = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const SEVERITIES = Object.freeze(['high', 'medium', 'low']);
  const AREAS = Object.freeze(['ui', 'backend', 'data', 'security', 'tests', 'docs']);
  const EVIDENCE = Object.freeze(['trigger', 'expected', 'actual', 'impact']);
  const MAX_FINDINGS = 30;
  const MAX_EXCERPT_LINES = 5;

  function severityLabel(severity) {
    if (severity === 'high') return jt('chat.reviewFindings.severityHigh', 'High');
    if (severity === 'low') return jt('chat.reviewFindings.severityLow', 'Low');
    return jt('chat.reviewFindings.severityMedium', 'Medium');
  }

  function areaLabel(area) {
    if (area === 'ui') return jt('chat.reviewFindings.areaUi', 'UI');
    if (area === 'backend') return jt('chat.reviewFindings.areaBackend', 'Backend');
    if (area === 'data') return jt('chat.reviewFindings.areaData', 'Data');
    if (area === 'security') return jt('chat.reviewFindings.areaSecurity', 'Security');
    if (area === 'tests') return jt('chat.reviewFindings.areaTests', 'Tests');
    if (area === 'docs') return jt('chat.reviewFindings.areaDocs', 'Docs');
    return '';
  }

  function toLine(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : 0;
  }

  function text(value, max) {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
  }

  function reviewLabel(finding) {
    if (finding.classification === 'recommendation') return jt('chat.reviewFindings.advice', 'Suggestion');
    if (finding.classification === 'potential') return jt('chat.reviewFindings.unverified', 'Unverified');
    return severityLabel(finding.severity);
  }

  function actionable(finding) {
    return !finding.classification || finding.classification === 'confirmed';
  }

  function normalizeFinding(raw, position) {
    if (!raw || typeof raw !== 'object') return null;
    const title = text(raw.title, 200);
    if (!title) return null;
    const severity = SEVERITIES.includes(raw.severity) ? raw.severity : 'medium';
    const file = text(raw.file, 512).replace(/\\/g, '/');
    const line = file ? toLine(raw.line) : 0;
    const endLine = line ? Math.max(line, toLine(raw.end_line)) : 0;
    const excerpt = raw.excerpt && typeof raw.excerpt === 'object' && Array.isArray(raw.excerpt.lines) && toLine(raw.excerpt.start)
      ? { start: toLine(raw.excerpt.start), lines: raw.excerpt.lines.slice(0, MAX_EXCERPT_LINES).map((item) => String(item == null ? '' : item).slice(0, 240)) }
      : null;
    const facts = raw.facts && typeof raw.facts === 'object' ? raw.facts : null;
    return { anchor: text(raw.anchor, 180), classification: raw.classification, index: toLine(raw.index) || position + 1, severity, title,
      body: text(raw.body, 2400), fix: text(raw.fix, 240), facts, area: AREAS.includes(raw.area) ? raw.area : '', file, line, endLine, excerpt };
  }

  /** Parses the tool's output text; null for anything that is not a review_findings payload. */
  function parseReviewFindings(outputText) {
    let payload = outputText;
    if (typeof outputText === 'string') {
      const trimmed = outputText.trim();
      if (!trimmed.startsWith('{')) return null;
      try { payload = JSON.parse(trimmed); } catch (_error) { return null; }
    }
    const checked = payload?.kind === 'review_findings_v2' && payload.version === 2;
    if (!checked && (payload?.kind !== 'review_findings' || (payload.version != null && payload.version !== 1))) return null;
    const findings = (Array.isArray(payload.findings) ? payload.findings : [])
      .slice(0, MAX_FINDINGS).map((raw, position) => {
        const finding = normalizeFinding(raw, position);
        if (!finding || !checked) return finding;
        finding.index = position + 1;
        const evidence = raw.evidence || {};
        const facts = { method: evidence.method };
        for (const key of EVIDENCE) facts[key] = text(evidence[key], 180);
        const anchor = text(evidence.anchor, 180);
        const valid = raw.classification === 'confirmed' && SEVERITIES.includes(raw.severity)
          && finding.line && EVIDENCE.every((key) => facts[key]) && anchor.length >= 4
          && ['inspection', 'execution'].includes(evidence.method);
        finding.classification = valid ? 'confirmed' : raw.classification === 'recommendation' ? 'recommendation' : 'potential';
        if (valid) {
          finding.anchor = anchor;
          finding.facts = facts;
        }
        return finding;
      }).filter(Boolean);
    if (!findings.length) return null;
    return { scope: text(payload.scope, 160), summary: text(payload.summary, 800), findings };
  }

  function methodLabel(method) {
    return method === 'execution' ? jt('chat.reviewFindings.execution', 'Running it') : jt('chat.reviewFindings.inspection', 'Reading the code');
  }

  /** The labelled lines of an open finding: the problem, why it matters, the fix; then the evidence behind them. */
  function factLines(finding) {
    const facts = finding.facts || {};
    const main = [
      [jt('chat.reviewFindings.problem', 'Problem'), [facts.actual, finding.body].filter(Boolean).join('\n')],
      [jt('chat.reviewFindings.impact', 'Why it matters'), facts.impact],
      [jt('chat.reviewFindings.fixLabel', 'Fix'), finding.fix],
    ];
    const evidence = finding.facts ? [
      [jt('chat.reviewFindings.trigger', 'How to see it'), facts.trigger],
      [jt('chat.reviewFindings.expected', 'Should be'), facts.expected],
      [jt('chat.reviewFindings.method', 'Checked by'), methodLabel(facts.method)],
    ] : [];
    const filled = (lines) => lines.filter(([, value]) => value);
    return { main: filled(main), evidence: filled(evidence) };
  }

  function countsText(findings) {
    return SEVERITIES
      .map((severity) => [severity, findings.filter((finding) => finding.severity === severity).length])
      .filter(([, count]) => count > 0)
      .map(([severity, count]) => `${count} ${severityLabel(severity).toLowerCase()}`)
      .join(' · ');
  }

  function describe(finding) {
    const where = finding.file ? ` (${finding.file}${finding.line ? `:${finding.line}` : ''})` : '';
    const lines = factLines(finding);
    const only = lines.main.length === 1 && !lines.evidence.length;
    const body = [...lines.main, ...lines.evidence.slice(0, 2)]
      .map(([label, value]) => `\n   ${only ? '' : `${label}: `}${value.replace(/\s*\n\s*/g, ' ')}`).join('');
    return `[${severityLabel(finding.severity)}] ${finding.title}${where}${body}`;
  }

  function buildFixMessage(findings) {
    const list = findings.filter(actionable).map((finding, position) => `${position + 1}. ${describe(finding)}`).join('\n');
    const check = findings.some((finding) => finding.classification === 'confirmed')
      ? jt('chat.reviewFindings.recheck', 'First check each finding against the current source. Skip any that no longer apply.') + '\n\n' : '';
    return check + (findings.length === 1
      ? jt('chat.reviewFindings.fixOneMessage', 'Fix this finding from your review:\n\n{list}\n\nMake the smallest change that fixes it, then tell me what changed.', { list })
      : jt('chat.reviewFindings.fixManyMessage', 'Fix these {count} findings from your review:\n\n{list}\n\nMake the smallest changes that fix them, then tell me what changed.', { count: findings.length, list }));
  }

  return {
    AREAS,
    actionable,
    areaLabel,
    buildFixMessage,
    countsText,
    factLines,
    normalizeFinding,
    parseReviewFindings,
    reviewLabel,
    severityLabel,
  };
});
