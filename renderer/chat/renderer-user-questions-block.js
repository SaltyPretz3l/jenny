(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererUserQuestionsBlock = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const LIMITS = Object.freeze({
    questions: 4, options: 8, id: 120, prompt: 500, option: 240, description: 300, tag: 32, header: 24, reply: 2000, note: 2000,
  });
  const CHANGED_EVENT = 'jenny:user-questions-changed';
  const RECOMMENDED_SUFFIX = /\s*(?:\(recommended\)|\[recommended\])\s*$/i;
  const stringUtils = (function resolveStringUtils() {
    if (typeof globalThis !== 'undefined' && globalThis.stringUtils) return globalThis.stringUtils;
    if (typeof require === 'function') {
      try { return require('../../shared/string-utils'); } catch (_error) { /* not available */ }
    }
    return null;
  })();

  const fallbackEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const defaultEscapeHtml = stringUtils && typeof stringUtils.escapeHtml === 'function'
    ? stringUtils.escapeHtml
    : fallbackEscapeHtml;

  function boundedText(value, limit) {
    return Array.from(String(value == null ? '' : value).trim()).slice(0, limit).join('');
  }

  // Decoration the model may send is dropped, never clipped, when over its bound.
  function droppedIfLong(value, limit) {
    const text = String(value == null ? '' : value).trim();
    return Array.from(text).length > limit ? '' : text;
  }

  function optionText(object) {
    for (const field of ['label', 'text', 'value']) {
      if (typeof object[field] === 'string' && object[field].trim()) return object[field];
    }
    return '';
  }

  // One option: a string, or (raw model input) an object { label | text | value,
  // description?, tag?, recommended? }. Fields on the object win over the parallel
  // option_details[i] entry. A trailing "(Recommended)" moves into a pill.
  function normalizeOption(raw, detail) {
    const object = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!object && typeof raw !== 'string') return null;
    const fromDetail = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {};
    const pick = (field) => (object && object[field] != null ? object[field] : fromDetail[field]);
    const value = boundedText(object ? optionText(object) : raw, LIMITS.option);
    let label = value;
    let recommended = pick('recommended') === true;
    const stripped = label.replace(RECOMMENDED_SUFFIX, '');
    if (stripped !== label && stripped) {
      label = stripped;
      recommended = true;
    }
    if (!label) return null;
    return {
      label,
      value,
      recommended,
      description: boundedText(pick('description'), LIMITS.description),
      tag: droppedIfLong(pick('tag'), LIMITS.tag),
    };
  }

  // The id main gave the question (services/tools/builtin/ask-user-tool.js uniqueQuestionId): the answers are stored under
  // it, and a saved question can be the model's own input, which often has no id.
  function questionId(value, number, seen) {
    const base = boundedText(value, LIMITS.id) || `q${number}`;
    let id = base;
    for (let n = 2; seen.has(id); n += 1) id = `${base.slice(0, LIMITS.id - `_${n}`.length)}_${n}`;
    seen.add(id);
    return id;
  }

  function normalizeQuestions(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    return value.slice(0, LIMITS.questions).map((question, index) => {
      const source = question && typeof question === 'object' && !Array.isArray(question) ? question : {};
      const details = Array.isArray(source.option_details) ? source.option_details : [];
      const options = Array.isArray(source.options)
        ? source.options.slice(0, LIMITS.options).map((option, optionIndex) => normalizeOption(option, details[optionIndex])).filter(Boolean)
        : [];
      const multiSelect = source.multi_select === true;
      return {
        id: questionId(source.id, index + 1, seen),
        prompt: boundedText(source.prompt, LIMITS.prompt) || jt('chat.questions.defaultPrompt', 'Question {number}', { number: index + 1 }),
        header: droppedIfLong(source.header, LIMITS.header),
        optional: source.optional === true,
        options,
        multiSelect,
        // Every question with options offers an own answer, whatever the model sent (owner, 2026-12-15).
        allowOther: options.length > 0,
      };
    });
  }

  function progressText(answered, total) {
    return jt('chat.questions.progress', '{answered} of {total} answered', { answered, total });
  }

  function waitText(remaining) {
    return jt('chat.questions.waitMore', 'Answer {remaining} more to submit', { remaining });
  }

  // Plain wording only: the keys act on one question at a time, Enter or Ctrl+Enter submits.
  function hintText(complete, hasActiveChoice, hasTextarea) {
    if (complete) {
      return hasTextarea
        ? jt('chat.questions.hintCtrlEnter', 'Ctrl+Enter to submit')
        : jt('chat.questions.hintEnter', 'Enter to submit');
    }
    return hasActiveChoice ? jt('chat.questions.hintKeys', 'Keys pick for the highlighted question') : '';
  }

  // A question is answered by non-blank free text, a picked option, or a ticked
  // Other with non-blank text (clearing Other's text leaves it ticked but unanswered).
  function isQuestionAnswered(questionNode) {
    const freeText = questionNode.querySelector('[data-user-question-free-text]');
    if (freeText) return String(freeText.value || '').trim() !== '';
    if (questionNode.querySelector('[data-user-question-option]:checked')) return true;
    const otherToggle = questionNode.querySelector('[data-user-question-other-toggle]');
    const otherInput = questionNode.querySelector('[data-user-question-other-input]');
    return Boolean(otherToggle?.checked && otherInput && String(otherInput.value || '').trim() !== '');
  }

  function setAttr(node, name, value) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }

  function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
  }

  function readQuestionStates(block) {
    return Array.from(block.querySelectorAll('[data-user-question-id]')).map((node) => ({
      node,
      answered: isQuestionAnswered(node),
      optional: node.getAttribute('data-optional') === 'true',
      multi: node.getAttribute('data-multi-select') === 'true',
      choice: Boolean(node.querySelector('[data-user-question-option]')),
    }));
  }

  // An Other row is open while its toggle is ticked; once another pick unticks it,
  // or it was never used, an unfocused one folds back to the quiet trigger.
  function syncOtherRows(node) {
    node.querySelectorAll('.user-questions-other-option').forEach((row) => {
      const toggle = row.querySelector('[data-user-question-other-toggle]');
      const input = row.querySelector('[data-user-question-other-input]');
      const focused = Boolean(row.ownerDocument && row.contains(row.ownerDocument.activeElement));
      // The open field keeps the trigger's number, so typed text lines up with the labels.
      // Markup (renderOtherRow): [trigger label: input, key, body], [field: key, input].
      const triggerKey = row.firstElementChild && row.firstElementChild.children[1];
      const fieldKey = row.lastElementChild && row.lastElementChild.firstElementChild;
      if (triggerKey && fieldKey) setText(fieldKey, triggerKey.textContent);
      if (toggle?.checked) setAttr(row, 'data-open', 'true');
      else if (!focused && row.getAttribute('data-open') === 'true') setAttr(row, 'data-open', 'false');
    });
  }

  function announceChange(block, pickCount) {
    const view = block.ownerDocument && block.ownerDocument.defaultView;
    const EventCtor = (view && view.CustomEvent) || globalThis.CustomEvent;
    if (typeof EventCtor !== 'function') return;
    block.dispatchEvent(new EventCtor(CHANGED_EVENT, {
      bubbles: true,
      detail: { questionRef: String(block.getAttribute('data-question-ref') || ''), pickCount },
    }));
  }

  // Cheap and idempotent: which question the number keys act on, the count, Submit,
  // the wait line and the hint. The card actions call it on every edit; the
  // preservation registry after a restore. It ends by storing the pick count and, when it
  // changed, announcing it (not after a restore: the picks did not change).
  function syncUserQuestionsState(block, options) {
    if (!block || typeof block.querySelectorAll !== 'function') return;
    const states = readQuestionStates(block);
    const keys = block.getAttribute('data-keys') !== 'false';
    const required = states.filter((state) => !state.optional);
    const answeredTotal = states.filter((state) => state.answered).length;
    const answeredRequired = required.filter((state) => state.answered).length;
    const complete = required.length ? answeredRequired === required.length : answeredTotal > 0;
    const remaining = required.length ? required.length - answeredRequired : (complete ? 0 : 1);
    const active = states.find((state) => state.choice && !state.answered) || null;
    states.forEach((state) => {
      setAttr(state.node, 'data-active', state === active ? 'true' : 'false');
      setAttr(state.node, 'data-answered', state.answered ? 'true' : 'false');
      const digits = keys && (state === active || (state.multi && state.choice));
      state.node.querySelectorAll('.user-questions-option .user-questions-key').forEach((key, index) => {
        setText(key, digits && index < 9 ? String(index + 1) : '');
      });
      syncOtherRows(state.node);
    });
    setText(block.querySelector('.user-questions-progress'),
      required.length ? progressText(answeredRequired, required.length) : progressText(answeredTotal, states.length));
    const submit = block.querySelector('.user-questions-submit-btn');
    const disabled = !complete || block.getAttribute('aria-busy') === 'true';
    if (submit && submit.disabled !== disabled) submit.disabled = disabled;
    const wait = block.querySelector('.user-questions-wait');
    if (wait) {
      setText(wait, complete ? '' : waitText(remaining));
      if (wait.hidden !== complete) wait.hidden = complete;
    }
    setText(block.querySelector('.user-questions-enter-hint'),
      hintText(complete, keys && Boolean(active), states.some((state) => !state.choice)));
    const count = String(answeredTotal);
    if (block.getAttribute('data-pick-count') === count) return;
    block.setAttribute('data-pick-count', count);
    if (!(options && options.announce === false)) announceChange(block, answeredTotal);
  }

  function renderOptionRow(option, optionIndex, ctx) {
    const { escapeHtml, radioGroup, inputType, inputName, digits } = ctx;
    const key = digits && optionIndex < 9 ? String(optionIndex + 1) : '';
    const pills = (option.recommended
      ? `<span class="user-questions-pill user-questions-pill--rec">${escapeHtml(jt('chat.questions.recommendedPill', 'Recommended'))}</span>` : '')
      + (option.tag ? `<span class="user-questions-pill">${escapeHtml(option.tag)}</span>` : '');
    return `<label class="user-questions-option">`
      + radioGroup.choiceInput({
        type: inputType,
        name: inputName,
        value: option.value,
        attrs: { 'data-user-question-option': true },
      })
      + `<span class="user-questions-key" aria-hidden="true">${key}</span>`
      + `<span class="user-questions-option-body"><span class="user-questions-option-line">`
      + `<span class="user-questions-option-label">${escapeHtml(option.label)}</span>${pills}</span>`
      + (option.description ? `<span class="user-questions-option-desc">${escapeHtml(option.description)}</span>` : '')
      + `</span><span class="user-questions-check" aria-hidden="true">✓</span></label>`;
  }

  // The last row: a quiet "Other…" that opens its own field in place. The toggle
  // lives in the label, so a click opens it natively; the field shows while ticked.
  function renderOtherRow(question, optionCount, ctx) {
    const { escapeHtml, radioGroup, inputType, inputName, digits } = ctx;
    const key = digits && optionCount < 9 ? String(optionCount + 1) : '';
    return `<div class="user-questions-other-option" data-open="false">`
      + `<label class="user-questions-option user-questions-other-trigger">`
      + radioGroup.choiceInput({
        type: inputType,
        name: inputName,
        value: '',
        attrs: { 'data-user-question-other-toggle': true },
      })
      + `<span class="user-questions-key" aria-hidden="true">${key}</span>`
      + `<span class="user-questions-option-body"><span class="user-questions-option-line">`
      + `<span class="user-questions-option-label">${escapeHtml(jt('chat.questions.otherTrigger', 'Other…'))}</span></span></span></label>`
      + `<div class="user-questions-other"><span class="user-questions-key" aria-hidden="true">${key}</span>`
      + radioGroup.textInput({
        className: 'user-questions-other-input',
        spellcheck: true,
        placeholder: jt('chat.questions.otherInputPlaceholder', 'Your own answer…'),
        ariaLabel: jt('chat.questions.otherAnswerFor', 'Other answer for {question}', { question: question.prompt }),
        maxlength: 500,
        autocomplete: 'off',
        attrs: { 'data-user-question-other-input': true },
      })
      + `</div></div>`;
  }

  function renderQuestion(question, index, ctx) {
    const { escapeHtml, radioGroup, activeIndex } = ctx;
    const questionId = escapeHtml(question.id);
    const rowCtx = {
      escapeHtml,
      radioGroup,
      inputType: question.multiSelect ? 'checkbox' : 'radio',
      inputName: escapeHtml(`user-question-${index + 1}`),
      digits: index === activeIndex || (question.multiSelect && ctx.keys),
    };
    const rows = question.options.map((option, optionIndex) => renderOptionRow(option, optionIndex, rowCtx)).join('')
      + (question.allowOther ? renderOtherRow(question, question.options.length, rowCtx) : '');
    const freePlaceholder = question.optional
      ? jt('chat.questions.freeTextOptionalPlaceholder', 'Type an answer, or leave it blank')
      : jt('chat.questions.freeTextPlaceholder', 'Type your answer');
    const answerMarkup = question.options.length
      ? `<div class="user-questions-options" role="group">${rows}</div>`
      : `<textarea class="user-questions-free-text" rows="2" spellcheck="true" data-user-question-free-text`
        + ` placeholder="${escapeHtml(freePlaceholder)}"`
        + ` aria-label="${escapeHtml(jt('chat.questions.answerFor', 'Answer for {question}', { question: question.prompt }))}" maxlength="500"></textarea>`;
    const chooseAny = question.multiSelect
      ? `<span class="user-questions-choose-any">${escapeHtml(jt('chat.questions.chooseAny', ' · choose any'))}</span>`
      : '';
    const optionalMark = question.optional
      ? `<span class="user-questions-choose-any">${escapeHtml(jt('chat.questions.optionalMark', ' · optional'))}</span>`
      : '';
    return `<fieldset class="user-questions-question" data-user-question-id="${questionId}"`
      + ` data-multi-select="${question.multiSelect ? 'true' : 'false'}" data-optional="${question.optional ? 'true' : 'false'}"`
      + ` data-active="${index === activeIndex ? 'true' : 'false'}" data-answered="false">`
      + `<legend class="user-questions-prompt"><span class="user-questions-prompt-text">${escapeHtml(question.prompt)}</span>${chooseAny}${optionalMark}</legend>`
      + `${answerMarkup}</fieldset>`;
  }

  function renderUserQuestionsBlock(options, deps) {
    const source = options || {};
    const dependencies = deps || {};
    const escapeHtml = typeof dependencies.escapeHtml === 'function' ? dependencies.escapeHtml : defaultEscapeHtml;
    const toolCallId = boundedText(source.toolCallId, LIMITS.id);
    const questionRef = boundedText(source.questionRef, 500);
    const questions = normalizeQuestions(source.questions);
    if (!questionRef || !questions.length) return '';
    const radioGroup = (typeof globalThis !== 'undefined' && globalThis.inventoryRadioGroup)
      || (typeof require === 'function' ? require('../inventory/radio-group') : null);
    // Number keys need the chat timeline's bindings; a host without them (Team) says keyboard: false.
    const keys = source.keyboard !== false;
    const activeIndex = keys ? questions.findIndex((question) => question.options.length > 0) : -1;
    const questionMarkup = questions.map((question, index) => renderQuestion(question, index, { escapeHtml, radioGroup, activeIndex, keys })).join('');
    const required = questions.filter((question) => !question.optional).length;
    const submitLabel = jt('chat.questions.submitAnswers', 'Submit your answers');
    const skipLabel = jt('chat.questions.skipQuestions', 'Skip these questions');
    const actionButton = (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton) || require('../inventory/action-button');
    return `<div class="user-questions-block" role="group" aria-label="${escapeHtml(jt('chat.questions.fromJenny', 'Questions from Jenny'))}"`
      + ` data-tool-call-id="${escapeHtml(toolCallId)}" data-call-id="${escapeHtml(toolCallId)}"`
      + ` data-question-ref="${escapeHtml(questionRef)}"${keys ? '' : ' data-keys="false"'}>`
      + `<div class="user-questions-kicker"><span class="user-questions-dot" aria-hidden="true"></span>`
      + `${escapeHtml(jt('chat.questions.kicker', 'Jenny is asking'))}`
      + `<span class="user-questions-progress" aria-live="polite">${escapeHtml(progressText(0, required || questions.length))}</span></div>`
      + `${questionMarkup}`
      + `<div class="user-questions-actions">`
      + actionButton({
        plain: true,
        className: 'user-questions-submit-btn',
        ariaLabel: submitLabel,
        title: submitLabel,
        disabled: true,
        label: jt('chat.questions.submit', 'Submit'),
      })
      + actionButton({
        plain: true,
        className: 'user-questions-decline-btn',
        ariaLabel: skipLabel,
        title: skipLabel,
        label: jt('chat.questions.skip', 'Skip'),
      })
      + `<span class="user-questions-wait">${escapeHtml(waitText(required || 1))}</span>`
      + `<span class="user-questions-enter-hint">${escapeHtml(hintText(false, keys && activeIndex >= 0, false))}</span>`
      + `</div></div>`;
  }

  // ---- The settled stamp: one line, with the full questions and answers one click away.

  function firstWords(text, count) {
    return String(text || '').split(/\s+/).filter(Boolean).slice(0, count).join(' ');
  }

  function readAnswerValues(answer) {
    const values = Array.isArray(answer.value)
      ? answer.value.slice(0, LIMITS.options).map((value) => boundedText(value, LIMITS.prompt)).filter(Boolean)
      : [boundedText(answer.value, LIMITS.prompt)].filter(Boolean);
    const other = boundedText(answer.other, LIMITS.prompt);
    if (other) values.push(jt('chat.questions.otherAnswer', 'Other: {answer}', { answer: other }));
    return values;
  }

  function stampMarkup(toolCallId, lead, chips, panel, escapeHtml) {
    return `<details class="user-questions-stamp user-questions-receipt" data-tool-call-id="${escapeHtml(toolCallId)}">`
      + `<summary class="user-questions-stamp-btn">${lead}${chips}<span class="user-questions-stamp-caret inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span></summary>`
      + `<div class="user-questions-stamp-panel">${panel}</div></details>`;
  }

  function renderUserQuestionsReceipt(options, deps) {
    const source = options || {};
    const dependencies = deps || {};
    const escapeHtml = typeof dependencies.escapeHtml === 'function' ? dependencies.escapeHtml : defaultEscapeHtml;
    const toolCallId = boundedText(source.toolCallId, LIMITS.id);
    const questions = normalizeQuestions(source.questions);
    const resultKind = boundedText(source.resultKind, LIMITS.id);
    const mark = (ok) => `<span class="user-questions-receipt-mark${ok ? ' is-ok' : ''}" aria-hidden="true">${ok ? '✓' : '–'}</span>`;
    const status = (ok, text) => `<div class="user-questions-receipt" data-tool-call-id="${escapeHtml(toolCallId)}">`
      + `<div class="user-questions-receipt-status">${mark(ok)}${escapeHtml(text)}</div></div>`;
    const qaRow = (question, answerText, skipped) => `<div class="user-questions-qa">`
      + `<span class="user-questions-qa-q">${escapeHtml(question)}</span>`
      + (answerText === null ? '' : `<span class="user-questions-qa-a${skipped ? ' is-skipped' : ''}">${escapeHtml(answerText)}</span>`)
      + `</div>`;
    const promptRows = questions.map((question) => qaRow(question.prompt, null, false)).join('');
    const lead = (ok, text) => `<span class="user-questions-stamp-lead">${mark(ok)} ${escapeHtml(text)}</span>`;
    if (source.stale === true) {
      const text = jt('chat.questions.inactiveLabel', 'These questions are no longer active');
      return questions.length
        ? stampMarkup(toolCallId, lead(false, text), '', promptRows, escapeHtml)
        : status(false, text);
    }
    if (resultKind === 'user_questions_declined') {
      return status(false, jt('chat.questions.skippedLabel', "You skipped Jenny's questions"));
    }
    if (resultKind !== 'user_questions_answered') return '';
    const reply = boundedText(source.reply, LIMITS.reply);
    if (reply) {
      const start = Array.from(reply.replace(/\s+/g, ' ')).slice(0, 80).join('');
      return stampMarkup(
        toolCallId,
        lead(true, jt('chat.questions.repliedStamp', 'Replied')),
        `<span class="user-questions-chip">${escapeHtml(start)}</span>`,
        `<div class="user-questions-qa"><span class="user-questions-qa-a">${escapeHtml(reply)}</span></div>${promptRows}`,
        escapeHtml
      );
    }
    const note = boundedText(source.note, LIMITS.note);
    const answers = Array.isArray(source.answers) ? source.answers : [];
    const answersById = new Map(answers.map((answer) => {
      const item = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer : {};
      return [String(item.id == null ? '' : item.id).trim(), item];
    }));
    const rows = questions.map((question) => ({ question, values: readAnswerValues(answersById.get(question.id) || {}) }));
    const answered = rows.filter((row) => row.values.length);
    if (!answered.length && !note) return status(false, jt('chat.questions.skippedLabel', "You skipped Jenny's questions"));
    const chips = answered.map(({ question, values }) => {
      const header = question.header || firstWords(question.prompt, 3);
      return `<span class="user-questions-chip"><b>${escapeHtml(header)}</b> ${escapeHtml(values.join(', ').replace(/\s+/g, ' '))}</span>`;
    }).join('') + (note
      ? `<span class="user-questions-chip user-questions-chip--note">${escapeHtml(jt('chat.questions.noteChip', '+ note'))}</span>` : '');
    const panel = rows.map(({ question, values }) => qaRow(
      question.prompt,
      values.length ? values.join(', ') : jt('chat.questions.skippedAnswer', 'Skipped'),
      !values.length
    )).join('') + (note ? qaRow(jt('chat.questions.yourNote', 'Your note'), note, false) : '');
    return stampMarkup(toolCallId, lead(true, jt('chat.questions.answeredStamp', 'Answered')), chips, panel, escapeHtml);
  }

  return { LIMITS, normalizeQuestions, renderUserQuestionsBlock, renderUserQuestionsReceipt, syncUserQuestionsState, isQuestionAnswered };
});
