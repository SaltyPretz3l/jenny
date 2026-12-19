/**
 * renderer/features/setup-scenes/first-run-model-ranking.js
 *
 * Row 261 (Section 1): Pure ranking helper for installed local chat & tool models
 * across Ollama and Jenny's built-in llama-server engine.
 * - Excludes non-chat / embedding / helper models (mmproj, embed, rerank, audio).
 * - Uses hardware VRAM budget and desktop headroom (<= 85% budget preferred).
 * - Prefers the strongest suitable chat/tool model that leaves the desktop responsive.
 * - Handles unknown hardware conservatively (prefers moderate <= 10 GB models).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererFirstRunModelRanking = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var GIB = 1024 * 1024 * 1024;
  var MIB = 1024 * 1024;
  var NON_CHAT_RE = /(?:^|[-_.:/])(?:embed(?:ding)?|nomic-embed|mxbai-embed|bge[-_]|snowflake-arctic-embed|rerank(?:er)?|mmproj|projector|whisper|tts|kokoro|piper|draft(?:er)?|eagle|medusa|mtp)(?:[-_.:/]|$)/i;
  var STRONG_TOOL_FAMILIES = [
    { re: /\bqwen\s*4\b|qwen4/i, bonus: 42 },
    { re: /\bqwen\s*3\.8\b|qwen3\.8|qwen38/i, bonus: 38 },
    { re: /\bgemma\s*4\b|gemma4|gemma-4/i, bonus: 34 },
    { re: /\bgpt-?oss\b/i, bonus: 32 },
    { re: /\bqwen\s*3\.5\b|qwen3\.5|qwen3\.6|qwen3\b/i, bonus: 26 },
    { re: /\bdevstral\b|\bmistral\b|\bllama[-_ ]?[34]\b|\bdeepseek\b|\bornith\b/i, bonus: 20 },
  ];

  function isChatToolModel(entry) {
    var name = String(entry && (entry.tag || entry.id || entry.name) || '').trim();
    if (!name) return false;
    if (entry && entry.available === false) return false;
    if (NON_CHAT_RE.test(name)) return false;
    return true;
  }

  function familyBonus(name) {
    for (var i = 0; i < STRONG_TOOL_FAMILIES.length; i += 1) {
      if (STRONG_TOOL_FAMILIES[i].re.test(name)) return STRONG_TOOL_FAMILIES[i].bonus;
    }
    return 0;
  }

  function estimateNeedMb(entry) {
    var bytes = Number(entry && (entry.sizeBytes || entry.size || 0)) || 0;
    if (bytes > 0) return (bytes * 1.15) / MIB;
    var dlMb = Number(entry && entry.downloadSizeMb) || 0;
    if (dlMb > 0) return dlMb * 1.15;
    return 0;
  }

  function scoreInstalledModel(entry, hardwareBudgetMb) {
    if (!isChatToolModel(entry)) return -1;
    var name = String(entry.tag || entry.id || entry.name || '').trim();
    var bytes = Number(entry.sizeBytes || entry.size || 0) || 0;
    var sizeGb = bytes > 0 ? bytes / GIB : 0;
    var budgetMb = Number(hardwareBudgetMb) > 0 ? Number(hardwareBudgetMb) : 0;
    var needMb = estimateNeedMb(entry);
    var score = 100 + familyBonus(name);

    if (entry.recommended === true) score += 25;

    if (budgetMb > 0) {
      var fitState = String(entry.fitState || '').toLowerCase();
      var ratio = needMb > 0 ? needMb / budgetMb : 0;
      if (fitState === 'over' || (needMb > 0 && ratio > 1.0)) {
        // Too large for GPU: heavy penalty so fitting models win.
        score -= 70;
      } else if (fitState === 'cpu') {
        score -= 55;
      } else if (needMb > 0 && ratio > 0.85) {
        // Fits tightly with little desktop headroom.
        score += 10 + Math.min(sizeGb, 32) * 1.2;
      } else {
        // Fits comfortably with desktop headroom: prefer the strongest suitable model.
        score += 45 + Math.min(sizeGb, 32) * 2.2;
      }
    } else {
      // Unknown hardware: conservative choice — prefer moderate chat models (<= 10 GB)
      // that run reliably without freezing the desktop.
      if (sizeGb > 0 && sizeGb <= 10) {
        score += 35 + sizeGb * 1.5;
      } else if (sizeGb > 10 && sizeGb <= 16) {
        score += 10;
      } else if (sizeGb > 16) {
        score -= 30;
      }
    }
    return Math.round(score * 10) / 10;
  }

  function rankInstalledModels(entries, hardwareBudgetMb) {
    var list = Array.isArray(entries) ? entries.slice() : [];
    var scored = list.map(function (entry, index) {
      return {
        entry: entry,
        index: index,
        score: scoreInstalledModel(entry, hardwareBudgetMb),
        chatUsable: isChatToolModel(entry),
      };
    });
    scored.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.index - b.index;
    });
    var bestAssigned = false;
    return scored.map(function (item) {
      var isBest = !bestAssigned && item.chatUsable && item.score > 0;
      if (isBest) bestAssigned = true;
      return Object.assign({}, item.entry, {
        _rankScore: item.score,
        _chatUsable: item.chatUsable,
        _firstRunRecommended: isBest,
      });
    });
  }

  return {
    isChatToolModel: isChatToolModel,
    scoreInstalledModel: scoreInstalledModel,
    rankInstalledModels: rankInstalledModels,
  };
});
